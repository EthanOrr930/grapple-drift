import * as THREE from 'three';
import { Assets } from '../assets/assetLoader';
import { WEAPONS, WeaponId } from '../../../shared/lexiconData';

export interface RemotePlayerAvatar {
  id: string;
  group: THREE.Group;
  bodyHitbox: THREE.Mesh;
  headHitbox: THREE.Mesh;
  sentinelHitbox: THREE.Mesh;
  grappleLine: THREE.Line;
  tick: (dt: number) => void;
  updateFromState: (
    dt: number,
    opts: {
      x: number;
      y: number;
      z: number;
      yaw: number;
      pitch: number;
      speed: number;
      weaponId: string;
      carriedWord: string;
      carriedColor: string;
      walletTokens?: number;
      inQuiz?: boolean;
      grappleActive: boolean;
      gx: number;
      gy: number;
      gz: number;
      name: string;
      colorHex: string;
      spectating?: boolean;
      beamActive?: boolean;
      beamFocus?: number;
      beamEx?: number;
      beamEy?: number;
      beamEz?: number;
    }
  ) => void;
  dispose: () => void;
}

function makeNameTag(name: string, colorHex: string): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 384;
  c.height = 80;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = 'rgba(6, 10, 18, 0.78)';
  ctx.strokeStyle = colorHex;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(8, 10, c.width - 16, c.height - 20, 14);
  ctx.fill();
  ctx.stroke();

  ctx.font = '700 32px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4f8ff';
  ctx.fillText(name.slice(0, 16), c.width / 2, c.height / 2 + 1);

  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
  const spr = new THREE.Sprite(mat);
  spr.scale.set(2.3, 0.48, 1);
  return spr;
}

export function createRemotePlayerAvatar(
  id: string,
  name: string,
  avatarIndex: number,
  colorHex: string,
  scene: THREE.Scene
): RemotePlayerAvatar {
  const group = new THREE.Group();
  const accentNum = parseInt(colorHex.replace('#', ''), 16) || 0x00e5ff;

  // Rigged Kenney Blocky Character
  const charData = Assets.cloneCharacter(avatarIndex);
  let mixer: THREE.AnimationMixer | null = null;
  let idleAction: THREE.AnimationAction | null = null;
  let runAction: THREE.AnimationAction | null = null;
  let activeAction: THREE.AnimationAction | null = null;
  let gunAnchor: THREE.Object3D = new THREE.Group();

  if (charData) {
    const model = charData.root;
    model.scale.setScalar(0.78);
    model.position.set(0, -1.75, 0);
    // Blocky character faces +Z in Kenney exports; rotate so -Z is forward
    model.rotation.y = Math.PI;
    group.add(model);

    // Mount gun anchor in world-meter space at the character's right hand/forearm
    gunAnchor.position.set(0.44, -0.58, -0.45);
    group.add(gunAnchor);

    if (charData.animations.length > 0) {
      mixer = new THREE.AnimationMixer(model);
      const findClip = (names: string[]) =>
        charData.animations.find((c) => names.some((n) => c.name.toLowerCase().includes(n)));

      const idleClip = findClip(['idle', 'holding-right']) || charData.animations[0];
      const runClip = findClip(['sprint', 'walk', 'run']) || idleClip;

      idleAction = mixer.clipAction(idleClip);
      runAction = mixer.clipAction(runClip);
      idleAction.play();
      activeAction = idleAction;
    }
  } else {
    // Clean stylized fallback if model unavailable
    const fallback = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.42, 0.9, 6, 10),
      new THREE.MeshStandardMaterial({ color: accentNum, emissive: accentNum, emissiveIntensity: 0.4 })
    );
    fallback.position.y = -0.3;
    group.add(fallback);
    gunAnchor.position.set(0.38, 0.05, -0.35);
    group.add(gunAnchor);
  }

  // Subtle neon ground/aura ring so players pop inside dark caves
  const auraRing = new THREE.Mesh(
    new THREE.RingGeometry(0.55, 0.72, 24),
    new THREE.MeshBasicMaterial({
      color: accentNum,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.7,
    })
  );
  auraRing.rotation.x = -Math.PI / 2;
  auraRing.position.y = -1.72;
  group.add(auraRing);

  // Held weapon mesh
  let currentWeaponId = '';
  let heldWeaponMesh: THREE.Object3D | null = null;
  const setWeapon = (wId: string) => {
    if (wId === currentWeaponId) return;
    currentWeaponId = wId;
    if (heldWeaponMesh) {
      gunAnchor.remove(heldWeaponMesh);
      heldWeaponMesh = null;
    }
    const key = (WEAPONS[wId as WeaponId] ? wId : 'pulse') as WeaponId;
    const m = Assets.cloneModel(key, 0.65);
    if (m) {
      m.rotation.y = 0;
      const box = new THREE.Box3().setFromObject(m);
      const size = new THREE.Vector3();
      box.getSize(size);
      m.position.z = -Math.max(0, size.z - 0.35) * 0.45;
      heldWeaponMesh = m;
      gunAnchor.add(m);
    }
  };
  setWeapon('pulse');

  // Orbiting wallet token orbs (up to 8 visible glowing crystals swirling around stacked players)
  const walletOrbGroup = new THREE.Group();
  const walletOrbGeo = new THREE.OctahedronGeometry(0.24, 0);
  const walletOrbMatGold = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xffab00,
    emissiveIntensity: 1.8,
    roughness: 0.1,
    metalness: 0.75,
  });
  const walletOrbMatCyan = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0x00e5ff,
    emissiveIntensity: 1.7,
    roughness: 0.1,
    metalness: 0.75,
  });
  const walletOrbs: THREE.Mesh[] = [];
  for (let i = 0; i < 8; i++) {
    const orb = new THREE.Mesh(walletOrbGeo, i % 2 === 0 ? walletOrbMatGold : walletOrbMatCyan);
    orb.visible = false;
    walletOrbGroup.add(orb);
    walletOrbs.push(orb);
  }
  let walletOrbitTime = Math.random() * Math.PI * 2;
  group.add(walletOrbGroup);

  // Nametag
  const nameSprite = makeNameTag(name, colorHex);
  nameSprite.position.set(0, 1.05, 0);
  group.add(nameSprite);

  // Quiz Ambush Beacon (shown when enemy is stuck answering a question)
  const quizCanvas = document.createElement('canvas');
  quizCanvas.width = 420;
  quizCanvas.height = 72;
  const qCtx = quizCanvas.getContext('2d')!;
  qCtx.fillStyle = 'rgba(20, 10, 4, 0.88)';
  qCtx.strokeStyle = '#ffab00';
  qCtx.lineWidth = 3;
  qCtx.beginPath();
  qCtx.roundRect(8, 8, quizCanvas.width - 16, quizCanvas.height - 16, 14);
  qCtx.fill();
  qCtx.stroke();
  qCtx.font = '800 28px "JetBrains Mono", monospace';
  qCtx.textAlign = 'center';
  qCtx.textBaseline = 'middle';
  qCtx.fillStyle = '#ffab00';
  qCtx.fillText('QUIZ · VULNERABLE', quizCanvas.width / 2, quizCanvas.height / 2 + 1);
  const quizTex = new THREE.CanvasTexture(quizCanvas);
  quizTex.minFilter = THREE.LinearFilter;
  const quizSpriteMat = new THREE.SpriteMaterial({ map: quizTex, transparent: true, depthTest: true });
  const quizSprite = new THREE.Sprite(quizSpriteMat);
  quizSprite.scale.set(2.4, 0.42, 1);
  quizSprite.position.set(0, 1.65, 0);
  quizSprite.visible = false;
  group.add(quizSprite);

  const quizRingGeo = new THREE.TorusGeometry(0.95, 0.06, 8, 28);
  const quizRingMat = new THREE.MeshBasicMaterial({
    color: 0xffab00,
    transparent: true,
    opacity: 0.85,
  });
  const quizRing = new THREE.Mesh(quizRingGeo, quizRingMat);
  quizRing.rotation.x = Math.PI / 2;
  quizRing.position.y = -0.35;
  quizRing.visible = false;
  group.add(quizRing);

  // 3x Giant Sentinel Mode mesh (shown when player is spectating)
  const sentinelGroup = new THREE.Group();
  const sBody = new THREE.Mesh(
    new THREE.OctahedronGeometry(3.2, 0),
    new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      emissive: accentNum,
      emissiveIntensity: 1.0,
      metalness: 0.75,
      roughness: 0.2,
    })
  );
  sentinelGroup.add(sBody);
  const sEye = new THREE.Mesh(
    new THREE.SphereGeometry(1.3, 12, 12),
    new THREE.MeshBasicMaterial({ color: 0xff2a85 })
  );
  sEye.position.z = -2.2;
  sentinelGroup.add(sEye);
  const sRing = new THREE.Mesh(
    new THREE.TorusGeometry(4.4, 0.2, 8, 32),
    new THREE.MeshBasicMaterial({ color: 0xffab00 })
  );
  sRing.rotation.x = Math.PI / 2;
  sentinelGroup.add(sRing);
  sentinelGroup.visible = false;
  group.add(sentinelGroup);

  // Generous invisible PvP hitboxes aligned to character torso & head (DoubleSide for point-blank shots)
  const hitMat = new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide });
  const bodyHitbox = new THREE.Mesh(new THREE.CylinderGeometry(0.64, 0.64, 1.44, 10), hitMat);
  bodyHitbox.position.y = -1.02;
  bodyHitbox.userData = { isRemotePlayer: true, playerId: id, isHead: false };
  group.add(bodyHitbox);

  const headHitbox = new THREE.Mesh(new THREE.SphereGeometry(0.46, 10, 10), hitMat);
  headHitbox.position.y = -0.08;
  headHitbox.userData = { isRemotePlayer: true, playerId: id, isHead: true };
  group.add(headHitbox);

  const sentinelHitbox = new THREE.Mesh(new THREE.SphereGeometry(4.2, 10, 10), hitMat);
  sentinelHitbox.userData = { isRemotePlayer: true, playerId: id, isHead: false };
  sentinelHitbox.visible = false;
  group.add(sentinelHitbox);

  // Grapple laser tether
  const grappleGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(),
    new THREE.Vector3(),
  ]);
  const grappleMat = new THREE.LineBasicMaterial({
    color: accentNum,
    transparent: true,
    opacity: 0.9,
  });
  const grappleLine = new THREE.Line(grappleGeo, grappleMat);
  grappleLine.visible = false;
  grappleLine.frustumCulled = false;

  scene.add(group);
  scene.add(grappleLine);

  // 3rd-person Sentinel Prism Death Ray cylinder
  const beamGeo = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
  beamGeo.translate(0, 0.5, 0);
  beamGeo.rotateX(Math.PI / 2);
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xff2a85,
    transparent: true,
    opacity: 0.85,
    side: THREE.DoubleSide,
  });
  const beamMesh = new THREE.Mesh(beamGeo, beamMat);
  beamMesh.visible = false;
  beamMesh.frustumCulled = false;
  scene.add(beamMesh);

  const targetPos = new THREE.Vector3();
  let targetYaw = 0;
  let currentSpectating = false;
  let currentInQuiz = false;
  let currentWalletTokens = 0;
  let currentGrappleActive = false;
  let currentGx = 0;
  let currentGy = 0;
  let currentGz = 0;
  let quizPulseTime = Math.random() * Math.PI * 2;
  let lastTickMs = 0;

  const advanceVisuals = (dt: number) => {
    if (group.position.lengthSq() < 0.0001 && targetPos.lengthSq() > 0.0001) {
      group.position.copy(targetPos);
    } else {
      group.position.lerp(targetPos, Math.min(1, dt * 18));
    }

    let diff = targetYaw - group.rotation.y;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    group.rotation.y += diff * Math.min(1, dt * 18);

    if (currentSpectating) {
      sRing.rotation.z += dt * 1.8;
    }

    if (currentInQuiz && !currentSpectating) {
      quizPulseTime += dt * 5.0;
      const pulse = 1.0 + Math.sin(quizPulseTime) * 0.14;
      quizRing.scale.setScalar(pulse);
      quizRing.rotation.z += dt * 2.2;
      quizRingMat.opacity = 0.65 + Math.sin(quizPulseTime) * 0.28;
    }

    const visibleOrbs = Math.min(8, Math.max(0, currentWalletTokens));
    if (visibleOrbs > 0) {
      walletOrbitTime += dt * 2.8;
      const orbitRadius = currentSpectating ? 4.8 : 1.05;
      const baseY = currentSpectating ? 0.6 : -0.45;
      for (let i = 0; i < 8; i++) {
        const orb = walletOrbs[i];
        if (i < visibleOrbs) {
          orb.visible = true;
          const ang = walletOrbitTime + (i / visibleOrbs) * Math.PI * 2;
          orb.position.set(
            Math.cos(ang) * orbitRadius,
            baseY + Math.sin(walletOrbitTime * 1.7 + i) * 0.18,
            Math.sin(ang) * orbitRadius
          );
          orb.rotation.y += dt * 3.5;
          orb.rotation.x += dt * 1.8;
        } else {
          orb.visible = false;
        }
      }
    } else {
      for (let i = 0; i < 8; i++) walletOrbs[i].visible = false;
    }

    if (currentGrappleActive) {
      grappleLine.visible = true;
      const posAttr = grappleLine.geometry.attributes.position as THREE.BufferAttribute;
      posAttr.setXYZ(0, group.position.x, group.position.y + 0.1, group.position.z);
      posAttr.setXYZ(1, currentGx, currentGy, currentGz);
      posAttr.needsUpdate = true;
    } else {
      grappleLine.visible = false;
    }

    if (mixer) {
      mixer.update(dt);
    }
  };

  return {
    id,
    group,
    bodyHitbox,
    headHitbox,
    sentinelHitbox,
    grappleLine,
    tick(dt) {
      advanceVisuals(dt);
      lastTickMs = performance.now();
    },
    updateFromState(dt, opts) {
      targetPos.set(opts.x, opts.y, opts.z);
      targetYaw = opts.yaw;

      const isSentinel = Boolean(opts.spectating);
      currentSpectating = isSentinel;
      currentInQuiz = Boolean(opts.inQuiz);
      currentWalletTokens = opts.walletTokens ?? (opts.carriedWord ? 1 : 0);
      currentGrappleActive = Boolean(opts.grappleActive);
      currentGx = opts.gx;
      currentGy = opts.gy;
      currentGz = opts.gz;

      sentinelGroup.visible = isSentinel;
      sentinelHitbox.visible = isSentinel;
      bodyHitbox.visible = !isSentinel;
      headHitbox.visible = !isSentinel;
      auraRing.visible = !isSentinel;
      gunAnchor.visible = !isSentinel;
      quizSprite.visible = currentInQuiz && !isSentinel;
      quizRing.visible = currentInQuiz && !isSentinel;
      if (charData) charData.root.visible = !isSentinel;
      nameSprite.position.y = isSentinel ? 4.8 : 1.05;

      if (isSentinel && opts.beamActive) {
        const endPt = new THREE.Vector3(opts.beamEx || 0, opts.beamEy || 0, opts.beamEz || 0);
        const startPt = group.position.clone();
        const len = startPt.distanceTo(endPt);
        if (len > 0.5) {
          beamMesh.visible = true;
          beamMesh.position.copy(startPt);
          beamMesh.lookAt(endPt);
          const focus = opts.beamFocus ?? 0;
          const radius = focus >= 0.85 ? 0.72 : 0.14 + focus * 0.25;
          beamMesh.scale.set(radius, radius, len);
          beamMat.color.setHex(focus >= 0.85 ? 0x00e5ff : accentNum);
          beamMat.opacity = focus >= 0.85 ? 0.92 : 0.45;
        } else {
          beamMesh.visible = false;
        }
      } else {
        beamMesh.visible = false;
      }

      setWeapon(opts.weaponId);

      if (mixer && idleAction && runAction) {
        const moving = opts.speed > 2.2;
        const desired = moving ? runAction : idleAction;
        if (desired !== activeAction) {
          activeAction?.fadeOut(0.15);
          desired.reset().fadeIn(0.15).play();
          activeAction = desired;
        }
      }

      if (performance.now() - lastTickMs > 100) {
        advanceVisuals(dt);
      }
    },
    dispose() {
      scene.remove(group);
      scene.remove(grappleLine);
      scene.remove(beamMesh);
      grappleGeo.dispose();
      grappleMat.dispose();
      beamGeo.dispose();
      beamMat.dispose();
      walletOrbGeo.dispose();
      walletOrbMatGold.dispose();
      walletOrbMatCyan.dispose();
      quizRingGeo.dispose();
      quizRingMat.dispose();
      quizTex.dispose();
      quizSpriteMat.dispose();
    },
  };
}
