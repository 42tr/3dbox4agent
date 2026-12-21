'use strict';
// Development-only comparison. The load generator and cargo are outside the
// measured process tree. Both servers get an empty data directory and identical journal settings.
const assert = require('node:assert/strict');
const {spawn, execFile, execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {promisify} = require('node:util');

const root = path.resolve(__dirname, '..');
const binary = process.env.BOX_BACKEND_BIN || process.env.BACKEND_BIN || path.join(root, 'packages/backend/target/release/threebox-backend');
const supervisor = path.join(root, 'tests/fixtures/reference-supervisor.js');
const hz = process.platform === 'linux' ? Number(execFileSync('getconf', ['CLK_TCK'])) : null;
const rounded = n => Math.round(n * 100) / 100;

function median(samples, key) {
  const values = samples.map(key).sort((a, b) => a-b);
  const m = values.length >> 1;
  return values.length % 2 ? values[m] : rounded((values[m-1] + values[m])/2);
}
function summary(samples) {
  return {
    requestsPerSecond: median(samples, s => s.requestsPerSecond),
    p50Ms: median(samples, s => s.p50Ms),
    p95Ms: median(samples, s => s.p95Ms),
    idleRssMiB: rounded(median(samples, s => s.idle.rssMiB)),
    peakRssMiB: rounded(median(samples, s => s.peak.rssMiB)),
    ...(samples.every(s => s.cpuMsPerRequest != null)
      ? {cpuMsPerRequest: median(samples, s => s.cpuMsPerRequest)} : {}),
    journalBytes: median(samples, s => s.journalBytes),
    processes: median(samples, s => s.peak.processes),
    readyMs: median(samples, s => s.readyMs),
    createMs: median(samples, s => s.createMs),
  };
}

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  }
  return value;
}

async function memory(pid) {
  const {stdout} = await promisify(execFile)('ps', ['-axo', 'pid=,ppid=,rss=,time=']);
  const procs = stdout.trim().split('\n').map(line => {
    const [id, parent, rss, time] = line.trim().split(/\s+/);
    // Some ps implementations only report whole seconds. Omitting CPU
    // numbers in that case avoids reporting spurious zero-cost requests.
    const cpu = /^(?:\d+:){1,2}\d+\.\d+$/.test(time)
      ? time.split(':').reduce((acc, v) => acc*60 + Number(v), 0) : undefined;
    return [Number(id), Number(parent), Number(rss), cpu];
  });
  const tree = new Set([pid]);
  let last = 0;
  while (last !== tree.size) {
    last = tree.size;
    for (const [id, parent] of procs) if (tree.has(parent)) tree.add(id);
  }
  const included = procs.filter(([id]) => tree.has(id));
  if (hz) {
    await Promise.all(included.map(async row => {
      // /proc/[pid]/stat reports process user and system time in clock ticks.
      // The legacy Runner can finish a short-lived job since the ps call.
      // Keep that RSS sample, but omit its incomplete CPU time.
      const stat = await fs.readFile('/proc/' + row[0] + '/stat', 'utf8').catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
        throw error;
      });
      if (stat == null) {row[3] = undefined; return;}
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      row[3] = (Number(fields[11]) + Number(fields[12])) / hz;
    }));
  }
  const cpuMs = included.length && included.every(row => row[3] !== undefined)
    ? Math.round(included.reduce((n, row) => n + row[3], 0) * 1000) : undefined;
  return {processes: tree.size, rssMiB: included.reduce((n, row) => n + row[2], 0) / 1024, cpuMs};
}

async function withWorld(engine, sessions, replay, measure, program = binary, tuning = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), '3dbox-bench-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BOX_|WORLD_)/.test(key)));
  Object.assign(env, {WORLD_BIND: '127.0.0.1', WORLD_PORT: 0, BOX_WORLD_WORKERS: sessions, NO_COLOR: '1', RUST_LOG: 'info',
    BOX_EVENT_JOURNAL_DIR: path.join(directory, 'journal'), BOX_REPLAY_JOURNAL: '1',
    BOX_TRAINING_DATA_DIR: path.join(directory, 'training'), BOX_DATA_DIR: directory});
  if (tuning.historyBytes) env.BOX_HISTORY_BYTES = tuning.historyBytes;
  if (tuning.parallelism) env.BOX_WORLD_PARALLELISM = tuning.parallelism;
  if (!replay) {
    delete env.BOX_EVENT_JOURNAL_DIR;
    delete env.BOX_REPLAY_JOURNAL;
  }
  const start = performance.now();
  const child = engine === 'rust'
    ? spawn(program, ['world'], {cwd: root, env, stdio: ['ignore', 'ignore', 'pipe']})
    : spawn(process.execPath, [supervisor], {cwd: root, env, stdio: ['ignore', 'ignore', 'pipe']});
  const done = new Promise(resolve => child.once('close', resolve));
  let logs = '', base = '', failure;
  child.once('error', error => {failure = error;});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => {
    logs = (logs + text).slice(-4096);
    const bound = /addr=127\.0\.0\.1:(\d+)/.exec(logs);
    if (!base && bound) base = 'http://127.0.0.1:' + bound[1];
  });
  const stop = () => child.kill('SIGTERM');
  process.on('exit', stop);
  let sampling = false;
  let sampler, sampleError;
  try {
    for (let i = 0; ; ++i) {
      if (failure) throw failure;
      if (child.exitCode !== null || i >= 300) throw Error(engine + ' did not become ready. ' + logs);
      if (!base) {await delay(20); continue;}
      try {
        const res = await fetch(base + '/health', {signal: AbortSignal.timeout(2000)});
        if (res.ok && (await res.json()).ok) break;
      } catch {}
      await delay(20);
    }
    const readyMs = rounded(performance.now() - start);
    const idle = await memory(child.pid);
    let peak = idle;
    async function sample() {
      const mem = await memory(child.pid);
      if (peak.rssMiB < mem.rssMiB) peak = mem;
      return mem;
    }
    function startSampling() {
      sampling = true;
      sampler = (async () => {
        while (sampling) {
          await delay(100);
          if (sampling) await sample();
        }
      })().catch(error => { sampleError = error; });
    }
    async function stopSampling() {
      sampling = false;
      const final = await sample();
      await sampler;
      if (sampleError) throw sampleError;
      return {final, peak};
    }
    return await measure({base, readyMs, idle, sample, startSampling, stopSampling,
      journalDir: env.BOX_EVENT_JOURNAL_DIR});
  } finally {
    sampling = false;
    await sampler;
    process.removeListener('exit', stop);
    stop();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 8000).unref();
    await done;
    clearTimeout(deadline);
    await fs.rm(directory, {recursive: true, force: true});
  }
}

async function run(engine, sessions, ticks, mode) {
  return withWorld(engine, sessions, mode !== 'compute', async ({
    base, readyMs, idle, sample, startSampling, stopSampling, journalDir,
  }) => {
    async function post(endpoint, body, token) {
      const res = await fetch(base + endpoint, {method: 'POST',
        headers: {'content-type': 'application/json', ...(token ? {authorization: 'Bearer ' + token} : {})},
        body: JSON.stringify(body), signal: AbortSignal.timeout(30000)});
      const data = await res.json();
      if (!res.ok) throw Error(engine + ' ' + endpoint + ' ' + res.status + ' ' + data.error);
      return data;
    }
    const before = performance.now();
    const worlds = await Promise.all(Array.from({length: sessions}, (_, i) => post('/sessions',
      {sceneId: 'industrial-park-v2', seed: 42 + i, physicsMode: 'kinematic', policy: 'nearest', dispatchMode: 'rule'})));
    const createMs = rounded(performance.now() - before);
    const step = async state => {
      const data = await post('/sessions/' + state.sessionId + '/step', {count: 1}, state.adminToken);
      assert.equal(data.executed, 1);
      assert.equal(data.world.tick, state.world.tick + 1);
      state.world = data.world;
    };
    await Promise.all(worlds.map(step)); // warm up each connection
    async function poll(state, tick = 1) {
      const res = await fetch(state.readUrl, {
        headers: {authorization: 'Bearer ' + state.readToken}, signal: AbortSignal.timeout(30000)
      });
      const data = await res.json();
      assert.equal(res.status, 200);
      if (state.agent) {
        assert.equal(data.tick, tick);
        assert.equal(data.self.id, state.agent);
        state.observation = data;
      } else {
        assert.equal(data.world.tick, 1);
        state.world = data.world;
      }
    }
    const reading = mode === 'read' || mode === 'observe';
    const mixed = mode === 'mixed';
    if (reading || mixed) await Promise.all(worlds.map(async state => {
      const root = '/sessions/' + state.sessionId;
      if (mode === 'read') {
        state.readUrl = base + root;
        state.readToken = state.adminToken;
        await poll(state);
        return;
      }
      state.views = [];
      for (const {id} of state.world.agents.slice(0, mixed ? 4 : 1)) {
        const credentials = await post(root + '/agents/' + id + '/credentials', {}, state.adminToken);
        state.views.push({agent:id, readUrl:base + root + '/observations/' + id, readToken:credentials.agentToken});
      }
      assert.equal(state.views.length, mixed ? 4 : 1);
      await Promise.all(state.views.map(view => poll(view)));
    }));
    const initial = await sample();
    startSampling();
    const latencies = [];
    const begin = performance.now();
    await Promise.all(worlds.map(async state => {
      for (let t = 0; t < ticks; ++t) {
        const t0 = performance.now();
        if (reading) await poll(mode === 'read' ? state : state.views[0]);
        else await step(state);
        latencies.push(performance.now() - t0);
        if (mixed) await Promise.all(state.views.map(async view => {
          const started = performance.now();
          await poll(view, state.world.tick);
          latencies.push(performance.now() - started);
        }));
      }
    }));
    const duration = performance.now() - begin;
    const {final,peak} = await stopSampling();
    const cpuMsPerRequest = final.cpuMs != null && initial.cpuMs != null ?
      Math.round((final.cpuMs - initial.cpuMs) * 1000 / latencies.length) / 1000 : undefined;
    let journalBytes = 0;
    if (mode !== 'compute') {
      const dir = journalDir;
      const files = (await fs.readdir(dir)).filter(name => /\.jsonl(?:\.\d{8})?$/.test(name));
      assert.equal(files.filter(name => name.endsWith('.jsonl')).length, sessions);
      for (const file of files) journalBytes += (await fs.stat(path.join(dir, file))).size;
    }
    latencies.sort((a,b) => a-b);
    const percentile = p => rounded(latencies[Math.ceil(latencies.length * p) - 1]);
    return {engine, readyMs, createMs, idle, peak, cpuMsPerRequest, journalBytes, requests: latencies.length, wallMs: rounded(duration),
      requestsPerSecond: rounded(latencies.length / duration * 1000), p50Ms: percentile(0.5), p95Ms: percentile(0.95),
      ...(mode === 'observe' || mixed ? {observationHash: createHash('sha256').update(
        JSON.stringify(worlds.map(s => s.views.map(v => sorted(v.observation))))).digest('hex')} : {}),
      stateHash: createHash('sha256').update(JSON.stringify(worlds.map(s => sorted(s.world)))).digest('hex')};
  });
}

// One Rust process across every batch. Include duplicate retries, capacity
// refusal and retirement so a leaked slot fails the next batch immediately.
async function lifecycle(sessions, ticks, rounds) {
  const tuning = {historyBytes: 2*1024*1024, parallelism: Math.min(4, os.availableParallelism())};
  return withWorld('rust', sessions, true, async ({base, idle, sample, startSampling, stopSampling}) => {
    async function request(route, token, body, expected = 200, method = body ? 'POST' : 'GET') {
      const response = await fetch(base + route, {method, signal:AbortSignal.timeout(30000),
        headers:{'content-type':'application/json', ...(token ? {authorization:'Bearer '+token} : {})},
        body:body ? JSON.stringify(body) : undefined});
      const data = await response.json();
      assert.equal(response.status, expected, route+' HTTP '+response.status+' '+(data.error || ''));
      return data;
    }
    const health = async () => (await request('/health')).worldProcesses;
    const results = [];
    let stateHash;
    startSampling();
    for (let batch = 1; batch <= rounds; ++batch) {
      const states = await Promise.all(Array.from({length:sessions}, async (_, i) => {
        const data = await request('/sessions', null, {
          sceneId:'industrial-park-v2', seed:42+i, policy:'nearest', dispatchMode:'rule', physicsMode:'kinematic',
        }, 201);
        return {token:data.adminToken, route:'/sessions/'+data.sessionId};
      }));
      assert.equal((await health()).active, sessions);
      assert.equal((await request('/sessions', null, {seed:1}, 429)).error, 'session_limit');
      const advance = (s, tick) => request(s.route+'/step', s.token, {
        count:1, requestId:'step-'+tick, expectedRevision:tick-1,
      });
      const before = performance.now();
      for (let tick = 1; tick <= ticks; ++tick) {
        await Promise.all(states.map(async s => {
          const data = await advance(s, tick);
          assert.equal(data.revision, tick);
          assert.equal(data.world.tick, tick);
          if (tick === ticks) s.hash = createHash('sha256').update(JSON.stringify(sorted(data.world))).digest('hex');
        }));
      }
      const wallMs = rounded(performance.now() - before);
      const active = await sample();
      const retry = await advance(states[0], ticks);
      assert.equal(retry.duplicate, true);
      assert.equal(retry.revision, ticks);
      const digest = createHash('sha256').update(states.map(s => s.hash).join('')).digest('hex');
      stateHash ??= digest;
      assert.equal(digest, stateHash, 'worlds changed between batches');
      const history = await request(states[0].route+'/history?after=-1', states[0].token);
      assert.equal(history.frames.at(-1).revision, ticks);
      await Promise.all(states.map(s => request(s.route, s.token, undefined, 200, 'DELETE')));
      const closed = await health();
      for (const metric of ['active', 'starting', 'failed']) assert.equal(closed[metric], 0);
      await delay(100);
      const retired = await sample();
      results.push({batch, wallMs, activeRssMiB:rounded(active.rssMiB), retiredRssMiB:rounded(retired.rssMiB),
        retainedFrames:history.frames.length, closed});
    }
    const {peak} = await stopSampling();
    return {mode:'lifecycle', sessions, ticks, rounds, ...tuning, stateHash, platform:os.platform(),
      arch:os.arch(), steps:sessions*ticks*rounds, idleRssMiB:rounded(idle.rssMiB),
      peakRssMiB:rounded(peak.rssMiB), results};
  }, binary, tuning);
}

async function main() {
  const [sessions, ticks, rounds] = [8, 50, 3].map((fallback, i) => Number(process.argv[i+2] ?? fallback));
  const mode = process.argv[5] || 'durable';
  const modes = ['durable', 'compute', 'read', 'observe', 'mixed', 'lifecycle'];
  assert(modes.includes(mode), 'mode must be one of ' + modes.join(', '));
  const maximum = ['read', 'observe'].includes(mode) ? 5000 : 80;
  assert([sessions, ticks, rounds].every(Number.isInteger) && sessions >= 1 && sessions <= 32 &&
    ticks >= 1 && ticks <= maximum && rounds >= 1 && rounds <= 10,
    'usage: benchmark-backend.js [sessions 1–32] [iterations 1–' + maximum + '] [rounds 1–10] [mode]');
  await fs.access(binary);
  if (mode === 'lifecycle') {
    console.log(JSON.stringify(await lifecycle(sessions, ticks, rounds), null, 2));
    return;
  }
  const results = [];
  for (let round = 0; round < rounds; round++) {
    const pair = {};
    for (const engine of (round % 2 ? ['rust', 'legacy'] : ['legacy', 'rust'])) {
      pair[engine] = await run(engine, sessions, ticks, mode);
    }
    results.push(pair);
    assert.equal(pair.legacy.stateHash, pair.rust.stateHash, 'final world mismatch');
    assert.equal(pair.legacy.observationHash, pair.rust.observationHash, 'agent observation mismatch');
  }
  console.log(JSON.stringify({sessions, ticks, rounds, mode, requestsPerIteration: mode === 'mixed' ? 5 : 1, replay: mode !== 'compute', node: process.version, platform: os.platform(),
    arch: os.arch(), cpus: os.availableParallelism(), median: {
      legacy: summary(results.map(pair => pair.legacy)), rust: summary(results.map(pair => pair.rust)),
    }, results}, null, 2));
}
module.exports = {withWorld, sorted, memory, median};
if (require.main === module) main().catch(error => {console.error(error); process.exitCode = 1;});
