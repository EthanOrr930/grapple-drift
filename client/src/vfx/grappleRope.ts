import * as THREE from 'three';

export const ROPE_SEGMENTS = 24;

export interface WhipRopeRig {
  mesh: THREE.Mesh;
  line: THREE.Line;
  update: (
    start: THREE.Vector3,
    end: THREE.Vector3,
    cameraPos: THREE.Vector3,
    elapsed: number,
    seed: number
  ) => void;
  setVisible: (v: boolean) => void;
  dispose: () => void;
}

export function createWhipRopeRig(colorHex: number, halfWidth = 0.042): WhipRopeRig {
  const ribbonPositions = new Float32Array(ROPE_SEGMENTS * 2 * 3);
  const ribbonIndices = new Uint16Array((ROPE_SEGMENTS - 1) * 6);
  for (let i = 0; i < ROPE_SEGMENTS - 1; i++) {
    const v0 = i * 2;
    const v1 = v0 + 1;
    const v2 = v0 + 2;
    const v3 = v0 + 3;
    const o = i * 6;
    ribbonIndices[o] = v0;
    ribbonIndices[o + 1] = v2;
    ribbonIndices[o + 2] = v1;
    ribbonIndices[o + 3] = v1;
    ribbonIndices[o + 4] = v2;
    ribbonIndices[o + 5] = v3;
  }

  const ribbonGeo = new THREE.BufferGeometry();
  ribbonGeo.setAttribute('position', new THREE.BufferAttribute(ribbonPositions, 3));
  ribbonGeo.setIndex(new THREE.BufferAttribute(ribbonIndices, 1));

  const ribbonMat = new THREE.MeshBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  mesh.visible = false;
  mesh.frustumCulled = false;

  const linePositions = new Float32Array(ROPE_SEGMENTS * 3);
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
  const lineMat = new THREE.LineBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const line = new THREE.Line(lineGeo, lineMat);
  line.visible = false;
  line.frustumCulled = false;

  // Scratch vectors (zero per-frame allocations)
  const delta = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const refUp = new THREE.Vector3();
  const perpA = new THREE.Vector3();
  const perpB = new THREE.Vector3();
  const currentEnd = new THREE.Vector3();
  const centerPt = new THREE.Vector3();
  const toCam = new THREE.Vector3();
  const sideVec = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const worldRight = new THREE.Vector3(1, 0, 0);

  return {
    mesh,
    line,
    update(start, end, cameraPos, elapsed, seed) {
      delta.subVectors(end, start);
      const dist = delta.length();
      const ribAttr = ribbonGeo.attributes.position as THREE.BufferAttribute;
      const lineAttr = lineGeo.attributes.position as THREE.BufferAttribute;

      if (dist < 0.01) {
        for (let i = 0; i < ROPE_SEGMENTS; i++) {
          lineAttr.setXYZ(i, start.x, start.y, start.z);
          const v = i * 2;
          ribAttr.setXYZ(v, start.x, start.y, start.z);
          ribAttr.setXYZ(v + 1, start.x, start.y, start.z);
        }
        lineAttr.needsUpdate = true;
        ribAttr.needsUpdate = true;
        mesh.visible = false;
        line.visible = false;
        return;
      }

      const ext = Math.max(0, Math.min(1, elapsed / 0.085));
      currentEnd.lerpVectors(start, end, ext);

      dir.copy(delta).divideScalar(dist);
      if (Math.abs(dir.y) > 0.92) refUp.copy(worldRight);
      else refUp.copy(worldUp);
      perpA.crossVectors(dir, refUp).normalize();
      perpB.crossVectors(dir, perpA).normalize();

      const damp = Math.exp(-elapsed * 8.2);
      const whipAmp = Math.min(1.15, dist * 0.045) * damp;
      const humAmp = 0.012 * Math.max(0, Math.min(1, elapsed * 4));

      for (let i = 0; i < ROPE_SEGMENTS; i++) {
        const t = i / (ROPE_SEGMENTS - 1);
        const env = Math.sin(t * Math.PI);

        const phase1 = t * Math.PI * 3.5 - elapsed * 46 + seed;
        const phase2 = t * Math.PI * 6.0 - elapsed * 62 + seed * 1.7;

        const wA = Math.sin(phase1) * whipAmp * env + Math.sin(t * Math.PI * 2 + elapsed * 38) * humAmp * env;
        const wB = Math.cos(phase2) * 0.55 * whipAmp * env;

        centerPt.lerpVectors(start, currentEnd, t);
        centerPt.addScaledVector(perpA, wA);
        centerPt.addScaledVector(perpB, wB);

        lineAttr.setXYZ(i, centerPt.x, centerPt.y, centerPt.z);

        toCam.subVectors(cameraPos, centerPt);
        sideVec.crossVectors(dir, toCam);
        if (sideVec.lengthSq() < 0.0001) sideVec.copy(perpA);
        else sideVec.normalize();

        const w = halfWidth * (0.65 + 0.35 * (1 - t * 0.35));
        const v = i * 2;
        ribAttr.setXYZ(v, centerPt.x + sideVec.x * w, centerPt.y + sideVec.y * w, centerPt.z + sideVec.z * w);
        ribAttr.setXYZ(v + 1, centerPt.x - sideVec.x * w, centerPt.y - sideVec.y * w, centerPt.z - sideVec.z * w);
      }

      lineAttr.needsUpdate = true;
      ribAttr.needsUpdate = true;
      mesh.visible = true;
      line.visible = true;
    },
    setVisible(v) {
      mesh.visible = v;
      line.visible = v;
    },
    dispose() {
      ribbonGeo.dispose();
      ribbonMat.dispose();
      lineGeo.dispose();
      lineMat.dispose();
    },
  };
}

export function createFirstPersonGrappleArm(): {
  pivot: THREE.Group;
  nozzle: THREE.Object3D;
  setAccent: (colorHex: number) => void;
} {
  const pivot = new THREE.Group();
  pivot.position.set(-0.42, -0.52, -0.14);
  pivot.visible = false;

  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x1b2333,
    roughness: 0.42,
    metalness: 0.65,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: 0x2a364d,
    roughness: 0.35,
    metalness: 0.78,
  });
  const accentMat = new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
  });

  // Main forearm launcher housing
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.1, 0.38), bodyMat);
  body.position.set(0, 0, -0.2);
  pivot.add(body);

  // Top rail housing
  const topHousing = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.036, 0.28), trimMat);
  topHousing.position.set(0, 0.056, -0.21);
  pivot.add(topHousing);

  // Neon cyan side emitter rails
  const railGeo = new THREE.BoxGeometry(0.014, 0.022, 0.31);
  const railL = new THREE.Mesh(railGeo, accentMat);
  railL.position.set(-0.06, 0.01, -0.22);
  pivot.add(railL);
  const railR = new THREE.Mesh(railGeo, accentMat);
  railR.position.set(0.06, 0.01, -0.22);
  pivot.add(railR);

  // Front grapple barrel + twin claw prongs
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.034, 0.12, 8), trimMat);
  barrel.rotation.x = Math.PI / 2;
  barrel.position.set(0, 0.01, -0.41);
  pivot.add(barrel);

  const prongGeo = new THREE.BoxGeometry(0.016, 0.016, 0.09);
  for (let i = 0; i < 3; i++) {
    const ang = (i / 3) * Math.PI * 2 + Math.PI / 6;
    const prong = new THREE.Mesh(prongGeo, accentMat);
    prong.position.set(Math.cos(ang) * 0.044, 0.01 + Math.sin(ang) * 0.044, -0.44);
    pivot.add(prong);
  }

  const nozzle = new THREE.Object3D();
  nozzle.position.set(0, 0.01, -0.46);
  pivot.add(nozzle);

  return {
    pivot,
    nozzle,
    setAccent(colorHex: number) {
      accentMat.color.setHex(colorHex);
    },
  };
}
