import type * as THREE from 'three';
import { WeaponId } from '../../../shared/lexiconData';

const SFX_KEYS = [
  'shoot_sniper',
  'shoot_rail',
  'shoot_carbine',
  'shoot_pulse',
  'shoot_burst',
  'shoot_scatter',
  'shoot_twin',
  'grapple',
  'warp_launch',
  'capture',
  'crystal_break',
  'crystal_hit',
  'land',
  'hit',
  'death',
  'jump',
  'reload',
  'sentinel_laser',
  'sentinel_focus',
] as const;

type SfxKey = (typeof SFX_KEYS)[number];

const CLIP_GAIN: Record<SfxKey, number> = {
  shoot_sniper: 0.96,
  shoot_rail: 0.9,
  shoot_scatter: 0.94,
  shoot_carbine: 0.82,
  shoot_twin: 0.82,
  shoot_pulse: 0.76,
  shoot_burst: 0.68,
  grapple: 0.86,
  warp_launch: 1.05,
  capture: 1.05,
  land: 0.56,
  hit: 0.86,
  death: 1.0,
  jump: 0.78,
  reload: 0.84,
  sentinel_laser: 0.84,
  sentinel_focus: 0.92,
  crystal_break: 0.96,
  crystal_hit: 0.84,
};

interface PlayOpts {
  pos?: THREE.Vector3;
  maxDistance?: number;
  spatialBlend?: number;
  volumeScale?: number;
  pitchScale?: number;
  pitchMin?: number;
  pitchMax?: number;
}

interface SentinelBeamHandle {
  isLocal: boolean;
  bus: GainNode;
  wetGain: GainNode | null;
  dryGain: GainNode | null;
  panner: PannerNode | null;
  focusSrc: AudioBufferSourceNode | null;
  focusGain: GainNode | null;
  laserSrc: AudioBufferSourceNode | null;
  laserGain: GainNode | null;
  wasActive: boolean;
}

class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private rawBuffers = new Map<string, ArrayBuffer>();
  private buffers = new Map<string, AudioBuffer>();
  private decodingKeys = new Set<string>();
  private sentinelBeams = new Map<string, SentinelBeamHandle>();
  private preloadPromise: Promise<void> | null = null;
  private listenerPos = { x: 0, y: 0, z: 0 };
  public muted = false;

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      this.decodePendingBuffers();
      return;
    }
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;

    this.ctx = new AC();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 0.52;

    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -10;
    this.compressor.knee.value = 16;
    this.compressor.ratio.value = 4;
    this.compressor.attack.value = 0.003;
    this.compressor.release.value = 0.12;

    this.masterGain.connect(this.compressor);
    this.compressor.connect(this.ctx.destination);
    this.decodePendingBuffers();
  }

  async preloadAll(): Promise<void> {
    if (this.preloadPromise) return this.preloadPromise;
    this.preloadPromise = (async () => {
      await Promise.all(
        SFX_KEYS.map(async (key) => {
          try {
            const res = await fetch(`/audio/sfx/${key}.wav`);
            if (!res.ok) return;
            const buf = await res.arrayBuffer();
            this.rawBuffers.set(key, buf);
            if (this.ctx) {
              await this.decodeOne(key, buf);
            }
          } catch {
            // Silently keep procedural fallback if network/fetch fails
          }
        })
      );
    })();
    return this.preloadPromise;
  }

  private decodePendingBuffers() {
    if (!this.ctx) return;
    this.rawBuffers.forEach((raw, key) => {
      if (!this.buffers.has(key) && !this.decodingKeys.has(key)) {
        void this.decodeOne(key, raw);
      }
    });
  }

  private async decodeOne(key: string, raw: ArrayBuffer): Promise<void> {
    if (!this.ctx || this.buffers.has(key) || this.decodingKeys.has(key)) return;
    this.decodingKeys.add(key);
    try {
      const decoded = await this.ctx.decodeAudioData(raw.slice(0));
      this.buffers.set(key, decoded);
    } catch {
      // Leave fallback enabled if decode fails
    } finally {
      this.decodingKeys.delete(key);
    }
  }

  updateListener(pos: THREE.Vector3, forward: THREE.Vector3, up: THREE.Vector3) {
    this.listenerPos.x = pos.x;
    this.listenerPos.y = pos.y;
    this.listenerPos.z = pos.z;

    if (!this.ctx) return;
    const l = this.ctx.listener as AudioListener & {
      positionX?: AudioParam;
      positionY?: AudioParam;
      positionZ?: AudioParam;
      forwardX?: AudioParam;
      forwardY?: AudioParam;
      forwardZ?: AudioParam;
      upX?: AudioParam;
      upY?: AudioParam;
      upZ?: AudioParam;
      setPosition?: (x: number, y: number, z: number) => void;
      setOrientation?: (
        fx: number,
        fy: number,
        fz: number,
        ux: number,
        uy: number,
        uz: number
      ) => void;
    };
    const t = this.ctx.currentTime;
    if (l.positionX && l.positionY && l.positionZ) {
      l.positionX.setValueAtTime(pos.x, t);
      l.positionY.setValueAtTime(pos.y, t);
      l.positionZ.setValueAtTime(pos.z, t);
    } else if (l.setPosition) {
      l.setPosition(pos.x, pos.y, pos.z);
    }
    if (l.forwardX && l.forwardY && l.forwardZ && l.upX && l.upY && l.upZ) {
      l.forwardX.setValueAtTime(forward.x, t);
      l.forwardY.setValueAtTime(forward.y, t);
      l.forwardZ.setValueAtTime(forward.z, t);
      l.upX.setValueAtTime(up.x, t);
      l.upY.setValueAtTime(up.y, t);
      l.upZ.setValueAtTime(up.z, t);
    } else if (l.setOrientation) {
      l.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
    }
  }

  private routeOutput(node: AudioNode, gainVal: number, opts?: PlayOpts): boolean {
    if (!this.ctx || !this.masterGain) return false;
    const pos = opts?.pos;
    const blend = Math.max(0, Math.min(1, opts?.spatialBlend ?? (pos ? 1 : 0)));
    if (!pos || blend <= 0.001) {
      const g = this.ctx.createGain();
      g.gain.value = gainVal;
      node.connect(g);
      g.connect(this.masterGain);
      return true;
    }

    const maxDist = Math.max(4, opts?.maxDistance ?? 100);
    const dx = pos.x - this.listenerPos.x;
    const dy = pos.y - this.listenerPos.y;
    const dz = pos.z - this.listenerPos.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist >= maxDist) return false;

    const atten = Math.pow(1 - Math.max(0, Math.min(1, dist / maxDist)), 1.85);
    const totalGain = gainVal * atten;
    if (totalGain <= 0.0005) return false;

    const panner = this.ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'linear';
    panner.refDistance = 1;
    panner.maxDistance = maxDist;
    panner.rolloffFactor = 0;

    const pExt = panner as PannerNode & {
      setPosition?: (x: number, y: number, z: number) => void;
    };
    const t = this.ctx.currentTime;
    if (panner.positionX && panner.positionY && panner.positionZ) {
      panner.positionX.setValueAtTime(pos.x, t);
      panner.positionY.setValueAtTime(pos.y, t);
      panner.positionZ.setValueAtTime(pos.z, t);
    } else if (pExt.setPosition) {
      pExt.setPosition(pos.x, pos.y, pos.z);
    }

    const wet = this.ctx.createGain();
    wet.gain.value = totalGain * blend;
    node.connect(wet);
    wet.connect(panner);
    panner.connect(this.masterGain);

    if (blend < 0.999) {
      const dry = this.ctx.createGain();
      dry.gain.value = totalGain * (1 - blend);
      node.connect(dry);
      dry.connect(this.masterGain);
    }
    return true;
  }

  private playBuffer(key: SfxKey, opts: PlayOpts = {}): boolean {
    if (this.muted || !this.ctx || !this.masterGain) return false;
    const buf = this.buffers.get(key);
    if (!buf) {
      this.decodePendingBuffers();
      return false;
    }

    const gainVal = (CLIP_GAIN[key] ?? 1.0) * (opts.volumeScale ?? 1.0);
    const pMin = opts.pitchMin ?? 0.97;
    const pMax = opts.pitchMax ?? 1.03;
    const jitter = pMin + Math.random() * (pMax - pMin);
    const rate = Math.max(0.4, Math.min(2.2, jitter * (opts.pitchScale ?? 1.0)));

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;

    // Early-out silently if outside maxDistance so caller does not fall back to 2D synth
    if (opts.pos && (opts.spatialBlend ?? 1) > 0.001) {
      const maxDist = Math.max(4, opts.maxDistance ?? 100);
      const dist = Math.hypot(
        opts.pos.x - this.listenerPos.x,
        opts.pos.y - this.listenerPos.y,
        opts.pos.z - this.listenerPos.z
      );
      if (dist >= maxDist) return true;
    }

    if (!this.routeOutput(src, gainVal, opts)) return true;
    src.start(this.ctx.currentTime);
    return true;
  }

  private playTone(
    freqStart: number,
    freqEnd: number,
    duration: number,
    type: OscillatorType = 'sine',
    gainPeak = 0.4,
    delay = 0,
    opts?: PlayOpts
  ) {
    if (this.muted || !this.ctx || !this.masterGain) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freqStart), t0);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + duration);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gainPeak, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(g);
    if (!this.routeOutput(g, opts?.volumeScale ?? 1, opts)) {
      osc.disconnect();
      g.disconnect();
      return;
    }
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  private playNoise(duration: number, filterFreq = 1200, gainPeak = 0.25, opts?: PlayOpts) {
    if (this.muted || !this.ctx || !this.masterGain) return;
    const sampleRate = this.ctx.sampleRate;
    const len = Math.floor(sampleRate * duration);
    const buf = this.ctx.createBuffer(1, len, sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = filterFreq;
    const g = this.ctx.createGain();
    const t0 = this.ctx.currentTime;
    g.gain.setValueAtTime(gainPeak, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    src.connect(filter);
    filter.connect(g);
    if (!this.routeOutput(g, opts?.volumeScale ?? 1, opts)) {
      src.disconnect();
      filter.disconnect();
      g.disconnect();
      return;
    }
    src.start(t0);
  }

  private playShootSynth(weaponId: WeaponId, opts?: PlayOpts) {
    if (weaponId === 'scatter') {
      this.playNoise(0.18, 850, 0.5, opts);
      this.playTone(220, 55, 0.17, 'sawtooth', 0.45, 0, opts);
    } else if (weaponId === 'rail') {
      this.playTone(1400, 180, 0.24, 'sawtooth', 0.45, 0, opts);
      this.playTone(900, 120, 0.28, 'triangle', 0.35, 0.02, opts);
    } else if (weaponId === 'sniper') {
      this.playTone(1850, 140, 0.3, 'sawtooth', 0.5, 0, opts);
      this.playNoise(0.16, 1600, 0.3, opts);
    } else if (weaponId === 'burst') {
      this.playTone(760, 220, 0.075, 'square', 0.26, 0, opts);
    } else if (weaponId === 'carbine') {
      this.playTone(540, 130, 0.12, 'sawtooth', 0.34, 0, opts);
      this.playNoise(0.08, 1200, 0.22, opts);
    } else if (weaponId === 'twin') {
      this.playTone(880, 260, 0.1, 'triangle', 0.3, 0, opts);
      this.playTone(660, 210, 0.1, 'sawtooth', 0.22, 0.02, opts);
    } else {
      this.playTone(680, 160, 0.11, 'triangle', 0.36, 0, opts);
      this.playNoise(0.06, 2200, 0.15, opts);
    }
  }

  shoot(weaponId: WeaponId) {
    this.init();
    const key = (`shoot_${weaponId}` as SfxKey);
    if (this.playBuffer(key, { pitchMin: 0.97, pitchMax: 1.03 })) return;
    this.playShootSynth(weaponId);
  }

  shootAt(weaponId: WeaponId, pos: THREE.Vector3) {
    if (this.muted || !this.ctx) return;
    const key = (`shoot_${weaponId}` as SfxKey);
    const opts: PlayOpts = {
      pos,
      maxDistance: 165,
      spatialBlend: 0.95,
      pitchMin: 0.97,
      pitchMax: 1.03,
    };
    if (this.playBuffer(key, opts)) return;
    this.playShootSynth(weaponId, opts);
  }

  hit(headshot = false) {
    this.init();
    const played = this.playBuffer('hit', {
      pitchScale: headshot ? 1.22 : 1.0,
      pitchMin: 0.97,
      pitchMax: 1.04,
    });
    if (played) {
      if (headshot) {
        this.playTone(1550, 2200, 0.09, 'sine', 0.3);
      }
      return;
    }
    if (headshot) {
      this.playTone(1350, 1950, 0.09, 'sine', 0.42);
      this.playTone(1800, 2400, 0.11, 'triangle', 0.32, 0.03);
    } else {
      this.playTone(920, 480, 0.065, 'triangle', 0.28);
    }
  }

  grapple() {
    this.init();
    if (this.playBuffer('grapple', { pitchMin: 0.97, pitchMax: 1.03 })) return;
    this.playTone(280, 960, 0.13, 'sine', 0.34);
    this.playNoise(0.08, 2800, 0.14);
  }

  grappleAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 145,
      spatialBlend: 0.68,
      pitchMin: 0.97,
      pitchMax: 1.03,
    };
    if (this.playBuffer('grapple', opts)) return;
    this.playTone(280, 960, 0.13, 'sine', 0.34, 0, opts);
    this.playNoise(0.08, 2800, 0.14, opts);
  }

  crystalHitAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 115,
      spatialBlend: 1.0,
      pitchMin: 0.94,
      pitchMax: 1.06,
    };
    if (this.playBuffer('crystal_hit', opts)) return;
    this.playTone(1180, 460, 0.14, 'triangle', 0.32, 0, opts);
    this.playNoise(0.09, 2400, 0.22, opts);
  }

  crystalBreakAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 115,
      spatialBlend: 1.0,
      pitchMin: 0.94,
      pitchMax: 1.06,
    };
    if (this.playBuffer('crystal_break', opts)) return;
    this.playTone(1520, 210, 0.36, 'sawtooth', 0.4, 0, opts);
    this.playNoise(0.26, 1800, 0.34, opts);
  }

  landAt(pos: THREE.Vector3, intensity01: number, speed01: number, isLocal: boolean) {
    this.init();
    const clampedI = Math.max(0, Math.min(1, intensity01));
    const clampedS = Math.max(0, Math.min(1, speed01));
    const opts: PlayOpts = {
      pos,
      maxDistance: 55 + 60 * clampedS,
      spatialBlend: isLocal ? 0.65 : 0.85,
      volumeScale: 0.45 + 0.55 * clampedI,
      pitchScale: 1.12 - 0.24 * clampedI,
      pitchMin: 0.95,
      pitchMax: 1.05,
    };
    if (this.playBuffer('land', opts)) return;
    this.playTone(155, 48, 0.18, 'triangle', 0.42, 0, opts);
    this.playNoise(0.16, 420, 0.32, opts);
  }

  captureExplosionAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 320,
      spatialBlend: 0.92,
      pitchMin: 0.98,
      pitchMax: 1.02,
    };
    if (this.playBuffer('capture', opts)) return;
    this.playTone(140, 36, 0.5, 'sawtooth', 0.46, 0, opts);
    this.playNoise(0.38, 420, 0.4, opts);
  }

  warpLaunch() {
    this.init();
    if (this.playBuffer('warp_launch', { pitchMin: 0.97, pitchMax: 1.03 })) return;
    this.playTone(150, 1780, 0.85, 'sawtooth', 0.42);
    this.playNoise(0.55, 1100, 0.2);
  }

  doubleJumpAt(pos: THREE.Vector3, isLocal: boolean) {
    this.init();
    const opts: PlayOpts = isLocal
      ? {
          spatialBlend: 0,
          volumeScale: 1.04,
          pitchScale: 1.26,
          pitchMin: 0.97,
          pitchMax: 1.03,
        }
      : {
          pos,
          maxDistance: 60,
          spatialBlend: 0.85,
          volumeScale: 1.04,
          pitchScale: 1.26,
          pitchMin: 0.97,
          pitchMax: 1.03,
        };
    if (this.playBuffer('jump', opts)) return;
    this.playTone(340, 760, 0.14, 'sine', 0.26, 0, opts);
    this.playNoise(0.09, 1400, 0.12, opts);
  }

  tokenClaim() {
    this.init();
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      this.playTone(f, f * 1.03, 0.16, 'triangle', 0.3, i * 0.055);
    });
  }

  capture(win: boolean) {
    this.init();
    const notes = win ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : [440, 392, 349.23];
    notes.forEach((f, i) => {
      this.playTone(f, f, 0.28, 'triangle', 0.36, i * 0.08);
    });
  }

  pickup() {
    this.init();
    this.playTone(440, 880, 0.14, 'sine', 0.32);
    this.playTone(660, 1320, 0.16, 'triangle', 0.24, 0.05);
  }

  reload() {
    this.init();
    if (this.playBuffer('reload', { pitchMin: 0.97, pitchMax: 1.03 })) return;
    this.playTone(300, 420, 0.08, 'square', 0.16);
    this.playTone(420, 620, 0.09, 'square', 0.18, 0.12);
  }

  jump() {
    this.init();
    if (this.playBuffer('jump', { pitchMin: 0.96, pitchMax: 1.04 })) return;
    this.playTone(190, 380, 0.1, 'sine', 0.2);
  }

  damage() {
    this.init();
    if (
      this.playBuffer('hit', {
        pitchScale: 0.9,
        volumeScale: 1.08,
        pitchMin: 0.96,
        pitchMax: 1.03,
      })
    ) {
      return;
    }
    this.playTone(170, 55, 0.24, 'sawtooth', 0.45);
    this.playNoise(0.18, 600, 0.32);
  }

  death() {
    this.init();
    if (this.playBuffer('death', { pitchMin: 0.97, pitchMax: 1.03 })) return;
    this.playTone(260, 45, 0.65, 'sawtooth', 0.48);
    this.playNoise(0.45, 520, 0.34);
  }

  deathAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 140,
      spatialBlend: 0.95,
      pitchMin: 0.97,
      pitchMax: 1.03,
    };
    if (this.playBuffer('death', opts)) return;
    this.playTone(260, 45, 0.65, 'sawtooth', 0.44, 0, opts);
    this.playNoise(0.45, 520, 0.3, opts);
  }

  quizStart() {
    this.init();
    [392, 523.25, 659.25].forEach((f, i) => {
      this.playTone(f, f * 1.04, 0.12, 'triangle', 0.28, i * 0.055);
    });
  }

  quizCorrect() {
    this.init();
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      this.playTone(f, f * 1.02, 0.14, 'triangle', 0.34, i * 0.05);
    });
  }

  quizWrong() {
    this.init();
    this.playTone(230, 145, 0.18, 'sawtooth', 0.34);
    this.playTone(170, 95, 0.24, 'sawtooth', 0.32, 0.1);
  }

  tokenZip(stepIdx = 0) {
    this.init();
    const base = 580 + Math.min(8, stepIdx) * 75;
    this.playTone(base, base * 1.45, 0.09, 'sine', 0.22);
  }

  bankTokens(count: number) {
    this.init();
    const steps = Math.min(6, Math.max(3, count + 2));
    for (let i = 0; i < steps; i++) {
      const f = 440 * Math.pow(1.18, i);
      this.playTone(f, f * 1.03, 0.2, 'triangle', 0.34, i * 0.055);
    }
  }

  prismLock() {
    this.init();
    this.playTone(330, 880, 0.22, 'sawtooth', 0.28);
    this.playTone(660, 1320, 0.26, 'triangle', 0.24, 0.04);
  }

  shieldBreak() {
    this.init();
    this.playTone(1450, 190, 0.32, 'sawtooth', 0.42);
    this.playNoise(0.24, 1800, 0.35);
  }

  shieldBreakAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = { pos, maxDistance: 220, spatialBlend: 0.92 };
    this.playTone(1450, 190, 0.32, 'sawtooth', 0.42, 0, opts);
    this.playNoise(0.24, 1800, 0.35, opts);
  }

  sentinelExplode() {
    this.init();
    void this.playBuffer('capture', { pitchScale: 0.78, volumeScale: 0.92 });
    this.playTone(140, 32, 0.55, 'sawtooth', 0.55);
    this.playTone(420, 65, 0.42, 'triangle', 0.4, 0.03);
    this.playNoise(0.45, 480, 0.45);
  }

  sentinelExplodeAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 320,
      spatialBlend: 0.92,
      pitchScale: 0.78,
      pitchMin: 0.97,
      pitchMax: 1.03,
      volumeScale: 0.95,
    };
    void this.playBuffer('capture', opts);
    this.playTone(140, 32, 0.55, 'sawtooth', 0.5, 0, opts);
    this.playTone(420, 65, 0.42, 'triangle', 0.35, 0.03, opts);
    this.playNoise(0.45, 480, 0.4, opts);
  }

  sentinelFocusExplosion() {
    this.init();
    const opts: PlayOpts = {
      pitchScale: 0.9,
      volumeScale: 0.92,
      spatialBlend: 0,
      pitchMin: 0.98,
      pitchMax: 1.02,
    };
    if (this.playBuffer('capture', opts)) return;
    this.playTone(130, 32, 0.5, 'sawtooth', 0.52, 0, opts);
    this.playNoise(0.4, 420, 0.42, opts);
  }

  sentinelFocusExplosionAt(pos: THREE.Vector3) {
    this.init();
    const opts: PlayOpts = {
      pos,
      maxDistance: 360,
      spatialBlend: 0.9,
      pitchScale: 0.9,
      volumeScale: 0.88,
      pitchMin: 0.98,
      pitchMax: 1.02,
    };
    if (this.playBuffer('capture', opts)) return;
    this.playTone(130, 32, 0.5, 'sawtooth', 0.48, 0, opts);
    this.playNoise(0.4, 420, 0.38, opts);
  }

  private getOrCreateSentinelHandle(id: string, isLocal: boolean): SentinelBeamHandle | null {
    if (!this.ctx || !this.masterGain) return null;
    const existing = this.sentinelBeams.get(id);
    if (existing) return existing;

    const bus = this.ctx.createGain();
    bus.gain.value = 1.0;

    let wetGain: GainNode | null = null;
    let dryGain: GainNode | null = null;
    let panner: PannerNode | null = null;

    if (isLocal) {
      bus.connect(this.masterGain);
    } else {
      panner = this.ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'linear';
      panner.refDistance = 2;
      panner.maxDistance = 260;
      panner.rolloffFactor = 0;

      wetGain = this.ctx.createGain();
      wetGain.gain.value = 0;
      dryGain = this.ctx.createGain();
      dryGain.gain.value = 0;

      bus.connect(wetGain);
      wetGain.connect(panner);
      panner.connect(this.masterGain);
      bus.connect(dryGain);
      dryGain.connect(this.masterGain);
    }

    const handle: SentinelBeamHandle = {
      isLocal,
      bus,
      wetGain,
      dryGain,
      panner,
      focusSrc: null,
      focusGain: null,
      laserSrc: null,
      laserGain: null,
      wasActive: false,
    };
    this.sentinelBeams.set(id, handle);
    return handle;
  }

  private fadeOutAndStopChannel(
    src: AudioBufferSourceNode | null,
    gain: GainNode | null,
    fadeSec: number
  ) {
    if (!src || !gain || !this.ctx) return;
    const t = this.ctx.currentTime;
    try {
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t);
      gain.gain.linearRampToValueAtTime(0.0001, t + fadeSec);
      src.stop(t + fadeSec + 0.02);
    } catch {
      // Source may already be stopped
    }
    src.onended = () => {
      try {
        src.disconnect();
        gain.disconnect();
      } catch {
        // Ignore already disconnected nodes
      }
    };
  }

  updateSentinelBeam(
    id: string,
    opts: { active: boolean; focus: number; pos?: THREE.Vector3; isLocal: boolean; dt: number }
  ) {
    if (this.muted || !this.ctx || !this.masterGain) {
      this.stopSentinelBeam(id);
      return;
    }

    const existing = this.sentinelBeams.get(id);
    if (!opts.active && !existing) return;

    const h = existing ?? this.getOrCreateSentinelHandle(id, opts.isLocal);
    if (!h) return;

    const t = this.ctx.currentTime;
    if (!h.isLocal && opts.pos && h.panner && h.wetGain && h.dryGain) {
      const pExt = h.panner as PannerNode & {
        setPosition?: (x: number, y: number, z: number) => void;
      };
      if (h.panner.positionX && h.panner.positionY && h.panner.positionZ) {
        h.panner.positionX.setValueAtTime(opts.pos.x, t);
        h.panner.positionY.setValueAtTime(opts.pos.y, t);
        h.panner.positionZ.setValueAtTime(opts.pos.z, t);
      } else if (pExt.setPosition) {
        pExt.setPosition(opts.pos.x, opts.pos.y, opts.pos.z);
      }

      const maxDist = 260;
      const dist = Math.hypot(
        opts.pos.x - this.listenerPos.x,
        opts.pos.y - this.listenerPos.y,
        opts.pos.z - this.listenerPos.z
      );
      const atten = dist >= maxDist ? 0 : Math.pow(1 - Math.max(0, dist / maxDist), 1.85);
      h.wetGain.gain.setValueAtTime(atten * 0.92, t);
      h.dryGain.gain.setValueAtTime(atten * 0.08, t);
    }

    const focusThreshold = 0.85;
    const focusDurSec = focusThreshold / 0.72;
    const laserThreshold = 0.82;

    if (opts.active && !h.wasActive) {
      if (opts.focus < focusThreshold) {
        const focusBuf = this.buffers.get('sentinel_focus');
        if (focusBuf) {
          this.fadeOutAndStopChannel(h.focusSrc, h.focusGain, 0.04);
          const fSrc = this.ctx.createBufferSource();
          fSrc.buffer = focusBuf;
          fSrc.loop = false;
          const fGain = this.ctx.createGain();
          fGain.gain.setValueAtTime(0.0001, t);
          fGain.gain.linearRampToValueAtTime(CLIP_GAIN.sentinel_focus, t + 0.025);
          fSrc.connect(fGain);
          fGain.connect(h.bus);
          const offset = Math.min(
            Math.max(0, focusBuf.duration - 0.05),
            Math.max(0, (opts.focus / focusThreshold) * focusDurSec)
          );
          h.focusSrc = fSrc;
          h.focusGain = fGain;
          fSrc.onended = () => {
            if (h.focusSrc === fSrc) {
              h.focusSrc = null;
              h.focusGain = null;
            }
            try {
              fSrc.disconnect();
              fGain.disconnect();
            } catch {
              // Ignore
            }
          };
          fSrc.start(t, offset);
        } else {
          this.decodePendingBuffers();
        }
      }
    }

    if (opts.active) {
      // Keep focusSrc playing cleanly through its peak AND fade-out tail (overlaps looping laser!)
      const wantLaser = opts.focus >= laserThreshold;
      if (wantLaser && !h.laserSrc) {
        const laserBuf = this.buffers.get('sentinel_laser');
        if (laserBuf) {
          const lSrc = this.ctx.createBufferSource();
          lSrc.buffer = laserBuf;
          lSrc.loop = true;
          const lGain = this.ctx.createGain();
          lGain.gain.setValueAtTime(0.0001, t);
          lGain.gain.linearRampToValueAtTime(CLIP_GAIN.sentinel_laser, t + 0.1);
          lSrc.connect(lGain);
          lGain.connect(h.bus);
          h.laserSrc = lSrc;
          h.laserGain = lGain;
          lSrc.start(t);
        } else {
          this.decodePendingBuffers();
        }
      } else if (!wantLaser && h.laserSrc) {
        this.fadeOutAndStopChannel(h.laserSrc, h.laserGain, 0.1);
        h.laserSrc = null;
        h.laserGain = null;
      }
    } else {
      if (h.focusSrc) {
        this.fadeOutAndStopChannel(h.focusSrc, h.focusGain, 0.11);
        h.focusSrc = null;
        h.focusGain = null;
      }
      if (h.laserSrc) {
        this.fadeOutAndStopChannel(h.laserSrc, h.laserGain, 0.125);
        h.laserSrc = null;
        h.laserGain = null;
      }
    }

    h.wasActive = opts.active;
  }

  stopSentinelBeam(id: string) {
    const h = this.sentinelBeams.get(id);
    if (!h) return;
    this.sentinelBeams.delete(id);
    try {
      h.focusSrc?.stop();
    } catch {
      // Ignore
    }
    try {
      h.laserSrc?.stop();
    } catch {
      // Ignore
    }
    try {
      h.focusSrc?.disconnect();
      h.focusGain?.disconnect();
      h.laserSrc?.disconnect();
      h.laserGain?.disconnect();
      h.wetGain?.disconnect();
      h.dryGain?.disconnect();
      h.panner?.disconnect();
      h.bus.disconnect();
    } catch {
      // Ignore
    }
  }

  stopAllSentinelBeams() {
    Array.from(this.sentinelBeams.keys()).forEach((id) => this.stopSentinelBeam(id));
  }
}

export const AudioFX = new SoundEngine();
