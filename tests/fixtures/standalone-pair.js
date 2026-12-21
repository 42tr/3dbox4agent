'use strict';
// Start two releases in turn against the same temporary volume (upgrade test)
// or a new volume per launch (benchmark). No deployment credentials or paths
// are inherited. Only pass a trusted, separately built pre-migration checkout.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const crypto = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const binary = path.resolve(process.env.BOX_BACKEND_BIN || path.join(root, 'packages/backend/target/release/threebox-backend'));

async function checkBuilds(directory) {
  assert(directory, 'Pass the path to a built legacy checkout');
  const legacy = path.resolve(directory);
  await fs.access(path.join(legacy, 'scripts/standalone.js'));
  await fs.access(path.join(legacy, 'packages/control-server/target/release/threebox-control-server'), fs.constants.X_OK);
  await fs.access(binary, fs.constants.X_OK);
  return legacy;
}

async function reservePorts() {
  const names = ['WORLD_PORT', 'SCENE_PORT', 'CONTROL_PORT', 'BOX_RUNNER_PORT', 'CONSOLE_PORT'];
  const listeners = names.map(() => net.createServer().listen(0, '127.0.0.1'));
  try {
    await Promise.all(listeners.map(listener => once(listener, 'listening')));
    return Object.fromEntries(names.map((name, i) => [name, String(listeners[i].address().port)]));
  } finally {
    await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))));
  }
}

async function withVolume(sessions, test) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(BOX_|WORLD_|SCENE_|CONSOLE_|CONTROL_|GRPC_|CARGO_TARGET_DIR$)/.test(name)));
  const password = crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString('hex');
  Object.assign(env, await reservePorts(), {
    CONSOLE_BIND: '127.0.0.1', BOX_CONSOLE_USERNAME: 'admin',
    BOX_CONSOLE_PASSWORD_HASH: 'scrypt:' + salt + ':' + crypto.scryptSync(password, salt, 64).toString('hex'),
    BOX_WORLD_WORKERS: String(sessions), RUST_LOG: 'info', NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1',
  });
  const directory = env.BOX_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), '3dbox-app-'));
  const origin = 'http://127.0.0.1:' + env.CONSOLE_PORT;
  let cookie = '';
  async function call(route, body, token, method = body ? 'POST' : 'GET', bytes = false) {
    const res = await fetch(origin + route, {method, signal:AbortSignal.timeout(30000),
      headers:{origin, 'content-type':'application/json', ...(cookie ? {cookie} : {}),
        ...(token ? {authorization:'Bearer ' + token} : {})},
      body:body ? JSON.stringify(body) : undefined});
    if (!res.ok) throw Error(route + ' HTTP ' + res.status + ' ' + (await res.text()).slice(0,120));
    if (route === '/auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    return bytes ? Buffer.from(await res.arrayBuffer()) : res.json();
  }
  const login = () => call('/auth/login', {username:'admin', password});
  const download = (route, token) => call(route, null, token, 'GET', true);
  async function serve(legacy, run) {
    const launchEnv = legacy ? {...env, PATH: path.join(legacy, 'packages/control-server/target/release') + path.delimiter + env.PATH} : env;
    const args = legacy ? [path.join(__dirname, 'reference-standalone.js')] : ['standalone'];
    const started = performance.now();
    const child = spawn(legacy ? process.execPath : binary, args,
      {cwd:legacy || root, env:launchEnv, stdio:['ignore','pipe','pipe']});
    const done = new Promise(resolve => child.once('close', resolve));
    let output = '', failure;
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', data => { output = (output + data).slice(-4096); });
    }
    child.on('error', error => { failure = error; });
    const stop = () => child.kill('SIGTERM');
    process.on('exit', stop);
    try {
      while (!output.includes('All services are ready')) {
        if (failure) throw failure;
        if (child.exitCode != null || child.signalCode || performance.now() - started > 65000) {
          throw Error('Startup failed. ' + output);
        }
        await delay(20);
      }
      const readyMs = Math.round((performance.now() - started) * 100) / 100;
      return await run({pid:child.pid, readyMs, directory, call, login, download});
    } finally {
      process.removeListener('exit', stop);
      stop();
      const deadline = setTimeout(() => child.kill('SIGKILL'), 12000).unref();
      const code = await done;
      clearTimeout(deadline);
      if (!failure && code !== 0) throw Error('Unexpected service shutdown. ' + output);
    }
  }
  try {
    return await test(serve);
  } finally {
    await fs.rm(directory, {recursive:true, force:true});
  }
}

module.exports = {checkBuilds, withVolume};
