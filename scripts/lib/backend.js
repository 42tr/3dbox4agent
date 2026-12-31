'use strict';
// Development and backward-compatible CLI entry points. Production images
// run the executable directly and do not use this module or depend on Node.
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');

const root = path.resolve(__dirname, '../..');
function backendPath({releaseOnly=false}={}) {
  if (process.env.BOX_BACKEND_BIN) return path.resolve(process.env.BOX_BACKEND_BIN);
  const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(root, 'packages/backend/target'));
  const name = process.platform === 'win32' ? 'threebox-backend.exe' : 'threebox-backend';
  const modes = releaseOnly ? ['release'] : ['release','debug'];
  const candidates = modes.map(mode => path.join(target,mode,name)).filter(file => fs.existsSync(file));
  if (!candidates.length) throw Error('Build the Rust server with npm run build:backend or set BOX_BACKEND_BIN');
  return candidates.sort((a,b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function execBackend(service) {
  const program = backendPath();
  process.chdir(root);
  if (typeof process.execve === 'function' && process.platform !== 'win32') {
    process.execve(program, [program,service], process.env);
  }
  const child = spawn(program, [service], {stdio:'inherit'});
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => child.kill(signal));
  child.once('exit',code => { process.exitCode = code ?? 1; });
}
module.exports = {backendPath,execBackend,root};
