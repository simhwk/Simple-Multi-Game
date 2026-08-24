/* 포탄 대전 - 클라이언트 */
const S = window.Shared;
const $ = (id) => document.getElementById(id);

const state = {
  ws: null, id: null, token: null, code: null,
  players: [], phase: 'lobby', terrain: null,
  wind: 0, round: 0, deadline: 0,
  settings: { aimSeconds: 15, moveSeconds: 8, guide: 1 / 3 },
  aim: { angle: 60, power: 60 }, locked: false,
  weaponOffer: null, weapon: 'basic',
  moveDist: 0, moveLocked: false, moveDragged: false, moveAnim: null,
  anim: null, popups: [], emotePopups: [], myLastImpact: null,
  guideCache: null, connected: false, dragged: false,
};

const me = () => state.players.find((p) => p.id === state.id);

/* ------------------------------------------------------------- 통신 */

function connect(onOpen) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}`);
  state.ws = ws;
  ws.onopen = () => { state.connected = true; onOpen && onOpen(); };
  ws.onmessage = (e) => { try { handle(JSON.parse(e.data)); } catch (_) {} };
  ws.onclose = () => {
    state.connected = false;
    if (state.code) showOverlay('연결이 끊겼어요', '다시 연결하는 중…');
    setTimeout(() => { if (state.token && state.code) connect(() => send('rejoin', { code: state.code, token: state.token })); }, 1200);
  };
}

function send(type, data) {
  if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify({ type, ...data }));
}

function handle(m) {
  switch (m.type) {
    case 'joined':
      state.id = m.id; state.token = m.token; state.code = m.code;
      localStorage.setItem('ptn', JSON.stringify({ code: m.code, token: m.token }));
      history.replaceState(null, '', '#' + m.code);
      hideOverlay();
      break;

    case 'room':
      applyRoom(m.room);
      break;

    case 'matchStart':
      state.terrain = Int16Array.from(m.terrain);
      state.myLastImpact = null;
      applyRoom(m.room);
      break;

    case 'moveStart':
      state.terrain = Int16Array.from(m.terrain);
      state.round = m.round; state.deadline = m.deadline;
      state.moveLocked = false; state.moveDist = 0; state.moveDragged = false; state.moveAnim = null;
      state.popups = [];
      applyRoom(m.room);
      hideOverlay();
      setMoveButton(false);
      break;

    case 'moveResolve':
      startMoveAnim(m);
      break;

    case 'roundStart':
      state.terrain = Int16Array.from(m.terrain);
      state.wind = m.wind; state.round = m.round; state.deadline = m.deadline;
      state.locked = false; state.anim = null; state.popups = []; state.dragged = false;
      state.weaponOffer = m.weaponOffer || null; state.weapon = 'basic'; state.guideCache = null;
      applyRoom(m.room);
      hideOverlay();
      setFireButton(false);
      renderWeaponButtons();
      break;

    case 'progress':
      $('lockLabel').dataset.locked = `${m.locked}/${m.total}`;
      break;

    case 'resolve':
      startAnim(m);
      break;

    case 'gameOver': {
      applyRoom(m.room);
      if (m.winnerTeam) {
        const mates = m.room.players.filter((p) => p.team === m.winnerTeam);
        const mine = mates.some((p) => p.id === state.id);
        showOverlay(`${m.winnerTeam}팀 승리` + (mine ? ' — 우리 팀!' : ''),
                    mates.map((p) => p.nick).join(', '),
                    isHost());
      } else {
        const w = m.room.players.find((p) => p.id === m.winnerId);
        const mine = m.winnerId === state.id;
        showOverlay(w ? (mine ? '내가 이겼다!' : `${w.nick} 승리`) : '전멸',
                    w ? `${w.nick} · ${w.wins}승` : '아무도 남지 않았어요',
                    isHost());
      }
      break;
    }

    case 'emote':
      state.emotePopups.push({ x: m.x, y: m.y, emoji: m.emoji, nick: m.nick, t0: performance.now() });
      break;

    case 'aborted':
      applyRoom(m.room);
      hideOverlay();
      $('lobbyMsg').textContent = m.reason || '';
      break;

    case 'error':
      $('homeMsg').textContent = m.message;
      $('lobbyMsg').textContent = m.message;
      if (/방이 없|자리를 찾을/.test(m.message)) { localStorage.removeItem('ptn'); state.code = null; showScreen('home'); }
      break;
  }
}

const isHost = () => { const p = me(); return !!(p && p.host); };

function applyRoom(room) {
  state.players = room.players;
  state.phase = room.phase;
  state.settings = room.settings;
  if (room.wind !== undefined) state.wind = room.wind;
  if (room.round) state.round = room.round;
  if (room.deadline) state.deadline = room.deadline;

  if (room.phase === 'lobby') { showScreen('lobby'); renderLobby(room); }
  else showScreen('game');

  const p = me();
  if (p) {
    $('myNick').textContent = p.nick;
    $('myHp').style.width = Math.max(0, p.hp) + '%';
    $('myHp').style.background = p.hp > 55 ? '#51cf66' : p.hp > 25 ? '#ffd43b' : '#ff5c5c';
    $('myHpNum').textContent = Math.max(0, p.hp);
  }

  const inRound = state.phase === 'moving' || state.phase === 'aiming' || state.phase === 'firing';
  const spectating = inRound && p && !p.alive;
  $('specRow').classList.toggle('hidden', !spectating);
  $('moveRow').classList.toggle('hidden', spectating || state.phase !== 'moving');
  $('padRow').classList.toggle('hidden', spectating || state.phase === 'moving');
}

/* ------------------------------------------------------------- 화면 전환 */

function showScreen(name) {
  for (const s of ['home', 'lobby', 'game']) $(s).classList.toggle('hidden', s !== name);
}
function showOverlay(title, sub, showAgain) {
  $('ovTitle').textContent = title;
  $('ovSub').textContent = sub || '';
  $('btnAgain').classList.toggle('hidden', !showAgain);
  $('overlay').classList.remove('hidden');
}
function hideOverlay() { $('overlay').classList.add('hidden'); }

function renderLobby(room) {
  $('lobbyCode').textContent = room.code;
  const list = $('playerList');
  list.innerHTML = '';
  for (const p of room.players) {
    const el = document.createElement('div');
    el.className = 'chip' + (p.connected ? '' : ' off');
    el.innerHTML = `<span class="dot" style="background:${p.color}"></span>${p.nick}` +
      (p.host ? ' 👑' : '') + (p.wins ? ` <b>${p.wins}승</b>` : '');
    list.appendChild(el);
  }
  const host = isHost();
  $('hostBox').classList.toggle('hidden', !host);
  $('btnStart').classList.toggle('hidden', !host);
  $('setTime').value = String(room.settings.aimSeconds);
  $('setMoveTime').value = String(room.settings.moveSeconds);
  $('setGuide').value = String(room.settings.guide);
  $('setTeams').value = room.settings.teams ? '1' : '0';
  const n = room.players.filter((p) => p.connected).length;
  $('btnStart').disabled = n < 2;
  $('lobbyMsg').textContent = n < 2 ? '2명 이상 모이면 시작할 수 있어요' : '';
}

/* ------------------------------------------------------------- 발사 연출 */

function startAnim(m) {
  const preTanks = state.players.filter((p) => p.alive).map((p) => ({ id: p.id, x: p.x, y: p.y, alive: true }));
  const shots = m.shots.map((s) => {
    const trace = s.weapon === 'pierce' ? S.tracePierce : s.weapon === 'homing' ? S.traceHoming : S.traceShot;
    const r = trace(s.x, s.y, s.vx, s.vy, m.wind, state.terrain, preTanks, s.id);
    const pl = state.players.find((p) => p.id === s.id);
    return { pts: r.pts, hit: r.hit, flightTime: r.flightTime, weapon: s.weapon, color: pl ? pl.color : '#fff', exploded: false };
  });
  const maxFlight = shots.reduce((a, s) => Math.max(a, s.flightTime), 0);
  state.anim = { t0: performance.now(), shots, maxFlight };
  state.phase = 'firing';

  setTimeout(() => {
    state.terrain = Int16Array.from(m.terrain);
    state.popups = m.log.map((l) => {
      const p = m.room.players.find((x) => x.id === l.to);
      return p ? { x: p.x, y: p.y, dmg: l.dmg, kind: l.kind, t0: performance.now() } : null;
    }).filter(Boolean);
    const mine = m.shots.find((s) => s.id === state.id);
    if (mine) state.myLastImpact = { x: mine.hit.x, y: mine.hit.y };
    applyRoom(m.room);
    state.anim = null;
  }, maxFlight * 1000 + 500);
}

function startMoveAnim(m) {
  state.moveAnim = { t0: performance.now(), dur: m.animMs, moves: m.moves };

  setTimeout(() => {
    state.popups = m.moves.filter((mv) => mv.dmg > 0).map((mv) => ({
      x: mv.toX, y: mv.toY, dmg: mv.dmg, kind: 'fall', t0: performance.now(),
    }));
    applyRoom(m.room);
    state.moveAnim = null;
  }, m.animMs);
}

/* ------------------------------------------------------------- 렌더링 */

const cv = $('cv');
const ctx = cv.getContext('2d');
const view = { scale: 1, ox: 0, oy: 0, dpr: 1, w: 0, h: 0 };

function resize() {
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(r.width * dpr));
  const h = Math.max(1, Math.round(r.height * dpr));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  view.dpr = dpr; view.w = r.width; view.h = r.height;
  view.scale = Math.min(r.width / S.W, r.height / S.H);
  view.ox = (r.width - S.W * view.scale) / 2;
  // 세로로 남는 공간은 위쪽(하늘)에 몰아준다. 포탄이 높이 날아가도 화면 안에 보인다.
  view.oy = r.height - S.H * view.scale;
}

function guideTrace() {
  const p = me();
  if (!p || !p.alive || !state.terrain) return null;
  const key = `${state.aim.angle}|${state.aim.power}|${state.wind}|${state.round}|${p.x}|${p.y}|${state.weapon}`;
  if (state.guideCache && state.guideCache.key === key) return state.guideCache.r;
  const mz = S.muzzle({ x: p.x, y: p.y }, state.aim.angle);
  const v = S.aimToVelocity(state.aim.angle, state.aim.power);
  const tanks = state.players.filter((x) => x.alive).map((x) => ({ id: x.id, x: x.x, y: x.y, alive: true }));
  const trace = state.weapon === 'pierce' ? S.tracePierce : state.weapon === 'homing' ? S.traceHoming : S.traceShot;
  const r = trace(mz.x, mz.y, v.vx, v.vy, state.wind, state.terrain, tanks, state.id);
  state.guideCache = { key, r };
  return r;
}

function renderWeaponButtons() {
  const btn = $('btnSpecial');
  if (state.weaponOffer) {
    const meta = S.WEAPON_META[state.weaponOffer];
    btn.textContent = meta.name;
    btn.title = meta.desc;
    btn.dataset.weapon = state.weaponOffer;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
  document.querySelectorAll('.wbtn').forEach((b) => b.classList.toggle('active', b.dataset.weapon === state.weapon));
}

function draw(now) {
  resize();
  const { dpr, scale, ox, oy } = view;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const sky = ctx.createLinearGradient(0, 0, 0, view.h);
  sky.addColorStop(0, '#1b2b4d'); sky.addColorStop(1, '#2a3f63');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, view.w, view.h);

  if (!state.terrain) return;
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, ox * dpr, oy * dpr);

  // 지형
  const t = state.terrain;
  ctx.beginPath();
  ctx.moveTo(0, S.H + 120);
  for (let x = 0; x < S.W; x++) ctx.lineTo(x, t[x]);
  ctx.lineTo(S.W, S.H + 120);
  ctx.closePath();
  const g = ctx.createLinearGradient(0, 200, 0, S.H);
  g.addColorStop(0, '#4d6b3f'); g.addColorStop(0.12, '#3a5431'); g.addColorStop(1, '#22301d');
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = '#6b8f56'; ctx.lineWidth = 2; ctx.stroke();

  // 내 지난 착탄 지점
  if (state.myLastImpact) {
    const { x, y } = state.myLastImpact;
    ctx.strokeStyle = 'rgba(255,212,59,.8)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x - 7, y - 7); ctx.lineTo(x + 7, y + 7);
    ctx.moveTo(x + 7, y - 7); ctx.lineTo(x - 7, y + 7); ctx.stroke();
  }

  // 조준 보조선 (궤적의 앞부분만)
  if (state.phase === 'aiming' && !state.locked && state.settings.guide > 0) {
    const r = guideTrace();
    if (r) {
      const total = r.pts.length / 2;
      const shown = Math.max(2, Math.floor(total * state.settings.guide));
      ctx.lineWidth = 2.5; ctx.lineCap = 'round';
      for (let i = 1; i < shown; i += 4) {
        const a = 1 - i / shown;
        ctx.strokeStyle = `rgba(255,255,255,${(a * 0.75).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(r.pts[(i - 1) * 2], r.pts[(i - 1) * 2 + 1]);
        ctx.lineTo(r.pts[i * 2], r.pts[i * 2 + 1]);
        ctx.stroke();
      }
    }
  }

  // 탱크
  const moveT = state.moveAnim ? Math.min(1, (now - state.moveAnim.t0) / state.moveAnim.dur) : 1;
  const ease = 1 - Math.pow(1 - moveT, 3);
  for (const p of state.players) {
    if (!p.alive) continue;
    const isMe = p.id === state.id;
    const mv = state.moveAnim && state.moveAnim.moves.find((x) => x.id === p.id);
    const px = mv ? mv.fromX + (mv.toX - mv.fromX) * ease : p.x;
    const py = mv ? mv.fromY + (mv.toY - mv.fromY) * ease : p.y;

    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(px, py - S.TANK_R * 0.6, S.TANK_R, Math.PI, 0);
    ctx.rect(px - S.TANK_R, py - S.TANK_R * 0.6, S.TANK_R * 2, S.TANK_R * 0.6);
    ctx.fill();

    // 포신: 내 것만 실제 각도로 보인다
    const ang = isMe ? state.aim.angle : (px < S.W / 2 ? 60 : 120);
    const rad = (ang * Math.PI) / 180;
    ctx.strokeStyle = isMe ? '#fff' : 'rgba(255,255,255,.45)';
    ctx.lineWidth = 5; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(px, py - S.TANK_R - 2);
    ctx.lineTo(px + Math.cos(rad) * 26, py - S.TANK_R - 2 - Math.sin(rad) * 26);
    ctx.stroke();

    // 체력바 + 이름
    const bw = 46;
    ctx.fillStyle = 'rgba(0,0,0,.5)';
    ctx.fillRect(px - bw / 2, py - 46, bw, 7);
    ctx.fillStyle = p.hp > 55 ? '#51cf66' : p.hp > 25 ? '#ffd43b' : '#ff5c5c';
    ctx.fillRect(px - bw / 2, py - 46, bw * Math.max(0, p.hp) / 100, 7);
    ctx.font = '700 16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.55)';
    const tag = (p.locked && state.phase === 'aiming') || (p.moveLocked && state.phase === 'moving') ? ' ✓' : '';
    const teamTag = p.team ? `[${p.team}] ` : '';
    const label = teamTag + p.nick + tag;
    ctx.strokeText(label, px, py - 54);
    ctx.fillStyle = isMe ? '#ffd43b' : 'rgba(232,237,247,.9)';
    ctx.fillText(label, px, py - 54);
  }

  // 포탄 + 폭발
  if (state.anim) {
    const el = (now - state.anim.t0) / 1000;
    for (const s of state.anim.shots) {
      if (el < s.flightTime) {
        const i = Math.min(Math.floor(el / S.DT), s.pts.length / 2 - 1);
        const x = s.pts[i * 2], y = s.pts[i * 2 + 1];
        ctx.strokeStyle = s.color + 'aa'; ctx.lineWidth = 2;
        ctx.beginPath();
        const from = Math.max(0, i - 14);
        ctx.moveTo(s.pts[from * 2], s.pts[from * 2 + 1]);
        for (let k = from + 1; k <= i; k++) ctx.lineTo(s.pts[k * 2], s.pts[k * 2 + 1]);
        ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fill();
      } else {
        if (!s.exploded) { s.exploded = true; S.carve(state.terrain, s.hit.x, s.hit.y, S.CARVE_R); }
        const age = el - s.flightTime;
        if (age < 0.45) {
          const k = age / 0.45;
          ctx.fillStyle = `rgba(255,${Math.round(200 - k * 140)},60,${(1 - k) * 0.9})`;
          ctx.beginPath(); ctx.arc(s.hit.x, s.hit.y, 8 + k * 44, 0, Math.PI * 2); ctx.fill();
        }
      }
    }
  }

  // 데미지 숫자
  state.popups = state.popups.filter((p) => now - p.t0 < 1300);
  for (const p of state.popups) {
    const k = (now - p.t0) / 1300;
    ctx.globalAlpha = 1 - k;
    ctx.font = '800 22px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = p.kind === 'fall' ? '#ffa94d' : '#ff6b6b';
    ctx.fillText(p.kind === 'pit' ? '추락!' : `-${p.dmg}`, p.x, p.y - 56 - k * 26);
    ctx.globalAlpha = 1;
  }

  // 응원 이모지
  state.emotePopups = state.emotePopups.filter((e) => now - e.t0 < 1600);
  for (const e of state.emotePopups) {
    const k = (now - e.t0) / 1600;
    ctx.globalAlpha = k < 0.8 ? 1 : 1 - (k - 0.8) / 0.2;
    ctx.font = '30px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(e.emoji, e.x, e.y - 70 - k * 40);
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(232,237,247,.85)';
    ctx.fillText(e.nick, e.x, e.y - 46 - k * 40);
    ctx.globalAlpha = 1;
  }
}

/* ------------------------------------------------------------- HUD */

function updateHud() {
  $('roundLabel').textContent = 'R' + state.round;
  const w = state.wind;
  $('windLabel').textContent = state.phase === 'moving'
    ? '이동 단계'
    : (w === 0 ? '바람 없음' : `바람 ${w > 0 ? '▶' : '◀'} ${Math.abs(w)}`);
  const left = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
  const lk = $('lockLabel').dataset.locked || '';
  $('lockLabel').textContent = (state.phase === 'aiming' || state.phase === 'moving')
    ? `${lk} ${left}초` : (state.phase === 'firing' ? '발사!' : '');
  $('numAngle').textContent = Math.round(state.aim.angle);
  $('numPower').textContent = Math.round(state.aim.power);
  const p = me();
  const canAim = state.phase === 'aiming' && p && p.alive && !state.locked;
  $('pad').classList.toggle('armed', !!canAim);
  $('padHint').style.display = canAim && !state.dragged ? '' : 'none';
  $('btnFire').disabled = !canAim;
  document.querySelectorAll('.wbtn').forEach((b) => { b.disabled = !canAim; });

  const canMove = state.phase === 'moving' && p && p.alive && !state.moveLocked;
  $('moveTrack').classList.toggle('armed', !!canMove);
  $('numMove').textContent = Math.round(state.moveDist);
  $('btnMove').disabled = !canMove;
  $('btnStay').disabled = !canMove;
}

function syncKnob() {
  const r = pad.getBoundingClientRect();
  const R = r.width / 2 - 6;
  const rad = (state.aim.angle * Math.PI) / 180;
  const k = (state.aim.power / 100) * R;
  knob.style.transform = `translate(${(-Math.cos(rad) * k).toFixed(1)}px, ${(Math.sin(rad) * k).toFixed(1)}px)`;
}

function syncMoveKnob() {
  const r = moveTrack.getBoundingClientRect();
  const R = r.width / 2 - 20;
  const kx = (state.moveDist / S.MAX_MOVE_DIST) * R;
  moveKnob.style.transform = `translate(calc(-50% + ${kx.toFixed(1)}px), -50%)`;
}

function loop(now) {
  draw(now); updateHud();
  if (!dragging) syncKnob();
  if (!moveDragging) syncMoveKnob();
  requestAnimationFrame(loop);
}

/* ------------------------------------------------------------- 조준 입력 */

const pad = $('pad'), knob = $('knob');
let dragging = false;

function padPoint(e) {
  const r = pad.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const dx = e.clientX - cx, dy = e.clientY - cy;
  const R = r.width / 2 - 6;
  const dist = Math.hypot(dx, dy);
  const cl = Math.min(1, dist / R);

  // 새총처럼 당긴 반대 방향으로 쏜다
  let ang = (Math.atan2(dy, -dx) * 180) / Math.PI;
  if (ang < 0) ang = -dx > 0 ? 0 : 180;
  if (dist > 4) state.aim.angle = Math.max(0, Math.min(180, ang));
  state.aim.power = Math.round(cl * 100);

  const kx = (dx / (dist || 1)) * cl * R, ky = (dy / (dist || 1)) * cl * R;
  knob.style.transform = `translate(${kx}px, ${ky}px)`;
  state.dragged = true;
  state.guideCache = null;
  sendAim();
}

function sendAim() { send('aim', { angle: state.aim.angle, power: state.aim.power }); }

pad.addEventListener('pointerdown', (e) => {
  if ($('btnFire').disabled) return;
  dragging = true; pad.setPointerCapture(e.pointerId); padPoint(e); e.preventDefault();
});
pad.addEventListener('pointermove', (e) => { if (dragging) { padPoint(e); e.preventDefault(); } });
pad.addEventListener('pointerup', () => { dragging = false; });
pad.addEventListener('pointercancel', () => { dragging = false; });

document.querySelectorAll('[data-adj]').forEach((b) => {
  b.addEventListener('click', () => {
    if ($('btnFire').disabled) return;
    const [k, d] = [b.dataset.adj[0], Number(b.dataset.adj.slice(1))];
    if (k === 'a') state.aim.angle = Math.max(0, Math.min(180, state.aim.angle + d));
    else state.aim.power = Math.max(0, Math.min(100, state.aim.power + d));
    sendAim();
  });
});

window.addEventListener('keydown', (e) => {
  if ($('game').classList.contains('hidden')) return;
  const step = e.shiftKey ? 5 : 1;

  if (state.phase === 'moving') {
    if (e.key === 'ArrowLeft') state.moveDist = Math.max(-S.MAX_MOVE_DIST, state.moveDist - step * 4);
    else if (e.key === 'ArrowRight') state.moveDist = Math.min(S.MAX_MOVE_DIST, state.moveDist + step * 4);
    else if (e.key === ' ') { confirmMove(); return; }
    else return;
    e.preventDefault();
    sendMove();
    return;
  }

  if (e.key === 'ArrowLeft') state.aim.angle = Math.min(180, state.aim.angle + step);
  else if (e.key === 'ArrowRight') state.aim.angle = Math.max(0, state.aim.angle - step);
  else if (e.key === 'ArrowUp') state.aim.power = Math.min(100, state.aim.power + step);
  else if (e.key === 'ArrowDown') state.aim.power = Math.max(0, state.aim.power - step);
  else if (e.key === ' ') { fire(); return; }
  else return;
  e.preventDefault();
  sendAim();
});

function setFireButton(done) {
  $('btnFire').classList.toggle('done', done);
  $('btnFire').textContent = done ? '대기 중…' : '발 사';
}

function fire() {
  if ($('btnFire').disabled) return;
  state.locked = true;
  setFireButton(true);
  send('lock', { angle: state.aim.angle, power: state.aim.power, weapon: state.weapon });
}
$('btnFire').addEventListener('click', fire);

document.querySelectorAll('.wbtn').forEach((b) => {
  b.addEventListener('click', () => {
    if ($('btnFire').disabled || !b.dataset.weapon) return;
    state.weapon = b.dataset.weapon;
    state.guideCache = null;
    renderWeaponButtons();
  });
});

/* ------------------------------------------------------------- 이동 입력 */

const moveTrack = $('moveTrack'), moveKnob = $('moveKnob');
let moveDragging = false;

function movePoint(e) {
  const r = moveTrack.getBoundingClientRect();
  const R = r.width / 2 - 20;
  const dx = Math.max(-R, Math.min(R, e.clientX - (r.left + r.width / 2)));
  state.moveDist = Math.round((dx / R) * S.MAX_MOVE_DIST);
  moveKnob.style.transform = `translate(calc(-50% + ${dx.toFixed(1)}px), -50%)`;
  state.moveDragged = true;
  sendMove();
}

function sendMove() { send('move', { dist: state.moveDist }); }

moveTrack.addEventListener('pointerdown', (e) => {
  if ($('btnMove').disabled) return;
  moveDragging = true; moveTrack.setPointerCapture(e.pointerId); movePoint(e); e.preventDefault();
});
moveTrack.addEventListener('pointermove', (e) => { if (moveDragging) { movePoint(e); e.preventDefault(); } });
moveTrack.addEventListener('pointerup', () => { moveDragging = false; });
moveTrack.addEventListener('pointercancel', () => { moveDragging = false; });

function setMoveButton(done) {
  $('btnMove').classList.toggle('done', done);
  $('btnMove').textContent = done ? '대기 중…' : '이동 확정';
}

function confirmMove(dist) {
  if ($('btnMove').disabled) return;
  if (dist !== undefined) state.moveDist = dist;
  state.moveLocked = true;
  setMoveButton(true);
  send('lockMove', { dist: state.moveDist });
}
$('btnMove').addEventListener('click', () => confirmMove());
$('btnStay').addEventListener('click', () => confirmMove(0));

/* ------------------------------------------------------------- 홈 / 로비 버튼 */

const nickInput = $('nick');
nickInput.value = localStorage.getItem('nick') || '';

function nick() {
  const v = nickInput.value.trim() || '플레이어';
  localStorage.setItem('nick', v);
  return v;
}

$('btnCreate').addEventListener('click', () => {
  $('homeMsg').textContent = '';
  connect(() => send('create', { nick: nick() }));
});

$('btnJoin').addEventListener('click', () => {
  const code = $('code').value.trim().toUpperCase();
  if (code.length !== 4) { $('homeMsg').textContent = '코드 4자리를 입력해주세요'; return; }
  $('homeMsg').textContent = '';
  connect(() => send('join', { code, nick: nick() }));
});

$('code').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase(); });

$('btnCopy').addEventListener('click', async () => {
  const url = location.origin + '/#' + state.code;
  try { await navigator.clipboard.writeText(url); $('lobbyMsg').textContent = '링크를 복사했어요'; }
  catch { $('lobbyMsg').textContent = url; }
});

$('btnStart').addEventListener('click', () => send('start', {}));
$('btnAgain').addEventListener('click', () => { send('again', {}); hideOverlay(); });

$('setTime').addEventListener('change', (e) => send('settings', { settings: { aimSeconds: Number(e.target.value) } }));
$('setMoveTime').addEventListener('change', (e) => send('settings', { settings: { moveSeconds: Number(e.target.value) } }));
$('setGuide').addEventListener('change', (e) => send('settings', { settings: { guide: Number(e.target.value) } }));
$('setTeams').addEventListener('change', (e) => send('settings', { settings: { teams: e.target.value === '1' } }));

/* ------------------------------------------------------------- 관전 / 응원 이모지 */

const emoteRow = $('emoteRow');
S.EMOTES.forEach((emoji) => {
  const b = document.createElement('button');
  b.textContent = emoji;
  b.addEventListener('click', () => { if (!b.disabled) send('emote', { emoji }); });
  emoteRow.appendChild(b);
});

/* ------------------------------------------------------------- 시작 */

(function boot() {
  const hash = location.hash.replace('#', '').toUpperCase();
  if (hash.length === 4) $('code').value = hash;

  const saved = (() => { try { return JSON.parse(localStorage.getItem('ptn')); } catch { return null; } })();
  if (saved && saved.code && saved.token && (!hash || hash === saved.code)) {
    connect(() => send('rejoin', { code: saved.code, token: saved.token }));
  }
  requestAnimationFrame(loop);
})();
