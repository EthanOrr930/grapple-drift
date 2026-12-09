import * as THREE from 'three';
import { WEAPONS, WeaponId } from '../../../shared/lexiconData';
import { Assets } from '../assets/assetLoader';

/**
 * Pre-renders each blaster's 3D GLB model at an angled inventory orientation
 * into a transparent 128x128 PNG data URL for crisp radial HUD slot icons.
 */
export function generateWeaponIcons(): Partial<Record<WeaponId, string>> {
  const icons: Partial<Record<WeaponId, string>> = {};
  let renderer: THREE.WebGLRenderer | null = null;

  try {
    renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
    });
    renderer.setSize(128, 128, false);
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.25;

    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xdff6ff, 0x162238, 1.8));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(2.4, 3.2, 3.5);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0x94a3b8, 0.8);
    fillLight.position.set(-2.0, -1.5, 2.5);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0x00e5ff, 1.9);
    rimLight.position.set(-2.5, 1.5, -2.5);
    scene.add(rimLight);

    const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 30);

    for (const wId of Object.keys(WEAPONS) as WeaponId[]) {
      const w = WEAPONS[wId];
      const mesh = Assets.cloneModel(wId, 1.0);
      if (!mesh) continue;

      const tempGeos: THREE.BufferGeometry[] = [];
      const tempMats: THREE.Material[] = [];

      const rawBox = new THREE.Box3().setFromObject(mesh);
      if (w.hasScope) {
        const scopeGrp = new THREE.Group();
        scopeGrp.position.set(0, rawBox.max.y + 0.035, -0.04);
        const tubeGeo = new THREE.CylinderGeometry(0.05, 0.05, 0.48, 14);
        tubeGeo.rotateX(Math.PI / 2);
        const tubeMat = new THREE.MeshStandardMaterial({
          color: 0x0f172a,
          metalness: 0.85,
          roughness: 0.25,
        });
        const accentMat = new THREE.MeshBasicMaterial({ color: w.color });
        const bellGeo = new THREE.CylinderGeometry(0.066, 0.052, 0.11, 14);
        bellGeo.rotateX(Math.PI / 2);
        const ringGeo = new THREE.TorusGeometry(0.064, 0.008, 8, 20);
        const tube = new THREE.Mesh(tubeGeo, tubeMat);
        const bell = new THREE.Mesh(bellGeo, tubeMat);
        bell.position.z = -0.26;
        const ring = new THREE.Mesh(ringGeo, accentMat);
        ring.position.z = -0.32;
        scopeGrp.add(tube, bell, ring);
        mesh.add(scopeGrp);
        tempGeos.push(tubeGeo, bellGeo, ringGeo);
        tempMats.push(tubeMat, accentMat);
      }

      const centeredBox = new THREE.Box3().setFromObject(mesh);
      const center = new THREE.Vector3();
      centeredBox.getCenter(center);
      mesh.position.sub(center);

      const inner = new THREE.Group();
      inner.add(mesh);

      const pivot = new THREE.Group();
      pivot.rotation.order = 'YXZ';
      pivot.rotation.set(0.14, -Math.PI * 0.58, 0.34);
      pivot.add(inner);
      scene.add(pivot);
      pivot.updateMatrixWorld(true);

      const rotBox = new THREE.Box3().setFromObject(pivot);
      const rotCenter = new THREE.Vector3();
      const rotSize = new THREE.Vector3();
      rotBox.getCenter(rotCenter);
      rotBox.getSize(rotSize);
      pivot.position.sub(rotCenter);
      pivot.updateMatrixWorld(true);

      const halfFov = THREE.MathUtils.degToRad(16);
      const fitHeight = Math.max(0.1, Math.max(rotSize.x, rotSize.y));
      const camDist = (fitHeight * 0.5) / Math.tan(halfFov) * 1.18 + rotSize.z * 0.5;
      camera.position.set(0, 0, camDist);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();

      rimLight.color.setHex(w.color);
      renderer.clear();
      renderer.render(scene, camera);
      icons[wId] = renderer.domElement.toDataURL('image/png');

      scene.remove(pivot);
      tempGeos.forEach((g) => g.dispose());
      tempMats.forEach((m) => m.dispose());
    }
  } catch (err) {
    console.warn('[WeaponIcons] Failed to generate 3D weapon icons:', err);
  } finally {
    if (renderer) {
      renderer.dispose();
      renderer.forceContextLoss();
    }
  }

  return icons;
}
