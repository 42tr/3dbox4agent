'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');

function configure(environment = process.env, dataDir = '/var/lib/3dbox') {
  for (const name of ['', 'world', 'control', 'console', 'scene', 'runner-auth']) {
    fs.mkdirSync(path.join(dataDir, name), {recursive: true, mode: 0o700});
  }
  let operatorToken = environment.BOX_RUNNER_OPERATOR_TOKEN;
  if (!operatorToken) {
    const tokenFile = path.join(dataDir, 'operator.token');
    try {
      fs.writeFileSync(tokenFile, randomBytes(32).toString('hex'), {flag: 'wx', mode: 0o600});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    operatorToken = fs.readFileSync(tokenFile, 'utf8').trim();
    if (operatorToken.length < 32) throw Error('Invalid saved operator token');
  }
  return {...environment,
    WORLD_BIND: '127.0.0.1', WORLD_PORT: '8786', WORLD_URL: 'http://127.0.0.1:8786',
    BOX_WORLD_URL: 'http://127.0.0.1:8786', BOX_WORLD_API_ONLY: '1',
    CONTROL_BIND: '127.0.0.1:8789', BOX_CONTROL_URL: 'http://127.0.0.1:8789',
    SCENE_BIND: '127.0.0.1', SCENE_PORT: '8791', BOX_SCENE_URL: 'http://127.0.0.1:8791',
    BOX_RUNNER_BIND: '127.0.0.1', BOX_RUNNER_PORT: '8790', BOX_RUNNER_ID: 'builtin',
    CONSOLE_BIND: environment.CONSOLE_BIND || '0.0.0.0', CONSOLE_PORT: environment.CONSOLE_PORT || '8787',
    BOX_RUNNER_OPERATOR_TOKEN: operatorToken,
    BOX_RUNNER_DATA_DIR: path.join(dataDir, 'control'), BOX_CONTROL_DATA_DIR: path.join(dataDir, 'control'),
    BOX_CONSOLE_DATA_DIR: path.join(dataDir, 'console'), BOX_SCENE_DATA_DIR: path.join(dataDir, 'scene'),
    BOX_RUNNER_BOOTSTRAP_FILE: path.join(dataDir, 'runner-auth/builtin.token'),
    BOX_RUNNER_TOKEN: '', BOX_RUNNER_TOKEN_FILE: path.join(dataDir, 'runner-auth/builtin.token'),
    BOX_TRAINING_DATA_DIR: path.join(dataDir, 'world/training'),
    BOX_EVENT_JOURNAL_DIR: path.join(dataDir, 'world/event-journals'), BOX_REPLAY_JOURNAL: '1',
  };
}

function services(environment = process.env) {
  return [
    {name: 'world', command: ['node', 'packages/world/server/world-supervisor.js'], url: 'http://127.0.0.1:8786/health'},
    {name: 'scene', command: ['node', 'packages/scene-service/src/server.js'], url: 'http://127.0.0.1:8791/health'},
    {name: 'control', command: ['threebox-control-server'], url: 'http://127.0.0.1:8789/world/health'},
    {name: 'runner', command: ['python3', 'packages/agent/python/runner_web.py'], url: 'http://127.0.0.1:8790/health'},
    {name: 'console', command: ['node', 'packages/console/server/console-server.js'], url: `http://127.0.0.1:${environment.CONSOLE_PORT || 8787}/health`},
  ];
}

async function healthy(url) {
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(2000)});
    return response.ok && (await response.json()).ok === true;
  } catch {
    return false;
  }
}

async function supervise(definitions, environment, {startupMs = 60000, shutdownMs = 7000} = {}) {
  const children = [];
  let stopping = false, finish;
  const finished = new Promise(resolve => { finish = resolve; });
  function signalGroup(child, signal) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') console.error(error.message); }
  }
  async function stop(code) {
    if (stopping) return;
    stopping = true;
    for (const {child} of children) signalGroup(child, 'SIGTERM');
    const deadline = new AbortController();
    await Promise.race([
      Promise.all(children.map(entry => entry.closed)),
      delay(shutdownMs, undefined, {signal: deadline.signal}).catch(() => {}),
    ]);
    deadline.abort();
    // Also terminate descendants left behind by an exited service.
    for (const {child} of children) signalGroup(child, 'SIGKILL');
    await Promise.all(children.map(entry => entry.closed));
    finish(code);
  }
  const onSignal = () => { void stop(0); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    for (const service of definitions) {
      if (stopping) break;
      console.log(`[standalone] Starting ${service.name}`);
      const [command, ...args] = service.command;
      const child = spawn(command, args, {env: environment, stdio: 'inherit', detached: true});
      const closed = new Promise(resolve => child.once('close', resolve));
      children.push({child, closed});
      child.once('error', error => {
        console.error(`[standalone] ${service.name}: ${error.message}`);
        void stop(1);
      });
      child.once('exit', (code, signal) => {
        if (!stopping) {
          console.error(`[standalone] ${service.name} exited (${signal || code})`);
          void stop(1);
        }
      });
      const end = Date.now() + startupMs;
      while (!stopping && !await healthy(service.url)) {
        if (Date.now() >= end) throw Error(`${service.name} startup timed out`);
        await delay(100);
      }
    }
    if (!stopping) console.log('[standalone] All services are ready');
  } catch (error) {
    console.error(`[standalone] ${error.message}`);
    void stop(1);
  }
  const code = await finished;
  process.removeListener('SIGTERM', onSignal);
  process.removeListener('SIGINT', onSignal);
  return code;
}

if (require.main === module) {
  const main = async () => {
    if (process.argv.includes('--healthcheck')) {
      return (await Promise.all(services().map(service => healthy(service.url)))).every(Boolean) ? 0 : 1;
    }
    return supervise(services(), configure());
  };
  main().then(code => process.exit(code)).catch(error => { console.error(error.message); process.exit(1); });
}

module.exports = {configure, services, healthy, supervise};
