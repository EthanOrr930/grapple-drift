import * as THREE from 'three';
import { Client, Room } from '@colyseus/sdk';
import { Assets } from './assets/assetLoader';
import {
  AnimatedProp,
  BuiltAsteroid,
  buildAtriumFixtures,
  buildEnvironmentalDetails,
  buildMarchingCubesGeometry,
  createStarfield,
  createTokenVisual,
  createTronAsteroidMaterial,
  TokenVisual,
} from './world/asteroidWorld';
import { generateWorldData } from '../../shared/worldGen';
import { PostProcessingPipeline } from './postprocessing/pipeline';
import { createRemotePlayerAvatar, RemotePlayerAvatar } from './entities/playerAvatar';
import type { LexiconRoomState } from '../../shared/schema/LexiconState';

const canvas = document.getElementById('proj-canvas') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050811);
const camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.2, 3500);

scene.add(new THREE.HemisphereLight(0x8ec5ff, 0x0b1020, 0.7));
const sun = new THREE.DirectionalLight(0xffffff, 0.9);
sun.position.set(80, 140, 60);
scene.add(sun);
createStarfield(scene);

const postFx = new PostProcessingPipeline(renderer, scene, camera);
const worldGroup = new THREE.Group();
scene.add(worldGroup);

let builtSeed = -1;
const tokenVisuals = new Map<string, TokenVisual>();
const remotePlayers = new Map<string, RemotePlayerAvatar>();
let projAnimatedProps: AnimatedProp[] = [];
let room: Room<LexiconRoomState> | null = null;

function rebuildArena(seed: number) {
  if (builtSeed === seed) return;
  builtSeed = seed;
  while (worldGroup.children.length > 0) {
    const obj = worldGroup.children[0];
    worldGroup.remove(obj);
  }
  projAnimatedProps = [];
  const data = generateWorldData(seed);
  const built: BuiltAsteroid[] = data.asteroids.map((a) => {
    const geo = buildMarchingCubesGeometry(a.field, a.N, a.voxelSize, a.center);
    const mat = createTronAsteroidMaterial(a.color, a.center, a.outerRadius);
    const mesh = new THREE.Mesh(geo, mat);
    worldGroup.add(mesh);
    return { ...a, mesh };
  });
  buildAtriumFixtures(worldGroup, built, projAnimatedProps);
  buildEnvironmentalDetails(worldGroup, built, projAnimatedProps, seed);
}

function showBanner(msg: string) {
  const el = document.getElementById('proj-banner')!;
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 4000);
}

async function init() {
  await Assets.preloadAll();

  try {
    const res = await fetch('/api/info');
    const info = await res.json();
    document.getElementById('proj-lan-url')!.textContent = info.lanUrl;
    if (info.qrDataUrl) {
      const img = document.getElementById('proj-qr') as HTMLImageElement;
      img.src = info.qrDataUrl;
      img.style.display = 'block';
    }
  } catch {
    // ignore
  }

  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
  const targetPort = location.port === '5173' ? '2567' : location.port;
  const wsHost = targetPort ? `${location.hostname}:${targetPort}` : location.hostname;
  const client = new Client(`${wsProto}://${wsHost}`);
  room = await client.joinOrCreate<LexiconRoomState>('lexicon', {
    isProjector: true,
  });

  room.onMessage(
    'tokens_banked',
    (d: { playerName: string; count: number; points: number; stackBonus?: number }) => {
      const bonus = d.stackBonus && d.stackBonus > 0 ? ` (+${d.stackBonus} STACK BONUS)` : '';
      showBanner(`${d.playerName.toUpperCase()} SEALED ${d.count} TOKEN${d.count > 1 ? 'S' : ''}! +${d.points}${bonus}`);
    }
  );

  room.onMessage(
    'tokens_stolen',
    (d: { attackerName: string; targetName: string; count: number }) => {
      showBanner(`${d.attackerName.toUpperCase()} SWIPED ${d.count} TOKEN${d.count > 1 ? 'S' : ''} FROM ${d.targetName.toUpperCase()}!`);
    }
  );

  room.onMessage(
    'round_complete',
    (d: { winnerName: string; winnerScore?: number }) => {
      showBanner(`MATCH WINNER: ${d.winnerName.toUpperCase()} (${d.winnerScore ?? 0} PTS)`);
    }
  );

  room.onStateChange((state) => {
    rebuildArena(state.worldSeed);

    const phraseEl = document.getElementById('proj-phrase')!;
    phraseEl.textContent =
      state.phase === 'lobby'
        ? 'LOBBY — WAITING FOR VIP HOST TO START MATCH'
        : 'TOKEN HEIST · STACK & BANK AT CENTRAL ATRIUM';

    const playersArr: Array<{ name: string; colorHex: string; walletTokens: number; score: number }> = [];
    const activeIds = new Set<string>();
    const nowProj = Date.now();
    state.players.forEach((p, id) => {
      activeIds.add(id);
      playersArr.push({
        name: p.name,
        colorHex: p.colorHex,
        walletTokens: p.walletTokens,
        score: p.score,
      });

      let av = remotePlayers.get(id);
      if (!av) {
        av = createRemotePlayerAvatar(id, p.name, p.avatarIndex, p.colorHex, scene);
        remotePlayers.set(id, av);
      }
      const alive = p.hp > 0 && p.respawnUntil <= nowProj;
      av.group.visible = alive;
      av.grappleLine.visible = alive && !p.spectating && p.grappleActive;
      av.updateFromState(0.05, {
        x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, speed: p.speed,
        weaponId: p.weaponId, carriedWord: p.carriedWord, carriedColor: p.carriedColor,
        walletTokens: p.walletTokens,
        grappleActive: alive && !p.spectating && p.grappleActive, gx: p.gx, gy: p.gy, gz: p.gz,
        name: p.name, colorHex: p.colorHex, spectating: alive && p.spectating,
        beamActive: alive && p.beamActive, beamFocus: p.beamFocus,
        beamEx: p.beamEx, beamEy: p.beamEy, beamEz: p.beamEz,
        sentinelShield: p.sentinelShield,
        sentinelMaxShield: p.sentinelMaxShield,
        sentinelRegenWait: p.sentinelRegenWait,
      });
    });

    for (const [id, av] of remotePlayers.entries()) {
      if (!activeIds.has(id)) {
        av.dispose();
        remotePlayers.delete(id);
      }
    }

    playersArr.sort((a, b) => b.score - a.score);
    document.getElementById('proj-standings')!.innerHTML =
      playersArr.length === 0
        ? '<div class="mono" style="color:#94a3b8;font-size:12px;">Waiting for drifters...</div>'
        : playersArr
            .map(
              (p) =>
                `<div class="row"><span style="color:${p.colorHex};font-weight:700;">${p.name}</span><span class="mono">${
                  p.walletTokens > 0 ? `[${p.walletTokens}T] ` : ''
                }${p.score}</span></div>`
            )
            .join('');

    const mins = Math.floor((state.roundTimeRemaining ?? 240) / 60);
    const secs = Math.floor((state.roundTimeRemaining ?? 240) % 60);
    const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    document.getElementById('proj-meta')!.textContent =
      `PHASE ${state.phase.toUpperCase()} · TIME ${timeStr} · SEED ${state.worldSeed} · ${playersArr.length} PLAYERS`;

    // Sync tokens
    const tokIds = new Set<string>();
    state.tokens.forEach((t, id) => {
      tokIds.add(id);
      if (!tokenVisuals.has(id)) {
        const tv = createTokenVisual(id, t.word, t.theme, t.fit, t.colorHex, { x: t.x, y: t.y, z: t.z }, t.hp, t.maxHp);
        worldGroup.add(tv.group);
        tokenVisuals.set(id, tv);
      }
    });
    for (const [id, tv] of tokenVisuals.entries()) {
      if (!tokIds.has(id)) {
        worldGroup.remove(tv.group);
        tokenVisuals.delete(id);
      }
    }
  });
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  postFx.resize(window.innerWidth, window.innerHeight);
});

const clock = new THREE.Clock();
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, clock.getDelta());
  const elapsed = clock.elapsedTime;

  const ang = elapsed * 0.14;
  camera.position.set(Math.cos(ang) * 165, 58 + Math.sin(elapsed * 0.2) * 16, Math.sin(ang) * 165);
  camera.lookAt(0, 0, 0);

  remotePlayers.forEach((rp) => {
    if (rp.group.visible) rp.tick(dt);
  });

  for (const ap of projAnimatedProps) {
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
    tv.group.rotation.y += dt * 1.4;
  });

  postFx.render({
    speedNorm: 0.25,
    damagePulse: 0,
    recoilPulse: 0,
    voidProximity: 0,
    boostActive: false,
    time: elapsed,
  });
}

void init();
animate();
