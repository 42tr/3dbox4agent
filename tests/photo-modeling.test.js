'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const dir = path.resolve('packages/console/src/scene-editor/photo-modeling');
const source = buildSync({
  stdin: {
    contents:
      ['model', 'assembly', 'analysis', 'instructions', 'geometry', 'project']
        .map((f) => "export * from './" + f + "'")
        .join(';') + ";export {Box3,Vector3} from 'three'",
    resolveDir: dir,
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
}).outputFiles[0].text;
const target = { exports: {} };
const records = new Map();
vm.runInThisContext('(function(module,require,localStorage){' + source + '\n})')(target, require, {
  getItem: (key) => records.get(key) ?? null,
  setItem: (key, value) => records.set(key, value),
  removeItem: (key) => records.delete(key),
});
const API = target.exports;
const {
  makeModel,
  getPart,
  readRecipe,
  issue,
  calibrate,
  fromVision,
  applyChange,
  frontRect,
  slotPattern,
  checkTarget,
} = API;

function stool() {
  return {
    template: 'assembly',
    name: '木凳',
    size: [0.5, 0.5, 0.4],
    parts: [
      {
        name: '座板',
        shape: 'rounded',
        center: [0.5, 0.95, 0.5],
        size: [1, 0.1, 1],
        color: '#bf773d',
        pin: [0.4, 0.2],
      },
      ...['左前腿', '右前腿', '左后腿', '右后腿'].map((name, i) => ({
        name,
        shape: 'cylinder',
        axis: 'y',
        material: 'metal',
        center: [i % 2 ? 0.9 : 0.1, 0.45, i < 2 ? 0.9 : 0.1],
        size: [0.1, 0.9, 0.125],
      })),
    ],
  };
}
test('an arbitrary object becomes named solids with independent physical sizes, origins and image pins', () => {
  const data = stool();
  Object.assign(data.parts[0], { id: 'body', url: 'http://private.test/', code: 'untrusted' });
  const m = fromVision(data);
  assert.equal(m.version, 2);
  assert.equal(issue(m), '');
  assert.deepEqual(m.sources, ['估算', '估算', '估算']);
  assert.deepEqual(
    m.parts.map((p) => p.id),
    ['piece-1', 'piece-2', 'piece-3', 'piece-4', 'piece-5']
  );
  assert.ok(!JSON.stringify(m).includes('private.test'));
  assert.deepEqual(m.parts[0].pin, [0.4, 0.2]);
  assert.deepEqual(m.parts[1].pin, [0.1, 0.55]);
  assert.deepEqual(API.describe(m, 'piece-2'), {
    color: '#88a5bf',
    material: 'metal',
    shape: 'cylinder',
    axis: 'y',
    width: 50,
    height: 450,
    depth: 50,
    x: -200,
    y: 225,
    z: 160,
    rx: 0,
    ry: 0,
    rz: 0,
  });
  assert.deepEqual(readRecipe(JSON.parse(JSON.stringify(m))), m);
  const hidden = API.patchPart(m, 'piece-1', { visible: false });
  assert.equal(issue(hidden), '');
  assert.equal(API.firstVisibleId(hidden), 'piece-2');
  assert.deepEqual(API.describe(m, 'piece-2'), API.describe(hidden, 'piece-2'));
  assert.ok(Math.abs(hidden.size[1] - 0.45) < 1e-7);
  const entity = { id: 'stool', position: [1, 0, 2], rotation: 0, size: hidden.size, kind: 'decoration' };
  assert.equal(API.editDraft(entity, hidden).selection, 'piece-2');
  assert.deepEqual(API.patchPart(hidden, 'piece-1', { visible: true }).size, m.size);
});

test('assembly geometry, picking IDs and physical extents agree for every shape and axis, including rotations', () => {
  for (const shape of Object.keys(API.shapes))
    for (const axis of ['x', 'y', 'z']) {
      const m = fromVision(stool(), 'assembly');
      const edited = applyChange(m, 'piece-2', { shape, axis, rx: -25, ry: 35, rz: 80, z: 300, width: 76 });
      const raw = API.assemblyBounds(edited.parts);
      const scale = API.assemblyScale(edited);
      assert.ok(scale.every((v) => Math.abs(v - 1) < 1e-6));
      for (const compact of [true, false]) {
        const root = API.buildObject(edited, compact);
        assert.deepEqual(
          root.children.map((c) => c.userData.partId),
          m.parts.map((p) => p.id)
        );
        const mesh = root.children[1].children[0];
        assert.equal(mesh.parent.userData.partId, 'piece-2');
        mesh.geometry.computeBoundingBox();
        assert.ok(
          mesh.geometry.boundingBox
            .getSize(new API.Vector3())
            .toArray()
            .every((n) => Math.abs(n - 1) < 1e-6)
        );
        const box = new API.Box3().setFromObject(root);
        assert.ok(
          box
            .getSize(new API.Vector3())
            .toArray()
            .every((v, i) => Math.abs(v - raw.size[i]) < 1e-6)
        );
        assert.ok(Math.abs(box.min.y) < 1e-6 && Math.abs(box.max.z + box.min.z) < 1e-6);
        assert.ok(root.scale.toArray().every((v) => Math.abs(v - 1) < 1e-6));
      }
    }
});

test('solid edits respect measured axes, keep other pieces unchanged and support Chinese moves and rotations', async () => {
  const m = fromVision(stool());
  const locked = calibrate(m, 0, 1, true);
  assert.equal(API.describe(locked, 'piece-2').width, 100);
  assert.throws(() => applyChange(locked, 'piece-2', { x: -600 }), /实测锁定/);
  assert.throws(() => API.patchPart(locked, 'piece-1', { visible: false }), /实测锁定/);
  const moved = applyChange(locked, 'piece-2', {
    x: 0,
    z: -600,
    y: 0,
    depth: 130,
    shape: 'ring',
    axis: 'z',
    rz: -90,
  });
  assert.equal(moved.size[0], 1);
  assert.ok(moved.size[2] > locked.size[2]);
  assert.equal(API.describe(moved, 'piece-2').depth, 130);
  assert.deepEqual(API.describe(moved, 'piece-3'), API.describe(locked, 'piece-3'));
  assert.deepEqual(API.changes(locked, moved, 'piece-2')['绕 Z 轴'], ['0°', '-90°']);
  const result = await API.suggest(
    m,
    'piece-2',
    '向前移动二厘米，向左移 30 mm，绕 Y 轴旋转十五度，改成圆锥体',
    false,
    new AbortController().signal
  );
  const edited = API.describe(result, 'piece-2');
  assert.deepEqual([edited.x, edited.z, edited.ry, edited.shape], [-230, 180, 15, 'cone']);
  assert.equal(m.parts[1].shape, 'cylinder');
});
test('assemblies enforce a visible part, bounded sizes, unique IDs, and a strict versioned schema', () => {
  const m = makeModel('assembly');
  assert.equal(issue(m), '');
  assert.throws(() => API.patchPart(m, 'piece-1', { visible: false }), /至少保留/);
  assert.throws(() => API.addPlate(m));
  const added = API.addSolid(m);
  const copy = API.addSolid(added, added.parts[1]);
  assert.equal(copy.parts.length, 3);
  assert.notEqual(copy.parts[2].id, copy.parts[1].id);
  assert.equal(issue(copy), '');
  const less = API.withSolids(copy, copy.parts.slice(1));
  assert.equal(API.addSolid(less).parts[2].id, 'piece-1');
  for (const patch of [
    { id: 'body' },
    { id: 'piece-33' },
    { shape: 'mesh' },
    { axis: 'constructor' },
    { x: Infinity },
    { rx: 361 },
    { z: undefined },
    { depth: 0 },
    { material: 'shader' },
    { code: 'run' },
    { count: 3 },
    { visible: false },
  ])
    assert.throws(() => readRecipe({ ...m, parts: [{ ...m.parts[0], ...patch }] }));
  for (const patch of [
    { count: 1 },
    { depth: -1 },
    { rx: 400 },
    { x: NaN },
    { axis: 'w' },
    { shape: '__proto__' },
    { color: 'url(x)' },
    { mesh: 'url' },
  ])
    assert.throws(() => applyChange(m, 'piece-1', patch));
  assert.throws(() => readRecipe({ ...m, version: 1 }));
  assert.throws(() => readRecipe({ ...makeModel('cabinet'), version: 2 }));
  assert.throws(() => readRecipe({ ...m, parts: [m.parts[0], m.parts[0]] }));
  const max = fromVision({ ...stool(), parts: Array(32).fill(stool().parts[0]) });
  assert.throws(() => API.addSolid(max), /32/);
  assert.throws(() => fromVision({ ...stool(), parts: Array(33).fill(stool().parts[0]) }));
  for (const patch of [
    { shape: 'mesh' },
    { center: [0, 0, -1] },
    { size: [0, 1, 1] },
    { axis: 'w' },
    { rotation: [90, 0] },
    { rotation: [0, 0, Infinity] },
  ])
    assert.throws(() => fromVision({ ...stool(), parts: [{ ...stool().parts[0], ...patch }] }));
  assert.throws(() => fromVision({ ...stool(), parts: [] }));
  assert.throws(() => fromVision({ template: 'unknown', reason: 'multiple' }), /框选其中一个/);
  assert.throws(() => fromVision({ template: 'unknown' }), /主体名称/);
  assert.throws(
    () => fromVision({ template: 'tank', size: [1, 1, 1], parts: [{ id: 'body' }] }, 'assembly'),
    /独立部件/
  );
});

test('reconstructible templates are bounded and share the same fitted scale in all axes', () => {
  for (const kind of ['cabinet', 'container', 'tank']) {
    const model = makeModel(kind);
    assert.equal(issue(model), '');
    for (const p of model.parts) {
      const hidden = p.id === 'body' ? model : API.patchPart(model, p.id, { visible: false });
      const root = API.buildObject(hidden);
      const bounds = new API.Box3().setFromObject(root),
        size = bounds.getSize(new API.Vector3()).toArray();
      assert.ok(size.every((n, i) => Math.abs(n - model.size[i]) < 1e-5));
      assert.ok(Math.abs(bounds.min.y) < 1e-5);
      assert.deepEqual(
        root.children.map((g) => g.userData.partId),
        hidden.parts.filter((s) => s.visible).map((s) => s.id)
      );
    }
  }
});
test('vision result maps only visible, allowed components into independent parts', () => {
  const model = fromVision({
    template: 'cabinet',
    size: [1, 2, 0.5],
    name: '测试箱',
    parts: [
      { id: 'body', color: '#55ccaa' },
      { id: 'vents', pin: [0.5, 0.81], box: [0.18, 0.65, 0.64, 0.2], count: 10 },
    ],
  });
  assert.equal(issue(model), '');
  assert.equal(getPart(model, 'panel').visible, false);
  assert.equal(getPart(model, 'body').color, '#55ccaa');
  assert.equal(getPart(model, 'vents').pitch, 0.04);
  assert.throws(() => fromVision({ template: 'tank', size: [2, 3, 2], parts: [{ id: 'body' }, { id: 'door' }] }));
  assert.throws(() => fromVision({ template: 'constructor', size: [1, 1, 1], parts: [] }));
  assert.throws(() =>
    fromVision({ template: 'container', size: [1, 1, 1], parts: [{ id: 'body' }, { id: 'body' }] })
  );
  assert.throws(() => fromVision({ template: 'cabinet', size: [Infinity, 1, 1], parts: [{ id: 'body' }] }));
});
test('export batches repeated surfaces without changing part identities or bounds', () => {
  for (const [template, id] of [
    ['cabinet', 'vents'],
    ['container', 'ribs'],
  ]) {
    const model = makeModel(template);
    if (id === 'ribs') getPart(model, id).count = 64;
    const raw = API.buildObject(model),
      batched = API.buildObject(model, true);
    assert.deepEqual(
      batched.children.map((p) => p.userData.partId),
      raw.children.map((p) => p.userData.partId)
    );
    assert.ok(batched.children.find((p) => p.userData.partId === id).children.length <= 2);
    for (const [i, part] of batched.children.entries()) {
      const a = new API.Box3().setFromObject(raw.children[i]),
        b = new API.Box3().setFromObject(part);
      assert.ok(a.min.distanceTo(b.min) < 1e-5 && a.max.distanceTo(b.max) < 1e-5);
    }
  }
});
test('a measured axis stays locked through scaling and conversational changes', async () => {
  let m = calibrate(makeModel('cabinet'), 1, 3.6, true);
  assert.deepEqual(m.size, [2.4, 3.6, 1.2]);
  m = calibrate(m, 2, 2.4, true);
  assert.deepEqual(m.size, [4.8, 3.6, 2.4]);
  assert.throws(() => applyChange(m, 'body', { height: 1000 }), /实测锁定/);
  const repainted = applyChange(m, 'body', { height: 3600.00001, color: '#456789' });
  assert.deepEqual(repainted.size, m.size);
  assert.deepEqual(repainted.sources, m.sources);
  const next = await API.suggest(
    makeModel('cabinet'),
    'body',
    '把柜体改成两米高',
    false,
    new AbortController().signal
  );
  assert.deepEqual(next.size, [1.2, 2, 0.6]);
});
test('local suggestions understand written Chinese quantities and keep unit boundaries', async () => {
  const model = makeModel('cabinet');
  const change = (id, text) => API.suggest(model, id, text, false, new AbortController().signal);
  const next = await change('vents', '改成十二条，中心间距三点五厘米');
  assert.equal(getPart(next, 'vents').count, 12);
  assert.equal(getPart(next, 'vents').pitch, 0.035);
  assert.equal(getPart(await change('vents', '向上增加两条'), 'vents').count, 10);
  assert.deepEqual((await change('body', '宽度一千两百五十毫米，高两点五米')).size, [1.25, 2.5, 0.6]);
  assert.deepEqual((await change('body', '改成十二米高')).size, [1.2, 12, 0.6]);
  await assert.rejects(change('panel', '宽度 -10 毫米'));
  await assert.rejects(change('vents', '把控制面板改为红色'));
});
test('8 → 12 extends the upper edge by 160 mm with fixed lower edge; no sibling edits', async () => {
  const m = makeModel('cabinet');
  const next = await API.suggest(
    m,
    'vents',
    '改成 12 条，保持间距，向上增加',
    false,
    new AbortController().signal
  );
  const a = frontRect(getPart(m, 'vents'), m.size),
    b = frontRect(getPart(next, 'vents'), m.size);
  assert.equal(b.bottom, a.bottom);
  assert.equal(Math.round((b.top - a.top) * 1000), 160);
  assert.equal(issue(next), '');
  assert.equal(getPart(m, 'vents').count, 8);
  assert.equal(getPart(m, 'panel'), getPart(next, 'panel'));
  const growDown = applyChange(next, 'vents', { anchor: 'top', count: 13 });
  assert.ok(Math.abs(frontRect(getPart(growDown, 'vents'), m.size).top - b.top) < 0.00001);
  const overflow = applyChange(m, 'vents', { count: 40 });
  assert.ok(issue(overflow));
  assert.ok(API.maxVents(overflow) >= 12 && API.maxVents(overflow) < 40);
  assert.equal(issue(API.patchPart(overflow, 'vents', { count: API.maxVents(overflow) })), '');
  assert.match(issue(applyChange(m, 'vents', { pitch: 2 })), /间距/);
});
test('reject scripts, arbitrary references, malformed definitions and excessive arrays', () => {
  for (const change of [
    { count: 100000 },
    { count: -5 },
    { count: 1.5 },
    { count: NaN },
    { execute: 'alert()' },
    { id: 'panel' },
    { material: '__proto__' },
    { color: 'url(http://bad)' },
    { x: 2000 },
    { pitch: 0 },
  ]) {
    assert.throws(() => applyChange(makeModel('cabinet'), 'vents', change));
  }
  for (const bad of [
    { version: 2 },
    { code: 'arbitrary' },
    { template: '__proto__' },
    { sources: [] },
    { size: [1, -1, 2] },
  ])
    assert.throws(() => readRecipe({ ...makeModel('cabinet'), ...bad }));
  assert.throws(() => readRecipe(API.patchPart(makeModel('cabinet'), 'vents', { count: 99999 })));
  assert.throws(() => readRecipe(API.patchPart(makeModel('cabinet'), 'body', { visible: false })));
});
test('clearance offers checked alternatives without moving the fixed edge or obstruction', () => {
  const original = makeModel('cabinet');
  const top = frontRect(getPart(original, 'vents'), original.size).top;
  const label = API.part('plate-1', '标牌', '#ee8833', 0.5, (top + 0.1) / 1.8 + 0.025, 0.1, 0.05);
  original.parts.push(label);
  const next = applyChange(original, 'vents', { count: 12 });
  assert.ok(issue(next));
  const { missing, pitch } = API.ventClearance(next);
  assert.equal(missing, 60);
  assert.equal(API.maxVents(next), 10);
  assert.equal(pitch, 0.034);
  const corrected = API.patchPart(next, 'vents', { pitch });
  assert.equal(issue(corrected), '');
  assert.equal(getPart(corrected, 'plate-1'), label);
  assert.equal(getPart(corrected, 'vents').y, getPart(original, 'vents').y);
  const down = applyChange(original, 'vents', { anchor: 'top', count: 12 });
  assert.equal(API.ventClearance(down).missing, 55);
  for (const model of [next, down]) {
    const limit = API.maxVents(model);
    assert.equal(issue(API.patchPart(model, 'vents', { count: limit })), '');
    assert.ok(issue(API.patchPart(model, 'vents', { count: limit + 1 })));
  }
  const huge = applyChange(original, 'vents', { count: 64 });
  assert.equal(API.ventClearance(huge).pitch, undefined);
});
test('slot detector accepts regular stripes and discards flat or noisy profiles', () => {
  const profile = Array(480).fill(170);
  assert.equal(slotPattern(profile), undefined);
  for (let i = 0; i < 11; i++) profile.fill(50, 280 + i * 11, 284 + i * 11);
  assert.equal(slotPattern(profile).count, 11);
  profile.fill(50, 357, 375);
  assert.equal(slotPattern(profile), undefined);
});
test('local cabinet fit measures displaced controls and leaves ambiguous details at defaults', () => {
  const pixels = new Uint8ClampedArray(160 * 192 * 4).fill(180);
  const fill = (l, t, w, h) => {
    for (let y = t; y < t + h; y++) pixels.fill(30, (160 * y + l) * 4, (160 * y + l + w) * 4);
  };
  const detect = () => API.cabinetDetails(pixels, 160, 192, 180);
  assert.deepEqual(detect(), []);
  fill(54, 25, 78, 31);
  fill(19, 70, 8, 39);
  const [panel, handle] = detect();
  assert.equal(panel.id, 'panel');
  assert.equal(panel.width, 78 / 160);
  assert.equal(handle.id, 'handle');
  assert.equal(handle.x, 23 / 160);
  fill(134, 70, 8, 39);
  assert.deepEqual(
    detect().map((p) => p.id),
    ['panel']
  );
  fill(42, 57, 68, 16);
  assert.deepEqual(detect(), []);
  assert.deepEqual(API.cabinetDetails(pixels, 160, 192, 55), []);
});
test('bounds follow World AABBs and stale or locked scene instances cannot be overwritten', () => {
  const model = makeModel('cabinet'),
    pos = { x: 50, z: 50, rotation: Math.PI / 4, kind: 'obstacle' };
  const b = API.footprint(model, pos);
  assert.ok(Math.abs(b.w - 1.8 / Math.sqrt(2)) < 1e-6);
  assert.equal(API.outside(model, { ...pos, x: 0.1 }, 100), true);
  assert.equal(API.outside(model, pos, 100), false);
  const obj = {
    id: 'cab',
    name: '配电柜',
    kind: 'obstacle',
    assetId: 'a',
    size: model.size,
    rotation: 0,
    position: [22, 0, 45],
  };
  const doc = { entities: [obj] },
    draft = API.editDraft(obj, model);
  assert.equal(checkTarget(doc, draft), obj);
  obj.assetId = 'b';
  assert.throws(() => checkTarget(doc, draft));
  obj.locked = true;
  assert.throws(() => checkTarget(doc, API.editDraft(obj, model)), /锁定/);
  assert.throws(() => API.editDraft({ ...obj, position: [22, 1, 45] }, model), /贴地/);
  const tank = makeModel('tank');
  tank.parts.push(API.part('plate-1', '面板', '#335577', 0.3, 0.3, 0.1, 0.1));
  assert.throws(() => readRecipe(tank), /未知部件/);
});

test('tracing a small panel works when no default panel fits on the placement grid', () => {
  const model = API.tracePlate(makeModel('container'), { x: 0.09, y: 0.05, w: 0.84, h: 0.84 });
  assert.throws(() => API.addPlate(model), /没有足够空间/);
  const next = API.tracePlate(model, { x: 0.04, y: 0.4, w: 0.04, h: 0.1 });
  assert.equal(issue(next), '');
  assert.deepEqual(getPart(next, 'plate-2').pin, [0.06, 0.45]);
});
test('two traced attachments merge without changing built-in parts', () => {
  let model = API.tracePlate(makeModel('cabinet'), { x: 0.3, y: 0.45, w: 0.12, h: 0.08 });
  model = API.tracePlate(model, { x: 0.5, y: 0.45, w: 0.1, h: 0.08 });
  const merged = API.mergePlates(model, 'plate-1', 'plate-2');
  assert.equal(merged.parts.length, 7);
  assert.equal(getPart(merged, 'plate-1').width, 0.3);
  assert.equal(getPart(merged, 'plate-1').x, 0.45);
  assert.equal(getPart(merged, 'vents'), getPart(model, 'vents'));
  assert.throws(() => API.mergePlates(model, 'plate-1', 'door'));
});
test('a second tab cannot overwrite or clear a newer draft, and invalid stored data is recoverable', () => {
  const draft = { model: makeModel('tank'), selection: 'body', placement: API.initialPlacement(100) };
  const first = { draft, local: true, step: 'edit', savedAt: '2026-05-05T10:00:00.000Z' };
  const second = { ...first, savedAt: '2026-05-05T10:00:05.000Z' };
  API.saveProgress('test', first, null);
  assert.deepEqual(API.readProgress('test'), first);
  assert.equal(API.readProgress('different'), null);
  API.saveProgress('test', second, first.savedAt);
  assert.throws(() => API.saveProgress('test', first, first.savedAt), /其他窗口/);
  assert.throws(() => API.saveProgress('test', null, first.savedAt), /其他窗口/);
  assert.throws(() => API.saveProgress('test', { ...second, photo: 'unexpected' }, second.savedAt));
  assert.deepEqual(API.readProgress('test'), second);
  records.set('3dbox-photo-v1:test', JSON.stringify({ ...second, draft: null }));
  assert.equal(API.readProgress('test'), null);
  API.saveProgress('test', first, null);
  API.saveProgress('test', null, first.savedAt);
  assert.equal(API.readProgress('test'), null);
});
