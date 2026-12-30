const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const LIGHT_COLORS = ['red', 'blue', 'green', 'yellow'];
const DARK_COLORS = ['pink', 'teal', 'purple', 'orange'];
const CLASSIC_VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];
const FLIP_LIGHT_VALUES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw1', 'flip'];
const FLIP_DARK_VALUES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'skipAll', 'reverse', 'draw5', 'flip'];

const rooms = {};

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createDeck(room) {
  let deck = [];
  const { mode, specialCards = {} } = room.settings;

  if (mode === 'flip') {
    for (let i = 0; i < LIGHT_COLORS.length; i++) {
      for (let j = 0; j < FLIP_LIGHT_VALUES.length; j++) {
        const lCard = { color: LIGHT_COLORS[i], value: FLIP_LIGHT_VALUES[j] };
        const dCard = { color: DARK_COLORS[i], value: FLIP_DARK_VALUES[j] };
        deck.push({ light: lCard, dark: dCard });
        deck.push({ light: { ...lCard }, dark: { ...dCard } });
      }
    }
    for (let i = 0; i < 4; i++) {
      deck.push({ light: { color: 'wild', value: 'wild' }, dark: { color: 'wild', value: 'wild' } });
      deck.push({ light: { color: 'wild', value: 'draw2' }, dark: { color: 'wild', value: 'draw5' } });
    }
    return shuffle(deck);
  }

  for (let color of LIGHT_COLORS) {
    for (let val of CLASSIC_VALUES) {
      deck.push({ color, value: val });
      if (val !== '0') deck.push({ color, value: val });
    }
    if (specialCards.discardAll) deck.push({ color, value: 'discardAll' });
    if (specialCards.doubleDiscardAll) deck.push({ color, value: 'doubleDiscardAll' });
  }

  for (let i = 0; i < 4; i++) {
    deck.push({ color: 'wild', value: 'wild' });
    deck.push({ color: 'wild', value: 'draw4' });
  }

  if (specialCards.wildTrick) {
    for (let i = 0; i < 2; i++) deck.push({ color: 'wild', value: 'wildTrick' });
  }
  if (specialCards.timeBalloon) {
    for (let i = 0; i < 2; i++) deck.push({ color: 'wild', value: 'timeBalloon' });
  }
  if (specialCards.wildPunch) {
    for (let i = 0; i < 2; i++) deck.push({ color: 'wild', value: 'wildPunch' });
  }
  if (specialCards.colorChallenge) {
    for (let i = 0; i < 2; i++) deck.push({ color: 'wild', value: 'colorChallenge' });
  }

  return shuffle(deck);
}

function getCardFace(card, room) {
  if (!card) return null;
  if (room.settings.mode === 'flip') return room.side === 'dark' ? card.dark : card.light;
  return card;
}

function drawCard(room) {
  if (room.deck.length === 0) {
    const top = room.discardPile.pop();
    room.deck = shuffle(room.discardPile);
    room.discardPile = [top];
  }
  return room.deck.pop();
}

function isPlayable(face, topFace, activeColor, pendingDraw, rules = {}) {
  if (!face || !topFace) return false;
  if (pendingDraw > 0) {
    if (!rules.stack) return false;
    if (['draw1', 'draw2', 'draw4', 'draw5', 'wildTrick', 'timeBalloon', 'wildPunch'].includes(face.value)) {
      if (topFace.value === 'draw5') return face.value === 'draw5' || face.value === 'wildPunch';
      if (topFace.value === 'draw4') return ['draw4', 'draw5', 'wildPunch'].includes(face.value);
      return true;
    }
    return false;
  }
  if (face.color === 'wild') return true;
  if (face.color === activeColor) return true;
  if (face.value === topFace.value) return true;
  return false;
}

function nextTurn(room, skipCount = 1) {
  const n = room.players.length;
  if (n === 0) return;
  room.currentTurn = (room.currentTurn + room.direction * skipCount + n * 10) % n;
}

function clearTimers(room) {
  if (room.turnInterval) {
    clearInterval(room.turnInterval);
    room.turnInterval = null;
  }
  if (room.matchInterval) {
    clearInterval(room.matchInterval);
    room.matchInterval = null;
  }
}

function finishByLowestCards(roomId, reason) {
  const room = rooms[roomId];
  if (!room || room.winner) return;
  clearTimers(room);
  const sorted = [...room.players].sort((a, b) => a.hand.length - b.hand.length);
  room.winner = sorted[0]?.name || 'No one';
  room.pendingDraw = 0;
  room.lastLog = `⏰ ${reason} ${room.winner} wins (${sorted[0]?.hand.length || 0} cards)!`;
  broadcastState(roomId, 'win');
}

function startTurnTimer(roomId) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;
  if (room.turnInterval) clearInterval(room.turnInterval);

  room.turnTimeLeft = 20;
  room.turnInterval = setInterval(() => {
    if (!rooms[roomId] || !room.started || room.winner) {
      clearInterval(room.turnInterval);
      return;
    }
    room.turnTimeLeft -= 1;
    io.to(roomId).emit('timerTick', {
      turnTimeLeft: room.turnTimeLeft,
      matchTimeLeft: room.matchTimeLeft
    });

    if (room.turnTimeLeft <= 0) {
      clearInterval(room.turnInterval);
      autoPlayCurrentTurn(roomId);
    }
  }, 1000);
}

function startMatchTimer(roomId) {
  const room = rooms[roomId];
  if (!room) return;
  if (room.matchInterval) clearInterval(room.matchInterval);
  const mins = room.settings.totalTime;
  if (!mins || mins === 'unlimited') {
    room.matchTimeLeft = null;
    return;
  }
  room.matchTimeLeft = Number(mins) * 60;
  room.matchInterval = setInterval(() => {
    if (!rooms[roomId] || !room.started || room.winner) {
      clearInterval(room.matchInterval);
      return;
    }
    room.matchTimeLeft -= 1;
    if (room.matchTimeLeft <= 0) {
      finishByLowestCards(roomId, "Time's up!");
    }
  }, 1000);
}

function autoPlayCurrentTurn(roomId) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;
  const player = room.players[room.currentTurn];
  if (!player) return;

  const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);
  const playableIndices = [];
  player.hand.forEach((c, idx) => {
    if (isPlayable(getCardFace(c, room), topFace, room.activeColor, room.pendingDraw, room.settings.rules)) {
      playableIndices.push(idx);
    }
  });

  if (playableIndices.length > 0) {
    const pick = playableIndices[Math.floor(Math.random() * playableIndices.length)];
    const colors = room.side === 'dark' ? DARK_COLORS : LIGHT_COLORS;
    const randColor = colors[Math.floor(Math.random() * colors.length)];
    executePlayCard(roomId, player.id, pick, randColor, true);
  } else {
    executeDrawCard(roomId, player.id, true);
  }
}

function broadcastState(roomId, soundEvent = null, animEvent = null) {
  const room = rooms[roomId];
  if (!room) return;
  const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);

  const shared = {
    roomId,
    settings: room.settings,
    side: room.side,
    started: room.started,
    winner: room.winner,
    turnTimeLeft: room.turnTimeLeft,
    matchTimeLeft: room.matchTimeLeft,
    spectatorCount: room.spectators.length,
    topCard: topFace,
    activeColor: room.activeColor,
    pendingDraw: room.pendingDraw,
    direction: room.direction,
    hostId: room.players[0]?.id,
    lastLog: room.lastLog,
    soundEvent,
    animEvent
  };

  room.players.forEach((p, idx) => {
    io.to(p.id).emit('gameState', {
      ...shared,
      isSpectator: false,
      players: room.players.map((pl, i) => ({
        id: pl.id,
        name: pl.name,
        cardCount: pl.hand.length,
        isTurn: i === room.currentTurn,
        calledUno: pl.calledUno,
        canBeCaught: pl.hand.length === 1 && !pl.calledUno && pl.id !== p.id
      })),
      hand: p.hand.map(c => getCardFace(c, room)),
      isMyTurn: idx === room.currentTurn && room.started && !room.winner,
      drawnPlayable: idx === room.currentTurn && room.hasDrawnPlayable
    });
  });

  room.spectators.forEach(sp => {
    io.to(sp.id).emit('gameState', {
      ...shared,
      isSpectator: true,
      players: room.players.map((pl, i) => ({
        id: pl.id,
        name: pl.name,
        cardCount: pl.hand.length,
        isTurn: i === room.currentTurn,
        calledUno: pl.calledUno,
        canBeCaught: false
      })),
      hand: [],
      isMyTurn: false,
      drawnPlayable: false
    });
  });
}

function executePlayCard(roomId, playerId, cardIndex, chosenColor, isAuto = false) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;

  const pIndex = room.players.findIndex(p => p.id === playerId);
  if (pIndex !== room.currentTurn) return;

  const player = room.players[pIndex];
  const cardObj = player.hand[cardIndex];
  const face = getCardFace(cardObj, room);
  const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);

  if (!cardObj || !isPlayable(face, topFace, room.activeColor, room.pendingDraw, room.settings.rules)) {
    return io.to(playerId).emit('errorMsg', room.pendingDraw > 0 ? `Stack or take +${room.pendingDraw}!` : "Can't play that card!");
  }

  player.hand.splice(cardIndex, 1);
  room.discardPile.push(cardObj);
  room.hasDrawnPlayable = false;

  const fallbackColor = room.side === 'dark' ? 'pink' : 'red';
  room.activeColor = face.color === 'wild' ? (chosenColor || fallbackColor) : face.color;

  // Discard All / Double Discard All
  let extraMsg = '';
  if (face.value === 'discardAll' && face.color !== 'wild') {
    const before = player.hand.length;
    player.hand = player.hand.filter(c => getCardFace(c, room).color !== face.color);
    const removed = before - player.hand.length;
    if (removed > 0) extraMsg = ` (+${removed} same color dropped!)`;
  } else if (face.value === 'doubleDiscardAll' && face.color !== 'wild') {
    const targetColors = [face.color];
    const otherColorCard = player.hand.find(c => getCardFace(c, room).color !== 'wild' && getCardFace(c, room).color !== face.color);
    if (otherColorCard) targetColors.push(getCardFace(otherColorCard, room).color);
    const before = player.hand.length;
    player.hand = player.hand.filter(c => !targetColors.includes(getCardFace(c, room).color));
    const removed = before - player.hand.length;
    if (removed > 0) extraMsg = ` (+${removed} cards double-discarded!)`;
  }

  if (player.hand.length === 0) {
    clearTimers(room);
    room.winner = player.name;
    room.pendingDraw = 0;
    room.lastLog = `🏆 ${player.name} wins!`;
    broadcastState(roomId, 'win', { type: 'play', fromId: playerId, card: face });
    return;
  }

  if (player.hand.length > 1) player.calledUno = false;

  let skip = 1;
  let sound = 'play';
  const rules = room.settings.rules || {};

  // 0-7 / UCS Swap Hand 7's
  if ((face.value === '7' && (rules.swapHand7 || rules.rule07)) && room.players.length >= 2) {
    const otherIdx = (pIndex + 1) % room.players.length;
    const temp = player.hand;
    player.hand = room.players[otherIdx].hand;
    room.players[otherIdx].hand = temp;
    extraMsg += ` (Swapped hand with ${room.players[otherIdx].name}!)`;
  } else if (face.value === '0' && rules.rule07 && room.players.length >= 2) {
    const hands = room.players.map(pl => pl.hand);
    if (room.direction === 1) {
      room.players.forEach((pl, i) => { pl.hand = hands[(i - 1 + room.players.length) % room.players.length]; });
    } else {
      room.players.forEach((pl, i) => { pl.hand = hands[(i + 1) % room.players.length]; });
    }
    extraMsg += ' (All hands rotated!)';
  }

  if (face.value === 'flip' && room.settings.mode === 'flip') {
    room.side = room.side === 'light' ? 'dark' : 'light';
    const newTop = getCardFace(room.discardPile[room.discardPile.length - 1], room);
    room.activeColor = newTop.color === 'wild' ? (room.side === 'dark' ? 'pink' : 'red') : newTop.color;
    room.lastLog = `${player.name} FLIPPED to ${room.side.toUpperCase()} SIDE!`;
    sound = 'flip';
  } else if (face.value === 'skip') {
    skip = (rules.doubleSkip && room.players.length > 2) ? 3 : 2;
    room.lastLog = `${player.name} played ${rules.doubleSkip ? 'DOUBLE SKIP' : 'SKIP'}!`;
    sound = 'skip';
  } else if (face.value === 'skipAll') {
    skip = 0;
    room.lastLog = `${player.name} SKIPPED EVERYONE!`;
    sound = 'skip';
  } else if (face.value === 'reverse') {
    if (room.players.length === 2) skip = 2;
    else room.direction *= -1;
    room.lastLog = `${player.name} reversed direction!`;
    sound = 'skip';
  } else if (face.value === 'draw1') {
    room.pendingDraw += 1;
    room.lastLog = `${player.name} played +1! (Total +${room.pendingDraw})`;
    sound = 'stack';
  } else if (face.value === 'draw2' || face.value === 'timeBalloon') {
    room.pendingDraw += 2;
    room.lastLog = `${player.name} played ${face.value === 'timeBalloon' ? 'TIME BALLOON' : '+2'}! (+${room.pendingDraw})`;
    sound = 'stack';
  } else if (face.value === 'wildTrick') {
    room.pendingDraw += 3;
    room.lastLog = `${player.name} played WILD TRICK (+3)! (Total +${room.pendingDraw})`;
    sound = 'stack';
  } else if (face.value === 'draw4' || face.value === 'wildPunch') {
    const add = face.value === 'wildPunch' ? 4 : 4;
    if (face.value === 'wildPunch') room.direction *= -1;
    room.pendingDraw += add;
    room.lastLog = `${player.name} played ${face.value === 'wildPunch' ? 'WILD PUNCH' : '+4'}! (+${room.pendingDraw})`;
    sound = 'stack';
  } else if (face.value === 'draw5') {
    room.pendingDraw += 5;
    room.lastLog = `${player.name} dropped +5! (+${room.pendingDraw})`;
    sound = 'stack';
  } else if (face.value === 'colorChallenge') {
    room.lastLog = `${player.name} triggered COLOR CHALLENGE (${room.activeColor.toUpperCase()})!`;
    sound = 'skip';
  } else {
    room.lastLog = `${isAuto ? '⏱ Auto: ' : ''}${player.name} played ${room.activeColor.toUpperCase()} ${face.value.toUpperCase()}${extraMsg}`;
  }

  if (player.hand.length === 1 && !player.calledUno) room.lastLog += ' — Forgot UNO!';

  nextTurn(room, skip);
  startTurnTimer(roomId);
  broadcastState(roomId, sound, { type: 'play', fromId: playerId, card: face });
}

function executeDrawCard(roomId, playerId, isAuto = false) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;

  const pIndex = room.players.findIndex(p => p.id === playerId);
  if (pIndex !== room.currentTurn) return;

  const player = room.players[pIndex];
  const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);

  // Forced Play check when no penalty stack is active
  if (!isAuto && room.pendingDraw === 0 && room.settings.rules?.forcedPlay) {
    const hasMatch = player.hand.some(c => isPlayable(getCardFace(c, room), topFace, room.activeColor, 0, room.settings.rules));
    if (hasMatch) {
      return io.to(playerId).emit('errorMsg', 'Forced Play is ON! You must play your matching card.');
    }
  }

  // Penalty draw (+2/+4/+5) always takes cards and ends turn
  if (room.pendingDraw > 0) {
    const count = room.pendingDraw;
    for (let i = 0; i < count; i++) player.hand.push(drawCard(room));
    player.calledUno = false;
    room.pendingDraw = 0;
    room.hasDrawnPlayable = false;
    room.lastLog = `${player.name} took +${count} cards!`;
    nextTurn(room, 1);
    startTurnTimer(roomId);
    broadcastState(roomId, 'draw', { type: 'draw', toId: playerId, count });
    return;
  }

  // Single normal draw: keep turn if drawn card matches!
  const newCard = drawCard(room);
  player.hand.push(newCard);
  player.calledUno = false;
  const newFace = getCardFace(newCard, room);
  const canPlayDrawn = !isAuto && isPlayable(newFace, topFace, room.activeColor, 0, room.settings.rules);

  if (canPlayDrawn) {
    room.hasDrawnPlayable = true;
    room.lastLog = `${player.name} drew a matching card — can play now!`;
    startTurnTimer(roomId);
    broadcastState(roomId, 'draw', { type: 'draw', toId: playerId, count: 1 });
  } else {
    room.hasDrawnPlayable = false;
    room.lastLog = `${player.name} drew a card.`;
    nextTurn(room, 1);
    startTurnTimer(roomId);
    broadcastState(roomId, 'draw', { type: 'draw', toId: playerId, count: 1 });
  }
}

function removePlayerFromRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId || !rooms[roomId]) return;
  const room = rooms[roomId];

  room.spectators = room.spectators.filter(s => s.id !== socket.id);
  const leavingPlayer = room.players.find(p => p.id === socket.id);
  const leavingName = leavingPlayer ? leavingPlayer.name : null;

  room.players = room.players.filter(p => p.id !== socket.id);
  socket.leave(roomId);
  socket.data.roomId = null;

  if (room.players.length === 0 && room.spectators.length === 0) {
    clearTimers(room);
    delete rooms[roomId];
    return;
  }

  if (room.currentTurn >= room.players.length) room.currentTurn = 0;

  if (room.started && !room.winner && room.players.length === 1) {
    clearTimers(room);
    room.winner = room.players[0].name;
    room.pendingDraw = 0;
    room.lastLog = `🏆 Everyone left! ${room.winner} WINS!`;
    broadcastState(roomId, 'win');
    return;
  }

  if (leavingName) room.lastLog = `${leavingName} left the room.`;
  broadcastState(roomId, null);
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name, settings }) => {
    const roomId = Math.random().toString(36).substring(2, 6).toUpperCase();
    const maxPlayers = Math.min(5, Math.max(2, Number(settings?.maxPlayers) || 5));

    rooms[roomId] = {
      settings: {
        mode: settings?.mode === 'flip' ? 'flip' : 'classic',
        totalTime: settings?.totalTime || '5',
        roomMode: settings?.roomMode || 'single',
        maxPlayers,
        hostOnlyInvite: !!settings?.hostOnlyInvite,
        allowSpectate: settings?.allowSpectate !== false,
        rules: settings?.rules || { stack: true, swapHand7: false, doubleSkip: false, rule07: false, forcedPlay: false, openDraft: false, side2Side: false },
        specialCards: settings?.specialCards || { discardAll: false, doubleDiscardAll: false, wildTrick: false, timeBalloon: false, wildPunch: false, colorChallenge: false }
      },
      side: 'light',
      players: [{ id: socket.id, name: name?.trim() || 'Host', hand: [], calledUno: false }],
      spectators: [],
      deck: [],
      discardPile: [],
      activeColor: null,
      pendingDraw: 0,
      currentTurn: 0,
      direction: 1,
      started: false,
      winner: null,
      hasDrawnPlayable: false,
      turnTimeLeft: 20,
      matchTimeLeft: null,
      turnInterval: null,
      matchInterval: null,
      lastLog: `Waiting for players... Code: ${roomId}`
    };
    socket.join(roomId);
    socket.data.roomId = roomId;
    broadcastState(roomId, 'join');
  });

  socket.on('joinRoom', ({ roomId, name }) => {
    const id = (roomId || '').trim().toUpperCase();
    const room = rooms[id];
    if (!room) return socket.emit('errorMsg', 'Room not found!');

    // Strict Room Lock after match starts
    if (room.started || room.winner) {
      if (room.settings.allowSpectate && room.started && !room.winner) {
        room.spectators.push({ id: socket.id, name: name?.trim() || 'Spectator' });
        socket.join(id);
        socket.data.roomId = id;
        return broadcastState(id, 'join');
      }
      return socket.emit('errorMsg', 'Room is locked! Game already started.');
    }

    if (room.players.length >= room.settings.maxPlayers) {
      return socket.emit('errorMsg', `Room full! Max ${room.settings.maxPlayers} players allowed.`);
    }

    const safeName = name?.trim() || `Player ${room.players.length + 1}`;
    room.players.push({ id: socket.id, name: safeName, hand: [], calledUno: false });
    room.lastLog = `${safeName} joined!`;
    socket.join(id);
    socket.data.roomId = id;
    broadcastState(id, 'join');
  });

  socket.on('startGame', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || room.players[0].id !== socket.id || room.players.length < 2) return;

    room.side = 'light';
    room.deck = createDeck(room);
    room.discardPile = [];
    room.started = true;
    room.winner = null;
    room.direction = 1;
    room.pendingDraw = 0;
    room.hasDrawnPlayable = false;
    room.currentTurn = 0;

    room.players.forEach(p => {
      p.hand = [];
      p.calledUno = false;
      for (let i = 0; i < 7; i++) p.hand.push(drawCard(room));
    });

    let first = drawCard(room);
    let face = getCardFace(first, room);
    while (face.color === 'wild' || ['draw1', 'draw2', 'draw5', 'skip', 'flip', 'discardAll', 'doubleDiscardAll'].includes(face.value)) {
      room.deck.unshift(first);
      first = drawCard(room);
      face = getCardFace(first, room);
    }
    room.discardPile.push(first);
    room.activeColor = face.color;
    room.lastLog = `Match started! ${room.players[0].name}'s turn.`;

    startMatchTimer(roomId);
    startTurnTimer(roomId);
    broadcastState(roomId, 'play');
  });

  socket.on('playCard', ({ cardIndex, chosenColor }) => executePlayCard(socket.data.roomId, socket.id, cardIndex, chosenColor, false));
  socket.on('drawCard', () => executeDrawCard(socket.data.roomId, socket.id, false));

  socket.on('passTurn', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner || !room.hasDrawnPlayable) return;
    const pIndex = room.players.findIndex(p => p.id === socket.id);
    if (pIndex !== room.currentTurn) return;

    room.hasDrawnPlayable = false;
    room.lastLog = `${room.players[pIndex].name} passed.`;
    nextTurn(room, 1);
    startTurnTimer(roomId);
    broadcastState(roomId, null);
  });

  socket.on('callUno', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started) return;
    const player = room.players.find(p => p.id === socket.id);
    if (player && player.hand.length <= 2) {
      player.calledUno = true;
      room.lastLog = `🔥 ${player.name} called UNO!`;
      broadcastState(roomId, 'uno');
    }
  });

  socket.on('catchUno', (targetId) => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started) return;
    const target = room.players.find(p => p.id === targetId);
    const catcher = room.players.find(p => p.id === socket.id);
    if (target && catcher && target.hand.length === 1 && !target.calledUno) {
      target.hand.push(drawCard(room), drawCard(room));
      room.lastLog = `${catcher.name} caught ${target.name}! +2 penalty!`;
      broadcastState(roomId, 'stack');
    }
  });

  socket.on('restartGame', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || room.players[0].id !== socket.id) return;
    clearTimers(room);
    room.started = false;
    room.winner = null;
    room.pendingDraw = 0;
    room.hasDrawnPlayable = false;
    room.side = 'light';
    room.players.forEach(p => { p.hand = []; p.calledUno = false; });
    room.lastLog = 'New match ready!';
    broadcastState(roomId, 'join');
  });

  socket.on('leaveRoom', () => removePlayerFromRoom(socket));
  socket.on('disconnect', () => removePlayerFromRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`UNO World Pro Server on port ${PORT}`));
