/* 서버와 클라이언트가 함께 쓰는 상수 · 지형 · 물리 코드.
   같은 입력이면 같은 결과가 나와야 하므로 이 파일 안에서만 계산한다. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shared = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {

  const W = 760;            // 전장 가로 (지형 배열 길이). 세로 폰에서 탱크가 읽히도록 좁게 잡았다
  const H = 540;            // 전장 세로
  const GRAVITY = 380;      // px/s^2
  const WIND_ACCEL = 5;     // 바람 1당 가속도
  const DT = 1 / 120;       // 시뮬레이션 스텝
  const MAX_FLIGHT = 10;    // 포탄 최대 비행 시간(초)

  const MIN_SPEED = 120;
  const MAX_SPEED = 560;   // 최대 사거리가 전장 폭과 비슷해지는 값

  const TANK_R = 13;
  const BLAST_INNER = 26;   // 이 안은 최대 데미지
  const BLAST_OUTER = 78;   // 이 밖은 데미지 없음
  const MAX_DMG = 36;
  const CARVE_R = 30;       // 지형이 파이는 반경
  const KNOCKBACK = 26;     // 폭발 넉백 세기(px)

  const FALL_DMG_PER_PX = 0.5;
  const MAX_FALL_DMG = 45;
  const COLORS = ['#ff5c5c', '#4dabf7', '#51cf66', '#ffd43b',
                  '#cc5de8', '#ff922b', '#22d3ee', '#f783ac'];

  /* 무기: 매 라운드 각자에게 무작위로 1발씩 지급된다 (안 쓰면 다음 라운드에 새로 바뀜). 기본탄은 무제한. */
  const WEAPONS = ['shotgun', 'pierce', 'homing'];
  const WEAPON_META = {
    basic:   { name: '기본', desc: '무제한' },
    shotgun: { name: '산탄', desc: '3발로 퍼짐 · 명중당 데미지는 약함' },
    pierce:  { name: '관통', desc: '지형을 뚫고 들어가 안에서 터짐 · 강한 데미지' },
    homing:  { name: '유도', desc: '적 쪽으로 살짝 휘어감 · 데미지는 약함' },
  };
  const WEAPON_DMG_MULT = { basic: 1, shotgun: 0.6, pierce: 1.15, homing: 0.55 };
  const SHOTGUN_SPREAD = 85;     // 세 발의 좌우 속도 차이(px/s)
  const PIERCE_EXTRA_T = 0.22;   // 지형에 닿은 뒤에도 더 파고드는 시간(초)
  const HOMING_STEER = 60;       // 유도탄이 적 쪽으로 휘는 가속도(px/s^2)

  const EMOTES = ['👍', '😂', '🔥', '😱', '💀', '👏'];   // 탈락자가 던지는 응원 이모지

  /* v1.1 — 실시간 이동 (조준 페이즈 안에서 동작) */
  const TICK_MS = 50;             // 서버 이동 계산 주기
  const BROADCAST_MS = 150;       // 위치를 전원에게 알리는 주기
  const MOVE_SPEED = 200;         // 좌우 이동 속도(px/s)
  const MOVE_CAP = 150;           // 라운드당 이동 가능 총 거리(px)
  const CLIFF_BLOCK = 46;         // 인접 컬럼 높이차가 이 이상이면 절벽으로 보고 못 넘어감

  const GRAPPLE_RANGE = 420;      // 훅이 도달할 수 있는 최대 거리(px)
  const GRAPPLE_REEL_SPEED = 340; // 걸린 지점으로 당겨지는 속도(px/s)
  const GRAPPLE_STEP = 6;         // 훅 경로를 탐색하는 간격(px)

  const PARACHUTE_BUDGET = 2;         // 라운드당 낙하산 사용 가능 시간(초)
  const PARACHUTE_FALL_MULT = 0.35;   // 낙하산을 펼친 동안 낙하 데미지 배율

  const MINE_COUNT = 2;           // 판 시작 시 지급되는 지뢰 개수
  const TERRAFORM_COUNT = 2;      // 판 시작 시 지급되는 지형복구 개수
  const MINE_RADIUS = 16;         // 밟았다고 판정하는 반경(px)
  const MINE_ARM_DELAY = 0.4;     // 설치 후 이 시간(초)이 지나야 터짐 (자기 발밑에 놓자마자 안 터지게)
  const MINE_DMG = 30;            // 문서상 "직격보다 낮고 낙하보다 높게"가 수치상 동시에 성립하지 않아 중간값으로 정함
  const TERRAFORM_RADIUS = 34;    // 지형을 채우는 반경(px), CARVE_R과 비슷한 크기
  const TERRAFORM_RAISE = 60;     // 지형복구 한 번에 채워 올리는 높이(px)

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* 시드로 부드러운 언덕 지형을 만든다. 값은 컬럼별 '지면의 y좌표'. */
  function makeTerrain(seed) {
    const rnd = mulberry32(seed);
    const base = H * 0.66;
    const layers = [];
    for (let i = 0; i < 4; i++) {
      layers.push({
        amp: (H * 0.11) / (i * 0.75 + 1) * (0.55 + rnd()),
        len: W / (1.1 + i * 1.9),
        ph: rnd() * Math.PI * 2,
      });
    }
    const lo = Math.round(H * 0.30), hi = Math.round(H * 0.94);
    const t = new Int16Array(W);
    for (let x = 0; x < W; x++) {
      let y = base;
      for (let i = 0; i < layers.length; i++) {
        const l = layers[i];
        y += Math.sin((x / l.len) * Math.PI * 2 + l.ph) * l.amp;
      }
      t[x] = Math.max(lo, Math.min(hi, Math.round(y)));
    }
    return t;
  }

  /* 각도(0=오른쪽, 180=왼쪽) + 파워(0~100) -> 초기 속도 */
  function aimToVelocity(angle, power) {
    const sp = MIN_SPEED + (MAX_SPEED - MIN_SPEED) * (power / 100);
    const r = (angle * Math.PI) / 180;
    return { vx: Math.cos(r) * sp, vy: -Math.sin(r) * sp };
  }

  function muzzle(tank, angle) {
    const r = (angle * Math.PI) / 180;
    return { x: tank.x + Math.cos(r) * 20, y: tank.y - TANK_R - 4 - Math.sin(r) * 20 };
  }

  function stepFlight(s, wind) {
    s.vx += wind * WIND_ACCEL * DT;
    s.vy += GRAVITY * DT;
    s.x += s.vx * DT;
    s.y += s.vy * DT;
    s.t += DT;
  }

  /* 한 스텝 이동 후 뭔가에 맞았는지 검사. ignoreTerrain이면 지형은 통과한다(관통탄용). */
  function checkHit(s, terrain, tanks, ownerId, ignoreTerrain) {
    if (s.x < -300 || s.x > W + 300 || s.y > H + 300) return { x: s.x, y: s.y, t: s.t, type: 'out' };
    if (s.y < 0) return null;
    for (let i = 0; i < tanks.length; i++) {
      const tk = tanks[i];
      if (!tk.alive) continue;
      if (tk.id === ownerId && s.t < 0.25) continue;   // 발사 직후 자기 포탄에 맞지 않도록
      const dx = s.x - tk.x, dy = s.y - (tk.y - TANK_R * 0.6);
      if (dx * dx + dy * dy <= (TANK_R + 4) * (TANK_R + 4)) return { x: s.x, y: s.y, t: s.t, type: 'tank', id: tk.id };
    }
    if (!ignoreTerrain) {
      const ix = Math.round(s.x);
      if (ix >= 0 && ix < W && s.y >= terrain[ix]) return { x: s.x, y: terrain[ix], t: s.t, type: 'ground' };
    }
    return null;
  }

  /* 포탄 하나의 궤적. 모든 포탄은 '발사 전 지형'을 기준으로 각자 계산한다.
     그래야 순서에 상관없이 결과가 같다.
     opts.t0: 애니메이션 표시용 시작 시각(관통탄 2단계 등에 사용). opts.maxT: 이 시각을 넘기면 강제 종료.
     opts.ignoreTerrain: 지형을 통과한다(관통탄 2단계). */
  function traceShot(sx, sy, vx, vy, wind, terrain, tanks, ownerId, opts) {
    opts = opts || {};
    const s = { x: sx, y: sy, vx, vy, t: opts.t0 || 0 };
    const maxT = opts.maxT != null ? opts.maxT : MAX_FLIGHT;
    const pts = [];
    let hit = null;

    while (s.t < maxT) {
      pts.push(s.x, s.y);
      stepFlight(s, wind);
      hit = checkHit(s, terrain, tanks, ownerId, opts.ignoreTerrain);
      if (hit) break;
    }
    if (!hit) hit = { x: s.x, y: s.y, t: s.t, type: opts.ignoreTerrain ? 'pierceEnd' : 'timeout' };
    pts.push(hit.x, hit.y);
    return { pts, hit, flightTime: hit.t, end: { x: s.x, y: s.y, vx: s.vx, vy: s.vy, t: s.t } };
  }

  /* 관통탄: 원래라면 지형에 닿았을 지점까지는 똑같이 날아가다가, 거기서 멈추지 않고
     지형을 무시한 채 조금 더 파고들어가 그 안에서 터진다. */
  function tracePierce(sx, sy, vx, vy, wind, terrain, tanks, ownerId) {
    const normal = traceShot(sx, sy, vx, vy, wind, terrain, tanks, ownerId);
    if (normal.hit.type !== 'ground') return normal;   // 탱크에 직격했거나 화면 밖이면 관통 의미 없음
    return traceShot(sx, sy, vx, vy, wind, terrain, tanks, ownerId, {
      maxT: normal.hit.t + PIERCE_EXTRA_T,
      ignoreTerrain: true,
    });
  }

  function nearestAliveEnemy(x, tanks, ownerId) {
    let best = null, bestD = Infinity;
    for (let i = 0; i < tanks.length; i++) {
      const tk = tanks[i];
      if (!tk.alive || tk.id === ownerId) continue;
      const d = Math.abs(tk.x - x);
      if (d < bestD) { bestD = d; best = tk; }
    }
    return best;
  }

  /* 유도탄: 매 스텝 가장 가까운 적 쪽으로 살짝 휘어간다. 위력은 약하다(WEAPON_DMG_MULT). */
  function traceHoming(sx, sy, vx, vy, wind, terrain, tanks, ownerId) {
    const s = { x: sx, y: sy, vx, vy, t: 0 };
    const pts = [];
    let hit = null;

    while (s.t < MAX_FLIGHT) {
      pts.push(s.x, s.y);
      if (s.t > 0.15) {
        const target = nearestAliveEnemy(s.x, tanks, ownerId);
        if (target) s.vx += (target.x > s.x ? 1 : -1) * HOMING_STEER * DT;
      }
      stepFlight(s, wind);
      hit = checkHit(s, terrain, tanks, ownerId, false);
      if (hit) break;
    }
    if (!hit) hit = { x: s.x, y: s.y, t: s.t, type: 'timeout' };
    pts.push(hit.x, hit.y);
    return { pts, hit, flightTime: hit.t, end: { x: s.x, y: s.y, vx: s.vx, vy: s.vy, t: s.t } };
  }

  function blastDamage(dist) {
    if (dist <= BLAST_INNER) return MAX_DMG;
    if (dist >= BLAST_OUTER) return 0;
    return Math.round(MAX_DMG * (1 - (dist - BLAST_INNER) / (BLAST_OUTER - BLAST_INNER)));
  }

  /* 폭발 지점의 지형을 원형으로 깎는다. */
  function carve(terrain, cx, cy, r) {
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(W - 1, Math.ceil(cx + r));
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const h = Math.sqrt(Math.max(0, r * r - dx * dx));
      const bottom = Math.round(cy + h);
      if (terrain[x] < bottom && terrain[x] > cy - h) {
        terrain[x] = Math.min(H + 80, bottom);
      }
    }
  }

  function groundAt(terrain, x) {
    const ix = Math.max(0, Math.min(W - 1, Math.round(x)));
    return terrain[ix];
  }

  /* 지형복구: carve()의 반대. 중심에 가까울수록 많이 채워 올린다(구덩이를 메우거나 둔덕을 만듦). */
  function fillTerrain(terrain, cx, radius, raise) {
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(W - 1, Math.ceil(cx + radius));
    const lo = Math.round(H * 0.20);
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const h = Math.sqrt(Math.max(0, radius * radius - dx * dx));
      const amt = raise * (h / radius);
      terrain[x] = Math.max(lo, Math.round(terrain[x] - amt));
    }
  }

  /* 그래플링 훅: 중력 없이 직선으로 쏴서 처음 걸리는 지형 지점을 찾는다. 못 찾으면 null. */
  function grappleAnchor(sx, sy, angle, terrain) {
    const rad = (angle * Math.PI) / 180;
    const dx = Math.cos(rad), dy = -Math.sin(rad);
    for (let d = 12; d <= GRAPPLE_RANGE; d += GRAPPLE_STEP) {
      const x = sx + dx * d, y = sy + dy * d;
      if (x < 0 || x >= W || y < 0) continue;
      if (y > H + 60) return null;
      const ix = Math.round(x);
      if (y >= terrain[ix]) return { x: ix, y: terrain[ix] };
    }
    return null;
  }

  return {
    W, H, GRAVITY, WIND_ACCEL, DT, MAX_FLIGHT,
    MIN_SPEED, MAX_SPEED, TANK_R,
    BLAST_INNER, BLAST_OUTER, MAX_DMG, CARVE_R, KNOCKBACK,
    FALL_DMG_PER_PX, MAX_FALL_DMG, COLORS,
    WEAPONS, WEAPON_META, WEAPON_DMG_MULT, SHOTGUN_SPREAD, PIERCE_EXTRA_T, HOMING_STEER, EMOTES,
    TICK_MS, BROADCAST_MS, MOVE_SPEED, MOVE_CAP, CLIFF_BLOCK,
    GRAPPLE_RANGE, GRAPPLE_REEL_SPEED, GRAPPLE_STEP,
    PARACHUTE_BUDGET, PARACHUTE_FALL_MULT,
    MINE_COUNT, TERRAFORM_COUNT, MINE_RADIUS, MINE_ARM_DELAY, MINE_DMG, TERRAFORM_RADIUS, TERRAFORM_RAISE,
    mulberry32, makeTerrain, aimToVelocity, muzzle,
    traceShot, tracePierce, traceHoming, blastDamage, carve, fillTerrain, groundAt, grappleAnchor,
  };
});
