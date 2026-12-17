import * as THREE from 'three';
import {
  ATRIUM_SAFE_DOME_FLOOR_Y,
  ATRIUM_SAFE_DOME_RADIUS,
  AsteroidFieldData,
  MC_EDGES,
  MC_TRI_TABLE,
  MC_VERTS,
  Vec3,
  generateAsteroidFieldData,
  mulberry32,
  sampleAsteroidField,
  sampleWorldNormal,
} from '../../../shared/worldGen';
import { WEAPONS, WeaponId } from '../../../shared/lexiconData';
import { Assets } from '../assets/assetLoader';

export const sharedLightUniforms = {
  uFlashPos: { value: new THREE.Vector3() },
  uFlashDir: { value: new THREE.Vector3(0, 0, -1) },
  uFlashOn: { value: 1.0 },
  uTime: { value: 0.0 },
};

export interface BuiltAsteroid extends AsteroidFieldData {
  mesh: THREE.Mesh;
}

export interface AnimatedProp {
  mesh: THREE.Object3D;
  rotSpeed?: Vec3;
  bobAmp?: number;
  bobSpeed?: number;
  bobPhase?: number;
  baseY?: number;
}

export interface GauntletPlatform {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface GauntletTarget {
  group: THREE.Group;
  bodyHitbox: THREE.Mesh;
  headHitbox: THREE.Mesh;
  hit: boolean;
  basePos: THREE.Vector3;
}

export interface PracticeTarget {
  group: THREE.Group;
  bodyHitbox: THREE.Mesh;
  headHitbox: THREE.Mesh;
  hitFlash: number;
  basePos: THREE.Vector3;
}

export interface TokenVisual {
  id: string;
  word: string;
  theme: string;
  fit: number;
  colorHex: string;
  hp: number;
  maxHp: number;
  basePos: THREE.Vector3;
  group: THREE.Group;
  hitbox: THREE.Mesh;
  hpBars: THREE.Mesh[];
}

export interface PickupVisual {
  id: string;
  kind: 'weapon' | 'powerup';
  subType: string;
  pos: THREE.Vector3;
  group: THREE.Group;
  core: THREE.Object3D;
  ring: THREE.Mesh;
}

export interface DroneVisual {
  id: string;
  group: THREE.Group;
  bodyHitbox: THREE.Mesh;
  headHitbox: THREE.Mesh;
  orbitCenter: THREE.Vector3;
  orbitRadius: number;
  height: number;
  targetAngle: number;
  currentAngle: number;
  initialized: boolean;
}

export function makeLabelSprite(
  text: string,
  colorHex: string,
  fontSize = 44,
  bgAlpha = 0.76,
  scaleX = 3.4,
  scaleY = 0.9
): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, c.width, c.height);

  ctx.fillStyle = `rgba(6, 10, 18, ${bgAlpha})`;
  ctx.strokeStyle = colorHex;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(12, 16, c.width - 24, c.height - 32, 16);
  ctx.fill();
  ctx.stroke();

  ctx.font = `700 ${fontSize}px "JetBrains Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4f8ff';
  ctx.fillText(text, c.width / 2, c.height / 2 + 2);

  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
  const spr = new THREE.Sprite(mat);
  spr.scale.set(scaleX, scaleY, 1);
  return spr;
}

export function buildMarchingCubesGeometry(
  field: Float32Array,
  N: number,
  voxelSize: number,
  centerOffset: Vec3
): THREE.BufferGeometry {
  const half = (N - 1) * 0.5 * voxelSize;
  const idx = (x: number, y: number, z: number) => x + N * (y + N * z);

  function sampleTrilinear(gx: number, gy: number, gz: number): number {
    const x0 = Math.max(0, Math.min(N - 2, Math.floor(gx)));
    const y0 = Math.max(0, Math.min(N - 2, Math.floor(gy)));
    const z0 = Math.max(0, Math.min(N - 2, Math.floor(gz)));
    const fx = gx - x0;
    const fy = gy - y0;
    const fz = gz - z0;
    const c000 = field[idx(x0, y0, z0)], c100 = field[idx(x0 + 1, y0, z0)];
    const c010 = field[idx(x0, y0 + 1, z0)], c110 = field[idx(x0 + 1, y0 + 1, z0)];
    const c001 = field[idx(x0, y0, z0 + 1)], c101 = field[idx(x0 + 1, y0, z0 + 1)];
    const c011 = field[idx(x0, y0 + 1, z0 + 1)], c111 = field[idx(x0 + 1, y0 + 1, z0 + 1)];
    const x00 = c000 + (c100 - c000) * fx;
    const x10 = c010 + (c110 - c010) * fx;
    const x01 = c001 + (c101 - c001) * fx;
    const x11 = c011 + (c111 - c011) * fx;
    const y0v = x00 + (x10 - x00) * fy;
    const y1v = x01 + (x11 - x01) * fy;
    return y0v + (y1v - y0v) * fz;
  }

  function sampleGradientNormal(gx: number, gy: number, gz: number): [number, number, number] {
    const eps = 0.55;
    const nx = sampleTrilinear(gx - eps, gy, gz) - sampleTrilinear(gx + eps, gy, gz);
    const ny = sampleTrilinear(gx, gy - eps, gz) - sampleTrilinear(gx, gy + eps, gz);
    const nz = sampleTrilinear(gx, gy, gz - eps) - sampleTrilinear(gx, gy, gz + eps);
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    return [nx / len, ny / len, nz / len];
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const vals = new Float32Array(8);
  const edgePts: Array<[number, number, number]> = new Array(12);

  for (let z = 0; z < N - 1; z++) {
    for (let y = 0; y < N - 1; y++) {
      for (let x = 0; x < N - 1; x++) {
        const base = x + N * (y + N * z);
        const v0 = field[base], v1 = field[base + 1], v2 = field[base + 1 + N * N], v3 = field[base + N * N];
        const v4 = field[base + N], v5 = field[base + 1 + N], v6 = field[base + 1 + N + N * N], v7 = field[base + N + N * N];
        let mask = 0;
        if (v0 >= 0) mask |= 1;
        if (v1 >= 0) mask |= 2;
        if (v2 >= 0) mask |= 4;
        if (v3 >= 0) mask |= 8;
        if (v4 >= 0) mask |= 16;
        if (v5 >= 0) mask |= 32;
        if (v6 >= 0) mask |= 64;
        if (v7 >= 0) mask |= 128;
        if (mask === 0 || mask === 255) continue;

        vals[0] = v0; vals[1] = v1; vals[2] = v2; vals[3] = v3;
        vals[4] = v4; vals[5] = v5; vals[6] = v6; vals[7] = v7;
        const tris = MC_TRI_TABLE[mask];
        if (!tris || tris.length === 0) continue;

        for (let i = 0; i < tris.length; i++) {
          const e = tris[i];
          const [a, b] = MC_EDGES[e];
          const va = vals[a], vb = vals[b];
          const t = Math.abs(vb - va) > 1e-5 ? Math.max(0, Math.min(1, -va / (vb - va))) : 0.5;
          edgePts[e] = [
            x + MC_VERTS[a][0] + (MC_VERTS[b][0] - MC_VERTS[a][0]) * t,
            y + MC_VERTS[a][1] + (MC_VERTS[b][1] - MC_VERTS[a][1]) * t,
            z + MC_VERTS[a][2] + (MC_VERTS[b][2] - MC_VERTS[a][2]) * t,
          ];
        }

        for (let i = 0; i < tris.length; i += 3) {
          const p0 = edgePts[tris[i]];
          const p1 = edgePts[tris[i + 1]];
          const p2 = edgePts[tris[i + 2]];
          const n0 = sampleGradientNormal(p0[0], p0[1], p0[2]);
          const n1 = sampleGradientNormal(p1[0], p1[1], p1[2]);
          const n2 = sampleGradientNormal(p2[0], p2[1], p2[2]);
          const pts = [p0, p1, p2];
          const nrm = [n0, n1, n2];
          for (let k = 0; k < 3; k++) {
            positions.push(
              pts[k][0] * voxelSize - half + centerOffset.x,
              pts[k][1] * voxelSize - half + centerOffset.y,
              pts[k][2] * voxelSize - half + centerOffset.z
            );
            normals.push(nrm[k][0], nrm[k][1], nrm[k][2]);
          }
        }
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return geo;
}

export function createTronAsteroidMaterial(
  accentHex: number,
  centerVec: Vec3,
  outerRadius: number
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uFlashPos: sharedLightUniforms.uFlashPos,
      uFlashDir: sharedLightUniforms.uFlashDir,
      uFlashOn: sharedLightUniforms.uFlashOn,
      uTime: sharedLightUniforms.uTime,
      uAccent: { value: new THREE.Color(accentHex) },
      uCenter: { value: new THREE.Vector3(centerVec.x, centerVec.y, centerVec.z) },
      uOuterRadius: { value: outerRadius },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uFlashPos;
      uniform vec3 uFlashDir;
      uniform float uFlashOn;
      uniform float uTime;
      uniform vec3 uAccent;
      uniform vec3 uCenter;
      uniform float uOuterRadius;

      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;

      float gridLine(vec2 coord, float width) {
        vec2 g = abs(fract(coord - 0.5) - 0.5);
        float d = min(g.x, g.y);
        return 1.0 - smoothstep(0.0, width, d);
      }

      vec3 safeNorm(vec3 v) {
        float l = length(v);
        return l > 0.0001 ? v / l : vec3(0.0, 1.0, 0.0);
      }

      void main() {
        vec3 N = safeNorm(gl_FrontFacing ? vWorldNormal : -vWorldNormal);
        vec3 V = safeNorm(cameraPosition - vWorldPos);

        float distFromCenter = length(vWorldPos - uCenter);
        float isExterior = smoothstep(uOuterRadius * 0.72, uOuterRadius * 0.92, distFromCenter);

        vec3 blend = pow(max(abs(N), vec3(0.0001)), vec3(4.0));
        blend /= (blend.x + blend.y + blend.z + 0.0001);

        float tileScale = mix(0.32, 0.22, isExterior);
        float gXY = gridLine(vWorldPos.xy * tileScale, 0.042);
        float gXZ = gridLine(vWorldPos.xz * tileScale, 0.042);
        float gYZ = gridLine(vWorldPos.yz * tileScale, 0.042);
        float majorGrid = gXY * blend.z + gXZ * blend.y + gYZ * blend.x;

        float subScale = tileScale * 3.0;
        float sXY = gridLine(vWorldPos.xy * subScale, 0.032);
        float sXZ = gridLine(vWorldPos.xz * subScale, 0.032);
        float sYZ = gridLine(vWorldPos.yz * subScale, 0.032);
        float minorGrid = (sXY * blend.z + sXZ * blend.y + sYZ * blend.x) * 0.36;

        vec3 cellId = floor(vWorldPos * tileScale);
        float tileTone = fract(sin(dot(cellId, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        float strata = 0.92 + 0.08 * sin(vWorldPos.y * 1.35 + tileTone * 3.14);
        float panelShade = mix(0.84, 1.14, tileTone) * strata;

        float cavityAO = mix(0.68, 1.0, smoothstep(uOuterRadius * 0.25, uOuterRadius * 0.95, distFromCenter));
        vec3 baseCol = mix(vec3(0.042, 0.054, 0.086), vec3(0.08, 0.102, 0.155), isExterior) * panelShade * cavityAO;

        vec3 sunDir = normalize(vec3(0.45, 0.85, 0.32));
        float hemi = N.y * 0.5 + 0.5;
        float diff = max(dot(N, sunDir), 0.0);
        vec3 ambient = baseCol * (0.48 + 0.42 * hemi + 0.55 * diff);

        vec3 flashLight = vec3(0.0);
        float spotCone = 0.0;
        float atten = 0.0;
        if (uFlashOn > 0.5) {
          vec3 toFrag = vWorldPos - uFlashPos;
          float fDist = length(toFrag);
          vec3 dirToFrag = fDist > 0.001 ? toFrag / fDist : vec3(0.0, 0.0, -1.0);
          vec3 L = -dirToFrag;
          float spotCos = dot(dirToFrag, safeNorm(uFlashDir));
          spotCone = smoothstep(0.75, 0.94, spotCos);
          atten = 1.0 / (1.0 + 0.008 * fDist + 0.00032 * fDist * fDist);
          float fDiff = max(dot(N, L), 0.0);
          vec3 H = safeNorm(L + V);
          float fSpec = pow(max(dot(N, H), 0.0001), 32.0) * 0.45;
          flashLight = spotCone * atten * (vec3(0.95, 0.98, 1.0) * (fDiff * 1.75 + fSpec));
        }

        float fresnel = pow(max(1.0 - max(dot(N, V), 0.0), 0.0001), 2.8);
        float pulse = 0.88 + 0.12 * sin(uTime * 1.9 + distFromCenter * 0.22);
        float gridIntensity = (majorGrid * mix(0.78, 1.12, isExterior) + minorGrid * 0.48) * pulse;
        vec3 gridGlow = uAccent * (gridIntensity * 0.9 + fresnel * 0.3);

        vec3 col = ambient + baseCol * flashLight * 2.5 + flashLight * 0.24 + gridGlow * (0.85 + 0.45 * spotCone * atten);

        float viewDist = length(cameraPosition - vWorldPos);
        float fogFactor = smoothstep(185.0, 490.0, viewDist);
        vec3 fogCol = vec3(0.018, 0.025, 0.045);
        col = max(mix(col, fogCol, fogFactor), vec3(0.0));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

export function createStarfield(scene: THREE.Scene) {
  const starGeo = new THREE.BufferGeometry();
  const starCount = 2600;
  const starPos = new Float32Array(starCount * 3);
  const starCol = new Float32Array(starCount * 3);
  const palette = [
    new THREE.Color(0x9be7ff),
    new THREE.Color(0xffffff),
    new THREE.Color(0x70f8ba),
    new THREE.Color(0xffb86b),
  ];
  for (let i = 0; i < starCount; i++) {
    const r = 290 + Math.random() * 440;
    const th = Math.random() * Math.PI * 2;
    const ph = Math.acos(2 * Math.random() - 1);
    starPos[i * 3] = r * Math.sin(ph) * Math.cos(th);
    starPos[i * 3 + 1] = r * Math.cos(ph);
    starPos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
    const c = palette[i % palette.length];
    const b = 0.55 + Math.random() * 0.45;
    starCol[i * 3] = c.r * b;
    starCol[i * 3 + 1] = c.g * b;
    starCol[i * 3 + 2] = c.b * b;
  }
  starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
  starGeo.setAttribute('color', new THREE.BufferAttribute(starCol, 3));
  scene.add(
    new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ size: 1.45, vertexColors: true, transparent: true, opacity: 0.9 })
    )
  );
}

export function buildAtriumFixtures(
  worldGroup: THREE.Group,
  asteroids: BuiltAsteroid[],
  animatedProps: AnimatedProp[]
): {
  captureRingMesh: THREE.Mesh;
  practiceTarget: PracticeTarget;
} {
  // Capture Ring
  const ringGeo = new THREE.RingGeometry(4.2, 5.2, 48);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.85,
  });
  const captureRingMesh = new THREE.Mesh(ringGeo, ringMat);
  captureRingMesh.rotation.x = -Math.PI / 2;
  captureRingMesh.position.set(0, -11.35, 0);
  worldGroup.add(captureRingMesh);

  // Atrium Immunity Safe Dome (9.5m hemisphere centered on floor ring)
  const domeMesh = new THREE.Mesh(
    new THREE.SphereGeometry(ATRIUM_SAFE_DOME_RADIUS, 28, 14, 0, Math.PI * 2, 0, Math.PI * 0.5),
    new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      transparent: true,
      opacity: 0.09,
      wireframe: true,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
  );
  domeMesh.position.set(0, ATRIUM_SAFE_DOME_FLOOR_Y, 0);
  worldGroup.add(domeMesh);

  const domeFloorRing = new THREE.Mesh(
    new THREE.RingGeometry(ATRIUM_SAFE_DOME_RADIUS - 0.3, ATRIUM_SAFE_DOME_RADIUS + 0.15, 64),
    new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.65,
    })
  );
  domeFloorRing.rotation.x = -Math.PI / 2;
  domeFloorRing.position.set(0, ATRIUM_SAFE_DOME_FLOOR_Y, 0);
  worldGroup.add(domeFloorRing);

  const astroGroup = new THREE.Group();
  astroGroup.position.set(0, 8.2, 0);
  const ring1 = new THREE.Mesh(
    new THREE.TorusGeometry(6.8, 0.09, 10, 48),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.45 })
  );
  const ring2 = new THREE.Mesh(
    new THREE.TorusGeometry(5.2, 0.07, 10, 40),
    new THREE.MeshBasicMaterial({ color: 0xff2a85, transparent: true, opacity: 0.4 })
  );
  ring2.rotation.x = Math.PI / 3;
  const ring3 = new THREE.Mesh(
    new THREE.TorusGeometry(3.7, 0.06, 10, 32),
    new THREE.MeshBasicMaterial({ color: 0x00e676, transparent: true, opacity: 0.42 })
  );
  ring3.rotation.y = Math.PI / 4;
  astroGroup.add(ring1, ring2, ring3);
  worldGroup.add(astroGroup);
  animatedProps.push({ mesh: ring1, rotSpeed: { x: 0.14, y: 0.35, z: 0.0 } });
  animatedProps.push({ mesh: ring2, rotSpeed: { x: -0.22, y: 0.18, z: 0.16 } });
  animatedProps.push({ mesh: ring3, rotSpeed: { x: 0.25, y: -0.28, z: 0.12 } });

  // Central beam
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.85, 22, 16, 1, true),
    new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      transparent: true,
      opacity: 0.18,
      side: THREE.DoubleSide,
    })
  );
  beam.position.set(0, -0.5, 0);
  worldGroup.add(beam);

  // 6 Color-Coded Direction Portals + Space Kit Consoles
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const dir = new THREE.Vector3(ast.center.x, 0, ast.center.z).normalize();
    const portalPos = new THREE.Vector3(dir.x * 19.5, -8.5, dir.z * 19.5);

    const pGroup = new THREE.Group();
    pGroup.position.copy(portalPos);
    pGroup.lookAt(ast.center.x, -8.5, ast.center.z);

    const torus = new THREE.Mesh(
      new THREE.TorusGeometry(2.6, 0.16, 10, 32),
      new THREE.MeshBasicMaterial({ color: ast.color })
    );
    pGroup.add(torus);

    const lbl = makeLabelSprite(`▸ ${ast.name}`, ast.hex, 34, 0.72, 4.2, 1.0);
    lbl.position.set(0, 3.6, 0);
    pGroup.add(lbl);

    const consoleModel = Assets.cloneModel('console', 1.25);
    if (consoleModel) {
      consoleModel.position.set(2.9, -2.9, 0);
      consoleModel.rotation.y = -Math.PI * 0.25;
      pGroup.add(consoleModel);
    }

    worldGroup.add(pGroup);
  }

  // Practice Target in Atrium (using Kenney target.glb + invisible hitboxes)
  const ptGroup = new THREE.Group();
  const ptBase = new THREE.Vector3(0, -11.5, -13.5);
  ptGroup.position.copy(ptBase);

  const glbTarget = Assets.cloneModel('target', 1.45);
  if (glbTarget) {
    glbTarget.position.set(0, 0, 0);
    ptGroup.add(glbTarget);
  } else {
    const torso = new THREE.Mesh(
      new THREE.CylinderGeometry(0.45, 0.55, 1.5, 10),
      new THREE.MeshStandardMaterial({ color: 0x00e5ff, emissive: 0x00e5ff, emissiveIntensity: 0.4 })
    );
    torso.position.y = 1.0;
    ptGroup.add(torso);
  }

  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  const bodyHit = new THREE.Mesh(new THREE.CylinderGeometry(0.65, 0.65, 1.4, 8), hitMat);
  bodyHit.position.y = 0.9;
  bodyHit.userData = { isPracticeTarget: true, isHead: false };
  ptGroup.add(bodyHit);

  const headHit = new THREE.Mesh(new THREE.SphereGeometry(0.42, 8, 8), hitMat);
  headHit.position.y = 1.85;
  headHit.userData = { isPracticeTarget: true, isHead: true };
  ptGroup.add(headHit);

  const ptLbl = makeLabelSprite('TARGET // TEST FIRE', '#ffab00', 28, 0.72, 3.1, 0.72);
  ptLbl.position.set(0, 2.75, 0);
  ptGroup.add(ptLbl);

  worldGroup.add(ptGroup);
  return {
    captureRingMesh,
    practiceTarget: {
      group: ptGroup,
      bodyHitbox: bodyHit,
      headHitbox: headHit,
      hitFlash: 0,
      basePos: ptBase,
    },
  };
}

export function buildEnvironmentalDetails(
  worldGroup: THREE.Group,
  asteroids: BuiltAsteroid[],
  animatedProps: AnimatedProp[],
  seed: number
): THREE.Mesh[] {
  const rng = mulberry32(seed + 555);
  const crystalMeshes: THREE.Mesh[] = [];

  // 1. Glowing Crystal Clusters ray-marched directly onto cave walls (shootable!)
  const crystalGeo = new THREE.ConeGeometry(0.32, 1.65, 5);
  for (let i = 1; i < asteroids.length; i++) {
    const ast = asteroids[i];
    const crystalMat = new THREE.MeshStandardMaterial({
      color: ast.color,
      emissive: ast.color,
      emissiveIntensity: 1.35,
      roughness: 0.2,
      metalness: 0.6,
    });
    const count = Math.min(22, Math.floor(ast.caveNodes.length * 0.25));
    for (let c = 0; c < count; c++) {
      const node = ast.caveNodes[Math.floor(rng() * ast.caveNodes.length)];
      if (!node) continue;

      // March outward in a random direction until hitting solid rock (val >= 0)
      const dir = new THREE.Vector3(rng() - 0.5, rng() - 0.5, rng() - 0.5).normalize();
      let hitPos: THREE.Vector3 | null = null;
      for (let dist = 0.5; dist <= 9.0; dist += 0.35) {
        const px = node.x + dir.x * dist;
        const py = node.y + dir.y * dist;
        const pz = node.z + dir.z * dist;
        if (sampleAsteroidField(ast, px, py, pz) >= 0) {
          hitPos = new THREE.Vector3(px, py, pz);
          break;
        }
      }
      if (!hitPos) continue;

      const nrm = sampleWorldNormal(ast, hitPos.x, hitPos.y, hitPos.z);
      const cluster = new THREE.Group();
      // Embed slightly into rock so bases sit flush on the cave wall
      cluster.position.set(
        hitPos.x - nrm.x * 0.18,
        hitPos.y - nrm.y * 0.18,
        hitPos.z - nrm.z * 0.18
      );
      cluster.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(nrm.x, nrm.y, nrm.z)
      );
      for (let k = 0; k < 3; k++) {
        const shard = new THREE.Mesh(crystalGeo, crystalMat);
        shard.scale.setScalar(0.75 + rng() * 0.8);
        shard.rotation.set((rng() - 0.5) * 0.55, rng() * Math.PI, (rng() - 0.5) * 0.55);
        shard.position.set((rng() - 0.5) * 0.32, 0.55, (rng() - 0.5) * 0.32);
        shard.userData = { isCrystal: true, colorNum: ast.color };
        cluster.add(shard);
        crystalMeshes.push(shard);
      }
      worldGroup.add(cluster);
    }

    // 2. Out-of-phase 3-Ring Theme Crown Hologram above each outer asteroid
    const crownBaseY = ast.center.y + ast.outerRadius + 9.2;
    const crownRoot = new THREE.Group();
    crownRoot.position.set(ast.center.x, crownBaseY, ast.center.z);
    worldGroup.add(crownRoot);

    const goldenPhase = i * 2.39996323;
    const dirSign = i % 2 === 0 ? 1 : -1;
    const baseColor = new THREE.Color(ast.color);
    const white = new THREE.Color(0xffffff);

    const outerRing = new THREE.Mesh(
      new THREE.TorusGeometry(6.8, 0.16, 8, 40),
      new THREE.MeshBasicMaterial({ color: ast.color, transparent: true, opacity: 0.72 })
    );
    outerRing.rotation.set(
      ((18 + ((i * 37) % 45)) * Math.PI) / 180,
      ((i * 137.5) * Math.PI) / 180,
      ((((i * 29) % 40) - 20) * Math.PI) / 180
    );
    crownRoot.add(outerRing);

    const midRing = new THREE.Mesh(
      new THREE.TorusGeometry(5.0, 0.13, 8, 36),
      new THREE.MeshBasicMaterial({
        color: baseColor.clone().lerp(white, 0.28),
        transparent: true,
        opacity: 0.65,
      })
    );
    midRing.rotation.set(
      ((-32 - ((i * 23) % 35)) * Math.PI) / 180,
      ((i * -83.2) * Math.PI) / 180,
      ((((i * 47) % 50) - 25) * Math.PI) / 180
    );
    crownRoot.add(midRing);

    const innerRing = new THREE.Mesh(
      new THREE.TorusGeometry(3.4, 0.10, 8, 32),
      new THREE.MeshBasicMaterial({
        color: baseColor.clone().lerp(white, 0.55),
        transparent: true,
        opacity: 0.62,
      })
    );
    innerRing.rotation.set(
      ((46 - ((i * 41) % 30)) * Math.PI) / 180,
      ((i * 61.8) * Math.PI) / 180,
      ((((i * 53) % 60) - 30) * Math.PI) / 180
    );
    crownRoot.add(innerRing);

    const bobSpeed = 0.85 + ((i * 37) % 11) * 0.09;
    const bobAmp = 0.45 + ((i * 19) % 7) * 0.07;
    animatedProps.push({
      mesh: crownRoot,
      bobAmp,
      bobSpeed,
      bobPhase: goldenPhase,
      baseY: crownBaseY,
      rotSpeed: { x: 0.04 * dirSign, y: (0.14 + (i % 5) * 0.04) * dirSign, z: 0.06 * -dirSign },
    });
    animatedProps.push({
      mesh: outerRing,
      rotSpeed: { x: 0.08 * dirSign, y: (0.31 + (i % 5) * 0.08) * dirSign, z: 0.13 * -dirSign },
    });
    animatedProps.push({
      mesh: midRing,
      bobAmp: bobAmp * 0.45,
      bobSpeed: bobSpeed * 1.13,
      bobPhase: goldenPhase + 2.09,
      baseY: 0,
      rotSpeed: { x: -0.16 * dirSign, y: (0.51 + (i % 7) * 0.07) * -dirSign, z: 0.20 * dirSign },
    });
    animatedProps.push({
      mesh: innerRing,
      bobAmp: bobAmp * 0.65,
      bobSpeed: bobSpeed * 1.29,
      bobPhase: goldenPhase + 4.18,
      baseY: 0,
      rotSpeed: { x: 0.25 * dirSign, y: (0.72 + (i % 3) * 0.11) * dirSign, z: -0.29 * dirSign },
    });

    const banner = makeLabelSprite(ast.name, ast.hex, 40, 0.78, 8.5, 2.0);
    banner.position.set(ast.center.x, ast.center.y + ast.outerRadius + 15.0, ast.center.z);
    worldGroup.add(banner);
  }

  // 3. Instanced Tumbling Space Debris
  const debrisCount = 120;
  const debrisGeo = new THREE.OctahedronGeometry(0.85, 0);
  const debrisMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.7,
    metalness: 0.4,
    emissive: 0x0f172a,
  });
  const debrisMesh = new THREE.InstancedMesh(debrisGeo, debrisMat, debrisCount);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < debrisCount; i++) {
    const r = 58 + rng() * 115;
    const th = rng() * Math.PI * 2;
    const ph = (rng() - 0.5) * 1.1;
    dummy.position.set(Math.cos(th) * r, Math.sin(ph) * 42, Math.sin(th) * r);
    dummy.rotation.set(rng() * 6, rng() * 6, rng() * 6);
    dummy.scale.setScalar(0.5 + rng() * 1.6);
    dummy.updateMatrix();
    debrisMesh.setMatrixAt(i, dummy.matrix);
  }
  worldGroup.add(debrisMesh);

  // 4. Floating Neon Dust Motes
  const moteCount = 650;
  const moteGeo = new THREE.BufferGeometry();
  const motePos = new Float32Array(moteCount * 3);
  const moteCol = new Float32Array(moteCount * 3);
  const c1 = new THREE.Color(0x00e5ff);
  const c2 = new THREE.Color(0x00e676);
  for (let i = 0; i < moteCount; i++) {
    const r = rng() * 185;
    const th = rng() * Math.PI * 2;
    motePos[i * 3] = Math.cos(th) * r;
    motePos[i * 3 + 1] = (rng() - 0.5) * 60;
    motePos[i * 3 + 2] = Math.sin(th) * r;
    const mc = i % 2 === 0 ? c1 : c2;
    moteCol[i * 3] = mc.r;
    moteCol[i * 3 + 1] = mc.g;
    moteCol[i * 3 + 2] = mc.b;
  }
  moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3));
  moteGeo.setAttribute('color', new THREE.BufferAttribute(moteCol, 3));
  worldGroup.add(
    new THREE.Points(
      moteGeo,
      new THREE.PointsMaterial({ size: 0.45, vertexColors: true, transparent: true, opacity: 0.55 })
    )
  );

  return crystalMeshes;
}

export function createTokenVisual(
  id: string,
  word: string,
  theme: string,
  fit: number,
  colorHex: string,
  pos: Vec3,
  hp = 3,
  maxHp = 3
): TokenVisual {
  const colorNum = parseInt(colorHex.replace('#', ''), 16) || 0x00e5ff;
  const group = new THREE.Group();
  group.position.set(pos.x, pos.y, pos.z);

  const crystal = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.95, 0),
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: colorNum,
      emissiveIntensity: 1.5,
      roughness: 0.12,
      metalness: 0.7,
    })
  );
  group.add(crystal);

  const wire = new THREE.Mesh(
    new THREE.OctahedronGeometry(1.18, 0),
    new THREE.MeshBasicMaterial({ color: colorNum, wireframe: true, transparent: true, opacity: 0.55 })
  );
  group.add(wire);

  const label = makeLabelSprite(word.toUpperCase(), colorHex, 42, 0.82, 3.3, 0.85);
  label.position.set(0, 1.85, 0);
  group.add(label);

  const hpBars: THREE.Mesh[] = [];
  for (let i = 0; i < maxHp; i++) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(0.42, 0.12, 0.12),
      new THREE.MeshBasicMaterial({ color: i < hp ? colorNum : 0x263248 })
    );
    bar.position.set((i - 1) * 0.52, 1.28, 0);
    group.add(bar);
    hpBars.push(bar);
  }

  const hitbox = new THREE.Mesh(
    new THREE.SphereGeometry(1.35, 10, 10),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  hitbox.userData = { isToken: true, tokenId: id };
  group.add(hitbox);

  return {
    id,
    word,
    theme,
    fit,
    colorHex,
    hp,
    maxHp,
    basePos: new THREE.Vector3(pos.x, pos.y, pos.z),
    group,
    hitbox,
    hpBars,
  };
}

export function createPickupVisual(
  id: string,
  kind: 'weapon' | 'powerup',
  subType: string,
  pos: Vec3
): PickupVisual {
  const group = new THREE.Group();
  group.position.set(pos.x, pos.y, pos.z);

  let colorNum = 0x00e5ff;
  let hexStr = '#00e5ff';
  let labelText = subType.toUpperCase();
  let modelKey: 'overdrive' | 'surge' | WeaponId = 'pulse';

  if (kind === 'weapon') {
    const w = WEAPONS[subType as WeaponId] || WEAPONS.pulse;
    colorNum = w.color;
    hexStr = w.hex;
    labelText = w.name;
    modelKey = w.id;
  } else if (subType === 'sentinel') {
    colorNum = 0xffab00;
    hexStr = '#ffab00';
    labelText = 'SENTINEL TITAN // 18s LAST PRISM';
    modelKey = 'overdrive';
  } else if (subType === 'overdrive') {
    colorNum = 0xff2a85;
    hexStr = '#ff2a85';
    labelText = 'OVERDRIVE // 2X FIRE';
    modelKey = 'overdrive';
  } else {
    colorNum = 0x00e676;
    hexStr = '#00e676';
    labelText = 'SURGE // 1.5X GRAPPLE';
    modelKey = 'surge';
  }

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(subType === 'sentinel' ? 1.85 : 1.25, subType === 'sentinel' ? 0.12 : 0.08, 8, 28),
    new THREE.MeshBasicMaterial({ color: colorNum, transparent: true, opacity: 0.78 })
  );
  ring.rotation.x = Math.PI / 2;
  group.add(ring);

  let core: THREE.Object3D;
  if (subType === 'sentinel') {
    const sentGroup = new THREE.Group();
    const shell = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.95, 0),
      new THREE.MeshStandardMaterial({
        color: 0x3ee8ff,
        emissive: 0x00e5ff,
        emissiveIntensity: 1.9,
        metalness: 0.8,
        roughness: 0.15,
      })
    );
    shell.scale.set(0.9, 1.32, 0.9);
    const gyro1 = new THREE.Mesh(
      new THREE.TorusGeometry(1.38, 0.08, 8, 28),
      new THREE.MeshBasicMaterial({ color: 0xffab00 })
    );
    gyro1.rotation.set(0.52, 0.3, 0.25);
    const gyro2 = new THREE.Mesh(
      new THREE.TorusGeometry(1.12, 0.065, 8, 24),
      new THREE.MeshBasicMaterial({ color: 0x00e5ff })
    );
    gyro2.rotation.set(-0.72, 1.1, -0.4);
    sentGroup.add(shell, gyro1, gyro2);
    core = sentGroup;
  } else {
    core =
      Assets.cloneModel(modelKey, kind === 'weapon' ? 1.85 : 2.1, colorNum) ||
      new THREE.Mesh(
        new THREE.OctahedronGeometry(0.65, 0),
        new THREE.MeshStandardMaterial({ color: colorNum, emissive: colorNum, emissiveIntensity: 1.2 })
      );
  }
  group.add(core);

  const lbl = makeLabelSprite(labelText, hexStr, 30, 0.78, 3.6, 0.8);
  lbl.position.set(0, 1.55, 0);
  group.add(lbl);

  return {
    id,
    kind,
    subType,
    pos: new THREE.Vector3(pos.x, pos.y, pos.z),
    group,
    core,
    ring,
  };
}

export function createDroneVisual(id: string): DroneVisual {
  const group = new THREE.Group();

  const body = new THREE.Mesh(
    new THREE.OctahedronGeometry(1.1, 0),
    new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      emissive: 0xff2a85,
      emissiveIntensity: 0.85,
      metalness: 0.7,
      roughness: 0.25,
    })
  );
  group.add(body);

  const eye = new THREE.Mesh(
    new THREE.SphereGeometry(0.45, 10, 10),
    new THREE.MeshBasicMaterial({ color: 0xff2a85 })
  );
  eye.position.z = 0.75;
  group.add(eye);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(1.5, 0.06, 6, 24),
    new THREE.MeshBasicMaterial({ color: 0xffab00 })
  );
  ring.rotation.x = Math.PI / 2;
  group.add(ring);

  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  const bodyHitbox = new THREE.Mesh(new THREE.SphereGeometry(1.35, 8, 8), hitMat);
  bodyHitbox.userData = { isDrone: true, droneId: id, isHead: false };
  group.add(bodyHitbox);

  const headHitbox = new THREE.Mesh(new THREE.SphereGeometry(0.6, 8, 8), hitMat);
  headHitbox.position.z = 0.75;
  headHitbox.userData = { isDrone: true, droneId: id, isHead: true };
  group.add(headHitbox);

  return {
    id,
    group,
    bodyHitbox,
    headHitbox,
    orbitCenter: new THREE.Vector3(),
    orbitRadius: 41,
    height: 0,
    targetAngle: 0,
    currentAngle: 0,
    initialized: false,
  };
}

export function buildGauntletCourse(worldGroup: THREE.Group): {
  platforms: GauntletPlatform[];
  grappleMeshes: THREE.Object3D[];
  targets: GauntletTarget[];
  gauntletAsteroids: BuiltAsteroid[];
  startZ: number;
  finishZ: number;
} {
  const platforms: GauntletPlatform[] = [];
  const grappleMeshes: THREE.Object3D[] = [];
  const targets: GauntletTarget[] = [];
  const gauntletAsteroids: BuiltAsteroid[] = [];

  const addPlat = (
    x: number, y: number, z: number,
    w: number, h: number, d: number,
    color = 0x00e5ff
  ) => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        emissive: color,
        emissiveIntensity: 0.24,
        roughness: 0.35,
        metalness: 0.6,
      })
    );
    mesh.position.set(x, y, z);
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
      new THREE.LineBasicMaterial({ color })
    );
    mesh.add(edges);
    worldGroup.add(mesh);

    // Decorative Kenney crate accent on edge
    const crate = Assets.cloneModel('crate_small', 0.9);
    if (crate) {
      crate.position.set(x - w * 0.38, y + h * 0.5, z - d * 0.35);
      worldGroup.add(crate);
    }

    platforms.push({
      minX: x - w / 2, maxX: x + w / 2,
      minY: y - h / 2, maxY: y + h / 2,
      minZ: z - d / 2, maxZ: z + d / 2,
    });
  };

  const addGrappleNode = (x: number, y: number, z: number, color = 0xffab00) => {
    const cube = new THREE.Mesh(
      new THREE.OctahedronGeometry(1.5, 0),
      new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 1.2,
        roughness: 0.2,
      })
    );
    cube.position.set(x, y, z);
    cube.userData = { isGauntletGrapple: true };
    worldGroup.add(cube);
    grappleMeshes.push(cube);
  };

  const addTarget = (x: number, y: number, z: number) => {
    const g = new THREE.Group();
    const basePos = new THREE.Vector3(x, y, z);
    g.position.copy(basePos);

    const glb = Assets.cloneModel('target', 1.5);
    if (glb) {
      g.add(glb);
    } else {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(1.2, 1.8, 0.4),
        new THREE.MeshStandardMaterial({ color: 0xff2a85, emissive: 0xff2a85, emissiveIntensity: 0.8 })
      );
      m.position.y = 1.0;
      g.add(m);
    }

    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    const bodyHit = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.75, 1.5, 8), hitMat);
    bodyHit.position.y = 0.95;
    bodyHit.userData = { isGauntletTarget: true, idx: targets.length, isHead: false };
    g.add(bodyHit);

    const headHit = new THREE.Mesh(new THREE.SphereGeometry(0.45, 8, 8), hitMat);
    headHit.position.y = 1.95;
    headHit.userData = { isGauntletTarget: true, idx: targets.length, isHead: true };
    g.add(headHit);

    worldGroup.add(g);
    targets.push({ group: g, bodyHitbox: bodyHit, headHitbox: headHit, hit: false, basePos });
  };

  addPlat(0, 0, 0, 14, 2, 18, 0x00e5ff);
  const startLbl = makeLabelSprite('GAUNTLET // 3-ASTEROID RUN', '#00e5ff', 30, 0.8, 6.2, 1.2);
  startLbl.position.set(0, 4.5, -10);
  worldGroup.add(startLbl);

  // 3 Procedural Marching Cubes Gauntlet Asteroids
  const gDefs = [
    { id: 'g_alpha', name: 'ALPHA CAVERN', color: 0x00e5ff, hex: '#00e5ff', center: { x: 0, y: 2, z: -52 }, seedOffset: 701 },
    { id: 'g_nexus', name: 'NEXUS CORE',   color: 0xff2a85, hex: '#ff2a85', center: { x: 4, y: 6, z: -118 }, seedOffset: 809 },
    { id: 'g_apex',  name: 'APEX VAULT',   color: 0xc6ff00, hex: '#c6ff00', center: { x: -2, y: 10, z: -184 }, seedOffset: 911 },
  ];
  const gRng = mulberry32(4072);
  gDefs.forEach((gd) => {
    const fieldData = generateAsteroidFieldData(
      {
        id: gd.id,
        name: gd.name,
        color: gd.color,
        hex: gd.hex,
        center: gd.center,
        N: 30,
        voxelSize: 2.0,
        outerRadius: 21.0,
        isCenter: false,
        seedOffset: gd.seedOffset,
      },
      4072,
      gRng
    );
    const geo = buildMarchingCubesGeometry(fieldData.field, fieldData.N, fieldData.voxelSize, fieldData.center);
    const mat = createTronAsteroidMaterial(fieldData.color, fieldData.center, fieldData.outerRadius);
    const mesh = new THREE.Mesh(geo, mat);
    worldGroup.add(mesh);
    gauntletAsteroids.push({ ...fieldData, mesh });

    const lbl = makeLabelSprite(gd.name, gd.hex, 34, 0.78, 6.5, 1.4);
    lbl.position.set(gd.center.x, gd.center.y + 26, gd.center.z);
    worldGroup.add(lbl);
  });

  // Step platforms, grapple anchors, and 5 targets across the 3 asteroids
  addGrappleNode(0, 12, -24, 0x00e5ff);
  addPlat(0, 0.5, -28, 10, 2, 12, 0x00e5ff);
  addTarget(3.0, 1.5, -28);

  addTarget(-2.5, 2.0, -52);
  addGrappleNode(3, 15, -84, 0xffab00);
  addPlat(2, 4.0, -86, 10, 2, 12, 0xff2a85);
  addTarget(5.0, 5.0, -86);

  addTarget(2.5, 6.5, -118);
  addGrappleNode(-2, 18, -150, 0xa855f7);
  addPlat(-1, 7.5, -152, 10, 2, 12, 0xa855f7);

  addGrappleNode(0, 22, -208, 0xc6ff00);
  addPlat(0, 9.0, -226, 16, 2, 18, 0xc6ff00);
  addTarget(0, 10.0, -230);

  const finLbl = makeLabelSprite('EXTRACTION GATE', '#c6ff00', 42, 0.85, 6.5, 1.4);
  finLbl.position.set(0, 14.0, -226);
  worldGroup.add(finLbl);

  return { platforms, grappleMeshes, targets, gauntletAsteroids, startZ: -12, finishZ: -218 };
}
