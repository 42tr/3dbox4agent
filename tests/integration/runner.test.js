'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {mkdtempSync, readFileSync, rmSync, writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {createSupervisor} = require('../../packages/world/server/world-supervisor');
const {createConsoleServer,createServer} = require('../service-fixtures');
const {unwrapArchive} = require('../../packages/world/src/replay');

const config = {
  sceneId: 'industrial-park-v2', seed: 42, physics: 'rapier',
  coordinators: 1, fault: 'none', maxTicks: 1000, timeoutSeconds: 45, strategy: 'planner'
};
const caps = {scenes: [config.sceneId], physics: ['rapier'], faults: ['none'], strategies: ['planner'],
  maxCoordinators: 1, concurrency: 1};

async function until(probe, timeout = 30000) {
  const end = Date.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(100);
  } while (Date.now() < end);
  throw Error('Runner integration timed out');
}

async function listen(server) {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
}

async function processAt(executable, args, env, pattern) {
  const child = spawn(executable, args, {env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  let output = '';
  for (const stream of [child.stdout,child.stderr]) stream.on('data', data => { output = (output + data).slice(-8192); });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  async function stop() {
    child.kill();
    await exited;
  }
  try {
    const address = await until(() => {
      const match = pattern.exec(output);
      if (match) return match[1];
      if (child.exitCode !== null) throw Error(executable + ' exited: ' + output);
    }, 10000);
    return {base: 'http://' + address, stop};
  } catch (error) {
    await stop();
    throw error;
  }
}

async function api(base, route, {method = 'GET', token, data, status = 200, prefer} = {}) {
  const response = await fetch(base + route, {
    method, headers: {...(token && {Authorization: 'Bearer ' + token}), ...(prefer && {prefer}),
      ...(data !== undefined && {'Content-Type': 'application/json'})},
    body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  assert.equal(response.status, status, method + ' ' + route + ' ' + (result.error || ''));
  return result;
}

(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), '3dbox-runner-test-'));
  const worldOptions = {catalogPath:path.join(dir,'catalog.sqlite3'), journalDir:path.join(dir,'journals'), replayJournal:true};
  const world = process.env.BOX_BACKEND_BIN ? createServer(worldOptions) : createSupervisor({worldOptions});
  const worldUrl = await listen(world);
  const operator = randomUUID();
  const bootstrapFile = path.join(dir, 'builtin.token');
  const workerBinary = process.env.BOX_BACKEND_BIN || path.resolve('packages/backend/target/debug/threebox-backend');
  const controlTarget = process.env.CARGO_TARGET_DIR || path.resolve('packages/control-server/target');
  const binary = process.env.BOX_BACKEND_BIN || path.join(controlTarget, 'debug', 'threebox-control-server');
  const args = process.env.BOX_BACKEND_BIN ? ['control'] : [];
  const controlEnv = {
    WORLD_URL: worldUrl, CONTROL_BIND: '127.0.0.1:0', NO_COLOR: '1', RUST_LOG: 'threebox_control_server=info',
    BOX_RUNNER_DATA_DIR: path.join(dir, 'runs'), BOX_RUNNER_BOOTSTRAP_FILE: bootstrapFile,
    BOX_RUNNER_OPERATOR_TOKEN: operator,
  };
  let control, runner, externalRunner, consoleHost;
  const startControl = () => processAt(binary, args, controlEnv, /address=(127\.0\.0\.1:\d+)/);
  try {
    control = await startControl();
    runner = await processAt(workerBinary, ['runner'], {
      BOX_CONTROL_URL: control.base, BOX_RUNNER_TOKEN_FILE: bootstrapFile, BOX_RUNNER_PORT: '0',
      BOX_RUNNER_TOKEN: '', BOX_RUNNER_ID: 'builtin',
    }, /Runner listening on (127\.0\.0\.1:\d+)/);
    consoleHost = createConsoleServer({controlUrl: control.base, worldUrl});
    const consoleUrl = await listen(consoleHost);
    const prefix = '/runners/v1';
    const op = (route, options) => api(consoleUrl, '/control' + prefix + route, {token: operator, ...options});
    await api(consoleUrl, '/control' + prefix + '/runs', {status: 401});
    const registry = await until(async () => {
      const {runners} = await op('/runners');
      return runners.find(item => item.runnerId === 'builtin' && item.online);
    });
    assert(registry.capabilities.scenes.includes(config.sceneId));
    assert.equal(registry.capabilities.scenes[0], 'garden-maze-v1');
    const contentionScene = 'industrial-park-contention-v1';
    assert.deepEqual(registry.capabilities.equipmentCommandScenes, [config.sceneId, contentionScene]);
    assert.equal((await api(runner.base, '/health')).registered, true);

    const draft = {requestId: randomUUID(), runnerId: 'builtin', config};
    const run = await op('/runs', {method: 'POST', data: draft, status: 202});
    assert.equal((await op('/runs', {method: 'POST', data: draft})).runId, run.runId);
    assert.equal((await op('/runs', {method: 'POST', data: {...draft, config: {...config, equipmentCommands:false}}})).runId, run.runId);
    await op('/runs', {method:'POST', data:{...draft, config:{...config, equipmentCommands:true}}, status:409});
    await op('/runs', {method: 'POST', data: {...draft, config: {...config, seed: 1}}, status: 409});
    const root = '/runs/' + run.runId;
    const finished = await until(async () => {
      const result = await op(root);
      assert.notEqual(result.status, 'failed', JSON.stringify(result));
      return result.status === 'completed' && result;
    });
    assert(finished.hasReplay);
    assert.equal(finished.progress.completedTasks, finished.progress.totalTasks);
    const completed = await op(root + '/report');
    const completedFrames = unwrapArchive(completed).archive.frames;
    assert(completedFrames.at(-1).done);
    assert.equal(completedFrames.at(-1).worldSize, 224);
    assert(completedFrames.some(frame => frame.agents.some(agent => agent.role === "vehicle" && agent.x > 100)));
    assert.equal(completed.config.seed, 42);
    assert.equal(completed.config.sceneId, config.sceneId);
    assert.equal(completed.maintenance_order.status,'accepted');
    assert.equal(completed.maintenance_order.commands,undefined);
    assert.equal((await api(worldUrl,'/health')).worldProcesses.active,0);

    const garden = await op('/runs', {method: 'POST', status: 202, data: {
      requestId: randomUUID(), runnerId: 'builtin', config: {...config, sceneId: 'garden-maze-v1', timeoutSeconds: 150},
    }});
    const gardenRoot = '/runs/' + garden.runId;
    const tour = await until(async () => {
      const job = await op(gardenRoot);
      return ['completed','failed','timeout','cancelled'].includes(job.status) && job;
    }, 170000);
    assert.equal(tour.status, 'completed', tour.reason);
    assert.equal(tour.progress.completedTasks, 6);
    const arrival = unwrapArchive(await op(gardenRoot + '/report')).archive.frames.at(-1);
    assert.deepEqual([arrival.sceneId, arrival.worldSize, arrival.executionMode], ['garden-maze-v1', 256, 'primitive']);
    assert(arrival.actions.length>6);
    assert(arrival.actions.every(a=>a.type==='work_task'||a.type==='move'&&a.direction));
    const exit = arrival.tasks.find(t => t.id === 'exit');
    assert.equal(exit.status, 'done');
    assert.deepEqual(exit.target, [128, 8]);
    // Rapier stops within the World interaction radius of the north gate.
    assert(Math.hypot(arrival.agents[0].x - exit.target[0], arrival.agents[0].y - exit.target[1]) <= 4);

    const runEquipment = async (sceneId, fault, status) => {
      const queued = await op('/runs', {method:'POST', status:202, data:{runnerId:'builtin', requestId:randomUUID(),
        config:{...config, sceneId, fault, equipmentCommands:true, timeoutSeconds:90, maxTicks:sceneId===contentionScene ? 180 : 1000}}});
      const root = '/runs/' + queued.runId;
      const final = await until(async () => {
        const state = await op(root);
        return ['completed','failed','timeout','cancelled'].includes(state.status) && state;
      }, 100000);
      assert.equal(final.status, status, JSON.stringify(final));
      assert(final.config.equipmentCommands && final.hasReplay);
      return {final, archive:unwrapArchive(await op(root+'/report')).archive};
    };
    const handover = await runEquipment(config.sceneId, 'transport', 'completed');
    const order = handover.archive.maintenance_order;
    assert.equal(order.status,'accepted');
    assert.equal(order.consumedQuantity,1);
    assert.deepEqual(order.evidence.map(e=>e.stage),['loaded','dropped','loaded','handoff','installed','self_test','verified']);
    assert.notEqual(order.evidence[0].agentId,order.evidence[2].agentId);
    for (const event of order.evidence.filter(e=>e.stage!=='dropped')) {
      assert(order.commands.some(c=>c.agentId===event.agentId && c.requestId===event.requestId && c.status==='completed'));
    }
    const shortage = await runEquipment(contentionScene, 'none', 'failed');
    assert.equal(shortage.final.reason, 'part_unavailable');
    assert(shortage.archive.maintenance_contention.stockExhausted);
    assert.deepEqual(shortage.archive.maintenance_contention.orders.map(o=>o.status), ['accepted','awaiting_stock']);
    const sourceRoot = '/runs/'+shortage.final.runId;
    assert(shortage.final.canRestock);
    assert.equal((await op(sourceRoot+'/restock-comparison',{status:409})).error, 'runner_not_restock_branch');
    const restockBody = {requestId:randomUUID()};
    await op(root+'/restock',{method:'POST',data:restockBody,status:409});
    await api(consoleUrl,'/control'+prefix+sourceRoot+'/restock',{method:'POST',data:restockBody,status:401});
    const branch = await op(sourceRoot+'/restock',{method:'POST',data:restockBody,status:202});
    assert.equal(branch.restockFromRunId,shortage.final.runId);
    assert.equal((await op(sourceRoot+'/restock',{method:'POST',data:restockBody})).runId,branch.runId);
    await op('/runs',{method:'POST',data:{...restockBody,runnerId:'builtin',config:branch.config},status:409});
    const branchRoot = '/runs/'+branch.runId;
    const restored = await until(async()=>{
      const r=await op(branchRoot);
      assert(!['failed','timeout','cancelled'].includes(r.status),JSON.stringify(r));
      return r.status==='completed' && r;
    },100000);
    assert(!restored.canRestock);
    assert(restored.progress.tick > restored.config.maxTicks);
    const recovery = unwrapArchive(await op(branchRoot+'/report')).archive;
    assert.equal(recovery.coverage.start,'partial');
    assert.equal(recovery.recordingContext.forkedFrom.sessionId,shortage.archive.recordingContext.sessionId);
    assert.equal(recovery.recordingContext.forkedFrom.revision,shortage.archive.coverage.revisionRange[1]);
    const before = shortage.archive.maintenance_contention, after = recovery.maintenance_contention;
    assert.equal(after.replenishment.tick,shortage.final.progress.tick);
    assert.equal(after.consumedQuantity,2);
    assert.deepEqual(after.orders[0],before.orders[0]);
    assert.equal(after.orders[1].status,'accepted');
    assert.equal(after.orders[1].batchId,after.replenishment.batchId);
    assert(after.orders[1].commands.every(c=>c.status==='completed'));
    const comparisonRoute = branchRoot+'/restock-comparison';
    await api(consoleUrl, '/control'+prefix+comparisonRoute, {status:401});
    const comparison = await op(comparisonRoute);
    assert.equal(comparison.sourceRunId,shortage.final.runId);
    assert.equal(comparison.runId,branch.runId);
    assert.deepEqual(comparison.replenishment,after.replenishment);
    const orderSnapshot = order => {
      const mark = order.evidence.findLast(e=>e.stage==='verified');
      return {status:order.status, consumedQuantity:order.consumedQuantity,
        evidenceCount:order.evidence.length, commandCount:order.commands?.length || 0,
        verification:mark ? {tick:mark.tick,agentName:mark.agentName,seq:mark.seq} : null};
    };
    assert.deepEqual(comparison.orders, before.orders.map(old=>{
      const next = after.orders.find(o=>o.id===old.id);
      const preserved = old.id!==after.replenishment.orderId;
      return {id:old.id, equipmentId:old.equipmentId, partId:old.partId, before:orderSnapshot(old), after:orderSnapshot(next),
        evidenceMatches:preserved, commandsMatch:preserved};
    }));
    assert(Buffer.byteLength(JSON.stringify(comparison))<4096);
    assert.deepEqual((await op(sourceRoot+'/report')).maintenance_contention,before);
    await op(branchRoot+'/restock',{method:'POST',data:{requestId:randomUUID()},status:409});

    const external = await op('/runners', {method: 'POST', data: {label: 'Independent runner'}, status: 201});
    const externalRoot = prefix + '/runners/' + external.runnerId;
    const worker = (route, options) => api(control.base, prefix + route,
      {method: 'POST', token: external.runnerToken, ...options});
    await api(control.base, externalRoot + '/register', {method: 'POST', data: {protocolVersion: 1, capabilities: caps}, status: 401});
    await worker('/runners/' + external.runnerId + '/register', {data: {protocolVersion: 2, capabilities: caps}, status: 409});
    await worker('/runners/' + external.runnerId + '/register', {data: {protocolVersion: 1, capabilities: caps}});
    const registerEquipment = equipmentCommandScenes => worker('/runners/'+external.runnerId+'/register',
      {data:{protocolVersion:1,capabilities:{...caps,equipmentCommandScenes}}});
    for (const scenes of [[contentionScene], ['lunar-base-v1'], [config.sceneId,config.sceneId]]) {
      await worker('/runners/'+external.runnerId+'/register',
        {data:{protocolVersion:1,capabilities:{...caps,equipmentCommandScenes:scenes}},status:400});
    }
    const equipmentDraft = {requestId:randomUUID(),runnerId:external.runnerId,config:{...config,equipmentCommands:true}};
    await op('/runs', {method:'POST',data:equipmentDraft,status:400});
    await registerEquipment([config.sceneId]);
    const beforeDowngrade = await op('/runs', {method:'POST',data:equipmentDraft,status:202});
    await worker('/runners/'+external.runnerId+'/register',{data:{protocolVersion:1,capabilities:caps}});
    assert.equal((await worker('/runners/'+external.runnerId+'/claim')).job,null);
    assert.equal((await op('/runs/'+beforeDowngrade.runId)).reason,'runner_unsupported_config');
    await op('/runs', {method: 'POST', data: {requestId: randomUUID(), runnerId: external.runnerId,
      config: {...config, physics: 'kinematic'}}, status: 400});
    const claim = '/runners/' + external.runnerId + '/claim';
    assert.equal((await worker(claim)).job, null);
    const waiting = worker(claim, {prefer:'wait=5'});
    assert.equal(await Promise.race([waiting, sleep(80).then(()=>'pending')]), 'pending');
    const queued = await op('/runs', {method: 'POST', data: {requestId: randomUUID(),
      runnerId: external.runnerId, config: {...config, seed: 77}}, status: 202});
    const notified = await Promise.race([waiting, sleep(2500).then(() => null)]);
    assert(notified, 'a queued run must wake a waiting worker before its timeout');
    const {job} = notified;
    assert.equal((await worker(claim)).job, null);
    assert.equal(job.runId, queued.runId);
    const jobRoot = '/runs/' + job.runId;
    const leased = (route, options) => worker(jobRoot + route, {token: job.leaseToken, ...options});
    const session = await leased('/session');
    assert.equal(session.adminToken, undefined);
    assert.equal(session.observerToken, undefined);
    assert.equal((await leased('/session')).sessionId, session.sessionId);
    const view = await op(jobRoot + '/observer', {method: 'POST'});
    assert.equal(view.sessionId, session.sessionId);
    await api(control.base, '/sessions/' + view.sessionId + '/step',
      {method: 'POST', token: view.observerToken, data: {count: 1}, status: 403});
    const route = '/world/sessions/' + session.sessionId;
    await leased('/world/sessions/' + randomUUID() + '/step', {data: {count: 1}, status: 403});
    await leased(route + '/step', {data: {count: 1001}, status: 400});
    const agent = session.world.agents[0].id;
    const {agentToken} = await leased(route + '/agents/' + agent + '/credentials', {data: {}, status: 201});
    await leased(route + '/observations/' + agent, {method: 'GET', token: agentToken});
    const equipment = await leased(route + '/agents/' + agent + '/equipment-commands', {method: 'GET', token: agentToken});
    assert.deepEqual(equipment.available,[]);
    await leased(route + '/agents/' + agent + '/equipment-commands', {method:'GET', status:401});
    await leased(route + '/agents/' + session.world.agents[1].id + '/equipment-commands',
      {token:agentToken,data:{},status:403});
    await leased(route + '/observations/' + session.world.agents[1].id,
      {method: 'GET', token: agentToken, status: 403});
    await api(control.base, '/sessions/' + session.sessionId + '/observations/' + agent, {token: agentToken, status: 401});
    await leased(route + '/step', {data: {count: 1}});
    const cancelled = await op(jobRoot + '/cancel', {method: 'POST'});
    assert.equal(cancelled.status, 'stopping');
    await leased(route + '/step', {data: {count: 1}, status: 409});
    await leased(route + '/observations/' + agent, {method: 'GET', token: agentToken, status: 409});
    await leased('/heartbeat', {status: 409});
    await until(async () => (await op(jobRoot)).status === 'cancelled');
    const partial = await op(jobRoot + '/report');
    assert.equal(unwrapArchive(partial).archive.frames.at(-1).tick, 1);
    assert.equal(partial.coverage.end, 'unfinished');

    const expire = await op('/runs', {method: 'POST', data: {requestId: randomUUID(),
      runnerId: external.runnerId, config: {...config, timeoutSeconds: 2}}, status: 202});
    const {job: stalled} = await worker('/runners/' + external.runnerId + '/claim');
    assert.equal(stalled.runId, expire.runId);
    const stalledRoot = '/runs/' + stalled.runId;
    await worker(stalledRoot + '/session', {token: stalled.leaseToken});
    const expired = await until(async () => {
      const result = await op(stalledRoot);
      return result.status === 'failed' && result;
    }, 22000);
    assert.equal(expired.reason, 'runner_lease_expired');
    assert(expired.hasReplay);
    await worker(stalledRoot + '/heartbeat', {token: stalled.leaseToken, status: 409});
    externalRunner = await processAt(workerBinary, ['runner'], {
      BOX_CONTROL_URL: control.base, BOX_RUNNER_ID: external.runnerId, BOX_RUNNER_TOKEN: external.runnerToken,
      BOX_RUNNER_TOKEN_FILE: '', BOX_RUNNER_PORT: '0',
    }, /Runner listening on (127\.0\.0\.1:\d+)/);
    await until(async () => {
      const response = await fetch(externalRunner.base + '/health', {signal: AbortSignal.timeout(5000)});
      return response.ok;
    });
    const remoteRun = await op('/runs', {method: 'POST', data: {requestId: randomUUID(),
      runnerId: external.runnerId, config: {...config, seed: 79}}, status: 202});
    const remoteRoot = '/runs/' + remoteRun.runId;
    await until(async () => {
      const result = await op(remoteRoot);
      assert.notEqual(result.status, 'failed', JSON.stringify(result));
      return result.status === 'completed';
    });
    assert.equal(unwrapArchive(await op(remoteRoot + '/report')).archive.config.seed, 79);
    await externalRunner.stop();
    externalRunner = null;
    const revoking = worker(claim, {prefer:'wait=5', status:401});
    await sleep(80);
    await op('/runners/' + external.runnerId, {method: 'DELETE'});
    await revoking;
    await worker(claim, {status: 401});

    await runner.stop();
    runner = null;
    await close(consoleHost);
    await control.stop();
    control = await startControl();
    assert.equal((await api(control.base, prefix + root, {token: operator})).status, 'completed');
    assert.deepEqual(await api(control.base, prefix + root + '/report', {token: operator}), completed);
    assert.equal((await api(control.base,prefix+sourceRoot,{token:operator})).canRestock,true);
    assert.equal((await api(control.base,prefix+branchRoot,{token:operator})).restockFromRunId,shortage.final.runId);
    assert(!readFileSync(path.join(dir, 'runs', 'control.sqlite3'), 'utf8').includes(external.runnerToken));

    // Reopen a persisted checkpoint after Control restarts, then simulate journal retention.
    const builtinToken = readFileSync(bootstrapFile,'utf8').trim();
    const request = (route, options) => api(control.base,prefix+route,{token:operator,...options});
    await request('/runners/builtin/register',{method:'POST',token:builtinToken,data:{
      protocolVersion:1, capabilities:registry.capabilities}});
    async function claimRestock() {
      const next = await request(sourceRoot+'/restock',{method:'POST',data:{requestId:randomUUID()},status:202});
      const {job} = await request('/runners/builtin/claim',{method:'POST',token:builtinToken});
      assert.equal(job.runId,next.runId);
      return job;
    }
    const reopened = await claimRestock();
    const reopenedRoot = '/runs/'+reopened.runId;
    const open = {method:'POST',token:reopened.leaseToken};
    assert.equal((await request(reopenedRoot+'/restock-comparison',{status:409})).error,'runner_replay_unavailable');
    await request(comparisonRoute,{token:reopened.leaseToken,status:401});
    const snapshot = await request(reopenedRoot+'/session',open);
    assert.equal(snapshot.world.tick,shortage.final.progress.tick);
    assert.equal(snapshot.adminToken,undefined);
    assert.equal((await request(reopenedRoot+'/session',open)).sessionId,snapshot.sessionId);
    await request(reopenedRoot+'/cancel',{method:'POST'});
    await until(async()=>(await request(reopenedRoot)).status==='cancelled');
    rmSync(path.join(dir,'journals',shortage.archive.recordingContext.sessionId+'.jsonl'));
    const cancelledComparison = await request(reopenedRoot+'/restock-comparison');
    const pending = cancelledComparison.orders.find(o=>o.id===cancelledComparison.replenishment.orderId);
    assert.notEqual(pending.after.status,'accepted');
    assert.equal(pending.after.verification,null);
    assert.equal(pending.after.consumedQuantity,0);
    const preserved = cancelledComparison.orders.find(o=>o.id!==pending.id);
    assert.deepEqual(preserved.before,preserved.after);
    assert(preserved.evidenceMatches && preserved.commandsMatch);
    assert.deepEqual(await request(comparisonRoute),comparison);
    const reportPath = path.join(dir,'runs',shortage.final.runId+'.json');
    const original = readFileSync(reportPath);
    try {
      writeFileSync(reportPath,Buffer.concat([original,Buffer.from('\n')]));
      assert.equal((await request(comparisonRoute,{status:500})).error,'runner_comparison_invalid');
    } finally {
      writeFileSync(reportPath,original);
    }
    const missing = await claimRestock();
    const lost = await request('/runs/'+missing.runId+'/session',{method:'POST',token:missing.leaseToken,status:409});
    assert.equal(lost.error,'runner_restock_unavailable');
    await request('/runs/'+missing.runId+'/finish',{method:'POST',token:missing.leaseToken,data:{status:'failed',reason:lost.error}});
    assert(!(await request(sourceRoot)).canRestock);
    assert.equal((await request(sourceRoot+'/restock',{method:'POST',data:restockBody})).runId,branch.runId);
    await request(sourceRoot+'/restock',{method:'POST',data:{requestId:randomUUID()},status:409});
    assert.deepEqual((await request(sourceRoot+'/report')).maintenance_contention,before);

    const unconfigured = await processAt(binary, args, {
      ...controlEnv, BOX_RUNNER_OPERATOR_TOKEN: '', BOX_RUNNER_DATA_DIR: path.join(dir, 'unconfigured-runs'),
      BOX_RUNNER_BOOTSTRAP_FILE: path.join(dir, 'unconfigured.token'),
    }, /address=(127\.0\.0\.1:\d+)/);
    try {
      const runId = randomUUID();
      for (const [route, method, data] of [
        ['/runners', 'GET'], ['/runners', 'POST', {label: 'forbidden'}],
        ['/runners/external', 'DELETE'], ['/runs', 'GET'], ['/runs', 'POST', draft],
        [`/runs/${runId}`, 'GET'], [`/runs/${runId}/cancel`, 'POST'],
        [`/runs/${runId}/observer`, 'POST'], [`/runs/${runId}/report`, 'GET'],
        [`/runs/${runId}/restock`, 'POST', {requestId:randomUUID()}],
        [`/runs/${runId}/restock-comparison`, 'GET'],
      ]) {
        const result = await api(unconfigured.base, prefix + route, {method, data, status: 403});
        assert.equal(result.error, 'runner_operator_token_required', method + ' ' + route);
      }
    } finally {
      await unconfigured.stop();
    }
    console.log('Runner Web service, Console API, shared protocol, leased World requests, cancellation, replay, restart and empty-operator fail-closed checks passed');
  } finally {
    await externalRunner?.stop();
    await runner?.stop();
    await close(consoleHost);
    await control?.stop();
    await close(world);
    rmSync(dir, {recursive: true, force: true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
