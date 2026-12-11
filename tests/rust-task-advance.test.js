'use strict';
const assert = require('node:assert/strict');
const Nav = require('../src/navigation');
const NativeNav = require('../server/rust-navigation');
const runAdvanceScenarios = require('./native-advance-scenarios');
let batches = 0,
  hostPlans = 0;
function probe(w, stores, control, args) {
  const a = NativeNav.plan,
    b = Nav.plan;
  NativeNav.plan = Nav.plan = () => {
    hostPlans++;
    throw Error('A native task frame must not invoke a host planner');
  };
  try {
    batches++;
    return control.advanceWorkingTasks(...args);
  } finally {
    NativeNav.plan = a;
    Nav.plan = b;
  }
}
const { frames, scenarios, outcomes, events } = runAdvanceScenarios({
  bound: 'workingTasksBound',
  bindings: (i) => ({ batch: i === 1, probe: i === 1 ? probe : undefined }),
});
assert.equal(hostPlans, 0);
assert(batches > frames - 5);
console.log(JSON.stringify({ scenarios, pairedFrames: frames, batches, hostPlans, eventKinds: [...events], outcomes }));
console.log(
  'Native working-task batch: exact legacy-native world/scoped/physical parity across five dispatch modes, three execution modes and metrics, seven behaviors, kinematic/Rapier/rays, terrain/roads/communication, dynamic tasks, activity and waits, cargo/primitive handover, natural depletion and actual persistent obstruction passed',
);
