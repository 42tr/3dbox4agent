import Core from '../../../../scene-core/src/index.js';
import { readGLB, inspectGLB } from '../../../../scene-core/src/glb.js';
import { randomUUID } from '../../../../scene-core/src/browser-crypto.js';
import { assetBytes, localScenes } from '../storage';
import { exportModel } from './geometry';
import {
  editRevision,
  firstVisibleId,
  getPart,
  issue,
  readRecipe,
  resize,
  validName,
  validSize,
  type Draft,
  type Placement,
  type Recipe,
} from './model';

export function definition(bytes: Uint8Array): Recipe | undefined {
  const { json } = readGLB(bytes);
  const value = json.scenes?.[json.scene ?? 0]?.extras?.threeboxPhoto;
  if (value) return readRecipe(value);
}
export function editDraft(entity: any, recipe: Recipe): Draft {
  if (!validSize(entity.size)) throw Error('请先将对象尺寸调整到 0.1 至 100 米。');
  if (entity.kind === 'obstacle' && entity.position[1] !== 0)
    throw Error('障碍设施需要贴地，请先在对象属性中点击「贴地」。');
  const model = resize(recipe, entity.size);
  if (validName(entity.name, 100)) model.name = entity.name;
  model.sources = model.sources.map((s, i) =>
    Math.abs(recipe.size[i] - model.size[i]) > 0.00001 ? '场景' : s
  ) as Recipe['sources'];
  return {
    model,
    target: entity.id,
    revision: editRevision(entity),
    selection: firstVisibleId(model),
    placement: {
      x: entity.position[0],
      z: entity.position[2],
      rotation: entity.rotation,
      kind: entity.kind === 'obstacle' ? 'obstacle' : 'decoration',
    },
  };
}
export function footprint(model: Recipe, pos: Placement) {
  return Core.bounds({ position: [pos.x, 0, pos.z], size: model.size, rotation: pos.rotation });
}
export function outside(model: Recipe, pos: Placement, side: number) {
  const b = footprint(model, pos);
  return (
    ![pos.x, pos.z, pos.rotation].every(Number.isFinite) ||
    Math.abs(pos.rotation) > Math.PI * 2 ||
    b.x < -1e-6 ||
    b.y < -1e-6 ||
    b.x + b.w > side + 1e-6 ||
    b.y + b.h > side + 1e-6
  );
}
export function checkTarget(doc: any, draft: Draft) {
  if (!draft.target) return;
  const entity = doc.entities.find((v: any) => v.id === draft.target);
  if (!entity || draft.revision !== editRevision(entity) || entity.visual || entity.importSource)
    throw Error('原对象已更改或移除，请重新载入或另存为新对象。');
  const index = Core.buildHierarchyIndex(doc);
  if (
    draft.placement.kind !== (entity.kind === 'obstacle' ? 'obstacle' : 'decoration') ||
    draft.placement.x !== entity.position[0] ||
    draft.placement.z !== entity.position[2] ||
    draft.placement.rotation !== entity.rotation
  )
    throw Error('对象变换已更改，请重新载入。');
  if (index.isLocked(entity.id)) throw Error('对象已锁定，请先解锁。');
  if (entity.kind === 'obstacle' && entity.position[1] !== 0) throw Error('原障碍未贴地，请先在场景中贴地。');
  if (index.descendants(entity.id).length && entity.size.some((v: number, i: number) => v !== draft.model.size[i]))
    throw Error('对象包含子对象，请在场景中整体缩放。');
  return entity;
}

export async function prepareUpdate(doc: any, draft: Draft) {
  const { model, placement } = draft;
  const error = issue(model);
  if (error) throw Error(error);
  const previous = checkTarget(doc, draft);
  if (!['obstacle', 'decoration'].includes(placement.kind)) throw Error('仿真类型无效。');
  if (outside(model, placement, doc.world.worldSize)) throw Error('物体超出场景边界，请调整位置或尺寸。');
  const bytes = await exportModel(model),
    metadata = inspectGLB(bytes),
    hash = await Core.digest(bytes);
  const name = model.name + '.glb';
  const next = Core.clone(doc);
  const id = previous?.id ?? 'photo-' + randomUUID();
  if (previous) {
    const entity = next.entities.find((e: any) => e.id === id);
    // Preserve the scene's transform, hierarchy, role and all task references.
    entity.name = model.name;
    entity.size = model.size;
    entity.assetId = hash;
    if (
      previous.assetId !== hash &&
      !next.entities.some((e: any) => e.assetId === previous.assetId) &&
      !Object.values(next.importSources ?? {}).some((s: any) => s.assetDigest === previous.assetId)
    ) {
      delete next.assets[previous.assetId];
    }
  } else {
    next.entities.push({
      ...Core.entity(id, placement.kind, model.name, [placement.x, 0, placement.z], model.size),
      assetId: hash,
      rotation: placement.rotation,
    });
  }
  next.assets[hash] ??= { digest: hash, name, size: model.size, metadata };
  Core.validateDocument(next);
  let total = 0;
  for (const key of Object.keys(next.assets)) {
    total += key === hash ? bytes.length : (await assetBytes(key)).length;
    if (total > 100 * 1024 * 1024) throw Error('资源总量超过 100 MiB，请先精简工程。');
  }
  if (!doc.assets[hash]) await localScenes.putAsset(hash, bytes, name, metadata);
  return { id, next };
}

export type Progress = { draft: Draft; local: boolean; step: 'identify' | 'edit' | 'place'; savedAt: string };
const key = (id: string) => '3dbox-photo-v1:' + id;
function validateProgress(value: Progress): Progress {
  const { model, placement, selection, target, revision } = value.draft;
  readRecipe(model);
  if (
    typeof value.savedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.savedAt)) ||
    typeof value.local !== 'boolean' ||
    !getPart(model, selection) ||
    !['identify', 'edit', 'place'].includes(value.step) ||
    !['decoration', 'obstacle'].includes(placement.kind) ||
    ![placement.x, placement.z, placement.rotation].every(Number.isFinite) ||
    (target !== undefined && (typeof target !== 'string' || !target || typeof revision !== 'string'))
  )
    throw Error('本机建模草稿格式无效。');
  if (
    Object.keys(value).some((k) => !['draft', 'step', 'local', 'savedAt'].includes(k)) ||
    Object.keys(placement).some((k) => !['kind', 'x', 'z', 'rotation'].includes(k)) ||
    Object.keys(value.draft).some((k) => !['model', 'selection', 'placement', 'target', 'revision'].includes(k))
  )
    throw Error('未知草稿字段。');
  return value;
}
export function readProgress(id: string): Progress | null {
  const raw = localStorage.getItem(key(id));
  if (!raw) return null;
  // Invalid data cannot be resumed and must not permanently prevent saving
  // another draft. Storage access errors still propagate to the dialog.
  try {
    return validateProgress(JSON.parse(raw));
  } catch {
    return null;
  }
}
export function saveProgress(id: string, progress: Progress | null, prior: string | null) {
  const stamp = readProgress(id)?.savedAt ?? null;
  if (stamp !== prior) throw Error('其他窗口更新了建模草稿，请先重新打开。');
  if (progress) localStorage.setItem(key(id), JSON.stringify(validateProgress(progress)));
  else localStorage.removeItem(key(id));
}
