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

function createDeck() {
  let deck = [];
  for (let color of COLORS) {
    for (let val of VALUES) {
      deck.push({ color, value: val });
      if (val !== '0') deck.push({ color, value: val });
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push({ color: 'wild', value: 'wild' });
    deck.push({ color: 'wild', value: 'draw4' });
  }
  return shuffle(deck);
}

function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function drawCard(room) {
  if (room.deck.length === 0) {
    const topCard = room.discardPile.pop();
    room.deck = shuffle(
      room.discardPile.map(c =>
        c.value === 'wild' || c.value === 'draw4' ? { color: 'wild', value: c.value } : c
      )
    );
    room.discardPile = [topCard];
  }
  return room.deck.pop();
}

function isPlayable(card, topCard, activeColor, pendingDraw) {
  if (pendingDraw > 0) {
    // Stacking rules: +2 on +2, +4 on +4 or +2
    if (topCard.value === 'draw2') return card.value === 'draw2' || card.value === 'draw4';
    if (topCard.value === 'draw4') return card.value === 'draw4';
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

function broadcastState(roomId, soundEvent = null) {
  const room = rooms[roomId];
  if (!room) return;

  room.players.forEach((p, idx) => {
    io.to(p.id).emit('gameState', {
      roomId,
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
      hand: p.hand,
      topCard: room.discardPile[room.discardPile.length - 1] || null,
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
  const wasTurn = room.players[room.currentTurn]?.id === socket.id;
  const leavingName = room.players.find(p => p.id === socket.id)?.name || 'A player';

  room.players = room.players.filter(p => p.id !== socket.id);
  socket.leave(roomId);
  socket.data.roomId = null;

  if (room.players.length === 0) {
    delete rooms[roomId];
    return;
  }

  if (room.currentTurn >= room.players.length) room.currentTurn = 0;
  if (room.started && room.players.length < 2 && !room.winner) {
    room.started = false;
    room.pendingDraw = 0;
    room.lastLog = `${leavingName} left. Waiting for more players.`;
  } else {
    room.lastLog = `${leavingName} left the room.`;
  }
  broadcastState(roomId, wasTurn ? 'draw' : null);
}

io.on('connection', (socket) => {
  socket.on('createRoom', (name) => {
    const roomId = Math.random().toString(36).substring(2, 6).toUpperCase();
    rooms[roomId] = {
      players: [{ id: socket.id, name: name?.trim() || 'Player 1', hand: [], calledUno: false }],
      deck: [],
      discardPile: [],
      activeColor: null,
      pendingDraw: 0,
      currentTurn: 0,
      direction: 1,
      started: false,
      winner: null,
      lastLog: 'Room ready! Share code ' + roomId
    };
    socket.join(roomId);
    socket.data.roomId = roomId;
    broadcastState(roomId, 'join');
  });

  socket.on('joinRoom', ({ roomId, name }) => {
    const id = (roomId || '').trim().toUpperCase();
    const room = rooms[id];
    if (!room) return socket.emit('errorMsg', 'Room not found! Check the 4-letter code.');
    if (room.started) return socket.emit('errorMsg', 'Game already in progress!');
    if (room.players.length >= 6) return socket.emit('errorMsg', 'Room is full (max 6 players).');

    const safeName = name?.trim() || `Player ${room.players.length + 1}`;
    room.players.push({ id: socket.id, name: safeName, hand: [], calledUno: false });
    room.lastLog = `${safeName} joined the table!`;
    socket.join(id);
    socket.data.roomId = id;
    broadcastState(id, 'join');
  });

  socket.on('startGame', () => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || room.players[0].id !== socket.id || room.players.length < 2) return;

    room.deck = createDeck();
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

    let firstCard = drawCard(room);
    while (firstCard.color === 'wild' || firstCard.value === 'draw2' || firstCard.value === 'skip') {
      room.deck.unshift(firstCard);
      firstCard = drawCard(room);
    }
    room.discardPile.push(firstCard);
    room.activeColor = firstCard.color;
    room.lastLog = `Game started! ${room.players[0].name}'s turn.`;
    broadcastState(roomId, 'start');
  });

  socket.on('playCard', ({ cardIndex, chosenColor }) => {
    const roomId = socket.data.roomId;
    const room = rooms[roomId];
    if (!room || !room.started || room.winner) return;

    const pIndex = room.players.findIndex(p => p.id === socket.id);
    if (pIndex !== room.currentTurn) return;

    const player = room.players[pIndex];
    const card = player.hand[cardIndex];
    const topCard = room.discardPile[room.discardPile.length - 1];

    if (!card || !isPlayable(card, topCard, room.activeColor, room.pendingDraw)) {
      return socket.emit('errorMsg', room.pendingDraw > 0 ? `Stack a draw card or take +${room.pendingDraw}!` : "Can't play that card!");
    }

    player.hand.splice(cardIndex, 1);
    room.discardPile.push(card);
    room.activeColor = card.color === 'wild' ? (chosenColor || 'red') : card.color;

    if (player.hand.length === 0) {
      room.winner = player.name;
      room.pendingDraw = 0;
      room.lastLog = `🏆 ${player.name} wins the match!`;
      broadcastState(roomId, 'win');
      return;
    }

    if (player.hand.length > 1) player.calledUno = false;

    let skip = 1;
    let sound = 'play';

    if (card.value === 'skip') {
      skip = 2;
      room.lastLog = `${player.name} played SKIP!`;
      sound = 'skip';
    } else if (card.value === 'reverse') {
      if (room.players.length === 2) skip = 2;
      else room.direction *= -1;
      room.lastLog = `${player.name} reversed direction!`;
      sound = 'skip';
    } else if (card.value === 'draw2') {
      room.pendingDraw += 2;
      room.lastLog = `${player.name} stacked +2! Total penalty: +${room.pendingDraw}`;
      sound = 'stack';
    } else if (card.value === 'draw4') {
      room.pendingDraw += 4;
      room.lastLog = `${player.name} stacked +4! Color: ${room.activeColor.toUpperCase()} (+${room.pendingDraw})`;
      sound = 'stack';
    } else {
      room.lastLog = `${player.name} played ${card.color.toUpperCase()} ${card.value.toUpperCase()}`;
    }

    if (player.hand.length === 1 && !player.calledUno) {
      room.lastLog += ` — Forgot UNO!`;
    }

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

    for (let i = 0; i < count; i++) {
      player.hand.push(drawCard(room));
    }
    player.calledUno = false;
    room.lastLog = count > 1
      ? `${player.name} took +${count} stacked cards!`
      : `${player.name} drew a card.`;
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
      room.lastLog = `${catcher.name} caught ${target.name}! +2 penalty cards!`;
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
    room.players.forEach(p => { p.hand = []; p.calledUno = false; });
    room.lastLog = 'New match ready! Waiting for host.';
    broadcastState(roomId, 'join');
  });

  socket.on('leaveRoom', () => removePlayerFromRoom(socket));
  socket.on('disconnect', () => removePlayerFromRoom(socket));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`UNO Pro running on port ${PORT}`));
