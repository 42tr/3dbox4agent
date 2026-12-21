'use strict';
// End-to-end comparison using an independently built legacy checkout. The
// benchmark client runs outside the application process tree. No listen port,
// credentials or writable data are shared with an existing installation.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {memory, median, sorted} = require('./benchmark-backend');
const {checkBuilds, withVolume} = require('../tests/fixtures/standalone-pair');
const {validateArchive} = require('../src/replay');

const rounded = n => Math.round(n * 100) / 100;
const digest = data => crypto.createHash('sha256').update(JSON.stringify(sorted(data))).digest('hex');

async function exercise(legacy, sessions, ticks) {
  return withVolume(sessions, serve => serve(legacy, app => measure(app, sessions, ticks)));
}

async function measure({pid, readyMs, directory, call, login}, sessions, ticks) {
  let failure, running = false, sampler;
  try {
    await login();
    assert.equal((await call('/auth/session')).authenticated, true);
    assert.equal((await call('/control/world/health')).ok, true);
    await call('/scene-api/v1/scenes');
    await call('/console-api/runners/v1/runners');
    await delay(250);
    const idle = await memory(pid);
    const metrics = {readyMs, idleProcesses:idle.processes, idleRssMiB:rounded(idle.rssMiB)};
    let phase = 'proxy';
    async function sample() {
      const key = phase;
      const data = await memory(pid);
      metrics[key+'PeakRssMiB'] = Math.max(metrics[key+'PeakRssMiB'] || 0, rounded(data.rssMiB));
      metrics[key+'Processes'] = Math.max(metrics[key+'Processes'] || 0, data.processes);
      return data;
    }
    running = true;
    sampler = (async () => {
      while (running) {
        await delay(100);
        if (running) await sample();
      }
    })().catch(error => { failure = error; });

    const sessionRoot = '/control/sessions';
    const worlds = await Promise.all(Array.from({length:sessions}, (_, i) => call(sessionRoot, {
      sceneId:'industrial-park-v2', seed:42+i, physicsMode:'kinematic', policy:'nearest', dispatchMode:'rule',
    })));
    async function step(state) {
      const result = await call(sessionRoot+'/'+state.sessionId+'/step', {count:1}, state.adminToken);
      assert.equal(result.executed, 1);
      assert.equal(result.world.tick, state.world.tick + 1);
      state.world = result.world;
    }
    await Promise.all(worlds.map(step));
    const before = await sample();
    const start = performance.now();
    const latencies = [];
    await Promise.all(worlds.map(async state => {
      for (let i = 0; i < ticks; i++) {
        const t = performance.now();
        await step(state);
        latencies.push(performance.now()-t);
      }
    }));
    const elapsed = performance.now()-start;
    const after = await sample();
    metrics.proxyRequestsPerSecond = rounded(sessions*ticks*1000/elapsed);
    latencies.sort((a,b) => a-b);
    metrics.proxyP95Ms = rounded(latencies[Math.ceil(latencies.length * 0.95)-1]);
    if (before.cpuMs != null && after.cpuMs != null) {
      metrics.proxyCpuMsPerRequest = Math.round((after.cpuMs-before.cpuMs)*1000/(sessions*ticks))/1000;
    }
    const worldHash = digest(worlds.map(state => state.world));
    await Promise.all(worlds.map(state => call(sessionRoot+'/'+state.sessionId,null,state.adminToken,'DELETE')));
    await delay(500);
    assert.equal((await call('/health')).worldProcesses.active, 0);

    // Keep downloading and validating archives outside the batch time. Old
    // worker subprocesses terminate between jobs, so CPU deltas from ps are
    // not comparable for this phase.
    phase = 'batch';
    const batchStart = performance.now();
    const runs = '/console-api/runners/v1/runs';
    const jobs = await Promise.all(Array.from({length:4}, (_,i) => call(runs,{
      runnerId:'builtin',requestId:crypto.randomUUID(),config:{
        sceneId:'industrial-park-v1', seed:42+i, physics:'kinematic', fault:'none',
        coordinators:2, strategy:'planner', maxTicks:500, timeoutSeconds:180,
      },
    })));
    const routes = jobs.map(job => runs+'/'+job.runId);
    metrics.runningJobs = 0;
    while (true) {
      if (failure) throw failure;
      const states = await Promise.all(routes.map(route => call(route)));
      metrics.runningJobs = Math.max(metrics.runningJobs, states.filter(s => s.status === 'running').length);
      for (const s of states) {
        if (['queued','starting','running','stopping'].includes(s.status)) continue;
        assert.equal(s.status,'completed',s.reason);
        assert.equal(s.hasReplay,true,s.replayError);
      }
      if (states.every(s => s.status === 'completed')) break;
      if (performance.now()-batchStart > 13*60000) throw Error('Runner batch timeout');
      await delay(200);
    }
    metrics.fourJobsMs = rounded(performance.now()-batchStart);
    await sample();
    running = false;
    await sampler;
    if (failure) throw failure;
    const catalog = await fs.stat(path.join(directory,'world','experiment-catalog.sqlite3'));
    assert(catalog.size > 0,'each trial must have an isolated experiment catalog');
    const outcomes = [];
    for (const route of routes) {
      const archive = await call(route+'/report');
      validateArchive(archive);
      const last = archive.frames.at(-1);
      assert(last.done && !last.failed);
      assert.equal(archive.metrics.completed,archive.metrics.total);
      outcomes.push({seed:last.seed, tick:last.tick, completed:archive.metrics.completed,
        tasks:last.tasks.map(t => [t.id,t.status,t.assignee])});
    }
    return {metrics, worldHash, outcomeHash:digest(outcomes), completedTicks:outcomes.map(o => o.tick)};
  } finally {
    running = false;
    await sampler;
  }
}

async function compare() {
  const [directory, count='3'] = process.argv.slice(2);
  const rounds = Number(count);
  assert(directory && Number.isInteger(rounds) && rounds >= 1 && rounds <= 10,
    'usage: benchmark-standalone.js PATH_TO_BUILT_LEGACY_CHECKOUT [rounds 1–10]');
  const legacy = await checkBuilds(directory);
  const results = [];
  const sessions = 8, ticks = 80;
  for (let index=0; index<rounds; index++) {
    const pair = {};
    for (const engine of index%2 ? ['rust','legacy'] : ['legacy','rust']) {
      pair[engine] = await exercise(engine === 'legacy' ? legacy : null,sessions,ticks);
      console.error('round',index+1,engine,JSON.stringify(pair[engine]));
    }
    assert.equal(pair.legacy.worldHash,pair.rust.worldHash,'final world mismatch');
    assert.equal(pair.legacy.outcomeHash,pair.rust.outcomeHash,'managed experiment outcomes differ');
    results.push(pair);
  }
  const summaries = {};
  for (const engine of ['legacy','rust']) {
    summaries[engine] = Object.fromEntries(Object.keys(results[0][engine].metrics)
      .map(key => [key,median(results, pair => pair[engine].metrics[key])]));
  }
  console.log(JSON.stringify({sessions,ticks,rounds,node:process.version,platform:os.platform(),
    arch:os.arch(),median:summaries,results},null,2));
}

compare().catch(error => {console.error(error);process.exitCode=1;});
