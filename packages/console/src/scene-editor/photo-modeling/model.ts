import { isAxis, isShape, MAX_SOLIDS, solid, withSolids, type SolidFields } from './assembly';

/** Stored in the GLB's scene extras. Never persist the input image or prompts. */
export const templates = { cabinet: '箱柜', container: '集装箱', tank: '圆柱罐体', assembly: '通用物体' } as const;
export type Template = keyof typeof templates;
export const materials = { paint: '烤漆', metal: '金属', matte: '哑光', rubber: '橡胶' } as const;
export type Material = keyof typeof materials;
export const axes = ['宽度', '高度', '深度'];
export type Size = [number, number, number];
export type Source = '实测' | '估算' | '默认' | '场景';
export type Part = {
  id: string;
  name: string;
  color: string;
  material: Material;
  visible: boolean;
  // Pins use image fractions. Template fronts use bottom-left fractions, solids use metres.
  pin: [number, number];
  x: number;
  y: number;
  width: number;
  height: number;
  count?: number;
  pitch?: number;
  anchor?: 'bottom' | 'top';
} & Partial<SolidFields>;
export type Recipe = {
  version: 1 | 2;
  template: Template;
  name: string;
  size: Size;
  sources: [Source, Source, Source];
  parts: Part[];
};
export type Placement = { x: number; z: number; rotation: number; kind: 'decoration' | 'obstacle' };
export type Draft = { model: Recipe; selection: string; placement: Placement; target?: string; revision?: string };
export const rounded = (v: number) => Math.round(v * 1e6) / 1e6;
const palette = { orange: '#ed892e', dark: '#273444', blue: '#4384aa', gray: '#a8bdcc' };
export const isTemplate = (v: unknown): v is Template =>
  typeof v === 'string' && Object.hasOwnProperty.call(templates, v);
export const isMaterial = (v: unknown): v is Material =>
  typeof v === 'string' && Object.hasOwnProperty.call(materials, v);
export const validColor = (v: unknown): v is string => typeof v === 'string' && /^#[\da-fA-F]{6}$/.test(v);
export const validName = (v: unknown, limit = 64): v is string =>
  typeof v === 'string' && !!v.trim() && v.length <= limit && !/[\x00-\x1f]/.test(v);
export const isExtra = (id: string) => /^plate-([1-9]|1[0-2])$/.test(id);
export const adjustable = (p: Part) => ['panel', 'handle', 'vents'].includes(p.id) || isExtra(p.id);
export const getPart = (model: Recipe, id: string) => model.parts.find((p) => p.id === id)!;
export const firstVisibleId = (model: Recipe) => model.parts.find((p) => p.visible)!.id;
export function part(
  id: string,
  name: string,
  color: string,
  x: number,
  y: number,
  width: number,
  height: number,
  material: Material = 'paint'
): Part {
  return { id, name, color, x, y, width, height, material, visible: true, pin: [x, rounded(1 - y)] };
}
export function makeModel(template: Template): Recipe {
  const { orange, dark, blue, gray } = palette;
  const model: Recipe = {
    version: 1,
    template,
    name: templates[template],
    size: [1.2, 1.8, 0.6],
    sources: ['默认', '默认', '默认'],
    parts: [],
  };
  switch (template) {
    case 'assembly':
      model.version = 2;
      model.size = [1, 1, 0.5];
      model.parts = [solid(1, '主体', 'box', [0, 0.5, 0], model.size)];
      break;
    case 'cabinet':
      model.name = '配电柜';
      model.parts = [
        { ...part('body', '柜体', orange, 0.5, 0.5, 1, 1), pin: [0.88, 0.29] },
        { ...part('door', '柜门', orange, 0.5, 0.5, 0.94, 0.88), pin: [0.2, 0.5] },
        part('panel', '控制面板', dark, 0.45, 0.765, 0.58, 0.18, 'matte'),
        part('handle', '把手', dark, 0.855, 0.51, 0.046, 0.16, 'rubber'),
        {
          ...part('vents', '前散热栅', dark, 0.48, 0.17, 0.76 / 1.2, 0.009, 'metal'),
          count: 8,
          pitch: 0.04,
          anchor: 'bottom',
          pin: [0.48, 0.76],
        },
        part('base', '底座', dark, 0.5, 0.04, 1, 0.08, 'matte'),
      ];
      break;
    case 'container':
      model.size = [6.06, 2.59, 2.44];
      model.parts = [
        part('body', '箱体', blue, 0.5, 0.5, 1, 1),
        { ...part('ribs', '波纹板', blue, 0.32, 0.5, 0.04, 0.9), count: 28 },
        part('frame', '加强框', '#315877', 0.5, 0.962, 1, 0.06),
        part('doors', '端门', '#6099bb', 0.87, 0.35, 0.9, 0.9),
        { ...part('locks', '锁杆', gray, 0.95, 0.57, 0.01, 0.89, 'metal'), count: 4 },
      ];
      break;
    case 'tank':
      model.size = [2.4, 3.6, 2.4];
      model.parts = [
        part('body', '罐身', gray, 0.5, 0.52, 1, 1, 'metal'),
        part('lid', '顶盖', '#637f98', 0.5, 0.97, 0.32, 0.06, 'metal'),
        { ...part('bands', '加强环', '#57738c', 0.38, 0.71, 1, 0.025, 'metal'), count: 3 },
        part('outlet', '出料口', '#3a4651', 0.58, 0.22, 0.12, 0.12, 'metal'),
        part('base', '底座', dark, 0.5, 0.04, 1, 0.08, 'matte'),
      ];
      break;
  }
  return model;
}

function bounded(v: unknown, min: number, max: number) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}
export function countLimit(id: string) {
  return id === 'locks' ? 8 : id === 'bands' ? 16 : 64;
}
export function validPin(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && v.every((n) => bounded(n, 0, 1));
}
export function vector(v: unknown, min: number, max: number): v is Size {
  return Array.isArray(v) && v.length === 3 && v.every((n) => bounded(n, min, max));
}
export const validSize = (v: unknown): v is Size => vector(v, 0.1, 100);
function checkPart(p: Part, base: Part) {
  if (
    !p ||
    !validName(p.name) ||
    !validColor(p.color) ||
    typeof p.visible !== 'boolean' ||
    !isMaterial(p.material) ||
    !validPin(p.pin) ||
    Object.keys(p).some((k) => !Object.prototype.hasOwnProperty.call(base, k))
  )
    throw Error('部件参数无效，请重新检查。');
  if (base.shape) {
    if (
      typeof p.id !== 'string' ||
      !/^piece-([1-9]|[12]\d|3[0-2])$/.test(p.id) ||
      !isShape(p.shape) ||
      !isAxis(p.axis) ||
      ![p.x, p.y, p.z].every((v) => bounded(v, -1000, 1000)) ||
      ![p.width, p.height, p.depth].every((v) => bounded(v, 1e-6, 1000)) ||
      ![p.rx, p.ry, p.rz].every((v) => bounded(v, -360, 360))
    )
      throw Error('通用部件的形状、位置、尺寸或角度无效。');
    return;
  }
  if (
    p.id !== base.id ||
    !bounded(p.x, 0, 1) ||
    !bounded(p.y, 0, 1) ||
    !bounded(p.width, 0.001, 1) ||
    !bounded(p.height, 0.001, 1) ||
    (base.count === undefined
      ? p.count !== undefined
      : !Number.isInteger(p.count) || !bounded(p.count, 1, countLimit(base.id))) ||
    (base.id === 'vents'
      ? !bounded(p.pitch, 0.001, 10) || !['bottom', 'top'].includes(p.anchor!)
      : p.pitch !== undefined || p.anchor !== undefined)
  )
    throw Error('部件参数无效，请重新检查。');
}
// Strictly validate all out-of-process data, including GLBs from other projects.
export function readRecipe(raw: unknown): Recipe {
  const v = raw as Recipe;
  if (
    !v ||
    v.version !== (v.template === 'assembly' ? 2 : 1) ||
    !isTemplate(v.template) ||
    !validName(v.name, 100) ||
    !validSize(v.size) ||
    !Array.isArray(v.sources) ||
    v.sources.length !== 3 ||
    v.sources.some((s) => !['实测', '估算', '默认', '场景'].includes(s)) ||
    !Array.isArray(v.parts) ||
    v.parts.length > (v.template === 'assembly' ? MAX_SOLIDS : 18) ||
    Object.keys(v).some((k) => !['version', 'template', 'name', 'size', 'sources', 'parts'].includes(k))
  )
    throw Error('模型定义无效或版本不受支持。');
  const base = makeModel(v.template);
  if (v.parts.length < base.parts.length) throw Error('模型缺少部件。');
  v.parts.forEach((p, i) => {
    const expected = base.parts[v.template === 'assembly' ? 0 : i];
    if (!expected && (v.template === 'tank' || !p || typeof p.id !== 'string' || !isExtra(p.id)))
      throw Error('未知部件。');
    checkPart(p, expected ?? part(p.id, '附加面板', '#567abc', 0.5, 0.5, 0.1, 0.1));
  });
  const visible = v.template === 'assembly' ? v.parts.some((p) => p.visible) : v.parts[0].visible;
  if (!visible || new Set(v.parts.map((p) => p.id)).size !== v.parts.length)
    throw Error('模型部件重复或主体不可见。');
  return v;
}
export function patchPart(model: Recipe, id: string, patch: Partial<Part>): Recipe {
  const parts = model.parts.map((p) => (p.id === id ? { ...p, ...patch } : p));
  return model.template === 'assembly' ? withSolids(model, parts) : { ...model, parts };
}
export function resize(model: Recipe, size: Size): Recipe {
  const ratio = size[1] / model.size[1];
  return {
    ...model,
    size,
    parts: model.parts.map((p) => (p.pitch ? { ...p, pitch: rounded(p.pitch * ratio) } : p)),
  };
}
export function calibrate(model: Recipe, i: number, value: number, proportional: boolean): Recipe {
  if (!bounded(value, 0.1, 100)) throw Error('尺寸应在 0.1 到 100 米之间。');
  const ratio = value / model.size[i];
  const size = model.size.map((n, j) =>
    i === j ? value : proportional && model.sources[j] !== '实测' ? rounded(n * ratio) : n
  ) as Size;
  if (!validSize(size)) throw Error('等比调整会超出尺寸范围，请先关闭等比缩放。');
  const next = resize(model, size);
  next.sources = [...model.sources];
  next.sources[i] = '实测';
  return next;
}
export function frontRect(p: Part, [w, h]: Size) {
  const half = (p.width * w) / 2;
  const span = ((p.count || 1) - 1) * (p.pitch || 0);
  const first = p.y * h;
  const bottom = first - (p.anchor === 'top' ? span : 0) - (p.height * h) / 2;
  return { left: p.x * w - half, right: p.x * w + half, bottom, top: bottom + p.height * h + span };
}
export function issue(model: Recipe): string {
  try {
    readRecipe(model);
  } catch (e) {
    return (e as Error).message;
  }
  if (model.template === 'assembly') return '';
  const [w, h] = model.size;
  const active = model.parts.filter((p) => p.visible && adjustable(p));
  const bounds = active.map((p) => frontRect(p, model.size));
  for (const [i, p] of active.entries()) {
    const a = bounds[i];
    if (p.pitch !== undefined && p.pitch < p.height * h) return '散热栅间距小于单条高度，请增大中心间距。';
    if (a.left < w * 0.035 || a.right > w * 0.965 || a.bottom < 0.107 * h || a.top > 0.965 * h)
      return p.name + ' 超出正面可用区域，请减小尺寸或移动位置。';
    for (let j = i + 1; j < active.length; j++) {
      const b = bounds[j];
      if (a.left < b.right && a.right > b.left && a.bottom < b.top && a.top > b.bottom)
        return p.name + ' 与 ' + active[j].name + ' 重叠，请调整位置或数量。';
    }
  }
  return '';
}
export function maxVents(model: Recipe) {
  // Adding stripes only extends the rectangle away from its fixed edge.
  let low = 0, high = countLimit('vents');
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    if (issue(patchPart(model, 'vents', { count }))) high = count - 1;
    else low = count;
  }
  return low;
}
// Measure clearance from the fixed stripe towards the next overlapping
// attachment or the edge. Offer only adjustments that pass the full check.
export function ventClearance(model: Recipe) {
  const p = getPart(model, 'vents');
  if (!p?.visible || !p.pitch || !p.count || p.count < 2 || issue(patchPart(model, p.id, { count: 1 }))) return;
  const first = frontRect({ ...p, count: 1 }, model.size),
    up = p.anchor === 'bottom';
  const height = model.size[1];
  let available = up ? 0.965 * height - first.top : first.bottom - 0.107 * height;
  for (const other of model.parts) {
    if (other === p || !other.visible || !adjustable(other)) continue;
    const box = frontRect(other, model.size);
    if (first.left >= box.right || first.right <= box.left) continue;
    const distance = up ? box.bottom - first.top : first.bottom - box.top;
    if (distance >= 0) available = Math.min(available, distance);
  }
  const missing = rounded((p.pitch * (p.count - 1) - available) * 1000);
  if (missing <= 0) return;
  const pitch = Math.floor((available * 1000) / (p.count - 1)) / 1000;
  const adjusted = patchPart(model, p.id, { pitch });
  return { missing: Math.ceil(missing), pitch: issue(adjusted) ? undefined : pitch };
}
function preparePlate(model: Recipe) {
  if (model.template === 'assembly') throw Error('请在通用物体中添加独立部件。');
  if (model.template === 'tank') throw Error('圆柱罐体暂不支持平面附件。');
  const number = Array.from({ length: 12 }, (_, i) => i + 1).find((i) => !getPart(model, 'plate-' + i));
  if (!number) throw Error('每个模型最多允许 12 个附加面板。');
  return (x: number, y: number, w: number, h: number, pin?: [number, number]) => {
    const extra = part('plate-' + number, '附加面板 ' + number, '#e2e8f0', x, y, w, h);
    if (pin) extra.pin = pin;
    return { ...model, parts: [...model.parts, extra] };
  };
}
export function addPlate(model: Recipe, pin?: [number, number]): Recipe {
  const append = preparePlate(model);
  for (const x of [0.45, 0.2, 0.7, 0.85]) {
    for (const y of [0.5, 0.61, 0.38, 0.88, 0.22, 0.76, 0.15]) {
      const next = append(x, y, 0.14, 0.055, pin);
      if (!issue(next)) return next;
    }
  }
  throw Error('正面没有足够空间，请先移动其他部件。');
}
// Project the drawn rectangle directly, even when no default plate fits the grid.
export function tracePlate(model: Recipe, { x, y, w, h }: { x: number; y: number; w: number; h: number }) {
  const append = preparePlate(model);
  return append(rounded(x + w / 2), rounded(1 - y - h / 2), rounded(w), rounded(h));
}
export function editRevision(entity: any) {
  return JSON.stringify([
    entity.id,
    entity.assetId,
    entity.kind,
    entity.name,
    entity.position,
    entity.rotation,
    entity.size,
    entity.parentId,
    entity.locked,
  ]);
}
export function initialPlacement(worldSize: number, at?: number[]): Placement {
  return { x: at?.[0] ?? worldSize / 2, z: at?.[2] ?? worldSize / 2, rotation: 0, kind: 'decoration' };
}

export function mergePlates(model: Recipe, id: string, otherId: string): Recipe {
  const a = getPart(model, id),
    b = getPart(model, otherId);
  if (!a || !b || !isExtra(id) || !isExtra(otherId) || a === b) throw Error('请选择两个不同的附加面板。');
  const left = Math.min(a.x - a.width / 2, b.x - b.width / 2),
    right = Math.max(a.x + a.width / 2, b.x + b.width / 2);
  const low = Math.min(a.y - a.height / 2, b.y - b.height / 2),
    high = Math.max(a.y + a.height / 2, b.y + b.height / 2);
  const x = rounded((left + right) / 2),
    y = rounded((low + high) / 2);
  const next = patchPart({ ...model, parts: model.parts.filter((p) => p !== b) }, id, {
    x,
    y,
    width: rounded(right - left),
    height: rounded(high - low),
    pin: [x, rounded(1 - y)],
  });
  const error = issue(next);
  if (error) throw Error(error);
  return next;
}
