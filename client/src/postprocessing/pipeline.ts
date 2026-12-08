import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

const ChromaticVignetteShader = {
  uniforms: {
    tDiffuse: { value: null },
    uChromatic: { value: 0.0014 },
    uVignetteDarkness: { value: 0.42 },
    uVignetteOffset: { value: 1.05 },
    uDamageTint: { value: 0.0 },
    uBoostTint: { value: 0.0 },
    uTime: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uChromatic;
    uniform float uVignetteDarkness;
    uniform float uVignetteOffset;
    uniform float uDamageTint;
    uniform float uBoostTint;
    uniform float uTime;
    varying vec2 vUv;

    void main() {
      vec2 centered = vUv - 0.5;
      float dist = length(centered);
      vec2 dir = dist > 0.0001 ? centered / dist : vec2(0.0);

      // Radial Chromatic Aberration (subtle at rest, kicks on grapple/fire/damage)
      float ca = uChromatic * (0.4 + dist * 1.8);
      vec2 offset = dir * ca;

      float r = texture2D(tDiffuse, vUv + offset).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - offset).b;
      vec3 col = vec3(r, g, b);

      // Subtle CRT/visor scanline micro-texture near edges
      float scan = 1.0 - 0.018 * sin(vUv.y * 900.0 + uTime * 3.0) * smoothstep(0.25, 0.75, dist);
      col *= scan;

      // Cinematic Vignette + dynamic damage/boost edge tint
      float vig = smoothstep(0.32, uVignetteOffset, dist);
      col *= mix(1.0, 1.0 - uVignetteDarkness, vig);

      if (uDamageTint > 0.001) {
        col = mix(col, vec3(1.0, 0.14, 0.35), vig * uDamageTint * 0.65);
      }
      if (uBoostTint > 0.001) {
        col = mix(col, vec3(0.0, 0.92, 1.0), vig * uBoostTint * 0.35);
      }

      col = clamp(col, vec3(0.0), vec3(4.0));
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

export interface PostFxState {
  speedNorm: number;
  damagePulse: number;
  recoilPulse: number;
  voidProximity: number;
  boostActive: boolean;
  time: number;
}

export class PostProcessingPipeline {
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private fxPass: ShaderPass;
  public bloomEnabled = true;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera
  ) {
    const size = new THREE.Vector2();
    renderer.getSize(size);

    this.composer = new EffectComposer(renderer);
    this.composer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.composer.setSize(size.x, size.y);

    const renderPass = new RenderPass(scene, camera);
    this.composer.addPass(renderPass);

    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(size.x, size.y),
      0.48, // strength
      0.55, // radius
      0.72  // threshold
    );
    this.composer.addPass(this.bloomPass);

    this.fxPass = new ShaderPass(ChromaticVignetteShader);
    this.composer.addPass(this.fxPass);

    const outputPass = new OutputPass();
    this.composer.addPass(outputPass);
  }

  setBloomEnabled(enabled: boolean) {
    this.bloomEnabled = enabled;
    this.bloomPass.enabled = enabled;
  }

  resize(width: number, height: number) {
    this.composer.setSize(width, height);
    this.bloomPass.setSize(width, height);
  }

  render(fx: PostFxState) {
    const u = this.fxPass.uniforms;
    const speedKick = Math.min(1, fx.speedNorm) * 0.0038;
    const recoilKick = fx.recoilPulse * 0.0028;
    const dmgKick = fx.damagePulse * 0.0075;

    u.uChromatic.value = 0.0012 + speedKick + recoilKick + dmgKick;
    u.uVignetteDarkness.value = 0.36 + fx.voidProximity * 0.38 + fx.damagePulse * 0.25;
    u.uDamageTint.value = Math.max(fx.damagePulse, fx.voidProximity * 0.75);
    u.uBoostTint.value = fx.boostActive ? Math.max(0.35, fx.speedNorm) : fx.speedNorm * 0.55;
    u.uTime.value = fx.time;

    this.composer.render();
  }

  dispose() {
    this.composer.dispose();
  }
}
