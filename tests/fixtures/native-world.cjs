'use strict';
// Preload only in black-box API tests. The reference supervisor keeps its own
// in-process factory, including its fault-injection and worker lifecycle tests.
const fs = require('node:fs');
const path = require('node:path');
const target = path.resolve(process.env.CARGO_TARGET_DIR || 'packages/backend/target');
const binary = process.platform === 'win32' ? 'threebox-backend.exe' : 'threebox-backend';
process.env.BOX_BACKEND_BIN = path.resolve(process.env.BOX_BACKEND_BIN || path.join(target, 'release', binary));
fs.accessSync(process.env.BOX_BACKEND_BIN, fs.constants.X_OK);
const {createServer} = require('../service-fixtures');
const entry = require('../../packages/world/server/world-server');
let count = 0;
entry.createServer = (...args) => {
  count++;
  return createServer(...args);
};
process.once('exit', code => {
  if (!code && !count) {
    console.error('Test never started a native World service');
    process.exitCode = 1;
  }
});
