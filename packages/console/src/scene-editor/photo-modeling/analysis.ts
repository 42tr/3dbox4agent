import { imageSize } from '../../../../scene-core/src/glb.js';
import { isAxis, isShape, MAX_SOLIDS, solid } from './assembly';
import {
  getPart,
  issue,
  isTemplate,
  makeModel,
  materials,
  readRecipe,
  countLimit,
  resize,
  rounded,
  validColor,
  validSize,
  validName,
  type Recipe,
  type Template,
  type Size,
} from './model';

export type Rect = { x: number; y: number; w: number; h: number };
export type Photo = { name: string; image: HTMLCanvasElement; bytes: number };
export type Detection = { id: string; label: string };
export const full: Rect = { x: 0, y: 0, w: 1, h: 1 };
function canvas(w: number, h: number) {
  const result = document.createElement('canvas');
  result.width = w;
  result.height = h;
  return result;
}
export async function decodePhoto(file: File): Promise<Photo> {
  if (file.size > 15 * 1024 * 1024) throw Error('照片超过 15 MiB，请先缩小图片。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const [w, h] = imageSize(bytes, bytes[0] === 137 ? 'image/png' : 'image/jpeg');
  if (!w || !h || w * h > 48000000 || Math.max(w, h) > 16384)
    throw Error('照片尺寸过大，请缩小到 4800 万像素以内。');
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const k = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
    const image = canvas(Math.max(1, Math.round(bitmap.width * k)), Math.max(1, Math.round(bitmap.height * k)));
    const ctx = image.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, image.width, image.height);
    ctx.drawImage(bitmap, 0, 0, image.width, image.height);
    return { name: file.name, image, bytes: file.size };
  } finally {
    bitmap.close();
  }
}
// Flatten redactions before resampling. Re-encode a fresh raster; don't pass
// filenames, EXIF, or the original file to the vision service.
export function selection(image: HTMLCanvasElement, rect: Rect, masks: Rect[]) {
  const x = Math.ceil(rect.x * image.width),
    y = Math.ceil(rect.y * image.height);
  const w = Math.floor((rect.x + rect.w) * image.width) - x,
    h = Math.floor((rect.y + rect.h) * image.height) - y;
  if (Math.min(w, h) < 32) throw Error('选区过小，请重新框选。');
  const out = canvas(w, h),
    ctx = out.getContext('2d')!;
  ctx.drawImage(image, x, y, w, h, 0, 0, w, h);
  ctx.fillStyle = '#141d29';
  for (const m of masks)
    ctx.fillRect(
      Math.floor(m.x * image.width) - x - 1,
      Math.floor(m.y * image.height) - y - 1,
      Math.ceil(m.w * image.width) + 3,
      Math.ceil(m.h * image.height) + 3
    );
  return out;
}

// A front-facing run of dark horizontal slots produces regularly spaced
// troughs in a row-luminance profile. Require several consistent observations;
// otherwise keep the editable defaults instead of fitting noise.
export function slotPattern(luma: number[]) {
  const top = Math.floor(luma.length * 0.53),
    bottom = Math.ceil(luma.length * 0.89);
  const sample = luma.slice(top, bottom).sort((a, b) => a - b);
  const light = sample[Math.floor(0.85 * sample.length)],
    dark = sample[Math.floor(0.09 * sample.length)];
  if (light - dark < 32) return;
  const mid = (light + dark) / 2;
  const runs: { center: number; width: number }[] = [];
  for (let row = top; row < bottom; row++) {
    if (luma[row] >= mid) continue;
    const start = row;
    while (row < bottom && luma[row] < mid) row++;
    if (start > top && row < bottom && row - start >= 2)
      runs.push({ center: (start + row) / 2, width: row - start });
  }
  if (runs.length < 4 || runs.length > 32) return;
  const first = runs[0].center,
    last = runs[runs.length - 1].center;
  const pitch = (last - first) / (runs.length - 1);
  if (
    pitch < 4 ||
    runs.some(
      ({ center, width }, i) => Math.abs(center - first - i * pitch) > 0.22 * pitch || width > 0.78 * pitch
    )
  )
    return;
  return {
    y: 1 - last / luma.length,
    pitch: pitch / luma.length,
    count: runs.length,
    height: runs.reduce((sum, r) => sum + r.width, 0) / runs.length / luma.length,
  };
}

// Fit high-contrast, front-facing cabinet details. Use only isolated, dense
// rectangles in plausible regions. A logo, shadow or ambiguous pair should
// not move the editable defaults.
export function cabinetDetails(pixels: Uint8ClampedArray, w: number, h: number, bodyLuma: number, aspect = w / h) {
  type Detail = { id: 'panel' | 'handle'; x: number; y: number; width: number; height: number };
  const dark = new Uint8Array(w * h),
    region = new Uint32Array(w * h);
  for (let i = 0; i < dark.length; i++) {
    const r = pixels[i * 4],
      g = pixels[i * 4 + 1],
      b = pixels[i * 4 + 2];
    if (r === 20 && g === 29 && b === 41) continue;
    if (r * 0.3 + g * 0.6 + b * 0.1 < Math.min(bodyLuma - 48, bodyLuma * 0.59)) dark[i] = 1;
  }
  const matches: Detail[] = [];
  for (let start = 0; start < dark.length; start++) {
    if (!dark[start]) continue;
    let count = 0,
      left = w,
      right = 0,
      top = h,
      bottom = 0;
    function visit(i: number) {
      if (dark[i]) {
        dark[i] = 0;
        region[count++] = i;
      }
    }
    visit(start);
    for (let head = 0; head < count; head++) {
      const i = region[head],
        u = i % w,
        v = Math.floor(i / w);
      left = Math.min(left, u);
      right = Math.max(right, u);
      top = Math.min(top, v);
      bottom = Math.max(bottom, v);
      if (u > 0) visit(i - 1);
      if (u < w - 1) visit(i + 1);
      if (v > 0) visit(i - w);
      if (v < h - 1) visit(i + w);
    }
    if (count < 20) continue;
    const density = count / ((right - left + 1) * (bottom - top + 1));
    const width = rounded((right - left + 1) / w),
      height = rounded((bottom - top + 1) / h);
    const x = rounded((left + right + 1) / (2 * w)),
      y = rounded(1 - (top + bottom + 1) / (2 * h));
    if (left < 0.035 * w || right + 1 > 0.965 * w || top < 0.035 * h || bottom + 1 > 0.893 * h) continue;
    if (
      density >= 0.65 &&
      width >= 0.18 &&
      width <= 0.78 &&
      height >= 0.065 &&
      height <= 0.3 &&
      width > 1.25 * height &&
      y > 0.61 &&
      y < 0.91
    )
      matches.push({ id: 'panel', x, y, width, height });
    // A bent or angled handle can cover less of its bounding rectangle.
    // Measure elongation in the original crop, not in the resized thumbnail.
    if (
      density >= 0.43 &&
      width >= 0.018 &&
      width <= 0.115 &&
      height >= 0.075 &&
      height <= 0.32 &&
      height > 2.1 * width * aspect &&
      (x < 0.32 || x > 0.68) &&
      y > 0.25 &&
      y < 0.74
    )
      matches.push({ id: 'handle', x, y, width, height });
  }
  return matches.filter((p) => matches.filter((q) => p.id === q.id).length === 1);
}

// Local mode is a fit to a user-selected template. Estimate the finish
// from the dominant central color cluster, ignoring borders.
export function fitPhoto(template: Template, image: HTMLCanvasElement) {
  const thumb = canvas(96, 96),
    ctx = thumb.getContext('2d')!;
  ctx.drawImage(image, 0, 0, 96, 96);
  const pixels = ctx.getImageData(12, 10, 72, 76).data;
  const bins = new Map<number, number[]>();
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
    if (r === 20 && g === 29 && b === 41) continue;
    const key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
    const bin = bins.get(key) ?? [0, 0, 0, 0];
    bin[0] += 1;
    bin[1] += r;
    bin[2] += g;
    bin[3] += b;
    bins.set(key, bin);
  }
  const color = [...bins.values()].sort((a, b) => b[0] - a[0])[0];
  const m = makeModel(template),
    matched: Detection[] = [];
  const width = rounded(Math.min(100, Math.max(0.1, (m.size[1] * image.width) / image.height)));
  m.size[0] = width;
  m.sources[0] = '估算';
  if (template === 'tank') {
    m.size[2] = width;
    m.sources[2] = '估算';
  }
  if (color) {
    const hex =
      '#' +
      color
        .slice(1)
        .map((n) =>
          Math.round(n / color[0])
            .toString(16)
            .padStart(2, '0')
        )
        .join('');
    for (const p of m.parts) if (['body', 'door', 'ribs', 'doors', 'piece-1'].includes(p.id)) p.color = hex;
  }
  if (template === 'cabinet') {
    // Fitted details take priority over unobserved template defaults. Restore
    // the latter only where they do not intersect a measured rectangle.
    const details = m.parts.filter((p) => ['panel', 'handle', 'vents'].includes(p.id));
    for (const p of details) p.visible = false;
    if (color) {
      const sample = canvas(160, 192),
        sampleCtx = sample.getContext('2d')!;
      sampleCtx.drawImage(image, 0, 0, 160, 192);
      const luma = (color[1] * 0.3 + color[2] * 0.6 + color[3] * 0.1) / color[0];
      const candidates = cabinetDetails(
        sampleCtx.getImageData(0, 0, 160, 192).data,
        160,
        192,
        luma,
        image.width / image.height
      );
      for (const detail of candidates) {
        const p = getPart(m, detail.id),
          prior = { ...p };
        Object.assign(p, detail, { visible: true, pin: [detail.x, rounded(1 - detail.y)] });
        if (issue(m)) Object.assign(p, prior);
        else matched.push({ id: p.id, label: p.name });
      }
    }
    const strip = canvas(64, 480),
      s = strip.getContext('2d')!;
    s.drawImage(image, image.width * 0.32, 0, image.width * 0.32, image.height, 0, 0, 64, 480);
    const pixels = s.getImageData(0, 0, 64, 480).data;
    const profile = Array.from({ length: 480 }, (_, row) => {
      let sum = 0;
      for (let i = row * 256; i < (row + 1) * 256; i += 4)
        sum += pixels[i] * 0.3 + pixels[i + 1] * 0.6 + pixels[i + 2] * 0.1;
      return sum / 64;
    });
    const slots = slotPattern(profile);
    if (slots) {
      const v = getPart(m, 'vents'),
        prior = { ...v };
      Object.assign(v, {
        visible: true,
        count: slots.count,
        y: rounded(slots.y),
        height: rounded(slots.height),
        pitch: rounded(slots.pitch * m.size[1]),
        pin: [0.48, rounded(1 - slots.y - (slots.pitch * (slots.count - 1)) / 2)],
      });
      if (issue(m)) Object.assign(v, prior);
      else matched.push({ id: v.id, label: v.name + ' ' + v.count + ' 条' });
    }
    for (const p of details) {
      if (p.visible) continue;
      p.visible = true;
      if (issue(m)) p.visible = false;
    }
  }
  return { model: m, matched };
}

const service = '/console-api/photo-modeling';
export async function serviceInfo(signal: AbortSignal): Promise<{ label: string; reason: string }> {
  try {
    const res = await fetch(service, { signal, credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) return { label: '', reason: '登录 Console 后可使用已配置的 AI 服务。' };
    const info = await res.json();
    if (res.ok && info.enabled && typeof info.label === 'string') return { label: info.label, reason: '' };
  } catch {
    signal.throwIfAborted();
  }
  return { label: '', reason: '未连接 AI 服务，仍可在本机按照片匹配模板。' };
}
export async function ask(body: unknown, signal: AbortSignal) {
  const res = await fetch(service, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
    credentials: 'same-origin',
  });
  if (!res.ok)
    throw Error(
      (
        {
          401: '登录已过期，请登录后重试。',
          413: '选区过大，请缩小后重试。',
          429: '建模服务繁忙，请稍后再试。',
          503: '暂未配置建模服务，可改用本机模式。',
          504: '建模服务超时，请重试。',
        } as Record<number, string>
      )[res.status] || '建模服务未返回有效结果，请重试或改用本机模式。'
    );
  return res.json();
}
function vector(value: unknown, min: number, max: number): value is Size {
  return (
    Array.isArray(value) && value.length === 3 && value.every((n) => Number.isFinite(n) && n >= min && n <= max)
  );
}
function validPin(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
}
// Project only known primitive parameters. Never accept IDs, meshes, paths or
// extra fields from the provider as part of the editable scene definition.
function visionSolid(item: any, index: number, [w, h, d]: Size) {
  if (
    !isShape(item?.shape) ||
    !vector(item.center, 0, 1) ||
    !vector(item.size, 0.00001, 1) ||
    (item.rotation !== undefined && !vector(item.rotation, -360, 360)) ||
    (item.axis !== undefined && !isAxis(item.axis))
  )
    throw Error('第 ' + index + ' 个部件的形状、位置或尺寸无效，请重新分析。');
  const [x, y, z] = item.center;
  const name = validName(item.name) ? item.name.trim() : '部件 ' + index;
  const p = solid(
    index,
    name,
    item.shape,
    [(x - 0.5) * w, y * h, (z - 0.5) * d],
    [item.size[0] * w, item.size[1] * h, item.size[2] * d]
  );
  p.axis = item.axis ?? 'y';
  if (item.rotation) [p.rx, p.ry, p.rz] = item.rotation;
  p.pin = validPin(item.pin) ? item.pin : [x, 1 - y];
  if (validColor(item.color)) p.color = item.color;
  if (typeof item.material === 'string' && Object.prototype.hasOwnProperty.call(materials, item.material))
    p.material = item.material;
  return p;
}
export function fromVision(input: any, mode: 'auto' | 'assembly' = 'auto'): Recipe {
  if (!input || !isTemplate(input.template))
    throw Error(
      input?.reason === 'multiple'
        ? '选区里有多个物体，请框选其中一个，或填写主体名称后重试。'
        : '没有识别出完整物体，请调整选区、填写主体名称，或切到本机模式手动添加部件。'
    );
  if (mode === 'assembly' && input.template !== 'assembly')
    throw Error('未返回独立部件，请填写主体名称后重新分析。');
  if (
    !validSize(input.size) ||
    !Array.isArray(input.parts) ||
    !input.parts.length ||
    input.parts.length > (input.template === 'assembly' ? MAX_SOLIDS : 12)
  )
    throw Error('识别结果缺少有效尺寸或部件，请重试或使用本机模板。');
  const m = resize(makeModel(input.template), input.size as Size);
  m.sources = ['估算', '估算', '估算'];
  if (validName(input.name)) m.name = input.name.trim();
  if (m.template === 'assembly') {
    m.parts = input.parts.map((item: unknown, i: number) => visionSolid(item, i + 1, m.size));
    return readRecipe(m);
  }
  const seen = new Set<string>();
  for (const item of input.parts) {
    const p = getPart(m, item?.id);
    if (!p || seen.has(p.id)) throw Error('服务返回了重复或未知的部件，请重新分析。');
    seen.add(p.id);
    if (validColor(item.color)) p.color = item.color;
    if (validPin(item.pin)) p.pin = item.pin;
    if (p.count && Number.isInteger(item.count) && item.count >= 1 && item.count <= countLimit(p.id))
      p.count = item.count;
    if (
      item.box &&
      ['panel', 'handle', 'vents'].includes(p.id) &&
      Array.isArray(item.box) &&
      item.box.length === 4 &&
      item.box.every((n: unknown) => typeof n === 'number' && n >= 0 && n <= 1)
    ) {
      const [x, y, w, h] = item.box;
      if (w >= 0.01 && h >= 0.01 && x + w <= 1 && y + h <= 1) {
        p.x = rounded(x + w / 2);
        p.width = w;
        p.y = rounded(1 - y - h / 2);
        if (p.count) {
          p.height = rounded(Math.max(0.001, (0.45 * h) / p.count));
          p.pitch = rounded(Math.max(0.001, (h * m.size[1]) / p.count));
          p.y = rounded(1 - y - h + h / (2 * p.count));
        } else p.height = h;
      }
    }
  }
  if (!seen.has('body')) throw Error('未识别到主体，请选中一个完整物体。');
  for (const p of m.parts) p.visible = seen.has(p.id);
  return m;
}
