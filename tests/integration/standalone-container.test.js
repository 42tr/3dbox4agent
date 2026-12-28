'use strict';

const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {hashPassword} = require('../../packages/console/server/console-auth');

const image = process.env.BOX_STANDALONE_TEST_IMAGE || '3dbox4agent:standalone-test';
const name = 'box-standalone-test-' + randomUUID();
const volume = name + '-data';
const docker = (...args) => execFileSync('docker', args, {encoding: 'utf8', timeout: 30000}).trim();
const state = () => JSON.parse(docker('inspect', '--format', '{{json .State}}', name));

async function until(probe, timeout = 90000) {
  const end = Date.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(200);
  } while (Date.now() < end);
  throw Error('Standalone container test timed out');
}

async function build() {
  const args = ['build', '--progress=plain', '-t', image];
  if (process.argv.includes('--native')) args.push('--target', 'standalone-rust');
  for (const key of ['NODE_IMAGE', 'RUST_IMAGE', 'RUNTIME_IMAGE', 'NPM_REGISTRY', 'HTTP_PROXY', 'HTTPS_PROXY']) {
    if (process.env[key]) args.push('--build-arg', key);
  }
  args.push('.');
  const child = spawn('docker', args, {stdio: 'inherit'});
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error('Docker build failed: ' + code)));
  });
}

(async () => {
  if (!process.argv.includes('--no-build')) await build();
  let created = false;
  try {
    docker('run', '-d', '--name', name, '--read-only', '--tmpfs', '/tmp:rw,size=64m,mode=1777',
      '-p', '127.0.0.1::8787', '-v', volume + ':/var/lib/3dbox',
      '-e', 'BOX_CONSOLE_USERNAME=admin', '-e', 'BOX_CONSOLE_PASSWORD_HASH=' + await hashPassword('container-password'), image);
    created = true;
    const ready = () => until(() => {
      const current = state();
      assert.equal(current.Running, true, 'Container exited during startup');
      return current.Health?.Status === 'healthy';
    });
    const bootStart=Date.now();
    await ready();
    console.log('Standalone readiness (ms):',Date.now()-bootStart);
    assert.equal(docker('inspect', '--format', '{{.Config.User}}', name), '1000:1000');
    docker('exec', name, 'sh', '-ec', '! command -v node && ! command -v python3 && test -x /usr/local/bin/threebox-backend');
    assert.equal(docker('exec', name, 'readlink', '/proc/1/exe'), '/usr/local/bin/threebox-backend');
    let base = 'http://' + docker('port', name, '8787/tcp');
    let cookie;
    async function api(route, {body, status = 200, token} = {}) {
      const response = await fetch(base + route, {method: body === undefined ? 'GET' : 'POST',
        headers: {origin: base, 'content-type': 'application/json', ...(cookie ? {cookie} : {}),
          ...(token ? {authorization: 'Bearer ' + token} : {})},
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000)});
      const data = await response.json();
      assert.equal(response.status, status, route + ': ' + JSON.stringify(data));
      if (route === '/auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
      return data;
    }
    const index = await fetch(base);
    assert(index.ok);
    const assets = new Set((await index.text()).match(/lunar\/[A-Z0-9]{8}\.(?:glb|png)/g));
    assert.equal(assets.size, 14, 'the image must include the lunar resource references');
    for (const asset of assets) {
      const response = await fetch(base + '/' + asset, {method:'HEAD'});
      assert.equal(response.status, 200, asset);
      assert.match(response.headers.get('cache-control'), /immutable/);
      assert(Number(response.headers.get('content-length')) > 0);
    }
    const health = await api('/health');
    assert.equal(health.ok, true);
    assert.equal(health.runtime.backend,'rust');
    assert.equal(health.scheduler.model,'tokio');
    assert.equal(health.runtime.physicsBackend, 'rust');
    for (const key of ['taskBackend', 'communicationBackend', 'navigationBackend']) {
      assert.equal(health.runtime[key], 'rust');
    }
    assert.equal(health.runtime.eventJournalEnabled, true);
    await api('/auth/login', {body: {username: 'admin', password: 'container-password'}});
    const registry = await api('/console-api/runners/v1/runners');
    assert(registry.runners.some(runner => runner.runnerId === 'builtin' && runner.online));

    const scene = require('../../packages/scene-core').createDocument('container-scene','容器场景');
    await api('/scene-api/v1/scenes', {body: scene, status: 201});
    const operator = docker('exec', name, 'cat', '/var/lib/3dbox/operator.token');
    assert.match(operator, /^[a-f0-9]{64}$/);

    const demoStart=Date.now();
    await api('/console-api/transport-demo',{body:{},status:202});
    const demo=await until(async()=>{
      const result=await api('/console-api/transport-demo');
      return result.status==='running' ? null : result;
    },180000);
    assert.equal(demo.status,'finished',JSON.stringify(demo));
    assert.equal(demo.runs.length,2);
    assert(demo.runs.every(r=>r.archive_status==='ready'&&r.result?.success&&r.experiment_score?.interrupted));
    assert.equal(demo.runs[0].runtime_digest,demo.runs[1].runtime_digest);
    const replay=await api('/console-api/runs/v1/runs/'+demo.runs[1].run_id+'/report');
    assert.equal(replay.coverage.source,'journal');
    assert.equal(replay.coverage.fallbackReason,null);
    assert.equal(replay.coverage.revisionRange[0],0);
    const assigned=demo.runs[1].experiment_score.reassignment;
    assert(replay.frames.some(f=>f.tick===assigned.tick&&f.events.some(e=>e.seq===assigned.seq)));
    console.log('Standalone demo and replay (ms):',Date.now()-demoStart);

    const session = await api('/control/sessions', {body: {seed: 42}, status: 201});
    const stepped = await api('/control/sessions/' + session.sessionId + '/step', {body: {count: 1}, token: session.adminToken});
    assert.equal(stepped.world.tick, 1);
    const config = {sceneId: 'industrial-park-v2', seed: 42, physics: 'rapier', coordinators: 1,
      fault: 'none', maxTicks: 1000, timeoutSeconds: 45, strategy: 'planner'};
    const run = await api('/console-api/runners/v1/runs', {status: 202,
      body: {requestId: randomUUID(), runnerId: 'builtin', config}});
    const route = '/console-api/runners/v1/runs/' + run.runId;
    const completed = await until(async () => {
      const result = await api(route);
      if (!['completed', 'failed', 'timeout', 'cancelled'].includes(result.status)) return;
      assert.equal(result.status, 'completed', JSON.stringify(result));
      return result;
    });
    assert.equal(completed.hasReplay, true);
    await api(route + '/report');

    // Abrupt termination of the single Rust process exercises crash recovery.
    docker('kill', '--signal', 'KILL', name);
    await until(() => !state().Running, 15000);
    assert.equal(state().ExitCode, 137);
    docker('start', name);
    await ready();
    base = 'http://' + docker('port', name, '8787/tcp');
    assert.equal(docker('exec', name, 'cat', '/var/lib/3dbox/operator.token'), operator);
    // The same browser session, scene, completed run and replay survive restart.
    assert.equal((await api('/auth/session')).authenticated, true);
    assert.equal((await api('/console-api/transport-demo')).status,'idle');
    const restored=await api('/console-api/runs/v1/runs/'+demo.runs[1].run_id+'/report');
    assert.deepEqual(restored.experiment_score,replay.experiment_score);
    assert.equal(restored.frames.length,replay.frames.length);
    assert.equal((await api('/scene-api/v1/scenes/container-scene')).document.name, scene.name);
    assert.equal((await api(route)).status, 'completed');
    await api(route + '/report');
    docker('stop', '--time', '10', name);
    assert.equal(state().ExitCode, 0);
    console.log('standalone container: read-only/non-root startup, login, scene storage, simulation, Runner replay, failure shutdown and restart persistence passed');
  } catch (error) {
    if (created) {
      try { console.error(docker('logs', '--tail', '120', name)); } catch {}
    }
    throw error;
  } finally {
    if (created) docker('rm', '-f', name);
    // run may create the volume before failing to create the container.
    try { docker('volume', 'rm', volume); } catch {}
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
