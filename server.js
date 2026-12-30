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

function createDeck(mode = 'classic') {
  let deck = [];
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
      deck.push({
        light: { color: 'wild', value: 'wild' },
        dark: { color: 'wild', value: 'wild' }
      });
      deck.push({
        light: { color: 'wild', value: 'draw2' },
        dark: { color: 'wild', value: 'draw5' }
      });
    }
  } else {
    for (let color of LIGHT_COLORS) {
      for (let val of CLASSIC_VALUES) {
        deck.push({ color, value: val });
        if (val !== '0') deck.push({ color, value: val });
      }
    }
    for (let i = 0; i < 4; i++) {
      deck.push({ color: 'wild', value: 'wild' });
      deck.push({ color: 'wild', value: 'draw4' });
    }
  }
  return shuffle(deck);
}

function getCardFace(card, room) {
  if (!card) return null;
  if (room.mode === 'flip') return room.side === 'dark' ? card.dark : card.light;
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

function isPlayable(face, topFace, activeColor, pendingDraw) {
  if (!face || !topFace) return false;
  if (pendingDraw > 0) {
    if (['draw1', 'draw2', 'draw4', 'draw5'].includes(face.value)) {
      if (topFace.value === 'draw5') return face.value === 'draw5';
      if (topFace.value === 'draw4') return face.value === 'draw4' || face.value === 'draw5';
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

function broadcastState(roomId, soundEvent = null) {
  const room = rooms[roomId];
  if (!room) return;
  const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);

  room.players.forEach((p, idx) => {
    io.to(p.id).emit('gameState', {
      roomId,
      mode: room.mode,
      side: room.side,
      started: room.started,
      winner: room.winner,
      players: room.players.map((pl, i) => ({
        id: pl.id,
        name: pl.name,
        cardCount: pl.hand.length,
        isTurn: i === room.currentTurn,
        calledUno: pl.calledUno,
        canBeCaught: pl.hand.length === 1 && !pl.calledUno && pl.id !== p.id
      })),
      hand: p.hand.map(c => getCardFace(c, room)),
      topCard: topFace,
      activeColor: room.activeColor,
      pendingDraw: room.pendingDraw,
      isMyTurn: idx === room.currentTurn && room.started && !room.winner,
      direction: room.direction,
      hostId: room.players[0]?.id,
      lastLog: room.lastLog,
      soundEvent
    });
  });
}

function removePlayerFromRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId || !rooms[roomId]) return;
  const room = rooms[roomId];
  const leavingPlayer = room.players.find(p => p.id === socket.id);
  const leavingName = leavingPlayer ? leavingPlayer.name : 'A player';

  room.players = room.players.filter(p => p.id !== socket.id);
  socket.leave(roomId);
  socket.data.roomId = null;

  if (room.players.length === 0) {
    delete rooms[roomId];
    return;
  }

  if (room.currentTurn >= room.players.length) room.currentTurn = 0;

  // If everyone else leaves during a live match, last player standing WINS!
  if (room.started && !room.winner && room.players.length === 1) {
    room.winner = room.players[0].name;
    room.pendingDraw = 0;
    room.lastLog = `🏆 Everyone left! ${room.winner} WINS!`;
    broadcastState(roomId, 'win');
    return;
  }

  room.lastLog = `${leavingName} left the room.`;
  broadcastState(roomId, null);
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name, mode }) => {
    const selectedMode = mode === 'flip' ? 'flip' : 'classic';
    const roomId = Math.random().toString(36).substring(2, 6).toUpperCase();
    rooms[roomId] = {
      mode: selectedMode,
      side: 'light',
      players: [{ id: socket.id, name: name?.trim() || 'Player 1', hand: [], calledUno: false }],
      deck: [],
      discardPile: [],
      activeColor: null,
      pendingDraw: 0,
      currentTurn: 0,
      direction: 1,
      started: false,
      winner: null,
      lastLog: `${selectedMode.toUpperCase()} room ready! Code: ${roomId}`
    };
    socket.join(roomId);
    socket.data.roomId = roomId;
    broadcastState(roomId, 'join');
  });

  socket.on('joinRoom', ({ roomId, name }) => {
    const id = (roomId || '').trim().toUpperCase();
    const room = rooms[id];
    if (!room) return socket.emit('errorMsg', 'Room not found!');
    if (room.started || room.winner) return socket.emit('errorMsg', 'Game already started! Cannot join.');
    if (room.players.length >= 6) return socket.emit('errorMsg', 'Room is full (max 6).');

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
    room.deck = createDeck(room.mode);
    room.discardPile = [];
    room.started = true;
    room.winner = null;
    room.direction = 1;
    room.pendingDraw = 0;
    room.currentTurn = 0;

    room.players.forEach(p => {
      p.hand = [];
      p.calledUno = false;
      for (let i = 0; i < 7; i++) p.hand.push(drawCard(room));
    });

    let first = drawCard(room);
    let face = getCardFace(first, room);
    while (face.color === 'wild' || ['draw1', 'draw2', 'draw5', 'skip', 'flip'].includes(face.value)) {
      room.deck.unshift(first);
      first = drawCard(room);
      face = getCardFace(first, room);
    }
    room.discardPile.push(first);
    room.activeColor = face.color;
    room.lastLog = `Match started! ${room.players[0].name}'s turn.`;
    broadcastState(roomId, 'play');
  });

  socket.on('playCard', ({ cardIndex, chosenColor }) => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner) return;

    const pIndex = room.players.findIndex(p => p.id === socket.id);
    if (pIndex !== room.currentTurn) return;

    const player = room.players[pIndex];
    const cardObj = player.hand[cardIndex];
    const face = getCardFace(cardObj, room);
    const topFace = getCardFace(room.discardPile[room.discardPile.length - 1], room);

    if (!cardObj || !isPlayable(face, topFace, room.activeColor, room.pendingDraw)) {
      return socket.emit('errorMsg', room.pendingDraw > 0 ? `Stack or take +${room.pendingDraw}!` : "Can't play that!");
    }

    player.hand.splice(cardIndex, 1);
    room.discardPile.push(cardObj);

    const fallbackColor = room.side === 'dark' ? 'pink' : 'red';
    room.activeColor = face.color === 'wild' ? (chosenColor || fallbackColor) : face.color;

    if (player.hand.length === 0) {
      room.winner = player.name;
      room.pendingDraw = 0;
      room.lastLog = `🏆 ${player.name} wins!`;
      broadcastState(roomId, 'win');
      return;
    }

    if (player.hand.length > 1) player.calledUno = false;

    let skip = 1;
    let sound = 'play';

    if (face.value === 'flip' && room.mode === 'flip') {
      room.side = room.side === 'light' ? 'dark' : 'light';
      const newTop = getCardFace(room.discardPile[room.discardPile.length - 1], room);
      room.activeColor = newTop.color === 'wild' ? (room.side === 'dark' ? 'pink' : 'red') : newTop.color;
      room.lastLog = `${player.name} FLIPPED to ${room.side.toUpperCase()} SIDE!`;
      sound = 'flip';
    } else if (face.value === 'skip') {
      skip = 2;
      room.lastLog = `${player.name} played SKIP!`;
      sound = 'skip';
    } else if (face.value === 'skipAll') {
      skip = 0; // Same player goes again!
      room.lastLog = `${player.name} SKIPPED EVERYONE! Go again!`;
      sound = 'skip';
    } else if (face.value === 'reverse') {
      if (room.players.length === 2) skip = 2;
      else room.direction *= -1;
      room.lastLog = `${player.name} reversed direction!`;
      sound = 'skip';
    } else if (face.value === 'draw1') {
      room.pendingDraw += 1;
      room.lastLog = `${player.name} stacked +1! (Total +${room.pendingDraw})`;
      sound = 'stack';
    } else if (face.value === 'draw2') {
      room.pendingDraw += 2;
      room.lastLog = `${player.name} stacked +2! (Total +${room.pendingDraw})`;
      sound = 'stack';
    } else if (face.value === 'draw4') {
      room.pendingDraw += 4;
      room.lastLog = `${player.name} stacked +4! (Total +${room.pendingDraw})`;
      sound = 'stack';
    } else if (face.value === 'draw5') {
      room.pendingDraw += 5;
      room.lastLog = `${player.name} dropped +5! (Total +${room.pendingDraw})`;
      sound = 'stack';
    } else {
      room.lastLog = `${player.name} played ${room.activeColor.toUpperCase()} ${face.value.toUpperCase()}`;
    }

    if (player.hand.length === 1 && !player.calledUno) room.lastLog += ' — Forgot UNO!';

    nextTurn(room, skip);
    broadcastState(roomId, sound);
  });

  socket.on('drawCard', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner) return;

    const pIndex = room.players.findIndex(p => p.id === socket.id);
    if (pIndex !== room.currentTurn) return;

    const player = room.players[pIndex];
    const count = room.pendingDraw > 0 ? room.pendingDraw : 1;
    for (let i = 0; i < count; i++) player.hand.push(drawCard(room));
    player.calledUno = false;

    room.lastLog = count > 1 ? `${player.name} took +${count} cards!` : `${player.name} collected a card.`;
    room.pendingDraw = 0;

    nextTurn(room, 1);
    broadcastState(roomId, 'draw');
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
    room.started = false;
    room.winner = null;
    room.pendingDraw = 0;
    room.side = 'light';
    room.players.forEach(p => { p.hand = []; p.calledUno = false; });
    room.lastLog = 'New match ready!';
    broadcastState(roomId, 'join');
  });

  socket.on('leaveRoom', () => removePlayerFromRoom(socket));
  socket.on('disconnect', () => removePlayerFromRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`UNO World Server on port ${PORT}`));
