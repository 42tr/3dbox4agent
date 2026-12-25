'use strict';
// The deployment binary is the authority. The external SDKs, editor and replay
// parser stay independent, so a matching server/client bug cannot hide a drift.
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {annotateFailure} = require('../scripts/run-tests');
const root = path.resolve(__dirname, '..');
const target = path.resolve(process.env.CARGO_TARGET_DIR || path.join(root, 'packages/backend/target'));
const file = process.platform === 'win32' ? 'threebox-backend.exe' : 'threebox-backend';
const browser = process.argv.includes('--browser');
const binary = process.env.BOX_BACKEND_BIN || path.join(target, browser ? 'release' : 'debug', file);
fs.accessSync(binary, fs.constants.X_OK);
const env = {...process.env, BOX_BACKEND_BIN: path.resolve(binary)};
const contracts = [
  'backend-upgrade', 'server-bind', 'device-capabilities', 'primitive-task', 'scene-geometry', 'scene-geometry-sdk',
  'operating-power-server', 'surface-server', 'integration/equipment-commands',
  'catalog-server', 'scene-service',
  'drone-course-server', 'drone-scene-server', 'drone-library', 'drone-leaderboard',
  'drone-scoring', 'drone-replay', 'drone-extensions',
  'grpc-integration', 'grpc-stream', 'grpc-event-history', 'grpc-multiprocess',
  'runner-token-reload', 'integration/control-server', 'integration/runner', 'integration/standalone',
];
const errors = [];
const scripts = browser ? [
  'tests/scene-release-run.test.js',
  'tests/task-scenes-ui.test.js',
  'tests/drone-hall-ui.test.js',
  'tests/photo-modeling-ui.test.js',
  'tests/integration/transport-browser.test.cjs',
  'tests/integration/leaderboard-browser.test.cjs',
  'tests/integration/task-runs-browser.test.cjs',
] : ['scripts/sync-backend-catalog.js',...contracts.map(name => 'tests/'+name+'.test.js')];
for (const script of scripts) {
  console.log('Running ' + script);
  const child = spawnSync(process.execPath,[script],{cwd:root,env,stdio:'inherit'});
  if (child.status !== 0) {
    annotateFailure(script);
    if (child.error) throw child.error;
    errors.push(script);
  }
}
assert.deepEqual(errors,[], 'Failing Rust contracts ' + errors.join(', '));
console.log('All ' + scripts.length + ' Rust service contract checks passed.');
