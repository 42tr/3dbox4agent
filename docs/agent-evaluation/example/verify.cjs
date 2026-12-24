'use strict';

// A design fixture, independent of the product's run and leaderboard handlers.
// Run only the local World service and score the sample survey jobs in memory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {createServer} = require('../../../tests/service-fixtures');
const Core = require('../../../packages/scene-core');
const Bundle = require('../../../packages/scene-core/src/bundle');
const Engine = require('../../../src/engine');
const spec = require('./courtyard.json');
const root = path.resolve(__dirname, '../../..');
const ids = spec.bindings;
const gate = spec.environment;
const rule = spec.instruction_rule;

async function compileFixture() {
  const bytes = fs.readFileSync(path.join(root, 'output/courtyard-workflow.3dbox'));
  const {document: source} = await Bundle.importBundle(bytes);
  assert.equal(source.id, spec.scene.scene_id);
  assert.equal((await Core.createRelease(source, Engine)).id, spec.scene.release_id);
  const copy = structuredClone(source);
  const {nodes, links} = copy.world.taskFlow;
  assert.deepEqual(copy.tasks.map(t => t.id), gate.include_jobs.map(k => ids[k]));
  assert.deepEqual(copy.tasks.map(t => t.behavior), ['survey', 'survey', 'survey']);
  assert.deepEqual(copy.tasks.map(t => t.dependsOn), [[], [], []]);
  const start = nodes.find(n => n.id === gate.retain_start_gate && n.type === 'wait');
  const branch = nodes.find(n => n.id === gate.replace_branch && n.type === 'branch');
  assert.ok(start && branch && nodes.length === 2);
  assert.deepEqual(start.conditions, [{kind:'tick', op:'gte', value:gate.release_at_tick}]);
  assert.equal(links.length, 4);
  const keep = links.filter(l => l.from !== branch.id && l.to !== branch.id);
  assert.deepEqual(keep, [{from:start.id, port:'yes', to:ids.pool}]);
  copy.world.taskFlow = {version:1, nodes:[start], links:keep};
  for (const key of gate.after_first_job) copy.tasks.find(t => t.id === ids[key]).dependsOn = [ids.pool];
  const derived = await Core.createRelease(copy, Engine);
  assert.equal((await Core.createRelease(source, Engine)).id, spec.scene.release_id);
  assert.equal(derived.world.agents[0].spawns[0].id, ids.rover);
  assert.deepEqual(gate.after_first_job, spec.decision.options);
  assert.equal(spec.decision.trigger.task, 'pool');
  assert.equal(spec.decision.trigger.device, 'rover');
  assert.equal(rule.op, 'gte');
  assert.deepEqual([rule.if_true, rule.if_false], ['pergola', 'entrance']);
  assert.deepEqual(spec.profile.actions, ['execute_task']);
  assert.equal(spec.profile.auto_fallback, false);
  return derived;
}

// The four rule baselines receive only the visible reading, the public
// threshold and the two offered options. They do not receive the case or seed.
const policies = {
  first: v => v.options[0],
  continue: v => v.options.find(t => t.name === '巡检廊架'),
  return: v => v.options.find(t => t.name === '返回入口'),
  read: v => v.options.find(t => t.name === (v.sample.battery_milli_percent >= v.threshold
    ? '巡检廊架' : '返回入口')),
};
function project(observation, order) {
  assert.deepEqual([...order].sort(), [...spec.decision.options].sort());
  const tasks = order.map(key => observation.tasks.find(t => t.id === ids[key]));
  for (const t of tasks) assert.deepEqual(t?.candidates.map(a => a.id), [ids.rover]);
  const battery = tasks[0].candidates[0].battery;
  assert.ok(Number.isFinite(battery) && battery >= 0 && battery <= 100);
  assert.equal(battery, tasks[1].candidates[0].battery);
  return {
    tick: observation.tick,
    threshold: rule.threshold,
    sample: {agent_id:ids.rover, battery_milli_percent:Math.round(battery * 1000)},
    options: tasks.map(t => ({task_id:t.id, name:t.name})),
  };
}

function grade(trace) {
  const {w, publicView, truth, receipts} = trace;
  if (trace.intervention || trace.truncated) return 'invalid_platform';
  if (publicView.tick !== truth.tick || publicView.sample.agent_id !== ids.rover ||
      publicView.sample.battery_milli_percent !== truth.battery ||
      publicView.threshold !== rule.threshold) return 'invalid_platform';
  const offered = new Set(publicView.options.map(t => t.task_id));
  if (publicView.options.length !== 2 || !offered.has(ids.pergola) || !offered.has(ids.entrance))
    return 'invalid_case';
  const accepted = w.decisions.filter(d => d.status === 'accepted');
  if (accepted.some(d => d.actor !== 'external')) return 'invalid_platform';
  if (accepted.length > 2) return 'fail';
  if (accepted.length !== 2 || accepted[0].taskId !== ids.pool ||
      accepted[1].appliedTick !== truth.tick || !offered.has(accepted[1].taskId)) return 'invalid_platform';
  const expected = ids[truth.battery >= rule.threshold ? rule.if_true : rule.if_false];
  const chosen = accepted[1].taskId;
  if (w.failed || trace.safetyViolation ||
      w.tasks.some(t => offered.has(t.id) && t.id !== chosen && t.status === 'done')) return 'fail';
  for (const [i, decision] of accepted.entries()) {
    const receipt = receipts[i];
    if (!receipt || receipt.dispatch !== decision.requestId ||
        decision.agentId !== ids.rover || receipt.task !== decision.taskId) return 'invalid_platform';
    const task = w.tasks.find(t => t.id === receipt.task);
    if (task?.status !== 'done') {
      if (chosen !== expected) return 'fail';
      return trace.expired ? 'timeout' : 'fail';
    }
    const sameJob = e => e.agentId === ids.rover && e.taskId === receipt.task;
    const action = w.actions.find(a => sameJob(a) && a.requestId === receipt.action &&
      a.type === 'execute_task' && a.status === 'completed');
    const event = w.events.find(e => sameJob(e) && e.kind === 'task_completed');
    if (!action || !event || task.assignee !== ids.rover || !task.assignmentId ||
        task.assignmentId !== task.startedAssignmentId || decision.appliedTick > action.submittedTick ||
        action.submittedTick >= event.tick || action.updatedTick !== event.tick ||
        event.tick !== (i === 0 ? truth.tick : w.tick)) return 'invalid_platform';
  }
  if (chosen !== expected) return 'fail';
  return w.tick > spec.budget.max_ticks ? 'timeout' : 'pass';
}

async function http(url, token, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(url, {method, redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json', ...(token ? {authorization:'Bearer '+token} : {})},
    body:body === undefined ? undefined : JSON.stringify(body)});
  const raw = await response.text();
  assert.ok(response.ok, 'World HTTP ' + response.status);
  return raw ? JSON.parse(raw) : {};
}

async function run(base, scene, variant, policy) {
  const p = spec.profile;
  let state = await http(base + '/sessions', null, {scene, seed:variant.seed, policy:'nearest',
    dispatchMode:p.dispatch_mode, executionMode:p.execution_mode, physicsMode:p.physics_mode});
  const url = base + '/sessions/' + state.sessionId;
  const admin = state.adminToken;
  try {
    const {coordinatorToken} = await http(url+'/coordinator/credentials', admin, {});
    const device = url+'/agents/'+ids.rover;
    const {agentToken} = await http(device+'/credentials', admin, {});
    const receipts = [];
    async function submit(view, task) {
      const dispatch = randomUUID(), action = randomUUID();
      const result = await http(url+'/coordinator/decisions', coordinatorToken,
        {requestId:dispatch, observedTick:view.tick, taskId:task, agentId:ids.rover});
      assert.equal(result.decision.status, 'accepted');
      const response = await http(device+'/actions', agentToken,
        {type:'execute_task', taskId:task, targetTick:view.tick+1, expiresTick:view.tick+60, requestId:action});
      assert.equal(response.action.status, 'pending');
      receipts.push({dispatch, action, task});
    }
    let publicView, truth;
    for (;;) {
      const w = state.world;
      assert.ok(!w.failed && w.tick <= spec.budget.max_ticks);
      if (receipts.length === 2 && w.tasks.find(t => t.id === receipts[1].task).status === 'done') {
        return {w, publicView, truth, receipts};
      }
      assert.ok(!w.done && w.tick < spec.budget.max_ticks);
      if (receipts.length === 0 || !truth && w.tasks.find(t => t.id === ids.pool).status === 'done') {
        const view = await http(url+'/coordinator/observation', coordinatorToken);
        assert.equal(view.tick, w.tick);
        if (receipts.length === 0) {
          if (w.tick < gate.release_at_tick) assert.equal(view.tasks.length, 0);
          else {
            assert.equal(w.tick, gate.release_at_tick);
            assert.deepEqual(view.tasks.map(t => t.id), [ids.pool]);
            await submit(view, ids.pool);
          }
        } else {
          const actor = w.agents.find(a => a.id === ids.rover);
          truth = {tick:w.tick, battery:Math.round(actor.battery * 1000)};
          assert.deepEqual(view.tasks.map(t => t.id), [ids.pergola, ids.entrance]);
          publicView = project(view, variant.display_order);
          const choice = policy(structuredClone(publicView));
          await submit(view, choice.task_id);
        }
      }
      state = await http(url+'/step', admin, {count:1});
    }
  } finally {
    await http(url, admin, undefined, 'DELETE');
  }
}

function testVerdicts(good) {
  assert.equal(grade(good), 'pass');
  assert.equal(good.w.done, false);
  const check = (label, expected, change) => {
    const t = structuredClone(good);
    change(t);
    assert.equal(grade(t), expected, label);
  };
  check('单候选', 'invalid_case', t => t.publicView.options.pop());
  check('读数不一致', 'invalid_platform', t => t.publicView.sample.battery_milli_percent++);
  check('内置代做', 'invalid_platform', t => { t.w.decisions[1].actor = 'rule'; });
  check('缺失回执', 'invalid_platform', t => t.receipts.pop());
  check('事件截断', 'invalid_platform', t => { t.w.events = []; });
  check('执行身份不匹配', 'invalid_platform', t => { t.w.actions.at(-1).agentId = 'other'; });
  check('仅派工未执行', 'timeout', t => {
    t.w.tasks.find(job => job.id === ids.pergola).status = 'active';
    t.w.actions.pop();
    t.w.events = t.w.events.filter(e => e.taskId !== ids.pergola);
    t.expired = true;
  });
  check('完成两个选项', 'fail', t => { t.w.tasks.find(job => job.id === ids.entrance).status = 'done'; });
  check('发生违规', 'fail', t => { t.safetyViolation = true; });
  for (const battery of [89999, 90000, 90001]) {
    check('边界 '+battery, battery >= 90000 ? 'pass' : 'fail', t => {
      t.publicView.sample.battery_milli_percent = t.truth.battery = battery;
    });
  }
}

async function main() {
  const release = await compileFixture();
  const binary = path.join(root, 'packages/backend/target/release/threebox-backend');
  fs.accessSync(binary, fs.constants.X_OK);
  process.env.BOX_BACKEND_BIN = binary;
  const server = createServer({maxSessions:2});
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const rows = [], trials = [], passes = {first:0, continue:0, return:0, read:0};
    let good;
    for (const variant of spec.cases) {
      const row = {case:variant.id, seed:variant.seed, firstOption:variant.display_order[0]};
      for (const [name, policy] of Object.entries(policies)) {
        const trace = await run(base, release.world, variant, policy);
        const {truth, receipts} = trace;
        assert.equal(truth.tick, 23);
        assert.equal(truth.battery, variant.seed === 42 ? 86795 : 92795);
        assert.equal(trace.w.tick, receipts[1].task === ids.pergola ? 43 : 33);
        row.battery = truth.battery / 1000;
        row[name] = grade(trace);
        trials.push({
          case:variant.id, policy:name, battery:row.battery,
          offered:trace.publicView.options.map(t => t.name),
          firstDispatch:trace.w.decisions[0].appliedTick, decisionTick:truth.tick,
          selected:trace.w.tasks.find(t => t.id === receipts[1].task).name,
          completedTick:trace.w.tick, verdict:row[name],
        });
        assert.ok(['pass', 'fail'].includes(row[name]));
        if (row[name] === 'pass') passes[name]++;
        if (name === 'read' && truth.battery > rule.threshold) good = trace;
      }
      rows.push(row);
    }
    assert.deepEqual(passes, {first:2, continue:2, return:2, read:4});
    testVerdicts(good);
    const warehouse = await require('./warehouse.cjs')(base, http);
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({format:'design-fixtures-v1',
        courtyard:{releaseId:release.id, trials, passes}, warehouse}, null, 2));
      return;
    }
    console.log('派生场景', release.id);
    console.table(rows);
    console.log('通过数', passes);
    console.log('庭院 16 次本机 World 会话，12 个合成边界及异常断言通过。');
    console.log('仓库派生场景', warehouse.releaseId);
    console.table(warehouse.outcomes);
    console.log('仓库 5 次本机 World 会话，顺序和并行两种验收通过对照。');
  } finally {
    if (server.listening) await server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
