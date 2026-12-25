import {
  adjustable,
  countLimit,
  getPart,
  materials,
  patchPart,
  readRecipe,
  resize,
  rounded,
  validColor,
  type Part,
  type Recipe,
  type Size,
} from './model';
import { ask } from './analysis';
import { assemblyScale, directions, isAxis, isShape, isSolid, shapes, type Axis, type Shape } from './assembly';

const distances = { width: 0, height: 1, depth: 2, x: 0, y: 1, z: 2 } as const;
type Distance = keyof typeof distances;
const isDistance = (key: string): key is Distance => Object.prototype.hasOwnProperty.call(distances, key);
type Change = Partial<
  Pick<
    Part,
    'color' | 'material' | 'count' | 'pitch' | 'anchor' | 'shape' | 'axis' | 'rx' | 'ry' | 'rz' | Distance
  >
>;
export const fields: Record<keyof Change, string> = {
  color: '颜色',
  material: '材质',
  count: '数量',
  pitch: '中心间距',
  width: '宽度',
  height: '高度',
  depth: '深度',
  x: '水平位置',
  y: '垂直位置',
  z: '前后位置',
  rx: '绕 X 轴',
  ry: '绕 Y 轴',
  rz: '绕 Z 轴',
  shape: '形状',
  axis: '朝向',
  anchor: '固定边',
};
const colors: Record<string, string> = {
  深灰: '#414952',
  浅灰: '#bcc4cc',
  灰: '#78838e',
  红: '#df4545',
  橙: '#ed892e',
  黄: '#ebc147',
  绿: '#3f9569',
  蓝: '#347ccc',
  黑: '#202630',
  白: '#f0f1f3',
  紫: '#8e68c7',
};
export function editable(part: Part): (keyof Change)[] {
  const keys: (keyof Change)[] = ['color', 'material'];
  if (isSolid(part))
    return [...keys, 'shape', 'axis', 'width', 'height', 'depth', 'x', 'y', 'z', 'rx', 'ry', 'rz'];
  if (part.id === 'body') keys.push('width', 'height', 'depth');
  if (part.count) keys.push('count');
  if (part.pitch) keys.push('pitch', 'anchor');
  if (adjustable(part)) keys.push('width', 'height', 'x', 'y');
  return keys;
}
// The protocol uses physical millimetres and explicitly scoped part identifiers.
// Model responses never replace an entire recipe or set scene properties.
export function describe(model: Recipe, id: string) {
  const part = getPart(model, id);
  if (isSolid(part)) {
    const { color, material, shape, axis, rx, ry, rz } = part;
    const values: Change = { color, material, shape, axis, rx, ry, rz };
    const scale = assemblyScale(model);
    for (const key of Object.keys(distances) as Distance[])
      values[key] = rounded(part[key] * scale[distances[key]] * 1000);
    return values;
  }
  const [w, h] = model.size;
  const values: Change = {};
  for (const k of editable(part)) {
    if (k === 'depth') {
      values.depth = rounded(model.size[2] * 1000);
      continue;
    }
    const v = part[k];
    if (k === 'width' || k === 'x') values[k] = rounded(part[k] * w * 1000);
    else if (k === 'height' || k === 'y') values[k] = rounded(part[k] * h * 1000);
    else if (k === 'pitch') values[k] = rounded(part.pitch! * 1000);
    else Object.assign(values, { [k]: v });
  }
  return values;
}
export function applyChange(model: Recipe, id: string, input: unknown): Recipe {
  const p = getPart(model, id);
  if (!p || !input || typeof input !== 'object' || Array.isArray(input)) throw Error('没有可用的修改建议。');
  const patch: Change = {};
  const size: Size = [...model.size];
  const allowed = editable(p);
  const scale = isSolid(p) ? assemblyScale(model) : null;
  for (const [key, v] of Object.entries(input)) {
    const k = key as keyof Change;
    if (!allowed.includes(k)) throw Error('本次修改超出所选部件的可编辑范围。');
    if (k === 'color' && validColor(v)) patch.color = v;
    else if (k === 'shape' && isShape(v)) patch.shape = v;
    else if (k === 'axis' && isAxis(v)) patch.axis = v;
    else if (scale && isDistance(k) && typeof v === 'number' && Number.isFinite(v)) {
      const position = k === 'x' || k === 'y' || k === 'z';
      if (v < (position ? -100000 : 0.1) || v > 100000) throw Error('请检查部件位置或尺寸，尺寸至少为 0.1 毫米。');
      patch[k] = v / (1000 * scale[distances[k]]);
    } else if ((k === 'rx' || k === 'ry' || k === 'rz') && typeof v === 'number' && Math.abs(v) <= 360)
      patch[k] = v;
    else if (k === 'anchor' && (v === 'bottom' || v === 'top')) patch.anchor = v;
    else if (k === 'material' && typeof v === 'string' && Object.prototype.hasOwnProperty.call(materials, v))
      patch.material = v as Part['material'];
    else if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      if (p.id === 'body' && (k === 'width' || k === 'height' || k === 'depth')) {
        const axis = ['width', 'height', 'depth'].indexOf(k);
        if (v < 100 || v > 100000) throw Error('整体尺寸应在 0.1 至 100 米之间。');
        if (model.sources[axis] === '实测' && Math.abs(model.size[axis] * 1000 - v) > 0.0001)
          throw Error('该轴已按实测锁定，请先在尺寸面板解锁后再提交指令。');
        size[axis] = v / 1000;
      } else if (k === 'count' && Number.isInteger(v) && v <= countLimit(id)) patch.count = v;
      else if (k === 'pitch' && v <= 10000 && v >= 1) patch.pitch = v / 1000;
      else if (k === 'x' || k === 'y' || k === 'width' || k === 'height') {
        const scale = (k === 'x' || k === 'width' ? model.size[0] : model.size[1]) * 1000;
        if (v > scale || v < scale * 0.001) throw Error('修改值超出模型尺寸。');
        patch[k] = rounded(v / scale);
      } else throw Error('数量或间距超出允许范围。');
    } else throw Error('请检查颜色、材质或参数值。');
  }
  if (p.pitch && patch.anchor && patch.anchor !== p.anchor && patch.y === undefined) {
    const delta = ((p.count! - 1) * p.pitch) / model.size[1];
    patch.y = rounded(p.y + (p.anchor === 'bottom' ? delta : -delta));
  }
  const next = patchPart(p.id === 'body' ? resize(model, size) : model, id, patch);
  if (isSolid(p)) readRecipe(next);
  if (p.id === 'body')
    next.sources = next.sources.map((s, i) => (size[i] === model.size[i] ? s : '估算')) as Recipe['sources'];
  if (!Object.keys(changes(model, next, id)).length) throw Error('没有参数变化，请换一种描述。');
  return next;
}
export function changes(before: Recipe, after: Recipe, id: string) {
  const a = describe(before, id),
    b = describe(after, id);
  const result: Record<string, [string, string]> = {};
  for (const key of editable(getPart(before, id))) {
    const pretty = (value: unknown) => {
      if (key === 'shape') return shapes[value as Shape];
      if (key === 'axis') return directions[value as Axis];
      if (key === 'rx' || key === 'ry' || key === 'rz') return value + '°';
      if (key === 'material') return materials[value as Part['material']];
      if (key === 'anchor') return value === 'bottom' ? '底边' : '顶边';
      return typeof value === 'number'
        ? Number(value.toFixed(3)) + (key === 'count' ? (id === 'vents' ? ' 条' : ' 个') : ' mm')
        : String(value);
    };
    if (a[key] !== b[key]) result[fields[key]] = [pretty(a[key]), pretty(b[key])];
  }
  return result;
}
// Normalise quantities only in front of a known unit. Avoid changing object
// names or mistaking the last digit of 十二米 for an entire distance.
function quantities(text: string) {
  const digits = '零一二三四五六七八九';
  return text
    .normalize('NFKC')
    .replace(/两/g, '二')
    .replace(
      /([零一二三四五六七八九十百千]+)(?:点([零一二三四五六七八九]+))?(?=\s*(?:毫米|厘米|公分|米|mm|cm|m|个|条|根|排|片|圈|度|°))/gi,
      (_, whole: string, fraction?: string) => {
        let total = 0,
          part = 0;
        for (const c of whole) {
          const digit = digits.indexOf(c);
          if (digit !== -1) part = part * 10 + digit;
          else {
            total += (part || 1) * (c === '千' ? 1000 : c === '百' ? 100 : 10);
            part = 0;
          }
        }
        return (
          String(total + part) + (fraction ? '.' + Array.from(fraction, (c) => digits.indexOf(c)).join('') : '')
        );
      }
    );
}
function localEdit(text: string, model: Recipe, id: string): Change {
  text = quantities(text).replace(/(\d+(?:\.\d+)?)\s*(厘米|毫米|公分|米|cm|mm|m)\s*(高|宽|深)/gi, '$3$1$2');
  const delta: Change = {};
  const current = describe(model, id);
  if (current.shape) {
    const shape = (Object.keys(shapes) as Shape[]).find(
      (k) => text.includes('改成' + shapes[k]) || text.includes('改为' + shapes[k])
    );
    if (shape) delta.shape = shape;
    for (const match of text.matchAll(
      /绕\s*([xyz])\s*轴?\s*(旋转|转动|设为|改为)\s*([+-]?\d+(?:\.\d+)?)\s*(?:度|°)/gi
    )) {
      const key = ('r' + match[1].toLowerCase()) as 'rx' | 'ry' | 'rz';
      delta[key] = (/转/.test(match[2]) ? current[key]! : 0) + Number(match[3]);
    }
  }
  const count = text.match(/(增加|减少|加|减|改成|改为|变成|设为)?\s*(\d+)\s*(?:个|条|根|排|片|圈)/);
  if (count) {
    const countValue = Number(count[2]);
    delta.count = /加/.test(count[1])
      ? (current.count ?? 0) + countValue
      : /减/.test(count[1])
        ? (current.count ?? 0) - countValue
        : countValue;
    if (current.anchor && /向上|固定底/.test(text)) delta.anchor = 'bottom';
    else if (current.anchor && /向下|固定顶/.test(text)) delta.anchor = 'top';
  }
  const hex = text.match(/#[0-9a-fA-F]{6}/);
  if (hex) delta.color = hex[0];
  else {
    const color = Object.keys(colors).find((c) => text.includes(c + '色') || text.endsWith(c));
    if (color) delta.color = colors[color];
  }
  for (const [value, name] of Object.entries(materials))
    if (text.includes(name)) delta.material = value as Part['material'];
  for (const match of text.matchAll(
    /(间距|宽度?|高度?|深度?|向[左右上下前后]|[左右上下前后]移)[^\d，。,.+-]{0,5}(\d+(?:\.\d+)?)\s*(毫米|厘米|公分|米|mm|cm|m)/gi
  )) {
    const [, axis, raw, unit] = match;
    const n = Number(raw) * (/^(米|m)$/i.test(unit) ? 1000 : /^(厘米|公分|cm)$/i.test(unit) ? 10 : 1);
    if (axis === '间距') delta.pitch = n;
    else if (axis.startsWith('宽')) delta.width = n;
    else if (axis.startsWith('高')) delta.height = n;
    else if (axis.startsWith('深')) delta.depth = n;
    else if (/[左右]/.test(axis)) delta.x = (current.x ?? 0) + (axis.includes('左') ? -n : n);
    else if (/[前后]/.test(axis)) delta.z = (current.z ?? 0) + (axis.includes('后') ? -n : n);
    else delta.y = (current.y ?? 0) + (axis.includes('下') ? -n : n);
  }
  if (!Object.keys(delta).length)
    throw Error('本机支持颜色、材质、数量和带单位的尺寸或移动指令。也可以直接调整右侧参数。');
  return delta;
}
export async function suggest(model: Recipe, id: string, text: string, remote: boolean, signal: AbortSignal) {
  const p = getPart(model, id);
  if (!text.trim()) throw Error('请描述要修改的内容。');
  if (
    model.parts.some(
      (part) => part.id !== id && part.visible && text.includes(part.name) && !p.name.includes(part.name)
    )
  )
    throw Error('指令提到了其他部件，请先选中要修改的部件。');
  const result = remote
    ? await ask(
        { action: 'edit', instruction: text, part: { id, name: p.name, values: describe(model, id) } },
        signal
      )
    : { id, changes: localEdit(text, model, id) };
  if (result?.id !== id) throw Error('服务返回的部件与当前选择不一致，请重新提交。');
  return applyChange(model, id, result.changes);
}
