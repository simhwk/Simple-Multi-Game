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
  const MAX_MOVE_DIST = 110;   // 이동 단계에서 한 라운드에 갈 수 있는 최대 거리(px)

  const COLORS = ['#ff5c5c', '#4dabf7', '#51cf66', '#ffd43b',
                  '#cc5de8', '#ff922b', '#22d3ee', '#f783ac'];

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

  /* 포탄 하나의 궤적. 모든 포탄은 '발사 전 지형'을 기준으로 각자 계산한다.
     그래야 순서에 상관없이 결과가 같다. */
  function traceShot(sx, sy, vx, vy, wind, terrain, tanks, ownerId) {
    const pts = [];
    const ax = wind * WIND_ACCEL;
    let x = sx, y = sy, t = 0, hit = null;

    while (t < MAX_FLIGHT) {
      pts.push(x, y);
      vx += ax * DT;
      vy += GRAVITY * DT;
      x += vx * DT;
      y += vy * DT;
      t += DT;

      if (x < -300 || x > W + 300 || y > H + 300) { hit = { x, y, t, type: 'out' }; break; }

      if (y >= 0) {
        for (let i = 0; i < tanks.length; i++) {
          const tk = tanks[i];
          if (!tk.alive) continue;
          if (tk.id === ownerId && t < 0.25) continue;   // 발사 직후 자기 포탄에 맞지 않도록
          const dx = x - tk.x, dy = y - (tk.y - TANK_R * 0.6);
          if (dx * dx + dy * dy <= (TANK_R + 4) * (TANK_R + 4)) {
            hit = { x, y, t, type: 'tank', id: tk.id };
            break;
          }
        }
        if (hit) break;
        const ix = Math.round(x);
        if (ix >= 0 && ix < W && y >= terrain[ix]) {
          hit = { x, y: terrain[ix], t, type: 'ground' };
          break;
        }
      }
    }
    if (!hit) hit = { x, y, t, type: 'timeout' };
    pts.push(hit.x, hit.y);
    return { pts, hit, flightTime: hit.t };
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

  return {
    W, H, GRAVITY, WIND_ACCEL, DT, MAX_FLIGHT,
    MIN_SPEED, MAX_SPEED, TANK_R,
    BLAST_INNER, BLAST_OUTER, MAX_DMG, CARVE_R, KNOCKBACK,
    FALL_DMG_PER_PX, MAX_FALL_DMG, MAX_MOVE_DIST, COLORS,
    mulberry32, makeTerrain, aimToVelocity, muzzle,
    traceShot, blastDamage, carve, groundAt,
  };
});
