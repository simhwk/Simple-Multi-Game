const socket = io();

const LANE_LABEL = { left: '왼쪽', center: '중앙', right: '오른쪽' };

const views = {
  landing: document.getElementById('view-landing'),
  lobby: document.getElementById('view-lobby'),
  game: document.getElementById('view-game'),
  end: document.getElementById('view-end'),
};

function showView(name) {
  Object.values(views).forEach(v => v.classList.add('hidden'));
  views[name].classList.remove('hidden');
}

function setError(msg) {
  document.getElementById('error-message').textContent = msg || '';
}

let myId = null;
let currentRoom = null;
let timerInterval = null;
let hasChosenThisRound = false;

// ---------- 시작 화면 ----------

document.getElementById('btn-create').addEventListener('click', () => {
  const name = document.getElementById('input-name').value.trim();
  if (!name) return setError('닉네임을 입력하세요.');
  setError('');
  socket.emit('create_room', { name });
});

document.getElementById('btn-join').addEventListener('click', () => {
  const name = document.getElementById('input-name').value.trim();
  const code = document.getElementById('input-code').value.trim().toUpperCase();
  if (!name) return setError('닉네임을 입력하세요.');
  if (!code) return setError('초대 코드를 입력하세요.');
  setError('');
  socket.emit('join_room', { name, code });
});

// ---------- 소켓 이벤트 ----------

socket.on('connect', () => { myId = socket.id; });

socket.on('error_message', msg => setError(msg));

socket.on('room_joined', room => {
  myId = socket.id;
  currentRoom = room;
  renderLobby(room);
  showView('lobby');
});

socket.on('room_update', room => {
  currentRoom = room;
  if (room.state === 'lobby') {
    renderLobby(room);
    showView('lobby');
  }
});

socket.on('round_start', data => {
  currentRoom.roundNumber = data.round;
  currentRoom.totalRounds = data.totalRounds;
  showView('game');
  renderRoundStart(data);
});

socket.on('choice_ack', () => {
  hasChosenThisRound = true;
  document.getElementById('choice-status').textContent = '선택 완료! 다른 사람들을 기다리는 중...';
  document.querySelectorAll('.lane-btn').forEach(b => (b.disabled = true));
});

socket.on('round_result', data => {
  currentRoom.players = data.players;
  renderRoundResult(data);
});

socket.on('game_ended', room => {
  currentRoom = room;
  renderEnd(room);
  showView('end');
});

// ---------- 렌더링 ----------

function renderLobby(room) {
  document.getElementById('lobby-code').textContent = room.code;
  const list = document.getElementById('lobby-players');
  list.innerHTML = '';
  room.players.forEach(p => {
    const li = document.createElement('li');
    li.innerHTML = `<span>${escapeHtml(p.name)}${p.id === room.hostId ? '<span class="tag">방장</span>' : ''}${p.id === myId ? ' (나)' : ''}</span>`;
    list.appendChild(li);
  });

  const isHost = room.hostId === myId;
  document.getElementById('btn-start').classList.toggle('hidden', !isHost);
  document.getElementById('lobby-wait').classList.toggle('hidden', isHost);

  if (isHost && room.players.length < 3) {
    document.getElementById('btn-start').disabled = true;
    document.getElementById('btn-start').textContent = `게임 시작 (최소 3명 필요, 현재 ${room.players.length}명)`;
  } else if (isHost) {
    document.getElementById('btn-start').disabled = false;
    document.getElementById('btn-start').textContent = '게임 시작';
  }
}

document.getElementById('btn-start').addEventListener('click', () => {
  socket.emit('start_game');
});

function renderRoundStart(data) {
  hasChosenThisRound = false;
  document.getElementById('round-count').textContent = `라운드 ${data.round} / ${data.totalRounds}`;
  document.getElementById('result-box').classList.add('hidden');
  document.getElementById('choice-status').textContent = '';

  const banner = document.getElementById('role-banner');
  const isDefender = data.defenderId === myId;
  banner.classList.remove('attack', 'defend');
  if (isDefender) {
    banner.textContent = `🛡️ 당신 차례! 다들 어디로 뚫으려 할까요? 막을 방향을 고르세요.`;
    banner.classList.add('defend');
  } else {
    banner.textContent = `⚔️ ${data.defenderName}님이 수비 중! 뚫을 방향을 고르세요.`;
    banner.classList.add('attack');
  }

  document.querySelectorAll('.lane-btn').forEach(b => {
    b.disabled = false;
    b.classList.remove('selected');
  });

  renderScoreboard(currentRoom.players);
  startTimerBar(data.durationMs);
}

document.querySelectorAll('.lane-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (hasChosenThisRound) return;
    document.querySelectorAll('.lane-btn').forEach(b => b.classList.remove('selected'));
    btn.classList.add('selected');
    socket.emit('choose', { lane: btn.dataset.lane });
  });
});

function startTimerBar(durationMs) {
  clearInterval(timerInterval);
  const fill = document.getElementById('timer-fill');
  const start = Date.now();
  fill.style.width = '100%';
  timerInterval = setInterval(() => {
    const elapsed = Date.now() - start;
    const pct = Math.max(0, 100 - (elapsed / durationMs) * 100);
    fill.style.width = pct + '%';
    if (elapsed >= durationMs) clearInterval(timerInterval);
  }, 100);
}

function renderRoundResult(data) {
  clearInterval(timerInterval);
  document.getElementById('choice-status').textContent = '';
  document.querySelectorAll('.lane-btn').forEach(b => (b.disabled = true));

  const box = document.getElementById('result-box');
  box.classList.remove('hidden');

  document.getElementById('result-title').textContent =
    `${data.defenderName}님이 ${LANE_LABEL[data.defenderChoice]}을(를) 막았습니다!`;

  const list = document.getElementById('result-list');
  list.innerHTML = '';
  data.results.forEach(r => {
    const li = document.createElement('li');
    li.className = r.broke ? 'broke' : 'blocked';
    li.innerHTML = `<span>${escapeHtml(r.name)} · ${LANE_LABEL[r.choice]}</span><span>${r.broke ? '뚫음 +1' : '막힘'}</span>`;
    list.appendChild(li);
  });

  renderScoreboard(data.players);

  const isHost = currentRoom.hostId === myId;
  const nextBtn = document.getElementById('btn-next');
  const waitHost = document.getElementById('wait-host');

  if (data.isLastRound) {
    nextBtn.classList.add('hidden');
    waitHost.classList.remove('hidden');
    waitHost.textContent = '마지막 라운드! 최종 결과로 넘어가는 중...';
  } else {
    nextBtn.classList.toggle('hidden', !isHost);
    waitHost.classList.toggle('hidden', isHost);
    waitHost.textContent = '방장이 다음 라운드를 시작하길 기다리는 중...';
  }
}

document.getElementById('btn-next').addEventListener('click', () => {
  socket.emit('next_round');
});

function renderScoreboard(players) {
  const list = document.getElementById('scoreboard');
  list.innerHTML = '';
  [...players]
    .sort((a, b) => b.score - a.score)
    .forEach(p => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${escapeHtml(p.name)}${p.id === myId ? ' (나)' : ''}</span><span class="score">${p.score}</span>`;
      list.appendChild(li);
    });
}

function renderEnd(room) {
  const list = document.getElementById('final-ranking');
  list.innerHTML = '';
  [...room.players]
    .sort((a, b) => b.score - a.score)
    .forEach((p, i) => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${i + 1}위 · ${escapeHtml(p.name)}${p.id === myId ? ' (나)' : ''}</span><span class="score">${p.score}</span>`;
      list.appendChild(li);
    });

  const isHost = room.hostId === myId;
  document.getElementById('btn-again').classList.toggle('hidden', !isHost);
  document.getElementById('end-wait').classList.toggle('hidden', isHost);
}

document.getElementById('btn-again').addEventListener('click', () => {
  socket.emit('play_again');
});

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
