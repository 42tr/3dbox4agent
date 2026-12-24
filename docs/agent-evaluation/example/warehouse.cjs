'use strict';

// Second design fixture. A survey job's "working" state includes travelling.
// Count on-site work by the World work counter and the completion transition.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const Core = require('../../../packages/scene-core');
const Bundle = require('../../../packages/scene-core/src/bundle');
const Engine = require('../../../src/engine');
const spec = require('./warehouse-goals.json');

const [west, east] = spec.groups.zones;
const dock = spec.rules.order.right.task;
const jobs = spec.groups.all_jobs;
const strategies = {
  westFirst:[west, east, dock],
  eastFirst:[east, west, dock],
  premature:[dock, west, east],
  immediate:null,
  synchronized:null,
};

async function derive() {
  const bytes = fs.readFileSync(path.join(__dirname, '../../../output/warehouse-workflow.3dbox'));
  const {document: source} = await Bundle.importBundle(bytes);
  const original = await Core.createRelease(source, Engine);
  assert.equal(source.id,spec.scene.scene_id);
  assert.equal(original.id,spec.scene.release_id);
  const env = spec.environment;
  assert.deepEqual(env.open_together, jobs);
  assert.equal(spec.rules.coverage.count_distinct, jobs.length);
  assert.equal(spec.rules.parallel.distinct_devices, 2);
  assert.equal(spec.profile.allow_wait, true);
  assert.deepEqual(original.world.agents[0].spawns.map(d => d.id), spec.profile.devices);
  const draft = structuredClone(source);
  const flow = draft.world.taskFlow;
  assert.deepEqual(flow.nodes.map(n => n.id), [env.retain_gate,env.replace_join]);
  assert.deepEqual(draft.tasks.map(t => t.id), [...jobs, 'backup']);
  assert.ok(draft.tasks.every(t => t.behavior === 'survey' && t.dependsOn.length === 0));
  // Keep the equipment readiness check and its original timeout exit. Make
  // the normally gated dock inspection a real choice, even at the start.
  flow.nodes = flow.nodes.filter(n => n.id === env.retain_gate);
  flow.links = flow.links.filter(l => l.from === env.retain_gate);
  flow.links.push({from:env.retain_gate, port:'yes', to:dock});
  delete draft.taskLayout;
  return Core.createRelease(draft, Engine);
}

function travel(job, device) {
  return Math.ceil(Math.hypot(job.target[0]-device.x, job.target[1]-device.y) / device.speed);
}
function nearest(job) {
  return job.candidates.slice().sort((a,b) => travel(job,a)-travel(job,b))[0];
}
// Each script uses the coordinator view only. All three jobs are initially
// selectable. Matching planned arrivals is based on observed travel times.
function controller(policy) {
  let eastAt;
  return view => {
    const queue = strategies[policy];
    const available = id => view.tasks.find(t => t.id === id && t.candidates.length);
    if (queue) return view.active.length ? undefined : queue.map(available).find(Boolean);
    const w = available(west), e = available(east);
    if (w && e && eastAt === undefined) {
      eastAt = view.tick;
      if (policy === 'synchronized') eastAt += Math.max(0, travel(w,nearest(w))-travel(e,nearest(e)));
    }
    if (w) return w;
    if (e) return view.tick >= eastAt ? e : undefined;
    if (!view.active.length) return available(dock);
  };
}

function recordWork(previous, current, samples) {
  assert.equal(current.tick,previous.tick+1);
  for (const id of [west,east]) {
    const job = current.tasks.find(t => t.id === id);
    if (!job.assignee || samples[id].length === job.duration) continue;
    const agent = current.agents.find(a => a.id === job.assignee);
    const before = previous.agents.find(a => a.id === job.assignee);
    const progress = job.status === 'active' && agent.work === before.work + 1;
    const completion = job.status === 'done' && before.work === job.duration - 1 &&
      current.events.some(e => e.kind === 'task_completed' && e.taskId === id &&
        e.agentId === agent.id && e.tick === current.tick);
    if (!progress && !completion) continue;
    assert.equal(before.work, samples[id].length);
    assert.deepEqual([agent.x,agent.y],job.target);
    assert.equal(job.startedAssignmentId,job.assignmentId);
    samples[id].push(current.tick);
  }
}

function check(w, samples, refs) {
  assert.ok(w.done && !w.failed);
  assert.equal(refs.length,3);
  const evidence = {};
  for (const id of jobs) {
    const job = w.tasks.find(t => t.id === id);
    const ref = refs.find(r => r.id === id);
    assert.equal(job.status,'done');
    assert.equal(job.assignee,ref.device);
    const same = e => e.taskId === id && e.agentId === ref.device;
    assert.ok(w.decisions.some(d => same(d) && d.requestId === ref.decision &&
      d.status === 'accepted' && d.actor === 'external'));
    assert.ok(w.actions.some(a => same(a) && a.requestId === ref.action &&
      a.type === 'execute_task' && a.status === 'completed'));
    const accepted = w.events.find(e => same(e) && e.kind === 'task_assigned' && e.assignmentId === job.assignmentId);
    const done = w.events.find(e => same(e) && e.kind === 'task_completed');
    assert.ok(accepted && done && accepted.seq < done.seq);
    if (samples[id]) assert.equal(samples[id].length, job.duration);
    evidence[id] = {accepted,done,agent:ref.device};
  }
  const ordered = [west,east].every(id => evidence[id].done.seq < evidence[dock].accepted.seq);
  const common = evidence[west].agent === evidence[east].agent ? [] :
    samples[west].filter(t => samples[east].includes(t));
  const at = id => samples[id].join(',');
  const facts = {
    coverage:refs.length === spec.rules.coverage.count_distinct && w.tick <= spec.profile.max_ticks,
    order:ordered,
    parallel:common.length >= spec.rules.parallel.min_ticks
  };
  const grades = Object.fromEntries(spec.variants.map(v => [v.key,v.must.every(k => facts[k])]));
  return {ticks:w.tick, west:at(west), east:at(east),
    dockAssigned:evidence[dock].accepted.tick, overlap:common.length, ...grades};
}

async function run(base, http, scene, policy) {
  let session = await http(base+'/sessions', null, {scene, seed:42, policy:'nearest',
    dispatchMode:'external', executionMode:'agent', physicsMode:'kinematic'});
  const url = base+'/sessions/'+session.sessionId;
  const admin = session.adminToken;
  try {
    const {coordinatorToken} = await http(url+'/coordinator/credentials',admin,{});
    const sample = {[west]:[],[east]:[]};
    const choose = controller(policy);
    const refs = [], tokens = new Map();
    while (!session.world.done && session.world.tick < spec.profile.max_ticks) {
      for (;;) {
        const view = await http(url+'/coordinator/observation',coordinatorToken);
        if (view.tick === 1 && !refs.length) {
          assert.deepEqual(view.tasks.map(t => t.id),jobs);
          assert.ok(view.tasks.every(t => t.candidates.length === 2));
        }
        const next = choose(view);
        if (!next) break;
        assert.ok(!refs.some(r => r.id === next.id));
        const device = nearest(next).id;
        const ref = {id:next.id, device, decision:randomUUID(), action:randomUUID()};
        const response = await http(url+'/coordinator/decisions',coordinatorToken,{
          requestId:ref.decision, observedTick:view.tick, taskId:ref.id, agentId:device});
        assert.equal(response.decision.status,'accepted');
        const deviceUrl = url+'/agents/'+device;
        if (!tokens.has(device)) tokens.set(device,(await http(deviceUrl+'/credentials',admin,{})).agentToken);
        const result = await http(deviceUrl+'/actions',tokens.get(device),{
          requestId:ref.action, type:'execute_task', taskId:ref.id, targetTick:view.tick+1, expiresTick:view.tick+60});
        assert.equal(result.action.status,'pending');
        refs.push(ref);
      }
      const prior = session.world;
      session = await http(url+'/step',admin,{count:1});
      recordWork(prior,session.world,sample);
    }
    return check(session.world, sample, refs);
  } finally {
    await http(url,admin,undefined,'DELETE');
  }
}

module.exports = async function verifyWarehouse(base, http) {
  const release = await derive();
  const outcomes = {};
  for (const policy of Object.keys(strategies)) {
    outcomes[policy] = await run(base, http, release.world, policy);
  }
  for (const [name, result] of Object.entries(outcomes)) {
    assert.equal(result.order, name !== 'premature');
    assert.equal(result.parallel, name === 'synchronized');
  }
  assert.equal(outcomes.immediate.overlap,0);
  assert.equal(outcomes.synchronized.overlap,4);
  return {releaseId:release.id, outcomes};
};
