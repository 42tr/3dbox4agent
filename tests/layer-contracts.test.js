'use strict';
const assert = require('node:assert/strict');
const E = require('../src/engine');
const WorldRuntime = require('../src/world-runtime');
const Control = require('../src/control-api');
const Contracts = require('../src/control-contracts');
const Agent = require('../src/agent-runtime');

const runtime = WorldRuntime.fromEngine(E);
const control = Control.createControlApi({runtime});
const scene = E.getScene('industrial-park-v1');
const world = runtime.create(42, 'nearest', scene, {physicsMode: 'kinematic', dispatchMode: 'external'});
const actor = world.agents[0];

assert.equal(runtime.observe(world, actor.id).self.id, actor.id);
assert.deepEqual(Control.validateActionEnvelope({requestId: 'move-1', type: 'move', targetTick: 1, expiresTick: 2}), {ok: true});
assert.deepEqual(Contracts.validateObservation(runtime.observe(world, actor.id)), {ok: true});
assert.deepEqual(control.submitAction(world, actor.id, {requestId: 'bad id', type: 'move', targetTick: 1, expiresTick: 2}), {ok: false, reason: 'invalid_action'});
const action = control.submitAction(world, actor.id, {requestId: 'move-1', type: 'move', target: {x: actor.x, y: actor.y}, targetTick: 1, expiresTick: 2});
assert.equal(action.ok, true);
runtime.dispose(world);

// Engines can keep state on the receiver. Control handlers are passed around
// independently of their owning runtime by the HTTP and Agent adapters.
const engine = {
  ...E, id: 'engine', submitSampleReport: undefined,
  create(seed) { return {id: this.id, seed}; },
  injectLowEnergy(w, agent, level) { return [this.id, w.seed, agent, level]; },
  submitEvidence() { return this.id; },
  disposeWorld(w) { return this.id === w.id; },
};
const port = WorldRuntime.fromEngine(engine);
const api = Control.createControlApi({runtime: port});
const {submitEvidence, submitSampleReport, injectLowEnergy} = api;
const sample = port.create(7);
assert.deepEqual(sample, {id: 'engine', seed: 7});
const {step} = port;
engine.step = function(w) { return [this.id, w.seed]; };
assert.deepEqual(step(sample), ['engine', 7]);
assert.equal(submitEvidence(sample), 'engine');
assert.deepEqual(submitSampleReport(sample), {ok: false, reason: 'capability_unavailable'});
assert.deepEqual(injectLowEnergy(sample, 'r1', 10), ['engine', 7, 'r1', 10]);
assert.equal(port.dispose(sample), true);
assert.ok(Object.isFrozen(api) && !api.call && !api.step);

(async()=>{
  const dispatched = [];
  const policy = Agent.createPolicy(async observation => observation.tick === 0 ? {requestId: 'a-1', type: 'scan', targetTick: 1, expiresTick: 5} : null);
  const agent = Agent.createAgentRuntime({
    observe: async()=>({tick: 0, self: {id: 'agent-1'}}),
    dispatch: async actionInput=>{dispatched.push(actionInput);return {ok: true};},
    policy,
  });
  const result = await agent.runOnce();
  assert.equal(result.actions.length, 1);
  assert.deepEqual(dispatched, [{requestId: 'a-1', type: 'scan', targetTick: 1, expiresTick: 5}]);
  console.log('Layer contracts: world runtime, semantic control API and policy runtime passed');
})().catch(error=>{console.error(error);process.exitCode=1});
