'use strict';
// Reuse the same black-box HTTP contract tests against the Rust deployment
// and the reference implementation. Never point a test at a running service.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {spawn} = require('node:child_process');

function native(service, settings) {
  let child, port, directory, stopped;
  const stop = () => child?.kill('SIGTERM');
  const server = new EventEmitter();
  async function open(preferred, host) {
    if (host !== '127.0.0.1') throw Error('Tests require loopback');
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'threebox-contract-'));
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !/^(BOX_|CONSOLE_|CONTROL_|SCENE_|WORLD_|GRPC_)/.test(name)));
    Object.assign(env, {BOX_DATA_DIR: directory, BOX_CONSOLE_DATA_DIR: directory,
      BOX_SCENE_DATA_DIR: directory, BOX_TRAINING_DATA_DIR: path.join(directory, 'training'),
      [service.toUpperCase() + '_PORT']: preferred || 0, NO_COLOR: '1', RUST_LOG: 'info'});
    if (service === 'control') env.CONTROL_BIND = '127.0.0.1:' + (preferred || 0);
    for (const [key, value] of Object.entries(settings)) if (value != null) env[key] = value;
    child = spawn(process.env.BOX_BACKEND_BIN, [service], {env, stdio: ['ignore','ignore','pipe']});
    process.on('exit', stop);
    stopped = new Promise(resolve => child.once('close', resolve));
    let output = '';
    try {
      // Let Rust hold the port from bind to shutdown. A probe-and-release
      // sequence would race concurrent test suites on the same host.
      port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Startup timeout '+output)), 15000);
        child.once('error', error => {clearTimeout(timer); reject(error);});
        child.once('exit', () => {clearTimeout(timer); reject(Error(service+' exited '+output));});
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', text => {
          output = (output+text).slice(-3000);
          const match = /\b(?:addr|address)=127\.0\.0\.1:(\d+)/.exec(output);
          if (match) {clearTimeout(timer); resolve(Number(match[1]));}
        });
      });
      const probe = service === 'console' ? '/auth/session' : '/health';
      const response = await fetch('http://127.0.0.1:' + port + probe, {signal:AbortSignal.timeout(5000)});
      await response.arrayBuffer();
      if (!response.ok && !(service === 'console' && response.status === 401)) {
        throw Error(service+' readiness failed '+response.status);
      }
      server.listening = true;
      server.emit('listening');
    } catch (error) {
      await server.close();
      throw error;
    }
  }
  return Object.assign(server, {
    listening: false,
    address: () => ({port,address:'127.0.0.1',family:'IPv4'}),
    closeAllConnections() {},
    listen(preferred, host, callback) {
      if (callback) server.once('listening',callback);
      open(preferred,host).catch(error => server.emit('error',error));
      return server;
    },
    async close(callback) {
      server.listening = false;
      stop();
      const deadline = setTimeout(() => child?.kill('SIGKILL'), 5000).unref();
      await stopped;
      clearTimeout(deadline);
      process.removeListener('exit', stop);
      if (directory) fs.rmSync(directory, {recursive:true, force:true});
      server.emit('close');
      callback?.();
    },
  });
}

const opts = {
  world: o => ({BOX_ALLOWED_HOSTS:process.env.BOX_ALLOWED_HOSTS, BOX_CONTROL_URL:o.controlUrl,
    BOX_WORLD_API_ONLY:process.env.BOX_WORLD_API_ONLY,
    BOX_EVENT_JOURNAL_DIR:o.journalDir, BOX_REPLAY_JOURNAL:o.replayJournal ? '1' : '0',
    BOX_WORLD_WORKERS:o.maxSessions, BOX_CATALOG_PATH:o.catalogPath, BOX_HISTORY_BYTES:o.maxHistoryBytes,
    BOX_SESSION_TTL_MS:o.sessionTtlMs, BOX_JOURNAL_RETENTION_MS:o.journalRetentionMs,
    BOX_TRAINING_DATA_DIR:o.trainingDataDir, BOX_RUNNER_OPERATOR_TOKEN:o.trainingOperatorToken}),
  scene: o => ({BOX_SCENE_DATA_DIR:o.dataDir, BOX_SCENE_TOKEN:o.token}),
  console: o => ({BOX_PHOTO_MODEL_URL:o.photoUrl, BOX_PHOTO_MODEL:o.photoModel, BOX_PHOTO_MODEL_KEY:o.photoKey,
    BOX_WORLD_URL:o.worldUrl, BOX_CONTROL_URL:o.controlUrl, BOX_SCENE_URL:o.sceneUrl,
    BOX_SCENE_TOKEN:o.sceneToken, BOX_CONSOLE_HTML:o.htmlPath, BOX_DEPLOYMENT_INFO:o.deploymentInfoPath,
    BOX_CONSOLE_USERNAME:o.auth?.username, BOX_CONSOLE_PASSWORD_HASH:o.auth?.passwordHash,
    BOX_RUNNER_OPERATOR_TOKEN:o.auth?.operatorToken, BOX_CONSOLE_DATA_DIR:o.auth?.dataDir}),
};

function server(name, modulePath, key) {
  return options => process.env.BOX_BACKEND_BIN
    ? native(name, opts[name](options || {}))
    : require(modulePath)[key](options);
}
module.exports = {
  createServer: server('world', '../server/world-server', 'createServer'),
  createControlServer: o => native('control', {WORLD_URL:'http://127.0.0.1:0',
    BOX_RUNNER_OPERATOR_TOKEN:o.operator, BOX_CONTROL_DATA_DIR:o.dataDir, BOX_RUNNER_DATA_DIR:o.dataDir}),
  createSceneServer: server('scene', '../packages/scene-service/src/server', 'createSceneServer'),
  createConsoleServer: server('console', '../packages/console/server/console-server', 'createConsoleServer'),
};

// Keep the editor's course compiler, replay reader and SDK as independent
// clients for both the reference server and the Rust binary.
module.exports.training = options => {
  if (process.env.BOX_BACKEND_BIN) {
    const server = native('world', {BOX_TRAINING_DATA_DIR: options.courseDataDir,
      BOX_RUNNER_OPERATOR_TOKEN: options.operatorToken, BOX_WORLD_WORKERS: options.maxSessions});
    return {server,service:{close() {}}};
  }
  const {createTrainingService} = require('../packages/world/server/drone-training-service');
  const service = createTrainingService(options);
  const server = require('node:http').createServer(async (req,res) => {
    if (!await service.handle(req,res,new URL(req.url,'http://localhost'))) {
      res.writeHead(404);
      res.end('{}');
    }
  });
  return {service,server};
};
