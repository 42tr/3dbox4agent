'use strict';
// Exercise the complete shipping image under a hard cgroup limit. The HTTP
// client runs on the host. Docker removes the isolated anonymous data volume
// with the container. Never reuse a project container, host port or login.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {hashPassword} = require('../packages/console/server/console-auth');
const {validateArchive} = require('../src/replay');
const {sorted} = require('./benchmark-backend');

const docker = (...args) => execFileSync('docker', args, {
  timeout:30000, encoding:'utf8', stdio:['ignore','pipe','pipe'],
}).trim();
const digest = value => createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
const mib = bytes => Math.round(Number(bytes) / 1048576 * 100) / 100;

async function until(check, timeout) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(150);
  } while (Date.now() < end);
  throw Error('Capacity check timed out');
}

async function check(image, memoryMiB) {
  const password = randomUUID();
  const name = 'threebox-capacity-' + randomUUID();
  const limit = memoryMiB + 'm';
  const passwordHash = await hashPassword(password);
  const id = docker('run','-d','--pull=never','--name',name,
    '--cpus=1.5','--memory='+limit,'--memory-swap='+limit,'--pids-limit=128',
    '--read-only','--tmpfs','/tmp:rw,size=32m,mode=1777','--cap-drop=ALL',
    '--security-opt=no-new-privileges','-p','127.0.0.1::8787','-v','/var/lib/3dbox',
    '-e','BOX_CONSOLE_USERNAME=admin','-e','BOX_CONSOLE_PASSWORD_HASH='+passwordHash,image);
  const state = () => JSON.parse(docker('inspect','--format','{{json .State}}',id));
  const cgroup = key => docker('exec',id,'cat','/sys/fs/cgroup/'+key);
  try {
    await until(() => {
      const s = state();
      assert(s.Running, 'Application exited during startup');
      return s.Health?.Status === 'healthy';
    }, 90000);
    const base = 'http://' + docker('port',id,'8787/tcp');
    const [quota, period] = cgroup('cpu.max').split(' ').map(Number);
    const cpus = quota / period;
    assert.equal(cpus, 1.5);
    assert.equal(mib(cgroup('memory.max')), memoryMiB);
    assert.equal(Number(cgroup('memory.swap.max')), 0);
    assert.equal(docker('exec',id,'readlink','/proc/1/exe'), '/usr/local/bin/threebox-backend');
    let cookie;
    async function call(route, body, token, method = body ? 'POST' : 'GET') {
      const response = await fetch(base + route, {
        method, headers:{origin:base, 'content-type':'application/json', ...(cookie ? {cookie} : {}),
          ...(token ? {authorization:'Bearer '+token} : {})},
        body:body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error(route + ' HTTP ' + response.status + ' ' + (await response.text()).slice(0,120));
      if (route === '/auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
      return response.json();
    }
    const page = await fetch(base, {signal:AbortSignal.timeout(30000)});
    assert(page.ok);
    await page.arrayBuffer();
    await call('/auth/login', {username:'admin', password});
    await call('/scene-api/v1/scenes');
    const server = await call('/health');
    assert(server.runtime.eventJournalEnabled && server.runtime.replayJournalEnabled);
    assert.equal(server.runtime.backend, 'rust');
    assert.equal(server.worldProcesses.active, 0);
    const sessions = '/control/sessions';
    const runs = '/console-api/runners/v1/runs';
    const worlds = await Promise.all(Array.from({length:8}, (_,i) => call(sessions, {
      sceneId:'industrial-park-v2', seed:42+i, physicsMode:'kinematic', policy:'nearest', dispatchMode:'rule',
    })));
    const routes = await Promise.all(Array.from({length:4}, async (_,i) => {
      const job = await call(runs, {runnerId:'builtin',requestId:randomUUID(),config:{
        sceneId:'industrial-park-v1',seed:42+i,physics:'kinematic',fault:'none',
        coordinators:2,strategy:'planner',maxTicks:500,timeoutSeconds:180,
      }});
      return runs+'/'+job.runId;
    }));
    async function jobs() {
      const records = await Promise.all(routes.map(route => call(route)));
      for (const job of records) {
        assert(['starting','running','queued','stopping','completed'].includes(job.status), job.status+' '+job.reason);
      }
      return records;
    }
    await until(async () => (await jobs()).every(r => r.status === 'running'), 30000);
    const overlap = (await call('/health')).worldProcesses.active;
    assert.equal(overlap, 12);
    await Promise.all(worlds.map(async w => {
      for (let tick=1; tick<=81; tick++) {
        const next = await call(sessions+'/'+w.sessionId+'/step',{count:1},w.adminToken);
        assert.equal(next.executed, 1);
        assert.equal(next.world.tick, tick);
        w.world = next.world;
      }
    }));
    await until(async () => (await jobs()).every(r => r.status === 'completed' && r.hasReplay), 190000);
    const outcomes = [];
    for (const route of routes) {
      const archive = await call(route+'/report');
      validateArchive(archive);
      const last = archive.frames.at(-1);
      assert(last.done && !last.failed);
      assert.equal(archive.metrics.completed, archive.metrics.total);
      outcomes.push({seed:last.seed, tick:last.tick, completed:archive.metrics.completed,
        tasks:last.tasks.map(t => [t.id,t.status,t.assignee])});
    }
    await Promise.all(worlds.map(w => call(sessions+'/'+w.sessionId,null,w.adminToken,'DELETE')));
    await until(async () => (await call('/health')).worldProcesses.active === 0, 15000);
    const processStatus = docker('exec',id,'cat','/proc/1/status');
    const peakRssMiB = mib(Number(/VmHWM:\s+(\d+) kB/.exec(processStatus)[1]) * 1024);
    const cgroupPeakMiB = mib(cgroup('memory.peak'));
    const events = Object.fromEntries(cgroup('memory.events').split('\n').map(line => {
      const [key, value] = line.split(' ');
      return [key, Number(value)];
    }));
    assert.equal(events.oom,0);
    assert.equal(events.oom_kill,0);
    docker('stop','--time','12',id);
    assert.equal(state().ExitCode,0);
    return {cpus, memoryMiB, swapMiB:0, historyBytes:server.scheduler.historyBytesPerSession,
      parallelism:server.scheduler.parallelism, sessions:worlds.length, steps:worlds.length*81,
      concurrentJobs:outcomes.length, overlap, afterClose:0, peakRssMiB, cgroupPeakMiB, events,
      completedTicks:outcomes.map(o => o.tick), outcomeHash:digest(outcomes), worldHash:digest(worlds.map(w => w.world))};
  } finally {
    docker('rm','--force','--volumes',id);
  }
}

async function main() {
  const [image, memory='384', count='1'] = process.argv.slice(2);
  const memoryMiB = Number(memory), rounds = Number(count);
  assert(image && !image.startsWith('-') && Number.isInteger(rounds) && rounds >= 1 && rounds <= 10
    && Number.isInteger(memoryMiB) && memoryMiB >= 128 && memoryMiB <= 4096,
    'usage: check-backend-capacity.js BUILT_STANDALONE_IMAGE [memoryMiB] [rounds]');
  const results = [];
  for (let i=0; i<rounds; i++) {
    const sample = await check(image, memoryMiB);
    if (results.length) {
      assert.equal(sample.worldHash, results[0].worldHash);
      assert.equal(sample.outcomeHash, results[0].outcomeHash);
    }
    results.push(sample);
    console.error('Passed capacity round',i+1,JSON.stringify(sample));
  }
  console.log(JSON.stringify({rounds,results},null,2));
}
main().catch(error => {console.error(error.message);process.exitCode=1;});
