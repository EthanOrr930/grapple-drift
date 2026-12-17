import { WeaponId } from '../../../shared/lexiconData';

class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  public muted = false;

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new AC();
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 0.28;
    this.masterGain.connect(this.ctx.destination);
  }

  private playTone(
    freqStart: number,
    freqEnd: number,
    duration: number,
    type: OscillatorType = 'sine',
    gainPeak = 0.4,
    delay = 0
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
    g.connect(this.masterGain);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  private playNoise(duration: number, filterFreq = 1200, gainPeak = 0.25) {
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
    g.connect(this.masterGain);
    src.start(t0);
  }

  shoot(weaponId: WeaponId) {
    this.init();
    if (weaponId === 'scatter') {
      this.playNoise(0.18, 850, 0.5);
      this.playTone(220, 55, 0.17, 'sawtooth', 0.45);
    } else if (weaponId === 'rail') {
      this.playTone(1400, 180, 0.24, 'sawtooth', 0.45);
      this.playTone(900, 120, 0.28, 'triangle', 0.35, 0.02);
    } else if (weaponId === 'sniper') {
      this.playTone(1850, 140, 0.3, 'sawtooth', 0.5);
      this.playNoise(0.16, 1600, 0.3);
    } else if (weaponId === 'burst') {
      this.playTone(760, 220, 0.075, 'square', 0.26);
    } else if (weaponId === 'carbine') {
      this.playTone(540, 130, 0.12, 'sawtooth', 0.34);
      this.playNoise(0.08, 1200, 0.22);
    } else if (weaponId === 'twin') {
      this.playTone(880, 260, 0.1, 'triangle', 0.3);
      this.playTone(660, 210, 0.1, 'sawtooth', 0.22, 0.02);
    } else {
      this.playTone(680, 160, 0.11, 'triangle', 0.36);
      this.playNoise(0.06, 2200, 0.15);
    }
  }

  hit(headshot = false) {
    this.init();
    if (headshot) {
      this.playTone(1350, 1950, 0.09, 'sine', 0.42);
      this.playTone(1800, 2400, 0.11, 'triangle', 0.32, 0.03);
    } else {
      this.playTone(920, 480, 0.065, 'triangle', 0.28);
    }
  }

  grapple() {
    this.init();
    this.playTone(280, 960, 0.13, 'sine', 0.34);
    this.playNoise(0.08, 2800, 0.14);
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
    this.playTone(300, 420, 0.08, 'square', 0.16);
    this.playTone(420, 620, 0.09, 'square', 0.18, 0.12);
  }

  jump() {
    this.init();
    this.playTone(190, 380, 0.1, 'sine', 0.2);
  }

  damage() {
    this.init();
    this.playTone(170, 55, 0.24, 'sawtooth', 0.45);
    this.playNoise(0.18, 600, 0.32);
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

  sentinelExplode() {
    this.init();
    this.playTone(140, 32, 0.55, 'sawtooth', 0.55);
    this.playTone(420, 65, 0.42, 'triangle', 0.4, 0.03);
    this.playNoise(0.45, 480, 0.45);
  }
}

export const AudioFX = new SoundEngine();
