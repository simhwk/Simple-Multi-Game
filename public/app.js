/* 포탄 대전 - 클라이언트 */
const S = window.Shared;
const $ = (id) => document.getElementById(id);
const TICK_S = S.TICK_MS / 1000;

function decodeTerrain(b64) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

const state = {
  ws: null, id: null, token: null, code: null,
  players: [], mines: [], phase: 'lobby', terrain: null,
  wind: 0, round: 0, deadline: 0,
  settings: { aimSeconds: 15, guide: 1 / 3, teams: false },
  aim: { angle: 60, power: 60 }, locked: false,
  weaponOffer: null, weapon: 'basic',
  anim: null, popups: [], emotePopups: [], myLastImpact: null,
  guideCache: null, connected: false, dragged: false,
  moveDirHeld: 0, chuteHeld: false, wantJumpLocal: false,
  myPhys: null, physAccum: 0, lastFrameT: 0,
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
      state.terrain = decodeTerrain(m.terrainB64);
      rebuildTerrainBitmap();
      state.myLastImpact = null;
      applyRoom(m.room);
      resyncMyPhys();
      resyncOthersPhys();
      break;

    case 'roundStart':
      state.terrain = decodeTerrain(m.terrainB64);
      rebuildTerrainBitmap();
      state.wind = m.wind; state.round = m.round; state.deadline = m.deadline;
      state.locked = false; state.anim = null; state.popups = []; state.dragged = false;
      state.weaponOffer = m.weaponOffer || null; state.weapon = 'basic'; state.guideCache = null;
      state.moveDirHeld = 0; state.chuteHeld = false;
      applyRoom(m.room);
      resyncMyPhys();
      resyncOthersPhys();
      hideOverlay();
      setFireButton(false);
      renderWeaponButtons();
      break;

    // AIMING 중 실시간으로 오는 위치. 다른 필드는 건드리지 않고 병합만 한다.
    case 'positions':
      for (const t of m.tanks) {
        const p = state.players.find((pl) => pl.id === t.id);
        if (!p) continue;
        Object.assign(p, t);
        if (t.id === state.id) reconcileMyPhys(t);
        else reconcileOtherPhys(p, t);
      }
      break;

    case 'mineExplode': {
      state.mines = state.mines.filter((mine) => mine.id !== m.mineId);
      const p = state.players.find((x) => x.id === m.victimId);
      if (p) state.popups.push({ x: m.x, y: m.y, dmg: m.damage, kind: 'mine', t0: performance.now() });
      if (m.victimId === state.id) { state.moveDirHeld = 0; }
      break;
    }

    case 'terrainPatched':
      state.terrain = decodeTerrain(m.terrainB64);
      rebuildTerrainBitmap();
      applyRoom(m.room);
      resyncMyPhys();
      resyncOthersPhys();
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

/* ------------------------------------------------------------- 부드러운 이동(클라이언트 예측 + 보간) */

// 내 탱크: 서버와 같은 물리 함수를 로컬에서도 매 프레임 돌려서 입력에 즉시 반응하게 한다.
// 서버가 150ms마다 알려주는 실제 위치와 크게 어긋나면 그때만 보정(스냅)한다.
function resyncMyPhys() {
  const p = me();
  if (!p) { state.myPhys = null; return; }
  state.myPhys = { x: p.x, y: p.y, vy: 0, grounded: true, airStartY: p.y, grappling: null };
  state.physAccum = 0;
}

function reconcileMyPhys(t) {
  if (!t || !state.myPhys) return;
  const dx = t.x - state.myPhys.x, dy = t.y - state.myPhys.y;
  if (Math.hypot(dx, dy) > 46) {
    // 많이 어긋났으면(지뢰·넉백 등) 서버 값으로 스냅
    state.myPhys.x = t.x; state.myPhys.y = t.y; state.myPhys.vy = 0;
    state.myPhys.airStartY = t.y;
    if (!t.grappling) state.myPhys.grappling = null;
  } else {
    // 작은 오차는 부드럽게 당겨온다 (튀어 보이지 않게)
    state.myPhys.x += dx * 0.2; state.myPhys.y += dy * 0.2;
  }
  state.myPhys.grounded = !!t.grounded;
}

function stepMyPhysics(dt) {
  const p = me();
  if (!p || !p.alive || !state.myPhys || state.phase !== 'aiming' || p.moveStunned) return;
  state.physAccum += dt;
  while (state.physAccum >= TICK_S) {
    state.physAccum -= TICK_S;
    if (state.myPhys.grappling) {
      S.tickGrapple(state.myPhys, TICK_S);
    } else {
      S.tickTankPhysics(state.myPhys, state.terrain, TICK_S, state.moveDirHeld, state.wantJumpLocal);
      state.wantJumpLocal = false;
    }
  }
}

/* 다른 사람 탱크: 예전엔 마지막 서버 좌표를 그냥 지수보간(lerp)으로 쫓아가기만 해서
   150ms마다 오는 좌표를 따라잡느라 감속-가속을 반복하는 "뭉근한" 움직임이었다.
   이제는 내 탱크와 같은 물리 함수(S.tickTankPhysics/tickGrapple)를 서버가 알려주는
   moveDir·grappling·vy로 그대로 돌려서 진짜로 걷고 떨어지게 하고, 새 좌표가 오면
   그 값으로 살짝만 보정한다. 그래서 남의 탱크도 내 탱크만큼 매 프레임 부드럽다. */
function resyncOthersPhys() {
  for (const p of state.players) {
    if (p.id === state.id) continue;
    p.phys = { x: p.x, y: p.y, vy: 0, grounded: true, airStartY: p.y, grappling: null };
  }
}

function reconcileOtherPhys(p, t) {
  if (!t) return;
  if (!p.phys) p.phys = { x: t.x, y: t.y, vy: t.vy || 0, grounded: !!t.grounded, airStartY: t.y, grappling: null };
  const dx = t.x - p.phys.x, dy = t.y - p.phys.y;
  if (Math.hypot(dx, dy) > 46) {
    p.phys.x = t.x; p.phys.y = t.y; p.phys.airStartY = t.y;
  } else {
    p.phys.x += dx * 0.3; p.phys.y += dy * 0.3;
  }
  p.phys.vy = t.vy || 0;
  p.phys.grounded = !!t.grounded;
  p.phys.grappling = t.grappling ? { x: t.grappling.x, y: t.grappling.y } : null;
}

function stepOthersPhysics(dt) {
  if (state.phase !== 'aiming' || !state.terrain) return;
  state.othersPhysAccum = (state.othersPhysAccum || 0) + dt;
  while (state.othersPhysAccum >= TICK_S) {
    state.othersPhysAccum -= TICK_S;
    for (const p of state.players) {
      if (p.id === state.id || !p.alive || p.moveStunned || !p.phys) continue;
      if (p.phys.grappling) S.tickGrapple(p.phys, TICK_S);
      else S.tickTankPhysics(p.phys, state.terrain, TICK_S, p.moveDir || 0, false);
    }
  }
}

function applyRoom(room) {
  // 물리 예측 상태(phys)를 새 players 배열로 이어받는다 (안 그러면 room 갱신마다 살짝 튐)
  const prevById = new Map(state.players.map((p) => [p.id, p]));
  for (const p of room.players) {
    const old = prevById.get(p.id);
    if (old && old.phys) p.phys = old.phys;
  }
  state.players = room.players;
  state.mines = room.mines || [];
  state.phase = room.phase;
  state.settings = room.settings;
  if (room.wind !== undefined) state.wind = room.wind;
  if (room.round) state.round = room.round;
  if (room.deadline) state.deadline = room.deadline;

  if (room.phase === 'lobby') { showScreen('lobby'); renderLobby(room); }
  else showScreen('game');
  updateRotatePrompt();

  const p = me();
  if (p) {
    $('myNick').textContent = p.nick;
    $('myHp').style.width = Math.max(0, p.hp) + '%';
    $('myHp').style.background = p.hp > 55 ? '#51cf66' : p.hp > 25 ? '#ffd43b' : '#ff5c5c';
    $('myHpNum').textContent = Math.max(0, p.hp);
    $('mineCount').textContent = p.items ? p.items.mineCount : 0;
    $('terraCount').textContent = p.items ? p.items.terraformCount : 0;
  }

  const inRound = state.phase === 'aiming' || state.phase === 'firing';
  const spectating = inRound && p && !p.alive;
  $('specRow').classList.toggle('hidden', !spectating);
  $('padRow').classList.toggle('hidden', spectating || state.phase !== 'aiming');
  $('moveToolbar').classList.toggle('hidden', spectating || state.phase !== 'aiming');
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

/* 세로로 들고 있으면 회전을 안내 (전장이 가로로 넓어서 세로에서는 게임을 못 함) */
function updateRotatePrompt() {
  const inGameScreen = !$('game').classList.contains('hidden');
  const portrait = window.matchMedia('(orientation: portrait)').matches && window.innerWidth < 900;
  $('rotatePrompt').classList.toggle('hidden', !(inGameScreen && portrait));
}
window.addEventListener('resize', updateRotatePrompt);
window.addEventListener('orientationchange', updateRotatePrompt);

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
    state.terrain = decodeTerrain(m.terrainB64);
    rebuildTerrainBitmap();
    state.popups = m.log.map((l) => {
      const p = m.room.players.find((x) => x.id === l.to);
      return p ? { x: p.x, y: p.y, dmg: l.dmg, kind: l.kind, t0: performance.now() } : null;
    }).filter(Boolean);
    const mine = m.shots.find((s) => s.id === state.id);
    if (mine) state.myLastImpact = { x: mine.hit.x, y: mine.hit.y };
    applyRoom(m.room);
    resyncMyPhys();
    resyncOthersPhys();
    state.anim = null;
  }, maxFlight * 1000 + 500);
}

/* ------------------------------------------------------------- 지형 렌더링(캐시) */
/* 매 프레임 13600칸을 다시 그리면 느리니, 지형이 바뀔 때만 오프스크린 캔버스에 한 번 그려두고
   평소에는 그 비트맵을 그대로 붙여넣기만 한다. 칸마다 둥근 사각형을 겹쳐 그려서 웜즈 같은
   울퉁불퉁한 느낌을 낸다(정교한 마칭 스퀘어 없이 싸게 흉내). */
const terrainCv = document.createElement('canvas');
terrainCv.width = S.W; terrainCv.height = S.H;
const terrainCtx = terrainCv.getContext('2d');

function rebuildTerrainBitmap() {
  const g = state.terrain;
  if (!g) return;
  terrainCtx.clearRect(0, 0, S.W, S.H);
  const R = S.CELL * 0.85;
  terrainCtx.fillStyle = '#3a5431';
  for (let gy = 0; gy < S.GRID_H; gy++) {
    for (let gx = 0; gx < S.GRID_W; gx++) {
      if (!g[gy * S.GRID_W + gx]) continue;
      // 표면(빈 칸과 맞닿은 칸)만 살짝 크게 그려서 뭉치면 부드러운 덩어리처럼 보이게 한다
      terrainCtx.beginPath();
      terrainCtx.arc(gx * S.CELL + S.CELL / 2, gy * S.CELL + S.CELL / 2, R, 0, Math.PI * 2);
      terrainCtx.fill();
    }
  }
  // 표면(맨 위쪽 solid 줄)에 풀빛 하이라이트를 얇게 덧그린다
  terrainCtx.fillStyle = '#5c8a49';
  for (let gx = 0; gx < S.GRID_W; gx++) {
    for (let gy = 0; gy < S.GRID_H; gy++) {
      if (g[gy * S.GRID_W + gx]) {
        terrainCtx.beginPath();
        terrainCtx.arc(gx * S.CELL + S.CELL / 2, gy * S.CELL + S.CELL / 2, R * 0.5, 0, Math.PI * 2);
        terrainCtx.fill();
        break;
      }
    }
  }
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
  view.oy = (r.height - S.H * view.scale) / 2;
}

function guideTrace() {
  const p = me();
  if (!p || !p.alive || !state.terrain) return null;
  const px = state.myPhys ? state.myPhys.x : p.x, py = state.myPhys ? state.myPhys.y : p.y;
  const key = `${state.aim.angle}|${state.aim.power}|${state.wind}|${state.round}|${px.toFixed(0)}|${py.toFixed(0)}|${state.weapon}`;
  if (state.guideCache && state.guideCache.key === key) return state.guideCache.r;
  const mz = S.muzzle({ x: px, y: py }, state.aim.angle);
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

  ctx.drawImage(terrainCv, 0, 0);

  // 지뢰 (남의 것도 보임 - 숨긴 함정이 아니라 견제용)
  for (const mn of state.mines) {
    ctx.fillStyle = mn.armed ? '#ff5c5c' : 'rgba(255,92,92,.45)';
    ctx.beginPath(); ctx.arc(mn.x, mn.y, 7, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#1a0d0d'; ctx.lineWidth = 1.5; ctx.stroke();
  }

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
  for (const p of state.players) {
    if (!p.alive) continue;
    const isMe = p.id === state.id;
    const px = isMe ? (state.myPhys ? state.myPhys.x : p.x) : (p.phys ? p.phys.x : p.x);
    const py = isMe ? (state.myPhys ? state.myPhys.y : p.y) : (p.phys ? p.phys.y : p.y);
    const grap = isMe ? (state.myPhys ? state.myPhys.grappling : p.grappling) : (p.phys ? p.phys.grappling : p.grappling);

    // 그래플링 훅 줄
    if (grap) {
      ctx.strokeStyle = 'rgba(255,212,59,.85)'; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(px, py - S.TANK_R); ctx.lineTo(grap.x, grap.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffd43b';
      ctx.beginPath(); ctx.arc(grap.x, grap.y, 4, 0, Math.PI * 2); ctx.fill();
    }

    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(px, py - S.TANK_R * 0.6, S.TANK_R, Math.PI, 0);
    ctx.rect(px - S.TANK_R, py - S.TANK_R * 0.6, S.TANK_R * 2, S.TANK_R * 0.6);
    ctx.fill();
    if (p.parachuteOn) {
      ctx.strokeStyle = '#ffd43b'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(px, py - S.TANK_R - 14, 10, Math.PI, 0); ctx.stroke();
    }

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
    const tag = p.locked && state.phase === 'aiming' ? ' ✓' : '';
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
        if (!s.exploded) { s.exploded = true; S.carve(state.terrain, s.hit.x, s.hit.y, S.CARVE_R); rebuildTerrainBitmap(); }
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
    ctx.fillStyle = p.kind === 'fall' ? '#ffa94d' : p.kind === 'mine' ? '#ff922b' : '#ff6b6b';
    ctx.fillText(p.kind === 'pit' ? '추락!' : p.kind === 'mine' ? `지뢰! -${p.dmg}` : `-${p.dmg}`, p.x, p.y - 56 - k * 26);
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
  $('windLabel').textContent = w === 0 ? '바람 없음' : `바람 ${w > 0 ? '▶' : '◀'} ${Math.abs(w)}`;
  const left = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
  const lk = $('lockLabel').dataset.locked || '';
  $('lockLabel').textContent = state.phase === 'aiming' ? `${lk} ${left}초` : (state.phase === 'firing' ? '발사!' : '');
  $('numAngle').textContent = Math.round(state.aim.angle);
  $('numPower').textContent = Math.round(state.aim.power);
  const p = me();
  const canAct = state.phase === 'aiming' && p && p.alive && !state.locked && !p.moveStunned;
  const canAim = state.phase === 'aiming' && p && p.alive && !state.locked;
  $('pad').classList.toggle('armed', !!canAim);
  $('padHint').style.display = canAim && !state.dragged ? '' : 'none';
  $('btnFire').disabled = !canAim;
  document.querySelectorAll('.wbtn').forEach((b) => { b.disabled = !canAim; });

  $('btnLeft').disabled = !canAct;
  $('btnRight').disabled = !canAct;
  $('btnJump').disabled = !canAct;
  $('hookPad').classList.toggle('armed', !!canAct);
  $('btnChute').disabled = !canAct || !p || p.parachuteBudget <= 0;
  $('btnMine').disabled = !canAct || !p || !p.items || p.items.mineCount <= 0;
  $('btnTerra').disabled = !canAct || !p || !p.items || p.items.terraformCount <= 0;
  $('btnLeft').classList.toggle('on', state.moveDirHeld === -1);
  $('btnRight').classList.toggle('on', state.moveDirHeld === 1);
  $('btnChute').classList.toggle('on', state.chuteHeld);

  if (p) $('chuteBudgetBar').style.width = Math.max(0, (p.parachuteBudget / S.PARACHUTE_BUDGET) * 100) + '%';
}

function syncKnob() {
  const r = pad.getBoundingClientRect();
  const R = r.width / 2 - 6;
  const rad = (state.aim.angle * Math.PI) / 180;
  const k = (state.aim.power / 100) * R;
  knob.style.transform = `translate(${(-Math.cos(rad) * k).toFixed(1)}px, ${(Math.sin(rad) * k).toFixed(1)}px)`;
}

function loop(now) {
  const dt = state.lastFrameT ? Math.min(0.1, (now - state.lastFrameT) / 1000) : 0;
  state.lastFrameT = now;
  stepMyPhysics(dt);
  stepOthersPhysics(dt);
  draw(now); updateHud();
  if (!dragging) syncKnob();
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

document.querySelectorAll('.wbtn').forEach((b) => {
  b.addEventListener('click', () => {
    if ($('btnFire').disabled || !b.dataset.weapon) return;
    state.weapon = b.dataset.weapon;
    state.guideCache = null;
    renderWeaponButtons();
  });
});

function setFireButton(done) {
  $('btnFire').classList.toggle('done', done);
  $('btnFire').textContent = done ? '대기 중…' : '발 사';
}

function fire() {
  if ($('btnFire').disabled) return;
  state.locked = true;
  setFireButton(true);
  state.moveDirHeld = 0;
  send('lock', { angle: state.aim.angle, power: state.aim.power, weapon: state.weapon });
}
$('btnFire').addEventListener('click', fire);

/* ------------------------------------------------------------- 실시간 이동 입력 */

function setMoveDir(d) {
  if (state.moveDirHeld === d) return;
  state.moveDirHeld = d;
  send('moveInput', { dir: d });
}

function bindHold(el, onDown, onUp) {
  el.addEventListener('pointerdown', (e) => { if (el.disabled) return; el.setPointerCapture(e.pointerId); onDown(); e.preventDefault(); });
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  el.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') onUp(); });
}

bindHold($('btnLeft'), () => setMoveDir(-1), () => { if (state.moveDirHeld === -1) setMoveDir(0); });
bindHold($('btnRight'), () => setMoveDir(1), () => { if (state.moveDirHeld === 1) setMoveDir(0); });

bindHold($('btnChute'),
  () => { state.chuteHeld = true; send('parachute', { on: true }); },
  () => { if (state.chuteHeld) { state.chuteHeld = false; send('parachute', { on: false }); } });

function doJump() {
  if ($('btnJump').disabled) return;
  state.wantJumpLocal = true;   // 로컬 예측에도 즉시 반영
  send('jump', {});
}
$('btnJump').addEventListener('click', doJump);

$('btnMine').addEventListener('click', () => { if (!$('btnMine').disabled) send('placeMine', {}); });
$('btnTerra').addEventListener('click', () => { if (!$('btnTerra').disabled) send('useTerraform', {}); });

// 좌우 이동은 방향키를 누르고 있는 동안만 이동하도록 keydown/keyup을 함께 본다
const heldKeys = new Set();
window.addEventListener('keydown', (e) => {
  if ($('game').classList.contains('hidden')) return;
  if (heldKeys.has(e.key)) { if (e.key === ' ') e.preventDefault(); return; }
  heldKeys.add(e.key);
  const step = e.shiftKey ? 5 : 1;

  if (e.key === 'ArrowLeft') { setMoveDir(-1); e.preventDefault(); return; }
  if (e.key === 'ArrowRight') { setMoveDir(1); e.preventDefault(); return; }
  if (e.key === 'ArrowUp') { doJump(); e.preventDefault(); return; }
  if (e.key === 'w' || e.key === 'W') { doJump(); return; }
  if (e.key === 'ArrowDown') { state.aim.power = Math.max(0, state.aim.power - step); sendAim(); e.preventDefault(); return; }
  if (e.key === 'a' || e.key === 'A') { state.aim.angle = Math.min(180, state.aim.angle + step); sendAim(); return; }
  if (e.key === 'd' || e.key === 'D') { state.aim.angle = Math.max(0, state.aim.angle - step); sendAim(); return; }
  if (e.key === ' ') { fire(); e.preventDefault(); return; }
  if (e.key === 'g' || e.key === 'G') { send('grappleShot', { auto: true }); return; }
  if (e.key === 'f' || e.key === 'F') { state.chuteHeld = true; send('parachute', { on: true }); return; }
});
window.addEventListener('keyup', (e) => {
  heldKeys.delete(e.key);
  if (e.key === 'ArrowLeft' && state.moveDirHeld === -1) setMoveDir(0);
  if (e.key === 'ArrowRight' && state.moveDirHeld === 1) setMoveDir(0);
  if ((e.key === 'f' || e.key === 'F') && state.chuteHeld) { state.chuteHeld = false; send('parachute', { on: false }); }
});

/* ------------------------------------------------------------- 그래플링 훅 (전방위 360도) */

const hookPad = $('hookPad'), hookKnob = $('hookKnob');
let hookDown = false, hookStart = null, hookMoved = false;

function fireGrappleLocal(angle) {
  // 서버에 요청을 보내는 동시에, 같은 물리 함수로 로컬 지형에 쏴봐서 맞으면 즉시 그려준다(반응성)
  const p = me();
  if (p && state.myPhys && state.terrain) {
    const anchor = S.grappleAnchor(state.myPhys.x, state.myPhys.y - S.TANK_R, angle, state.terrain);
    if (anchor) { state.myPhys.grappling = anchor; state.myPhys.grounded = false; }
  }
}

hookPad.addEventListener('pointerdown', (e) => {
  if (!hookPad.classList.contains('armed')) return;
  hookDown = true; hookMoved = false; hookStart = { x: e.clientX, y: e.clientY };
  hookPad.setPointerCapture(e.pointerId);
  e.preventDefault();
});
hookPad.addEventListener('pointermove', (e) => {
  if (!hookDown) return;
  const r = hookPad.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const dx = e.clientX - cx, dy = e.clientY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist > 10) hookMoved = true;
  const R = r.width / 2 - 4;
  const cl = Math.min(1, dist / R);
  const kx = (dx / (dist || 1)) * cl * R, ky = (dy / (dist || 1)) * cl * R;
  hookKnob.style.transform = `translate(${kx}px, ${ky}px)`;
  e.preventDefault();
});
hookPad.addEventListener('pointerup', (e) => {
  if (!hookDown) return;
  hookDown = false;
  if (!hookMoved) {
    const p = me();
    if (p) {
      const foes = state.players.filter((x) => x.alive && x.id !== state.id && (!state.settings.teams || x.team !== p.team));
      const target = foes.sort((a, b) => Math.abs(a.x - p.x) - Math.abs(b.x - p.x))[0];
      const angle = target ? (target.x > p.x ? 55 : 125) : 90;
      fireGrappleLocal(angle);
    }
    send('grappleShot', { auto: true });
  } else {
    // 훅은 슬링샷(반대 방향)이 아니라 드래그한 방향 그대로 조준한다 (조이스틱처럼 직관적으로)
    const dx = e.clientX - hookStart.x, dy = e.clientY - hookStart.y;
    let ang = (Math.atan2(-dy, dx) * 180) / Math.PI;
    if (ang < 0) ang += 360;
    fireGrappleLocal(ang);
    send('grappleShot', { angle: ang });
  }
  hookKnob.style.transform = 'translate(0,0)';
});
hookPad.addEventListener('pointercancel', () => { hookDown = false; hookKnob.style.transform = 'translate(0,0)'; });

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
