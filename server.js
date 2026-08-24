const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const S = require('./public/shared.js');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;
const EMOTE_COOLDOWN_MS = 1200;
const ANIM_PAD_MS = 1500;      // 포탄 착탄 후 폭발을 보여주는 여유
const ROUND_GAP_MS = 1200;
const ROOM_TTL_MS = 30 * 60 * 1000;

/* ---------------------------------------------------------------- 정적 파일 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.join(PUBLIC, path.normalize(file));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403).end(); return; }
  fs.readFile(full, (err, data) => {
    if (err) {
      // 방 코드가 붙은 주소로 바로 들어와도 앱이 뜨게 한다
      fs.readFile(path.join(PUBLIC, 'index.html'), (e2, home) => {
        if (e2) { res.writeHead(404).end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(home);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

/* ---------------------------------------------------------------- 방 */

const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function createRoom() {
  const room = {
    code: newCode(),
    hostId: null,
    players: [],          // 순서 유지 (입장 순 = 호스트 승계 순)
    phase: 'lobby',
    round: 0,
    wind: 0,
    terrain: null,
    deadline: 0,
    timer: null,
    settings: { aimSeconds: 15, moveSeconds: 8, guide: 1 / 3, teams: false },
    lastSeen: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

const alive = (room) => room.players.filter((p) => p.alive && p.connected);
const inGame = (room) => room.phase !== 'lobby' && room.phase !== 'gameover';

function send(p, type, data) {
  if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify({ type, ...data }));
}
function broadcast(room, type, data) {
  for (const p of room.players) send(p, type, data);
}

const TEAM_COLOR = { A: '#ff5c5c', B: '#4dabf7' };

function publicPlayers(room) {
  return room.players.map((p, i) => ({
    id: p.id, nick: p.nick,
    color: room.settings.teams && p.team ? TEAM_COLOR[p.team] : S.COLORS[i % S.COLORS.length],
    team: p.team || null,
    connected: p.connected, host: p.id === room.hostId,
    hp: p.hp, alive: p.alive, wins: p.wins,
    x: p.x, y: p.y, locked: p.locked, moveLocked: p.moveLocked,
    hasWeapon: !!p.weaponOffer,   // 무엇을 들고 있는지는 비밀, "뭔가 들었다"는 표시만
  }));
}

function roomState(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    wind: room.wind,
    settings: room.settings,
    players: publicPlayers(room),
    deadline: room.deadline,
  };
}

function pushRoom(room) {
  room.lastSeen = Date.now();
  broadcast(room, 'room', { room: roomState(room) });
}

function clearTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
}

/* ---------------------------------------------------------------- 게임 진행 */

function placeTanks(room) {
  const ps = room.players.filter((p) => p.connected);
  // 팀전이면 참가 순서대로 번갈아 A/B에 배정 (자리 자체는 아래에서 무작위로 섞인다)
  ps.forEach((p, i) => { p.team = room.settings.teams ? (i % 2 === 0 ? 'A' : 'B') : null; });
  const margin = 70;
  const span = (S.W - margin * 2) / ps.length;
  const order = ps.map((p, i) => i);
  // 자리 순서를 섞어서 매번 다른 대진이 되게 한다
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  ps.forEach((p, i) => {
    const slot = order[i];
    const lo = margin + slot * span + 18;
    const hi = margin + (slot + 1) * span - 18;
    p.x = Math.round(lo + Math.random() * Math.max(1, hi - lo));
    p.y = S.groundAt(room.terrain, p.x);
    p.hp = 100;
    p.alive = true;
    p.aim = { angle: p.x < S.W / 2 ? 55 : 125, power: 60 };
    p.locked = false;
    p.moveDelta = 0;
    p.moveLocked = false;
    p.weaponOffer = null;
    p.weapon = 'basic';
    p.lastImpact = null;
  });
  for (const p of room.players) if (!p.connected) { p.alive = false; p.hp = 0; }
}

function startMatch(room) {
  clearTimer(room);
  room.terrain = S.makeTerrain(crypto.randomInt(2 ** 31));
  room.round = 0;
  placeTanks(room);
  broadcast(room, 'matchStart', {
    terrain: Array.from(room.terrain),
    room: roomState(room),
  });
  startMoveRound(room);
}

/* 라운드마다: 이동(선택) -> 조준 -> 발사. 라운드 번호는 이동 단계에서 한 번만 올린다. */
function startMoveRound(room) {
  clearTimer(room);
  room.round += 1;
  room.phase = 'moving';
  room.deadline = Date.now() + room.settings.moveSeconds * 1000;
  for (const p of room.players) { p.moveDelta = 0; p.moveLocked = false; }

  broadcast(room, 'moveStart', {
    round: room.round,
    deadline: room.deadline,
    terrain: Array.from(room.terrain),
    room: roomState(room),
  });
  room.timer = setTimeout(() => resolveMove(room), room.settings.moveSeconds * 1000 + 120);
}

function resolveMove(room) {
  clearTimer(room);
  if (room.phase !== 'moving') return;

  const moves = [];
  for (const p of room.players) {
    if (!p.alive || !p.connected) continue;
    const delta = p.moveLocked ? p.moveDelta : 0;
    const fromX = p.x, fromY = p.y;
    const toX = Math.max(10, Math.min(S.W - 10, p.x + delta));
    const toY = S.groundAt(room.terrain, toX);
    let dmg = 0;
    if (toY > fromY + 12) {
      dmg = Math.min(S.MAX_FALL_DMG, Math.round((toY - fromY) * S.FALL_DMG_PER_PX));
      p.hp -= dmg;
      if (p.hp <= 0) { p.hp = 0; p.alive = false; }
    }
    p.x = toX; p.y = toY;
    moves.push({ id: p.id, fromX, fromY, toX, toY, dmg });
  }

  broadcast(room, 'moveResolve', { moves, room: roomState(room), animMs: 550 });
  room.timer = setTimeout(() => continueOrEnd(room, startAiming), 550 + 400);
}

function startAiming(room) {
  clearTimer(room);
  room.wind = crypto.randomInt(-10, 11);
  room.phase = 'aiming';
  room.deadline = Date.now() + room.settings.aimSeconds * 1000;

  for (const p of room.players) {
    p.locked = false;
    p.weapon = 'basic';
    // 라운드마다 무작위로 1발씩 지급 (안 쓰면 다음 라운드에 새로 바뀐다)
    p.weaponOffer = p.alive ? S.WEAPONS[crypto.randomInt(S.WEAPONS.length)] : null;
  }

  const common = {
    round: room.round,
    wind: room.wind,
    deadline: room.deadline,
    terrain: Array.from(room.terrain),
    room: roomState(room),
  };
  // 누가 무슨 무기를 들었는지는 본인만 안다 (조준값과 같은 취급)
  for (const p of room.players) send(p, 'roundStart', { ...common, weaponOffer: p.weaponOffer });

  room.timer = setTimeout(() => resolveRound(room), room.settings.aimSeconds * 1000 + 120);
}

function resolveRound(room) {
  clearTimer(room);
  if (room.phase !== 'aiming') return;
  room.phase = 'firing';

  const shooters = room.players.filter((p) => p.alive && p.connected && p.locked);
  const tanks = room.players.filter((p) => p.alive).map((p) => ({ id: p.id, x: p.x, y: p.y, alive: p.alive }));

  // 1) 모든 포탄을 '발사 전 지형' 기준으로 각각 계산 (순서 무관)
  //    무기별로 궤적 계산 함수와 데미지 배율이 다르다
  const shots = [];
  let maxFlight = 0;
  const pushShot = (p, x, y, vx, vy, weapon, r) => {
    shots.push({
      id: p.id, x, y, vx, vy, weapon,
      angle: p.aim.angle, power: p.aim.power,
      hit: { x: r.hit.x, y: r.hit.y, type: r.hit.type, id: r.hit.id || null },
      flightTime: r.flightTime,
      dmgMult: S.WEAPON_DMG_MULT[weapon] || 1,
    });
    maxFlight = Math.max(maxFlight, r.flightTime);
    p.lastImpact = { x: r.hit.x, y: r.hit.y };
  };

  for (const p of shooters) {
    const m = S.muzzle({ x: p.x, y: p.y }, p.aim.angle);
    const v = S.aimToVelocity(p.aim.angle, p.aim.power);
    const weapon = p.weapon;

    if (weapon === 'shotgun') {
      // 3발이 조금씩 다른 각도로 동시에 퍼져나간다
      for (const dv of [-S.SHOTGUN_SPREAD, 0, S.SHOTGUN_SPREAD]) {
        const r = S.traceShot(m.x, m.y, v.vx + dv, v.vy, room.wind, room.terrain, tanks, p.id);
        pushShot(p, m.x, m.y, v.vx + dv, v.vy, 'shotgun', r);
      }
    } else if (weapon === 'pierce') {
      const r = S.tracePierce(m.x, m.y, v.vx, v.vy, room.wind, room.terrain, tanks, p.id);
      pushShot(p, m.x, m.y, v.vx, v.vy, 'pierce', r);
    } else if (weapon === 'homing') {
      const r = S.traceHoming(m.x, m.y, v.vx, v.vy, room.wind, room.terrain, tanks, p.id);
      pushShot(p, m.x, m.y, v.vx, v.vy, 'homing', r);
    } else {
      const r = S.traceShot(m.x, m.y, v.vx, v.vy, room.wind, room.terrain, tanks, p.id);
      pushShot(p, m.x, m.y, v.vx, v.vy, 'basic', r);
    }
  }

  // 2) 폭발 데미지와 넉백을 한꺼번에 적용
  const log = [];
  for (const s of shots) {
    for (const p of room.players) {
      if (!p.alive) continue;
      const dx = p.x - s.hit.x, dy = (p.y - S.TANK_R) - s.hit.y;
      const dist = Math.hypot(dx, dy);
      const dmg = Math.round(S.blastDamage(dist) * s.dmgMult);
      if (dmg > 0) {
        p.hp -= dmg;
        const push = (S.KNOCKBACK * (1 - Math.min(1, dist / S.BLAST_OUTER))) * (dx >= 0 ? 1 : -1);
        p.x = Math.max(8, Math.min(S.W - 8, p.x + push));
        log.push({ by: s.id, to: p.id, dmg, kind: 'blast' });
      }
    }
  }

  // 3) 지형 파괴
  for (const s of shots) S.carve(room.terrain, s.hit.x, s.hit.y, S.CARVE_R);

  // 4) 발밑이 무너졌으면 낙하 + 낙하 데미지
  for (const p of room.players) {
    if (!p.alive) continue;
    const g = S.groundAt(room.terrain, p.x);
    if (g > p.y) {
      const drop = g - p.y;
      p.y = g;
      if (drop > 12) {
        const dmg = Math.min(S.MAX_FALL_DMG, Math.round(drop * S.FALL_DMG_PER_PX));
        p.hp -= dmg;
        log.push({ by: null, to: p.id, dmg, kind: 'fall' });
      }
    } else {
      p.y = g;
    }
    if (p.y >= S.H + 40) { p.hp = 0; log.push({ by: null, to: p.id, dmg: 0, kind: 'pit' }); }
  }

  // 5) 탈락 처리
  const dead = [];
  for (const p of room.players) {
    if (p.alive && p.hp <= 0) { p.hp = 0; p.alive = false; dead.push(p.id); }
  }

  const animMs = Math.round(maxFlight * 1000) + ANIM_PAD_MS;
  broadcast(room, 'resolve', {
    shots, wind: room.wind, log, dead,
    terrain: Array.from(room.terrain),
    room: roomState(room),
    animMs,
  });

  room.timer = setTimeout(() => continueOrEnd(room, startMoveRound), animMs + ROUND_GAP_MS);
}

/* 생존자가 1명 이하면(팀전이면 살아남은 팀이 1개 이하면) 이 판을 끝내고,
   아니면 nextFn(다음 단계)으로 이어간다. 이동 중 낙사로도, 발사로도 게임이 끝날 수 있어서
   두 군데서 같이 쓴다. */
function continueOrEnd(room, nextFn) {
  clearTimer(room);
  const left = alive(room);

  if (room.settings.teams) {
    const groups = [...new Set(left.map((p) => p.team))];
    if (groups.length <= 1) {
      room.phase = 'gameover';
      const winTeam = groups[0] || null;
      const winners = winTeam ? room.players.filter((p) => p.team === winTeam) : [];
      for (const p of winners) p.wins += 1;
      broadcast(room, 'gameOver', {
        winnerTeam: winTeam,
        winnerIds: winners.map((p) => p.id),
        room: roomState(room),
      });
      return;
    }
  } else if (left.length <= 1) {
    room.phase = 'gameover';
    const winner = left[0] || null;
    if (winner) winner.wins += 1;
    broadcast(room, 'gameOver', { winnerId: winner ? winner.id : null, room: roomState(room) });
    return;
  }
  nextFn(room);
}

function abortToLobby(room, reason) {
  clearTimer(room);
  room.phase = 'lobby';
  broadcast(room, 'aborted', { reason, room: roomState(room) });
}

/* ---------------------------------------------------------------- 소켓 */

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let room = null;
  let me = null;

  const fail = (msg) => ws.send(JSON.stringify({ type: 'error', message: msg }));

  function attach(r, p) {
    room = r; me = p;
    p.ws = ws; p.connected = true;
    r.lastSeen = Date.now();
    send(p, 'joined', { id: p.id, token: p.token, code: r.code });
    if (r.terrain) send(p, 'matchStart', { terrain: Array.from(r.terrain), room: roomState(r) });
    // 조준 단계 중 재접속하면 내 무기 정보를 다시 알려준다 (남에게는 안 보이는 정보라 room 브로드캐스트엔 없다)
    if (r.phase === 'aiming') send(p, 'roundStart', {
      round: r.round, wind: r.wind, deadline: r.deadline,
      terrain: Array.from(r.terrain), room: roomState(r), weaponOffer: p.weaponOffer,
    });
    pushRoom(r);
  }

  function makePlayer(nick) {
    return {
      id: crypto.randomUUID(), token: crypto.randomUUID(),
      nick: nick.slice(0, 10) || '이름없음',
      ws: null, connected: true,
      x: 0, y: 0, hp: 100, alive: false, wins: 0,
      aim: { angle: 60, power: 60 }, locked: false,
      moveDelta: 0, moveLocked: false, team: null,
      weaponOffer: null, weapon: 'basic', lastImpact: null,
      lastEmoteAt: 0,
    };
  }

  function uniqueNick(r, nick) {
    let n = nick, i = 2;
    while (r.players.some((p) => p.nick === n)) n = `${nick}${i++}`;
    return n;
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'create': {
        const r = createRoom();
        const p = makePlayer(String(msg.nick || ''));
        r.players.push(p);
        r.hostId = p.id;
        attach(r, p);
        break;
      }

      case 'join': {
        const r = rooms.get(String(msg.code || '').toUpperCase());
        if (!r) return fail('그런 방이 없어요');
        if (r.players.length >= MAX_PLAYERS) return fail('방이 가득 찼어요 (최대 8명)');
        const p = makePlayer(String(msg.nick || ''));
        p.nick = uniqueNick(r, p.nick);
        r.players.push(p);
        if (!r.hostId) r.hostId = p.id;
        attach(r, p);
        break;
      }

      case 'rejoin': {
        const r = rooms.get(String(msg.code || '').toUpperCase());
        if (!r) return fail('그런 방이 없어요');
        const p = r.players.find((x) => x.token === msg.token);
        if (!p) return fail('자리를 찾을 수 없어요');
        if (p.ws && p.ws !== ws && p.ws.readyState === 1) p.ws.close();
        attach(r, p);
        break;
      }

      case 'settings': {
        if (!room || !me || me.id !== room.hostId || room.phase !== 'lobby') return;
        const s = msg.settings || {};
        if ([10, 15, 20, 25].includes(s.aimSeconds)) room.settings.aimSeconds = s.aimSeconds;
        if ([5, 8, 12].includes(s.moveSeconds)) room.settings.moveSeconds = s.moveSeconds;
        if ([0, 1 / 3, 0.5].includes(s.guide)) room.settings.guide = s.guide;
        if (typeof s.teams === 'boolean') room.settings.teams = s.teams;
        pushRoom(room);
        break;
      }

      case 'start': {
        if (!room || !me || me.id !== room.hostId) return;
        if (room.phase !== 'lobby' && room.phase !== 'gameover') return;
        if (room.players.filter((p) => p.connected).length < MIN_PLAYERS) return fail('2명 이상 필요해요');
        startMatch(room);
        break;
      }

      case 'move': {
        if (!room || !me || room.phase !== 'moving' || !me.alive) return;
        const d = Number(msg.dist);
        if (!Number.isFinite(d)) return;
        me.moveDelta = Math.max(-S.MAX_MOVE_DIST, Math.min(S.MAX_MOVE_DIST, d));
        break;
      }

      case 'lockMove': {
        if (!room || !me || room.phase !== 'moving' || !me.alive || me.moveLocked) return;
        const d = Number(msg.dist);
        if (Number.isFinite(d)) me.moveDelta = Math.max(-S.MAX_MOVE_DIST, Math.min(S.MAX_MOVE_DIST, d));
        me.moveLocked = true;
        broadcast(room, 'progress', {
          locked: alive(room).filter((x) => x.moveLocked).length,
          total: alive(room).length,
        });
        if (alive(room).every((x) => x.moveLocked)) resolveMove(room);
        break;
      }

      case 'aim': {
        if (!room || !me || room.phase !== 'aiming' || !me.alive) return;
        const a = Number(msg.angle), p = Number(msg.power);
        if (!Number.isFinite(a) || !Number.isFinite(p)) return;
        me.aim = { angle: Math.max(0, Math.min(180, a)), power: Math.max(0, Math.min(100, p)) };
        break;
      }

      case 'lock': {
        if (!room || !me || room.phase !== 'aiming' || !me.alive || me.locked) return;
        const a = Number(msg.angle), p = Number(msg.power);
        if (Number.isFinite(a) && Number.isFinite(p)) {
          me.aim = { angle: Math.max(0, Math.min(180, a)), power: Math.max(0, Math.min(100, p)) };
        }
        // 이번 라운드에 받은 무기가 아니면(=조작) 그냥 기본탄으로 처리
        me.weapon = msg.weapon === me.weaponOffer ? msg.weapon : 'basic';
        me.locked = true;
        broadcast(room, 'progress', {
          locked: alive(room).filter((x) => x.locked).length,
          total: alive(room).length,
        });
        if (alive(room).every((x) => x.locked)) resolveRound(room);
        break;
      }

      case 'emote': {
        // 탈락해서 관전 중인 사람이 던지는 응원 이모지
        if (!room || !me || me.alive || !inGame(room)) return;
        if (!S.EMOTES.includes(msg.emoji)) return;
        const now = Date.now();
        if (now - me.lastEmoteAt < EMOTE_COOLDOWN_MS) return;
        me.lastEmoteAt = now;
        broadcast(room, 'emote', { id: me.id, nick: me.nick, emoji: msg.emoji, x: me.x, y: me.y });
        break;
      }

      case 'again': {
        if (!room || !me || me.id !== room.hostId) return;
        room.phase = 'lobby';
        pushRoom(room);
        break;
      }

      default: break;
    }
  });

  ws.on('close', () => {
    if (!room || !me) return;
    me.connected = false;
    me.ws = null;

    if (me.id === room.hostId) {
      const next = room.players.find((p) => p.connected);
      room.hostId = next ? next.id : null;
    }

    if (inGame(room)) {
      me.alive = false;
      const left = alive(room);
      if (left.length <= 1) {
        clearTimer(room);
        setTimeout(() => { if (rooms.has(room.code) && inGame(room)) continueOrEnd(room, startMoveRound); }, 400);
      } else if (room.phase === 'moving' && left.every((x) => x.moveLocked)) {
        resolveMove(room);
      } else if (room.phase === 'aiming' && left.every((x) => x.locked)) {
        resolveRound(room);
      }
    }

    // 아무도 안 남으면 잠시 뒤 방 정리 (재접속 여지를 준다)
    setTimeout(() => {
      if (!rooms.has(room.code)) return;
      if (room.players.every((p) => !p.connected)) { clearTimer(room); rooms.delete(room.code); }
    }, 90 * 1000);

    pushRoom(room);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (now - r.lastSeen > ROOM_TTL_MS) { clearTimer(r); rooms.delete(code); }
  }
}, 60 * 1000);

server.listen(PORT, () => console.log(`포탄 대전 서버 실행 중 → http://localhost:${PORT}`));
