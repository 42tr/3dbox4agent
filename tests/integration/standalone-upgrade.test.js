'use strict';

// Optional cross-release test. See docs/benchmarks/README.md for building
// the historical checkout. Its writers exit before the Rust process opens
// any database. Reuse the login cookie, internal ports and all data files.
const assert = require('node:assert/strict');
const {createHash, randomUUID} = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createDocument} = require('../../packages/scene-core');
const {validateArchive} = require('../../src/replay');
const {checkBuilds, withVolume} = require('../fixtures/standalone-pair');

const hash = data => createHash('sha256').update(data).digest('hex');
const runs = '/console-api/runners/v1/runs';
const scenes = '/scene-api/v1/scenes';
const sessions = '/control/sessions';
const world = {sceneId:'industrial-park-v1', seed:43};

async function submit({call, download}, input) {
  const {runId} = await call(runs, input);
  const route = runs + '/' + runId;
  const deadline = Date.now() + 190000;
  let state;
  do {
    await delay(150);
    state = await call(route);
  } while (['starting','running','stopping','queued'].includes(state.status) && Date.now() < deadline);
  assert.equal(state.status, 'completed', state.reason);
  assert.equal(state.hasReplay, true, state.replayError);
  const archive = await download(route + '/report');
  validateArchive(JSON.parse(archive));
  return {hash:hash(archive), runId, route};
}

async function saveCatalog({call, download}) {
  const {sessionId, adminToken} = await call(sessions, world);
  const route = sessions + '/' + sessionId;
  const last = await call(route + '/step', {count:12}, adminToken);
  const saved = await call(route + '/catalog', {label:'升级前保存'}, adminToken);
  assert.equal(saved.revision, 12);
  assert(saved.inserted);
  const bytes = await download(route + '/catalog/' + saved.report.id, adminToken);
  assert.equal(hash(bytes), saved.report.id);
  // Camera frames are derived and only present in the saved archive.
  const snapshot = JSON.parse(bytes).frames.at(-1);
  assert(Object.keys(snapshot.cameraFrames).length);
  delete snapshot.cameraFrames;
  assert.deepEqual(snapshot, last.world);
  await call(route, null, adminToken, 'DELETE');
  return {bytes, id:saved.report.id};
}

test('upgrade a full standalone volume and reopen it twice', {
  skip:process.argv[2] ? false : 'Pass a trusted, built legacy checkout as the first argument',
}, async () => {
  const legacy = await checkBuilds(process.argv[2]);
  const recipe = {runnerId:'builtin', requestId:randomUUID(), config:{
    sceneId:'industrial-park-v1', seed:42, physics:'kinematic', fault:'none',
    coordinators:2, strategy:'planner', maxTicks:500, timeoutSeconds:180,
  }};
  const doc = createDocument('legacy-upgrade', '升级测试场景');
  const scene = scenes + '/' + doc.id;
  await withVolume(8, async serve => {
    const old = await serve(legacy, async app => {
      await app.login();
      const operator = hash(await fs.readFile(path.join(app.directory, 'operator.token')));
      await app.call(scenes, doc);
      const {release} = await app.call(scene + '/releases', {revision:1});
      const catalog = await saveCatalog(app);
      const job = await submit(app, recipe);
      return {operator, release, catalog, job};
    });

    let newer;
    for (let n = 0; n < 2; n++) {
      await serve(null, async app => {
        const {directory, call, download} = app;
        assert((await call('/auth/session')).authenticated);
        assert.equal(hash(await fs.readFile(path.join(directory, 'operator.token'))), old.operator);
        assert.deepEqual((await call(scene)).document, doc);
        assert.deepEqual(await call(scene + '/releases/' + old.release.id), old.release);
        const {sessionId, adminToken} = await call(sessions, world);
        const route = sessions + '/' + sessionId;
        const list = await call(route + '/catalog', null, adminToken);
        assert(list.reports.some(v => v.id === old.catalog.id && v.label === '升级前保存'));
        const report = await download(route + '/catalog/' + old.catalog.id, adminToken);
        assert(report.equals(old.catalog.bytes));
        await call(route, null, adminToken, 'DELETE');

        const duplicate = await call(runs, recipe);
        assert.equal(duplicate.runId, old.job.runId);
        assert.equal(duplicate.status, 'completed');
        const original = await download(old.job.route + '/report');
        validateArchive(JSON.parse(original));
        assert.equal(hash(original), old.job.hash);
        if (!newer) newer = await submit(app, {...recipe, requestId:randomUUID()});
        assert.notEqual(newer.runId, old.job.runId);
        assert.equal(hash(await download(newer.route + '/report')), newer.hash);
      });
    }
  });
});
