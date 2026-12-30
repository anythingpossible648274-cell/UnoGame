const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const COLORS = ['red', 'blue', 'green', 'yellow'];
const VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];

const rooms = {};

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createDeck() {
  const deck = [];
  for (const color of COLORS) {
    for (const value of VALUES) {
      deck.push({ color, value });
      if (value !== '0') deck.push({ color, value });
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push({ color: 'wild', value: 'wild' });
    deck.push({ color: 'wild', value: 'draw4' });
  }
  return shuffle(deck);
}

function drawCard(room) {
  if (room.deck.length === 0) {
    const top = room.discardPile.pop();
    room.deck = shuffle(room.discardPile);
    room.discardPile = [top];
  }
  return room.deck.pop();
}

function isPlayable(card, topCard, activeColor, pendingDraw, pendingDrawType, rules = {}) {
  if (!card || !topCard) return false;
  if (pendingDraw > 0) {
    if (!rules.stack) return false;
    if (pendingDrawType === 'draw4') return card.value === 'draw4';
    if (pendingDrawType === 'draw2') return card.value === 'draw2' || card.value === 'draw4';
    return false;
  }
  if (card.color === 'wild') return true;
  if (card.color === activeColor) return true;
  if (card.value === topCard.value) return true;
  return false;
}

function nextTurn(room, skipCount = 1) {
  const n = room.players.length;
  if (n === 0) return;
  room.currentTurn = (room.currentTurn + room.direction * skipCount + n * 10) % n;
}

function clearTimers(room) {
  if (room.turnInterval) { clearInterval(room.turnInterval); room.turnInterval = null; }
  if (room.matchInterval) { clearInterval(room.matchInterval); room.matchInterval = null; }
}

function getLeaderboard(room) {
  return [...room.players]
    .sort((a, b) => a.hand.length - b.hand.length)
    .map((p, idx) => ({ rank: idx + 1, name: p.name, cardCount: p.hand.length }));
}

function finishByLowestCards(roomId, reason) {
  const room = rooms[roomId];
  if (!room || room.winner) return;
  clearTimers(room);
  const lb = getLeaderboard(room);
  room.winner = lb[0]?.name || 'No one';
  room.leaderboard = lb;
  room.pendingDraw = 0;
  room.pendingDrawType = null;
  room.lastLog = `⏰ ${reason} ${room.winner} wins!`;
  broadcastState(roomId, []);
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
  if (!mins || mins === 'unlimited') { room.matchTimeLeft = null; return; }
  room.matchTimeLeft = Number(mins) * 60;
  room.matchInterval = setInterval(() => {
    if (!rooms[roomId] || !room.started || room.winner) {
      clearInterval(room.matchInterval);
      return;
    }
    room.matchTimeLeft -= 1;
    if (room.matchTimeLeft <= 0) finishByLowestCards(roomId, "Time's up!");
  }, 1000);
}

function autoPlayCurrentTurn(roomId) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;
  const player = room.players[room.currentTurn];
  if (!player) return;

  const topCard = room.discardPile[room.discardPile.length - 1];
  const playableIndices = [];
  player.hand.forEach((c, idx) => {
    if (isPlayable(c, topCard, room.activeColor, room.pendingDraw, room.pendingDrawType, room.settings.rules)) {
      playableIndices.push(idx);
    }
  });

  if (playableIndices.length > 0) {
    const pick = playableIndices[Math.floor(Math.random() * playableIndices.length)];
    const randColor = COLORS[Math.floor(Math.random() * COLORS.length)];
    executePlayCard(roomId, player.id, pick, randColor, true);
  } else {
    executeDrawCard(roomId, player.id, true);
  }
}

function checkAutoPenaltyDraw(roomId) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner || room.pendingDraw <= 0) return;

  const nextPlayer = room.players[room.currentTurn];
  if (!nextPlayer) return;
  const topCard = room.discardPile[room.discardPile.length - 1];

  const hasCounter = nextPlayer.hand.some(c =>
    isPlayable(c, topCard, room.activeColor, room.pendingDraw, room.pendingDrawType, room.settings.rules)
  );

  if (!hasCounter) {
    setTimeout(() => {
      if (!rooms[roomId] || !room.started || room.winner) return;
      if (room.players[room.currentTurn]?.id === nextPlayer.id && room.pendingDraw > 0) {
        const count = room.pendingDraw;
        for (let i = 0; i < count; i++) nextPlayer.hand.push(drawCard(room));
        nextPlayer.calledUno = false;
        nextPlayer.canBeCaught = false;
        room.pendingDraw = 0;
        room.pendingDrawType = null;
        room.hasDrawnPlayable = false;
        room.lastLog = `${nextPlayer.name} auto-drew +${count} cards!`;
        nextTurn(room, 1);
        startTurnTimer(roomId);
        broadcastState(roomId, ['draw'], { type: 'draw', toId: nextPlayer.id, count });
      }
    }, 950);
  }
}

function broadcastState(roomId, soundEvents = [], animEvent = null) {
  const room = rooms[roomId];
  if (!room) return;
  const topCard = room.discardPile[room.discardPile.length - 1] || null;
  const sounds = Array.isArray(soundEvents) ? soundEvents : (soundEvents ? [soundEvents] : []);

  const shared = {
    roomId,
    settings: room.settings,
    started: room.started,
    winner: room.winner,
    leaderboard: room.leaderboard || [],
    turnTimeLeft: room.turnTimeLeft,
    matchTimeLeft: room.matchTimeLeft,
    spectatorCount: room.spectators.length,
    topCard,
    activeColor: room.activeColor,
    pendingDraw: room.pendingDraw,
    pendingDrawType: room.pendingDrawType,
    direction: room.direction,
    hostId: room.players[0]?.id,
    lastLog: room.lastLog,
    soundEvents: sounds,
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
        canBeCaught: pl.hand.length === 1 && !pl.calledUno && !!pl.canBeCaught
      })),
      hand: p.hand,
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

function beginNewMatch(roomId) {
  const room = rooms[roomId];
  if (!room || room.players.length < 2) return;

  clearTimers(room);
  room.deck = createDeck();
  room.discardPile = [];
  room.started = true;
  room.winner = null;
  room.leaderboard = [];
  room.direction = 1;
  room.pendingDraw = 0;
  room.pendingDrawType = null;
  room.hasDrawnPlayable = false;
  room.currentTurn = 0;

  room.players.forEach(p => {
    p.hand = [];
    p.calledUno = false;
    p.canBeCaught = false;
    for (let i = 0; i < 7; i++) p.hand.push(drawCard(room));
  });

  let first = drawCard(room);
  while (first.color === 'wild' || ['draw2', 'skip', 'reverse'].includes(first.value)) {
    room.deck.unshift(first);
    first = drawCard(room);
  }
  room.discardPile.push(first);
  room.activeColor = first.color;
  room.lastLog = `Match started! ${room.players[0].name}'s turn.`;

  broadcastState(roomId, ['play'], { type: 'startIntro' });

  setTimeout(() => {
    if (rooms[roomId] && rooms[roomId].started && !rooms[roomId].winner) {
      startMatchTimer(roomId);
      startTurnTimer(roomId);
    }
  }, 4200);
}

function executePlayCard(roomId, playerId, cardIndex, chosenColor, isAuto = false) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;

  const pIndex = room.players.findIndex(p => p.id === playerId);
  if (pIndex !== room.currentTurn) return;

  // Next player took their turn -> close "Caught!" window for everyone else
  room.players.forEach(pl => { pl.canBeCaught = false; });

  const player = room.players[pIndex];
  const card = player.hand[cardIndex];
  const topCard = room.discardPile[room.discardPile.length - 1];

  if (!card || !isPlayable(card, topCard, room.activeColor, room.pendingDraw, room.pendingDrawType, room.settings.rules)) {
    return io.to(playerId).emit('errorMsg', room.pendingDraw > 0 ? `Play ${room.pendingDrawType === 'draw4' ? '+4' : '+2 / +4'}!` : "Can't play that card!");
  }

  player.hand.splice(cardIndex, 1);
  room.discardPile.push(card);
  room.hasDrawnPlayable = false;
  room.activeColor = card.color === 'wild' ? (chosenColor || 'red') : card.color;

  if (player.hand.length === 0) {
    clearTimers(room);
    room.winner = player.name;
    room.leaderboard = getLeaderboard(room);
    room.pendingDraw = 0;
    room.pendingDrawType = null;
    room.lastLog = `🏆 ${player.name} wins!`;
    broadcastState(roomId, ['play'], { type: 'play', fromId: playerId, card });
    return;
  }

  if (player.hand.length > 1) {
    player.calledUno = false;
    player.canBeCaught = false;
  }

  let skip = 1;
  const sounds = ['play'];
  const rules = room.settings.rules || {};
  let extraMsg = '';

  if ((card.value === '7' && (rules.swapHand7 || rules.rule07)) && room.players.length >= 2) {
    const otherIdx = (pIndex + 1) % room.players.length;
    const temp = player.hand;
    player.hand = room.players[otherIdx].hand;
    room.players[otherIdx].hand = temp;
    extraMsg += ` (Swapped with ${room.players[otherIdx].name}!)`;
  } else if (card.value === '0' && rules.rule07 && room.players.length >= 2) {
    const hands = room.players.map(pl => pl.hand);
    if (room.direction === 1) {
      room.players.forEach((pl, i) => { pl.hand = hands[(i - 1 + room.players.length) % room.players.length]; });
    } else {
      room.players.forEach((pl, i) => { pl.hand = hands[(i + 1) % room.players.length]; });
    }
    extraMsg += ' (Hands rotated!)';
  }

  if (card.color === 'wild' && chosenColor) sounds.push(chosenColor);

  if (card.value === 'skip') {
    skip = (rules.doubleSkip && room.players.length > 2) ? 3 : 2;
    room.lastLog = `${player.name} played ${rules.doubleSkip ? 'DOUBLE SKIP' : 'SKIP'}!`;
    sounds.push('skip');
  } else if (card.value === 'reverse') {
    if (room.players.length === 2) skip = 2;
    else room.direction *= -1;
    room.lastLog = `${player.name} reversed direction!`;
    sounds.push('reverse');
  } else if (card.value === 'draw2') {
    room.pendingDraw += 2;
    room.pendingDrawType = 'draw2';
    room.lastLog = `${player.name} played +2! (Total +${room.pendingDraw})`;
    sounds.push('draw2');
  } else if (card.value === 'draw4') {
    room.pendingDraw += 4;
    room.pendingDrawType = 'draw4';
    room.lastLog = `${player.name} played +4! (Total +${room.pendingDraw})`;
    sounds.push('draw4');
  } else {
    room.lastLog = `${isAuto ? '⏱ Auto: ' : ''}${player.name} played ${room.activeColor.toUpperCase()} ${card.value.toUpperCase()}${extraMsg}`;
  }

  // Open Caught! window if player reached 1 card WITHOUT calling UNO
  if (player.hand.length === 1 && !player.calledUno) {
    player.canBeCaught = true;
    room.lastLog += ` — ${player.name} forgot UNO!`;
  }

  nextTurn(room, skip);
  startTurnTimer(roomId);
  broadcastState(roomId, sounds, { type: 'play', fromId: playerId, card });

  if (room.pendingDraw > 0) checkAutoPenaltyDraw(roomId);
}

function executeDrawCard(roomId, playerId, isAuto = false) {
  const room = rooms[roomId];
  if (!room || !room.started || room.winner) return;

  const pIndex = room.players.findIndex(p => p.id === playerId);
  if (pIndex !== room.currentTurn) return;

  // Drawing closes the Caught! window for previous players
  room.players.forEach(pl => { pl.canBeCaught = false; });

  const player = room.players[pIndex];
  const topCard = room.discardPile[room.discardPile.length - 1];

  if (!isAuto && room.pendingDraw === 0 && room.settings.rules?.forcedPlay) {
    const hasMatch = player.hand.some(c => isPlayable(c, topCard, room.activeColor, 0, null, room.settings.rules));
    if (hasMatch) return io.to(playerId).emit('errorMsg', 'Forced Play is ON! Play your matching card.');
  }

  if (room.pendingDraw > 0) {
    const count = room.pendingDraw;
    for (let i = 0; i < count; i++) player.hand.push(drawCard(room));
    player.calledUno = false;
    player.canBeCaught = false;
    room.pendingDraw = 0;
    room.pendingDrawType = null;
    room.hasDrawnPlayable = false;
    room.lastLog = `${player.name} took +${count} cards!`;
    nextTurn(room, 1);
    startTurnTimer(roomId);
    broadcastState(roomId, ['draw'], { type: 'draw', toId: playerId, count });
    return;
  }

  const newCard = drawCard(room);
  player.hand.push(newCard);
  player.calledUno = false;
  player.canBeCaught = false;
  const canPlayDrawn = !isAuto && isPlayable(newCard, topCard, room.activeColor, 0, null, room.settings.rules);

  if (canPlayDrawn) {
    room.hasDrawnPlayable = true;
    room.lastLog = `${player.name} drew a matching card — can play now!`;
    startTurnTimer(roomId);
    broadcastState(roomId, ['draw'], { type: 'draw', toId: playerId, count: 1 });
  } else {
    room.hasDrawnPlayable = false;
    room.lastLog = `${player.name} drew a card.`;
    nextTurn(room, 1);
    startTurnTimer(roomId);
    broadcastState(roomId, ['draw'], { type: 'draw', toId: playerId, count: 1 });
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
    room.leaderboard = getLeaderboard(room);
    room.pendingDraw = 0;
    room.pendingDrawType = null;
    room.lastLog = `🏆 Everyone left! ${room.winner} WINS!`;
    broadcastState(roomId, []);
    return;
  }

  if (leavingName) room.lastLog = `${leavingName} left the room.`;
  broadcastState(roomId, []);
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name, settings }) => {
    const roomId = Math.random().toString(36).substring(2, 6).toUpperCase();
    const maxPlayers = Math.min(5, Math.max(2, Number(settings?.maxPlayers) || 5));

    rooms[roomId] = {
      settings: {
        totalTime: settings?.totalTime || '5',
        maxPlayers,
        allowSpectate: settings?.allowSpectate !== false,
        rules: settings?.rules || { stack: true }
      },
      players: [{ id: socket.id, name: name?.trim() || 'Host', hand: [], calledUno: false, canBeCaught: false }],
      spectators: [],
      deck: [],
      discardPile: [],
      activeColor: null,
      pendingDraw: 0,
      pendingDrawType: null,
      currentTurn: 0,
      direction: 1,
      started: false,
      winner: null,
      leaderboard: [],
      hasDrawnPlayable: false,
      turnTimeLeft: 20,
      matchTimeLeft: null,
      turnInterval: null,
      matchInterval: null,
      lastLog: `Waiting for players... Code: ${roomId}`
    };
    socket.join(roomId);
    socket.data.roomId = roomId;
    broadcastState(roomId, []);
  });

  socket.on('joinRoom', ({ roomId, name }) => {
    const id = (roomId || '').trim().toUpperCase();
    const room = rooms[id];
    if (!room) return socket.emit('errorMsg', 'Room not found!');

    if (room.started || room.winner) {
      if (room.settings.allowSpectate && room.started && !room.winner) {
        room.spectators.push({ id: socket.id, name: name?.trim() || 'Spectator' });
        socket.join(id);
        socket.data.roomId = id;
        return broadcastState(id, []);
      }
      return socket.emit('errorMsg', 'Room is locked! Game already started.');
    }

    if (room.players.length >= room.settings.maxPlayers) {
      return socket.emit('errorMsg', `Room full! Max ${room.settings.maxPlayers} players.`);
    }

    const safeName = name?.trim() || `Player ${room.players.length + 1}`;
    room.players.push({ id: socket.id, name: safeName, hand: [], calledUno: false, canBeCaught: false });
    room.lastLog = `${safeName} joined!`;
    socket.join(id);
    socket.data.roomId = id;
    broadcastState(id, []);
  });

  socket.on('startGame', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || room.players[0].id !== socket.id || room.players.length < 2) return;
    beginNewMatch(roomId);
  });

  socket.on('restartGame', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || room.players[0].id !== socket.id || room.players.length < 2) return;
    beginNewMatch(roomId);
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
    broadcastState(roomId, []);
  });

  socket.on('callUno', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner) return;
    const player = room.players.find(p => p.id === socket.id);
    if (player && player.hand.length <= 2) {
      player.calledUno = true;
      player.canBeCaught = false; // Saved themselves!
      room.lastLog = `🔥 ${player.name} called UNO!`;
      broadcastState(roomId, ['uno']);
    }
  });

  // CAUGHT! PENALTY (+2 cards)
  socket.on('catchUno', ({ targetId }) => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner) return;

    const catcher = room.players.find(p => p.id === socket.id);
    const target = room.players.find(p => p.id === targetId);
    if (!catcher || !target || catcher.id === target.id) return;

    if (target.hand.length === 1 && !target.calledUno && target.canBeCaught) {
      target.hand.push(drawCard(room));
      target.hand.push(drawCard(room));
      target.canBeCaught = false;
      target.calledUno = false;
      room.lastLog = `🚨 ${catcher.name} CAUGHT ${target.name}! +2 Penalty Cards!`;
      broadcastState(roomId, ['draw'], { type: 'draw', toId: target.id, count: 2 });
    }
  });

  socket.on('leaveRoom', () => removePlayerFromRoom(socket));
  socket.on('disconnect', () => removePlayerFromRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`UNO World Pro Server on port ${PORT}`));
