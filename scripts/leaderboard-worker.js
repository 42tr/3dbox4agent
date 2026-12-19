'use strict';

// Adapters execute an already-created run; credentials stay in the process environment.
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {randomUUID} = require('node:crypto');
const {driveRun, mcpClient} = require('./run-transport-experiment');
const {orderDefinitions} = require('../packages/world/src/maintenance-order');

async function referenceAdapter({call, run}, options = {}) {
  if (run.phase === 'paused') run = await call('resume_run', {
    run_id: run.run_id, control_epoch: run.control_epoch, request_id: randomUUID(),
  });
  if (run.phase === 'reconciling') throw Error('Resolve the pending command before resuming this trial.');
  const contention = run.scene_id === 'industrial-park-contention-v1';
  const selectTasks = contention ? tasks => {
    const delivery = tasks.find(task => task.id === 'deliver' && task.candidates.length);
    return delivery ? [delivery] : tasks.filter(task => !['deliver', 'deliver-aux'].includes(task.id));
  } : tasks => tasks;
  const equipment = contention ? orderDefinitions(run.scene_id).flatMap(spec => Object.values(spec.tasks)) : [];
  await driveRun(call, run, selectTasks, equipment, options);
  return {input_tokens: 0, output_tokens: 0, cost_usd: 0};
}

async function runWorker({call, candidateId, adapter, batchId, reference = false, log = console.log}) {
  let count = 0;
  for (;;) {
    const work = await call('list_evaluation_trials', {candidate_id: candidateId});
    const candidate = work.candidates.find(c => c.id === candidateId);
    if (!candidate) throw Error('Candidate is not assigned to this integration.');
    if (reference && (candidate.provider !== 'builtin' || candidate.model !== 'none')) {
      throw Error('The reference adapter requires provider=builtin and model=none. Use a custom adapter for a model candidate.');
    }
    const trials = work.trials.filter(t => !batchId || t.batch_id === batchId);
    if (batchId && !trials.length) throw Error('Batch is not assigned to this candidate.');
    const trial = trials.find(t => t.status === 'running') || trials.find(t => t.status === 'pending');
    if (!trial) return {executed: count, infrastructure_errors: trials.filter(t => t.status === 'infrastructure_error').length};
    let run = await call('start_evaluation_trial', {trial_id: trial.id});
    while (['starting', 'stopping'].includes(run.status)) {
      await delay(500); run = await call('get_run', {run_id: run.run_id});
    }
    if (run.status === 'running') {
      log(JSON.stringify({batch_id:trial.batch_id, seed:trial.seed, repeat:trial.repeat, attempt:trial.attempt, remaining:trials.filter(t=>['running','pending'].includes(t.status)).length, trial_id: trial.id, run_id: run.run_id, console_url: run.console_url}));
      const usage = await adapter({call, run, trial, candidate});
      let latest = await call('get_run', {run_id: run.run_id});
      while (latest.status === 'stopping') { await delay(500); latest = await call('get_run', {run_id: run.run_id}); }
      if (['running', 'starting'].includes(latest.status)) throw Error('Adapter returned before the run finished; resume the same trial.');
      if (usage) await call('report_evaluation_usage', {...usage, trial_id: trial.id});
      count++;
    }
  }
}

if (require.main === module) {
  (async () => {
    const token = process.env.BOX_CONTROL_TOKEN, candidateId = process.env.BOX_EVALUATION_CANDIDATE;
    if (!token || !candidateId) throw Error('Set BOX_CONTROL_TOKEN and BOX_EVALUATION_CANDIDATE.');
    const adapterPath = process.argv[2];
    const adapter = adapterPath ? require(path.resolve(adapterPath)) : referenceAdapter;
    if (typeof adapter !== 'function') throw Error('The adapter must export an async function.');
    const result = await runWorker({call: mcpClient(process.env.BOX_MCP_URL || 'http://127.0.0.1:8789/mcp/control', token), candidateId, adapter, batchId:process.env.BOX_EVALUATION_BATCH, reference: !adapterPath});
    console.log(JSON.stringify(result));
    if (result.infrastructure_errors) process.exitCode = 1;
  })().catch(error => {console.error(error.message); process.exitCode = 1;});
}
module.exports = {runWorker, referenceAdapter};
