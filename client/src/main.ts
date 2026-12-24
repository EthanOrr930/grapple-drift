import * as THREE from 'three';
import { Client, Room } from '@colyseus/sdk';
import {
  AVATAR_STYLES,
  WEAPONS,
  WeaponId,
  parseWeaponSlots,
  SENTINEL_MAX_FUEL,
  SENTINEL_BEAM_FOCUS_THRESHOLD,
  SENTINEL_BEAM_MAX_RANGE,
} from '../../shared/lexiconData';
import {
  carveAsteroidSphere,
  generateWorldData,
  isInsideAtriumSafeDome,
  sampleWorldField,
  sampleWorldNormal,
} from '../../shared/worldGen';
import type { LexiconRoomState } from '../../shared/schema/LexiconState';
import { Assets } from './assets/assetLoader';
import { AudioFX } from './audio/soundEngine';
import { PostProcessingPipeline } from './postprocessing/pipeline';
import {
  AnimatedProp,
  BuiltAsteroid,
  DroneVisual,
  GauntletPlatform,
  GauntletTarget,
  PickupVisual,
  PracticeTarget,
  TokenVisual,
  buildAtriumFixtures,
  buildEnvironmentalDetails,
  buildGauntletCourse,
  buildMarchingCubesGeometry,
  createDroneVisual,
  createPickupVisual,
  createStarfield,
  createTokenVisual,
  createTronAsteroidMaterial,
  makeLabelSprite,
  sharedLightUniforms,
} from './world/asteroidWorld';
import { createRemotePlayerAvatar, RemotePlayerAvatar } from './entities/playerAvatar';
import { createFirstPersonSentinelRig, createLastPrismBeamRig } from './entities/sentinelVisuals';
import { createFirstPersonGrappleArm, createWhipRopeRig } from './vfx/grappleRope';
import {
  KeybindAction,
  KEYBIND_GROUPS,
  formatBindCode,
  loadKeybindSettings,
  mouseButtonToCode,
  resetKeybindSettings,
  saveKeybindSettings,
  setActionBind,
} from './input/keybinds';
import { generateWeaponIcons } from './ui/weaponIcons';

// ---------------------------------------------------------------------------
// Renderer, Scene, Camera, Post-Processing
// ---------------------------------------------------------------------------
const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050811);

const camera = new THREE.PerspectiveCamera(80, window.innerWidth / window.innerHeight, 0.12, 3500);
scene.add(camera);

scene.add(new THREE.HemisphereLight(0x9be7ff, 0x0b1020, 0.72));
const sunLight = new THREE.DirectionalLight(0xffffff, 0.95);
sunLight.position.set(80, 140, 60);
scene.add(sunLight);
createStarfield(scene);

const postFx = new PostProcessingPipeline(renderer, scene, camera);

const worldGroup = new THREE.Group();
scene.add(worldGroup);

// First-person weapon viewmodel + Muzzle Flash
const gunGroup = new THREE.Group();
camera.add(gunGroup);
let viewmodelMesh: THREE.Object3D | null = null;
let loadedViewWeapon: WeaponId | '' = '';

const muzzleFlashMesh = new THREE.Mesh(
  new THREE.OctahedronGeometry(0.11, 0),
  new THREE.MeshBasicMaterial({ color: 0x00e5ff, transparent: true, opacity: 0.9 })
);
muzzleFlashMesh.position.set(0, 0.04, -0.45);
muzzleFlashMesh.visible = false;
gunGroup.add(muzzleFlashMesh);
const muzzleFlashLight = new THREE.PointLight(0x00e5ff, 0, 10);
muzzleFlashLight.position.set(0, 0.04, -0.5);
gunGroup.add(muzzleFlashLight);
let muzzleFlashTimer = 0;

const damagePopups: Array<{ sprite: THREE.Sprite; velY: number; life: number; maxLife: number }> = [];
function spawnDamagePopup(pos: THREE.Vector3, text: string, colorHex: string) {
  const spr = makeLabelSprite(text, colorHex, 36, 0.85, 1.85, 0.52);
  spr.position.copy(pos).add(new THREE.Vector3(0, 0.45, 0));
  scene.add(spr);
  damagePopups.push({ sprite: spr, velY: 2.2, life: 0.7, maxLife: 0.7 });
}

// Volumetric whipping grapple rope + left-hand grapple launcher arm
const localWhipRope = createWhipRopeRig(0x00e5ff, 0.042);
scene.add(localWhipRope.mesh);
scene.add(localWhipRope.line);

const leftGrappleArm = createFirstPersonGrappleArm();
camera.add(leftGrappleArm.pivot);

// ---------------------------------------------------------------------------
// World & Multiplayer State
// ---------------------------------------------------------------------------
let gameMode: 'ctf' | 'gauntlet' = 'ctf';
let currentSeed = 4072;
let asteroids: BuiltAsteroid[] = [];
let animatedProps: AnimatedProp[] = [];
let crystalMeshes: THREE.Mesh[] = [];
let practiceTarget: PracticeTarget | null = null;
let captureRingMesh: THREE.Mesh | null = null;

let gauntletState = {
  started: false,
  finished: false,
  timer: 0,
  bestTime: null as number | null,
  targetsHit: 0,
  totalTargets: 5,
  platforms: [] as GauntletPlatform[],
  grappleMeshes: [] as THREE.Object3D[],
  targets: [] as GauntletTarget[],
  startZ: -12,
  finishZ: -166,
};

const tokenVisuals = new Map<string, TokenVisual>();
const pickupVisuals = new Map<string, PickupVisual>();
const droneVisuals = new Map<string, DroneVisual>();
const remotePlayers = new Map<string, RemotePlayerAvatar>();

const tracers: Array<{ line: THREE.Line; life: number }> = [];
const particles: Array<{
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  life: number;
  maxLife?: number;
  gravity?: number;
  drag?: number;
  bounce?: boolean;
  rotSpeed?: number;
  rotAccel?: number;
  rotAxis?: THREE.Vector3;
  scaleVec?: THREE.Vector3;
  baseScale?: number;
}> = [];
const depositExplosions: Array<{
  ring: THREE.Mesh;
  flash: THREE.Mesh;
  light: THREE.PointLight;
  baseIntensity: number;
  age: number;
  duration: number;
  maxRadius: number;
}> = [];

let room: Room<LexiconRoomState> | null = null;
let selectedAvatar = Math.floor(Math.random() * AVATAR_STYLES.length);
let localScore = 0;
let localWalletTokens = 0;
let localBankedTokens = 0;
let bankCooldownTimer = 0;
let localLeaderName = '';
let localLeaderScore = 0;
let localRoundIndex = 0;
let roomPhase: 'lobby' | 'playing' = 'lobby';
let roundTimeRemaining = 240;
let isSpectating = false;
let localRespawnUntil = 0;
let localRespawnReason = '';
let localRespawnTarget = '';
let localRespawnIsRoundEnd = false;
let zoomAmount = 0;
let weaponIcons: Partial<Record<WeaponId, string>> = {};
let lastWheelSwapAt = 0;

interface ActiveQuizUI {
  tokenId: string;
  unlockAt: number;
  expiresAt: number;
  durationMs: number;
  readDelayMs: number;
  unlocked: boolean;
  answered: boolean;
}
let activeQuiz: ActiveQuizUI | null = null;
let quizCloseTimer: ReturnType<typeof setTimeout> | null = null;

interface FlyingToken {
  mesh: THREE.Mesh;
  trail: THREE.Line;
  trailPts: THREE.Vector3[];
  p0: THREE.Vector3;
  ctrl: THREE.Vector3;
  toId: string;
  startAt: number;
  duration: number;
  stepIdx: number;
}
const flyingTokens: FlyingToken[] = [];
const flyingTokenGeo = new THREE.OctahedronGeometry(0.42, 0);

function spawnFlyingHeistTokens(fromPos: THREE.Vector3, toId: string, count: number, colorHex: string) {
  const visualCount = Math.min(16, Math.max(1, count));
  const nowSec = performance.now() * 0.001;
  const accentCol = parseInt(colorHex.replace('#', ''), 16) || 0xffab00;
  for (let i = 0; i < visualCount; i++) {
    const isGold = i % 2 === 0;
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: isGold ? 0xffab00 : accentCol,
      emissiveIntensity: 2.0,
      roughness: 0.1,
      metalness: 0.8,
    });
    const mesh = new THREE.Mesh(flyingTokenGeo, mat);
    mesh.position.copy(fromPos);
    scene.add(mesh);

    const trailPts = Array.from({ length: 8 }, () => fromPos.clone());
    const trailGeo = new THREE.BufferGeometry().setFromPoints(trailPts);
    const trailMat = new THREE.LineBasicMaterial({
      color: isGold ? 0xffab00 : 0x00e5ff,
      transparent: true,
      opacity: 0.9,
    });
    const trail = new THREE.Line(trailGeo, trailMat);
    trail.frustumCulled = false;
    scene.add(trail);

    const spreadAng = (i / visualCount) * Math.PI * 2 + Math.random() * 0.4;
    const ctrl = fromPos.clone().add(
      new THREE.Vector3(Math.cos(spreadAng) * 9, 6 + Math.random() * 6, Math.sin(spreadAng) * 9)
    );
    flyingTokens.push({
      mesh,
      trail,
      trailPts,
      p0: fromPos.clone(),
      ctrl,
      toId,
      startAt: nowSec + i * 0.055,
      duration: 0.62,
      stepIdx: i,
    });
  }
}

function closeQuizModal(tryRelock: boolean) {
  if (quizCloseTimer !== null) {
    clearTimeout(quizCloseTimer);
    quizCloseTimer = null;
  }
  activeQuiz = null;
  const quizEl = document.getElementById('quiz-overlay');
  if (quizEl) quizEl.style.display = 'none';
  if (
    tryRelock &&
    !isLocalRespawning() &&
    document.getElementById('overlay')!.classList.contains('hidden')
  ) {
    try {
      canvas.requestPointerLock();
    } catch {
      // Player can click canvas to re-lock cursor
    }
  }
}

function isLocalRespawning(): boolean {
  return gameMode === 'ctf' && localRespawnUntil > Date.now();
}

// Giant Sentinel Titan Last-Prism Death Ray state (18s savable fuel, infinite range)
let beamFuel = SENTINEL_MAX_FUEL;
const BEAM_MAX_FUEL = SENTINEL_MAX_FUEL;
let beamFiring = false;
let beamFocus = 0.0;
let prismSpinAngle = 0.0;
let wasBeamFocused = false;
let beamHitTimer = 0.0;
let beamSyncTimer = 0.0;
let beamCarveTimer = 0.0;
let beamImpactSparkTimer = 0.0;
let sentinelGraceUntil = 0;

// First-person Sentinel prism rig + 6-ray Last Prism volumetric beam
const fpSentinelRig = createFirstPersonSentinelRig(camera);
const fpPrismBeam = createLastPrismBeamRig(scene, true);

function stopSentinelBeam() {
  const wasFiring = beamFiring;
  beamFiring = false;
  beamFocus = 0;
  wasBeamFocused = false;
  fpPrismBeam.hide();
  AudioFX.updateSentinelBeam('local', { active: false, focus: 0, isLocal: true, dt: 0.016 });
  if (wasFiring) {
    room?.send('beam_state', { active: false, focus: 0, ex: 0, ey: 0, ez: 0 });
  }
}

// 3D Skin Preview state
let previewRenderer: THREE.WebGLRenderer | null = null;
let previewScene: THREE.Scene | null = null;
let previewCamera: THREE.PerspectiveCamera | null = null;
let previewRoot: THREE.Object3D | null = null;
let previewMixer: THREE.AnimationMixer | null = null;
let previewIdx = -1;

function setPreviewSkin(idx: number) {
  if (!previewScene || previewIdx === idx) return;
  previewIdx = idx;
  if (previewRoot) {
    previewScene.remove(previewRoot);
    previewRoot = null;
  }
  previewMixer = null;
  const charData = Assets.cloneCharacter(idx);
  if (charData) {
    const m = charData.root;
    m.scale.setScalar(0.95);
    m.position.set(0, -1.55, 0);
    previewRoot = m;
    previewScene.add(m);
    if (charData.animations.length > 0) {
      previewMixer = new THREE.AnimationMixer(m);
      const idleClip =
        charData.animations.find((c) => c.name.toLowerCase().includes('idle')) ||
        charData.animations[0];
      previewMixer.clipAction(idleClip).play();
    }
  }
}

function initSkinPreview() {
  const c = document.getElementById('skin-preview') as HTMLCanvasElement | null;
  if (!c) return;
  previewRenderer = new THREE.WebGLRenderer({ canvas: c, alpha: true, antialias: true });
  previewRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  previewRenderer.setSize(132, 150, false);
  previewScene = new THREE.Scene();
  previewCamera = new THREE.PerspectiveCamera(40, 132 / 150, 0.1, 20);
  previewCamera.position.set(0, 0.25, 3.2);
  previewScene.add(new THREE.HemisphereLight(0xbbeeff, 0x111827, 1.1));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.3);
  keyLight.position.set(2, 3, 3);
  previewScene.add(keyLight);
  setPreviewSkin(selectedAvatar);
}

// ---------------------------------------------------------------------------
// Local Player Physics & Combat State
// ---------------------------------------------------------------------------
const player = {
  pos: new THREE.Vector3(0, -9.5, 7.2),
  vel: new THREE.Vector3(),
  yaw: 0,
  pitch: 0,
  grounded: false,
  coyoteTimer: 0,
  airJumpReady: true,
  jumpHeld: false,
  flashlightOn: false,
  hp: 6,
  maxHp: 6,

  weaponId: 'pulse' as WeaponId,
  specialWeaponId: '' as WeaponId | '',
  weaponSlots: ['pulse', '', ''] as Array<WeaponId | ''>,
  activeSlot: 0,
  ammo: WEAPONS.pulse.magSize,
  ammoBySlot: [WEAPONS.pulse.magSize, -1, -1] as [number, number, number],
  ammoByWeapon: { pulse: WEAPONS.pulse.magSize } as Partial<Record<WeaponId, number>>,
  reloading: false,
  reloadTimer: 0,
  fireCooldown: 0,
  recoil: 0,
  damagePulse: 0,

  overdriveUntil: 0,
  surgeUntil: 0,
  weaponExpiresAt: 0,

  carriedWord: '',
  carriedTheme: '',
  carriedFit: 0,
  carriedColor: '',

  grapple: {
    active: false,
    point: new THREE.Vector3(),
    restLen: 10,
    elapsed: 0,
    seed: 0,
    armRaise: 0,
  },
};

// Camera feel, swing shake, recoil, landing dip & FOV punch
let cameraShakeTrauma = 0;
let aftershockTimer = 0;
let aftershockTrauma = 0;
const shakeSeed = Math.random() * 100;
let recoilPitchOffset = 0;
let recoilYawKick = 0;
let vmRecoilZ = 0;
let vmRecoilPitch = 0;
let landingPitchDip = 0;
let swingRoll = 0;
let fovPunchOffset = 0;
let fovPunchDecay = 20;

let wasGrounded = false;
let peakFallSpeed = 0;
let lastGroundImpactSpeed = 0;
const lastLandingPoint = new THREE.Vector3();
const lastLandingNormal = new THREE.Vector3(0, 1, 0);
let lastLandingColor = 0x9be7ff;
let hasLandingHit = false;

const WEAPON_FEEL: Record<WeaponId, { pitchKickDeg: number; shake: number; physicalImpulse: number }> = {
  sniper:  { pitchKickDeg: 5.6, shake: 1.00, physicalImpulse: 9.8 },
  rail:    { pitchKickDeg: 5.0, shake: 0.95, physicalImpulse: 8.5 },
  scatter: { pitchKickDeg: 3.8, shake: 0.72, physicalImpulse: 6.2 },
  twin:    { pitchKickDeg: 2.2, shake: 0.42, physicalImpulse: 2.6 },
  carbine: { pitchKickDeg: 1.8, shake: 0.34, physicalImpulse: 2.0 },
  pulse:   { pitchKickDeg: 1.4, shake: 0.26, physicalImpulse: 1.4 },
  burst:   { pitchKickDeg: 1.2, shake: 0.24, physicalImpulse: 1.2 },
};

function resetLandingTracking() {
  wasGrounded = false;
  peakFallSpeed = 0;
  lastGroundImpactSpeed = 0;
  hasLandingHit = false;
  landingPitchDip = 0;
}

function addCameraShake(amount: number) {
  cameraShakeTrauma = Math.min(1, cameraShakeTrauma + Math.max(0, amount));
}

function triggerExplosionShake(primaryTrauma: number, delaySec: number, secondaryTrauma: number) {
  addCameraShake(primaryTrauma);
  aftershockTimer = Math.max(0.05, delaySec);
  aftershockTrauma = Math.min(1, Math.max(0, secondaryTrauma));
}

function triggerFovPunch(deltaFov: number, durationSec = 0.25) {
  fovPunchOffset = deltaFov;
  fovPunchDecay = Math.abs(deltaFov) / Math.max(0.08, durationSec);
}

const camFwdScratch = new THREE.Vector3();
const camUpScratch = new THREE.Vector3();
const camRightScratch = new THREE.Vector3();
const grappleNozzleScratch = new THREE.Vector3();
const grappleToHookScratch = new THREE.Vector3();
const grappleTargetQuatScratch = new THREE.Quaternion();
const grappleStowedPos = new THREE.Vector3(-0.42, -0.52, -0.14);
const grappleRaisedPos = new THREE.Vector3(-0.32, -0.22, -0.42);
const grappleLookMatScratch = new THREE.Matrix4();

const keys = new Set<string>();
let keybindSettings = loadKeybindSettings();
let listeningBindAction: KeybindAction | null = null;
let keybindsOpen = false;
let skipNextKbClick = false;
let mouseDownLeft = false;
let pointerLocked = false;
let bannerTimer = 0;
let hitmarkerTimer = 0;
let netSendAccum = 0;

function isActionDown(action: KeybindAction): boolean {
  const code = keybindSettings.binds[action];
  if (keys.has(code)) return true;
  if (action === 'sprint' && code === 'ShiftLeft' && keys.has('ShiftRight')) return true;
  return false;
}

function isTypingInField(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function renderKeybindRows() {
  const sectionsEl = document.getElementById('kb-sections');
  if (!sectionsEl) return;
  sectionsEl.innerHTML = '';

  KEYBIND_GROUPS.forEach((group) => {
    const grpDiv = document.createElement('div');
    grpDiv.className = 'kb-group';

    const titleEl = document.createElement('div');
    titleEl.className = 'kb-group-title';
    titleEl.textContent = group.title;
    grpDiv.appendChild(titleEl);

    const gridEl = document.createElement('div');
    gridEl.className = 'kb-grid';

    group.items.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'kb-row';

      const lbl = document.createElement('span');
      lbl.className = 'kb-label';
      lbl.textContent = item.label;

      const btn = document.createElement('button');
      btn.type = 'button';
      const isListening = listeningBindAction === item.action;
      btn.className = `kb-key-btn${isListening ? ' listening' : ''}`;
      btn.textContent = isListening ? 'PRESS INPUT...' : formatBindCode(keybindSettings.binds[item.action]);
      btn.onclick = (e) => {
        e.stopPropagation();
        listeningBindAction = item.action;
        renderKeybindRows();
      };

      row.appendChild(lbl);
      row.appendChild(btn);
      gridEl.appendChild(row);
    });

    grpDiv.appendChild(gridEl);
    sectionsEl.appendChild(grpDiv);
  });
}

function refreshKeybindUI() {
  const b = keybindSettings.binds;
  const f = (a: KeybindAction) => escapeHtml(formatBindCode(b[a]));

  const summary = document.getElementById('controls-summary');
  if (summary) {
    const swapLabel = keybindSettings.scrollWheelSwap
      ? `SCROLL / ${f('swapWeapon')} / 1-3`
      : `${f('swapWeapon')} / 1-3`;
    summary.innerHTML =
      `<b>${f('moveForward')}/${f('moveLeft')}/${f('moveBack')}/${f('moveRight')}</b> Move · ` +
      `<b>${f('sprint')}</b> Sprint · <b>${f('jump')}</b> Jump<br/>` +
      `<b>${f('fire')}</b> Shoot · <b>${f('grapple')} / ${f('grappleAlt')}</b> Grapple · ` +
      `<b>${f('zoom')}</b> Scope / Zoom (2×)<br/>` +
      `<b>${swapLabel}</b> Swap Weapon · <b>${f('quiz1')}/${f('quiz2')}/${f('quiz3')}/${f('quiz4')}</b> Quiz Choice<br/>` +
      `<b>${f('reload')}</b> Reload · <b>${f('fastFall')}</b> Fast Fall · <b>${f('flashlight')}</b> Flashlight<br/>` +
      `<b>${f('scoreboard')}</b> Leaderboard · <b>ESC</b> Menu`;
  }

  const sbTitle = document.getElementById('sb-title');
  if (sbTitle) {
    sbTitle.textContent = `LIVE LAN STANDINGS [${formatBindCode(b.scoreboard)}]`;
  }

  const shapes = ['▲', '◆', '●', '■'];
  const qActions: KeybindAction[] = ['quiz1', 'quiz2', 'quiz3', 'quiz4'];
  document.querySelectorAll<HTMLButtonElement>('.quiz-btn').forEach((btn, idx) => {
    const shapeEl = btn.querySelector('.q-shape');
    if (shapeEl && qActions[idx]) {
      shapeEl.textContent = `${shapes[idx]} [${formatBindCode(b[qActions[idx]])}]`;
    }
  });

  const scrollBtn = document.getElementById('btn-kb-scroll');
  if (scrollBtn) {
    scrollBtn.textContent = `SCROLL WHEEL SWAP: ${keybindSettings.scrollWheelSwap ? 'ON' : 'OFF'}`;
  }

  renderKeybindRows();
}

function openKeybindsModal() {
  keybindsOpen = true;
  listeningBindAction = null;
  refreshKeybindUI();
  const el = document.getElementById('keybinds-overlay');
  if (el) el.style.display = 'flex';
}

function closeKeybindsModal() {
  keybindsOpen = false;
  listeningBindAction = null;
  const el = document.getElementById('keybinds-overlay');
  if (el) el.style.display = 'none';
}

// ---------------------------------------------------------------------------
// UI Helpers
// ---------------------------------------------------------------------------
function showBanner(msg: string, borderHex = '#00e5ff', duration = 3.2) {
  const el = document.getElementById('banner')!;
  el.textContent = msg;
  el.style.borderColor = borderHex;
  el.classList.add('show');
  bannerTimer = duration;
}

function triggerHitmarker(headshot: boolean) {
  const hm = document.getElementById('hitmarker')!;
  hm.classList.toggle('headshot', headshot);
  hm.classList.add('show');
  hitmarkerTimer = 0.14;
}

function setViewWeapon(weaponId: WeaponId) {
  if (loadedViewWeapon === weaponId) return;
  loadedViewWeapon = weaponId;
  if (viewmodelMesh) {
    gunGroup.remove(viewmodelMesh);
    viewmodelMesh = null;
  }
  const mesh = Assets.cloneModel(weaponId, 0.72);
  if (mesh) {
    gunGroup.position.set(0.34, -0.27, -0.56);
    gunGroup.rotation.set(0, 0, 0);
    const box = new THREE.Box3().setFromObject(mesh);
    const size = new THREE.Vector3();
    box.getSize(size);
    const extraForward = Math.max(0, size.z - 0.42) * 0.55;
    mesh.position.set(0, 0, -extraForward);
    mesh.rotation.set(0, 0, 0);

    if (WEAPONS[weaponId].hasScope) {
      const wDef = WEAPONS[weaponId];
      const scopeGrp = new THREE.Group();
      scopeGrp.position.set(0, box.max.y + 0.025, -0.03);
      const tubeMat = new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        metalness: 0.85,
        roughness: 0.25,
      });
      const accentMat = new THREE.MeshBasicMaterial({ color: wDef.color });
      const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.34, 14), tubeMat);
      tube.rotation.x = Math.PI / 2;
      const bellFront = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.038, 0.08, 14), tubeMat);
      bellFront.rotation.x = Math.PI / 2;
      bellFront.position.z = -0.19;
      const ringFront = new THREE.Mesh(new THREE.TorusGeometry(0.046, 0.006, 8, 20), accentMat);
      ringFront.position.z = -0.23;
      const lensRear = new THREE.Mesh(new THREE.CircleGeometry(0.03, 14), accentMat);
      lensRear.position.z = 0.171;
      const mountF = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.055, 0.03), tubeMat);
      mountF.position.set(0, -0.04, -0.09);
      const mountB = mountF.clone();
      mountB.position.set(0, -0.04, 0.08);
      scopeGrp.add(tube, bellFront, ringFront, lensRear, mountF, mountB);
      mesh.add(scopeGrp);
    }

    viewmodelMesh = mesh;
    gunGroup.add(mesh);
  }
}

function resetLocalLoadout() {
  player.weaponSlots = ['pulse', '', ''];
  player.activeSlot = 0;
  player.weaponId = 'pulse';
  player.specialWeaponId = '';
  player.ammoBySlot = [WEAPONS.pulse.magSize, -1, -1];
  player.ammoByWeapon = { pulse: WEAPONS.pulse.magSize };
  player.ammo = WEAPONS.pulse.magSize;
  player.reloading = false;
  setViewWeapon('pulse');
}

function equipWeaponSlot(slotIdx: number, notifyServer = true) {
  if (isSpectating || isLocalRespawning() || Boolean(activeQuiz)) return;
  if (slotIdx < 0 || slotIdx >= player.weaponSlots.length) return;
  const nextWeapon = player.weaponSlots[slotIdx];
  if (!nextWeapon || !WEAPONS[nextWeapon]) return;
  if (slotIdx === player.activeSlot && player.weaponId === nextWeapon) return;

  player.ammoBySlot[player.activeSlot] = player.ammo;
  player.ammoByWeapon[player.weaponId] = player.ammo;
  player.activeSlot = slotIdx;
  player.weaponId = nextWeapon;
  const saved = player.ammoBySlot[slotIdx];
  player.ammo = saved !== undefined && saved >= 0 ? saved : WEAPONS[nextWeapon].magSize;
  player.ammoBySlot[slotIdx] = player.ammo;
  player.reloading = false;
  setViewWeapon(nextWeapon);
  if (notifyServer) {
    room?.send('switch_weapon', { slotIndex: slotIdx, weaponId: nextWeapon });
  }
}

function spawnTracer(start: THREE.Vector3, end: THREE.Vector3, colorHex: number) {
  const geo = new THREE.BufferGeometry().setFromPoints([start, end]);
  const mat = new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.95 });
  const line = new THREE.Line(geo, mat);
  scene.add(line);
  tracers.push({ line, life: 0.14 });
}

const voxelCubeGeo = new THREE.BoxGeometry(1, 1, 1);
const voxelMatCache = new Map<number, THREE.MeshBasicMaterial>();
function getVoxelMat(colorHex: number): THREE.MeshBasicMaterial {
  let m = voxelMatCache.get(colorHex);
  if (!m) {
    m = new THREE.MeshBasicMaterial({ color: colorHex });
    voxelMatCache.set(colorHex, m);
  }
  return m;
}

const voxelSmokeMatCache = new Map<number, THREE.MeshBasicMaterial>();
function getVoxelSmokeMat(colorHex: number): THREE.MeshBasicMaterial {
  let m = voxelSmokeMatCache.get(colorHex);
  if (!m) {
    m = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    });
    voxelSmokeMatCache.set(colorHex, m);
  }
  return m;
}

function buildConeDir(normal: THREE.Vector3, coneAngleRad: number): THREE.Vector3 {
  const n = normal.lengthSq() > 0.0001 ? normal.clone().normalize() : new THREE.Vector3(0, 1, 0);
  const upRef = Math.abs(n.y) > 0.92 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(n, upRef).normalize();
  const v = new THREE.Vector3().crossVectors(n, u).normalize();
  const phi = Math.random() * Math.PI * 2;
  const theta = Math.random() * coneAngleRad;
  const sinT = Math.sin(theta);
  return n
    .multiplyScalar(Math.cos(theta))
    .addScaledVector(u, Math.cos(phi) * sinT)
    .addScaledVector(v, Math.sin(phi) * sinT)
    .normalize();
}

function spawnVoxelBurst(
  pos: THREE.Vector3,
  normal: THREE.Vector3,
  colorHex: number,
  opts: {
    count?: number;
    speedMin?: number;
    speedMax?: number;
    sizeMin?: number;
    sizeMax?: number;
    lifeMin?: number;
    lifeMax?: number;
    gravity?: number;
    coneAngle?: number;
    rotAccel?: number;
    drag?: number;
    bounce?: boolean;
    spreadRadius?: number;
  } = {}
) {
  const count = opts.count ?? 10;
  const speedMin = opts.speedMin ?? 4;
  const speedMax = opts.speedMax ?? 13;
  const sizeMin = opts.sizeMin ?? 0.08;
  const sizeMax = opts.sizeMax ?? 0.18;
  const lifeMin = opts.lifeMin ?? 0.34;
  const lifeMax = opts.lifeMax ?? 0.65;
  const gravity = opts.gravity ?? 12;
  const cone = opts.coneAngle ?? Math.PI;
  const mat = getVoxelMat(colorHex);
  const spreadR = opts.spreadRadius ?? 0.08;

  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(voxelCubeGeo, mat);
    const sz = sizeMin + Math.random() * (sizeMax - sizeMin);
    m.position.set(
      pos.x + (Math.random() - 0.5) * spreadR * 2,
      pos.y + (Math.random() - 0.5) * spreadR * 2,
      pos.z + (Math.random() - 0.5) * spreadR * 2
    );
    m.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
    m.scale.setScalar(sz);
    scene.add(m);

    const dir = cone >= Math.PI * 0.99
      ? new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize()
      : buildConeDir(normal, cone);
    const speed = speedMin + Math.random() * (speedMax - speedMin);
    const life = lifeMin + Math.random() * (lifeMax - lifeMin);

    particles.push({
      mesh: m,
      vel: dir.multiplyScalar(speed),
      life,
      maxLife: life,
      gravity,
      drag: opts.drag ?? 0,
      bounce: opts.bounce ?? false,
      rotSpeed: 3 + Math.random() * 6,
      rotAccel: opts.rotAccel ?? (4 + Math.random() * 8),
      rotAxis: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(),
      baseScale: sz,
    });
  }
}

function spawnImpactParticles(pos: THREE.Vector3, colorHex: number, count = 8) {
  spawnVoxelBurst(pos, new THREE.Vector3(0, 1, 0), colorHex, {
    count,
    speedMin: 4.5,
    speedMax: 13.5,
    sizeMin: 0.08,
    sizeMax: 0.17,
    lifeMin: 0.32,
    lifeMax: 0.62,
    gravity: 13,
    rotAccel: 8,
  });
}

function spawnSniperSmokeTrail(start: THREE.Vector3, end: THREE.Vector3, colorHex: number) {
  const delta = new THREE.Vector3().subVectors(end, start);
  const dist = delta.length();
  if (dist < 1.5) return;
  const dir = delta.divideScalar(dist);
  const count = Math.max(10, Math.min(42, Math.round(dist / 2.6)));
  const smokeTint = new THREE.Color(0xffffff).lerp(new THREE.Color(colorHex), 0.28).getHex();
  const mat = getVoxelSmokeMat(smokeTint);

  for (let i = 0; i < count; i++) {
    const frac = (i + 0.5) / count;
    const m = new THREE.Mesh(voxelCubeGeo, mat);
    const sz = 0.09 + Math.random() * 0.09;
    m.position.set(
      start.x + dir.x * dist * frac + (Math.random() - 0.5) * 0.16,
      start.y + dir.y * dist * frac + (Math.random() - 0.5) * 0.16,
      start.z + dir.z * dist * frac + (Math.random() - 0.5) * 0.16
    );
    m.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
    m.scale.setScalar(sz);
    scene.add(m);

    const life = 1.25 + Math.random() * 0.5;
    particles.push({
      mesh: m,
      vel: new THREE.Vector3(
        (Math.random() - 0.5) * 0.32,
        0.3 + Math.random() * 0.45,
        (Math.random() - 0.5) * 0.32
      ),
      life,
      maxLife: life,
      gravity: -0.1,
      drag: 1.5,
      rotSpeed: 0.8 + Math.random() * 1.4,
      rotAccel: 1.8,
      rotAxis: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(),
      baseScale: sz,
    });
  }
}

function spawnLandingImpactFx(pos: THREE.Vector3, normal: THREE.Vector3, intensity01: number, colorHex: number) {
  const nrm = normal.lengthSq() > 0.001 ? normal.clone().normalize() : new THREE.Vector3(0, 1, 0);
  const groundPos = pos.clone().addScaledVector(nrm, 0.08);
  const count = Math.round(12 + 20 * intensity01);
  spawnVoxelBurst(groundPos, nrm, colorHex, {
    count,
    speedMin: 4.2 + 4.3 * intensity01,
    speedMax: 7.8 + 7.7 * intensity01,
    sizeMin: 0.08,
    sizeMax: 0.18 + 0.1 * intensity01,
    lifeMin: 0.48,
    lifeMax: 0.92,
    gravity: 11,
    coneAngle: 1.25,
    rotAccel: 10,
    spreadRadius: 0.42,
  });
  spawnShockwaveRing(groundPos, nrm, colorHex, 3.2 + 8.3 * intensity01, 0.28 + 0.18 * intensity01);
}

function spawnDoubleJumpFx(pos: THREE.Vector3, colorHex: number) {
  spawnVoxelBurst(pos, new THREE.Vector3(0, -1, 0), colorHex, {
    count: 16,
    speedMin: 4.0,
    speedMax: 10.5,
    sizeMin: 0.08,
    sizeMax: 0.17,
    lifeMin: 0.34,
    lifeMax: 0.56,
    gravity: 3.5,
    coneAngle: 0.78,
    rotAccel: 9,
    spreadRadius: 0.25,
  });
  spawnShockwaveRing(pos, new THREE.Vector3(0, 1, 0), colorHex, 2.6, 0.28);
}

function spawnHeadshotStarburst(pos: THREE.Vector3) {
  spawnVoxelBurst(pos, new THREE.Vector3(0, 1, 0), 0xffdc34, {
    count: 16,
    speedMin: 6.5,
    speedMax: 16.0,
    sizeMin: 0.11,
    sizeMax: 0.21,
    lifeMin: 0.22,
    lifeMax: 0.44,
    gravity: 4.5,
    rotAccel: 14,
  });
  spawnShockwaveRing(pos, new THREE.Vector3(0, 1, 0), 0xffdc34, 2.2, 0.22);
}

function spawnPlayerKillShatter(pos: THREE.Vector3, colorHexStr: string) {
  const col = parseInt(colorHexStr.replace('#', ''), 16) || 0x00e5ff;
  spawnVoxelBurst(pos, new THREE.Vector3(0, 1, 0), col, {
    count: 26,
    speedMin: 5.5,
    speedMax: 14.5,
    sizeMin: 0.16,
    sizeMax: 0.32,
    lifeMin: 1.0,
    lifeMax: 1.85,
    gravity: 16,
    rotAccel: 12,
    bounce: true,
    spreadRadius: 0.42,
  });
  spawnShockwaveRing(pos, new THREE.Vector3(0, 1, 0), col, 4.4, 0.38);
}

const carveChunkGeo = new THREE.BoxGeometry(1, 1, 1);
const asteroidChunkMats = new Map<
  number,
  { rock: THREE.MeshStandardMaterial; vein: THREE.MeshStandardMaterial }
>();

function getAsteroidChunkMaterials(astColorNum: number) {
  let entry = asteroidChunkMats.get(astColorNum);
  if (entry) return entry;

  const rockBase = new THREE.Color(0x111622);
  const accent = new THREE.Color(astColorNum);
  const rock = new THREE.MeshStandardMaterial({
    color: rockBase.clone().lerp(accent, 0.3),
    emissive: accent.clone().multiplyScalar(0.45),
    roughness: 0.42,
    metalness: 0.25,
  });
  const vein = new THREE.MeshStandardMaterial({
    color: rockBase.clone().lerp(accent, 0.78),
    emissive: accent.clone().multiplyScalar(1.85),
    roughness: 0.22,
    metalness: 0.55,
  });
  entry = { rock, vein };
  asteroidChunkMats.set(astColorNum, entry);
  return entry;
}

function spawnShockwaveRing(
  pos: THREE.Vector3,
  normal: THREE.Vector3,
  colorHex: number,
  maxRadius: number,
  duration = 0.32
) {
  const nrm = normal.lengthSq() > 0.001 ? normal.clone().normalize() : new THREE.Vector3(0, 1, 0);
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(1.0, 0.14, 8, 32),
    new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
    })
  );
  ring.position.copy(pos).addScaledVector(nrm, 0.15);
  ring.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), nrm);
  scene.add(ring);

  const flash = new THREE.Mesh(
    new THREE.SphereGeometry(0.65, 10, 10),
    new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.75,
      blending: THREE.AdditiveBlending,
    })
  );
  flash.position.copy(pos).addScaledVector(nrm, 0.25);
  scene.add(flash);

  const baseIntensity = 16;
  const light = new THREE.PointLight(colorHex, baseIntensity, 24);
  light.position.copy(pos).addScaledVector(nrm, 0.6);
  scene.add(light);

  depositExplosions.push({
    ring,
    flash,
    light,
    baseIntensity,
    age: 0,
    duration,
    maxRadius,
  });
}

function spawnSentinelFocusExplosion(pos: THREE.Vector3, dir: THREE.Vector3) {
  const axisDir = dir.lengthSq() > 0.001 ? dir.clone().normalize() : new THREE.Vector3(0, 0, -1);
  const rainbowHex = new THREE.Color().setHSL((performance.now() * 0.001 * 1.15) % 1, 0.85, 0.6).getHex();
  spawnShockwaveRing(pos, axisDir, 0xffffff, 11.5, 0.42);
  spawnShockwaveRing(pos, axisDir, rainbowHex, 16.5, 0.56);
  spawnShockwaveRing(pos, new THREE.Vector3(0, 1, 0), 0xffdc70, 13.0, 0.48);
  spawnImpactParticles(pos, 0xffffff, 22);
  spawnImpactParticles(pos, rainbowHex, 28);
  spawnImpactParticles(pos, 0xffab00, 14);
}

function spawnAsteroidCarveChunks(
  pos: THREE.Vector3,
  normal: THREE.Vector3,
  astColorNum: number,
  radius: number
) {
  const mats = getAsteroidChunkMaterials(astColorNum);
  const nrm = normal.lengthSq() > 0.001 ? normal.clone().normalize() : new THREE.Vector3(0, 1, 0);
  const radiusScale = Math.max(0.7, Math.min(1.6, radius / 3.2));

  for (let i = 0; i < 18; i++) {
    const scaleVec = new THREE.Vector3(
      (0.75 + Math.random() * 0.6) * (0.55 + Math.random() * 1.1) * radiusScale,
      (0.65 + Math.random() * 0.6) * (0.55 + Math.random() * 1.1) * radiusScale,
      (0.75 + Math.random() * 0.6) * (0.55 + Math.random() * 1.1) * radiusScale
    );
    const m = new THREE.Mesh(carveChunkGeo, i % 10 < 3 ? mats.vein : mats.rock);
    m.position
      .copy(pos)
      .addScaledVector(nrm, 0.35)
      .add(
        new THREE.Vector3(
          (Math.random() - 0.5) * radius * 0.9,
          (Math.random() - 0.5) * radius * 0.9,
          (Math.random() - 0.5) * radius * 0.9
        )
      );
    m.rotation.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28);
    m.scale.copy(scaleVec);
    scene.add(m);

    const life = 1.25 + Math.random() * 0.9;
    const outSpeed = 7 + Math.random() * 10;
    const randVel = new THREE.Vector3(
      Math.random() - 0.5,
      Math.random() - 0.5,
      Math.random() - 0.5
    )
      .normalize()
      .multiplyScalar(5 + Math.random() * 8);

    particles.push({
      mesh: m,
      vel: nrm.clone().multiplyScalar(outSpeed).add(randVel),
      life,
      maxLife: life,
      gravity: 5.5,
      rotSpeed: 4 + Math.random() * 6,
      rotAxis: new THREE.Vector3(
        Math.random() - 0.5,
        Math.random() - 0.5,
        Math.random() - 0.5
      ).normalize(),
      scaleVec,
    });
  }

  spawnImpactParticles(pos.clone().addScaledVector(nrm, 0.25), astColorNum, 10);
  spawnShockwaveRing(pos, nrm, astColorNum, radius * 1.45, 0.28);
}

const depositCoinGeo = new THREE.OctahedronGeometry(0.28, 0);
const depositSparkGeo = new THREE.BoxGeometry(0.18, 0.18, 0.18);
const depositGoldMat = new THREE.MeshBasicMaterial({ color: 0xffab00 });
const depositMintMat = new THREE.MeshBasicMaterial({ color: 0x00ffaa });
const depositCyanMat = new THREE.MeshBasicMaterial({ color: 0x00e5ff });

function spawnDepositExplosion(pos: THREE.Vector3, count: number, points: number, colorHex: string) {
  const burstCount = Math.min(72, 26 + count * 10);
  const mats = [depositGoldMat, depositGoldMat, depositMintMat, depositCyanMat];
  const baseSpeed = 10 + Math.min(10, count * 1.4);

  for (let i = 0; i < burstCount; i++) {
    const isCoin = i % 2 === 0;
    const m = new THREE.Mesh(isCoin ? depositCoinGeo : depositSparkGeo, mats[i % mats.length]);
    m.position.copy(pos).add(new THREE.Vector3(0, 0.35, 0));
    scene.add(m);

    const ang = Math.random() * Math.PI * 2;
    const elev = (Math.random() - 0.15) * Math.PI * 0.65;
    const speed = baseSpeed + Math.random() * 14;
    const life = 0.65 + Math.random() * 0.6;
    particles.push({
      mesh: m,
      vel: new THREE.Vector3(
        Math.cos(ang) * Math.cos(elev) * speed,
        Math.max(4, Math.sin(elev) * speed + 7),
        Math.sin(ang) * Math.cos(elev) * speed
      ),
      life,
      maxLife: life,
      gravity: 8,
      rotSpeed: (Math.random() > 0.5 ? 1 : -1) * (6 + Math.random() * 8),
    });
  }

  const accentNum = parseInt(colorHex.replace('#', ''), 16) || 0x00e5ff;
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(1.0, 0.18, 10, 40),
    new THREE.MeshBasicMaterial({
      color: 0xffab00,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
    })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.set(pos.x, pos.y + 0.3, pos.z);
  scene.add(ring);

  const flash = new THREE.Mesh(
    new THREE.SphereGeometry(1.0, 14, 14),
    new THREE.MeshBasicMaterial({
      color: accentNum,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
    })
  );
  flash.position.set(pos.x, pos.y + 0.6, pos.z);
  scene.add(flash);

  const baseIntensity = Math.min(28, 14 + count * 3);
  const light = new THREE.PointLight(0xffab00, baseIntensity, 45);
  light.position.set(pos.x, pos.y + 1.0, pos.z);
  scene.add(light);

  depositExplosions.push({
    ring,
    flash,
    light,
    baseIntensity,
    age: 0,
    duration: 0.72 + Math.min(0.35, count * 0.05),
    maxRadius: 11 + Math.min(9, count * 1.6),
  });

  spawnDamagePopup(pos.clone().add(new THREE.Vector3(0, 2.0, 0)), `+${points} PTS (${count} SEALED!)`, '#ffab00');
}

// ---------------------------------------------------------------------------
// World Building (Deterministic from seed)
// ---------------------------------------------------------------------------
function clearWorldGroup() {
  while (worldGroup.children.length > 0) {
    const obj = worldGroup.children[0];
    worldGroup.remove(obj);
  }
  asteroids = [];
  animatedProps = [];
  crystalMeshes = [];
  tokenVisuals.clear();
  pickupVisuals.clear();
  droneVisuals.clear();
  practiceTarget = null;
  captureRingMesh = null;
}

function buildArenaFromSeed(seed: number) {
  currentSeed = seed;
  clearWorldGroup();
  const data = generateWorldData(seed);
  asteroids = data.asteroids.map((a) => {
    const geo = buildMarchingCubesGeometry(a.field, a.N, a.voxelSize, a.center);
    const mat = createTronAsteroidMaterial(a.color, a.center, a.outerRadius);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData = { isAsteroid: true, asteroidId: a.id };
    worldGroup.add(mesh);
    return { ...a, mesh };
  });

  const fixtures = buildAtriumFixtures(worldGroup, asteroids, animatedProps);
  captureRingMesh = fixtures.captureRingMesh;
  practiceTarget = fixtures.practiceTarget;

  crystalMeshes = buildEnvironmentalDetails(worldGroup, asteroids, animatedProps, seed);
}

function applyAsteroidCarve(
  astIndex: number,
  x: number,
  y: number,
  z: number,
  r: number,
  spawnFx: boolean,
  normal?: THREE.Vector3
) {
  const ast = asteroids[astIndex];
  if (!ast || ast.isCenter) return;
  if (carveAsteroidSphere(ast, x, y, z, r)) {
    const newGeo = buildMarchingCubesGeometry(ast.field, ast.N, ast.voxelSize, ast.center);
    ast.mesh.geometry.dispose();
    ast.mesh.geometry = newGeo;
    if (spawnFx) {
      const fxPos = new THREE.Vector3(x, y, z);
      const fallbackNrm = fxPos.clone().sub(new THREE.Vector3(ast.center.x, ast.center.y, ast.center.z)).normalize();
      const fxNormal = normal && normal.lengthSq() > 0.001 ? normal : fallbackNrm;
      spawnAsteroidCarveChunks(fxPos, fxNormal, ast.color, r);
    }
  }
}

function startGauntletMode() {
  gameMode = 'gauntlet';
  clearWorldGroup();
  const course = buildGauntletCourse(worldGroup);
  asteroids = course.gauntletAsteroids;
  gauntletState = {
    started: false,
    finished: false,
    timer: 0,
    bestTime: gauntletState.bestTime,
    targetsHit: 0,
    totalTargets: course.targets.length,
    platforms: course.platforms,
    grappleMeshes: course.grappleMeshes,
    targets: course.targets,
    startZ: course.startZ,
    finishZ: course.finishZ,
  };
  player.pos.set(0, 2.5, 4);
  player.vel.set(0, 0, 0);
  player.yaw = 0;
  player.pitch = 0;
  stopGrapple();
  resetLandingTracking();
  document.getElementById('gauntlet-hud')!.classList.add('show');
  showBanner('GAUNTLET // CLEAR 3 ASTEROIDS + 5 TARGETS!', '#ffab00', 4.0);
}

// ---------------------------------------------------------------------------
// Grapple & Combat
// ---------------------------------------------------------------------------
function getForwardVector(): THREE.Vector3 {
  const dir = new THREE.Vector3(0, 0, -1);
  dir.applyEuler(new THREE.Euler(player.pitch, player.yaw, 0, 'YXZ'));
  return dir;
}

function tryStartGrapple() {
  if (isSpectating || isLocalRespawning() || Boolean(activeQuiz) || player.grapple.active) return;
  const fwd = getForwardVector();
  const raycaster = new THREE.Raycaster(player.pos, fwd, 1.5, 120);
  raycaster.camera = camera;

  const targets: THREE.Object3D[] =
    gameMode === 'gauntlet'
      ? worldGroup.children.filter((c) => !(c instanceof THREE.Sprite))
      : asteroids.map((a) => a.mesh);

  const hits = raycaster.intersectObjects(targets, true);
  if (hits.length > 0) {
    player.grapple.active = true;
    player.grapple.point.copy(hits[0].point);
    player.grapple.restLen = Math.max(3.5, player.pos.distanceTo(hits[0].point) * 0.78);
    player.grapple.elapsed = 0;
    player.grapple.seed = Math.random() * 100;
    addCameraShake(0.26);
    AudioFX.grappleAt(hits[0].point);
    const hitNrm = hits[0].face
      ? hits[0].face.normal.clone().transformDirection(hits[0].object.matrixWorld).normalize()
      : fwd.clone().negate();
    if (hitNrm.dot(fwd) > 0) hitNrm.negate();
    spawnVoxelBurst(hits[0].point, hitNrm, 0x00e5ff, {
      count: 14,
      speedMin: 4,
      speedMax: 12,
      sizeMin: 0.06,
      sizeMax: 0.14,
      lifeMin: 0.28,
      lifeMax: 0.5,
      gravity: 7,
      coneAngle: 1.05,
      rotAccel: 10,
    });
    return;
  }

  // Aim-assist snap to Gauntlet grapple cubes so high-speed mid-air grapples feel crisp
  if (gameMode === 'gauntlet') {
    let bestCube: THREE.Object3D | null = null;
    let bestDot = 0.94;
    for (const cube of gauntletState.grappleMeshes) {
      const toCube = cube.position.clone().sub(player.pos);
      const dist = toCube.length();
      if (dist < 2 || dist > 120) continue;
      const dot = toCube.divideScalar(dist).dot(fwd);
      if (dot > bestDot) {
        bestDot = dot;
        bestCube = cube;
      }
    }
    if (bestCube) {
      player.grapple.active = true;
      player.grapple.point.copy(bestCube.position);
      player.grapple.restLen = Math.max(3.5, player.pos.distanceTo(bestCube.position) * 0.78);
      player.grapple.elapsed = 0;
      player.grapple.seed = Math.random() * 100;
      addCameraShake(0.26);
      AudioFX.grappleAt(bestCube.position);
      const snapNrm = player.pos.clone().sub(bestCube.position).normalize();
      spawnVoxelBurst(bestCube.position, snapNrm, 0xffab00, {
        count: 14,
        speedMin: 4,
        speedMax: 12,
        sizeMin: 0.06,
        sizeMax: 0.14,
        lifeMin: 0.28,
        lifeMax: 0.5,
        gravity: 7,
        coneAngle: 1.05,
        rotAccel: 10,
      });
    }
  }
}

function stopGrapple() {
  player.grapple.active = false;
  localWhipRope.setVisible(false);
}

function fireWeapon() {
  if (isSpectating || isLocalRespawning() || Boolean(activeQuiz) || player.reloading || player.fireCooldown > 0) return;
  const w = WEAPONS[player.weaponId];
  if (player.ammo <= 0) {
    startReload();
    return;
  }

  player.ammo--;
  player.ammoBySlot[player.activeSlot] = player.ammo;
  const isOverdrive = Date.now() < player.overdriveUntil;
  player.fireCooldown = w.fireRate * (isOverdrive ? 0.5 : 1.0);
  player.recoil = 1.0;
  muzzleFlashTimer = 0.055;
  (muzzleFlashMesh.material as THREE.MeshBasicMaterial).color.setHex(w.tracerColor);
  muzzleFlashMesh.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
  muzzleFlashMesh.visible = true;
  muzzleFlashLight.color.setHex(w.tracerColor);
  muzzleFlashLight.intensity = 2.8;
  AudioFX.shoot(w.id);

  const origin = player.pos.clone();
  const baseDir = getForwardVector();
  const muzzlePos = new THREE.Vector3(0.3, -0.22, -0.8).applyMatrix4(camera.matrixWorld);
  const feel = WEAPON_FEEL[w.id];
  recoilPitchOffset = Math.min(THREE.MathUtils.degToRad(14), recoilPitchOffset + THREE.MathUtils.degToRad(feel.pitchKickDeg));
  recoilYawKick += (Math.random() * 0.7 - 0.35) * THREE.MathUtils.degToRad(feel.pitchKickDeg);
  addCameraShake(feel.shake);
  vmRecoilZ = Math.min(0.19, Math.max(0.035, 0.035 + feel.shake * 0.14));
  vmRecoilPitch = THREE.MathUtils.degToRad(Math.min(24, Math.max(3.5, 3.5 + feel.pitchKickDeg * 3.2)));
  if (feel.physicalImpulse > 0) {
    const groundScale = player.grounded ? 0.38 : 1.0;
    player.vel.addScaledVector(baseDir, -feel.physicalImpulse * groundScale);
    if (player.vel.length() > 62) player.vel.setLength(62);
  }
  const heavyTrail = Boolean(w.hasScope || w.id === 'sniper' || w.id === 'rail');

  // Collect raycast targets
  const castTargets: THREE.Object3D[] = [];
  if (gameMode === 'ctf') {
    asteroids.forEach((a) => castTargets.push(a.mesh));
    crystalMeshes.forEach((c) => {
      if (c.visible) castTargets.push(c);
    });
    tokenVisuals.forEach((tv) => castTargets.push(tv.hitbox));
    droneVisuals.forEach((dv) => {
      if (dv.group.visible) castTargets.push(dv.headHitbox, dv.bodyHitbox);
    });
    remotePlayers.forEach((rp) => {
      if (!rp.group.visible) return;
      rp.group.updateMatrixWorld(true);
      if (rp.sentinelHitbox.visible) castTargets.push(rp.sentinelHitbox);
      else castTargets.push(rp.headHitbox, rp.bodyHitbox);
    });
    if (practiceTarget) castTargets.push(practiceTarget.headHitbox, practiceTarget.bodyHitbox);
  } else {
    gauntletState.targets.forEach((gt) => {
      if (!gt.hit) castTargets.push(gt.headHitbox, gt.bodyHitbox);
    });
  }

  const camRight = w.id === 'twin' ? new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion) : null;

  for (let p = 0; p < w.pellets; p++) {
    const dir = baseDir.clone();
    let tracerStart = muzzlePos;
    if (camRight) {
      const side = p === 0 ? -1 : 1;
      dir.addScaledVector(camRight, side * 0.0028);
      dir.x += (Math.random() - 0.5) * w.spread;
      dir.y += (Math.random() - 0.5) * w.spread;
      dir.z += (Math.random() - 0.5) * w.spread;
      tracerStart = muzzlePos.clone().addScaledVector(camRight, side * 0.12);
    } else {
      dir.x += (Math.random() - 0.5) * w.spread * 2;
      dir.y += (Math.random() - 0.5) * w.spread * 2;
      dir.z += (Math.random() - 0.5) * w.spread * 2;
    }
    dir.normalize();

    const rc = new THREE.Raycaster(origin, dir, 0.05, 260);
    const hits = rc.intersectObjects(castTargets, false);
    const firstHit = hits[0];
    let hit = firstHit;
    if (firstHit && !firstHit.object.userData?.isRemotePlayer && !firstHit.object.userData?.isAsteroid) {
      const wallHit = hits.find((h) => Boolean(h.object.userData?.isAsteroid));
      const wallDist = wallHit ? wallHit.distance : Infinity;
      const playerHit = hits.find((h) => Boolean(h.object.userData?.isRemotePlayer) && h.distance < wallDist);
      if (playerHit) hit = playerHit;
    }
    const endPt = hit ? hit.point : origin.clone().addScaledVector(dir, 140);

    spawnTracer(tracerStart, endPt, w.tracerColor);
    if (heavyTrail) {
      spawnSniperSmokeTrail(tracerStart, endPt, w.tracerColor);
    }
    room?.send('fire_fx', {
      sx: tracerStart.x, sy: tracerStart.y, sz: tracerStart.z,
      ex: endPt.x, ey: endPt.y, ez: endPt.z,
      color: w.tracerColor,
      weaponId: w.id,
      heavyTrail,
    });

    if (hit) {
      const hitObj = hit.object;
      const ud = hitObj.userData;
      spawnImpactParticles(endPt, w.tracerColor, 6);

      if (ud.isRemotePlayer && ud.playerId) {
        const isHead = Boolean(ud.isHead);
        const dmg = w.damage * (isHead ? w.headshotMult : 1);
        triggerHitmarker(isHead);
        AudioFX.hit(isHead);
        if (isHead) spawnHeadshotStarburst(endPt);
        spawnDamagePopup(endPt, isHead ? `CRIT -${dmg}` : `-${dmg}`, isHead ? '#ff2a85' : '#ffffff');
        room?.send('tag_player', {
          targetId: ud.playerId,
          dmg,
          headshot: isHead,
          dirX: dir.x,
          dirY: dir.y,
          dirZ: dir.z,
        });
      } else if (ud.isToken && ud.tokenId) {
        const tokState = room?.state.tokens.get(ud.tokenId as string);
        const willBreak = !tokState || tokState.hp <= w.damage + 0.001;
        triggerHitmarker(willBreak);
        if (willBreak) {
          AudioFX.crystalBreakAt(endPt);
          const tokCol = tokState ? parseInt(tokState.colorHex.replace('#', ''), 16) || 0x00e5ff : 0x00e5ff;
          spawnVoxelBurst(endPt, new THREE.Vector3(0, 1, 0), tokCol, {
            count: 18,
            speedMin: 5,
            speedMax: 15,
            sizeMin: 0.1,
            sizeMax: 0.22,
            lifeMin: 0.45,
            lifeMax: 0.85,
            gravity: 12,
            rotAccel: 14,
          });
        } else {
          AudioFX.crystalHitAt(endPt);
        }
        room?.send('damage_token', { tokenId: ud.tokenId, dmg: w.damage });
      } else if (ud.isDrone && ud.droneId) {
        const isHead = Boolean(ud.isHead);
        const dmg = w.damage * (isHead ? 2 : 1);
        triggerHitmarker(isHead);
        AudioFX.hit(isHead);
        spawnDamagePopup(endPt, isHead ? `CRIT -${dmg}` : `-${dmg}`, isHead ? '#ff2a85' : '#ffab00');
        room?.send('damage_drone', { droneId: ud.droneId, dmg });
      } else if (ud.isCrystal) {
        hitObj.visible = false;
        triggerHitmarker(false);
        AudioFX.crystalBreakAt(endPt);
        spawnVoxelBurst(endPt, new THREE.Vector3(0, 1, 0), (ud.colorNum as number) || 0x00e5ff, {
          count: 16,
          speedMin: 5,
          speedMax: 14,
          sizeMin: 0.09,
          sizeMax: 0.2,
          lifeMin: 0.4,
          lifeMax: 0.78,
          gravity: 12,
          rotAccel: 14,
        });
      } else if (ud.isPracticeTarget && practiceTarget) {
        const isHead = Boolean(ud.isHead);
        const dmg = w.damage * (isHead ? w.headshotMult : 1);
        triggerHitmarker(isHead);
        AudioFX.hit(isHead);
        spawnDamagePopup(endPt, isHead ? `CRIT -${dmg}` : `-${dmg}`, isHead ? '#ff2a85' : '#00e5ff');
        practiceTarget.hitFlash = 0.25;
      } else if (ud.isGauntletTarget && typeof ud.idx === 'number') {
        const gt = gauntletState.targets[ud.idx];
        if (gt && !gt.hit) {
          gt.hit = true;
          gt.group.visible = false;
          gauntletState.targetsHit++;
          triggerHitmarker(Boolean(ud.isHead));
          AudioFX.hit(true);
          spawnDamagePopup(endPt, 'TARGET!', '#c6ff00');
        }
      }
    }
  }

  if (player.ammo <= 0) startReload();
}

function startReload() {
  if (player.reloading || isSpectating || isLocalRespawning() || Boolean(activeQuiz)) return;
  const w = WEAPONS[player.weaponId];
  if (player.ammo >= w.magSize) return;
  player.reloading = true;
  player.reloadTimer = w.reloadTime;
  AudioFX.reload();
}

// ---------------------------------------------------------------------------
// Physics Step (Karlson Grapple + Marching Cubes Collision)
// ---------------------------------------------------------------------------
function stepPhysics(dt: number) {
  const isSurge = Date.now() < player.surgeUntil;
  const moveDir = new THREE.Vector3();
  const fwd = new THREE.Vector3(-Math.sin(player.yaw), 0, -Math.cos(player.yaw));
  const right = new THREE.Vector3(Math.cos(player.yaw), 0, -Math.sin(player.yaw));

  if (isActionDown('moveForward')) moveDir.add(fwd);
  if (isActionDown('moveBack')) moveDir.sub(fwd);
  if (isActionDown('moveRight')) moveDir.add(right);
  if (isActionDown('moveLeft')) moveDir.sub(right);
  if (moveDir.lengthSq() > 0) moveDir.normalize();

  const sprinting = isActionDown('sprint');
  const maxSpeed = (sprinting ? 23.0 : 15.5) * (isSurge ? 1.25 : 1.0);
  const accel = player.grounded ? 95.0 : 42.0;

  if (moveDir.lengthSq() > 0) {
    const wishVel = moveDir.clone().multiplyScalar(maxSpeed);
    const curHoriz = new THREE.Vector3(player.vel.x, 0, player.vel.z);
    const diff = wishVel.sub(curHoriz);
    const step = Math.min(diff.length(), accel * dt);
    if (diff.lengthSq() > 0.0001) {
      diff.normalize().multiplyScalar(step);
      player.vel.x += diff.x;
      player.vel.z += diff.z;
    }
  } else if (player.grounded) {
    const damp = Math.max(0, 1 - 10 * dt);
    player.vel.x *= damp;
    player.vel.z *= damp;
  }

  // Gravity & Fast Fall
  const fastFall = isActionDown('fastFall');
  player.vel.y -= (fastFall ? 52.0 : 28.0) * dt;

  // Coyote Jump + Double Jump (recharged on landing)
  if (player.grounded) {
    player.coyoteTimer = 0.14;
    player.airJumpReady = true;
  } else {
    player.coyoteTimer = Math.max(0, player.coyoteTimer - dt);
    peakFallSpeed = Math.max(peakFallSpeed, Math.max(0, -player.vel.y));
  }

  const jumpDown = isActionDown('jump');
  if (jumpDown && !player.jumpHeld) {
    if (player.coyoteTimer > 0) {
      player.vel.y = 14.5;
      player.grounded = false;
      player.coyoteTimer = 0;
      AudioFX.jump();
    } else if (player.airJumpReady) {
      player.vel.y = 14.0;
      player.airJumpReady = false;
      const feetPos = new THREE.Vector3(player.pos.x, player.pos.y - 1.4, player.pos.z);
      AudioFX.doubleJumpAt(feetPos, true);
      spawnDoubleJumpFx(feetPos, 0x00e5ff);
      room?.send('double_jump_fx', { x: feetPos.x, y: feetPos.y, z: feetPos.z });
    }
  }
  player.jumpHeld = jumpDown;

  // SpringJoint Grapple
  if (player.grapple.active) {
    const toPt = player.grapple.point.clone().sub(player.pos);
    const dist = toPt.length();
    if (dist > 0.5) {
      const dir = toPt.divideScalar(dist);
      const pullStrength = (isSurge ? 68.0 : 46.0) + Math.max(0, dist - player.grapple.restLen) * 3.2;
      player.vel.addScaledVector(dir, pullStrength * dt);
      player.vel.y += 11.0 * dt;
    }
  }

  // Clamp max velocity
  if (player.vel.length() > 62) {
    player.vel.setLength(62);
  }

  // Sub-stepped integration + collision
  const subSteps = 3;
  const subDt = dt / subSteps;
  lastGroundImpactSpeed = 0;
  hasLandingHit = false;
  player.grounded = false;

  for (let s = 0; s < subSteps; s++) {
    player.pos.addScaledVector(player.vel, subDt);

    if (gameMode === 'gauntlet') {
      for (const p of gauntletState.platforms) {
        if (
          player.pos.x > p.minX - 0.55 && player.pos.x < p.maxX + 0.55 &&
          player.pos.z > p.minZ - 0.55 && player.pos.z < p.maxZ + 0.55
        ) {
          const footY = player.pos.y - 1.5;
          if (footY <= p.maxY + 0.1 && player.pos.y >= p.minY - 0.4 && player.vel.y <= 0) {
            if (footY > p.maxY - 1.2) {
              if (-player.vel.y > 1) {
                lastGroundImpactSpeed = Math.max(lastGroundImpactSpeed, -player.vel.y);
                lastLandingPoint.set(player.pos.x, p.maxY + 0.05, player.pos.z);
                lastLandingNormal.set(0, 1, 0);
                lastLandingColor = 0x9be7ff;
                hasLandingHit = true;
              }
              player.pos.y = p.maxY + 1.5;
              player.vel.y = 0;
              player.grounded = true;
            }
          }
        }
      }
    }
    // Marching Cubes asteroid collision (both CTF and 3-asteroid Gauntlet)
    const checks = [
      { dy: -1.45, r: 0.45, isFoot: true },
      { dy: -0.35, r: 0.6, isFoot: false },
      { dy: 0.45, r: 0.55, isFoot: false },
    ];
    for (const c of checks) {
      const sample = sampleWorldField(asteroids, player.pos.x, player.pos.y + c.dy, player.pos.z);
      if (sample.val > -c.r && sample.asteroid) {
        const n = sampleWorldNormal(sample.asteroid, player.pos.x, player.pos.y + c.dy, player.pos.z);
        const nVec = new THREE.Vector3(n.x, n.y, n.z);
        const push = sample.val + c.r;
        player.pos.addScaledVector(nVec, push);
        const vn = player.vel.dot(nVec);
        if (c.isFoot && nVec.y > 0.45 && vn < -1) {
          lastGroundImpactSpeed = Math.max(lastGroundImpactSpeed, -vn);
          lastLandingPoint.set(player.pos.x, player.pos.y + c.dy - c.r, player.pos.z);
          lastLandingNormal.copy(nVec);
          lastLandingColor = new THREE.Color(sample.asteroid.color).lerp(new THREE.Color(0xffffff), 0.42).getHex();
          hasLandingHit = true;
        }
        if (vn < 0) {
          player.vel.addScaledVector(nVec, -vn);
        }
        if (c.isFoot && nVec.y > 0.45) {
          player.grounded = true;
        }
      }
    }
  }

  // Velocity-scaled landing shockwave, camera shake, 3D explosion-derived SFX & server knockback
  if (!wasGrounded && player.grounded) {
    const impactSpeed = Math.max(peakFallSpeed, lastGroundImpactSpeed);
    if (impactSpeed >= 15.5) {
      const intensity = Math.max(0, Math.min(1, (impactSpeed - 15.5) / (38 - 15.5)));
      const speed01 = Math.max(0, Math.min(1, (impactSpeed - 15.5) / (52 - 15.5)));
      addCameraShake(0.24 + 0.48 * intensity);
      landingPitchDip = Math.max(landingPitchDip, THREE.MathUtils.degToRad(1.8 + 3.4 * intensity));
      if (intensity >= 0.45) {
        triggerFovPunch(4 + 4 * intensity, 0.25);
        player.recoil = Math.max(player.recoil, 0.35);
      }

      const landPos = hasLandingHit
        ? lastLandingPoint.clone()
        : new THREE.Vector3(player.pos.x, player.pos.y - 1.45, player.pos.z);
      const landNormal = hasLandingHit ? lastLandingNormal.clone() : new THREE.Vector3(0, 1, 0);
      const landColor = hasLandingHit ? lastLandingColor : 0xbce6ff;

      spawnLandingImpactFx(landPos, landNormal, intensity, landColor);
      AudioFX.landAt(landPos, intensity, speed01, true);
      if (gameMode === 'ctf' && room) {
        room.send('landing_impact', {
          x: landPos.x,
          y: landPos.y,
          z: landPos.z,
          nx: landNormal.x,
          ny: landNormal.y,
          nz: landNormal.z,
          speed: impactSpeed,
          color: landColor,
        });
      }
    }
    peakFallSpeed = 0;
    lastGroundImpactSpeed = 0;
    hasLandingHit = false;
  } else if (player.grounded) {
    peakFallSpeed = 0;
  }
  wasGrounded = player.grounded;

  // Void Fall Recovery (returns carried token to spawn + 5s respawn cooldown on random asteroid)
  if (player.pos.y < -82 || player.pos.length() > 310) {
    if (gameMode === 'gauntlet') {
      player.pos.set(0, 2.5, 4);
      player.vel.set(0, 0, 0);
      stopGrapple();
      resetLandingTracking();
      player.damagePulse = 1.0;
      AudioFX.damage();
      showBanner('VOID DRIFT — RETURNED TO START', '#ff2a85', 2.6);
    } else if (!isLocalRespawning()) {
      localRespawnUntil = Date.now() + 5000;
      localRespawnReason = 'VOID DRIFT — UNBANKED TOKENS LOST';
      localRespawnTarget = 'MAIN ASTEROID (ATRIUM)';
      localRespawnIsRoundEnd = false;
      isSpectating = false;
      stopSentinelBeam();
      closeQuizModal(false);
      localWalletTokens = 0;
      zoomAmount = 0;
      gunGroup.visible = false;
      room?.send('void_death');
      player.vel.set(0, 0, 0);
      stopGrapple();
      resetLandingTracking();
      player.damagePulse = 1.0;
      AudioFX.death();
      player.carriedWord = '';
      player.carriedTheme = '';
      player.carriedFit = 0;
      player.carriedColor = '';
      resetLocalLoadout();
    }
  }
}

// ---------------------------------------------------------------------------
// Colyseus LAN Integration
// ---------------------------------------------------------------------------
async function connectLAN() {
  if (room) return;
  const nameInput = (document.getElementById('player-name-input') as HTMLInputElement).value.trim();
  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
  const targetPort = location.port === '5173' ? '2567' : location.port;
  const wsHost = targetPort ? `${location.hostname}:${targetPort}` : location.hostname;
  const client = new Client(`${wsProto}://${wsHost}`);

  room = await client.joinOrCreate<LexiconRoomState>('lexicon', {
    name: nameInput || undefined,
    avatarIndex: selectedAvatar,
  });

  room.onMessage('world_rebuilt', (data: { seed: number }) => {
    if (gameMode === 'ctf') {
      buildArenaFromSeed(data.seed);
      player.pos.set(0, -9.5, 7.2);
      player.vel.set(0, 0, 0);
      stopGrapple();
      resetLandingTracking();
      AudioFX.warpLaunch();
      showBanner(`NEW SECTOR SEED: ${data.seed}`, '#00e5ff', 2.6);
    }
  });

  room.onMessage('asteroids_reset', (data: { seed: number }) => {
    if (gameMode === 'ctf') {
      buildArenaFromSeed(data.seed);
    }
  });

  room.onMessage(
    'asteroid_carve',
    (d: { astIndex: number; x: number; y: number; z: number; r: number; nx?: number; ny?: number; nz?: number }) => {
      if (gameMode !== 'ctf') return;
      const normal =
        typeof d.nx === 'number' && typeof d.ny === 'number' && typeof d.nz === 'number'
          ? new THREE.Vector3(d.nx, d.ny, d.nz)
          : undefined;
      applyAsteroidCarve(d.astIndex, d.x, d.y, d.z, d.r, true, normal);
    }
  );

  room.onMessage(
    'asteroid_carves_sync',
    (d: { carves: Array<{ astIndex: number; x: number; y: number; z: number; r: number }> }) => {
      if (gameMode !== 'ctf' || !Array.isArray(d?.carves)) return;
      const dirty = new Set<number>();
      for (const c of d.carves) {
        const ast = asteroids[c.astIndex];
        if (ast && !ast.isCenter && carveAsteroidSphere(ast, c.x, c.y, c.z, c.r)) {
          dirty.add(c.astIndex);
        }
      }
      dirty.forEach((idx) => {
        const ast = asteroids[idx];
        const newGeo = buildMarchingCubesGeometry(ast.field, ast.N, ast.voxelSize, ast.center);
        ast.mesh.geometry.dispose();
        ast.mesh.geometry = newGeo;
      });
    }
  );

  room.onMessage(
    'fire_fx',
    (d: {
      sx: number;
      sy: number;
      sz: number;
      ex: number;
      ey: number;
      ez: number;
      color: number;
      weaponId?: string;
      heavyTrail?: boolean;
    }) => {
      const start = new THREE.Vector3(d.sx, d.sy, d.sz);
      const end = new THREE.Vector3(d.ex, d.ey, d.ez);
      const col = d.color || 0x00e5ff;
      spawnTracer(start, end, col);
      if (d.heavyTrail) {
        spawnSniperSmokeTrail(start, end, col);
      }
      const wId = (d.weaponId && WEAPONS[d.weaponId as WeaponId] ? d.weaponId : 'pulse') as WeaponId;
      AudioFX.shootAt(wId, start);
    }
  );

  room.onMessage(
    'double_jump_fx',
    (d: { x: number; y: number; z: number; colorHex?: string }) => {
      const p = new THREE.Vector3(d.x, d.y, d.z);
      const col = d.colorHex ? parseInt(d.colorHex.replace('#', ''), 16) || 0x00e5ff : 0x00e5ff;
      spawnDoubleJumpFx(p, col);
      AudioFX.doubleJumpAt(p, false);
    }
  );

  room.onMessage(
    'landing_impact',
    (d: {
      x: number;
      y: number;
      z: number;
      nx: number;
      ny: number;
      nz: number;
      intensity: number;
      speed01: number;
      color: number;
    }) => {
      const p = new THREE.Vector3(d.x, d.y, d.z);
      const n = new THREE.Vector3(d.nx, d.ny, d.nz);
      spawnLandingImpactFx(p, n, d.intensity, d.color || 0xbce6ff);
      AudioFX.landAt(p, d.intensity, d.speed01, false);
    }
  );

  room.onMessage(
    'landing_knockback',
    (d: { ix: number; iy: number; iz: number; shake?: number }) => {
      if (isLocalRespawning()) return;
      if (player.grounded && player.vel.y < 0 && d.iy > 0) {
        player.vel.y = 0;
      }
      player.vel.x += d.ix || 0;
      player.vel.y += d.iy || 0;
      player.vel.z += d.iz || 0;
      if (player.vel.length() > 62) {
        player.vel.setLength(62);
      }
      addCameraShake(d.shake || 0.25);
    }
  );

  room.onMessage('token_claimed', (d: { playerId: string; playerName: string; word: string; colorHex: string; x: number; y: number; z: number }) => {
    const pos = new THREE.Vector3(d.x, d.y, d.z);
    spawnImpactParticles(pos, parseInt(d.colorHex.replace('#', ''), 16) || 0x00e5ff, 14);
    if (d.playerId === room?.sessionId) {
      showBanner('+1 TOKEN IN WALLET — BANK IN ATRIUM OR RISK MORE!', d.colorHex, 3.2);
    } else {
      AudioFX.crystalBreakAt(pos);
    }
  });

  room.onMessage('token_locked_out', () => {
    AudioFX.quizWrong();
    showBanner('LOCKED OUT OF THIS TOKEN — TRY ANOTHER CRYSTAL!', '#ff2a85', 2.4);
  });

  room.onMessage(
    'quiz_start',
    (d: {
      tokenId: string;
      category: string;
      colorHex: string;
      prompt: string;
      choices: string[];
      durationMs: number;
      readDelayMs?: number;
    }) => {
      if (quizCloseTimer !== null) {
        clearTimeout(quizCloseTimer);
        quizCloseTimer = null;
      }
      mouseDownLeft = false;
      beamFiring = false;
      stopSentinelBeam();
      stopGrapple();
      zoomAmount = 0;

      const readDelayMs = d.readDelayMs ?? 1000;
      const durationMs = d.durationMs || 15000;
      const now = Date.now();
      const locked = readDelayMs > 0;
      activeQuiz = {
        tokenId: d.tokenId,
        unlockAt: now + readDelayMs,
        expiresAt: now + readDelayMs + durationMs,
        durationMs,
        readDelayMs,
        unlocked: !locked,
        answered: false,
      };

      const catEl = document.getElementById('quiz-category');
      if (catEl) {
        catEl.textContent = d.category || 'QUIZ';
        catEl.style.color = d.colorHex || '#00e5ff';
      }
      const promptEl = document.getElementById('quiz-prompt');
      if (promptEl) promptEl.textContent = d.prompt;

      const fb = document.getElementById('quiz-feedback');
      if (fb) {
        if (locked) {
          fb.textContent = `READ QUESTION — ANSWERS UNLOCK IN ${(readDelayMs / 1000).toFixed(1)}s`;
          fb.style.color = '#00e5ff';
          fb.style.display = 'block';
        } else {
          fb.textContent = '';
          fb.style.color = '#94a3b8';
          fb.style.display = 'none';
        }
      }

      const bar = document.getElementById('quiz-timer-bar') as HTMLElement | null;
      if (bar) {
        bar.style.width = locked ? '0%' : '100%';
        bar.style.background = locked
          ? '#00e5ff'
          : 'linear-gradient(90deg, #00e5ff, #ffab00, #ff2a85)';
      }
      const numEl = document.getElementById('quiz-timer-num');
      if (numEl) {
        numEl.textContent = locked
          ? `READ ${(readDelayMs / 1000).toFixed(1)}s`
          : `${(durationMs / 1000).toFixed(1)}s`;
        numEl.style.color = locked ? '#ffab00' : '#00e5ff';
      }

      document.querySelectorAll<HTMLButtonElement>('.quiz-btn').forEach((btn, idx) => {
        btn.classList.remove('correct', 'wrong', 'dimmed');
        btn.classList.toggle('read-lock', locked);
        btn.disabled = locked;
        const txtEl = btn.querySelector('.q-text');
        if (txtEl) txtEl.textContent = d.choices[idx] ?? '';
      });

      const overlayEl = document.getElementById('quiz-overlay');
      if (overlayEl) overlayEl.style.display = 'flex';
      try {
        if (document.pointerLockElement) document.exitPointerLock();
      } catch {
        // Ignore pointer lock exit failure
      }
      AudioFX.quizStart();
    }
  );

  room.onMessage(
    'quiz_result',
    (d: {
      correct: boolean;
      timedOut: boolean;
      chosenIndex: number;
      correctIndex: number;
      correctAnswer: string;
      walletTokens: number;
    }) => {
      if (!activeQuiz) return;
      activeQuiz.answered = true;

      document.querySelectorAll<HTMLButtonElement>('.quiz-btn').forEach((btn, idx) => {
        btn.disabled = true;
        btn.classList.remove('read-lock');
        if (idx === d.correctIndex) {
          btn.classList.add('correct');
        } else if (!d.correct && idx === d.chosenIndex) {
          btn.classList.add('wrong');
        } else {
          btn.classList.add('dimmed');
        }
      });

      const fb = document.getElementById('quiz-feedback');
      if (d.correct) {
        localWalletTokens = d.walletTokens;
        AudioFX.quizCorrect();
        if (fb) {
          fb.style.display = 'block';
          fb.style.color = '#00e676';
          fb.textContent = `+1 TOKEN TO WALLET! (${d.walletTokens} HELD — RETURN TO ATRIUM TO SEAL)`;
        }
      } else {
        AudioFX.quizWrong();
        if (fb) {
          fb.style.display = 'block';
          fb.style.color = '#ff2a85';
          fb.textContent = d.timedOut
            ? `TIME'S UP! ANSWER: ${d.correctAnswer} — TOKEN LOCKED`
            : `MISS! ANSWER: ${d.correctAnswer} — TOKEN LOCKED FOR YOU`;
        }
        showBanner(`MISS — ANSWER: ${d.correctAnswer}`, '#ff2a85', 2.4);
      }

      quizCloseTimer = setTimeout(() => {
        closeQuizModal(true);
      }, d.correct ? 150 : 250);
    }
  );

  room.onMessage('quiz_cancel', () => {
    closeQuizModal(false);
  });

  room.onMessage('match_started', () => {
    roomPhase = 'playing';
    document.getElementById('lobby-panel')!.style.display = 'none';
    document.getElementById('btn-start-match')!.style.display = 'none';
    document.getElementById('btn-resume')!.style.display = 'inline-block';
    document.getElementById('overlay')!.classList.add('hidden');
    try {
      canvas.requestPointerLock();
    } catch {
      // Browser may require a direct click from non-host clients
    }
    AudioFX.warpLaunch();
    showBanner('MATCH STARTED — BREAK CRYSTALS & ANSWER TO EARN TOKENS!', '#00e5ff', 3.5);
  });

  room.onMessage(
    'tokens_banked',
    (d: {
      playerId: string;
      playerName: string;
      count: number;
      points: number;
      stackBonus: number;
      totalBanked: number;
      colorHex: string;
    }) => {
      const bankPos = new THREE.Vector3(0, -10.5, 0);
      AudioFX.captureExplosionAt(bankPos);
      AudioFX.bankTokens(d.count);
      const bankDist = player.pos.distanceTo(bankPos);
      const bankFalloff = Math.max(0.18, 1 - bankDist / 260);
      triggerExplosionShake(0.65 * bankFalloff, 0.25, 0.35 * bankFalloff);
      spawnDepositExplosion(bankPos, d.count, d.points, d.colorHex);
      if (d.playerId === room?.sessionId) {
        localWalletTokens = 0;
        localBankedTokens = d.totalBanked;
      }
      const bonusTxt = d.stackBonus > 0 ? ` (+${d.stackBonus} STACK BONUS!)` : '';
      showBanner(
        `${d.playerName.toUpperCase()} SEALED ${d.count} TOKEN${d.count > 1 ? 'S' : ''} +${d.points} PTS${bonusTxt}`,
        d.playerId === room?.sessionId ? '#00e676' : '#ffab00',
        3.6
      );
    }
  );

  room.onMessage(
    'tokens_stolen',
    (d: {
      fromId: string;
      toId: string;
      fromX: number;
      fromY: number;
      fromZ: number;
      count: number;
      sentinelBounty?: number;
      attackerName: string;
      targetName: string;
      colorHex: string;
    }) => {
      spawnFlyingHeistTokens(new THREE.Vector3(d.fromX, d.fromY, d.fromZ), d.toId, d.count, d.colorHex);
      if (d.toId === room?.sessionId) {
        AudioFX.tokenClaim();
        const msg =
          d.sentinelBounty && d.sentinelBounty > 0
            ? `SENTINEL BOUNTY! +${d.count} TOKEN${d.count > 1 ? 'S' : ''} FROM ${d.targetName.toUpperCase()}!`
            : `HEIST! STOLE ${d.count} TOKEN${d.count > 1 ? 'S' : ''} FROM ${d.targetName.toUpperCase()}!`;
        showBanner(msg, '#ffab00', 3.6);
      } else if (d.fromId === room?.sessionId) {
        localWalletTokens = 0;
        showBanner(
          `${d.attackerName.toUpperCase()} STOLE YOUR ${d.count} TOKEN${d.count > 1 ? 'S' : ''}!`,
          '#ff2a85',
          3.6
        );
      } else {
        showBanner(
          `${d.attackerName.toUpperCase()} ROBBED ${d.targetName.toUpperCase()} OF ${d.count} TOKEN${d.count > 1 ? 'S' : ''}!`,
          '#ffab00',
          3.0
        );
      }
    }
  );

  room.onMessage(
    'round_complete',
    (d: {
      winnerName: string;
      winnerScore: number;
      timedOut?: boolean;
      entries?: Array<{ name: string; colorHex: string; banked: number; tags: number; score: number }>;
    }) => {
      AudioFX.bankTokens(5);
      closeQuizModal(false);
      const summary = document.getElementById('round-summary');
      if (summary) {
        const topScore = Math.max(100, d.winnerScore || 100);
        const rowsHtml = (d.entries || [])
          .map((e, idx) => {
            const pct = Math.min(100, Math.round((e.score / topScore) * 100));
            return (
              `<div class="rs-row">` +
              `<span style="color:${e.colorHex};font-weight:700;overflow:hidden;text-overflow:ellipsis;">#${idx + 1} ${e.name}</span>` +
              `<span>${e.banked} BANK · ${e.tags} TAG</span>` +
              `<div class="rs-bar-bg"><div class="rs-bar-fill" style="width:${pct}%;background:${e.colorHex};"></div></div>` +
              `<span style="text-align:right;font-weight:700;">${e.score}</span>` +
              `</div>`
            );
          })
          .join('');
        summary.innerHTML =
          `<div class="rs-title">${d.timedOut ? 'TIME UP · ' : ''}ROUND COMPLETE · PODIUM</div>` +
          `<div class="rs-phrase">WINNER: ${d.winnerName.toUpperCase()} (${d.winnerScore} PTS)</div>` +
          rowsHtml +
          `<div class="rs-best">RESPAWNING ALL DRIFTERS IN CENTRAL ATRIUM...</div>`;
        summary.style.display = 'block';
        setTimeout(() => {
          summary.style.display = 'none';
        }, 4800);
      }
      showBanner(
        `ROUND WINNER: ${d.winnerName.toUpperCase()} (${d.winnerScore} PTS)`,
        '#00e676',
        4.5
      );
    }
  );

  room.onMessage(
    'player_hit',
    (d: {
      attackerName: string;
      headshot: boolean;
      dirX: number;
      dirY: number;
      dirZ: number;
      shieldHit?: boolean;
      shieldBroken?: boolean;
      isSentinel?: boolean;
    }) => {
      player.damagePulse = 1.0;
      addCameraShake(d.headshot || d.shieldBroken ? 0.55 : 0.34);
      if (d.shieldBroken) {
        AudioFX.shieldBreak();
      } else {
        AudioFX.damage();
      }
      const horizKick = d.isSentinel || isSpectating ? 3.5 : 14;
      const vertKick = d.isSentinel || isSpectating ? 1.2 : 4.5;
      player.vel.x += (d.dirX || 0) * horizKick;
      player.vel.y += vertKick;
      player.vel.z += (d.dirZ || 0) * horizKick;
      if (activeQuiz) {
        const card = document.querySelector('#quiz-overlay .quiz-card') as HTMLElement | null;
        if (card) {
          card.classList.remove('under-fire');
          void card.offsetWidth;
          card.classList.add('under-fire');
          setTimeout(() => card.classList.remove('under-fire'), 420);
        }
      }
      if (d.shieldBroken) {
        showBanner('SENTINEL SHIELD BROKEN! STAY OUT OF FIRE FOR 5s TO REGENERATE', '#ff2a85', 2.4);
      } else {
        showBanner(
          `${d.shieldHit ? 'SHIELD ' : ''}HIT BY ${d.attackerName.toUpperCase()}${d.headshot ? ' (HEADSHOT!)' : ''}`,
          d.shieldHit ? '#00e5ff' : '#ff2a85',
          1.8
        );
      }
    }
  );

  room.onMessage(
    'sentinel_shield_break',
    (d: { playerId: string; playerName: string; x: number; y: number; z: number }) => {
      const p = new THREE.Vector3(d.x, d.y, d.z);
      AudioFX.shieldBreakAt(p);
      const distFalloff = Math.max(0.12, 1 - player.pos.distanceTo(p) / 220);
      addCameraShake(0.45 * distFalloff);
      spawnImpactParticles(p, 0x00e5ff, 22);
      spawnShockwaveRing(p, new THREE.Vector3(0, 1, 0), 0x00e5ff, 9.5, 0.36);
      if (d.playerId !== room?.sessionId) {
        showBanner(`SENTINEL SHIELD BROKEN (${d.playerName.toUpperCase()})!`, '#00e5ff', 2.2);
      }
    }
  );

  room.onMessage(
    'sentinel_destroyed',
    (d: { attackerName: string; targetName: string; x: number; y: number; z: number }) => {
      const p = new THREE.Vector3(d.x, d.y, d.z);
      AudioFX.sentinelExplodeAt(p);
      const distFalloff = Math.max(0.2, 1 - player.pos.distanceTo(p) / 300);
      triggerExplosionShake(0.9 * distFalloff, 0.38, 0.58 * distFalloff);
      spawnImpactParticles(p, 0xffab00, 26);
      spawnImpactParticles(p, 0x00e5ff, 18);
      spawnShockwaveRing(p, new THREE.Vector3(0, 1, 0), 0xffab00, 14, 0.48);
      showBanner(`SENTINEL TITAN DESTROYED BY ${d.attackerName.toUpperCase()} (+250 PTS)!`, '#00e5ff', 3.4);
    }
  );

  room.onMessage('immune_hit', () => {
    showBanner('ATRIUM SAFE DOME — PVP DISABLED', '#00e5ff', 1.6);
  });

  room.onMessage(
    'tag_feed',
    (d: {
      attackerName: string;
      targetName: string;
      targetId?: string;
      headshot: boolean;
      distance: number;
      x?: number;
      y?: number;
      z?: number;
      colorHex?: string;
    }) => {
      if (typeof d.x === 'number' && typeof d.y === 'number' && typeof d.z === 'number') {
        const deathPos = new THREE.Vector3(d.x, d.y, d.z);
        spawnPlayerKillShatter(deathPos, d.colorHex || '#00e5ff');
        if (d.targetId !== room?.sessionId) {
          AudioFX.deathAt(deathPos);
        }
      }
      const feed = document.getElementById('tag-feed');
      if (!feed) return;
      const row = document.createElement('div');
      row.className = 'tag-entry';
      row.innerHTML =
        `<span>${d.attackerName}</span>` +
        `<span style="color:#64748b;">▸</span>` +
        `<span>${d.targetName}</span>` +
        `<span class="tag-dist">${d.distance}m</span>` +
        (d.headshot ? `<span class="hs-icon" title="Headshot">⌖</span>` : '');
      feed.appendChild(row);
      while (feed.children.length > 4) {
        feed.removeChild(feed.firstChild!);
      }
      setTimeout(() => {
        row.remove();
      }, 5500);
    }
  );

  room.onMessage(
    'player_respawn',
    (d: { reason: string; respawnSeconds?: number; spawnTarget?: string; isRoundEnd?: boolean }) => {
      closeQuizModal(false);
      if (!d.isRoundEnd && !isLocalRespawning()) {
        AudioFX.death();
      }
      localRespawnUntil = Date.now() + (d.respawnSeconds || 5) * 1000;
      localRespawnReason = d.reason || 'ELIMINATED';
      localRespawnTarget = d.spawnTarget || 'MAIN ASTEROID (ATRIUM)';
      localRespawnIsRoundEnd = Boolean(d.isRoundEnd);
      isSpectating = false;
      sentinelGraceUntil = 0;
      stopSentinelBeam();
      stopGrapple();
      zoomAmount = 0;
      gunGroup.visible = false;
      mouseDownLeft = false;
      player.vel.set(0, 0, 0);
      player.carriedWord = '';
      player.carriedTheme = '';
      player.carriedFit = 0;
      player.carriedColor = '';
      localWalletTokens = 0;
      resetLocalLoadout();
    }
  );

  room.onMessage('player_spawned', (d: { x: number; y: number; z: number; yaw: number; label?: string }) => {
    localRespawnUntil = 0;
    localRespawnReason = '';
    localRespawnTarget = '';
    localRespawnIsRoundEnd = false;
    player.pos.set(d.x, d.y, d.z);
    player.vel.set(0, 0, 0);
    player.yaw = d.yaw || 0;
    player.pitch = 0;
    resetLandingTracking();
    gunGroup.visible = !isSpectating;
    showBanner(`SPAWNED AT ${(d.label || 'SECTOR').toUpperCase()}`, '#00e5ff', 2.4);
  });

  room.onMessage(
    'pickup_granted',
    (d: {
      kind: string;
      subType: string;
      slotIndex?: number;
      slots?: string[];
      replacedWeapon?: string;
      refilled?: boolean;
    }) => {
      AudioFX.pickup();
      if (d.kind === 'weapon') {
        const wId = d.subType as WeaponId;
        if (!WEAPONS[wId]) return;
        player.ammoBySlot[player.activeSlot] = player.ammo;
        player.ammoByWeapon[player.weaponId] = player.ammo;
        if (Array.isArray(d.slots) && d.slots.length === 3) {
          player.weaponSlots = d.slots.map((s) =>
            s && WEAPONS[s as WeaponId] ? (s as WeaponId) : ''
          );
        } else if (typeof d.slotIndex === 'number' && d.slotIndex >= 0 && d.slotIndex < 3) {
          player.weaponSlots[d.slotIndex] = wId;
        } else {
          const existing = player.weaponSlots.indexOf(wId);
          const empty = player.weaponSlots.indexOf('');
          const fallbackSlot = existing >= 0 ? existing : empty >= 0 ? empty : player.activeSlot;
          player.weaponSlots[fallbackSlot] = wId;
        }
        const targetSlot =
          typeof d.slotIndex === 'number' && d.slotIndex >= 0 && d.slotIndex < 3
            ? d.slotIndex
            : Math.max(0, player.weaponSlots.indexOf(wId));
        player.activeSlot = targetSlot;
        player.weaponId = wId;
        player.specialWeaponId = player.weaponSlots.find((w) => Boolean(w) && w !== 'pulse') || '';
        player.ammo = WEAPONS[wId].magSize;
        player.ammoBySlot[targetSlot] = player.ammo;
        player.ammoByWeapon[wId] = player.ammo;
        player.reloading = false;
        setViewWeapon(wId);
        const swapHint = keybindSettings.scrollWheelSwap
          ? `SCROLL / ${formatBindCode(keybindSettings.binds.swapWeapon)} / 1-3`
          : `${formatBindCode(keybindSettings.binds.swapWeapon)} / 1-3`;
        if (d.refilled) {
          showBanner(`REFILLED ${WEAPONS[wId].name} [SLOT ${targetSlot + 1}]`, WEAPONS[wId].hex, 2.5);
        } else if (d.replacedWeapon && WEAPONS[d.replacedWeapon as WeaponId]) {
          showBanner(
            `SWAPPED ${WEAPONS[d.replacedWeapon as WeaponId].name} → ${WEAPONS[wId].name} [${swapHint}]`,
            WEAPONS[wId].hex,
            3.0
          );
        } else {
          showBanner(
            `ADDED ${WEAPONS[wId].name} TO SLOT ${targetSlot + 1} [${swapHint}]`,
            WEAPONS[wId].hex,
            2.8
          );
        }
      } else if (d.subType === 'sentinel') {
      sentinelGraceUntil = 0;
      showBanner(
        `SENTINEL TITAN ONLINE // ${BEAM_MAX_FUEL}s LAST PRISM (RELEASE ${formatBindCode(keybindSettings.binds.fire)} TO SAVE FUEL)`,
        '#ffab00',
        3.5
      );
    } else if (d.subType === 'overdrive') {
      showBanner('OVERDRIVE ACTIVE // 2X FIRE RATE (15s)', '#ff2a85', 2.5);
    } else {
      showBanner('SURGE ACTIVE // 1.5X GRAPPLE (15s)', '#00e676', 2.5);
    }
  });

  room.onStateChange((state) => {
    if (gameMode !== 'ctf') return;

    const prevPhase = roomPhase;
    roomPhase = state.phase === 'playing' ? 'playing' : 'lobby';
    roundTimeRemaining = state.roundTimeRemaining ?? 240;

    if (prevPhase === 'lobby' && roomPhase === 'playing') {
      document.getElementById('lobby-panel')!.style.display = 'none';
      document.getElementById('btn-start-match')!.style.display = 'none';
      document.getElementById('btn-resume')!.style.display = 'inline-block';
      document.getElementById('overlay')!.classList.add('hidden');
    }

    if (state.worldSeed !== currentSeed) {
      buildArenaFromSeed(state.worldSeed);
    }

    localRoundIndex = state.roundIndex;

    // Sync local player authoritative fields
    const me = state.players.get(room!.sessionId);
    if (me) {
      if (me.avatarIndex !== selectedAvatar) {
        selectedAvatar = me.avatarIndex;
        setPreviewSkin(selectedAvatar);
      }

      const nowMs = Date.now();
      if (me.respawnUntil > nowMs) {
        localRespawnUntil = me.respawnUntil;
        if (!localRespawnReason) {
          localRespawnReason = 'RESPAWNING';
          localRespawnTarget = 'MAIN ASTEROID (ATRIUM)';
        }
      } else if (localRespawnUntil > 0 && me.respawnUntil === 0 && me.hp > 0) {
        localRespawnUntil = 0;
        localRespawnReason = '';
        localRespawnTarget = '';
        localRespawnIsRoundEnd = false;
        player.pos.set(me.x, me.y, me.z);
        player.vel.set(0, 0, 0);
        gunGroup.visible = !me.spectating;
      }

      const wasSpectating = isSpectating;
      if (nowMs > sentinelGraceUntil) {
        isSpectating = me.spectating && me.hp > 0 && me.respawnUntil <= nowMs;
      }
      if (!wasSpectating && isSpectating) {
        stopGrapple();
        gunGroup.visible = false;
        if (player.pos.length() < 46.5) {
          if (player.pos.length() < 0.001) player.pos.set(0, 47.5, 0);
          else player.pos.setLength(46.5);
        }
        beamFiring = false;
        beamFocus = 0;
        wasBeamFocused = false;
        beamFuel = BEAM_MAX_FUEL;
        fpPrismBeam.hide();
        const b = keybindSettings.binds;
        showBanner(
          `SENTINEL TITAN ONLINE — [${formatBindCode(b.moveForward)}${formatBindCode(b.moveLeft)}${formatBindCode(b.moveBack)}${formatBindCode(b.moveRight)}/${formatBindCode(b.jump)}/${formatBindCode(b.fastFall)}] FLY · [${formatBindCode(b.fire)}] LAST PRISM (INFINITE RANGE)`,
          '#ffab00',
          4.5
        );
      } else if (wasSpectating && !isSpectating) {
        stopSentinelBeam();
        gunGroup.visible = !isLocalRespawning();
        player.reloading = false;
        if (!isLocalRespawning()) {
          showBanner('SENTINEL FUEL DEPLETED — BACK TO DRIFTER FORM', '#00e5ff', 2.8);
        }
      }

      localScore = me.score;
      localWalletTokens = me.walletTokens || 0;
      localBankedTokens = me.bankedTokens || 0;
      player.hp = me.hp;
      player.maxHp = me.maxHp;
      player.carriedWord = me.carriedWord;
      player.carriedTheme = me.carriedTheme;
      player.carriedFit = me.carriedFit;
      player.carriedColor = me.carriedColor;
      player.overdriveUntil = me.overdriveUntil;
      player.surgeUntil = me.surgeUntil;
      player.weaponExpiresAt = me.weaponExpiresAt;
      const serverSlots = parseWeaponSlots(me.weaponSlots);
      player.weaponSlots = serverSlots;
      player.specialWeaponId = serverSlots.find((w) => Boolean(w) && w !== 'pulse') || '';
      const srvSlot = Math.max(0, Math.min(2, Math.trunc(me.activeSlot || 0)));
      const srvWeapon = (serverSlots[srvSlot] || me.weaponId) as WeaponId;
      if ((srvSlot !== player.activeSlot || srvWeapon !== player.weaponId) && WEAPONS[srvWeapon]) {
        player.ammoBySlot[player.activeSlot] = player.ammo;
        player.ammoByWeapon[player.weaponId] = player.ammo;
        player.activeSlot = srvSlot;
        player.weaponId = srvWeapon;
        const saved = player.ammoBySlot[srvSlot];
        player.ammo = saved !== undefined && saved >= 0 ? saved : WEAPONS[srvWeapon].magSize;
        player.ammoBySlot[srvSlot] = player.ammo;
        setViewWeapon(srvWeapon);
      }
    }

    // Sync tokens (tint locked-out crystals crimson & dimmed)
    const tokIds = new Set<string>();
    state.tokens.forEach((t, id) => {
      tokIds.add(id);
      let tv = tokenVisuals.get(id);
      if (!tv) {
        tv = createTokenVisual(id, t.word, t.theme, t.fit, t.colorHex, { x: t.x, y: t.y, z: t.z }, t.hp, t.maxHp);
        worldGroup.add(tv.group);
        tokenVisuals.set(id, tv);
      } else {
        tv.hp = t.hp;
      }

      const lockedIds = t.lockedOutIds ? t.lockedOutIds.split(',') : [];
      const isLockedForMe = Boolean(room?.sessionId && lockedIds.includes(room.sessionId));
      const cNum = parseInt(t.colorHex.replace('#', ''), 16) || 0x00e5ff;
      const tintNum = isLockedForMe ? 0xff2a85 : cNum;
      const crystal = tv.group.children[0] as THREE.Mesh | undefined;
      const wire = tv.group.children[1] as THREE.Mesh | undefined;
      if (crystal?.material instanceof THREE.MeshStandardMaterial) {
        crystal.material.emissive.setHex(tintNum);
        crystal.material.emissiveIntensity = isLockedForMe ? 0.35 : 1.5;
      }
      if (wire?.material instanceof THREE.MeshBasicMaterial) {
        wire.material.color.setHex(tintNum);
        wire.material.opacity = isLockedForMe ? 0.25 : 0.55;
      }
      tv.hpBars.forEach((bar, idx) => {
        (bar.material as THREE.MeshBasicMaterial).color.setHex(idx < tv.hp ? tintNum : 0x263248);
      });
    });
    for (const [id, tv] of tokenVisuals.entries()) {
      if (!tokIds.has(id)) {
        worldGroup.remove(tv.group);
        tokenVisuals.delete(id);
      }
    }

    // Sync pickups
    const now = Date.now();
    state.pickups.forEach((pk, id) => {
      let pv = pickupVisuals.get(id);
      if (!pv) {
        pv = createPickupVisual(id, pk.kind as 'weapon' | 'powerup', pk.subType, { x: pk.x, y: pk.y, z: pk.z });
        worldGroup.add(pv.group);
        pickupVisuals.set(id, pv);
      }
      pv.group.visible = now >= pk.cooldownUntil;
    });

    // Sync drones (smoothly interpolated in animate())
    state.drones.forEach((d, id) => {
      let dv = droneVisuals.get(id);
      if (!dv) {
        dv = createDroneVisual(id);
        worldGroup.add(dv.group);
        droneVisuals.set(id, dv);
      }
      dv.group.visible = d.hp > 0;
      dv.orbitCenter.set(d.ox, d.oy, d.oz);
      dv.orbitRadius = d.orbitRadius;
      dv.height = d.height;
      dv.targetAngle = d.angle;
      if (!dv.initialized) {
        dv.currentAngle = d.angle;
        dv.initialized = true;
      }
    });

    // Sync remote players & Scoreboard
    const activeIds = new Set<string>();
    const sbRows: Array<{
      name: string;
      colorHex: string;
      walletTokens: number;
      bankedTokens: number;
      spectating: boolean;
      tags: number;
      score: number;
    }> = [];
    let bestLeaderName = '';
    let bestLeaderScore = 0;

    state.players.forEach((p, id) => {
      const alive = p.hp > 0 && p.respawnUntil === 0;
      if (p.score > bestLeaderScore) {
        bestLeaderScore = p.score;
        bestLeaderName = p.name;
      }
      sbRows.push({
        name: p.name,
        colorHex: p.colorHex,
        walletTokens: p.walletTokens || 0,
        bankedTokens: p.bankedTokens || 0,
        spectating: p.spectating,
        tags: p.tags,
        score: p.score,
      });
      if (id === room!.sessionId) return;
      activeIds.add(id);
      let av = remotePlayers.get(id);
      if (!av) {
        av = createRemotePlayerAvatar(id, p.name, p.avatarIndex, p.colorHex, scene, (pos, dir) => {
          spawnSentinelFocusExplosion(pos, dir);
          const distFalloff = Math.max(0, 1 - player.pos.distanceTo(pos) / 240);
          if (distFalloff > 0.05) {
            triggerExplosionShake(0.55 * distFalloff, 0.18, 0.25 * distFalloff);
          }
        });
        remotePlayers.set(id, av);
      }
      av.group.visible = alive;
      av.updateFromState(0.033, {
        x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, speed: p.speed,
        weaponId: p.weaponId, carriedWord: p.carriedWord, carriedColor: p.carriedColor,
        walletTokens: p.walletTokens || 0,
        inQuiz: Boolean(p.inQuiz),
        grappleActive: alive && !p.spectating && p.grappleActive, gx: p.gx, gy: p.gy, gz: p.gz,
        name: p.name, colorHex: p.colorHex, spectating: alive && p.spectating,
        beamActive: alive && p.beamActive, beamFocus: p.beamFocus,
        beamEx: p.beamEx, beamEy: p.beamEy, beamEz: p.beamEz,
        sentinelShield: p.sentinelShield,
        sentinelMaxShield: p.sentinelMaxShield,
        sentinelRegenWait: p.sentinelRegenWait,
      });
    });
    localLeaderName = bestLeaderName;
    localLeaderScore = bestLeaderScore;

    const phraseEl = document.getElementById('phrase-pill')!;
    if (roomPhase === 'lobby') {
      phraseEl.textContent = 'LOBBY — WAITING FOR VIP HOST TO START';
    } else if (localLeaderName && localLeaderScore > 0) {
      phraseEl.innerHTML =
        `ROUND ${localRoundIndex + 1} · LEADER: <span class="blank">${escapeHtml(localLeaderName.toUpperCase())} (${localLeaderScore} PTS)</span> · BREAK CRYSTALS TO QUIZ!`;
    } else {
      phraseEl.textContent = `ROUND ${localRoundIndex + 1} — BREAK CRYSTALS TO QUIZ · RETURN TOKENS TO ATRIUM!`;
    }

    for (const [id, av] of remotePlayers.entries()) {
      if (!activeIds.has(id)) {
        av.dispose();
        remotePlayers.delete(id);
      }
    }

    // Update Lobby Roster, VIP Host Controls, and Unique Skin Availability
    const takenByOther = new Map<number, string>();
    const lobbyRows: string[] = [];
    let hostName = 'HOST';
    state.players.forEach((p, id) => {
      if (id === state.hostId) hostName = p.name;
      if (id !== room!.sessionId) takenByOther.set(p.avatarIndex, p.name);
      const skinLabel = AVATAR_STYLES[p.avatarIndex]?.label.split(' ')[0] || 'DRIFTER';
      lobbyRows.push(
        `<div class="lobby-player"><span style="color:${p.colorHex};font-weight:700;">${p.name} <small style="color:#94a3b8;">[${skinLabel}]</small></span>${
          id === state.hostId ? '<span class="vip-badge">★ VIP HOST</span>' : '<span style="color:#64748b;font-size:10px;">READY</span>'
        }</div>`
      );
    });

    const avatarGrid = document.getElementById('avatar-grid')!;
    avatarGrid.querySelectorAll('.avatar-btn').forEach((btn, idx) => {
      const holder = takenByOther.get(idx);
      const b = btn as HTMLButtonElement;
      b.classList.toggle('selected', idx === selectedAvatar);
      b.classList.toggle('taken', Boolean(holder));
      b.disabled = Boolean(holder);
      b.title = holder ? `Taken by ${holder}` : AVATAR_STYLES[idx].label;
    });

    const isHost = room!.sessionId === state.hostId;
    const lobbyPanel = document.getElementById('lobby-panel')!;
    const startBtn = document.getElementById('btn-start-match')!;
    document.getElementById('btn-gauntlet')!.style.display = 'none';
    document.getElementById('btn-new-seed')!.style.display = isHost ? 'inline-block' : 'none';
    document.getElementById('btn-next-round')!.style.display = isHost ? 'inline-block' : 'none';
    document.getElementById('btn-reset-scores')!.style.display = isHost ? 'inline-block' : 'none';
    if (roomPhase === 'lobby') {
      lobbyPanel.style.display = 'block';
      document.getElementById('lobby-roster')!.innerHTML = lobbyRows.join('');
      document.getElementById('lobby-status')!.textContent = isHost
        ? 'YOU ARE VIP HOST — START MATCH WHEN EVERYONE IS IN'
        : `WAITING FOR VIP HOST (${hostName.toUpperCase()}) TO START...`;
      startBtn.style.display = isHost ? 'inline-block' : 'none';
    } else {
      lobbyPanel.style.display = 'none';
      startBtn.style.display = 'none';
      document.getElementById('btn-resume')!.style.display = 'inline-block';
    }

    sbRows.sort((a, b) => b.score - a.score || b.bankedTokens - a.bankedTokens || b.walletTokens - a.walletTokens);
    document.getElementById('sb-body')!.innerHTML = sbRows
      .map((r) => {
        const walletCell =
          r.walletTokens > 0
            ? `<span style="color:#ffab00;font-weight:700;">${r.walletTokens}T${r.spectating ? ' · SENT' : ''}</span>`
            : r.spectating
              ? '<span style="color:#ffab00;">SENTINEL</span>'
              : '0';
        return `<tr><td style="color:${r.colorHex};font-weight:700;">${escapeHtml(r.name)}</td><td>${walletCell}</td><td>${r.bankedTokens}</td><td>${r.tags}</td><td style="font-weight:700;">${r.score}</td></tr>`;
      })
      .join('');
  });
}

// ---------------------------------------------------------------------------
// HUD Person Tracker (hidden while Sentinel)
// ---------------------------------------------------------------------------
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function updatePersonTracker() {
  const trackerEl = document.getElementById('person-tracker');
  if (!trackerEl) return;

  if (gameMode !== 'ctf' || isSpectating || isLocalRespawning() || Boolean(activeQuiz) || !room || roomPhase !== 'playing') {
    trackerEl.style.display = 'none';
    return;
  }

  trackerEl.style.display = 'flex';

  const sinY = Math.sin(player.yaw);
  const cosY = Math.cos(player.yaw);
  const targets: Array<{
    name: string;
    colorHex: string;
    spectating: boolean;
    inQuiz: boolean;
    walletTokens: number;
    dist: number;
    horizDist: number;
    dy: number;
    localFwd: number;
    localRight: number;
  }> = [];

  room.state.players.forEach((p, id) => {
    if (id === room!.sessionId || p.hp <= 0 || p.respawnUntil > 0) return;
    const rp = remotePlayers.get(id);
    const tx = rp ? rp.group.position.x : p.x;
    const ty = rp ? rp.group.position.y : p.y;
    const tz = rp ? rp.group.position.z : p.z;
    const dx = tx - player.pos.x;
    const dy = ty - player.pos.y;
    const dz = tz - player.pos.z;
    const localFwd = dx * (-sinY) + dz * (-cosY);
    const localRight = dx * cosY + dz * (-sinY);
    targets.push({
      name: p.name || 'DRIFTER',
      colorHex: p.colorHex || '#00e5ff',
      spectating: Boolean(p.spectating),
      inQuiz: Boolean(p.inQuiz),
      walletTokens: p.walletTokens || 0,
      dist: Math.hypot(dx, dy, dz),
      horizDist: Math.hypot(localRight, localFwd),
      dy,
      localFwd,
      localRight,
    });
  });

  targets.sort((a, b) => a.dist - b.dist);

  const canvasRadar = document.getElementById('tracker-radar') as HTMLCanvasElement | null;
  const ctx = canvasRadar?.getContext('2d');
  if (canvasRadar && ctx) {
    const w = canvasRadar.width;
    const h = canvasRadar.height;
    const cx = w * 0.5;
    const cy = h * 0.5;
    const maxRange = 180;
    const maxPx = 58;

    ctx.clearRect(0, 0, w, h);

    // Subtle range rings (60m, 120m, 180m)
    ctx.strokeStyle = 'rgba(0, 229, 255, 0.16)';
    ctx.lineWidth = 1;
    for (const rMeters of [60, 120, 180]) {
      ctx.beginPath();
      ctx.arc(cx, cy, (rMeters / maxRange) * maxPx, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Subtle crosshairs
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.beginPath();
    ctx.moveTo(cx, cy - maxPx);
    ctx.lineTo(cx, cy + maxPx);
    ctx.moveTo(cx - maxPx, cy);
    ctx.lineTo(cx + maxPx, cy);
    ctx.stroke();

    // Forward FOV wedge pointing up
    ctx.fillStyle = 'rgba(0, 229, 255, 0.1)';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, maxPx, -Math.PI * 0.5 - 0.72, -Math.PI * 0.5 + 0.72);
    ctx.closePath();
    ctx.fill();

    // Center cyan player chevron
    ctx.fillStyle = '#00e5ff';
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6);
    ctx.lineTo(cx + 4.5, cy + 4);
    ctx.lineTo(cx, cy + 1.5);
    ctx.lineTo(cx - 4.5, cy + 4);
    ctx.closePath();
    ctx.fill();

    for (const t of targets) {
      const rPx = Math.min(maxPx, (t.horizDist / maxRange) * maxPx);
      let bx = cx;
      let by = cy;
      if (t.horizDist > 0.001) {
        bx = cx + (t.localRight / t.horizDist) * rPx;
        by = cy - (t.localFwd / t.horizDist) * rPx;
      }

      if (t.spectating) {
        ctx.fillStyle = '#ffab00';
        ctx.strokeStyle = '#050811';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(bx, by - 5.5);
        ctx.lineTo(bx + 5.5, by);
        ctx.lineTo(bx, by + 5.5);
        ctx.lineTo(bx - 5.5, by);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        if (t.inQuiz) {
          ctx.strokeStyle = '#ff2a85';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(bx, by, 7.5 + Math.sin(Date.now() * 0.012) * 1.5, 0, Math.PI * 2);
          ctx.stroke();
        } else if (t.walletTokens > 0) {
          ctx.strokeStyle = '#ffab00';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(bx, by, 6, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillStyle = t.colorHex;
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fill();
      }

      if (Math.abs(t.dy) > 10) {
        ctx.fillStyle = t.dy > 0 ? '#00e676' : '#ff2a85';
        ctx.beginPath();
        if (t.dy > 0) {
          ctx.moveTo(bx, by - 10);
          ctx.lineTo(bx - 3, by - 6.5);
          ctx.lineTo(bx + 3, by - 6.5);
        } else {
          ctx.moveTo(bx, by + 10);
          ctx.lineTo(bx - 3, by + 6.5);
          ctx.lineTo(bx + 3, by + 6.5);
        }
        ctx.closePath();
        ctx.fill();
      }
    }
  }

  const listEl = document.getElementById('tracker-list');
  if (listEl) {
    if (targets.length === 0) {
      listEl.innerHTML =
        '<div class="tracker-row" style="justify-content:center;color:#94a3b8;">NO OTHER DRIFTERS</div>';
    } else {
      listEl.innerHTML = targets
        .slice(0, 6)
        .map((t) => {
          const ang = Math.atan2(t.localRight, t.localFwd);
          const dir =
            Math.abs(ang) < Math.PI * 0.25
              ? '▲'
              : Math.abs(ang) > Math.PI * 0.75
                ? '▼'
                : ang > 0
                  ? '►'
                  : '◄';
          const elev = t.dy > 8 ? '↑' : t.dy < -8 ? '↓' : '';
          const badge = t.spectating
            ? '<span class="tracker-badge sent">SENT</span>'
            : t.inQuiz
              ? `<span class="tracker-badge quiz">QUIZ${t.walletTokens > 0 ? ` · ${t.walletTokens}T` : ''}</span>`
              : t.walletTokens > 0
                ? `<span class="tracker-badge tok">${t.walletTokens}T</span>`
                : '';
          const safeName = escapeHtml(t.name.slice(0, 9));
          return `<div class="tracker-row"><span class="tracker-left"><span style="color:#94a3b8;">${dir}${elev}</span><span style="color:${t.colorHex};font-weight:700;">${safeName}</span>${badge}</span><span class="tracker-dist">${Math.round(t.dist)}m</span></div>`;
        })
        .join('');
    }
  }
}

// ---------------------------------------------------------------------------
// HUD Update
// ---------------------------------------------------------------------------
function updateHUD() {
  // Zone detection
  let zoneName = 'OPEN VOID';
  let zoneColor = '#94a3b8';
  for (const a of asteroids) {
    const d = Math.hypot(player.pos.x - a.center.x, player.pos.y - a.center.y, player.pos.z - a.center.z);
    if (d < a.outerRadius + 10) {
      zoneName = a.name;
      zoneColor = a.hex;
      break;
    }
  }
  const inSafeDome =
    gameMode === 'ctf' &&
    isInsideAtriumSafeDome(player.pos.x, player.pos.y, player.pos.z);
  const zoneEl = document.getElementById('zone-pill')!;
  zoneEl.textContent =
    gameMode === 'gauntlet'
      ? 'GAUNTLET COURSE'
      : isLocalRespawning()
        ? 'RESPAWNING'
        : isSpectating
          ? `SENTINEL · ${Math.max(0, beamFuel).toFixed(1)}s PRISM`
          : inSafeDome
            ? `${zoneName} · SAFE DOME`
            : zoneName;
  zoneEl.style.color = gameMode === 'gauntlet' || isSpectating ? '#ffab00' : isLocalRespawning() ? '#ff2a85' : zoneColor;

  const mins = Math.floor(roundTimeRemaining / 60);
  const secs = Math.floor(roundTimeRemaining % 60);
  const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  document.getElementById('score-pill')!.textContent =
    gameMode === 'ctf'
      ? `TIME ${timeStr} · SCORE ${localScore} · BANK ${localBankedTokens} · SEED ${currentSeed}`
      : `SCORE ${localScore} · SEED ${currentSeed}`;

  // Respawn countdown overlay
  const respawnEl = document.getElementById('respawn-overlay');
  if (respawnEl) {
    if (isLocalRespawning()) {
      respawnEl.style.display = 'block';
      respawnEl.classList.toggle('round-end', localRespawnIsRoundEnd);
      document.getElementById('respawn-reason')!.textContent = localRespawnReason || 'ELIMINATED';
      const rem = Math.max(0, (localRespawnUntil - Date.now()) / 1000);
      document.getElementById('respawn-timer')!.textContent = `RESPAWNING IN ${rem.toFixed(1)}s`;
      document.getElementById('respawn-target')!.textContent = `SPAWNING IN ${localRespawnTarget || 'MAIN ASTEROID (ATRIUM)'}`;
    } else {
      respawnEl.style.display = 'none';
    }
  }

  // Compass pips
  const compass = document.getElementById('compass')!;
  if (gameMode === 'ctf' && asteroids.length > 0) {
    const pips: string[] = [];
    for (const a of asteroids) {
      if (a.isCenter) continue;
      const dx = a.center.x - player.pos.x;
      const dz = a.center.z - player.pos.z;
      const worldAng = Math.atan2(-dx, -dz);
      let rel = worldAng - player.yaw;
      while (rel > Math.PI) rel -= Math.PI * 2;
      while (rel < -Math.PI) rel += Math.PI * 2;
      if (Math.abs(rel) < Math.PI * 0.55) {
        const pct = 50 + (rel / (Math.PI * 0.55)) * 46;
        const label = a.name;
        pips.push(`<div class="compass-pip" style="left:${pct.toFixed(1)}%;color:${a.hex};">${label}</div>`);
      }
    }
    compass.innerHTML = pips.join('');
  } else {
    compass.innerHTML = '';
  }

  // Top Sentinel Titan Bossbar (shown globally whenever any alive Sentinel Titan is active)
  const bossBarEl = document.getElementById('sentinel-bossbar');
  const hudRootEl = document.getElementById('hud');
  if (bossBarEl && hudRootEl) {
    let titan: {
      isSelf: boolean;
      name: string;
      hp: number;
      maxHp: number;
      shield: number;
      maxShield: number;
      regenWait: number;
    } | null = null;

    if (room && gameMode === 'ctf') {
      const nowBossMs = Date.now();
      const me = room.state.players.get(room.sessionId);
      if (me && me.spectating && me.hp > 0 && me.respawnUntil <= nowBossMs) {
        titan = {
          isSelf: true,
          name: me.name,
          hp: me.hp,
          maxHp: Math.max(0.01, me.maxHp),
          shield: me.sentinelShield ?? 0,
          maxShield: Math.max(0.01, me.sentinelMaxShield ?? 0),
          regenWait: me.sentinelRegenWait ?? 0,
        };
      } else {
        room.state.players.forEach((p, id) => {
          if (titan || id === room?.sessionId) return;
          if (p.spectating && p.hp > 0 && p.respawnUntil <= nowBossMs) {
            titan = {
              isSelf: false,
              name: p.name,
              hp: p.hp,
              maxHp: Math.max(0.01, p.maxHp),
              shield: p.sentinelShield ?? 0,
              maxShield: Math.max(0.01, p.sentinelMaxShield ?? 0),
              regenWait: p.sentinelRegenWait ?? 0,
            };
          }
        });
      }
    }

    if (titan) {
      bossBarEl.style.display = 'block';
      hudRootEl.classList.add('bossbar-active');
      const hpFrac = Math.max(0, Math.min(1, titan.hp / titan.maxHp));
      const shFrac = Math.max(0, Math.min(1, titan.shield / titan.maxShield));
      const shieldFull = titan.shield >= titan.maxShield - 0.05;
      const recharging = !shieldFull && titan.regenWait <= 0.05;
      const shieldBroken = titan.shield <= 0.05;

      const titleEl = document.getElementById('sboss-title')!;
      const badgeEl = document.getElementById('sboss-badge')!;
      const valsEl = document.getElementById('sboss-vals')!;
      const shFillEl = document.getElementById('sboss-shield-fill') as HTMLElement;
      const hullFillEl = document.getElementById('sboss-hull-fill') as HTMLElement;

      titleEl.textContent = titan.isSelf
        ? 'SENTINEL TITAN // ACTIVE (YOU)'
        : `SENTINEL TITAN // ${titan.name.toUpperCase()}`;
      valsEl.textContent = `HULL ${Math.ceil(titan.hp)}/${Math.round(titan.maxHp)} · SHD ${Math.ceil(titan.shield)}/${Math.round(titan.maxShield)}`;

      badgeEl.className = 'sboss-badge';
      shFillEl.className = 'sboss-shield-fill';
      if (shieldFull) {
        badgeEl.textContent = 'SHIELD ONLINE';
      } else if (recharging) {
        badgeEl.textContent = 'SHIELD RECHARGING';
        badgeEl.classList.add('recharging');
        shFillEl.classList.add('recharging');
      } else if (shieldBroken) {
        badgeEl.textContent = `SHIELD BROKEN (${Math.max(0, titan.regenWait).toFixed(1)}s)`;
        badgeEl.classList.add('broken');
        shFillEl.classList.add('broken');
      } else {
        badgeEl.textContent = `SHIELD REGEN IN ${Math.max(0, titan.regenWait).toFixed(1)}s`;
        badgeEl.classList.add('waiting');
      }

      shFillEl.style.width = `${(shFrac * 100).toFixed(1)}%`;
      hullFillEl.style.width = `${(hpFrac * 100).toFixed(1)}%`;
      hullFillEl.classList.toggle('critical', hpFrac < 0.35);
      bossBarEl.classList.toggle('critical', shieldBroken || hpFrac < 0.35);
    } else {
      bossBarEl.style.display = 'none';
      hudRootEl.classList.remove('bossbar-active');
    }
  }

  // HP pips (hidden when piloting Sentinel Titan; bossbar displays hull + shield)
  const hpRowEl = document.getElementById('hp-row') as HTMLElement | null;
  if (hpRowEl) hpRowEl.style.display = isSpectating ? 'none' : 'flex';
  const hpPips = document.querySelectorAll('#hp-row .hp-pip');
  hpPips.forEach((el, idx) => el.classList.toggle('on', idx < player.hp));

  // Grapple pip
  const gPip = document.getElementById('grapple-pip')!;
  gPip.classList.toggle('active', player.grapple.active);
  gPip.textContent = player.grapple.active
    ? 'GRAPPLE LOCKED'
    : `GRAPPLE [${formatBindCode(keybindSettings.binds.grapple)} / ${formatBindCode(keybindSettings.binds.grappleAlt)}] READY`;

  // Buff badges
  const now = Date.now();
  const buffs: string[] = [];
  if (now < player.overdriveUntil) {
    buffs.push(`<div class="buff-badge">OVERDRIVE ${Math.ceil((player.overdriveUntil - now) / 1000)}s</div>`);
  }
  if (now < player.surgeUntil) {
    buffs.push(`<div class="buff-badge surge">SURGE ${Math.ceil((player.surgeUntil - now) / 1000)}s</div>`);
  }
  document.getElementById('buff-row')!.innerHTML = buffs.join('');

  // Token HUD + Extraction Return Beacon (active even while Sentinel)
  const tokHud = document.getElementById('token-hud')!;
  const tokWord = tokHud.querySelector('.word') as HTMLElement;
  const tokSub = document.getElementById('token-sub')!;
  const retArrow = document.getElementById('return-arrow')!;
  if (localWalletTokens > 0) {
    const distAtrium = Math.round(Math.hypot(player.pos.x, player.pos.y + 10.5, player.pos.z));
    const angToAtrium = Math.atan2(player.pos.x, player.pos.z);
    let rel = angToAtrium - player.yaw;
    while (rel > Math.PI) rel -= Math.PI * 2;
    while (rel < -Math.PI) rel += Math.PI * 2;
    const dirIcon = Math.abs(rel) < 0.45 ? '▲' : rel > 0 ? '◄' : '►';
    retArrow.textContent = `${dirIcon} RETURN TO ATRIUM · ${distAtrium}m`;
    retArrow.style.display = 'block';
    const potentialStack =
      localWalletTokens > 1 ? Math.round(((localWalletTokens - 1) * localWalletTokens) / 2) * 25 : 0;
    const potentialPts = localWalletTokens * 100 + potentialStack;
    tokWord.textContent = `WALLET: ${localWalletTokens} TOKEN${localWalletTokens > 1 ? 'S' : ''} (+${potentialPts} PTS)`;
    tokWord.style.color = '#ffab00';
    tokSub.textContent =
      potentialStack > 0
        ? `HIGH RISK! SEAL IN ATRIUM (+${potentialStack} STACK BONUS) · DEATH DROPS ALL!`
        : 'FLY INTO CENTRAL ATRIUM RING TO SEAL · OR HUNT MORE FOR STACK BONUS!';
  } else {
    retArrow.style.display = 'none';
    tokWord.textContent = localBankedTokens > 0 ? `WALLET EMPTY · ${localBankedTokens} SEALED` : 'WALLET: 0 TOKENS';
    tokWord.style.color = localBankedTokens > 0 ? '#00e676' : '#94a3b8';
    tokSub.textContent = `ROUND ${localRoundIndex + 1} · BREAK CRYSTALS & ANSWER TO EARN TOKENS`;
  }

  // Weapon HUD / Sentinel Prism Meter (under cursor + radial corner wheel)
  const smEl = document.getElementById('sentinel-meter')!;
  const weaponHudEl = document.getElementById('weapon-hud');
  const weaponRingEl = document.getElementById('weapon-ring-fill') as SVGCircleElement | null;
  const weaponNameEl = document.getElementById('weapon-name')!;
  const weaponAmmoEl = document.getElementById('weapon-ammo')!;
  const weaponSubEl = document.getElementById('weapon-ammo-sub');
  const weaponTimerEl = document.getElementById('weapon-timer')!;
  const ringCircumference = 395.84;

  if (weaponHudEl) {
    weaponHudEl.classList.toggle('sentinel-mode', isSpectating);
  }
  for (let i = 0; i < 3; i++) {
    const slotEl = document.getElementById(`weapon-slot-${i}`);
    if (!slotEl) continue;
    const slotW = player.weaponSlots[i];
    const imgEl = slotEl.querySelector('.ws-icon') as HTMLImageElement | null;
    if (slotW && WEAPONS[slotW]) {
      const def = WEAPONS[slotW];
      slotEl.classList.remove('empty');
      slotEl.classList.add('filled');
      slotEl.classList.toggle('selected', !isSpectating && i === player.activeSlot);
      slotEl.style.setProperty('--slot-color', def.hex);
      if (imgEl && imgEl.dataset.weapon !== slotW) {
        imgEl.dataset.weapon = slotW;
        imgEl.src = weaponIcons[slotW] || '';
        imgEl.alt = def.name;
      }
    } else {
      slotEl.classList.add('empty');
      slotEl.classList.remove('filled', 'selected');
      slotEl.style.setProperty('--slot-color', '#64748b');
      if (imgEl && imgEl.dataset.weapon) {
        imgEl.dataset.weapon = '';
        imgEl.removeAttribute('src');
        imgEl.alt = '';
      }
    }
  }

  if (isSpectating) {
    smEl.style.display = 'flex';
    const smFill = document.getElementById('sm-fuel-fill') as HTMLElement;
    const smLbl = document.getElementById('sm-label')!;
    if (beamFiring && beamFocus < 0.85) {
      const pct = (beamFocus / 0.85) * 100;
      smFill.style.width = `${pct.toFixed(1)}%`;
      smFill.style.background = '#00e5ff';
      smLbl.textContent = `FOCUSING ${Math.round(pct)}%`;
    } else {
      const pct = (beamFuel / BEAM_MAX_FUEL) * 100;
      smFill.style.width = `${pct.toFixed(1)}%`;
      smFill.style.background = 'linear-gradient(90deg, #00e5ff, #ff2a85)';
      smLbl.textContent = beamFiring ? `DEATH RAY ${beamFuel.toFixed(1)}s` : `FUEL ${beamFuel.toFixed(1)}s`;
    }

    if (weaponHudEl) weaponHudEl.style.setProperty('--weapon-color', '#ff2a85');
    weaponNameEl.textContent = 'PRISM DEATH RAY';
    weaponNameEl.style.color = '#ff2a85';
    weaponAmmoEl.classList.remove('reloading');
    weaponAmmoEl.innerHTML = `<span>${beamFuel.toFixed(1)}s</span><span class="wa-sep">/</span><span class="wa-max">${BEAM_MAX_FUEL}s</span>`;
    if (weaponSubEl) {
      weaponSubEl.textContent = beamFiring && beamFocus < 0.85 ? 'FOCUSING PRISM' : 'SAVABLE FUEL';
    }
    if (weaponRingEl) {
      const frac = Math.max(0, Math.min(1, beamFuel / BEAM_MAX_FUEL));
      weaponRingEl.style.strokeDashoffset = (ringCircumference * (1 - frac)).toFixed(2);
    }
    weaponTimerEl.textContent = `[${formatBindCode(keybindSettings.binds.fire)}] FIRE · [RELEASE] SAVE FUEL`;
  } else {
    smEl.style.display = 'none';
    const w = WEAPONS[player.weaponId];
    if (weaponHudEl) weaponHudEl.style.setProperty('--weapon-color', w.hex);
    weaponNameEl.textContent = w.name;
    weaponNameEl.style.color = w.hex;
    const used = Math.max(0, w.magSize - player.ammo);

    if (player.reloading) {
      weaponAmmoEl.classList.add('reloading');
      weaponAmmoEl.textContent = 'RELOADING...';
      if (weaponSubEl) {
        weaponSubEl.textContent = `${Math.max(0, player.reloadTimer).toFixed(1)}s · USED ${used}`;
      }
      if (weaponRingEl) {
        const reloadFrac = Math.max(0, Math.min(1, 1 - player.reloadTimer / Math.max(0.05, w.reloadTime)));
        weaponRingEl.style.strokeDashoffset = (ringCircumference * (1 - reloadFrac)).toFixed(2);
      }
    } else {
      weaponAmmoEl.classList.remove('reloading');
      weaponAmmoEl.innerHTML = `<span>${player.ammo}</span><span class="wa-sep">/</span><span class="wa-max">${w.magSize}</span>`;
      if (weaponSubEl) {
        weaponSubEl.textContent = `USED ${used} · LEFT ${player.ammo}`;
      }
      if (weaponRingEl) {
        const ammoFrac = Math.max(0, Math.min(1, player.ammo / Math.max(1, w.magSize)));
        weaponRingEl.style.strokeDashoffset = (ringCircumference * (1 - ammoFrac)).toFixed(2);
      }
    }

    const b = keybindSettings.binds;
    const occupiedCount = player.weaponSlots.filter(Boolean).length;
    const swapKeys = keybindSettings.scrollWheelSwap
      ? `SCROLL/${formatBindCode(b.swapWeapon)}`
      : formatBindCode(b.swapWeapon);
    const swapHint = occupiedCount > 1 ? `[${swapKeys}/1-3] SWAP` : '';
    const zoomHint = w.hasScope
      ? `[HOLD ${formatBindCode(b.zoom)}] 2X SCOPE`
      : `[HOLD ${formatBindCode(b.zoom)}] 2X ZOOM`;
    weaponTimerEl.textContent = swapHint ? `${swapHint} · ${zoomHint}` : zoomHint;
  }

  // Gauntlet HUD
  if (gameMode === 'gauntlet') {
    document.getElementById('gauntlet-timer')!.textContent = `TIME ${gauntletState.timer.toFixed(2)}s`;
    document.getElementById('gauntlet-targets')!.textContent = `TARGETS ${gauntletState.targetsHit} / ${gauntletState.totalTargets}`;
  }

  updatePersonTracker();
}

// ---------------------------------------------------------------------------
// Input & UI Event Wiring
// ---------------------------------------------------------------------------
function initUI() {
  initSkinPreview();

  const avatarGrid = document.getElementById('avatar-grid')!;
  AVATAR_STYLES.forEach((st) => {
    const btn = document.createElement('button');
    btn.className = `avatar-btn ${st.index === selectedAvatar ? 'selected' : ''}`;
    btn.innerHTML = `<span class="dot" style="background:${st.colorHex};"></span>${st.label.split(' ')[0]}`;
    btn.onclick = () => {
      if (btn.disabled) return;
      selectedAvatar = st.index;
      setPreviewSkin(st.index);
      avatarGrid.querySelectorAll('.avatar-btn').forEach((b, idx) => b.classList.toggle('selected', idx === st.index));
      room?.send('select_avatar', { avatarIndex: st.index });
    };
    avatarGrid.appendChild(btn);
  });

  const nameInput = document.getElementById('player-name-input') as HTMLInputElement;
  nameInput.addEventListener('input', () => {
    if (room && nameInput.value.trim()) {
      room.send('set_name', { name: nameInput.value.trim() });
    }
  });

  const playBtn = document.getElementById('btn-play-lan') as HTMLButtonElement;
  playBtn.onclick = async () => {
    AudioFX.init();
    gameMode = 'ctf';
    document.getElementById('gauntlet-hud')!.classList.remove('show');
    playBtn.disabled = true;
    playBtn.textContent = 'CONNECTING...';
    try {
      await connectLAN();
      playBtn.style.display = 'none';
      document.getElementById('lobby-panel')!.style.display = 'block';
      if (roomPhase === 'playing') {
        document.getElementById('overlay')!.classList.add('hidden');
        document.getElementById('btn-resume')!.style.display = 'inline-block';
        canvas.requestPointerLock();
      }
    } catch (err) {
      console.error('[LAN Connect Error]', err);
      showBanner('FAILED TO CONNECT TO LAN SERVER (PORT 2567)', '#ff2a85', 4.0);
    } finally {
      playBtn.disabled = false;
      playBtn.textContent = 'JOIN LAN LOBBY';
    }
  };

  document.getElementById('btn-start-match')!.onclick = () => {
    AudioFX.init();
    room?.send('start_match');
    canvas.requestPointerLock();
  };

  document.getElementById('btn-gauntlet')!.onclick = () => {
    AudioFX.init();
    startGauntletMode();
    document.getElementById('overlay')!.classList.add('hidden');
    document.getElementById('btn-resume')!.style.display = 'inline-block';
    canvas.requestPointerLock();
  };

  document.getElementById('btn-resume')!.onclick = () => {
    document.getElementById('overlay')!.classList.add('hidden');
    canvas.requestPointerLock();
  };

  document.getElementById('btn-new-seed')!.onclick = () => {
    if (room) {
      room.send('new_seed');
    } else {
      buildArenaFromSeed(Math.floor(1000 + Math.random() * 9000));
    }
  };

  document.getElementById('btn-next-round')!.onclick = () => {
    room?.send('next_round');
  };

  document.getElementById('btn-reset-scores')!.onclick = () => {
    room?.send('reset_scores');
  };

  const bloomBtn = document.getElementById('btn-bloom')!;
  bloomBtn.onclick = () => {
    postFx.setBloomEnabled(!postFx.bloomEnabled);
    bloomBtn.textContent = `BLOOM: ${postFx.bloomEnabled ? 'ON' : 'OFF'}`;
  };

  const muteBtn = document.getElementById('btn-mute')!;
  muteBtn.onclick = () => {
    AudioFX.muted = !AudioFX.muted;
    if (AudioFX.muted) AudioFX.stopAllSentinelBeams();
    muteBtn.textContent = `AUDIO: ${AudioFX.muted ? 'OFF' : 'ON'}`;
  };

  document.getElementById('btn-keybinds')!.onclick = () => openKeybindsModal();
  document.getElementById('btn-kb-close')!.onclick = () => closeKeybindsModal();
  document.getElementById('btn-kb-reset')!.onclick = () => {
    keybindSettings = resetKeybindSettings();
    listeningBindAction = null;
    refreshKeybindUI();
  };
  document.getElementById('btn-kb-scroll')!.onclick = () => {
    keybindSettings.scrollWheelSwap = !keybindSettings.scrollWheelSwap;
    saveKeybindSettings(keybindSettings);
    refreshKeybindUI();
  };
  refreshKeybindUI();

  document.querySelectorAll<HTMLButtonElement>('.quiz-btn').forEach((btn) => {
    btn.onclick = () => {
      if (
        !activeQuiz ||
        activeQuiz.answered ||
        !activeQuiz.unlocked ||
        Date.now() < activeQuiz.unlockAt ||
        !room
      ) {
        return;
      }
      const choiceIndex = Number(btn.dataset.idx);
      if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex > 3) return;
      activeQuiz.answered = true;
      room.send('quiz_answer', { choiceIndex });
    };
  });

  const handleActionInputDown = (code: string, e: Event) => {
    if (listeningBindAction !== null) {
      e.preventDefault();
      e.stopPropagation();
      if (code === 'Escape') {
        listeningBindAction = null;
        renderKeybindRows();
      } else {
        setActionBind(keybindSettings, listeningBindAction, code);
        listeningBindAction = null;
        refreshKeybindUI();
      }
      return;
    }

    if (keybindsOpen) {
      if (code === 'Escape') {
        e.preventDefault();
        closeKeybindsModal();
      }
      return;
    }

    const b = keybindSettings.binds;
    if (
      activeQuiz &&
      !activeQuiz.answered &&
      activeQuiz.unlocked &&
      Date.now() >= activeQuiz.unlockAt &&
      room
    ) {
      let pick = -1;
      if (code === b.quiz1 || (b.quiz1 === 'Digit1' && code === 'Numpad1')) pick = 0;
      else if (code === b.quiz2 || (b.quiz2 === 'Digit2' && code === 'Numpad2')) pick = 1;
      else if (code === b.quiz3 || (b.quiz3 === 'Digit3' && code === 'Numpad3')) pick = 2;
      else if (code === b.quiz4 || (b.quiz4 === 'Digit4' && code === 'Numpad4')) pick = 3;
      if (pick >= 0) {
        e.preventDefault();
        activeQuiz.answered = true;
        room.send('quiz_answer', { choiceIndex: pick });
        return;
      }
    }
    if (activeQuiz || isTypingInField()) return;

    if (code === b.scoreboard) {
      e.preventDefault();
      document.getElementById('scoreboard')!.classList.add('show');
    }

    if (!pointerLocked || isLocalRespawning()) return;

    if (isSpectating) {
      if (code === b.fire && beamFuel > 0) {
        beamFiring = true;
      }
      return;
    }

    if (code === b.fire) {
      mouseDownLeft = true;
      fireWeapon();
    } else if (code === b.grapple || code === b.grappleAlt) {
      tryStartGrapple();
    } else if (code === b.swapWeapon) {
      switchLoadout(1);
    } else if (code === b.reload) {
      startReload();
    } else if (code === b.flashlight) {
      player.flashlightOn = !player.flashlightOn;
    } else {
      const slotKeyIdx =
        code === 'Digit1' || code === 'Numpad1'
          ? 0
          : code === 'Digit2' || code === 'Numpad2'
            ? 1
            : code === 'Digit3' || code === 'Numpad3'
              ? 2
              : -1;
      if (slotKeyIdx >= 0) {
        const boundNonQuiz = (
          [
            'moveForward',
            'moveBack',
            'moveLeft',
            'moveRight',
            'jump',
            'sprint',
            'fastFall',
            'fire',
            'grapple',
            'grappleAlt',
            'zoom',
            'reload',
            'swapWeapon',
            'flashlight',
            'scoreboard',
          ] as KeybindAction[]
        ).some((act) => b[act] === code);
        if (!boundNonQuiz) {
          equipWeaponSlot(slotKeyIdx, true);
        }
      }
    }
  };

  const handleActionInputUp = (code: string) => {
    const b = keybindSettings.binds;
    if (code === b.scoreboard) {
      document.getElementById('scoreboard')!.classList.remove('show');
    }
    if (code === b.fire) {
      mouseDownLeft = false;
      if (beamFiring) stopSentinelBeam();
    }
    if (code === b.grapple || code === b.grappleAlt) {
      if (!isActionDown('grapple') && !isActionDown('grappleAlt')) {
        stopGrapple();
      }
    }
  };

  document.addEventListener('pointerlockchange', () => {
    pointerLocked = document.pointerLockElement === canvas;
    if (!pointerLocked) {
      keys.clear();
      mouseDownLeft = false;
      if (beamFiring) stopSentinelBeam();
      zoomAmount = 0;
      stopGrapple();
      document.getElementById('scoreboard')?.classList.remove('show');
      if (!activeQuiz && !keybindsOpen) {
        document.getElementById('overlay')!.classList.remove('hidden');
      }
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (!pointerLocked || activeQuiz || keybindsOpen) return;
    const sens = 0.0022 / (1 + zoomAmount);
    player.yaw -= e.movementX * sens;
    player.pitch = Math.max(-Math.PI * 0.48, Math.min(Math.PI * 0.48, player.pitch - e.movementY * sens));
  });

  window.addEventListener(
    'mousedown',
    (e) => {
      if (listeningBindAction !== null) {
        skipNextKbClick = true;
        handleActionInputDown(mouseButtonToCode(e.button), e);
      }
    },
    true
  );

  window.addEventListener(
    'click',
    (e) => {
      if (skipNextKbClick) {
        skipNextKbClick = false;
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  window.addEventListener(
    'contextmenu',
    (e) => {
      if (listeningBindAction !== null) e.preventDefault();
    },
    true
  );

  canvas.addEventListener('mousedown', (e) => {
    if (listeningBindAction !== null || keybindsOpen || activeQuiz) return;
    if (!pointerLocked) {
      if (roomPhase === 'playing' || gameMode === 'gauntlet') {
        canvas.requestPointerLock();
      }
      return;
    }
    const mCode = mouseButtonToCode(e.button);
    const wasDown = keys.has(mCode);
    keys.add(mCode);
    if (wasDown) return;
    handleActionInputDown(mCode, e);
  });

  window.addEventListener('mouseup', (e) => {
    const mCode = mouseButtonToCode(e.button);
    keys.delete(mCode);
    handleActionInputUp(mCode);
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  const switchLoadout = (step: 1 | -1 = 1) => {
    if (!pointerLocked || isSpectating || isLocalRespawning() || Boolean(activeQuiz)) return;
    const occupied = [0, 1, 2].filter((idx) => Boolean(player.weaponSlots[idx]));
    if (occupied.length <= 1) return;
    const curPos = Math.max(0, occupied.indexOf(player.activeSlot));
    const nextSlot = occupied[(curPos + step + occupied.length) % occupied.length];
    equipWeaponSlot(nextSlot, true);
  };

  window.addEventListener(
    'wheel',
    (e) => {
      const occupiedCount = player.weaponSlots.filter(Boolean).length;
      if (
        !keybindSettings.scrollWheelSwap ||
        keybindsOpen ||
        activeQuiz ||
        !pointerLocked ||
        isSpectating ||
        isLocalRespawning() ||
        occupiedCount <= 1
      ) {
        return;
      }
      if (Math.abs(e.deltaY) > 0) {
        const nowMs = performance.now();
        if (nowMs - lastWheelSwapAt < 90) return;
        lastWheelSwapAt = nowMs;
        switchLoadout(e.deltaY > 0 ? 1 : -1);
      }
    },
    { passive: true }
  );

  window.addEventListener('keydown', (e) => {
    if (isTypingInField() && listeningBindAction === null) return;
    if (listeningBindAction !== null) {
      handleActionInputDown(e.code, e);
      return;
    }
    const wasDown = keys.has(e.code);
    keys.add(e.code);
    if (e.code === keybindSettings.binds.scoreboard) e.preventDefault();
    if (e.repeat || wasDown) return;
    handleActionInputDown(e.code, e);
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
    handleActionInputUp(e.code);
  });

  window.addEventListener('blur', () => {
    keys.clear();
    mouseDownLeft = false;
    if (beamFiring) stopSentinelBeam();
    stopGrapple();
    document.getElementById('scoreboard')?.classList.remove('show');
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    postFx.resize(window.innerWidth, window.innerHeight);
  });
}

// ---------------------------------------------------------------------------
// Main Loop
// ---------------------------------------------------------------------------
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, clock.getDelta());
  const elapsed = clock.elapsedTime;

  sharedLightUniforms.uTime.value = elapsed;

  if (previewRenderer && previewScene && previewCamera && !document.getElementById('overlay')!.classList.contains('hidden')) {
    if (previewRoot) previewRoot.rotation.y = Math.sin(elapsed * 0.9) * 0.55;
    previewMixer?.update(dt);
    previewRenderer.render(previewScene, previewCamera);
  }

  const respawning = isLocalRespawning();

  if (respawning) {
    fpSentinelRig.update(false, false, 0, dt, elapsed);
    fpPrismBeam.hide();
    AudioFX.updateSentinelBeam('local', { active: false, focus: beamFocus, isLocal: true, dt });
    gunGroup.visible = false;
    localWhipRope.setVisible(false);
    leftGrappleArm.pivot.visible = false;
    muzzleFlashMesh.visible = false;
    muzzleFlashLight.intensity = 0;
    zoomAmount = 0;
    const orbAng = elapsed * 0.35;
    camera.position.set(Math.cos(orbAng) * 95, 48, Math.sin(orbAng) * 95);
    camera.lookAt(0, 0, 0);
  } else if (isSpectating) {
    if (pointerLocked) {
      const fwd = getForwardVector();
      const right = new THREE.Vector3(Math.cos(player.yaw), 0, -Math.sin(player.yaw));
      const fly = new THREE.Vector3();
      if (isActionDown('moveForward')) fly.add(fwd);
      if (isActionDown('moveBack')) fly.sub(fwd);
      if (isActionDown('moveRight')) fly.add(right);
      if (isActionDown('moveLeft')) fly.sub(right);
      if (isActionDown('jump')) fly.y += 1;
      if (isActionDown('fastFall')) fly.y -= 1;
      if (fly.lengthSq() > 0) fly.normalize();

      const flySpeed = isActionDown('sprint') ? 36.0 : 22.0;
      player.vel.lerp(fly.multiplyScalar(flySpeed), Math.min(1, dt * 10));

      const firingActive = beamFiring && beamFuel > 0;
      if (firingActive) {
        player.vel.addScaledVector(fwd, -11.5 * dt);
      }

      const subSteps = 3;
      const subDt = dt / subSteps;
      for (let s = 0; s < subSteps; s++) {
        player.pos.addScaledVector(player.vel, subDt);

        // Keep 3x Sentinel outside the main Central Atrium asteroid, while allowing entry into small asteroids
        const centerDist = player.pos.length();
        if (centerDist < 46.5) {
          if (centerDist < 0.001) player.pos.set(0, 47.5, 0);
          else player.pos.setLength(46.5);
        }

        // Collide with outer asteroid walls using r=1.65 so Sentinel can fly inside small caves
        const sample = sampleWorldField(asteroids, player.pos.x, player.pos.y, player.pos.z);
        if (sample.val > -1.65 && sample.asteroid) {
          const n = sampleWorldNormal(sample.asteroid, player.pos.x, player.pos.y, player.pos.z);
          const nVec = new THREE.Vector3(n.x, n.y, n.z);
          player.pos.addScaledVector(nVec, sample.val + 1.65);
          const vn = player.vel.dot(nVec);
          if (vn < 0) player.vel.addScaledVector(nVec, -vn);
        }
      }

      camera.position.copy(player.pos);
      camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
      camera.updateMatrixWorld(true);

      fpSentinelRig.update(true, firingActive, beamFocus, dt, elapsed);
      AudioFX.updateSentinelBeam('local', { active: firingActive, focus: beamFocus, isLocal: true, dt });

      // Last Prism Death Ray firing, recoil, focus, and hitscan damage (18s savable fuel, infinite range)
      if (firingActive) {
        beamFuel = Math.max(0, beamFuel - dt);
        beamFocus = Math.min(1.0, beamFocus + dt * 0.72);
        prismSpinAngle += dt * (2.8 + 19.2 * beamFocus * beamFocus);

        const muzzlePos = fpSentinelRig.getMuzzleWorldPos(new THREE.Vector3());
        const camRightVec = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
        const camUpVec = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);

        const asteroidMeshes: THREE.Object3D[] = asteroids.map((a) => a.mesh);
        const rcTargets: THREE.Object3D[] = [...asteroidMeshes];
        remotePlayers.forEach((rp) => {
          if (!rp.group.visible) return;
          rp.group.updateMatrixWorld(true);
          if (rp.sentinelHitbox.visible) rcTargets.push(rp.sentinelHitbox);
          else rcTargets.push(rp.headHitbox, rp.bodyHitbox);
        });
        const rc = new THREE.Raycaster(player.pos, fwd, 0.5, SENTINEL_BEAM_MAX_RANGE);
        const hits = rc.intersectObjects(rcTargets, false);
        const endPt = hits.length > 0 ? hits[0].point : player.pos.clone().addScaledVector(fwd, 2800);

        fpPrismBeam.update({
          muzzlePos,
          endPt,
          dir: fwd,
          right: camRightVec,
          up: camUpVec,
          focus: beamFocus,
          elapsed,
          spinAngle: prismSpinAngle,
          hasHit: hits.length > 0,
          raycastSubRay: (rayDir, outEnd) => {
            const subRc = new THREE.Raycaster(player.pos, rayDir, 0.5, SENTINEL_BEAM_MAX_RANGE);
            const subHits = subRc.intersectObjects(asteroidMeshes, false);
            if (subHits.length > 0) outEnd.copy(subHits[0].point);
            else outEnd.copy(muzzlePos).addScaledVector(rayDir, 2800);
          },
        });

        const focused = beamFocus >= SENTINEL_BEAM_FOCUS_THRESHOLD;
        if (focused && !wasBeamFocused) {
          player.recoil = 0.85;
          triggerExplosionShake(0.75, 0.18, 0.35);
          triggerFovPunch(7.5, 0.28);
          AudioFX.sentinelFocusExplosion();
          spawnSentinelFocusExplosion(muzzlePos.clone().addScaledVector(fwd, 0.7), fwd);
        }
        wasBeamFocused = focused;

        beamHitTimer -= dt;
        beamCarveTimer -= dt;
        beamImpactSparkTimer -= dt;

        // Only damage players, drill asteroid tunnels, and emit chunks/sparks once Prism reaches full focus
        if (focused) {
          player.recoil = Math.max(player.recoil, 0.16);
          addCameraShake(dt * 0.42);
          if (hits.length > 0 && hits[0].object.userData?.isRemotePlayer && beamHitTimer <= 0) {
            beamHitTimer = 0.14;
            triggerHitmarker(false);
            AudioFX.hit(false);
            room?.send('beam_hit', { targetId: hits[0].object.userData.playerId });
          } else if (hits.length > 0 && hits[0].object.userData?.isAsteroid && beamCarveTimer <= 0) {
            const astIndex = asteroids.findIndex((a) => a.mesh === hits[0].object);
            if (astIndex >= 1 && !asteroids[astIndex].isCenter) {
              beamCarveTimer = 0.22;
              const carvePt = endPt.clone().addScaledVector(fwd, 0.85);
              let hitNrm = endPt
                .clone()
                .sub(
                  new THREE.Vector3(
                    asteroids[astIndex].center.x,
                    asteroids[astIndex].center.y,
                    asteroids[astIndex].center.z
                  )
                )
                .normalize();
              if (hits[0].face) {
                hitNrm = hits[0].face.normal
                  .clone()
                  .transformDirection(hits[0].object.matrixWorld)
                  .normalize();
                if (hitNrm.dot(fwd) > 0) hitNrm.negate();
              }
              room?.send('carve_asteroid', {
                astIndex,
                x: +carvePt.x.toFixed(2),
                y: +carvePt.y.toFixed(2),
                z: +carvePt.z.toFixed(2),
                r: 3.2,
                nx: +hitNrm.x.toFixed(3),
                ny: +hitNrm.y.toFixed(3),
                nz: +hitNrm.z.toFixed(3),
              });
            }
          } else if (hits.length > 0 && beamImpactSparkTimer <= 0) {
            beamImpactSparkTimer = 0.1;
            const sparkCol = new THREE.Color().setHSL((elapsed * 1.15) % 1, 0.85, 0.6).getHex();
            spawnImpactParticles(endPt, sparkCol, 4);
          }
        }

        beamSyncTimer -= dt;
        if (beamSyncTimer <= 0) {
          beamSyncTimer = 0.05;
          room?.send('beam_state', {
            active: true,
            focus: +beamFocus.toFixed(2),
            ex: +endPt.x.toFixed(2),
            ey: +endPt.y.toFixed(2),
            ez: +endPt.z.toFixed(2),
          });
        }
      } else {
        beamFocus = Math.max(0, beamFocus - dt * 2.8);
        wasBeamFocused = false;
        fpPrismBeam.hide();
      }

      if (beamFuel <= 0) {
        stopSentinelBeam();
        isSpectating = false;
        fpSentinelRig.update(false, false, 0, dt, elapsed);
        sentinelGraceUntil = Date.now() + 800;
        gunGroup.visible = true;
        room?.send('sentinel_expire', { x: player.pos.x, y: player.pos.y, z: player.pos.z });
        showBanner('SENTINEL FUEL DEPLETED — BACK TO DRIFTER FORM', '#00e5ff', 2.8);
      }
    } else {
      camera.position.copy(player.pos);
      camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
      camera.updateMatrixWorld(true);
      fpSentinelRig.update(true, false, beamFocus, dt, elapsed);
      fpPrismBeam.hide();
      AudioFX.updateSentinelBeam('local', { active: false, focus: beamFocus, isLocal: true, dt });
    }
  } else {
    fpSentinelRig.update(false, false, 0, dt, elapsed);
    fpPrismBeam.hide();
    AudioFX.updateSentinelBeam('local', { active: false, focus: beamFocus, isLocal: true, dt });
    if (pointerLocked && !activeQuiz) {
      stepPhysics(dt);
    } else if (activeQuiz) {
      player.vel.multiplyScalar(Math.max(0, 1 - dt * 5));
    }
    // Camera sync
    camera.position.copy(player.pos);
    camera.rotation.set(player.pitch, player.yaw, 0, 'YXZ');
  }

  // Decay & apply camera shake, swing rumble, swing bank roll, weapon recoil, and landing dip
  if (aftershockTimer > 0) {
    aftershockTimer -= dt;
    if (aftershockTimer <= 0) {
      addCameraShake(aftershockTrauma);
      aftershockTrauma = 0;
    }
  }
  recoilPitchOffset += (0 - recoilPitchOffset) * Math.min(1, dt * 11);
  recoilYawKick += (0 - recoilYawKick) * Math.min(1, dt * 13);
  vmRecoilZ += (0 - vmRecoilZ) * Math.min(1, dt * 13);
  vmRecoilPitch += (0 - vmRecoilPitch) * Math.min(1, dt * 13);
  landingPitchDip += (0 - landingPitchDip) * Math.min(1, dt * 11);
  cameraShakeTrauma = Math.max(0, cameraShakeTrauma - dt * 2.05);
  fovPunchOffset = Math.abs(fovPunchOffset) <= fovPunchDecay * dt
    ? 0
    : fovPunchOffset - Math.sign(fovPunchOffset) * fovPunchDecay * dt;

  let swingRumble = 0;
  let targetSwingRoll = 0;
  if (!respawning && !isSpectating && player.grapple.active) {
    const speed = player.vel.length();
    const dist = player.pos.distanceTo(player.grapple.point);
    const stretch = Math.max(0, dist - player.grapple.restLen);
    swingRumble = Math.min(0.36, Math.max(0, (speed - 14) / 36) * 0.24 + Math.min(0.12, stretch * 0.006));
    const camRightLatX = Math.cos(player.yaw);
    const camRightLatZ = -Math.sin(player.yaw);
    const lateralSpeed = player.vel.x * camRightLatX + player.vel.z * camRightLatZ;
    targetSwingRoll = Math.max(-0.075, Math.min(0.075, (-lateralSpeed / 48) * 0.065)) * (1 - zoomAmount * 0.72);
  }
  swingRoll += (targetSwingRoll - swingRoll) * Math.min(1, dt * 8.5);

  if (!respawning) {
    const totalTrauma = Math.min(1, Math.hypot(cameraShakeTrauma, swingRumble));
    const shakePow = totalTrauma * totalTrauma;
    const st = elapsed * 58 + shakeSeed;
    const sPitch = (Math.sin(st * 1.13) * 0.6 + Math.sin(st * 2.71 + 1.4) * 0.4) * THREE.MathUtils.degToRad(4.2) * shakePow;
    const sYaw = (Math.sin(st * 1.37 + 2.1) * 0.6 + Math.cos(st * 2.33 + 0.7) * 0.4) * THREE.MathUtils.degToRad(2.6) * shakePow;
    const sRoll = (Math.sin(st * 1.61 + 0.9) * 0.6 + Math.sin(st * 3.07 + 2.8) * 0.4) * THREE.MathUtils.degToRad(4.2) * shakePow;

    const viewPitch = Math.max(-Math.PI * 0.49, Math.min(Math.PI * 0.49, player.pitch + recoilPitchOffset - landingPitchDip + sPitch));
    const viewYaw = player.yaw + recoilYawKick + sYaw;
    const viewRoll = swingRoll + sRoll;
    camera.rotation.set(viewPitch, viewYaw, viewRoll, 'YXZ');

    if (shakePow > 0.0005) {
      const pX = (Math.sin(st * 1.9 + 0.4) * 0.6 + Math.cos(st * 3.4) * 0.4) * 0.06 * shakePow;
      const pY = (Math.cos(st * 2.1 + 1.7) * 0.6 + Math.sin(st * 3.1) * 0.4) * 0.06 * shakePow;
      const pZ = -0.1 * shakePow;
      camRightScratch.set(1, 0, 0).applyQuaternion(camera.quaternion);
      camUpScratch.set(0, 1, 0).applyQuaternion(camera.quaternion);
      camFwdScratch.set(0, 0, -1).applyQuaternion(camera.quaternion);
      camera.position.addScaledVector(camRightScratch, pX);
      camera.position.addScaledVector(camUpScratch, pY);
      camera.position.addScaledVector(camFwdScratch, pZ);
    }
  }

  remotePlayers.forEach((rp) => {
    if (rp.group.visible) rp.tick(dt, camera.position);
  });

  if (activeQuiz) {
    const qHpEl = document.getElementById('quiz-hp');
    if (qHpEl) {
      const curHp = Math.max(0, Math.ceil(player.hp));
      qHpEl.textContent = `HP ${curHp}/${player.maxHp}`;
      qHpEl.classList.toggle('low', curHp <= 2 || player.damagePulse > 0.15);
    }
  }

  if (activeQuiz && !activeQuiz.answered) {
    const now = Date.now();
    const bar = document.getElementById('quiz-timer-bar') as HTMLElement | null;
    const numEl = document.getElementById('quiz-timer-num');
    const fb = document.getElementById('quiz-feedback');
    if (now < activeQuiz.unlockAt) {
      const remRead = Math.max(0, activeQuiz.unlockAt - now);
      const fillPct =
        activeQuiz.readDelayMs > 0
          ? Math.min(100, ((activeQuiz.readDelayMs - remRead) / activeQuiz.readDelayMs) * 100)
          : 100;
      if (bar) {
        bar.style.width = `${fillPct.toFixed(1)}%`;
        bar.style.background = '#00e5ff';
      }
      if (numEl) {
        numEl.textContent = `READ ${(remRead / 1000).toFixed(1)}s`;
        numEl.style.color = '#ffab00';
      }
      if (fb) {
        fb.textContent = `READ QUESTION — ANSWERS UNLOCK IN ${(remRead / 1000).toFixed(1)}s`;
        fb.style.color = '#00e5ff';
        fb.style.display = 'block';
      }
    } else {
      if (!activeQuiz.unlocked) {
        activeQuiz.unlocked = true;
        document.querySelectorAll<HTMLButtonElement>('.quiz-btn').forEach((btn) => {
          btn.disabled = false;
          btn.classList.remove('read-lock');
        });
        if (fb) {
          fb.textContent = '';
          fb.style.display = 'none';
        }
      }
      const remMs = Math.max(0, activeQuiz.expiresAt - now);
      if (bar) {
        const pct = Math.max(0, Math.min(100, (remMs / activeQuiz.durationMs) * 100));
        bar.style.width = `${pct.toFixed(1)}%`;
        bar.style.background =
          remMs <= 4000 ? '#ff2a85' : 'linear-gradient(90deg, #00e5ff, #ffab00, #ff2a85)';
      }
      if (numEl) {
        numEl.textContent = `${(remMs / 1000).toFixed(1)}s`;
        numEl.style.color = remMs <= 4000 ? '#ff2a85' : '#00e5ff';
      }
    }
  }

  const quizOpen = Boolean(activeQuiz);
  sharedLightUniforms.uFlashPos.value.copy(respawning ? camera.position : player.pos);
  sharedLightUniforms.uFlashDir.value.copy(getForwardVector());
  sharedLightUniforms.uFlashOn.value = !respawning && player.flashlightOn ? 1.0 : 0.0;

  // Dynamic Speed FOV + 2x Zoom + Scope Overlay
  const wantZoom = isActionDown('zoom') && pointerLocked && !isSpectating && !respawning && !quizOpen && !player.reloading;
  zoomAmount += ((wantZoom ? 1 : 0) - zoomAmount) * Math.min(1, dt * 12);
  const zoomMult = 1 + zoomAmount;
  const baseFov = respawning
    ? 64
    : isSpectating
      ? 68
      : 80 + Math.min(18, (player.vel.length() / 46) * 18) * (1 - zoomAmount * 0.85) + fovPunchOffset;
  const targetFov = Math.max(25, Math.min(130, baseFov / (isSpectating || respawning || quizOpen ? 1 : zoomMult)));
  if (Math.abs(targetFov - camera.fov) > 0.05) {
    camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 10);
    camera.updateProjectionMatrix();
  }

  const activeWeapon = WEAPONS[player.weaponId];
  const scoped = Boolean(activeWeapon.hasScope) && zoomAmount > 0.35 && !isSpectating && !respawning && !quizOpen;
  const scopeOverlayEl = document.getElementById('scope-overlay');
  const reticleWrapEl = document.getElementById('reticle-wrap');
  const zoomBadgeEl = document.getElementById('zoom-badge');
  if (scopeOverlayEl && reticleWrapEl && zoomBadgeEl) {
    if (scoped) {
      scopeOverlayEl.style.display = 'flex';
      scopeOverlayEl.style.setProperty('--scope-color', activeWeapon.hex);
      document.getElementById('scope-weapon')!.textContent = activeWeapon.name;
      document.getElementById('scope-zoom')!.textContent = `ZOOM ${zoomMult.toFixed(1)}X`;
      const scopeTargets: THREE.Object3D[] = asteroids.map((a) => a.mesh);
      remotePlayers.forEach((rp) => {
        if (!rp.group.visible) return;
        if (rp.sentinelHitbox.visible) scopeTargets.push(rp.sentinelHitbox);
        else scopeTargets.push(rp.headHitbox, rp.bodyHitbox);
      });
      const scopeRc = new THREE.Raycaster(player.pos, getForwardVector(), 0.5, 260);
      const scopeHits = scopeRc.intersectObjects(scopeTargets, false);
      document.getElementById('scope-range')!.textContent =
        scopeHits.length > 0 ? `${Math.round(scopeHits[0].distance)}m` : '>260m';
      reticleWrapEl.style.display = 'none';
      zoomBadgeEl.style.display = 'none';
    } else {
      scopeOverlayEl.style.display = 'none';
      reticleWrapEl.style.display = respawning || quizOpen ? 'none' : 'block';
      zoomBadgeEl.style.display =
        !isSpectating && !respawning && !quizOpen && zoomAmount > 0.12 ? 'block' : 'none';
      if (!isSpectating && !respawning && !quizOpen && zoomAmount > 0.12) {
        zoomBadgeEl.textContent = `ZOOM ${zoomMult.toFixed(1)}X`;
      }
    }
  }
  gunGroup.visible = !isSpectating && !respawning && !quizOpen && !scoped;

  if (muzzleFlashTimer > 0) {
    muzzleFlashTimer -= dt;
    if (muzzleFlashTimer <= 0) {
      muzzleFlashMesh.visible = false;
      muzzleFlashLight.intensity = 0;
    }
  }

  // Weapon timers & viewmodel animation
  player.fireCooldown = Math.max(0, player.fireCooldown - dt);
  player.recoil = Math.max(0, player.recoil - dt * 7.5);
  player.damagePulse = Math.max(0, player.damagePulse - dt * 2.5);

  if (player.reloading) {
    player.reloadTimer -= dt;
    if (player.reloadTimer <= 0) {
      player.reloading = false;
      player.ammo = WEAPONS[player.weaponId].magSize;
      player.ammoBySlot[player.activeSlot] = player.ammo;
      player.ammoByWeapon[player.weaponId] = player.ammo;
    }
  }

  if ((mouseDownLeft || isActionDown('fire')) && pointerLocked && !respawning && !quizOpen && !isSpectating && WEAPONS[player.weaponId].autoFire) {
    fireWeapon();
  }

  camera.updateMatrixWorld(true);
  camFwdScratch.set(0, 0, -1).applyQuaternion(camera.quaternion);
  camUpScratch.set(0, 1, 0).applyQuaternion(camera.quaternion);
  AudioFX.updateListener(camera.position, camFwdScratch, camUpScratch);

  if (viewmodelMesh) {
    const sway = Math.sin(elapsed * 8) * Math.min(1, player.vel.length() / 20) * 0.015;
    gunGroup.position.set(0.34 + sway, -0.27 - vmRecoilZ * 0.35, -0.56 + vmRecoilZ);
    const targetQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(vmRecoilPitch - (player.reloading ? 0.65 : 0), 0, 0, 'YXZ')
    );
    gunGroup.quaternion.slerp(targetQuat, Math.min(1, dt * 16));
    gunGroup.updateMatrixWorld(true);
  }

  // Left-hand Grapple Launcher Arm & Volumetric Whipping Rope (right-hand gun stays free to aim)
  const grappleVisualActive = player.grapple.active && !respawning && !isSpectating && !quizOpen;
  const targetRaise = grappleVisualActive ? 1 : 0;
  player.grapple.armRaise += (targetRaise - player.grapple.armRaise) * Math.min(1, dt * 11);
  if (Math.abs(targetRaise - player.grapple.armRaise) < 0.01) player.grapple.armRaise = targetRaise;
  const showArm = !respawning && !isSpectating && !quizOpen && player.grapple.armRaise > 0.02;
  leftGrappleArm.pivot.visible = showArm;
  if (showArm) {
    leftGrappleArm.pivot.position.lerpVectors(grappleStowedPos, grappleRaisedPos, player.grapple.armRaise);
    if (grappleVisualActive) {
      leftGrappleArm.pivot.updateMatrixWorld(true);
      leftGrappleArm.pivot.getWorldPosition(grappleNozzleScratch);
      grappleToHookScratch.subVectors(player.grapple.point, grappleNozzleScratch);
      if (grappleToHookScratch.lengthSq() > 0.001) {
        grappleLookMatScratch.lookAt(grappleNozzleScratch, player.grapple.point, camUpScratch);
        grappleTargetQuatScratch.setFromRotationMatrix(grappleLookMatScratch);
        // Convert desired world rotation into camera-local rotation
        const invCamQ = camera.quaternion.clone().invert();
        grappleTargetQuatScratch.premultiply(invCamQ);
        leftGrappleArm.pivot.quaternion.slerp(grappleTargetQuatScratch, Math.min(1, dt * 22));
      }
    } else {
      grappleTargetQuatScratch.setFromEuler(new THREE.Euler(-0.3, -0.1, 0, 'YXZ'));
      leftGrappleArm.pivot.quaternion.slerp(grappleTargetQuatScratch, Math.min(1, dt * 10));
    }
    leftGrappleArm.pivot.updateMatrixWorld(true);
  }

  if (grappleVisualActive) {
    player.grapple.elapsed += dt;
    leftGrappleArm.nozzle.getWorldPosition(grappleNozzleScratch);
    localWhipRope.update(
      grappleNozzleScratch,
      player.grapple.point,
      camera.position,
      player.grapple.elapsed,
      player.grapple.seed
    );
  } else {
    localWhipRope.setVisible(false);
  }

  // Animated props, tokens, pickups
  for (const ap of animatedProps) {
    if (ap.rotSpeed) {
      ap.mesh.rotation.x += ap.rotSpeed.x * dt;
      ap.mesh.rotation.y += ap.rotSpeed.y * dt;
      ap.mesh.rotation.z += ap.rotSpeed.z * dt;
    }
    if (ap.bobAmp && ap.bobSpeed !== undefined) {
      const base = ap.baseY ?? 0;
      ap.mesh.position.y = base + Math.sin(elapsed * ap.bobSpeed + (ap.bobPhase ?? 0)) * ap.bobAmp;
    }
  }
  tokenVisuals.forEach((tv) => {
    tv.group.rotation.y += dt * 1.6;
    tv.group.position.y = tv.basePos.y + Math.sin(elapsed * 2.6 + tv.basePos.x) * 0.25;
  });
  pickupVisuals.forEach((pv) => {
    const phase = pv.pos.x * 0.15 + pv.pos.z * 0.15;
    pv.core.rotation.y += dt * 2.2;
    pv.core.rotation.z = Math.sin(elapsed * 1.8 + phase) * 0.12;
    pv.core.position.y = Math.sin(elapsed * 2.8 + phase) * 0.28;
    pv.ring.rotation.z += dt * 1.5;
    pv.ring.position.y = -0.35 + Math.sin(elapsed * 2.8 + phase + 0.6) * 0.14;
    if (!respawning && !isSpectating && !quizOpen && pv.group.visible && player.pos.distanceTo(pv.pos) < 3.0 && pointerLocked) {
      room?.send('claim_pickup', { pickupId: pv.id });
    }
  });
  if (gameMode === 'gauntlet') {
    for (const cube of gauntletState.grappleMeshes) {
      cube.rotation.y += dt * 1.8;
      cube.rotation.x += dt * 0.9;
    }
  }
  droneVisuals.forEach((dv) => {
    if (!dv.initialized || !dv.group.visible) return;
    dv.currentAngle += dt * 0.45;
    dv.currentAngle += (dv.targetAngle - dv.currentAngle) * Math.min(1, dt * 6);
    dv.group.position.set(
      dv.orbitCenter.x + Math.cos(dv.currentAngle) * dv.orbitRadius,
      dv.orbitCenter.y + dv.height + Math.sin(dv.currentAngle * 2) * 2.2,
      dv.orbitCenter.z + Math.sin(dv.currentAngle) * dv.orbitRadius
    );
    dv.group.lookAt(dv.orbitCenter);
  });

  // Atrium Capture Ring check (seal all wallet tokens)
  bankCooldownTimer = Math.max(0, bankCooldownTimer - dt);
  if (gameMode === 'ctf' && !respawning && !quizOpen && localWalletTokens > 0 && room) {
    const distXZ = Math.hypot(player.pos.x, player.pos.z);
    if (distXZ < 6.0 && Math.abs(player.pos.y + 10.5) < 4.5 && bankCooldownTimer <= 0) {
      bankCooldownTimer = 0.75;
      room.send('capture_token');
    }
  }
  if (captureRingMesh) {
    captureRingMesh.rotation.z += dt * 0.6;
    if (localWalletTokens > 0) {
      const pulse = 1.0 + Math.sin(elapsed * 6.5) * 0.14;
      captureRingMesh.scale.setScalar(pulse);
      (captureRingMesh.material as THREE.MeshBasicMaterial).color.setHex(0x00ffaa);
    } else {
      captureRingMesh.scale.setScalar(1.0);
      (captureRingMesh.material as THREE.MeshBasicMaterial).color.setHex(0x00e5ff);
    }
  }

  for (let i = damagePopups.length - 1; i >= 0; i--) {
    const dp = damagePopups[i];
    dp.life -= dt;
    dp.sprite.position.y += dp.velY * dt;
    (dp.sprite.material as THREE.SpriteMaterial).opacity = Math.max(0, dp.life / dp.maxLife);
    if (dp.life <= 0) {
      scene.remove(dp.sprite);
      (dp.sprite.material as THREE.SpriteMaterial).map?.dispose();
      dp.sprite.material.dispose();
      damagePopups.splice(i, 1);
    }
  }

  // Practice Target flash
  if (practiceTarget && practiceTarget.hitFlash > 0) {
    practiceTarget.hitFlash = Math.max(0, practiceTarget.hitFlash - dt);
  }

  // Gauntlet progression
  if (gameMode === 'gauntlet' && pointerLocked) {
    if (!gauntletState.started && player.pos.z < gauntletState.startZ) {
      gauntletState.started = true;
    }
    if (gauntletState.started && !gauntletState.finished) {
      gauntletState.timer += dt;
      if (player.pos.z < gauntletState.finishZ && gauntletState.targetsHit >= gauntletState.totalTargets) {
        gauntletState.finished = true;
        if (gauntletState.bestTime === null || gauntletState.timer < gauntletState.bestTime) {
          gauntletState.bestTime = gauntletState.timer;
        }
        AudioFX.capture(true);
        showBanner(`GAUNTLET COMPLETE: ${gauntletState.timer.toFixed(2)}s (BEST: ${gauntletState.bestTime.toFixed(2)}s)`, '#c6ff00', 5.0);
      }
    }
  }

  // Tracers & Particles
  for (let i = tracers.length - 1; i >= 0; i--) {
    const t = tracers[i];
    t.life -= dt;
    (t.line.material as THREE.LineBasicMaterial).opacity = Math.max(0, t.life / 0.14);
    if (t.life <= 0) {
      scene.remove(t.line);
      t.line.geometry.dispose();
      tracers.splice(i, 1);
    }
  }
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life -= dt;
    p.vel.y -= (p.gravity ?? 18) * dt;
    if (p.drag && p.drag > 0) {
      const d = Math.max(0, 1 - p.drag * dt);
      p.vel.multiplyScalar(d);
    }
    p.mesh.position.addScaledVector(p.vel, dt);
    if (p.bounce && asteroids.length > 0) {
      const samp = sampleWorldField(asteroids, p.mesh.position.x, p.mesh.position.y, p.mesh.position.z);
      if (samp.val > -0.15 && samp.asteroid) {
        const n = sampleWorldNormal(samp.asteroid, p.mesh.position.x, p.mesh.position.y, p.mesh.position.z);
        const vn = p.vel.x * n.x + p.vel.y * n.y + p.vel.z * n.z;
        if (vn < 0) {
          p.mesh.position.x += n.x * (samp.val + 0.16);
          p.mesh.position.y += n.y * (samp.val + 0.16);
          p.mesh.position.z += n.z * (samp.val + 0.16);
          p.vel.x = (p.vel.x - 1.55 * vn * n.x) * 0.65;
          p.vel.y = (p.vel.y - 1.55 * vn * n.y) * 0.65;
          p.vel.z = (p.vel.z - 1.55 * vn * n.z) * 0.65;
        }
      }
    }
    if (p.rotAccel) {
      p.rotSpeed = (p.rotSpeed ?? 0) + p.rotAccel * dt;
    }
    if (p.rotSpeed) {
      if (p.rotAxis) {
        p.mesh.rotateOnAxis(p.rotAxis, p.rotSpeed * dt);
      } else {
        p.mesh.rotation.y += p.rotSpeed * dt;
        p.mesh.rotation.x += p.rotSpeed * 0.7 * dt;
      }
    }
    const lifeFrac = p.maxLife
      ? Math.max(0.01, p.life / p.maxLife)
      : Math.max(0.01, p.life * 2.2);
    if (p.scaleVec) {
      p.mesh.scale.copy(p.scaleVec).multiplyScalar(lifeFrac * 1.15);
    } else if (p.baseScale !== undefined) {
      p.mesh.scale.setScalar(p.baseScale * lifeFrac);
    } else {
      p.mesh.scale.setScalar(lifeFrac);
    }
    if (p.life <= 0) {
      scene.remove(p.mesh);
      particles.splice(i, 1);
    }
  }

  for (let i = depositExplosions.length - 1; i >= 0; i--) {
    const ex = depositExplosions[i];
    ex.age += dt;
    const progress = Math.min(1, ex.age / ex.duration);
    const easeOut = 1 - Math.pow(1 - progress, 3);
    ex.ring.scale.setScalar(1 + easeOut * (ex.maxRadius - 1));
    (ex.ring.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.92 * (1 - progress));

    const flashT = Math.min(1, progress / 0.55);
    ex.flash.scale.setScalar(0.8 + flashT * (ex.maxRadius * 0.48));
    (ex.flash.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.85 * (1 - flashT));
    ex.flash.visible = flashT < 1;

    ex.light.intensity = Math.max(0, ex.baseIntensity * (1 - progress));

    if (ex.age >= ex.duration) {
      scene.remove(ex.ring);
      ex.ring.geometry.dispose();
      (ex.ring.material as THREE.Material).dispose();
      scene.remove(ex.flash);
      ex.flash.geometry.dispose();
      (ex.flash.material as THREE.Material).dispose();
      scene.remove(ex.light);
      depositExplosions.splice(i, 1);
    }
  }

  // Smooth animated heist tokens zipping from killed victim to killer
  const nowSec = performance.now() * 0.001;
  for (let i = flyingTokens.length - 1; i >= 0; i--) {
    const ft = flyingTokens[i];
    if (nowSec < ft.startAt) continue;

    let destPos: THREE.Vector3;
    if (ft.toId === room?.sessionId) {
      destPos = player.pos.clone().add(new THREE.Vector3(0, -0.45, 0));
    } else {
      const rp = remotePlayers.get(ft.toId);
      const sp = room?.state.players.get(ft.toId);
      destPos = rp
        ? rp.group.position.clone().add(new THREE.Vector3(0, 0.4, 0))
        : sp
          ? new THREE.Vector3(sp.x, sp.y + 0.4, sp.z)
          : ft.ctrl.clone();
    }

    const rawT = Math.min(1, (nowSec - ft.startAt) / ft.duration);
    const t = rawT * rawT * (3 - 2 * rawT);
    const invT = 1 - t;
    const pos = ft.p0
      .clone()
      .multiplyScalar(invT * invT)
      .addScaledVector(ft.ctrl, 2 * invT * t)
      .addScaledVector(destPos, t * t);

    ft.mesh.position.copy(pos);
    ft.mesh.rotation.y += dt * 10;
    ft.mesh.rotation.x += dt * 6;
    ft.mesh.scale.setScalar(0.75 + Math.sin(rawT * Math.PI) * 0.55);

    for (let k = ft.trailPts.length - 1; k > 0; k--) {
      ft.trailPts[k].copy(ft.trailPts[k - 1]);
    }
    ft.trailPts[0].copy(pos);
    ft.trail.geometry.setFromPoints(ft.trailPts);

    if (rawT >= 1) {
      spawnImpactParticles(destPos, 0xffab00, 6);
      if (ft.toId === room?.sessionId || ft.stepIdx % 2 === 0) {
        AudioFX.tokenZip(ft.stepIdx);
      }
      scene.remove(ft.mesh);
      (ft.mesh.material as THREE.Material).dispose();
      scene.remove(ft.trail);
      ft.trail.geometry.dispose();
      (ft.trail.material as THREE.Material).dispose();
      flyingTokens.splice(i, 1);
    }
  }

  // Timers
  if (bannerTimer > 0) {
    bannerTimer -= dt;
    if (bannerTimer <= 0) document.getElementById('banner')!.classList.remove('show');
  }
  if (hitmarkerTimer > 0) {
    hitmarkerTimer -= dt;
    if (hitmarkerTimer <= 0) document.getElementById('hitmarker')!.classList.remove('show');
  }

  // 30Hz Network State Sync (includes Giant Sentinel freecam)
  if (room && gameMode === 'ctf' && !respawning) {
    netSendAccum += dt;
    if (netSendAccum >= 0.033) {
      netSendAccum = 0;
      room.send('move', {
        x: +player.pos.x.toFixed(3),
        y: +player.pos.y.toFixed(3),
        z: +player.pos.z.toFixed(3),
        yaw: +player.yaw.toFixed(3),
        pitch: +player.pitch.toFixed(3),
        speed: +player.vel.length().toFixed(2),
        grappleActive: player.grapple.active,
        gx: +player.grapple.point.x.toFixed(2),
        gy: +player.grapple.point.y.toFixed(2),
        gz: +player.grapple.point.z.toFixed(2),
      });
    }
  }

  updateHUD();

  // Render with Post-Processing (UnrealBloom + Chromatic Aberration + Vignette)
  const voidProx = Math.max(0, Math.min(1, (-player.pos.y - 48) / 34));
  postFx.render({
    speedNorm: Math.min(1, player.vel.length() / 42),
    damagePulse: player.damagePulse,
    recoilPulse: player.recoil,
    voidProximity: voidProx,
    boostActive: Date.now() < player.surgeUntil || Date.now() < player.overdriveUntil,
    time: elapsed,
  });
}

// ---------------------------------------------------------------------------
// Boot Sequence
// ---------------------------------------------------------------------------
async function boot() {
  const bar = document.getElementById('boot-bar')!;
  const sub = document.getElementById('boot-sub')!;

  await Promise.all([
    Assets.preloadAll((pct, label) => {
      bar.style.width = `${pct}%`;
      sub.textContent = `LOADING ${label} (${pct}%)`;
    }),
    AudioFX.preloadAll(),
  ]);
  weaponIcons = generateWeaponIcons();

  try {
    const res = await fetch('/api/info');
    const info = await res.json();
    document.getElementById('lan-url')!.textContent = info.lanUrl;
    if (info.qrDataUrl) {
      const qr = document.getElementById('lan-qr') as HTMLImageElement;
      qr.src = info.qrDataUrl;
      qr.style.display = 'block';
    }
  } catch {
    document.getElementById('lan-url')!.textContent = window.location.origin;
  }

  initUI();
  setViewWeapon('pulse');
  buildArenaFromSeed(4072);

  document.getElementById('boot-screen')!.classList.add('hidden');
  animate();
}

void boot();
