import * as T from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { disposeGLTF } from '../asset-visual.mjs';
import { issue, isExtra } from './model';
import { axial, isSolid } from './assembly';
import { primitive, solidRotation } from './solid-geometry';
import Core from '../../../../scene-core/src/index.js';

// Keep the same local coordinates for picking, preview, and export: Y up,
// floor at zero and the front pointing towards +Z. Parts share unit geometry.
export function buildObject(recipe, compact = false) {
  const root = new T.Group(),
    surfaces = new Map(),
    geometries = new Map();
  root.name = recipe.name;
  const [w, h, d] = recipe.size;
  function surface(color, type) {
    const key = color + type;
    if (!surfaces.has(key)) {
      const [metalness, roughness] = {
        paint: [0.22, 0.46],
        metal: [0.52, 0.36],
        rubber: [0, 0.89],
        matte: [0.05, 0.7],
      }[type];
      surfaces.set(key, new T.MeshStandardMaterial({ color, metalness, roughness }));
    }
    return surfaces.get(key);
  }
  for (const p of recipe.parts) {
    if (!p.visible) continue;
    const group = new T.Group();
    group.name = p.name;
    group.userData.partId = p.id;
    root.add(group);
    if (isSolid(p)) {
      const key = axial(p.shape) ? p.shape + p.axis : p.shape;
      if (!geometries.has(key)) geometries.set(key, primitive(p.shape, p.axis));
      const mesh = new T.Mesh(geometries.get(key), surface(p.color, p.material));
      mesh.position.set(p.x, p.y, p.z);
      mesh.scale.set(p.width, p.height, p.depth);
      mesh.rotation.copy(solidRotation(p));
      group.add(mesh);
      continue;
    }
    function shape(type, x, y, z, sx, sy, sz, color = p.color, material = p.material) {
      if (!geometries.has(type)) {
        const mesh =
          type === 'box'
            ? new T.BoxGeometry()
            : type === 'bevel'
              ? new RoundedBoxGeometry(1, 1, 1, 2, 0.028)
              : new T.CylinderGeometry(0.5, 0.5, 1, 48);
        geometries.set(type, mesh);
      }
      const obj = new T.Mesh(geometries.get(type), surface(color, material));
      obj.position.set(x * w, y * h, z * d);
      obj.scale.set(sx * w, sy * h, sz * d);
      group.add(obj);
      return obj;
    }
    const box = (...a) => shape('box', ...a),
      cylinder = (...a) => shape('cylinder', ...a);
    function button(cx, cy, cz, diameter, depth, color) {
      const obj = cylinder(cx, cy, cz, diameter, (depth * d) / h, (diameter * w) / d, color, 'matte');
      obj.rotation.x = Math.PI / 2;
    }
    const x = p.x - 0.5,
      y = p.y,
      b = p.width,
      t = p.height;
    const dark = '#172333',
      steel = '#a8b9c9';
    const hasBase = recipe.parts.some((v) => v.id === 'base' && v.visible);
    const bottom = hasBase ? 0.08 : 0;
    if (isExtra(p.id)) {
      // Mount on the solid face so a plate never floats when the door or
      // corrugations are hidden. Container plates bridge the raised ribs.
      const back =
        recipe.template === 'container'
          ? 0.464
          : recipe.parts.some((v) => v.id === 'door' && v.visible)
            ? 0.449
            : 0.414;
      const depth = recipe.template === 'container' ? 0.036 : 0.016;
      box(x, y, back + depth / 2, b, t, depth);
    } else if (recipe.template === 'cabinet') {
      const door = recipe.parts.some((v) => v.id === 'door' && v.visible);
      const face = door ? 0.45 : 0.415;
      switch (p.id) {
        case 'body':
          box(0, (1 + bottom) / 2, -0.0425, 0.998, 1 - bottom, 0.915);
          box(0, 0.985, 0, 1, 0.03, 0.978);
          for (const side of [-1, 1])
            for (let i = 0; i < 9; i++)
              box(0.4995 * side, 0.164 + i * 0.022, -0.04, 0.001, 0.008, 0.57, dark, 'matte');
          break;
        case 'door':
          box(0, 0.535, 0.418, 0.963, 0.89, 0.009, dark);
          shape('bevel', 0, 0.535, 0.436, 0.951, 0.88, 0.028);
          for (const a of [-0.453, 0.453])
            for (const level of [0.12, 0.948]) button(a, level, 0.452, 0.011, 0.006, steel);
          for (const row of [0.17, 0.52, 0.89]) box(-0.473, row, 0.459, 0.027, 0.058, 0.022, steel, 'metal');
          break;
        case 'panel':
          shape('bevel', x, y, face + 0.01, b, t, 0.02);
          box(x - b * 0.16, y + t * 0.1, face + 0.024, b * 0.54, t * 0.48, 0.009, dark);
          box(x - b * 0.16, y + t * 0.1, face + 0.03, b * 0.48, t * 0.36, 0.004, '#77c3bd');
          const diameter = Math.min(b * 0.19, (t * 0.55 * h) / w);
          for (const [i, c] of ['#28d5aa', '#ffb74d', '#e74433'].entries())
            button(x + b * (i * 0.135 - 0.33), y - t * 0.315, face + 0.026, diameter * 0.29, 0.013, c);
          button(x + b * 0.303, y, face + 0.027, diameter, 0.014, '#e8b745');
          button(x + b * 0.303, y, face + 0.04, diameter * 0.72, 0.02, '#ee4834');
          break;
        case 'handle':
          box(x, y, face + 0.012, b, t, 0.024);
          shape('bevel', x, y + t * 0.04, face + 0.036, b * 0.4, t * 0.72, 0.024, steel, 'metal');
          button(x, y - t * 0.41, face + 0.03, Math.min(b * 0.46, ((t * h) / w) * 0.12), 0.012, steel);
          break;
        case 'vents':
          for (let i = 0; i < p.count; i++) {
            const row = y + ((p.anchor === 'bottom' ? 1 : -1) * p.pitch * i) / h;
            box(x, row, face + 0.005, b, t, 0.01);
            box(x, row + t * 0.42, face + 0.01, b, t * 0.22, 0.008, '#696f76');
          }
          break;
        case 'base':
          box(0, 0.04, 0, 0.97, 0.08, 0.97);
          break;
      }
    } else if (recipe.template === 'container') {
      switch (p.id) {
        case 'body':
          box(0, 0.5, 0, 0.968, 0.97, 0.93);
          break;
        case 'frame':
          for (const k of [-1, 1]) {
            for (const level of [0.029, 0.971]) {
              box(0, level, k * 0.476, 1, 0.058, 0.048);
              box(k * 0.484, level, 0, 0.032, 0.058, 0.99);
            }
            for (const z of [-1, 1]) box(k * 0.484, 0.5, z * 0.476, 0.032, 1, 0.048);
          }
          break;
        case 'ribs':
          for (let i = 0; i < p.count; i++) {
            const u = (i + 0.5) / p.count - 0.5;
            for (const z of [-1, 1]) box(u * 0.936, 0.5, z * 0.476, 0.44 / p.count, 0.89, 0.023);
            box(u * 0.936, 0.99, 0, 0.44 / p.count, 0.02, 0.93);
          }
          break;
        case 'doors':
          for (const k of [-1, 1]) box(0.488, 0.5, k * 0.222, 0.009, 0.87, 0.435);
          break;
        case 'locks':
          for (let i = 0; i < p.count; i++) {
            const z = ((i + 0.5) / p.count - 0.5) * 0.85;
            cylinder(0.496, 0.5, z, 0.007, 0.9, 0.018);
            for (const level of [0.16, 0.84]) box(0.496, level, z, 0.008, 0.033, 0.043, dark);
          }
          break;
      }
    } else {
      const top = recipe.parts.some((v) => v.id === 'lid' && v.visible) ? 0.94 : 1;
      switch (p.id) {
        case 'body':
          cylinder(0, (bottom + top) / 2, -0.025, 0.956, top - bottom, 0.9);
          break;
        case 'lid':
          cylinder(0, 0.955, -0.025, 0.38, 0.03, 0.38);
          cylinder(0, 0.981, -0.025, 0.3, 0.038, 0.3);
          break;
        case 'bands':
          for (let i = 0; i < p.count; i++)
            cylinder(0, 0.08 + (0.86 * (i + 1)) / (p.count + 1), -0.025, 1, 0.023, 0.95);
          break;
        case 'outlet':
          box(0, 0.224, 0.452, 0.12, 0.071, 0.096);
          box(0, 0.27, 0.47, 0.21, 0.022, 0.05, '#da6331');
          break;
        case 'base':
          cylinder(0, 0.04, -0.025, 1, 0.08, 0.95);
          break;
      }
    }
  }
  // Batch only within a part. Even a 64-rib array costs one draw call when
  // instanced in the scene, while preview edits still reuse the unit meshes.
  if (compact)
    for (const group of root.children) {
      const sets = new Map();
      for (const mesh of group.children) {
        if (mesh.geometry !== geometries.get('box')) continue;
        if (!sets.has(mesh.material)) sets.set(mesh.material, []);
        sets.get(mesh.material).push(mesh);
      }
      for (const [material, meshes] of sets) {
        if (meshes.length < 4) continue;
        const parts = meshes.map((mesh) => {
          mesh.updateMatrix();
          return mesh.geometry.clone().applyMatrix4(mesh.matrix);
        });
        const joined = mergeGeometries(parts, false);
        for (const part of parts) part.dispose();
        if (joined) {
          group.remove(...meshes);
          group.add(new T.Mesh(joined, material));
        }
      }
    }
  // The bounding box is authoritative even when the outermost part is hidden.
  const bounds = new T.Box3().setFromObject(root),
    size = bounds.getSize(new T.Vector3());
  const mid = bounds.getCenter(new T.Vector3());
  root.scale.set(w / size.x, h / size.y, d / size.z);
  root.position.set(-mid.x, -bounds.min.y, -mid.z).multiply(root.scale);
  root.updateMatrixWorld(true);
  return root;
}

export async function exportModel(recipe) {
  const error = issue(recipe);
  if (error) throw Error(error);
  const scene = new T.Scene();
  scene.userData.threeboxPhoto = recipe;
  scene.add(buildObject(recipe, true));
  try {
    const bytes = await new GLTFExporter().parseAsync(scene, { binary: true, trs: true });
    return new Uint8Array(bytes);
  } finally {
    disposeGLTF({ scene });
  }
}

// This is a static viewport. Rendering runs only on camera, model or size changes.
export function createViewer(canvas, onPick, onLoss) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(36, 1, 0.002, 2000);
  const controls = new OrbitControls(camera, canvas);
  controls.maxPolarAngle = Math.PI * 0.56;
  const key = new T.DirectionalLight(0xfff5e6, 3.15);
  key.position.set(4, 8, 6);
  const rim = new T.DirectionalLight(0xcedcff, 2.25);
  rim.position.set(-5, 3, -4);
  scene.add(new T.HemisphereLight(0xe5f0ff, 0x9c9caa, 1.85), key, rim);
  const shade = document.createElement('canvas');
  shade.width = shade.height = 128;
  const brush = shade.getContext('2d'),
    gradient = brush.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(4,9,18,.85)');
  gradient.addColorStop(0.47, 'rgba(4,9,18,.66)');
  gradient.addColorStop(1, 'rgba(4,9,18,0)');
  brush.fillStyle = gradient;
  brush.fillRect(0, 0, 128, 128);
  const shadow = new T.Mesh(
    new T.PlaneGeometry(),
    new T.MeshBasicMaterial({ map: new T.CanvasTexture(shade), transparent: true, depthWrite: false })
  );
  shadow.rotation.x = -Math.PI / 2;
  scene.add(shadow);
  let model,
    grid,
    context,
    focus,
    span = 1,
    height = 1,
    frame = 0,
    disposed = false,
    down;
  const ray = new T.Raycaster();
  function draw() {
    if (!frame && !disposed)
      frame = requestAnimationFrame(() => {
        frame = 0;
        renderer.render(scene, camera);
      });
  }
  function reset(front = false) {
    const distance = (span * (front ? 1.96 : 2.3)) / Math.min(1, camera.aspect);
    controls.target.set(0, height / 2, 0);
    camera.position
      .copy(controls.target)
      .addScaledVector(front ? new T.Vector3(0, 0, 1) : new T.Vector3(0.55, 0.34, 1).normalize(), distance);
    controls.minDistance = span * 0.18;
    controls.maxDistance = span * 15;
    camera.near = Math.max(0.001, span / 1000);
    camera.far = span * 100 + 500;
    camera.updateProjectionMatrix();
    controls.update();
    draw();
  }
  function size() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    draw();
  }
  function remove(obj) {
    if (obj) {
      scene.remove(obj);
      disposeGLTF({ scene: obj });
    }
  }
  function select(id) {
    remove(focus);
    focus = undefined;
    const group = model?.children.find((c) => c.userData.partId === id);
    if (group) {
      focus = new T.Box3Helper(new T.Box3().setFromObject(group).expandByScalar(span * 0.003), 0xc6acff);
      focus.material.depthTest = false;
      focus.renderOrder = 5;
      scene.add(focus);
    }
    draw();
  }
  function update(recipe, id, placement, others) {
    remove(model);
    remove(context);
    remove(grid);
    const previous = span,
      first = !model;
    const [w, h, d] = recipe.size;
    height = h;
    span = Math.max(w, h, d);
    model = buildObject(recipe);
    if (placement) {
      model.rotation.y = placement.rotation;
      model.position.applyQuaternion(model.quaternion);
    }
    scene.add(model);
    shadow.scale.set(w * 2.05, d * 2.3, 1);
    shadow.rotation.z = model.rotation.y;
    grid = new T.GridHelper(span * 9, 36, 0x69819d, 0x536c87);
    grid.material.transparent = true;
    grid.material.opacity = 0.36;
    scene.add(grid);
    if (placement) {
      context = new T.Group();
      scene.add(context);
      for (const e of others) {
        const [x, y, z] = e.position;
        if (Math.hypot(x - placement.x, z - placement.z) > span * 8 + Math.max(...e.size)) continue;
        const ghost = new T.Mesh(
          new T.BoxGeometry(...e.size),
          new T.MeshStandardMaterial({ color: 0x65859d, transparent: true, opacity: 0.42 })
        );
        ghost.rotation.y = e.rotation;
        ghost.position.set(x - placement.x, y + e.size[1] / 2, z - placement.z);
        context.add(ghost);
      }
      if (placement.kind === 'obstacle') {
        const bounds = Core.bounds({ position: [0, 0, 0], rotation: placement.rotation, size: recipe.size });
        context.add(
          new T.Box3Helper(
            new T.Box3(
              new T.Vector3(-bounds.w / 2, 0, -bounds.h / 2),
              new T.Vector3(bounds.w / 2, h, bounds.h / 2)
            ),
            0xffc45b
          )
        );
      }
    }
    if (first || Math.abs(previous - span) > 0.00001) reset();
    select(id);
  }
  function start(e) {
    down = e.isPrimary ? [e.clientX, e.clientY] : null;
  }
  function pick(e) {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5 || !model) return;
    down = null;
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, 1 - ((e.clientY - b.top) / b.height) * 2),
      camera
    );
    const hit = ray.intersectObject(model, true)[0];
    if (hit) onPick(hit.object.parent.userData.partId);
  }
  size();
  const observer = new ResizeObserver(size);
  observer.observe(canvas);
  canvas.addEventListener('pointerdown', start);
  canvas.addEventListener('pointerup', pick);
  canvas.addEventListener('webglcontextlost', onLoss);
  controls.addEventListener('change', draw);
  return {
    update,
    select,
    reset,
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      controls.removeEventListener('change', draw);
      controls.dispose();
      canvas.removeEventListener('pointerdown', start);
      canvas.removeEventListener('pointerup', pick);
      canvas.removeEventListener('webglcontextlost', onLoss);
      disposeGLTF({ scene });
      renderer.dispose();
    },
  };
}
