const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

const CARD_LABELS = {
  EXPLODING: '💣 Exploding Kitten',
  DEFUSE: '🛡️ Defuse',
  SKIP: '⏭️ Skip',
  ATTACK: '⚔️ Attack',
  SHUFFLE: '🔀 Shuffle',
  SEE_FUTURE: '🔮 See the Future',
  FAVOR: '🙏 Favor',
  CAT_TACO: '🌮 Taco Cat',
  CAT_MELON: '🍉 Cattermelon',
  CAT_POTATO: '🥔 Hairy Potato Cat'
};

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createDeck(playerCount) {
  const deck = [];
  const add = (type, count) => {
    for (let i = 0; i < count; i++) deck.push(type);
  };
  add('SKIP', 4);
  add('ATTACK', 4);
  add('SHUFFLE', 4);
  add('SEE_FUTURE', 5);
  add('FAVOR', 4);
  add('CAT_TACO', 4);
  add('CAT_MELON', 4);
  add('CAT_POTATO', 4);
  shuffle(deck);
  return deck;
}

function getPublicState(room) {
  return {
    code: room.code,
    started: room.started,
    winner: room.winner,
    deckCount: room.deck.length,
    discardTop: room.discard[room.discard.length - 1] || null,
    currentPlayerId: room.players[room.turnIndex]?.id || null,
    turnsRemaining: room.turnsRemaining,
    pendingDefusePlayerId: room.pendingDefusePlayerId,
    logs: room.logs.slice(-8),
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      alive: p.alive,
      cardCount: p.hand.length
    }))
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('state', getPublicState(room));
  for (const p of room.players) {
    io.to(p.id).emit('hand', p.hand);
  }
}

function log(room, msg) {
  room.logs.push(msg);
  if (room.logs.length > 30) room.logs.shift();
}

function nextTurn(room, forceNext = false) {
  const alivePlayers = room.players.filter(p => p.alive);
  if (alivePlayers.length <= 1) {
    room.winner = alivePlayers[0]?.name || 'Nobody';
    log(room, `🏆 ${room.winner} wins the game!`);
    return;
  }

  if (!forceNext && room.turnsRemaining > 1) {
    room.turnsRemaining--;
    return;
  }

  room.turnsRemaining = 1;
  do {
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
  } while (!room.players[room.turnIndex].alive);
}

io.on('connection', socket => {
  socket.on('createRoom', ({ name }) => {
    const code = generateRoomCode();
    const room = {
      code,
      started: false,
      winner: null,
      deck: [],
      discard: [],
      players: [{ id: socket.id, name: name || 'Player 1', alive: true, hand: [] }],
      turnIndex: 0,
      turnsRemaining: 1,
      pendingDefusePlayerId: null,
      logs: [`Room ${code} created by ${name || 'Player 1'}.`]
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.emit('joined', { code, id: socket.id });
    broadcastRoom(room);
  });

  socket.on('joinRoom', ({ code, name }) => {
    const cleanCode = (code || '').trim().toUpperCase();
    const room = rooms.get(cleanCode);
    if (!room) return socket.emit('errorMsg', 'Room not found. Check the code.');
    if (room.started) return socket.emit('errorMsg', 'Game already started.');
    if (room.players.length >= 5) return socket.emit('errorMsg', 'Room is full (max 5).');

    room.players.push({ id: socket.id, name: name || `Player ${room.players.length + 1}`, alive: true, hand: [] });
    socket.join(cleanCode);
    socket.data.roomCode = cleanCode;
    log(room, `${name || 'Player'} joined the room.`);
    socket.emit('joined', { code: cleanCode, id: socket.id });
    broadcastRoom(room);
  });

  socket.on('startGame', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.started) return;
    if (room.players.length < 2) return socket.emit('errorMsg', 'Need at least 2 players to start.');

    room.started = true;
    room.winner = null;
    room.deck = createDeck(room.players.length);
    room.discard = [];
    room.turnIndex = 0;
    room.turnsRemaining = 1;
    room.pendingDefusePlayerId = null;

    // Deal 1 Defuse + 4 cards to each player
    for (const p of room.players) {
      p.alive = true;
      p.hand = ['DEFUSE'];
      for (let i = 0; i < 4; i++) p.hand.push(room.deck.pop());
    }

    // Add extra Defuses + (players - 1) Exploding Kittens
    const extraDefuses = Math.max(0, 6 - room.players.length);
    for (let i = 0; i < extraDefuses; i++) room.deck.push('DEFUSE');
    for (let i = 0; i < room.players.length - 1; i++) room.deck.push('EXPLODING');
    shuffle(room.deck);

    log(room, `Game started with ${room.players.length} players!`);
    broadcastRoom(room);
  });

  socket.on('playCard', ({ cardIndex, targetId }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.started || room.winner || room.pendingDefusePlayerId) return;
    const current = room.players[room.turnIndex];
    if (current.id !== socket.id) return;

    const card = current.hand[cardIndex];
    if (!card || card === 'DEFUSE' || card === 'EXPLODING') return;

    // Cat cards require a pair to steal
    if (card.startsWith('CAT_')) {
      const otherIndex = current.hand.findIndex((c, idx) => c === card && idx !== cardIndex);
      if (otherIndex === -1) return socket.emit('errorMsg', 'You need 2 matching Cat cards to play them!');
      const target = room.players.find(p => p.id === targetId && p.alive && p.id !== current.id && p.hand.length > 0);
      if (!target) return socket.emit('errorMsg', 'Select a valid player with cards to steal from.');

      // Remove both cards
      const high = Math.max(cardIndex, otherIndex);
      const low = Math.min(cardIndex, otherIndex);
      current.hand.splice(high, 1);
      current.hand.splice(low, 1);
      room.discard.push(card, card);

      const stealIdx = Math.floor(Math.random() * target.hand.length);
      const stolen = target.hand.splice(stealIdx, 1)[0];
      current.hand.push(stolen);
      log(room, `${current.name} played 2x ${CARD_LABELS[card]} and stole a card from ${target.name}!`);
      return broadcastRoom(room);
    }

    current.hand.splice(cardIndex, 1);
    room.discard.push(card);

    if (card === 'SKIP') {
      log(room, `${current.name} played Skip.`);
      nextTurn(room);
    } else if (card === 'ATTACK') {
      log(room, `${current.name} played Attack! Next player takes 2 turns.`);
      room.turnsRemaining = 2;
      nextTurn(room, true);
    } else if (card === 'SHUFFLE') {
      shuffle(room.deck);
      log(room, `${current.name} shuffled the deck.`);
    } else if (card === 'SEE_FUTURE') {
      const top3 = room.deck.slice(-3).reverse().map(c => CARD_LABELS[c]);
      socket.emit('future', top3);
      log(room, `${current.name} peeked at the top 3 cards.`);
    } else if (card === 'FAVOR') {
      const target = room.players.find(p => p.id === targetId && p.alive && p.id !== current.id && p.hand.length > 0);
      if (target) {
        const giveIdx = Math.floor(Math.random() * target.hand.length);
        const given = target.hand.splice(giveIdx, 1)[0];
        current.hand.push(given);
        log(room, `${current.name} used Favor on ${target.name} and took a card.`);
      } else {
        log(room, `${current.name} played Favor (no valid target).`);
      }
    }

    broadcastRoom(room);
  });

  socket.on('drawCard', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !room.started || room.winner || room.pendingDefusePlayerId) return;
    const current = room.players[room.turnIndex];
    if (current.id !== socket.id) return;

    const drawn = room.deck.pop();
    if (!drawn) return;

    if (drawn === 'EXPLODING') {
      const defuseIdx = current.hand.indexOf('DEFUSE');
      if (defuseIdx !== -1) {
        current.hand.splice(defuseIdx, 1);
        room.discard.push('DEFUSE');
        room.pendingDefusePlayerId = current.id;
        log(room, `💥 ${current.name} drew an Exploding Kitten and used a Defuse!`);
        socket.emit('defusePrompt', room.deck.length);
      } else {
        current.alive = false;
        room.discard.push('EXPLODING');
        log(room, `💀 ${current.name} exploded!`);
        nextTurn(room, true);
      }
    } else {
      current.hand.push(drawn);
      log(room, `${current.name} drew a card.`);
      nextTurn(room);
    }

    broadcastRoom(room);
  });

  socket.on('insertKitten', ({ position }) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.pendingDefusePlayerId !== socket.id) return;

    // 0 = top of deck, deck.length = bottom
    const pos = Math.max(0, Math.min(room.deck.length, Number(position) || 0));
    const insertIndex = room.deck.length - pos;
    room.deck.splice(insertIndex, 0, 'EXPLODING');
    room.pendingDefusePlayerId = null;

    log(room, `The Exploding Kitten was secretly put back into the deck.`);
    nextTurn(room);
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    if (!code || !rooms.has(code)) return;
    const room = rooms.get(code);
    const player = room.players.find(p => p.id === socket.id);
    if (player) {
      log(room, `${player.name} disconnected.`);
      if (!room.started) {
        room.players = room.players.filter(p => p.id !== socket.id);
      } else {
        player.alive = false;
        if (room.players[room.turnIndex]?.id === socket.id) nextTurn(room, true);
      }
      if (room.players.length === 0) rooms.delete(code);
      else broadcastRoom(room);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Exploding Kittens running on http://localhost:${PORT}`));
