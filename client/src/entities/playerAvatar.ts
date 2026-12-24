import * as THREE from 'three';
import { Assets } from '../assets/assetLoader';
import { AudioFX } from '../audio/soundEngine';
import { WEAPONS, WeaponId } from '../../../shared/lexiconData';
import { createLastPrismBeamRig, createSentinelTitanModel } from './sentinelVisuals';
import { createWhipRopeRig } from '../vfx/grappleRope';

export interface RemotePlayerAvatar {
  id: string;
  group: THREE.Group;
  bodyHitbox: THREE.Mesh;
  headHitbox: THREE.Mesh;
  sentinelHitbox: THREE.Mesh;
  grappleLine: THREE.Line;
  tick: (dt: number, cameraPos?: THREE.Vector3) => void;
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
      sentinelShield?: number;
      sentinelMaxShield?: number;
      sentinelRegenWait?: number;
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
  scene: THREE.Scene,
  onBeamFocusExplode?: (pos: THREE.Vector3, dir: THREE.Vector3) => void
): RemotePlayerAvatar {
  const group = new THREE.Group();
  const accentNum = parseInt(colorHex.replace('#', ''), 16) || 0x00e5ff;

  // Rigged Kenney Blocky Character
  const charData = Assets.cloneCharacter(avatarIndex);
  let mixer: THREE.AnimationMixer | null = null;
  let idleAction: THREE.AnimationAction | null = null;
  let runAction: THREE.AnimationAction | null = null;
  let activeAction: THREE.AnimationAction | null = null;
  const gunAnchor: THREE.Object3D = new THREE.Group();
  const leftHandAnchor = new THREE.Group();
  leftHandAnchor.position.set(-0.44, -0.58, -0.45);
  const wristGeo = new THREE.BoxGeometry(0.11, 0.1, 0.28);
  const wristMat = new THREE.MeshStandardMaterial({ color: 0x1b2333, roughness: 0.42, metalness: 0.65 });
  const wristEmitter = new THREE.Mesh(wristGeo, wristMat);
  wristEmitter.position.set(0, 0, -0.08);
  leftHandAnchor.add(wristEmitter);
  const wristAccentGeo = new THREE.BoxGeometry(0.13, 0.03, 0.18);
  const wristAccentMat = new THREE.MeshBasicMaterial({ color: accentNum });
  const wristAccent = new THREE.Mesh(wristAccentGeo, wristAccentMat);
  wristAccent.position.set(0, 0.015, -0.1);
  leftHandAnchor.add(wristAccent);
  group.add(leftHandAnchor);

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

  // 3x Giant Sentinel Titan Mode mesh (shown when player is Sentinel Titan)
  const titanModel = createSentinelTitanModel(accentNum);
  titanModel.group.visible = false;
  group.add(titanModel.group);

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

  const sentinelHitbox = new THREE.Mesh(new THREE.SphereGeometry(3.6, 12, 12), hitMat);
  sentinelHitbox.userData = { isRemotePlayer: true, playerId: id, isHead: false };
  sentinelHitbox.visible = false;
  group.add(sentinelHitbox);

  // Volumetric whipping grapple rope emerging from the left hand launcher
  const whipRope = createWhipRopeRig(accentNum, 0.048);
  const grappleLine = whipRope.line;

  scene.add(group);
  scene.add(whipRope.mesh);
  scene.add(whipRope.line);

  // 3rd-person Terraria Last Prism multi-ray beam rig
  const remoteBeam = createLastPrismBeamRig(scene, false);

  const targetPos = new THREE.Vector3();
  let targetYaw = 0;
  let currentSpectating = false;
  let currentInQuiz = false;
  let currentWalletTokens = 0;
  let currentGrappleActive = false;
  let wasGrappleActive = false;
  let grappleElapsed = 0;
  let grappleSeed = Math.random() * 100;
  let currentGx = 0;
  let currentGy = 0;
  let currentGz = 0;
  const leftHandWorldPos = new THREE.Vector3();
  const grappleTargetTmp = new THREE.Vector3();
  const fallbackCamPos = new THREE.Vector3();
  let currentBeamActive = false;
  let currentBeamFocus = 0;
  let wasRemoteBeamFocused = false;
  const currentBeamEnd = new THREE.Vector3();
  let currentShield = 0;
  let currentMaxShield = 0;
  let currentRegenWait = 0;
  let titanElapsed = 0;
  let quizPulseTime = Math.random() * Math.PI * 2;
  let lastTickMs = 0;

  const beamDirTmp = new THREE.Vector3();
  const beamRightTmp = new THREE.Vector3();
  const beamUpTmp = new THREE.Vector3();
  const worldUpY = new THREE.Vector3(0, 1, 0);
  const worldFwdZ = new THREE.Vector3(0, 0, 1);

  const advanceVisuals = (dt: number, cameraPos?: THREE.Vector3) => {
    titanElapsed += dt;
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
      titanModel.update(dt, titanElapsed, {
        firing: currentBeamActive,
        shield: currentShield,
        maxShield: currentMaxShield,
        regenWait: currentRegenWait,
      });

      if (group.visible && currentBeamActive) {
        AudioFX.updateSentinelBeam(id, {
          active: true,
          focus: currentBeamFocus,
          pos: group.position,
          isLocal: false,
          dt,
        });
        const startPt = group.position;
        beamDirTmp.subVectors(currentBeamEnd, startPt);
        const len = beamDirTmp.length();
        const endPt = len > 0.25 ? currentBeamEnd : startPt.clone().add(new THREE.Vector3(0, 0, -2800));
        if (len > 0.25) {
          beamDirTmp.divideScalar(len);
        } else {
          beamDirTmp.set(-Math.sin(group.rotation.y), 0, -Math.cos(group.rotation.y)).normalize();
        }
        const upRef = Math.abs(beamDirTmp.y) > 0.92 ? worldFwdZ : worldUpY;
        beamRightTmp.crossVectors(upRef, beamDirTmp).normalize();
        beamUpTmp.crossVectors(beamDirTmp, beamRightTmp).normalize();
        const spinAng = titanElapsed * (3.2 + 16.8 * currentBeamFocus * currentBeamFocus);

        const fullFocus = currentBeamFocus >= 0.85;
        if (fullFocus && !wasRemoteBeamFocused) {
          wasRemoteBeamFocused = true;
          AudioFX.sentinelFocusExplosionAt(startPt);
          onBeamFocusExplode?.(startPt.clone().addScaledVector(beamDirTmp, 0.85), beamDirTmp.clone());
        } else if (!fullFocus && currentBeamFocus < 0.72) {
          wasRemoteBeamFocused = false;
        }

        remoteBeam.update({
          muzzlePos: startPt,
          endPt,
          dir: beamDirTmp,
          right: beamRightTmp,
          up: beamUpTmp,
          focus: currentBeamFocus,
          elapsed: titanElapsed,
          spinAngle: spinAng,
          hasHit: len > 0.25,
        });
      } else {
        wasRemoteBeamFocused = false;
        AudioFX.updateSentinelBeam(id, { active: false, focus: currentBeamFocus, pos: group.position, isLocal: false, dt });
        remoteBeam.hide();
      }
    } else {
      wasRemoteBeamFocused = false;
      AudioFX.updateSentinelBeam(id, { active: false, focus: 0, pos: group.position, isLocal: false, dt });
      remoteBeam.hide();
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

    if (currentGrappleActive && !currentSpectating) {
      if (!wasGrappleActive) {
        grappleElapsed = 0;
        grappleSeed = Math.random() * 100;
      } else {
        grappleElapsed += dt;
      }
      group.updateMatrixWorld(true);
      leftHandAnchor.getWorldPosition(leftHandWorldPos);
      grappleTargetTmp.set(currentGx, currentGy, currentGz);
      const camPos = cameraPos ?? fallbackCamPos.set(group.position.x, group.position.y + 2, group.position.z + 5);
      whipRope.update(leftHandWorldPos, grappleTargetTmp, camPos, grappleElapsed, grappleSeed);
    } else {
      whipRope.setVisible(false);
    }
    wasGrappleActive = currentGrappleActive && !currentSpectating;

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
    tick(dt, cameraPos) {
      advanceVisuals(dt, cameraPos);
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
      currentBeamActive = isSentinel && Boolean(opts.beamActive);
      currentBeamFocus = Math.max(0, Math.min(1, opts.beamFocus ?? 0));
      currentBeamEnd.set(opts.beamEx || 0, opts.beamEy || 0, opts.beamEz || 0);
      currentShield = opts.sentinelShield ?? 0;
      currentMaxShield = opts.sentinelMaxShield ?? 0;
      currentRegenWait = opts.sentinelRegenWait ?? 0;

      titanModel.group.visible = isSentinel;
      sentinelHitbox.visible = isSentinel;
      bodyHitbox.visible = !isSentinel;
      headHitbox.visible = !isSentinel;
      auraRing.visible = !isSentinel;
      gunAnchor.visible = !isSentinel;
      leftHandAnchor.visible = !isSentinel;
      quizSprite.visible = currentInQuiz && !isSentinel;
      quizRing.visible = currentInQuiz && !isSentinel;
      if (charData) charData.root.visible = !isSentinel;
      nameSprite.position.y = isSentinel ? 4.8 : 1.05;

      if (!currentBeamActive) {
        wasRemoteBeamFocused = false;
        remoteBeam.hide();
      }
      if (!group.visible || !currentGrappleActive || currentSpectating) {
        whipRope.setVisible(false);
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
      AudioFX.stopSentinelBeam(id);
      scene.remove(group);
      scene.remove(whipRope.mesh);
      scene.remove(whipRope.line);
      whipRope.dispose();
      remoteBeam.dispose();
      titanModel.dispose();
      wristGeo.dispose();
      wristMat.dispose();
      wristAccentGeo.dispose();
      wristAccentMat.dispose();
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
