import { ASTEROID_THEMES, EDUCATION_POOL, PICKUP_WEAPON_IDS, WeaponId } from './lexiconData.js';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export const ATRIUM_SAFE_DOME_RADIUS = 9.5;
export const ATRIUM_SAFE_DOME_FLOOR_Y = -11.42;
export const ATRIUM_SAFE_DOME_MIN_Y = -15;
export const ATRIUM_SAFE_DOME_MAX_Y = -1.5;

export function isInsideAtriumSafeDome(x: number, y: number, z: number): boolean {
  const horiz = Math.hypot(x, z);
  if (
    horiz >= ATRIUM_SAFE_DOME_RADIUS ||
    y <= ATRIUM_SAFE_DOME_MIN_Y ||
    y >= ATRIUM_SAFE_DOME_MAX_Y
  ) {
    return false;
  }
  const dy = Math.max(0, y - ATRIUM_SAFE_DOME_FLOOR_Y);
  return Math.hypot(horiz, dy) < ATRIUM_SAFE_DOME_RADIUS;
}

export interface AsteroidFieldData {
  id: string;
  name: string;
  color: number;
  hex: string;
  center: Vec3;
  N: number;
  voxelSize: number;
  half: number;
  outerRadius: number;
  isCenter: boolean;
  field: Float32Array;
  caveNodes: Vec3[];
  eliminatedPockets: number;
}

export interface PickupSpawnPoint {
  id: string;
  kind: 'weapon' | 'powerup';
  subType: WeaponId | 'overdrive' | 'surge' | 'sentinel';
  pos: Vec3;
}

export interface DroneSpawnPoint {
  id: string;
  orbitCenter: Vec3;
  orbitRadius: number;
  angle: number;
  height: number;
}

export interface TokenSpawnPoint {
  id: string;
  word: string;
  theme: string;
  fit: number;
  colorHex: string;
  pos: Vec3;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG & 3D Value Noise
// ---------------------------------------------------------------------------

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash3(ix: number, iy: number, iz: number, seed: number): number {
  let h =
    Math.imul(ix, 374761393) ^
    Math.imul(iy, 668265263) ^
    Math.imul(iz, 2147483647) ^
    Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

export function noise3D(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = smoothstep(x - ix);
  const fy = smoothstep(y - iy);
  const fz = smoothstep(z - iz);
  const c000 = hash3(ix, iy, iz, seed);
  const c100 = hash3(ix + 1, iy, iz, seed);
  const c010 = hash3(ix, iy + 1, iz, seed);
  const c110 = hash3(ix + 1, iy + 1, iz, seed);
  const c001 = hash3(ix, iy, iz + 1, seed);
  const c101 = hash3(ix + 1, iy, iz + 1, seed);
  const c011 = hash3(ix, iy + 1, iz + 1, seed);
  const c111 = hash3(ix + 1, iy + 1, iz + 1, seed);
  const x00 = c000 + (c100 - c000) * fx;
  const x10 = c010 + (c110 - c010) * fx;
  const x01 = c001 + (c101 - c001) * fx;
  const x11 = c011 + (c111 - c011) * fx;
  const y0 = x00 + (x10 - x00) * fy;
  const y1 = x01 + (x11 - x01) * fy;
  return (y0 + (y1 - y0) * fz) * 2 - 1;
}

export function fbm3D(x: number, y: number, z: number, seed: number): number {
  return (
    noise3D(x, y, z, seed) * 0.58 +
    noise3D(x * 2.07, y * 2.07, z * 2.07, seed + 17) * 0.28 +
    noise3D(x * 4.19, y * 4.19, z * 4.19, seed + 53) * 0.14
  );
}

// ---------------------------------------------------------------------------
// Watertight 256-case Marching Cubes Tables + BFS Pocket Elimination
// ---------------------------------------------------------------------------

export const MC_VERTS: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1],
  [0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1],
];

export const MC_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 0],
  [4, 5], [5, 6], [6, 7], [7, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

export const MC_TRI_TABLE: number[][] = (() => {
  const faces = [
    [0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4],
    [2, 3, 7, 6], [0, 4, 7, 3], [1, 2, 6, 5],
  ];
  const edgeMap = new Map<number, number>();
  MC_EDGES.forEach(([a, b], idx) => {
    edgeMap.set(a * 8 + b, idx);
    edgeMap.set(b * 8 + a, idx);
  });

  const table: number[][] = new Array(256);
  for (let mask = 0; mask < 256; mask++) {
    const adj = new Map<number, number>();
    for (const f of faces) {
      const b = f.map((v) => (mask >> v) & 1);
      const eIn: number[] = [];
      const eOut: number[] = [];
      for (let i = 0; i < 4; i++) {
        const u = f[i];
        const v = f[(i + 1) % 4];
        if (b[i] === 0 && b[(i + 1) % 4] === 1) eIn.push(edgeMap.get(u * 8 + v)!);
        else if (b[i] === 1 && b[(i + 1) % 4] === 0) eOut.push(edgeMap.get(u * 8 + v)!);
      }
      if (eIn.length === 1) {
        adj.set(eIn[0], eOut[0]);
      } else if (eIn.length === 2) {
        for (let i = 0; i < 4; i++) {
          if (b[i] === 1) {
            const prevE = edgeMap.get(f[(i + 3) % 4] * 8 + f[i])!;
            const nextE = edgeMap.get(f[i] * 8 + f[(i + 1) % 4])!;
            adj.set(prevE, nextE);
          }
        }
      }
    }
    const visited = new Set<number>();
    const tris: number[] = [];
    for (const start of adj.keys()) {
      if (visited.has(start)) continue;
      const loop: number[] = [];
      let cur: number | undefined = start;
      while (cur !== undefined && !visited.has(cur)) {
        visited.add(cur);
        loop.push(cur);
        cur = adj.get(cur);
      }
      for (let i = 1; i < loop.length - 1; i++) {
        tris.push(loop[0], loop[i + 1], loop[i]);
      }
    }
    table[mask] = tris;
  }
  return table;
})();

function distToSegment(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number
): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const abLenSq = abx * abx + aby * aby + abz * abz;
  let t = abLenSq > 1e-6 ? (apx * abx + apy * aby + apz * abz) / abLenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + abx * t);
  const dy = py - (ay + aby * t);
  const dz = pz - (az + abz * t);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function v3Normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function v3LerpNorm(a: Vec3, b: Vec3, t: number): Vec3 {
  return v3Normalize({
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  });
}

export function eliminateUnreachablePockets(field: Float32Array, N: number) {
  const total = N * N * N;
  const reachable = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const idx = (x: number, y: number, z: number) => x + N * (y + N * z);

  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        if (x === 0 || x === N - 1 || y === 0 || y === N - 1 || z === 0 || z === N - 1) {
          const id = idx(x, y, z);
          if (field[id] < 0 && !reachable[id]) {
            reachable[id] = 1;
            queue[tail++] = id;
          }
        }
      }
    }
  }

  const dirs = [
    [1, 0, 0], [-1, 0, 0],
    [0, 1, 0], [0, -1, 0],
    [0, 0, 1], [0, 0, -1],
  ];
  while (head < tail) {
    const cur = queue[head++];
    const x = cur % N;
    const y = ((cur / N) | 0) % N;
    const z = (cur / (N * N)) | 0;
    for (let d = 0; d < 6; d++) {
      const nx = x + dirs[d][0];
      const ny = y + dirs[d][1];
      const nz = z + dirs[d][2];
      if (nx >= 0 && nx < N && ny >= 0 && ny < N && nz >= 0 && nz < N) {
        const nid = idx(nx, ny, nz);
        if (!reachable[nid] && field[nid] < 0) {
          reachable[nid] = 1;
          queue[tail++] = nid;
        }
      }
    }
  }

  let eliminatedVoxels = 0;
  let eliminatedPockets = 0;
  const pocketVisited = new Uint8Array(total);

  for (let i = 0; i < total; i++) {
    if (field[i] < 0 && !reachable[i]) {
      if (!pocketVisited[i]) {
        eliminatedPockets++;
        let ph = 0;
        const pQueue = [i];
        pocketVisited[i] = 1;
        while (ph < pQueue.length) {
          const c = pQueue[ph++];
          const cx = c % N;
          const cy = ((c / N) | 0) % N;
          const cz = (c / (N * N)) | 0;
          for (let d = 0; d < 6; d++) {
            const nx = cx + dirs[d][0];
            const ny = cy + dirs[d][1];
            const nz = cz + dirs[d][2];
            if (nx >= 0 && nx < N && ny >= 0 && ny < N && nz >= 0 && nz < N) {
              const nid = idx(nx, ny, nz);
              if (!reachable[nid] && !pocketVisited[nid] && field[nid] < 0) {
                pocketVisited[nid] = 1;
                pQueue.push(nid);
              }
            }
          }
        }
      }
      field[i] = Math.abs(field[i]) + 0.55;
      eliminatedVoxels++;
    }
  }
  return { eliminatedPockets, eliminatedVoxels, reachable };
}

export interface AsteroidConfig {
  id: string;
  name: string;
  color: number;
  hex: string;
  center: Vec3;
  N: number;
  voxelSize: number;
  outerRadius: number;
  isCenter: boolean;
  seedOffset: number;
}

export function generateAsteroidFieldData(
  config: AsteroidConfig,
  worldSeed: number,
  rng: () => number
): AsteroidFieldData {
  const { id, name, color, hex, center, N, voxelSize, outerRadius, isCenter, seedOffset } = config;
  const half = (N - 1) * 0.5 * voxelSize;
  const field = new Float32Array(N * N * N);
  const idx = (x: number, y: number, z: number) => x + N * (y + N * z);
  const s = worldSeed + seedOffset;

  interface TunnelSeg {
    ax: number; ay: number; az: number;
    bx: number; by: number; bz: number;
    r: number;
    internalOnly?: boolean;
  }
  const tunnels: TunnelSeg[] = [];

  function carveSnakingWorm(
    startPos: Vec3,
    initDir: Vec3,
    steps: number,
    stepLen: number,
    baseRadius: number,
    steerFn: (pos: Vec3, dir: Vec3, step: number, t: number) => Vec3,
    internalOnlyFn?: (t: number) => boolean
  ): Vec3[] {
    let pos = { ...startPos };
    let dir = v3Normalize(initDir);
    const path: Vec3[] = [{ ...pos }];
    for (let step = 0; step < steps; step++) {
      const t = step / Math.max(1, steps - 1);
      const targetSteer = v3Normalize(steerFn(pos, dir, step, t));
      dir = v3LerpNorm(dir, targetSteer, 0.42);
      const nextPos: Vec3 = {
        x: pos.x + dir.x * stepLen,
        y: pos.y + dir.y * stepLen,
        z: pos.z + dir.z * stepLen,
      };
      const r = baseRadius + Math.sin(t * Math.PI * 3.0) * 0.45;
      tunnels.push({
        ax: pos.x, ay: pos.y, az: pos.z,
        bx: nextPos.x, by: nextPos.y, bz: nextPos.z,
        r,
        internalOnly: internalOnlyFn ? internalOnlyFn(t) : false,
      });
      pos = nextPos;
      path.push({ ...pos });
    }
    return path;
  }

  if (isCenter) {
    for (let i = 0; i < 6; i++) {
      const ang = (i / 6) * Math.PI * 2;
      const turnSign = i % 2 === 0 ? 1 : -1;
      const radial: Vec3 = { x: Math.cos(ang), y: 0, z: Math.sin(ang) };
      const tangent: Vec3 = { x: -Math.sin(ang) * turnSign, y: 0, z: Math.cos(ang) * turnSign };

      // 1. Direct Main Exit Tunnel: straight shot from Atrium portal (r=17.5) out to r=50 toward external asteroid
      const mainPath = carveSnakingWorm(
        { x: radial.x * 17.5, y: -7.2, z: radial.z * 17.5 },
        { x: radial.x, y: 0.12, z: radial.z },
        13, 2.7, 4.6,
        (_pos, _dir, _step, t) => {
          const wiggle = Math.sin(t * Math.PI * 2.0 + i) * 0.16;
          return {
            x: radial.x + tangent.x * wiggle,
            y: 0.14,
            z: radial.z + tangent.z * wiggle,
          };
        },
        () => false
      );

      // 2. Internal Maze Loop (r ~ 27.5, safely inside outer shell)
      const branchStart = mainPath[3];
      carveSnakingWorm(
        branchStart,
        { x: tangent.x, y: 0.15, z: tangent.z },
        11, 2.6, 3.5,
        (pos, _dir, _step, t) => {
          const rCur = Math.hypot(pos.x, pos.z) || 1;
          const out: Vec3 = { x: pos.x / rCur, y: 0, z: pos.z / rCur };
          const tan: Vec3 = { x: -out.z * turnSign, y: 0, z: out.x * turnSign };
          const radialPull = (27.5 - rCur) * 0.12;
          const verticalWave = Math.cos(t * Math.PI * 2.0 + i) * 0.35;
          return { x: tan.x + out.x * radialPull, y: verticalWave, z: tan.z + out.z * radialPull };
        },
        () => true
      );

      // 3. Upper Gallery Ring (r ~ 27.5, safely inside outer shell)
      const ang2 = ang + Math.PI / 6;
      const rad2: Vec3 = { x: Math.cos(ang2), y: 0, z: Math.sin(ang2) };
      carveSnakingWorm(
        { x: rad2.x * 18.5, y: 4.5, z: rad2.z * 18.5 },
        { x: rad2.x, y: 0.1, z: rad2.z },
        11, 2.6, 3.5,
        (pos, _dir, _step, t) => {
          const rCur = Math.hypot(pos.x, pos.z) || 1;
          const out: Vec3 = { x: pos.x / rCur, y: 0, z: pos.z / rCur };
          const tan: Vec3 = { x: -out.z * (-turnSign), y: 0, z: out.x * (-turnSign) };
          return {
            x: tan.x * 0.9 + out.x * ((27.5 - rCur) * 0.12),
            y: Math.sin(t * Math.PI * 2 + i) * 0.2,
            z: tan.z * 0.9 + out.z * ((27.5 - rCur) * 0.12),
          };
        },
        () => true
      );

      // 4. Corkscrew Connector linking lower maze up to upper gallery
      carveSnakingWorm(
        { x: rad2.x * 26.0, y: -5.5, z: rad2.z * 26.0 },
        { x: 0, y: 1, z: 0 },
        6, 2.5, 3.2,
        (pos, _dir, _step, t) => {
          const out = v3Normalize({ x: pos.x, y: 0, z: pos.z });
          const tan: Vec3 = { x: -out.z * turnSign, y: 0, z: out.x * turnSign };
          const k = 0.4 * Math.cos(t * Math.PI);
          return { x: tan.x * k, y: 0.85, z: tan.z * k };
        },
        () => true
      );
    }

    for (let c = 0; c < 2; c++) {
      const cAng = c * Math.PI + 0.5;
      carveSnakingWorm(
        { x: Math.cos(cAng) * 6.0, y: 11.0, z: Math.sin(cAng) * 6.0 },
        { x: Math.cos(cAng) * 0.4, y: 0.9, z: Math.sin(cAng) * 0.4 },
        11, 2.8, 4.2,
        (_pos, _dir, _step, t) => ({
          x: Math.cos(cAng + t * 1.4) * (0.4 + t * 0.6),
          y: 0.75 - t * 0.25,
          z: Math.sin(cAng + t * 1.4) * (0.4 + t * 0.6),
        })
      );
    }

    // Sub-floor catacomb tunnels linking outer lower caves back up into the Atrium rim
    for (let u = 0; u < 3; u++) {
      const uAng = (u / 3) * Math.PI * 2 + 0.3;
      carveSnakingWorm(
        { x: Math.cos(uAng) * 36.0, y: -13.0, z: Math.sin(uAng) * 36.0 },
        { x: -Math.cos(uAng), y: 0.05, z: -Math.sin(uAng) },
        12, 2.7, 3.3,
        (pos, _dir, _step, t) => {
          const inDir = v3Normalize({ x: -pos.x, y: 0, z: -pos.z });
          const tan: Vec3 = { x: -inDir.z, y: 0, z: inDir.x };
          return {
            x: inDir.x * 0.8 + tan.x * Math.sin(t * Math.PI * 2) * 0.55,
            y: t > 0.65 ? 0.55 : -0.1,
            z: inDir.z * 0.8 + tan.z * Math.sin(t * Math.PI * 2) * 0.55,
          };
        },
        () => true
      );
    }
  } else {
    const hubX = (rng() - 0.5) * 6.0;
    const hubY = (rng() - 0.5) * 5.0;
    const hubZ = (rng() - 0.5) * 6.0;
    const toCenter = v3Normalize({ x: -center.x, y: -center.y, z: -center.z });
    tunnels.push({
      ax: hubX, ay: hubY, az: hubZ,
      bx: toCenter.x * (outerRadius + 8.0),
      by: toCenter.y * (outerRadius + 8.0),
      bz: toCenter.z * (outerRadius + 8.0),
      r: 6.0,
    });

    const branchNodes: Array<[number, number, number]> = [];
    for (let b = 0; b < 8; b++) {
      const th = (b / 8) * Math.PI * 2 + (rng() - 0.5) * 0.45;
      const ph = (rng() - 0.5) * 1.25;
      const dx = Math.cos(th) * Math.cos(ph);
      const dy = Math.sin(ph);
      const dz = Math.sin(th) * Math.cos(ph);
      const midX = dx * outerRadius * 0.52 + (rng() - 0.5) * 7.5;
      const midY = dy * outerRadius * 0.52 + (rng() - 0.5) * 6.0;
      const midZ = dz * outerRadius * 0.52 + (rng() - 0.5) * 7.5;
      tunnels.push({ ax: hubX, ay: hubY, az: hubZ, bx: midX, by: midY, bz: midZ, r: 4.8 });
      tunnels.push({
        ax: midX, ay: midY, az: midZ,
        bx: dx * (outerRadius + 8.0),
        by: dy * (outerRadius + 8.0),
        bz: dz * (outerRadius + 8.0),
        r: 5.1,
      });
      branchNodes.push([midX, midY, midZ]);
    }
    for (let c = 0; c < 4; c++) {
      const a = branchNodes[c];
      const b = branchNodes[(c + 3) % branchNodes.length];
      tunnels.push({ ax: a[0], ay: a[1], az: a[2], bx: b[0], by: b[1], bz: b[2], r: 4.2, internalOnly: true });
    }
    for (let lvl = -1; lvl <= 1; lvl += 2) {
      const sx = (rng() - 0.5) * 10;
      const sz = (rng() - 0.5) * 10;
      tunnels.push({
        ax: hubX, ay: hubY, az: hubZ,
        bx: sx, by: lvl * outerRadius * 0.38, bz: sz,
        r: 4.6, internalOnly: true,
      });
    }
  }

  for (let z = 0; z < N; z++) {
    const lz = z * voxelSize - half;
    for (let y = 0; y < N; y++) {
      const ly = y * voxelSize - half;
      for (let x = 0; x < N; x++) {
        const lx = x * voxelSize - half;
        const dist = Math.sqrt(lx * lx + ly * ly + lz * lz);
        const disp = fbm3D(lx * 0.055, ly * 0.055, lz * 0.055, s) * (isCenter ? 5.6 : 5.0);
        let val = outerRadius + disp - dist;

        if (x === 0 || x === N - 1 || y === 0 || y === N - 1 || z === 0 || z === N - 1) {
          val = -3.0;
        } else {
          if (isCenter) {
            const atriumDist = Math.sqrt(lx * lx + (ly - 1.5) * (ly - 1.5) * 1.12 + lz * lz);
            const atriumCarve = 21.5 - atriumDist + fbm3D(lx * 0.09, ly * 0.09, lz * 0.09, s + 41) * 1.4;
            if (atriumCarve > 0) val = Math.min(val, -atriumCarve);
            if (lx * lx + lz * lz < 26.0 * 26.0 && ly < -11.5 && ly > -26.0) {
              val = Math.max(val, -11.5 - ly + 0.8);
            }
          } else {
            const chamberDist = Math.sqrt(lx * lx + ly * ly + lz * lz);
            const chamberCarve = 9.8 - chamberDist + fbm3D(lx * 0.11, ly * 0.11, lz * 0.11, s + 99) * 3.0;
            if (chamberCarve > 0) val = Math.min(val, -chamberCarve);
            const pocketNoise = fbm3D(lx * 0.13, ly * 0.13, lz * 0.13, s + 313);
            if (pocketNoise > 0.42 && dist < outerRadius - 4.2) {
              val = Math.min(val, -(pocketNoise - 0.42) * 11.0);
            }
          }

          for (let t = 0; t < tunnels.length; t++) {
            const tn = tunnels[t];
            if (tn.internalOnly && dist > outerRadius - 8.5) continue;
            const dSeg = distToSegment(lx, ly, lz, tn.ax, tn.ay, tn.az, tn.bx, tn.by, tn.bz);
            const carve = tn.r - dSeg;
            if (carve > 0) val = Math.min(val, -carve);
          }
        }
        field[idx(x, y, z)] = val;
      }
    }
  }

  const pocketReport = eliminateUnreachablePockets(field, N);

  const candidateNodes: Array<{ pos: Vec3; clearance: number }> = [];
  if (!isCenter) {
    for (let z = 4; z < N - 4; z += 1) {
      for (let y = 4; y < N - 5; y += 1) {
        for (let x = 4; x < N - 4; x += 1) {
          const idV = idx(x, y, z);
          const vCenter = field[idV];
          if (vCenter < -1.35 && pocketReport.reachable[idV]) {
            const vUp1 = field[idx(x, y + 1, z)];
            const vUp2 = field[idx(x, y + 2, z)];
            const vDn = field[idx(x, y - 1, z)];
            const vXp = field[idx(x + 1, y, z)];
            const vXm = field[idx(x - 1, y, z)];
            const vZp = field[idx(x, y, z + 1)];
            const vZm = field[idx(x, y, z - 1)];
            if (vUp1 < -0.8 && vUp2 < -0.25 && vDn < -0.4 && vXp < -0.7 && vXm < -0.7 && vZp < -0.7 && vZm < -0.7) {
              const lx = x * voxelSize - half;
              const ly = y * voxelSize - half;
              const lz = z * voxelSize - half;
              const d = Math.sqrt(lx * lx + ly * ly + lz * lz);
              if (d < outerRadius * 0.84) {
                const clearance = -(vCenter + vUp1 + vUp2 + vXp + vXm + vZp + vZm);
                candidateNodes.push({
                  pos: { x: center.x + lx, y: center.y + ly - 0.5, z: center.z + lz },
                  clearance,
                });
              }
            }
          }
        }
      }
    }
    candidateNodes.sort((a, b) => b.clearance - a.clearance);
  }

  return {
    id,
    name,
    color,
    hex,
    center,
    N,
    voxelSize,
    half,
    outerRadius,
    isCenter,
    field,
    caveNodes: candidateNodes.map((c) => c.pos),
    eliminatedPockets: pocketReport.eliminatedPockets,
  };
}

export function generateWorldData(seed: number): {
  asteroids: AsteroidFieldData[];
  pickups: PickupSpawnPoint[];
  drones: DroneSpawnPoint[];
} {
  const rng = mulberry32(seed);
  const asteroids: AsteroidFieldData[] = [];

  asteroids.push(
    generateAsteroidFieldData(
      {
        id: 'atrium',
        name: 'CENTRAL ATRIUM',
        color: 0xd8ecff,
        hex: '#d8ecff',
        center: { x: 0, y: 0, z: 0 },
        N: 46,
        voxelSize: 2.38,
        outerRadius: 41.0,
        isCenter: true,
        seedOffset: 11,
      },
      seed,
      rng
    )
  );

  for (let i = 0; i < 6; i++) {
    const theme = ASTEROID_THEMES[i];
    const ang = (i / 6) * Math.PI * 2;
    const dist = 144 + (rng() - 0.5) * 14;
    const elev = (i % 2 === 0 ? 10.0 : -7.0) + (rng() - 0.5) * 7.0;
    const center: Vec3 = { x: Math.cos(ang) * dist, y: elev, z: Math.sin(ang) * dist };
    asteroids.push(
      generateAsteroidFieldData(
        {
          id: theme.id,
          name: theme.name,
          color: theme.color,
          hex: theme.hex,
          center,
          N: 44,
          voxelSize: 2.25,
          outerRadius: 36.0,
          isCenter: false,
          seedOffset: 100 + i * 73,
        },
        seed,
        rng
      )
    );
  }

  // Deterministic Weapon & Power-Up Pickups
  const pickups: PickupSpawnPoint[] = [];
  const nudgeOpenAir = (pos: Vec3, dir: Vec3): Vec3 => {
    const out = { ...pos };
    for (let step = 0; step < 6; step++) {
      if (sampleWorldField(asteroids, out.x, out.y, out.z).val < -0.6) break;
      out.x += dir.x * 2.5;
      out.y += dir.y * 2.5;
      out.z += dir.z * 2.5;
    }
    return out;
  };

  // 1. 6 outer asteroid front approaches
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const wId = PICKUP_WEAPON_IDS[(i - 1) % PICKUP_WEAPON_IDS.length];
    const dirToCenter = v3Normalize({ x: -ast.center.x, y: -ast.center.y, z: -ast.center.z });
    const rawPos: Vec3 = {
      x: ast.center.x + dirToCenter.x * (ast.outerRadius + 6.5),
      y: ast.center.y + dirToCenter.y * (ast.outerRadius + 6.5) + 2.0,
      z: ast.center.z + dirToCenter.z * (ast.outerRadius + 6.5),
    };
    pickups.push({ id: `wpn_${i}`, kind: 'weapon', subType: wId, pos: nudgeOpenAir(rawPos, dirToCenter) });
  }

  // 2. 6 Central Atrium tunnel exit rims
  for (let i = 0; i < 6; i++) {
    const ang = (i / 6) * Math.PI * 2;
    const outDir = v3Normalize({ x: Math.cos(ang), y: 0.12, z: Math.sin(ang) });
    const rawPos: Vec3 = {
      x: Math.cos(ang) * 48.5,
      y: -1.5,
      z: Math.sin(ang) * 48.5,
    };
    const wId = PICKUP_WEAPON_IDS[(i + 2) % PICKUP_WEAPON_IDS.length];
    pickups.push({ id: `wpn_atrium_${i}`, kind: 'weapon', subType: wId, pos: nudgeOpenAir(rawPos, outDir) });
  }

  // 3. 6 mid-void grapple lane pickups
  for (let i = 0; i < 6; i++) {
    const ast = asteroids[i + 1];
    const ang = Math.atan2(ast.center.z, ast.center.x) + (i % 2 === 0 ? 0.14 : -0.14);
    const pos: Vec3 = {
      x: Math.cos(ang) * 96,
      y: ast.center.y * 0.65 + (i % 2 === 0 ? -4.5 : 8.5),
      z: Math.sin(ang) * 96,
    };
    const wId = PICKUP_WEAPON_IDS[(i + 3) % PICKUP_WEAPON_IDS.length];
    pickups.push({ id: `wpn_lane_${i}`, kind: 'weapon', subType: wId, pos });
  }

  // 4. 6 outer asteroid cave interior pickups
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const wId = PICKUP_WEAPON_IDS[(i + 1) % PICKUP_WEAPON_IDS.length];
    let pos: Vec3;
    if (ast.caveNodes.length > 0) {
      const limit = Math.min(ast.caveNodes.length, 24);
      const picked = ast.caveNodes[Math.floor(rng() * limit)];
      pos = { x: picked.x, y: picked.y + 0.8, z: picked.z };
    } else {
      pos = nudgeOpenAir(
        { x: ast.center.x, y: ast.center.y + ast.outerRadius + 5.5, z: ast.center.z },
        { x: 0, y: 1, z: 0 }
      );
    }
    pickups.push({ id: `wpn_cave_${i}`, kind: 'weapon', subType: wId, pos });
  }

  // 5. 6 outer asteroid upper crest pickups
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const ang = Math.atan2(ast.center.z, ast.center.x);
    const rawPos: Vec3 = {
      x: ast.center.x + Math.cos(ang + Math.PI / 2) * 6,
      y: ast.center.y + ast.outerRadius + 6.5,
      z: ast.center.z + Math.sin(ang + Math.PI / 2) * 6,
    };
    const wId = PICKUP_WEAPON_IDS[(i + 4) % PICKUP_WEAPON_IDS.length];
    pickups.push({
      id: `wpn_crest_${i}`,
      kind: 'weapon',
      subType: wId,
      pos: nudgeOpenAir(rawPos, { x: 0, y: 1, z: 0 }),
    });
  }

  for (let i = 0; i < 6; i++) {
    const ast = asteroids[i + 1];
    const ang = Math.atan2(ast.center.z, ast.center.x);
    const type: 'overdrive' | 'surge' = i % 2 === 0 ? 'overdrive' : 'surge';
    const pos: Vec3 = {
      x: Math.cos(ang) * 74,
      y: ast.center.y * 0.5 + 4.0,
      z: Math.sin(ang) * 74,
    };
    pickups.push({ id: `pwr_${i}`, kind: 'powerup', subType: type, pos });
  }

  // Giant Sentinel Core Powerup perched right on top of the Central Atrium asteroid
  pickups.push({
    id: 'pwr_sentinel',
    kind: 'powerup',
    subType: 'sentinel',
    pos: nudgeOpenAir({ x: 0, y: 45.5, z: 0 }, { x: 0, y: 1, z: 0 }),
  });

  // Deterministic Sentinel Drones
  const drones: DroneSpawnPoint[] = [];
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    drones.push({
      id: `drone_${i}`,
      orbitCenter: { ...ast.center },
      orbitRadius: ast.outerRadius + 13.0,
      angle: i * 1.1,
      height: (i % 2 === 0 ? 5 : -3),
    });
  }

  return { asteroids, pickups, drones };
}

export function generateRoundTokenSpawns(
  seed: number,
  roundIndex: number,
  asteroids: AsteroidFieldData[]
): TokenSpawnPoint[] {
  const currentRound = EDUCATION_POOL[roundIndex % EDUCATION_POOL.length];
  const rng = mulberry32(seed + roundIndex * 7919);
  const spawns: TokenSpawnPoint[] = [];
  let seq = 0;

  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const matching = currentRound.words.filter((w) => w.theme === ast.id);
    const placed: Vec3[] = [];

    for (const wordObj of matching) {
      let pos: Vec3 | null = null;
      if (ast.caveNodes.length > 0) {
        const poolLimit = Math.max(1, Math.min(ast.caveNodes.length, Math.ceil(ast.caveNodes.length * 0.45)));
        for (let attempt = 0; attempt < 40; attempt++) {
          const idxCand = Math.floor(rng() * poolLimit);
          const cand = ast.caveNodes[idxCand];
          if (placed.every((p) => Math.hypot(p.x - cand.x, p.y - cand.y, p.z - cand.z) >= 8.5)) {
            pos = { ...cand };
            break;
          }
        }
        if (!pos) pos = { ...ast.caveNodes[Math.floor(rng() * poolLimit)] };
        placed.push(pos);
      } else {
        pos = {
          x: ast.center.x + (rng() - 0.5) * 8,
          y: ast.center.y + ast.outerRadius + 1.8,
          z: ast.center.z + (rng() - 0.5) * 8,
        };
      }
      spawns.push({
        id: `tok_${roundIndex}_${seq++}_${wordObj.word}`,
        word: wordObj.word,
        theme: wordObj.theme,
        fit: wordObj.fit,
        colorHex: ast.hex,
        pos,
      });
    }
  }
  return spawns;
}

export function generateQuizTokenSpawns(
  seed: number,
  asteroids: AsteroidFieldData[],
  perAsteroid = 4
): TokenSpawnPoint[] {
  const rng = mulberry32(seed + 424242);
  const spawns: TokenSpawnPoint[] = [];
  let seq = 0;

  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const placed: Vec3[] = [];
    for (let k = 0; k < perAsteroid; k++) {
      let pos: Vec3 | null = null;
      if (ast.caveNodes.length > 0) {
        const poolLimit = Math.max(1, Math.min(ast.caveNodes.length, Math.ceil(ast.caveNodes.length * 0.45)));
        for (let attempt = 0; attempt < 40; attempt++) {
          const cand = ast.caveNodes[Math.floor(rng() * poolLimit)];
          if (placed.every((p) => Math.hypot(p.x - cand.x, p.y - cand.y, p.z - cand.z) >= 8.5)) {
            pos = { ...cand };
            break;
          }
        }
        if (!pos) pos = { ...ast.caveNodes[Math.floor(rng() * poolLimit)] };
        placed.push(pos);
      } else {
        pos = {
          x: ast.center.x + (rng() - 0.5) * 10,
          y: ast.center.y + ast.outerRadius + 2.0,
          z: ast.center.z + (rng() - 0.5) * 10,
        };
      }
      spawns.push({
        id: `qtok_${seq++}_${ast.id}`,
        word: ast.name,
        theme: ast.id,
        fit: 1,
        colorHex: ast.hex,
        pos,
      });
    }
  }
  return spawns;
}

export function pickRespawnTokenPosition(ast: AsteroidFieldData, existing: Vec3[]): Vec3 {
  if (ast.caveNodes.length > 0) {
    const poolLimit = Math.max(1, Math.min(ast.caveNodes.length, Math.ceil(ast.caveNodes.length * 0.5)));
    let bestCand = ast.caveNodes[0];
    let bestMinDist = -1;
    for (let attempt = 0; attempt < 24; attempt++) {
      const cand = ast.caveNodes[Math.floor(Math.random() * poolLimit)];
      const minDist = existing.reduce(
        (acc, p) => Math.min(acc, Math.hypot(p.x - cand.x, p.y - cand.y, p.z - cand.z)),
        Infinity
      );
      if (minDist >= 9.0) return { ...cand };
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        bestCand = cand;
      }
    }
    return { ...bestCand };
  }
  return {
    x: ast.center.x + (Math.random() - 0.5) * 10,
    y: ast.center.y + ast.outerRadius + 2.2,
    z: ast.center.z + (Math.random() - 0.5) * 10,
  };
}

// ---------------------------------------------------------------------------
// O(1) Trilinear Scalar-Field Lookup & Normal
// ---------------------------------------------------------------------------

export function sampleAsteroidField(ast: AsteroidFieldData, wx: number, wy: number, wz: number): number {
  const gx = (wx - ast.center.x + ast.half) / ast.voxelSize;
  const gy = (wy - ast.center.y + ast.half) / ast.voxelSize;
  const gz = (wz - ast.center.z + ast.half) / ast.voxelSize;
  const N = ast.N;
  if (gx < 0 || gx >= N - 1 || gy < 0 || gy >= N - 1 || gz < 0 || gz >= N - 1) return -5.0;
  const x0 = gx | 0;
  const y0 = gy | 0;
  const z0 = gz | 0;
  const fx = gx - x0;
  const fy = gy - y0;
  const fz = gz - z0;
  const f = ast.field;
  const idx = (x: number, y: number, z: number) => x + N * (y + N * z);
  const c000 = f[idx(x0, y0, z0)], c100 = f[idx(x0 + 1, y0, z0)];
  const c010 = f[idx(x0, y0 + 1, z0)], c110 = f[idx(x0 + 1, y0 + 1, z0)];
  const c001 = f[idx(x0, y0, z0 + 1)], c101 = f[idx(x0 + 1, y0, z0 + 1)];
  const c011 = f[idx(x0, y0 + 1, z0 + 1)], c111 = f[idx(x0 + 1, y0 + 1, z0 + 1)];
  const x00 = c000 + (c100 - c000) * fx;
  const x10 = c010 + (c110 - c010) * fx;
  const x01 = c001 + (c101 - c001) * fx;
  const x11 = c011 + (c111 - c011) * fx;
  const y0v = x00 + (x10 - x00) * fy;
  const y1v = x01 + (x11 - x01) * fy;
  return y0v + (y1v - y0v) * fz;
}

export function sampleWorldField(
  asteroids: AsteroidFieldData[],
  wx: number, wy: number, wz: number
): { val: number; asteroid: AsteroidFieldData | null } {
  let maxVal = -10.0;
  let hitAst: AsteroidFieldData | null = null;
  for (let i = 0; i < asteroids.length; i++) {
    const a = asteroids[i];
    const dx = wx - a.center.x;
    const dy = wy - a.center.y;
    const dz = wz - a.center.z;
    const bound = a.half + 4.0;
    if (Math.abs(dx) > bound || Math.abs(dy) > bound || Math.abs(dz) > bound) continue;
    const v = sampleAsteroidField(a, wx, wy, wz);
    if (v > maxVal) {
      maxVal = v;
      hitAst = a;
    }
  }
  return { val: maxVal, asteroid: hitAst };
}

export function sampleWorldNormal(ast: AsteroidFieldData, wx: number, wy: number, wz: number): Vec3 {
  const e = 0.45;
  const nx = sampleAsteroidField(ast, wx - e, wy, wz) - sampleAsteroidField(ast, wx + e, wy, wz);
  const ny = sampleAsteroidField(ast, wx, wy - e, wz) - sampleAsteroidField(ast, wx, wy + e, wz);
  const nz = sampleAsteroidField(ast, wx, wy, wz - e) - sampleAsteroidField(ast, wx, wy, wz + e);
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  return { x: nx / len, y: ny / len, z: nz / len };
}

/**
 * Carves a spherical air tunnel/cavity into an outer asteroid's scalar field.
 * Returns true if any voxel changed (negative scalar values denote open air).
 */
export function carveAsteroidSphere(
  ast: AsteroidFieldData,
  wx: number,
  wy: number,
  wz: number,
  radius: number
): boolean {
  if (ast.isCenter) return false;
  const lx = wx - ast.center.x;
  const ly = wy - ast.center.y;
  const lz = wz - ast.center.z;

  const { N, voxelSize, half, field } = ast;
  const pad = radius + voxelSize * 1.5;
  const minX = Math.max(1, Math.floor((lx - pad + half) / voxelSize));
  const maxX = Math.min(N - 2, Math.ceil((lx + pad + half) / voxelSize));
  const minY = Math.max(1, Math.floor((ly - pad + half) / voxelSize));
  const maxY = Math.min(N - 2, Math.ceil((ly + pad + half) / voxelSize));
  const minZ = Math.max(1, Math.floor((lz - pad + half) / voxelSize));
  const maxZ = Math.min(N - 2, Math.ceil((lz + pad + half) / voxelSize));

  let changed = false;
  for (let z = minZ; z <= maxZ; z++) {
    const vz = z * voxelSize - half;
    const dz = vz - lz;
    for (let y = minY; y <= maxY; y++) {
      const vy = y * voxelSize - half;
      const dy = vy - ly;
      const rowBase = y * N + z * N * N;
      for (let x = minX; x <= maxX; x++) {
        const vx = x * voxelSize - half;
        const dx = vx - lx;
        const dist = Math.hypot(dx, dy, dz);
        if (dist > pad) continue;
        const carveVal = dist - radius;
        const idx = x + rowBase;
        if (carveVal < field[idx]) {
          field[idx] = carveVal;
          changed = true;
        }
      }
    }
  }
  return changed;
}
