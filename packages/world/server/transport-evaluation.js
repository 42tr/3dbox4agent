'use strict';

const {isDeepStrictEqual} = require('node:util');
const Engine = require('../src/world-core');
const Nav = require('../src/navigation');
const original = require('../experiments/transport-interruption-v1.json');
const multi = require('../experiments/transport-interruption-v2.json');

function reject(code) {
  throw Object.assign(Error(code), {status: 400});
}

// Only endpoints are editable. Keep the equipment, evidence chain and map identical
// to the embedded park, including for direct World session requests.
function validateRoute(scene) {
  const expected = Engine.getScene(multi.scene_id);
  const {warehouse, site} = scene?.resource || {};
  const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  if (!point(warehouse) || !point(site) || Math.hypot(site[0]-warehouse[0], site[1]-warehouse[1]) < 8)
    reject('invalid_transport_route');
  expected.resource = {warehouse, site};
  for (const task of expected.tasks) if (task.id !== 'inspect') task.target = site;
  if (!isDeepStrictEqual(scene.agents, expected.agents)) reject('invalid_transport_devices');
  if (!isDeepStrictEqual(scene.tasks, expected.tasks)) reject('invalid_transport_tasks');
  if (!isDeepStrictEqual(scene, expected)) reject('invalid_transport_template');
  const plan = (from, to) => Nav.plan(from, to, scene.obstacles, [], 'distance', null, scene.worldSize);
  if (!plan(warehouse, site)) reject('transport_route_blocked');
  for (const role of ['vehicle', 'robot']) {
    const area = scene.agents.find(a => a.role === role).spawnArea;
    if (!plan([area.x + area.w/2, area.y + area.h/2], role === 'vehicle' ? warehouse : site))
      reject('transport_route_blocked');
  }
}

function validateExperiment(input, scene) {
  const seed = input.seed ?? 42;
  const legacy = input.experimentId === original.id;
  if (legacy ? (input.scene !== undefined || seed !== original.seed)
      : (input.experimentId !== multi.id || !multi.seeds.includes(seed))) reject('invalid_experiment_config');
  if (scene.id !== original.scene_id || (input.physicsMode ?? 'kinematic') !== original.physics_mode ||
      (input.policy ?? 'nearest') !== 'nearest' || (input.linkProfile ?? 'default') !== 'default' ||
      input.sensorMode === 'rapier' ||
      !((input.dispatchMode === 'external' && input.executionMode === 'agent') ||
        (legacy && (input.dispatchMode ?? 'rule') === 'rule' && (input.executionMode ?? 'auto') === 'auto')))
    reject('invalid_experiment_config');
  if (input.scene !== undefined) validateRoute(scene);
}

function intervene(world, id) {
  const preset = id === original.id ? original : multi;
  if (world.tick !== preset.fault_tick || world.done) return;
  // On other seeds the nearest vehicle changes. Never count an idle vehicle
  // failure as a delivery interruption if an Agent has not dispatched yet.
  const agentId = preset.agent_id ?? world.tasks.find(t => t.id === preset.task_id && t.status === 'active')?.assignee;
  if (!agentId) return;
  const result = Engine.injectFault(world, {agentId});
  if (!result.ok && result.reason !== 'agent_unavailable') throw Error(result.reason);
}
module.exports = {validateRoute, validateExperiment, intervene};
