import * as THREE from 'three';
import { GLTFLoader, GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { AVATAR_STYLES, WEAPONS, WeaponId } from '../../../shared/lexiconData';

export type ModelKey =
  | WeaponId
  | 'overdrive'
  | 'surge'
  | 'crate_small'
  | 'crate_medium'
  | 'crate_wide'
  | 'target'
  | 'console'
  | 'holo_table'
  | 'banner'
  | 'pedestal';

const MODEL_PATHS: Record<ModelKey, string> = {
  pulse: WEAPONS.pulse.modelFile,
  scatter: WEAPONS.scatter.modelFile,
  rail: WEAPONS.rail.modelFile,
  burst: WEAPONS.burst.modelFile,
  carbine: WEAPONS.carbine.modelFile,
  twin: WEAPONS.twin.modelFile,
  sniper: WEAPONS.sniper.modelFile,
  overdrive: '/models/blasters/grenade-a.glb',
  surge: '/models/blasters/grenade-b.glb',
  crate_small: '/models/blasters/crate-small.glb',
  crate_medium: '/models/blasters/crate-medium.glb',
  crate_wide: '/models/blasters/crate-wide.glb',
  target: '/models/blasters/target.glb',
  console: '/models/scifi/terminal-console.glb',
  holo_table: '/models/scifi/holo-table.glb',
  banner: '/models/scifi/sector-banner.glb',
  pedestal: '/models/scifi/pedestal.glb',
};

export interface LoadedCharacterAsset {
  scene: THREE.Object3D;
  animations: THREE.AnimationClip[];
}

class AssetLibrary {
  private loader = new GLTFLoader();
  private models = new Map<ModelKey, THREE.Object3D>();
  private characters = new Map<number, LoadedCharacterAsset>();
  private recoloredTextures = new Map<string, THREE.CanvasTexture>();
  private baseMatrixTex: THREE.Texture | null = null;
  private loaded = false;

  async preloadAll(onProgress?: (pct: number, label: string) => void): Promise<void> {
    if (this.loaded) return;

    const entries = Object.entries(MODEL_PATHS) as Array<[ModelKey, string]>;
    const total = entries.length + AVATAR_STYLES.length;
    let done = 0;

    const report = (label: string) => {
      done++;
      onProgress?.(Math.round((done / total) * 100), label);
    };

    await Promise.all([
      new THREE.TextureLoader()
        .loadAsync('/models/characters/Textures/texture-d.png')
        .then((tex) => {
          tex.flipY = false;
          tex.colorSpace = THREE.SRGBColorSpace;
          this.baseMatrixTex = tex;
        })
        .catch(() => {
          this.baseMatrixTex = null;
        }),
      ...entries.map(async ([key, url]) => {
        try {
          const gltf: GLTF = await this.loader.loadAsync(url);
          gltf.scene.traverse((obj) => {
            if ((obj as THREE.Mesh).isMesh) {
              const mesh = obj as THREE.Mesh;
              mesh.castShadow = false;
              mesh.receiveShadow = false;
            }
          });
          this.models.set(key, gltf.scene);
        } catch (err) {
          console.warn(`[Assets] Failed to load ${key} (${url}):`, err);
        } finally {
          report(key.toUpperCase());
        }
      }),
      ...AVATAR_STYLES.map(async (style) => {
        try {
          const gltf: GLTF = await this.loader.loadAsync(style.modelFile);
          this.characters.set(style.index, {
            scene: gltf.scene,
            animations: gltf.animations || [],
          });
        } catch (err) {
          console.warn(`[Assets] Failed to load avatar ${style.modelFile}:`, err);
        } finally {
          report(style.label);
        }
      }),
    ]);

    this.loaded = true;
  }

  cloneModel(key: ModelKey, scale = 1, tintHex?: number): THREE.Object3D | null {
    const template = this.models.get(key);
    if (!template) return null;
    const clone = template.clone(true);
    clone.scale.setScalar(scale);
    if (tintHex !== undefined) {
      clone.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const m = child as THREE.Mesh;
          if (m.material) {
            const mat = (m.material as THREE.MeshStandardMaterial).clone();
            mat.emissive = new THREE.Color(tintHex);
            mat.emissiveIntensity = 0.25;
            m.material = mat;
          }
        }
      });
    }
    return clone;
  }

  private getRecoloredTexture(
    srcTex: THREE.Texture,
    avatarIndex: number,
    tintColor: THREE.Color
  ): THREE.Texture {
    if (avatarIndex === 1) return srcTex;
    const texSource = this.baseMatrixTex || srcTex;
    const key = `${texSource.uuid}_${avatarIndex}`;
    const cached = this.recoloredTextures.get(key);
    if (cached) return cached;

    const img = texSource.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined;
    if (!img || !('width' in img) || !img.width || !img.height) return srcTex;

    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img as CanvasImageSource, 0, 0);

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = imgData.data;
    const tr = tintColor.r;
    const tg = tintColor.g;
    const tb = tintColor.b;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;

      // Two-tier filter:
      // 1. Split out yellow/orange suit pixels (leaving black, white, and neutral grays untouched)
      // 2. Convert to grayscale luminance channel and colorize with exact theme tint
      if (sat > 32 && r > b + 20) {
        const gray = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        // Preserve subtle shading contrast without blowing out highlights
        const shade = Math.min(1.0, Math.max(0.2, Math.pow(gray, 1.15)));
        data[i] = Math.round(tr * 255 * shade);
        data[i + 1] = Math.round(tg * 255 * shade);
        data[i + 2] = Math.round(tb * 255 * shade);
      }
    }

    ctx.putImageData(imgData, 0, 0);
    const out = new THREE.CanvasTexture(canvas);
    out.flipY = false;
    out.wrapS = srcTex.wrapS || THREE.RepeatWrapping;
    out.wrapT = srcTex.wrapT || THREE.RepeatWrapping;
    out.colorSpace = THREE.SRGBColorSpace;
    out.magFilter = srcTex.magFilter;
    out.minFilter = srcTex.minFilter;
    out.needsUpdate = true;
    this.recoloredTextures.set(key, out);
    return out;
  }

  cloneCharacter(avatarIndex: number): {
    root: THREE.Object3D;
    animations: THREE.AnimationClip[];
  } | null {
    const entry = this.characters.get(avatarIndex) || this.characters.get(0);
    if (!entry) return null;
    const cloned = SkeletonUtils.clone(entry.scene);
    const style = AVATAR_STYLES[avatarIndex] || AVATAR_STYLES[0];
    const tintColor = new THREE.Color(style.colorNum);
    const tintOne = (m: THREE.Material): THREE.Material => {
      const c = m.clone() as THREE.MeshStandardMaterial;
      if (c.map) {
        c.map = this.getRecoloredTexture(c.map, style.index, tintColor);
        c.color.setHex(0xffffff);
      } else if (c.color) {
        c.color.copy(tintColor);
      }
      c.needsUpdate = true;
      return c;
    };
    cloned.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        mesh.frustumCulled = false;
        if (mesh.material) {
          mesh.material = Array.isArray(mesh.material)
            ? mesh.material.map(tintOne)
            : tintOne(mesh.material);
        }
      }
    });
    return { root: cloned, animations: entry.animations };
  }
}

export const Assets = new AssetLibrary();
