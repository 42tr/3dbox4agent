import { rotationMatrix } from './solid-geometry';
import type { Part, Recipe, Size } from './model';

export const shapes = {
  box: '长方体',
  rounded: '圆角长方体',
  cylinder: '圆柱体',
  cone: '圆锥体',
  sphere: '椭球体',
  ring: '圆环',
} as const;
export const directions = { x: 'X · 左右', y: 'Y · 上下', z: 'Z · 前后' } as const;
export type Shape = keyof typeof shapes;
export type Axis = keyof typeof directions;
export type SolidFields = {
  shape: Shape;
  axis: Axis;
  z: number;
  depth: number;
  rx: number;
  ry: number;
  rz: number;
};
export type Solid = Part & SolidFields;
export const MAX_SOLIDS = 32;
export const isSolid = (p: Part): p is Solid => p.shape !== undefined;
export const isShape = (v: unknown): v is Shape => typeof v === 'string' && Object.hasOwnProperty.call(shapes, v);
export const isAxis = (v: unknown): v is Axis =>
  typeof v === 'string' && Object.hasOwnProperty.call(directions, v);
export const axial = (s: Shape) => s === 'cylinder' || s === 'cone' || s === 'ring';

// Assembly coordinates are metres in the initial model frame (+Y up, +Z front).
// Keep this frame stable when adjusting one part. The scene transform centers
// the visible bounds and applies any whole-object calibration afterwards.
export function solid(index: number, name: string, shape: Shape, center: Size, size: Size): Solid {
  return {
    id: 'piece-' + index,
    name,
    shape,
    axis: 'y',
    x: center[0],
    y: center[1],
    z: center[2],
    width: size[0],
    height: size[1],
    depth: size[2],
    rx: 0,
    ry: 0,
    rz: 0,
    pin: [0.5, 0.5],
    color: '#88a5bf',
    material: 'paint',
    visible: true,
  };
}

// Three.Box3.setFromObject uses the transformed local bounding box. Computing
// the same extents here keeps authoring, picking and GLB placement in sync.
export function assemblyBounds(parts: Part[]) {
  const min: Size = [Infinity, Infinity, Infinity],
    max: Size = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    if (!p.visible || !isSolid(p)) continue;
    const m = rotationMatrix(p);
    const center = [p.x, p.y, p.z];
    for (let i = 0; i < 3; i++) {
      const half = (Math.abs(m[i]) * p.width + Math.abs(m[i + 4]) * p.height + Math.abs(m[i + 8]) * p.depth) / 2;
      min[i] = Math.min(min[i], center[i] - half);
      max[i] = Math.max(max[i], center[i] + half);
    }
  }
  if (!Number.isFinite(min[0])) throw Error('至少保留一个可见部件。');
  return { min, max, size: max.map((v, i) => v - min[i]) as Size };
}

export function assemblyScale(model: Recipe): Size {
  const { size } = assemblyBounds(model.parts);
  return model.size.map((v, i) => v / size[i]) as Size;
}

export function withSolids(model: Recipe, parts: Part[]): Recipe {
  if (model.template !== 'assembly' || parts.length > MAX_SOLIDS || !parts.every(isSolid))
    throw Error('通用物体的部件列表无效。');
  const scale = assemblyScale(model),
    bounds = assemblyBounds(parts);
  const sources: Recipe['sources'] = [...model.sources];
  const size = bounds.size.map((v, i) => {
    const length = v * scale[i];
    if (Math.abs(length - model.size[i]) < 1e-7) return model.size[i];
    if (sources[i] === '实测') throw Error('外形尺寸已按实测锁定，请先解锁对应轴，或把部件放在原有范围内。');
    if (length < 0.1 - 1e-7 || length > 100 + 1e-7)
      throw Error('修改后的整体尺寸超出 0.1 至 100 米，请调整部件尺寸或位置。');
    sources[i] = '估算';
    return Math.min(100, Math.max(0.1, length));
  }) as Size;
  return { ...model, parts, size, sources };
}

export function addSolid(model: Recipe, copy?: Solid): Recipe {
  const index = Array.from({ length: MAX_SOLIDS }, (_, i) => i + 1).find(
    (n) => !model.parts.some((p) => p.id === 'piece-' + n)
  );
  if (!index) throw Error('每个通用物体最多支持 ' + MAX_SOLIDS + ' 个部件。');
  const { min, max, size } = assemblyBounds(model.parts);
  const center = min.map((v, i) => (v + max[i]) / 2) as Size;
  const p = solid(index, '部件 ' + index, 'box', center, size.map((v) => v * 0.2) as Size);
  if (copy) {
    Object.assign(p, copy, { id: p.id, name: copy.name.slice(0, 58) + ' 副本', visible: true });
    p.x += (p.x > center[0] ? -1 : 1) * size[0] * 0.1;
  } else {
    // Place the new part just on the front face so it can be seen and picked.
    p.z = max[2];
  }
  if (model.sources[0] === '实测' && copy) p.x = copy.x;
  if (model.sources[2] === '实测' && !copy) p.z -= p.depth / 2;
  p.pin = [Math.max(0, Math.min(1, (p.x - min[0]) / size[0])), Math.max(0, Math.min(1, (max[1] - p.y) / size[1]))];
  return withSolids(model, [...model.parts, p]);
}
