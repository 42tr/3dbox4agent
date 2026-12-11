'use strict';
const assert = require('node:assert/strict');
const Nav = require('../src/navigation');
const NativeNav = require('../server/rust-navigation');
const runAdvanceScenarios = require('./native-advance-scenarios');
let batches = 0,
  hostPlans = 0,
  expectedBatches = 0;
function probe(w, stores, control, args) {
  const a = NativeNav.plan,
    b = Nav.plan;
  NativeNav.plan = Nav.plan = () => {
    hostPlans++;
    throw Error('A native accepted-action frame must not invoke a host planner');
  };
  try {
    batches++;
    return control.advanceAcceptedActions(...args);
  } finally {
    NativeNav.plan = a;
    Nav.plan = b;
  }
}
const { frames, scenarios, outcomes, events } = runAdvanceScenarios({
  bound: 'acceptedActionsBound',
  manualActions: true,
  bindings: (i) => ({
    batch: true,
    probe:
      i === 0
        ? (world, stores, control, args) => {
            const result = control.advanceWorkingTasks(...args);
            if (!world.done) expectedBatches++;
            return result;
          }
        : undefined,
    actionBatch: i === 1,
    actionProbe: i === 1 ? probe : undefined,
  }),
});
assert.equal(hostPlans, 0);
assert.equal(batches, expectedBatches);
console.log(JSON.stringify({ scenarios, pairedFrames: frames, batches, hostPlans, eventKinds: [...events], outcomes }));
console.log(
  'Native accepted-action batch: exact legacy-native world/scoped/physical parity across five dispatch modes, three execution modes and metrics, seven behaviors, kinematic/Rapier/rays, terrain/roads/communication, dynamic tasks, activity and waits, cargo/primitive handover, natural depletion and actual persistent obstruction passed',
);
