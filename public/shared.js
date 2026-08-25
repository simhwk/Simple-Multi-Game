/* 서버와 클라이언트가 함께 쓰는 상수 · 지형 · 물리 코드.
   같은 입력이면 같은 결과가 나와야 하므로 이 파일 안에서만 계산한다.

   v1.2: 지형을 '컬럼당 높이 하나'인 높이맵에서 2D 격자(동굴·처마·공중 발판 가능)로 바꿨다.
   그에 맞춰 탱크 물리도 "걷기만" 하던 것에서 중력 + 점프 + 그래플링이 있는
   진짜 2D 플랫포머 물리로 다시 짰다. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shared = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {

  const CELL = 8;             // 지형 격자 한 칸의 크기(px)
  const GRID_W = 170;         // 격자 가로 칸 수
  const GRID_H = 80;          // 격자 세로 칸 수
  const W = GRID_W * CELL;    // 전장 가로(px) = 1360. 가로 화면 기준으로 넓게 잡았다
  const H = GRID_H * CELL;    // 전장 세로(px) = 640

  const GRAVITY = 420;       // px/s^2 (포탄·탱크 공용)
  const WIND_ACCEL = 6;      // 바람 1당 가속도
  const DT = 1 / 120;        // 포탄 시뮬레이션 스텝
  const MAX_FLIGHT = 10;     // 포탄 최대 비행 시간(초)

  const MIN_SPEED = 150;
  const MAX_SPEED = 980;     // 최대 사거리가 전장 폭과 비슷해지는 값

  const TANK_R = 13;
  const BLAST_INNER = 26;    // 이 안은 최대 데미지
  const BLAST_OUTER = 78;    // 이 밖은 데미지 없음
  const MAX_DMG = 36;
  const CARVE_R = 32;        // 지형이 파이는 반경
  const KNOCKBACK = 30;      // 폭발 넉백 세기(px)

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
  const SHOTGUN_SPREAD = 90;     // 세 발의 좌우 속도 차이(px/s)
  const PIERCE_EXTRA_T = 0.22;   // 지형에 닿은 뒤에도 더 파고드는 시간(초)
  const HOMING_STEER = 60;       // 유도탄이 적 쪽으로 휘는 가속도(px/s^2)

  const EMOTES = ['👍', '😂', '🔥', '😱', '💀', '👏'];   // 탈락자가 던지는 응원 이모지

  /* v1.1/v1.2 — 실시간 이동 (조준 페이즈 안에서 동작) */
  const TICK_MS = 50;             // 서버 이동 계산 주기
  const BROADCAST_MS = 150;       // 위치를 전원에게 알리는 주기
  const MOVE_SPEED = 220;         // 좌우 이동 속도(px/s)
  const MOVE_CAP = 999999;        // v1.2: 거리 캡 대신 중력·지형이 자연스럽게 이동을 제한한다 (사실상 무제한)
  const JUMP_SPEED = 320;         // 점프 초기 상승 속도(px/s)
  const MAX_FALL_SPEED = 900;     // 낙하 종단 속도(px/s)
  const STEP_UP_MAX = CELL * 3;   // 걷다가 자동으로 넘을 수 있는 턱 높이(px)

  const GRAPPLE_RANGE = 560;      // 훅이 도달할 수 있는 최대 거리(px)
  const GRAPPLE_REEL_SPEED = 380; // 걸린 지점으로 당겨지는 속도(px/s)
  const GRAPPLE_STEP = 6;         // 훅 경로를 탐색하는 간격(px)

  const PARACHUTE_BUDGET = 2;         // 라운드당 낙하산 사용 가능 시간(초)
  const PARACHUTE_FALL_MULT = 0.35;   // 낙하산을 펼친 동안 낙하 데미지 배율

  const MINE_COUNT = 2;           // 판 시작 시 지급되는 지뢰 개수
  const TERRAFORM_COUNT = 2;      // 판 시작 시 지급되는 지형복구 개수
  const MINE_RADIUS = 16;         // 밟았다고 판정하는 반경(px)
  const MINE_ARM_DELAY = 0.4;     // 설치 후 이 시간(초)이 지나야 터짐 (자기 발밑에 놓자마자 안 터지게)
  const MINE_DMG = 30;            // 문서상 "직격보다 낮고 낙하보다 높게"가 수치상 동시에 성립하지 않아 중간값으로 정함
  const TERRAFORM_RADIUS = 30;    // 지형을 채우는 반경(px)

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------------------------------------------------------------- 지형(2D 격자) */

  function gxAt(x) { return Math.max(0, Math.min(GRID_W - 1, Math.floor(x / CELL))); }
  function gyAt(y) { return Math.max(0, Math.min(GRID_H - 1, Math.floor(y / CELL))); }

  function isSolidCell(grid, gx, gy) {
    if (gx < 0 || gx >= GRID_W || gy < 0 || gy >= GRID_H) return false;
    return grid[gy * GRID_W + gx] === 1;
  }
  function isSolidAt(grid, x, y) { return isSolidCell(grid, gxAt(x), gyAt(y)); }

  /* 셀룰러 오토마타 + 명시적 굴착으로 동굴·처마·공중 발판이 있는 지형을 만든다.
     1) 위쪽은 하늘, 아래쪽만 밀도 높게 채운 뒤 CA로 다듬어 '땅덩어리 + 자잘한 구멍'을 만들고
     2) 표면 근처에서 시작하는 구불구불한 터널을 여러 개 파내어 처마(오버행)와 넓은 동굴을 만들고
     3) 하늘 영역에 땅과 떨어진 공중 발판을 몇 개 따로 박아 넣는다. */
  function makeTerrain(seed) {
    const rnd = mulberry32(seed);
    const DENSITY = 0.62;

    // 열마다 땅이 시작되는 높이를 사인파 몇 개로 흔들어 언덕과 골짜기를 만든다(평평한 일직선 방지)
    const landTop = new Int16Array(GRID_W);
    const ph = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
    const wl = [0.9 + rnd() * 0.6, 2.3 + rnd() * 1.4, 5.0 + rnd() * 3.0];
    let LAND_TOP_MIN = GRID_H;
    for (let gx = 0; gx < GRID_W; gx++) {
      const u = gx / GRID_W;
      const h = Math.sin(u * Math.PI * 2 * wl[0] + ph[0]) * 9
              + Math.sin(u * Math.PI * 2 * wl[1] + ph[1]) * 5
              + Math.sin(u * Math.PI * 2 * wl[2] + ph[2]) * 2.5;
      const t = Math.round(30 + h);
      landTop[gx] = Math.max(12, Math.min(GRID_H - 14, t));
      if (landTop[gx] < LAND_TOP_MIN) LAND_TOP_MIN = landTop[gx];
    }

    let cur = new Uint8Array(GRID_W * GRID_H);
    for (let gx = 0; gx < GRID_W; gx++) {
      for (let gy = landTop[gx]; gy < GRID_H; gy++) cur[gy * GRID_W + gx] = rnd() < DENSITY ? 1 : 0;
    }

    for (let iter = 0; iter < 4; iter++) {
      const next = new Uint8Array(GRID_W * GRID_H);
      for (let gx = 0; gx < GRID_W; gx++) {
        for (let gy = landTop[gx]; gy < GRID_H; gy++) {
          let n = 0;
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              if (ox === 0 && oy === 0) continue;
              const nx = gx + ox, ny = gy + oy;
              if (nx < 0 || nx >= GRID_W || ny >= GRID_H) { n++; continue; }   // 좌우/아래 바깥은 벽 취급
              if (ny < landTop[nx]) continue;   // 하늘 쪽 이웃은 세지 않음(경계가 자연스럽게 들쭉날쭉해짐)
              if (cur[ny * GRID_W + nx]) n++;
            }
          }
          const idx = gy * GRID_W + gx;
          next[idx] = n >= 5 ? 1 : (n <= 2 ? 0 : cur[idx]);
        }
      }
      cur = next;
    }
    const LAND_TOP = LAND_TOP_MIN;

    // 표면 근처에서 시작하는 구불구불한 터널을 굴착 -> 입구가 지표면에 뚫려 처마(오버행)가 생긴다
    const tunnelCount = 5 + Math.floor(rnd() * 3);
    for (let t = 0; t < tunnelCount; t++) {
      let tx = 40 + rnd() * (W - 80);
      let ty = (LAND_TOP + rnd() * 10) * CELL;
      let dir = Math.PI / 2 + (rnd() - 0.5) * 1.4;   // 대체로 아래쪽을 향해 뻗어나감
      const steps = 24 + Math.floor(rnd() * 28);
      for (let s = 0; s < steps; s++) {
        carve(cur, tx, ty, 12 + rnd() * 15);
        dir += (rnd() - 0.5) * 0.9;
        tx += Math.cos(dir) * 17;
        ty += Math.sin(dir) * 17;
        if (tx < 24 || tx > W - 24) dir = Math.PI - dir;
        if (ty > H - 28) dir = -Math.abs(dir);
      }
    }
    // 큼직한 동굴(방)도 몇 개 뚫어서 확 트인 공간을 만든다
    const cavernCount = 2 + Math.floor(rnd() * 3);
    for (let c = 0; c < cavernCount; c++) {
      const cx = 60 + rnd() * (W - 120);
      const cy = (LAND_TOP + 8 + rnd() * (GRID_H - LAND_TOP - 16)) * CELL;
      carve(cur, cx, cy, 42 + rnd() * 32);
    }

    // 하늘 영역에 땅과 떨어진 공중 발판을 몇 개 박아 넣는다
    const platformCount = 5 + Math.floor(rnd() * 4);
    for (let i = 0; i < platformCount; i++) {
      const px = 50 + rnd() * (W - 100);
      const py = (5 + rnd() * (LAND_TOP - 9)) * CELL;
      const segs = 3 + Math.floor(rnd() * 4);
      for (let k = 0; k < segs; k++) {
        fillTerrain(cur, px + (k - segs / 2) * 15, py + Math.sin(k * 1.3) * 5, 11 + rnd() * 4);
      }
    }

    for (let gx = 0; gx < GRID_W; gx++) for (let gy = 0; gy < 3; gy++) cur[gy * GRID_W + gx] = 0;   // 맨 위 몇 줄은 항상 하늘(스폰 안전)

    // 세로로 완전히 뻥 뚫린 열(스폰하면 끝없이 추락)이 있으면 아래쪽에 작은 발판을 강제로 만든다
    for (let gx = 0; gx < GRID_W; gx++) {
      let any = false;
      for (let gy = 0; gy < GRID_H; gy++) if (cur[gy * GRID_W + gx]) { any = true; break; }
      if (!any) {
        const gy = GRID_H - 6 - Math.floor(rnd() * 8);
        for (let dx = -2; dx <= 2; dx++) {
          const nx = gx + dx; if (nx < 0 || nx >= GRID_W) continue;
          for (let dy = 0; dy < 3; dy++) cur[(gy + dy) * GRID_W + nx] = 1;
        }
      }
    }
    return cur;
  }

  /* x열에서 fromY 이상(아래쪽)에 있는 첫 solid 표면의 y(셀 윗면)를 찾는다. 없으면 null(낭떠러지 = 즉사 구간). */
  function findSurfaceBelow(grid, x, fromY) {
    const gx = gxAt(x);
    let gy = Math.max(0, Math.floor(fromY / CELL));
    while (gy < GRID_H && !isSolidCell(grid, gx, gy)) gy++;
    if (gy >= GRID_H) return null;
    return gy * CELL;
  }

  /* x열에서 가장 위쪽 solid 표면. 탱크 배치용 — 동굴 안에 갇히지 않게 항상 '지붕' 위에 놓는다. */
  function topSurfaceY(grid, x) {
    const gx = gxAt(x);
    for (let gy = 0; gy < GRID_H; gy++) if (isSolidCell(grid, gx, gy)) return gy * CELL;
    return H - CELL * 4;   // 이론상 없어야 하지만(스폰 안전장치) 방어적으로 처리
  }

  /* 폭발/지뢰: 원형으로 지형을 깎는다. */
  function carve(grid, cx, cy, r) {
    const gx0 = gxAt(cx - r), gx1 = gxAt(cx + r), gy0 = gyAt(cy - r), gy1 = gyAt(cy + r);
    const r2 = r * r;
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const dx = (gx * CELL + CELL / 2) - cx, dy = (gy * CELL + CELL / 2) - cy;
        if (dx * dx + dy * dy <= r2) grid[gy * GRID_W + gx] = 0;
      }
    }
  }

  /* 지형복구: carve()의 반대. 원형으로 채워 넣는다(구덩이를 메우거나 둔덕/발판을 만듦). */
  function fillTerrain(grid, cx, cy, r) {
    const gx0 = gxAt(cx - r), gx1 = gxAt(cx + r), gy0 = gyAt(cy - r), gy1 = gyAt(cy + r);
    const r2 = r * r;
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const dx = (gx * CELL + CELL / 2) - cx, dy = (gy * CELL + CELL / 2) - cy;
        if (dx * dx + dy * dy <= r2) grid[gy * GRID_W + gx] = 1;
      }
    }
  }

  /* ---------------------------------------------------------------- 탱크 물리(2D) */

  /* 한 틱 동안 탱크를 움직인다: 걷기(자동 계단 오르기 포함) -> 점프 -> 중력/착지.
     tank는 { x, y, vy, grounded, airStartY } 형태. y는 탱크 '발밑' 좌표.
     반환값의 fallDist가 있으면 착지하며 낙하 데미지를 계산해야 한다는 뜻. */
  function tickTankPhysics(tank, grid, dt, moveDir, wantJump) {
    // 발밑이 파괴됐을 수 있으니 접지 상태를 다시 확인
    if (tank.grounded && !isSolidCell(grid, gxAt(tank.x), gyAt(tank.y))) {
      tank.grounded = false; tank.airStartY = tank.y; tank.vy = 0;
    }

    if (moveDir) {
      const dist = MOVE_SPEED * dt;
      const targetX = Math.max(TANK_R, Math.min(W - TANK_R, tank.x + moveDir * dist));
      if (tank.grounded) {
        const wallBlocked = isSolidCell(grid, gxAt(targetX), gyAt(tank.y - CELL * 1.5));
        if (!wallBlocked) {
          const surf = findSurfaceBelow(grid, targetX, tank.y - CELL * 3);
          if (surf === null) {
            tank.x = targetX; tank.grounded = false; tank.airStartY = tank.y;
          } else if (Math.abs(surf - tank.y) <= STEP_UP_MAX || surf > tank.y) {
            tank.x = targetX; tank.y = surf;
          }
          // 그보다 높은 턱이면 벽으로 취급 -> 이동 취소
        }
      } else {
        if (!isSolidCell(grid, gxAt(targetX), gyAt(tank.y))) tank.x = targetX;
      }
    }

    if (wantJump && tank.grounded) {
      tank.vy = -JUMP_SPEED;
      tank.grounded = false;
      tank.airStartY = tank.y;
    }

    let fallDist = 0;
    if (!tank.grounded) {
      tank.vy = Math.min(tank.vy + GRAVITY * dt, MAX_FALL_SPEED);
      const newY = tank.y + tank.vy * dt;
      if (tank.vy >= 0) {
        const surf = findSurfaceBelow(grid, tank.x, tank.y);
        if (surf !== null && newY >= surf) {
          fallDist = surf - tank.airStartY;
          tank.y = surf; tank.vy = 0; tank.grounded = true;
        } else {
          tank.y = newY;
        }
      } else {
        if (isSolidCell(grid, gxAt(tank.x), gyAt(newY))) tank.vy = 0;
        else tank.y = newY;
      }
    }
    return { fallDist: fallDist > 12 ? fallDist : 0 };
  }

  function tickGrapple(tank, dt) {
    const g = tank.grappling;
    const dx = g.x - tank.x, dy = g.y - tank.y;
    const dist = Math.hypot(dx, dy);
    const step = GRAPPLE_REEL_SPEED * dt;
    if (dist <= step || dist < 1) {
      tank.x = g.x; tank.y = g.y;
      tank.grappling = null;
      tank.vy = 0;
      tank.grounded = false;   // 다음 틱 중력 계산에서 접지 여부가 자연히 판정된다
    } else {
      tank.x += (dx / dist) * step;
      tank.y += (dy / dist) * step;
    }
  }

  /* 그래플링 훅: 중력 없이 직선으로 쏴서 처음 걸리는 지형 지점을 찾는다. 못 찾으면 null. */
  function grappleAnchor(sx, sy, angle, grid) {
    const rad = (angle * Math.PI) / 180;
    const dx = Math.cos(rad), dy = -Math.sin(rad);
    for (let d = 12; d <= GRAPPLE_RANGE; d += GRAPPLE_STEP) {
      const x = sx + dx * d, y = sy + dy * d;
      if (x < 0 || x >= W || y < 0 || y > H + 60) continue;
      if (isSolidAt(grid, x, y)) return { x, y };
    }
    return null;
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

  /* ---------------------------------------------------------------- 포탄 물리 */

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
  function checkHit(s, grid, tanks, ownerId, ignoreTerrain) {
    if (s.x < -300 || s.x > W + 300 || s.y > H + 300) return { x: s.x, y: s.y, t: s.t, type: 'out' };
    if (s.y < 0) return null;
    for (let i = 0; i < tanks.length; i++) {
      const tk = tanks[i];
      if (!tk.alive) continue;
      if (tk.id === ownerId && s.t < 0.25) continue;   // 발사 직후 자기 포탄에 맞지 않도록
      const dx = s.x - tk.x, dy = s.y - (tk.y - TANK_R * 0.6);
      if (dx * dx + dy * dy <= (TANK_R + 4) * (TANK_R + 4)) return { x: s.x, y: s.y, t: s.t, type: 'tank', id: tk.id };
    }
    if (!ignoreTerrain && isSolidAt(grid, s.x, s.y)) return { x: s.x, y: s.y, t: s.t, type: 'ground' };
    return null;
  }

  /* 포탄 하나의 궤적. 모든 포탄은 '발사 전 지형'을 기준으로 각자 계산한다.
     그래야 순서에 상관없이 결과가 같다.
     opts.t0: 애니메이션 표시용 시작 시각(관통탄 2단계 등에 사용). opts.maxT: 이 시각을 넘기면 강제 종료.
     opts.ignoreTerrain: 지형을 통과한다(관통탄 2단계). */
  function traceShot(sx, sy, vx, vy, wind, grid, tanks, ownerId, opts) {
    opts = opts || {};
    const s = { x: sx, y: sy, vx, vy, t: opts.t0 || 0 };
    const maxT = opts.maxT != null ? opts.maxT : MAX_FLIGHT;
    const pts = [];
    let hit = null;

    while (s.t < maxT) {
      pts.push(s.x, s.y);
      stepFlight(s, wind);
      hit = checkHit(s, grid, tanks, ownerId, opts.ignoreTerrain);
      if (hit) break;
    }
    if (!hit) hit = { x: s.x, y: s.y, t: s.t, type: opts.ignoreTerrain ? 'pierceEnd' : 'timeout' };
    pts.push(hit.x, hit.y);
    return { pts, hit, flightTime: hit.t, end: { x: s.x, y: s.y, vx: s.vx, vy: s.vy, t: s.t } };
  }

  /* 관통탄: 원래라면 지형에 닿았을 지점까지는 똑같이 날아가다가, 거기서 멈추지 않고
     지형을 무시한 채 조금 더 파고들어가 그 안에서 터진다. */
  function tracePierce(sx, sy, vx, vy, wind, grid, tanks, ownerId) {
    const normal = traceShot(sx, sy, vx, vy, wind, grid, tanks, ownerId);
    if (normal.hit.type !== 'ground') return normal;   // 탱크에 직격했거나 화면 밖이면 관통 의미 없음
    return traceShot(sx, sy, vx, vy, wind, grid, tanks, ownerId, {
      maxT: normal.hit.t + PIERCE_EXTRA_T,
      ignoreTerrain: true,
    });
  }

  /* 유도탄: 매 스텝 가장 가까운 적 쪽으로 살짝 휘어간다. 위력은 약하다(WEAPON_DMG_MULT). */
  function traceHoming(sx, sy, vx, vy, wind, grid, tanks, ownerId) {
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
      hit = checkHit(s, grid, tanks, ownerId, false);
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

  return {
    CELL, GRID_W, GRID_H, W, H, GRAVITY, WIND_ACCEL, DT, MAX_FLIGHT,
    MIN_SPEED, MAX_SPEED, TANK_R,
    BLAST_INNER, BLAST_OUTER, MAX_DMG, CARVE_R, KNOCKBACK,
    FALL_DMG_PER_PX, MAX_FALL_DMG, COLORS,
    WEAPONS, WEAPON_META, WEAPON_DMG_MULT, SHOTGUN_SPREAD, PIERCE_EXTRA_T, HOMING_STEER, EMOTES,
    TICK_MS, BROADCAST_MS, MOVE_SPEED, MOVE_CAP, JUMP_SPEED, MAX_FALL_SPEED, STEP_UP_MAX,
    GRAPPLE_RANGE, GRAPPLE_REEL_SPEED, GRAPPLE_STEP,
    PARACHUTE_BUDGET, PARACHUTE_FALL_MULT,
    MINE_COUNT, TERRAFORM_COUNT, MINE_RADIUS, MINE_ARM_DELAY, MINE_DMG, TERRAFORM_RADIUS,
    mulberry32, makeTerrain, gxAt, gyAt, isSolidCell, isSolidAt, findSurfaceBelow, topSurfaceY,
    carve, fillTerrain, tickTankPhysics, tickGrapple, grappleAnchor,
    aimToVelocity, muzzle, traceShot, tracePierce, traceHoming, blastDamage,
  };
});
