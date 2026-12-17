import * as THREE from 'three';

export const PRISM_COLORS = [
  0xff2e5c,
  0xffa31a,
  0xe0ff2e,
  0x1aff85,
  0x0de6ff,
  0xc247ff,
];

const SPINE_POINTS = 24;
const VERTS_PER_RAY = (SPINE_POINTS - 1) * 12; // 2 perpendicular quads * 2 tris * 3 verts per segment

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const TMP_SEG_DIR = new THREE.Vector3();
const TMP_RIGHT = new THREE.Vector3();
const TMP_UP = new THREE.Vector3();
const TMP_VEC = new THREE.Vector3();
const TMP_RAD = new THREE.Vector3();
const TMP_COLOR = new THREE.Color();
const WHITE_COLOR = new THREE.Color(0xffffff);

function writeCrossedRibbon(
  arr: Float32Array,
  points: THREE.Vector3[],
  fallbackRight: THREE.Vector3,
  fallbackUp: THREE.Vector3,
  startHalfW: number,
  endHalfW: number
) {
  let ptr = 0;
  const count = points.length;
  for (let i = 0; i < count - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    TMP_SEG_DIR.subVectors(p1, p0);
    if (TMP_SEG_DIR.lengthSq() > 1e-8) {
      TMP_SEG_DIR.normalize();
      const upCandidate = Math.abs(TMP_SEG_DIR.dot(fallbackUp)) > 0.92 ? fallbackRight : fallbackUp;
      TMP_RIGHT.crossVectors(upCandidate, TMP_SEG_DIR).normalize();
      TMP_UP.crossVectors(TMP_SEG_DIR, TMP_RIGHT).normalize();
    } else {
      TMP_RIGHT.copy(fallbackRight);
      TMP_UP.copy(fallbackUp);
    }

    const u0 = i / (count - 1);
    const u1 = (i + 1) / (count - 1);
    const w0 = startHalfW + (endHalfW - startHalfW) * u0;
    const w1 = startHalfW + (endHalfW - startHalfW) * u1;

    // Quad A (along TMP_RIGHT)
    const ax0 = p0.x - TMP_RIGHT.x * w0, ay0 = p0.y - TMP_RIGHT.y * w0, az0 = p0.z - TMP_RIGHT.z * w0;
    const bx0 = p0.x + TMP_RIGHT.x * w0, by0 = p0.y + TMP_RIGHT.y * w0, bz0 = p0.z + TMP_RIGHT.z * w0;
    const ax1 = p1.x - TMP_RIGHT.x * w1, ay1 = p1.y - TMP_RIGHT.y * w1, az1 = p1.z - TMP_RIGHT.z * w1;
    const bx1 = p1.x + TMP_RIGHT.x * w1, by1 = p1.y + TMP_RIGHT.y * w1, bz1 = p1.z + TMP_RIGHT.z * w1;

    arr[ptr++] = ax0; arr[ptr++] = ay0; arr[ptr++] = az0;
    arr[ptr++] = bx0; arr[ptr++] = by0; arr[ptr++] = bz0;
    arr[ptr++] = bx1; arr[ptr++] = by1; arr[ptr++] = bz1;

    arr[ptr++] = ax0; arr[ptr++] = ay0; arr[ptr++] = az0;
    arr[ptr++] = bx1; arr[ptr++] = by1; arr[ptr++] = bz1;
    arr[ptr++] = ax1; arr[ptr++] = ay1; arr[ptr++] = az1;

    // Quad B (perpendicular, along TMP_UP)
    const cx0 = p0.x - TMP_UP.x * w0, cy0 = p0.y - TMP_UP.y * w0, cz0 = p0.z - TMP_UP.z * w0;
    const dx0 = p0.x + TMP_UP.x * w0, dy0 = p0.y + TMP_UP.y * w0, dz0 = p0.z + TMP_UP.z * w0;
    const cx1 = p1.x - TMP_UP.x * w1, cy1 = p1.y - TMP_UP.y * w1, cz1 = p1.z - TMP_UP.z * w1;
    const dx1 = p1.x + TMP_UP.x * w1, dy1 = p1.y + TMP_UP.y * w1, dz1 = p1.z + TMP_UP.z * w1;

    arr[ptr++] = cx0; arr[ptr++] = cy0; arr[ptr++] = cz0;
    arr[ptr++] = dx0; arr[ptr++] = dy0; arr[ptr++] = dz0;
    arr[ptr++] = dx1; arr[ptr++] = dy1; arr[ptr++] = dz1;

    arr[ptr++] = cx0; arr[ptr++] = cy0; arr[ptr++] = cz0;
    arr[ptr++] = dx1; arr[ptr++] = dy1; arr[ptr++] = dz1;
    arr[ptr++] = cx1; arr[ptr++] = cy1; arr[ptr++] = cz1;
  }
}

export interface LastPrismBeamUpdateOpts {
  muzzlePos: THREE.Vector3;
  endPt: THREE.Vector3;
  dir: THREE.Vector3;
  right: THREE.Vector3;
  up: THREE.Vector3;
  focus: number;
  elapsed: number;
  spinAngle: number;
  hasHit: boolean;
  raycastSubRay?: (rayDir: THREE.Vector3, outEnd: THREE.Vector3) => void;
}

export interface LastPrismBeamRig {
  update: (opts: LastPrismBeamUpdateOpts) => void;
  hide: () => void;
  dispose: () => void;
}

export function createLastPrismBeamRig(scene: THREE.Scene, isFirstPerson: boolean): LastPrismBeamRig {
  const root = new THREE.Group();
  root.visible = false;
  root.frustumCulled = false;
  scene.add(root);

  const rays: Array<{
    mesh: THREE.Mesh;
    geo: THREE.BufferGeometry;
    mat: THREE.MeshBasicMaterial;
    buf: Float32Array;
    baseColor: THREE.Color;
    spine: THREE.Vector3[];
  }> = [];

  for (let i = 0; i < PRISM_COLORS.length; i++) {
    const geo = new THREE.BufferGeometry();
    const buf = new Float32Array(VERTS_PER_RAY * 3);
    geo.setAttribute('position', new THREE.BufferAttribute(buf, 3));
    const mat = new THREE.MeshBasicMaterial({
      color: PRISM_COLORS[i],
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    root.add(mesh);
    rays.push({
      mesh,
      geo,
      mat,
      buf,
      baseColor: new THREE.Color(PRISM_COLORS[i]),
      spine: Array.from({ length: SPINE_POINTS }, () => new THREE.Vector3()),
    });
  }

  const cylGeo = new THREE.CylinderGeometry(1, 1, 1, 12, 1, true);
  cylGeo.translate(0, 0.5, 0);
  cylGeo.rotateX(Math.PI / 2);

  const coreMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const coreMesh = new THREE.Mesh(cylGeo, coreMat);
  coreMesh.frustumCulled = false;
  coreMesh.visible = false;
  root.add(coreMesh);

  const auraMat = new THREE.MeshBasicMaterial({
    color: 0x3ee8ff,
    transparent: true,
    opacity: 0.62,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const auraMesh = new THREE.Mesh(cylGeo, auraMat);
  auraMesh.frustumCulled = false;
  auraMesh.visible = false;
  root.add(auraMesh);

  const focusRings: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }> = [];
  let focusRingGeo: THREE.TorusGeometry | null = null;
  let muzzleLight: THREE.PointLight | null = null;
  let impactLight: THREE.PointLight | null = null;

  if (isFirstPerson) {
    focusRingGeo = new THREE.TorusGeometry(1.0, 0.085, 8, 28);
    for (let i = 0; i < 3; i++) {
      const rMat = new THREE.MeshBasicMaterial({
        color: PRISM_COLORS[i * 2],
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const rMesh = new THREE.Mesh(focusRingGeo, rMat);
      rMesh.frustumCulled = false;
      root.add(rMesh);
      focusRings.push({ mesh: rMesh, mat: rMat });
    }

    muzzleLight = new THREE.PointLight(0x3ee8ff, 0, 26);
    impactLight = new THREE.PointLight(0x3ee8ff, 0, 34);
    root.add(muzzleLight, impactLight);
  }

  const rayDirTmp = new THREE.Vector3();
  const rayEndTmp = new THREE.Vector3();
  const beamVecTmp = new THREE.Vector3();
  const rainbowColor = new THREE.Color();
  const ringQuat = new THREE.Quaternion();
  const rollQuat = new THREE.Quaternion();

  return {
    update(opts) {
      root.visible = true;
      const { muzzlePos, endPt, dir, right, up, focus, elapsed, spinAngle, hasHit, raycastSubRay } = opts;

      const convergeT = Math.max(0, Math.min(1, focus / 0.85));
      const fullFocus = focus >= 0.85;
      const smoothT = convergeT * convergeT * (3 - 2 * convergeT);
      const spreadRad = ((22.0 * (1 - smoothT)) * Math.PI) / 180;
      const rainbowHue = (elapsed * 1.15) % 1;
      rainbowColor.setHSL(rainbowHue, 0.88, 0.62);
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 28);

      coreMesh.visible = fullFocus;
      auraMesh.visible = fullFocus;
      if (fullFocus) {
        const beamLen = Math.max(0.5, muzzlePos.distanceTo(endPt));
        const coreR = 0.17 + pulse * 0.06;
        coreMesh.position.copy(muzzlePos);
        coreMesh.lookAt(endPt);
        coreMesh.scale.set(coreR, coreR, beamLen);

        const auraR = 0.52 + pulse * 0.16;
        auraMesh.position.copy(muzzlePos);
        auraMesh.lookAt(endPt);
        auraMesh.scale.set(auraR, auraR, beamLen);
        auraMat.color.copy(rainbowColor);
      }

      beamVecTmp.subVectors(endPt, muzzlePos);
      const totalLen = Math.max(0.5, beamVecTmp.length());
      const axisDir = beamVecTmp.divideScalar(totalLen);
      const subHalfW = (0.06 + convergeT * 0.07) * (isFirstPerson ? 1 : 1.25);

      for (let r = 0; r < rays.length; r++) {
        const ray = rays[r];
        const rayAng = spinAngle + (Math.PI * 2 * r) / rays.length;
        TMP_RAD.set(0, 0, 0)
          .addScaledVector(right, Math.cos(rayAng))
          .addScaledVector(up, Math.sin(rayAng))
          .normalize();

        ray.mat.color.copy(ray.baseColor).lerp(WHITE_COLOR, convergeT * 0.3);
        ray.mat.opacity = 0.68 + convergeT * 0.28;

        if (!fullFocus) {
          rayDirTmp
            .set(0, 0, 0)
            .addScaledVector(dir, Math.cos(spreadRad))
            .addScaledVector(TMP_RAD, Math.sin(spreadRad))
            .normalize();

          if (raycastSubRay) {
            raycastSubRay(rayDirTmp, rayEndTmp);
          } else {
            rayEndTmp.copy(muzzlePos).addScaledVector(rayDirTmp, 2800);
          }

          for (let i = 0; i < SPINE_POINTS; i++) {
            const u = i / (SPINE_POINTS - 1);
            ray.spine[i].lerpVectors(muzzlePos, rayEndTmp, u);
          }
          writeCrossedRibbon(ray.buf, ray.spine, right, up, subHalfW * 0.85, subHalfW * 1.15);
        } else {
          const helixRadius = 0.42 - pulse * 0.16;
          const maxSpiralLen = Math.min(totalLen, 220);
          for (let i = 0; i < SPINE_POINTS; i++) {
            const u = i / (SPINE_POINTS - 1);
            const distAlong =
              i === SPINE_POINTS - 1 ? totalLen : Math.min(totalLen, Math.pow(u, 1.85) * maxSpiralLen);
            const helixEnv = i === 0 || i === SPINE_POINTS - 1 ? 0 : Math.sin(u * Math.PI);
            const ang = rayAng + distAlong * 0.38;
            TMP_VEC.set(0, 0, 0)
              .addScaledVector(right, Math.cos(ang))
              .addScaledVector(up, Math.sin(ang))
              .multiplyScalar(helixRadius * helixEnv);
            ray.spine[i].copy(muzzlePos).addScaledVector(axisDir, distAlong).add(TMP_VEC);
          }
          writeCrossedRibbon(ray.buf, ray.spine, right, up, 0.085, 0.065);
        }

        const posAttr = ray.geo.attributes.position as THREE.BufferAttribute;
        posAttr.needsUpdate = true;
      }

      if (isFirstPerson) {
        const ringOffsets = [0.95, 1.85, 2.95];
        const ringSpeeds = [4.54, -5.93, 7.5];
        const ringBaseScale = 1.18 - convergeT * 0.7;
        ringQuat.setFromUnitVectors(Z_AXIS, dir);

        for (let i = 0; i < focusRings.length; i++) {
          const fr = focusRings[i];
          fr.mesh.position.copy(muzzlePos).addScaledVector(dir, ringOffsets[i]);
          const roll = elapsed * ringSpeeds[i] + i * 1.3;
          rollQuat.setFromAxisAngle(Z_AXIS, roll);
          fr.mesh.quaternion.copy(ringQuat).multiply(rollQuat);
          fr.mesh.scale.setScalar(ringBaseScale * (1 - i * 0.16));
          fr.mat.color.copy(new THREE.Color(PRISM_COLORS[i * 2])).lerp(rainbowColor, focus * 0.7);
          fr.mat.opacity = 0.55 + focus * 0.4;
        }

        if (muzzleLight) {
          muzzleLight.position.copy(muzzlePos).addScaledVector(dir, 0.5);
          muzzleLight.color.copy(
            fullFocus ? rainbowColor : TMP_COLOR.setHex(0x3ee8ff).lerp(WHITE_COLOR, 0.45)
          );
          muzzleLight.intensity = 8 + focus * 14;
        }

        if (impactLight) {
          if (fullFocus && hasHit) {
            impactLight.position.copy(endPt).addScaledVector(dir, -1.1);
            impactLight.color.copy(rainbowColor);
            impactLight.intensity = 22;
          } else {
            impactLight.intensity = 0;
          }
        }
      }
    },
    hide() {
      root.visible = false;
      coreMesh.visible = false;
      auraMesh.visible = false;
      if (muzzleLight) muzzleLight.intensity = 0;
      if (impactLight) impactLight.intensity = 0;
    },
    dispose() {
      scene.remove(root);
      cylGeo.dispose();
      coreMat.dispose();
      auraMat.dispose();
      focusRingGeo?.dispose();
      focusRings.forEach((r) => r.mat.dispose());
      rays.forEach((r) => {
        r.geo.dispose();
        r.mat.dispose();
      });
    },
  };
}

export interface FirstPersonSentinelRig {
  update: (visible: boolean, isFiring: boolean, focus: number, dt: number, elapsed: number) => void;
  getMuzzleWorldPos: (out: THREE.Vector3) => THREE.Vector3;
  dispose: () => void;
}

export function createFirstPersonSentinelRig(camera: THREE.Camera): FirstPersonSentinelRig {
  const rig = new THREE.Group();
  rig.position.set(0, -0.36, -0.78);
  rig.visible = false;
  camera.add(rig);

  const crystalGeo = new THREE.OctahedronGeometry(0.13, 0);
  const crystalMat = new THREE.MeshStandardMaterial({
    color: 0x73f2ff,
    emissive: 0x2eeaff,
    emissiveIntensity: 2.0,
    metalness: 0.72,
    roughness: 0.14,
  });
  const crystalMesh = new THREE.Mesh(crystalGeo, crystalMat);
  crystalMesh.scale.set(0.92, 1.38, 0.92);
  rig.add(crystalMesh);

  const ringOuterGeo = new THREE.TorusGeometry(0.21, 0.011, 8, 28);
  const ringOuterMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xffab00,
    emissiveIntensity: 2.0,
    roughness: 0.2,
    metalness: 0.65,
  });
  const ringOuter = new THREE.Mesh(ringOuterGeo, ringOuterMat);
  ringOuter.rotation.set(0.49, 0, 0.31);
  rig.add(ringOuter);

  const ringInnerGeo = new THREE.TorusGeometry(0.15, 0.009, 8, 28);
  const ringInnerMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0x00eaff,
    emissiveIntensity: 2.2,
    roughness: 0.2,
    metalness: 0.65,
  });
  const ringInner = new THREE.Mesh(ringInnerGeo, ringInnerMat);
  ringInner.rotation.set(-0.73, 0.87, -0.35);
  rig.add(ringInner);

  const prongGeo = new THREE.OctahedronGeometry(0.052, 0);
  const prongMat = new THREE.MeshStandardMaterial({
    color: 0xd9f7ff,
    emissive: 0x00e5ff,
    emissiveIntensity: 1.8,
    metalness: 0.8,
    roughness: 0.12,
  });
  const prongs: THREE.Mesh[] = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.Mesh(prongGeo, prongMat);
    p.scale.set(0.86, 1.3, 0.86);
    rig.add(p);
    prongs.push(p);
  }

  const idleColor = new THREE.Color(0x2eeaff);
  const activeColor = new THREE.Color();

  return {
    update(visible, isFiring, focus, dt, elapsed) {
      rig.visible = visible;
      if (!visible) return;

      const focusRate = isFiring ? 1.6 + focus * 4.2 : 1.0;
      rig.position.set(
        Math.sin(elapsed * 1.8) * 0.012,
        -0.36 + Math.sin(elapsed * 2.7) * 0.018,
        -(isFiring ? 0.78 - focus * 0.08 : 0.78)
      );

      crystalMesh.rotation.y += 1.92 * focusRate * dt;
      ringOuter.rotation.x += 0.78 * focusRate * dt;
      ringOuter.rotation.y += 2.18 * focusRate * dt;
      ringOuter.rotation.z -= 0.56 * focusRate * dt;

      ringInner.rotation.x -= 1.36 * focusRate * dt;
      ringInner.rotation.y -= 2.7 * focusRate * dt;
      ringInner.rotation.z += 0.77 * focusRate * dt;

      if (isFiring) {
        activeColor.setHSL((elapsed * 1.15) % 1, 0.85, 0.6).lerp(WHITE_COLOR, focus * 0.65);
        crystalMat.emissive.copy(activeColor);
        crystalMat.emissiveIntensity = 2.0 + focus * 2.2;
      } else {
        crystalMat.emissive.copy(idleColor);
        crystalMat.emissiveIntensity = 1.9;
      }

      const prongOrbitR = isFiring ? 0.2 - focus * 0.11 : 0.2;
      for (let i = 0; i < prongs.length; i++) {
        const ang = elapsed * (2.6 * focusRate) + i * ((Math.PI * 2) / 3);
        const bob = Math.sin(elapsed * 3.8 + i * 2.09) * 0.025;
        prongs[i].position.set(Math.cos(ang) * prongOrbitR, bob, Math.sin(ang) * prongOrbitR);
        prongs[i].rotation.y += Math.PI * dt;
      }

      rig.updateMatrixWorld(true);
    },
    getMuzzleWorldPos(out) {
      rig.updateMatrixWorld(true);
      return out.set(0, 0, -0.14).applyMatrix4(rig.matrixWorld);
    },
    dispose() {
      camera.remove(rig);
      crystalGeo.dispose();
      crystalMat.dispose();
      ringOuterGeo.dispose();
      ringOuterMat.dispose();
      ringInnerGeo.dispose();
      ringInnerMat.dispose();
      prongGeo.dispose();
      prongMat.dispose();
    },
  };
}

export interface SentinelTitanModel {
  group: THREE.Group;
  update: (
    dt: number,
    elapsed: number,
    opts: {
      firing: boolean;
      shield: number;
      maxShield: number;
      regenWait: number;
    }
  ) => void;
  dispose: () => void;
}

export function createSentinelTitanModel(accentNum: number): SentinelTitanModel {
  const group = new THREE.Group();

  const coreGeo = new THREE.OctahedronGeometry(1.45, 0);
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0x47f0ff,
    emissive: accentNum || 0x2eeaff,
    emissiveIntensity: 2.2,
    metalness: 0.8,
    roughness: 0.12,
  });
  const coreCrystal = new THREE.Mesh(coreGeo, coreMat);
  coreCrystal.scale.set(1.0, 1.28, 1.0);
  group.add(coreCrystal);

  const darkArmorMat = new THREE.MeshStandardMaterial({
    color: 0x1c2433,
    emissive: 0x0a384d,
    emissiveIntensity: 0.7,
    metalness: 0.85,
    roughness: 0.2,
  });
  const beltGeo = new THREE.TorusGeometry(1.38, 0.22, 8, 24);
  const belt = new THREE.Mesh(beltGeo, darkArmorMat);
  belt.rotation.x = Math.PI / 2;
  group.add(belt);

  const crownGeo = new THREE.CylinderGeometry(0.75, 0.96, 0.34, 10);
  const topCrown = new THREE.Mesh(crownGeo, darkArmorMat);
  topCrown.position.y = 1.25;
  group.add(topCrown);

  const botCrown = new THREE.Mesh(crownGeo, darkArmorMat);
  botCrown.position.y = -1.25;
  botCrown.rotation.z = Math.PI;
  group.add(botCrown);

  const ringSpecs = [
    { r: 2.95, tube: 0.12, col: 0xffab00, tilt: [0.42, 0, 0.31], speed: [0.38, 1.18, -0.24] },
    { r: 2.22, tube: 0.095, col: 0x00e5ff, tilt: [-0.66, 1.05, -0.38], speed: [-0.84, -1.64, 0.54] },
    { r: 1.56, tube: 0.072, col: 0xd8ffff, tilt: [0.96, -0.78, 0.52], speed: [1.29, -0.91, 1.92] },
  ];
  const gyroRings: Array<{
    mesh: THREE.Mesh;
    geo: THREE.TorusGeometry;
    mat: THREE.MeshStandardMaterial;
    speed: number[];
  }> = [];

  for (const spec of ringSpecs) {
    const geo = new THREE.TorusGeometry(spec.r, spec.tube, 10, 36);
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(spec.col).lerp(WHITE_COLOR, 0.35),
      emissive: spec.col,
      emissiveIntensity: 2.2,
      metalness: 0.65,
      roughness: 0.18,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.set(spec.tilt[0], spec.tilt[1], spec.tilt[2]);
    group.add(mesh);
    gyroRings.push({ mesh, geo, mat, speed: spec.speed });
  }

  const pylonGeo = new THREE.OctahedronGeometry(0.42, 0);
  const pylonMat = new THREE.MeshStandardMaterial({
    color: 0x2e3d57,
    emissive: 0x1ee0ff,
    emissiveIntensity: 1.75,
    metalness: 0.82,
    roughness: 0.16,
  });
  const pylons: THREE.Mesh[] = [];
  for (let k = 0; k < 4; k++) {
    const pylon = new THREE.Mesh(pylonGeo, pylonMat);
    pylon.scale.set(0.88, 1.78, 0.88);
    group.add(pylon);
    pylons.push(pylon);
  }

  const auraLight = new THREE.PointLight(0x2eeaff, 10, 22);
  group.add(auraLight);

  const shieldGeo = new THREE.SphereGeometry(3.55, 22, 16);
  const shieldMat = new THREE.MeshBasicMaterial({
    color: 0x2ee6ff,
    transparent: true,
    opacity: 0.28,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const shieldBubble = new THREE.Mesh(shieldGeo, shieldMat);
  group.add(shieldBubble);

  const shieldWireGeo = new THREE.SphereGeometry(3.62, 14, 10);
  const shieldWireMat = new THREE.MeshBasicMaterial({
    color: 0x7df5ff,
    transparent: true,
    opacity: 0.16,
    wireframe: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const shieldWire = new THREE.Mesh(shieldWireGeo, shieldWireMat);
  shieldBubble.add(shieldWire);

  const auraCol = new THREE.Color();

  return {
    group,
    update(dt, elapsed, opts) {
      const speedMult = opts.firing ? 3.5 : 1.0;

      coreCrystal.position.y = Math.sin(elapsed * 2.2) * 0.22;
      coreCrystal.rotation.y += 1.13 * speedMult * dt;

      for (const r of gyroRings) {
        r.mesh.rotation.x += r.speed[0] * speedMult * dt;
        r.mesh.rotation.y += r.speed[1] * speedMult * dt;
        r.mesh.rotation.z += r.speed[2] * speedMult * dt;
      }

      const pylonR = opts.firing ? 2.15 : 2.6;
      for (let k = 0; k < pylons.length; k++) {
        const ang = elapsed * (1.45 * speedMult) + k * (Math.PI * 0.5);
        const bob = Math.sin(elapsed * 3.1 + k * 1.57) * 0.32;
        pylons[k].position.set(Math.cos(ang) * pylonR, bob, Math.sin(ang) * pylonR);
        pylons[k].rotation.y += 2.44 * dt;
      }

      if (opts.firing) {
        auraCol.setHSL((elapsed * 1.15) % 1, 0.85, 0.58);
        coreMat.emissiveIntensity = 3.2;
        auraLight.intensity = 16;
      } else {
        auraCol.setHex(opts.shield > 0.05 ? 0x2eeaff : 0xff9e1f);
        coreMat.emissiveIntensity = 2.2;
        auraLight.intensity = 10;
      }
      coreMat.emissive.copy(auraCol);
      auraLight.color.copy(auraCol);

      const showShield = opts.shield > 0.05;
      shieldBubble.visible = showShield;
      if (showShield) {
        const frac = Math.max(0, Math.min(1, opts.shield / Math.max(0.01, opts.maxShield)));
        const recharging = frac < 0.99 && opts.regenWait <= 0.05;
        let alpha = 0.12 + frac * 0.22;
        if (recharging) {
          alpha += 0.08 * Math.sin(elapsed * 10);
        }
        shieldMat.opacity = Math.max(0.08, Math.min(0.42, alpha));
        shieldWireMat.opacity = Math.max(0.05, shieldMat.opacity * 0.55);
        shieldBubble.rotation.y += dt * 0.65;
      }
    },
    dispose() {
      coreGeo.dispose();
      coreMat.dispose();
      darkArmorMat.dispose();
      beltGeo.dispose();
      crownGeo.dispose();
      gyroRings.forEach((r) => {
        r.geo.dispose();
        r.mat.dispose();
      });
      pylonGeo.dispose();
      pylonMat.dispose();
      shieldGeo.dispose();
      shieldMat.dispose();
      shieldWireGeo.dispose();
      shieldWireMat.dispose();
    },
  };
}
