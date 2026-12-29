'use strict';

// Only the bundled public example is accepted. Never publish full archives,
// worker credentials, private reports or user-supplied scene data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {protocol, prepare, publish, register, batch} = require('../../scripts/lib/survey-examples');
const {runWorker} = require('../../scripts/leaderboard-worker');
const adapter = require('../evaluation/warehouse-delay.cjs');

function project(trial, archive, delay) {
  assert.equal(trial.seed, 42);
  assert.equal(trial.archive_status, 'ready');
  assert.equal(archive.coverage.start, 'complete');
  assert.equal(archive.coverage.end, 'finished');
  assert.ok(!archive.historyTruncated);
  const claims = trial.trace.claims;
  assert.deepEqual(claims.map(c => c.task_id), ['scan-w', 'scan-e', 'verify']);
  assert.deepEqual(claims.map(c => c.agent_id), ['west-car', 'east-car', 'east-car']);
  assert.equal(claims[1].assigned_tick - claims[0].assigned_tick, delay);
  const overlap = trial.conditions.find(c => c.code === 'overlap');
  assert.equal(overlap.expected, 1);
  assert.equal(trial.verdict, overlap.done ? 'pass' : 'fail');
  assert.equal(trial.reason, overlap.done ? 'requirements_met' : 'overlap_missing');
  // A tick may have extra revisions for assignment/action receipts. Show the
  // final positions at each tick. Work comes from the evaluator, not proximity.
  const frames = new Map(archive.frames.map(frame => [frame.tick, frame]));
  const positions = Array.from({length: trial.tick + 1}, (_, tick) => {
    const frame = frames.get(tick);
    return ['west-car', 'east-car'].flatMap(id => {
      const agent = frame.agents.find(a => a.id === id);
      return [agent.x, agent.y].map(n => {
        assert.ok(Number.isFinite(n));
        return Number(n.toFixed(3));
      });
    });
  });
  return {
    delay, ticks: trial.tick, passed: trial.verdict === 'pass', overlap: overlap.actual,
    assigned: claims.map(c => c.assigned_tick), work: claims.map(c => c.work_ticks), positions
  };
}

async function record() {
  const server = await startEvaluationServer({includeScene: true, signal: AbortSignal.timeout(600000)});
  try {
    await server.request('/evaluations/v1/access', server.operator, {publish: true, claim: true, reports: true});
    const {document, draft} = await prepare(server, 'warehouse');
    const {published} = await publish(server, draft);
    const agents = [];
    for (let delay = 0; delay <= 12; delay++) {
      agents.push(await register(server, 'Delay ' + delay, {evaluation_protocol: protocol, delay}, 'v1', true));
    }
    const scheduled = await batch(server, published, agents);
    const route = '/leaderboard/v1/batches/' + scheduled.id;
    for (const {call, candidate} of agents) {
      const result = await runWorker({call, candidateId: candidate.id, adapter, batchId: scheduled.id,
        usageDir: path.join(server.dir, 'usage'), log: () => {}});
      assert.equal(result.executed, 1);
      console.log('Recorded delay', candidate.settings.delay);
    }
    const {trials, blocked} = await server.request(route);
    assert.ok(!blocked);
    assert.equal(trials.length, agents.length);
    const runs = [];
    for (const [delay, {candidate}] of agents.entries()) {
      const trial = trials.find(t => t.candidate_id === candidate.id);
      const archive = await server.request('/runs/v1/runs/' + trial.run_id + '/report');
      runs.push(project(trial, archive, delay));
    }
    const racks = document.entities.filter(e => e.kind === 'obstacle')
      .map(({position: [x, , z], size: [w, , d]}) => [x, z, w, d]);
    const data = {seed: draft.seeds[0], release: draft.release_id, racks, runs};
    await fs.writeFile(path.join(__dirname, 'replays.json'), JSON.stringify(data) + '\n');
  } finally {
    await server.close();
  }
}

if (require.main === module) record().catch(error => {console.error(error); process.exitCode = 1;});
module.exports = {project};
