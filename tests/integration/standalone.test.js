'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {configure} = require('../../scripts/standalone');

async function until(probe) {
  for (let i = 0; i < 100; i++) {
    if (probe()) return;
    await delay(25);
  }
  throw Error('Standalone process test timed out');
}

async function freePort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-standalone-'));
  const processes = [];
  try {
    const first = configure({}, dir);
    assert.match(first.BOX_RUNNER_OPERATOR_TOKEN, /^[a-f0-9]{64}$/);
    assert.equal(configure({}, dir).BOX_RUNNER_OPERATOR_TOKEN, first.BOX_RUNNER_OPERATOR_TOKEN);
    assert.equal(fs.statSync(path.join(dir, 'operator.token')).mode & 0o777, 0o600);
    assert.equal(configure({BOX_RUNNER_OPERATOR_TOKEN: 'explicit'}, dir).BOX_RUNNER_OPERATOR_TOKEN, 'explicit');

    const launcher = path.resolve('scripts/standalone.js');
    const service = `
      const fs = require('node:fs'), http = require('node:http');
      const [name, port] = process.argv.slice(1);
      const log = value => fs.appendFileSync(process.env.BOX_TEST_LOG, name + ':' + value + '\\n');
      const server = http.createServer((req, res) => { log('healthy'); res.end('{"ok":true}'); });
      process.on('SIGTERM', () => { log('stopped'); server.close(() => process.exit(0)); });
      server.listen(Number(port), '127.0.0.1', () => log('started'));
    `;
    async function launch(definitions, options = {}) {
      const log = path.join(dir, 'log-' + processes.length);
      fs.writeFileSync(log, '');
      const program = `require(${JSON.stringify(launcher)}).supervise(${JSON.stringify(definitions)}, process.env, ${JSON.stringify(options)}).then(code => process.exit(code));`;
      const child = spawn(process.execPath, ['-e', program], {env: {...process.env, BOX_TEST_LOG: log}, stdio: ['ignore', 'pipe', 'pipe']});
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      const done = new Promise(resolve => child.once('close', code => resolve(code)));
      processes.push({child, done});
      return {child, done, log: () => fs.readFileSync(log, 'utf8'), output: () => output};
    }
    const definition = async name => {
      const port = await freePort();
      return {name, command: [process.execPath, '-e', service, name, String(port)], url: `http://127.0.0.1:${port}/health`};
    };
    const normal = await launch([await definition('first'), await definition('second')]);
    await until(() => normal.output().includes('All services are ready'));
    assert(normal.log().indexOf('first:healthy') < normal.log().indexOf('second:started'));
    normal.child.kill('SIGTERM');
    assert.equal(await normal.done, 0, normal.output());
    assert(normal.log().includes('first:stopped'));
    assert(normal.log().includes('second:stopped'));

    const failed = await launch([await definition('survivor'),
      {name: 'failure', command: [process.execPath, '-e', 'process.exit(23)'], url: 'http://127.0.0.1:1/health'}]);
    assert.equal(await failed.done, 1, failed.output());
    assert(failed.output().includes('failure exited (23)'));
    assert(failed.log().includes('survivor:stopped'));

    const missing = await launch([{name: 'missing', command: ['/nonexistent-3dbox-binary'], url: 'http://127.0.0.1:1/health'}]);
    assert.equal(await missing.done, 1, missing.output());
    assert(missing.output().includes('ENOENT'));

    const timeout = await launch([{name: 'unready', command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'], url: 'http://127.0.0.1:1/health'}], {startupMs: 100, shutdownMs: 100});
    assert.equal(await timeout.done, 1, timeout.output());
    assert(timeout.output().includes('startup timed out'));
    console.log('standalone: persistent credentials, readiness ordering, signal shutdown, service failure and startup timeout passed');
  } finally {
    for (const {child, done} of processes) {
      if (child.exitCode === null) child.kill('SIGTERM');
      await done;
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
