'use strict';

// Create genuine pre-migration files in a fresh volume. Never read, write or
// bind to a deployed instance. Stop the original writers before handing off.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash, randomBytes, randomUUID} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {hashPassword} = require('../packages/console/server/console-auth');
const sceneCore = require('../packages/scene-core');
const course = require('../packages/world/src/drone-training/course');
const {validateReport} = require('../packages/world/src/drone-training/runtime');
const journal = require('../packages/world/server/event-journal');
const current = require('./service-fixtures');
const original = {
  ...require('./reference/world/world-server'),
  ...require('./reference/scene/server'),
  ...require('./reference/console/console-server'),
};
const key = () => randomBytes(24).toString('hex');

async function withService(server, run) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(url, token, body, method = body == null ? 'GET' : 'POST', headers = {}, status) {
    const response = await fetch(base + url, {
      method, headers: {origin: base, 'content-type': 'application/json',
        ...(token ? {authorization: 'Bearer ' + token} : {}), ...headers},
      body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const data = await response.json();
    assert(status ? response.status === status : response.ok,
      method + ' ' + url + ' returned ' + response.status + ' ' + (data.error || ''));
    if (url === '/auth/login') data.cookie = response.headers.get('set-cookie')?.split(';')[0];
    return data;
  }
  try { return await run(call); }
  finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function volume(t) {
  assert(process.env.BOX_BACKEND_BIN, 'Run through npm run test:backend');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threebox-upgrade-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('Control keeps historical identities and report files outside the recent list after upgrade', async t => {
  const dataDir = volume(t), operator = key();
  const {DatabaseSync} = require('node:sqlite');
  const file = path.join(dataDir,'control.sqlite3');
  const old = new DatabaseSync(file);
  const config = {sceneId:'industrial-park-v1',seed:42,physics:'kinematic',fault:'none',
    coordinators:2,strategy:'planner',maxTicks:500,timeoutSeconds:180};
  const records = Array.from({length:129}, (_, i) => ({
    id:randomUUID(), request_id:randomUUID(), runner_id:'builtin', config,
    created_at:1700000000+i, status:'completed', deadline:0, lease_until:0,
    archived:false, credentials:{},
  }));
  const first = records[0], payload = JSON.stringify({source:'preserved',runId:first.id});
  first.archived = true;
  first.report_id = createHash('sha256').update(payload).digest('hex');
  fs.writeFileSync(path.join(dataDir,first.id+'.json'),payload);
  try {
    old.exec('CREATE TABLE control_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    const state = {runners:{},runs:Object.fromEntries(records.map(r => [r.id,r]))};
    old.prepare("INSERT INTO control_meta VALUES('runner_state',?)").run(JSON.stringify(state));
  } finally { old.close(); }
  for (let restart=0; restart<2; restart++) {
    await withService(current.createControlServer({dataDir,operator}), async call => {
      const root = '/runners/v1/runs';
      const list = (await call(root,operator)).runs;
      assert.equal(list.length,128);
      assert.equal(list[0].runId,records.at(-1).id);
      assert(!list.some(r => r.runId === first.id));
      const run = await call(root+'/'+first.id,operator);
      assert.equal(run.hasReplay,true);
      const draft = {runnerId:first.runner_id,requestId:first.request_id,config};
      assert.deepEqual(await call(root,operator,draft,'POST',{},200),run);
      const conflict = await call(root,operator,{...draft,config:{...config,seed:43}},'POST',{},409);
      assert.equal(conflict.error,'runner_request_id_conflict');
      assert.deepEqual(await call(root+'/'+first.id+'/report',operator),JSON.parse(payload));
    });
  }
  const db = new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runner_history').get().n,records.length);
    const active = db.prepare("SELECT value FROM control_meta WHERE key='runner_state'").get();
    assert.deepEqual(JSON.parse(active.value).runs,{});
  } finally { db.close(); }
});

test('a login issued by the original Console survives the upgrade and can be revoked', async t => {
  const dataDir = volume(t);
  const password = key();
  const auth = {dataDir, username:'operator', passwordHash:await hashPassword(password), operatorToken:key()};
  const htmlPath = path.join(dataDir, 'console.html');
  fs.writeFileSync(htmlPath, '<!DOCTYPE html><title>Test</title>');
  const opts = {auth, htmlPath};
  const {cookie, expiresAt} = await withService(original.createConsoleServer(opts),
    call => call('/auth/login', null, {username:auth.username, password}));
  assert(cookie && expiresAt);
  const check = call => call('/auth/session', null, null, 'GET', {cookie});
  await withService(current.createConsoleServer(opts), async call => {
    const account = await check(call);
    assert.equal(account.authenticated, true);
    assert.equal(account.expiresAt, expiresAt);
    await call('/auth/logout', null, {}, 'POST', {cookie});
  });
  assert.equal((await withService(current.createConsoleServer(opts), check)).authenticated, false);
});

test('existing scene drafts, published releases and optimistic revisions survive the upgrade', async t => {
  const opts = {dataDir:volume(t), token:key()};
  const doc = sceneCore.createDocument('upgrade-scene', '兼容场景');
  const root = '/v1/scenes/' + doc.id;
  const {release} = await withService(original.createSceneServer(opts), async call => {
    await call('/v1/scenes', opts.token, doc);
    return call(root + '/releases', opts.token, {revision:1});
  });
  await withService(current.createSceneServer(opts), async call => {
    const saved = await call(root, opts.token);
    assert.deepEqual(saved.document, doc);
    const frozen = await call(root + '/releases/' + release.id, opts.token);
    assert.deepEqual(frozen, release);
    const repeat = await call(root + '/releases', opts.token, {revision:1});
    assert.equal(repeat.release.id, release.id);
    const update = () => call(root + '/draft', opts.token, {...doc,name:'更新场景'}, 'PUT', {'if-match':'"1"'});
    await update();
    await call(root + '/draft', opts.token, doc, 'PUT', {'if-match':'"1"'}, 412);
    assert.equal((await call(root, opts.token)).revision, 2);
    assert.deepEqual(await call(root + '/releases/' + release.id, opts.token), release);
  });
});

test('the offline catalog CLI and Rust World can exchange stored reports in both directions', async t => {
  const dir = volume(t);
  const opts = {catalogPath:path.join(dir, 'world/experiment-catalog.sqlite3')};
  const cli = (...args) => JSON.parse(execFileSync('python3', [
    path.resolve(__dirname, '../sdk/python/experiment_catalog.py'), '--db', opts.catalogPath, ...args,
  ], {encoding:'utf8'}));
  const report = await withService(current.createServer(opts), async call => {
    const {sessionId, adminToken} = await call('/sessions', null, {seed:42, sceneId:'industrial-park-v1'});
    const route = '/sessions/' + sessionId;
    await call(route + '/step', adminToken, {count:8});
    return (await call(route + '/catalog', adminToken, {label:'从服务保存'})).report;
  });
  assert.equal(cli('verify').verified, 1);
  assert.deepEqual(cli('list', '--scene', 'industrial-park-v1'), [report]);
  const out = path.join(dir, 'export.json');
  cli('export', report.id, out);
  const bytes = fs.readFileSync(out);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), report.id);
  assert.equal(JSON.parse(bytes).frames.at(-1).tick, 8);

  const portable = {format:'3dbox-test-v1', config:{sceneId:'园区'}, description:'离线保存'};
  const input = path.join(dir, 'offline.json');
  fs.writeFileSync(input, JSON.stringify(portable, null, 2) + '\n');
  const added = cli('add', input, '--label', '从离线工具保存');
  assert.equal(added.inserted, true);
  await withService(current.createServer(opts), async call => {
    const {sessionId, adminToken} = await call('/sessions', null, {});
    const catalog = '/sessions/' + sessionId + '/catalog';
    assert.deepEqual((await call(catalog + '?label=' + encodeURIComponent('离线'), adminToken)).reports, [added.report]);
    assert.deepEqual(await call(catalog + '/' + added.report.id, adminToken), portable);
  });
  assert.equal(cli('verify').verified, 2);
});

test('old replay files retain their original state and auth, and new files open in the old reader', async t => {
  const dir = volume(t);
  const opts = {journalDir:path.join(dir,'logs'), replayJournal:true,
    trainingDataDir:path.join(dir,'training'), catalogPath:path.join(dir,'catalog.sqlite3')};
  const make = async call => {
    const {adminToken,sessionId} = await call('/sessions', null, {seed:42,sceneId:'industrial-park-v2'});
    const last = await call('/sessions/' + sessionId + '/step', adminToken, {count:65});
    await call('/sessions/' + sessionId, adminToken, null, 'DELETE');
    return {adminToken,sessionId,last};
  };
  const before = await withService(original.createServer(opts), make);
  const after = await withService(current.createServer(opts), async call => {
    const root = '/event-journals/' + before.sessionId;
    const route = root + '/replay?after=64&limit=1&camera=0';
    await call(route, key(), null, 'GET', {}, 401);
    const replay = await call(route, before.adminToken);
    assert.equal(replay.closed, true);
    assert.deepEqual(replay.frames[0].world, before.last.world);
    const fork = await call(root + '/fork', before.adminToken, {revision:1}, 'POST', {}, 409);
    assert.equal(fork.error, 'fork_runtime_mismatch');
    return make(call);
  });
  const admin = require('node:crypto').createHash('sha256').update(after.adminToken).digest('hex');
  const old = journal.replay(opts.journalDir, after.sessionId, admin, 64, 1, null);
  assert.deepEqual(old.frames[0].world, after.last.world);
  assert.equal(old.closed, true);
});

test('a recorded training flight can resume from the original course store and checkpoint', async t => {
  const dir = volume(t);
  const operator = key();
  const opts = {trainingDataDir:path.join(dir,'training'), catalogPath:path.join(dir,'catalog.sqlite3'),
    trainingOperatorToken:operator};
  const draft = course.draftFromCourse(course.preset('hall-basic-v1'), 'custom-' + randomUUID());
  const prefix = '/training/v1/';
  const {record, step} = await withService(original.createServer(opts), async call => {
    const record = await call(prefix + 'courses/' + draft.id, operator, {requestId:key(), draft, expectedRevision:0}, 'PUT');
    const run = await call(prefix + 'sessions', operator, {
      record:true, clock:'manual', creationKey:key(), courseRef:{id:draft.id, version:1}});
    const root = prefix + 'sessions/' + run.sessionId;
    for (const command of [{type:'baseline', enabled:true}, {type:'start'}]) {
      await call(root + '/commands', run.token, {...command, episode:1, requestId:key()});
    }
    const step = await call(root + '/steps', run.token, {episode:1, requestId:key(), count:100});
    assert.equal(step.state.status, 'running');
    return {record, step};
  });
  const attempt = prefix + 'attempts/' + step.history.id;
  await withService(current.createServer(opts), async call => {
    const saved = await call(prefix + 'courses/' + draft.id, operator);
    assert.equal(saved.courseHash, record.courseHash);
    const restored = await call(attempt + '/resume', operator, {requestId:key()});
    assert.equal(restored.state.status, 'paused');
    assert.equal(restored.state.elapsed, step.state.elapsed);
    assert.equal(restored.courseReference.version, 1);
    const root = prefix + 'sessions/' + restored.sessionId;
    const episode = restored.state.episode;
    await call(root + '/commands', restored.token, {type:'resume', requestId:key(), episode});
    const end = await call(root + '/steps', restored.token, {count:1000, requestId:key(), episode});
    assert.equal(end.state.status, 'completed');
    const report = await call(attempt + '/report', operator);
    assert(validateReport(report));
    assert.equal(report.courseHash, record.courseHash);
  });
});
