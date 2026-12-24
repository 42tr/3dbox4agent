'use strict';

// Exercise the shipping binary, including the public proxy. All listeners and
// files are private to this test, even on machines with a local installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const {once} = require('node:events');
const {spawn, execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const WebSocket = require('ws');
const {decode} = require('../../packages/world/src/stream-protobuf');
const {validateArchive} = require('../../src/replay');

const binary = process.env.BOX_BACKEND_BIN || path.resolve('packages/backend/target/debug/threebox-backend');
async function reserve() {
  const names = ['WORLD_PORT', 'SCENE_PORT', 'CONTROL_PORT', 'BOX_RUNNER_PORT', 'CONSOLE_PORT'];
  const listeners = names.map(() => net.createServer().listen(0, '127.0.0.1'));
  await Promise.all(listeners.map(listener => once(listener, 'listening')));
  const ports = Object.fromEntries(names.map((name, i) => [name, listeners[i].address().port]));
  await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))));
  return ports;
}
async function until(probe, ms = 30000) {
  const deadline = Date.now() + ms;
  do {
    const r = await probe();
    if (r) return r;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for standalone');
}

async function run(dir) {
  const password = 'test-password-' + crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString('hex');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(WORLD_|BOX_|CONTROL_|SCENE_|CONSOLE_|GRPC_)/.test(key)));
  Object.assign(env, await reserve(), {
    BOX_DATA_DIR:dir, BOX_CONSOLE_USERNAME:'admin', BOX_WORLD_WORKERS:'1', BOX_WORLD_PARALLELISM:'2',
    BOX_CONSOLE_PASSWORD_HASH:'scrypt:' + salt + ':' + crypto.scryptSync(password, salt, 64).toString('hex'),
    RUST_LOG:'info',
  });
  const origin = 'http://127.0.0.1:' + env.CONSOLE_PORT;
  const operator = path.join(dir,'operator.token');
  let processUnderTest;
  async function launch(overrides = {}) {
    const child = spawn(binary,['standalone'],{env:{...env,...overrides},stdio:['ignore','pipe','pipe']});
    processUnderTest = child;
    let output = '';
    for (const stream of [child.stdout,child.stderr]) stream.on('data', data => {output += data;});
    const done = once(child, 'close');
    const stop = async () => {
      if (child.exitCode === null) child.kill('SIGTERM');
      const deadline = setTimeout(() => child.kill('SIGKILL'), 12000).unref();
      const [code] = await done;
      clearTimeout(deadline);
      return code;
    };
    return {child, done, stop, output:() => output};
  }
  async function start() {
    const server = await launch();
    await until(() => {
      assert.equal(server.child.exitCode,null,server.output());
      return server.output().includes('All services are ready');
    });
    execFileSync(binary,['healthcheck'],{env,timeout:10000});
    return server;
  }
  let cookie;
  async function request(route, body, options = {}) {
    const response = await fetch(origin + route, {
      method:options.method || (body ? 'POST' : 'GET'),
      headers:{origin,'content-type':'application/json',...(cookie ? {cookie} : {}),...options.headers},
      body:body && JSON.stringify(body), signal:AbortSignal.timeout(30000),
    });
    const data = await response.text();
    assert.equal(response.status,options.status || 200,route + ' ' + data.slice(0,300));
    if (route === '/auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
    if (response.headers.get('content-type')?.includes('application/json')) return JSON.parse(data);
    return data;
  }
  try {
    // An invalid listener configuration must not mutate the data directory.
    const failed = await launch({CONSOLE_PORT:env.CONTROL_PORT});
    assert.equal((await failed.done)[0],1,failed.output());
    assert.match(failed.output(),/bind console/);
    assert.deepEqual(fs.readdirSync(dir),[]);
    const first = await start();
    const secret = fs.readFileSync(operator,'utf8').trim();
    assert.match(secret,/^[a-f0-9]{64}$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(operator).mode & 0o777,0o600);
    const health = await request('/health');
    assert.equal(health.runtime.backend,'rust');
    assert.equal(health.scheduler.parallelism,2);
    assert.equal(health.worldProcesses.limit,1);
    assert.equal((await request('/control/world/health')).runtime.instanceId,health.runtime.instanceId);
    assert.match(await request('/'),/<html/i);
    assert.match(await request('/login'),/<form/i);
    await request('/deployment.json');
    await request('/console-api/runners/v1/runners',null,{status:401});
    const accessPath='/console-api/evaluations/v1/access';
    await request(accessPath,null,{status:401});
    await request('/auth/login',{username:'admin',password});
    assert.equal((await request('/auth/session')).authenticated,true);
    assert.deepEqual(await request(accessPath),{publish:false,claim:false,reports:false});
    const enabled={publish:true,claim:false,reports:true};
    assert.deepEqual(await request(accessPath,enabled),enabled);
    assert.deepEqual((await request('/console-api/evaluations/v1/releases')).releases,[]);
    await request('/console-api/sessions',{}, {status:404});
    const registry = await request('/console-api/runners/v1/runners');
    const builtin = registry.runners.find(r => r.runnerId === 'builtin');
    assert.equal(builtin.capabilities.concurrency,1);
    await request('/scene-api/v1/scenes');
    const session = await request('/sessions',{}, {status:201});
    // Browser, SDK and loopback Control routes share one World.
    // A logged-in browser still needs a session or device credential.
    const sessionPath = '/sessions/' + session.sessionId;
    const admin = {headers:{authorization:'Bearer ' + session.adminToken}};
    const device = session.world.agents[0].id;
    const credentials = await request(sessionPath+'/agents/'+device+'/credentials',{}, {...admin,status:201});
    const scoped = {headers:{authorization:'Bearer ' + credentials.agentToken}};
    await request(sessionPath,null,{status:401});
    await request(sessionPath,null,{...scoped,status:403});
    const view = sessionPath+'/observations/'+device+'?include=device';
    const observed = await request(view,null,scoped);
    assert.equal(observed.device.profile.id,device);
    assert.deepEqual(await request('/control'+view,null,scoped),observed);
    assert.deepEqual(await request('/control'+sessionPath,null,admin),await request(sessionPath,null,admin));
    const control = 'http://127.0.0.1:' + env.CONTROL_PORT;
    const viaHttp = await fetch(control+view,{...scoped,signal:AbortSignal.timeout(5000)});
    assert.equal(viaHttp.status,200);
    assert.deepEqual(await viaHttp.json(),observed);
    const rotation = await fetch(control+sessionPath+'/agents/'+device+'/credentials',{
      method:'POST',headers:{...admin.headers,'content-type':'application/json'},
      body:'{}',signal:AbortSignal.timeout(5000),
    });
    assert.equal(rotation.status,201);
    await rotation.arrayBuffer();
    await request(view,null,{...scoped,status:401});
    await request('/control'+view,null,{...scoped,status:401});
    const socket = new WebSocket(origin.replace('http','ws') + '/stream',{origin});
    try {
      await once(socket,'open',{signal:AbortSignal.timeout(5000)});
      socket.send(JSON.stringify({type:'subscribe',sessionId:session.sessionId,token:session.adminToken,
        afterRevision:0,encoding:'protobuf-v2'}));
      const [bytes] = await once(socket,'message',{signal:AbortSignal.timeout(5000)});
      assert.equal(decode(bytes).type,'ready');
    } finally {
      socket.terminate();
    }
    const runs = '/console-api/runners/v1/runs';
    const config = {sceneId:'industrial-park-v1',seed:42,physics:'kinematic',fault:'none',
      coordinators:2,strategy:'planner',maxTicks:500,timeoutSeconds:180};
    async function submit(overrides = {}) {
      const job = await request(runs,{runnerId:'builtin',requestId:crypto.randomUUID(),
        config:{...config,...overrides}},{status:202});
      return runs + '/' + job.runId;
    }
    // Keep the only World slot occupied while Runner has a lease. Admission
    // retries must still respect cancellation, timeout, and the claim limit.
    const blocked = await submit();
    await until(async () => (await request(blocked)).status === 'starting');
    const expires = await submit({timeoutSeconds:2});
    await delay(350);
    assert.equal((await request(blocked)).status,'starting');
    assert.equal((await request(expires)).status,'queued');
    await request(blocked+'/cancel',{});
    await until(async () => (await request(blocked)).status === 'cancelled');
    await until(async () => (await request(expires)).status === 'timeout');
    assert.equal((await request(expires)).reason,'wall_timeout');
    const jobPath = await submit();
    await until(async () => (await request(jobPath)).status === 'starting');
    await delay(350);
    assert.equal((await request(jobPath)).status,'starting');
    assert.equal((await request('/health')).worldProcesses.active,1);
    await request('/sessions/' + session.sessionId,null,{method:'DELETE',headers:{authorization:'Bearer ' + session.adminToken}});

    const final = await until(async () => {
      const state = await request(jobPath);
      return !['queued','starting','running','stopping'].includes(state.status) && state;
    },195000);
    assert.equal(final.status,'completed',final.reason);
    assert.equal(final.hasReplay,true,final.replayError);
    validateArchive(await request(jobPath + '/report'));
    assert.equal(await first.stop(),0,first.output());

    // Reuse all five ports and both saved credentials across a real restart.
    const second = await start();
    assert.equal(fs.readFileSync(operator,'utf8').trim(),secret);
    assert.equal((await request('/auth/session')).authenticated,true);
    assert.deepEqual(await request(accessPath),enabled);
    validateArchive(await request(jobPath + '/report'));
    await request('/auth/logout',{});
    await request(jobPath,null,{status:401});
    await request(accessPath,null,{status:401});
    assert.equal(await second.stop(),0,second.output());
    console.log('standalone: Rust startup, login, scene, WebSocket, runner, archive, restart and shutdown passed');
  } finally {
    if (processUnderTest?.exitCode === null && processUnderTest.signalCode === null) {
      processUnderTest.kill('SIGKILL');
      await once(processUnderTest,'close');
    }
  }
}
(async () => {
  if (!process.env.BOX_BACKEND_BIN) execFileSync('cargo',['build','--locked','--manifest-path','packages/backend/Cargo.toml'],{stdio:'inherit'});
  if (!fs.existsSync('packages/console/dist/index.html')) execFileSync('npm',['run','build'],{stdio:'inherit'});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'box-standalone-'));
  try {await run(dir);}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
})().catch(error => {console.error(error);process.exitCode = 1;});
