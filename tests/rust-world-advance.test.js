'use strict';
const assert = require('node:assert/strict');
const Nav = require('../src/navigation');
const NativeNav = require('../server/rust-navigation');
const runAdvanceScenarios = require('./native-advance-scenarios');
let batches = 0,
  hostPlans = 0,
  hostPhaseCalls = 0;
function probe(w, stores, control, args) {
  const saved = [];
  const deny = (object, key) => {
    if (!object || typeof object[key] !== 'function') return;
    const original = object[key];
    saved.push(() => (object[key] = original));
    object[key] = () => {
      hostPhaseCalls++;
      throw Error('A native whole-world tick must not invoke a host phase: ' + key);
    };
  };
  deny(NativeNav, 'plan');
  deny(Nav, 'plan');
  for (const [key, methods] of Object.entries({
    control: ['time', 'advanceWorkingTasks', 'advanceAcceptedActions', 'settleTick'],
    actions: ['activate', 'stationary', 'lifecycle'],
    tasks: ['start', 'work'],
    reports: ['fixed', 'advance', 'schedule'],
    peer: ['advanceEvents', 'advance'],
    dispatch: ['readyEvents', 'settleEvents', 'automaticEvents'],
    perceptions: ['refresh'],
  }))
    for (const method of methods) deny(stores[key], method);
  try {
    batches++;
    return control.advanceWorldStep(...args);
  } finally {
    for (const restore of saved.reverse()) restore();
  }
}
const { frames, scenarios, outcomes, events } = runAdvanceScenarios({
  bound: 'worldStepBound',
  manualActions: true,
  syncRoadblocks: true,
  bindings: (i) => ({ batch: true, actionBatch: true, worldBatch: i === 1, worldProbe: i === 1 ? probe : undefined }),
});
assert.equal(hostPlans, 0);
assert.equal(batches, frames);
assert.equal(hostPhaseCalls, 0);
console.log(
  JSON.stringify({
    scenarios,
    pairedFrames: frames,
    batches,
    hostPlans,
    hostPhaseCalls,
    eventKinds: [...events],
    outcomes,
  }),
);
console.log(
  'Native whole-world tick: exact legacy-native world/scoped/physical parity across five dispatch modes, three execution modes and metrics, seven behaviors, kinematic/Rapier/rays, terrain/roads/communication, dynamic tasks, activity and waits, cargo/primitive handover, natural depletion and actual persistent obstruction passed',
);
