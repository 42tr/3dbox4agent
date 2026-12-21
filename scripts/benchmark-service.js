'use strict';
// The Console's importable load report. Keep the original scene and message
// cadence, but measure each service in its own process tree without the client.
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {withWorld, sorted} = require('./benchmark-backend');
const {backendPath, root} = require('./lib/backend');

function options(sessions, ticks) {
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 16 ||
      !Number.isInteger(ticks) || ticks < 1 || ticks > 150 || sessions*ticks > 1200) {
    throw Error('sessions must be 1–16, ticks 1–150, product at most 1200');
  }
  return {sessions, ticks, sceneId: 'industrial-park-parallel-v1', seedStart: 42,
    messageEveryTicks: 5, stateHashEncoding: 'canonical-json-v1'};
}

function binary() {
  const target = process.env.CARGO_TARGET_DIR || path.join(root, 'packages/backend/target');
  const release = path.resolve(target, 'release/threebox-backend');
  return process.env.BOX_BACKEND_BIN || (fs.existsSync(release) ? release : backendPath());
}

async function run(backend, config) {
  const service = backend === 'rust' ? 'rust' : 'legacy';
  return withWorld(service, config.sessions, false, async ({base, sample, startSampling, stopSampling}) => {
    let responseBytes = 0;
    async function request(route, method = 'GET', body, token) {
      const response = await fetch(base+route, {method, signal: AbortSignal.timeout(30000),
        headers: {'content-type': 'application/json', ...(token ? {authorization: 'Bearer '+token} : {})},
        body: body === undefined ? undefined : JSON.stringify(body)});
      const text = await response.text();
      responseBytes += Buffer.byteLength(text);
      const data = JSON.parse(text);
      if (!response.ok) throw Error('HTTP '+response.status+' '+data.error);
      return data;
    }
    const {runtime} = await request('/health');
    if (runtime.taskBackend !== backend || runtime.communicationBackend !== backend ||
        (backend === 'rust' && runtime.backend !== 'rust')) throw Error('backend mismatch');
    const sessions = [];
    for (let i = 0; i < config.sessions; i++) {
      const seed = config.seedStart+i;
      const state = await request('/sessions', 'POST', {sceneId: config.sceneId, seed,
        policy: 'nearest', dispatchMode: 'rule', physicsMode: 'kinematic'});
      sessions.push({route:'/sessions/'+state.sessionId, token:state.adminToken, seed, world:state.world, executed:0});
    }
    responseBytes = 0;
    let messageAttempts = 0;
    const latency = [];
    await sample();
    startSampling();
    const start = performance.now();
    for (let tick = 0; tick < config.ticks; tick++) {
      const active = sessions.filter(s => !s.world.done);
      if (!active.length) break;
      if (tick % config.messageEveryTicks === 0) {
        await Promise.all(active.map(async s => {
          await request(s.route+'/message', 'POST', {from:'drone-1',to:'drone-2',text:'benchmark-message'}, s.token);
          messageAttempts++;
        }));
      }
      await Promise.all(active.map(async s => {
        const before = performance.now();
        const result = await request(s.route+'/step', 'POST', {count: 1}, s.token);
        latency.push(performance.now()-before);
        s.world = result.world;
        s.executed += result.executed;
      }));
    }
    const wallMs = performance.now()-start;
    const {peak} = await stopSampling();
    latency.sort((a,b) => a-b);
    const q = p => latency[Math.ceil(latency.length*p)-1];
    return {backend, wallMs, executedSteps: sessions.reduce((n,s) => n+s.executed,0),
      stepRequests: latency.length, stepLatencyMs:{p50:q(0.5), p95:q(0.95), max:q(1)},
      responseBytes, peakRssBytes:Math.round(peak.rssMiB*1024*1024), processes:peak.processes, messageAttempts,
      worlds:sessions.map(s => ({seed:s.seed, ticks:s.world.tick, done:s.world.done, failed:!!s.world.failed,
        sha256:createHash('sha256').update(JSON.stringify(sorted(s.world))).digest('hex')})), runtime};
  }, backend === 'rust' ? binary() : undefined);
}

async function main() {
  if (process.argv[2] === '--worker') {
    const backend = process.argv[3];
    if (!['js','rust'].includes(backend)) throw Error('invalid backend');
    const config = options(Number(process.argv[4]), Number(process.argv[5]));
    console.log(JSON.stringify(await run(backend,config)));
    return;
  }
  const config = options(Number(process.argv[2] ?? 4), Number(process.argv[3] ?? 30));
  const runs = [];
  for (const backend of ['js','rust']) runs.push(await run(backend,config));
  const pairs = runs[0].worlds.map((a,i) => ({seed:a.seed, jsHash:a.sha256, rustHash:runs[1].worlds[i].sha256,
    equal:a.sha256===runs[1].worlds[i].sha256}));
  console.log(JSON.stringify({format:'3dbox-service-load-v2',config,runs,pairs,
    allWorldsEqual:pairs.every(p => p.equal)},null,2));
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});
