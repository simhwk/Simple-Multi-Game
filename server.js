const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const ROUND_TIME_MS = 4000;
const LANES = ['left', 'center', 'right'];
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 10;

const rooms = {}; // code -> room

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms[code]);
  return code;
}

function publicPlayers(room) {
  return room.players.map(p => ({ id: p.id, name: p.name, score: p.score, connected: p.connected }));
}

function roomSummary(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    state: room.state,
    players: publicPlayers(room),
    roundNumber: room.roundNumber,
    totalRounds: room.players.length,
  };
}

function startRound(room) {
  if (room.roundNumber >= room.players.length) {
    room.state = 'ended';
    io.to(room.code).emit('game_ended', roomSummary(room));
    return;
  }

  const defender = room.players[room.roundNumber];
  room.round = {
    defenderId: defender.id,
    choices: {},
    timer: null,
  };
  room.roundNumber += 1;

  io.to(room.code).emit('round_start', {
    round: room.roundNumber,
    totalRounds: room.players.length,
    defenderId: defender.id,
    defenderName: defender.name,
    durationMs: ROUND_TIME_MS,
  });

  room.round.timer = setTimeout(() => resolveRound(room), ROUND_TIME_MS + 300);
}

function resolveRound(room) {
  const round = room.round;
  if (!round || room.state !== 'playing') return;
  clearTimeout(round.timer);

  // 제한시간 안에 선택 못한 사람은 랜덤 배정
  for (const p of room.players) {
    if (p.connected && !round.choices[p.id]) {
      round.choices[p.id] = LANES[Math.floor(Math.random() * LANES.length)];
    }
  }

  const defenderChoice = round.choices[round.defenderId];
  const defender = room.players.find(p => p.id === round.defenderId);
  const results = [];

  for (const p of room.players) {
    if (p.id === round.defenderId || !p.connected) continue;
    const choice = round.choices[p.id];
    const broke = choice !== defenderChoice;
    if (broke) p.score += 1;
    results.push({ id: p.id, name: p.name, choice, broke });
  }

  const blockedCount = results.filter(r => !r.broke).length;
  defender.score += blockedCount;

  const isLastRound = room.roundNumber >= room.players.length;

  io.to(room.code).emit('round_result', {
    defenderId: round.defenderId,
    defenderName: defender.name,
    defenderChoice,
    results,
    players: publicPlayers(room),
    isLastRound,
  });

  room.round = null;

  if (isLastRound) {
    room.state = 'ended';
    // 마지막 라운드 결과를 볼 시간을 준 뒤 최종 결과로 전환
    setTimeout(() => {
      io.to(room.code).emit('game_ended', roomSummary(room));
    }, 3500);
  }
}

io.on('connection', socket => {
  socket.on('create_room', ({ name } = {}) => {
    const code = generateRoomCode();
    const player = { id: socket.id, name: (name || '').slice(0, 12) || '플레이어', score: 0, connected: true };
    rooms[code] = {
      code,
      hostId: socket.id,
      players: [player],
      state: 'lobby',
      roundNumber: 0,
      round: null,
    };
    socket.join(code);
    socket.data.roomCode = code;
    socket.emit('room_joined', roomSummary(rooms[code]));
  });

  socket.on('join_room', ({ code, name } = {}) => {
    const room = rooms[(code || '').toUpperCase()];
    if (!room) return socket.emit('error_message', '존재하지 않는 방입니다.');
    if (room.state !== 'lobby') return socket.emit('error_message', '이미 시작된 게임입니다.');
    if (room.players.length >= MAX_PLAYERS) return socket.emit('error_message', `방이 가득 찼습니다 (최대 ${MAX_PLAYERS}명).`);

    const player = { id: socket.id, name: (name || '').slice(0, 12) || '플레이어', score: 0, connected: true };
    room.players.push(player);
    socket.join(room.code);
    socket.data.roomCode = room.code;

    io.to(room.code).emit('room_update', roomSummary(room));
    socket.emit('room_joined', roomSummary(room));
  });

  socket.on('start_game', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || room.hostId !== socket.id) return;
    if (room.players.length < MIN_PLAYERS) {
      return socket.emit('error_message', `최소 ${MIN_PLAYERS}명이 필요합니다.`);
    }
    room.state = 'playing';
    room.roundNumber = 0;
    room.players.forEach(p => (p.score = 0));
    startRound(room);
  });

  socket.on('choose', ({ lane } = {}) => {
    const room = rooms[socket.data.roomCode];
    if (!room || !room.round || !LANES.includes(lane)) return;
    if (room.round.choices[socket.id]) return;

    room.round.choices[socket.id] = lane;
    socket.emit('choice_ack', { lane });

    const active = room.players.filter(p => p.connected);
    if (active.every(p => room.round.choices[p.id])) {
      resolveRound(room);
    }
  });

  socket.on('next_round', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || room.hostId !== socket.id || room.state !== 'playing') return;
    startRound(room);
  });

  socket.on('play_again', () => {
    const room = rooms[socket.data.roomCode];
    if (!room || room.hostId !== socket.id) return;
    room.state = 'lobby';
    room.roundNumber = 0;
    room.round = null;
    room.players.forEach(p => (p.score = 0));
    io.to(room.code).emit('room_update', roomSummary(room));
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    if (!room) return;

    const player = room.players.find(p => p.id === socket.id);
    if (player) player.connected = false;

    if (room.hostId === socket.id) {
      const next = room.players.find(p => p.connected && p.id !== socket.id);
      if (next) room.hostId = next.id;
    }

    const stillConnected = room.players.some(p => p.connected);
    if (!stillConnected) {
      if (room.round?.timer) clearTimeout(room.round.timer);
      delete rooms[code];
      return;
    }

    io.to(code).emit('room_update', roomSummary(room));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`서버 실행: http://localhost:${PORT}`));
