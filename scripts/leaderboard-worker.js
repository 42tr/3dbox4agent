'use strict';

// Adapters execute an already-created run; credentials stay in the process environment.
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {randomUUID} = require('node:crypto');
const {driveRun, mcpClient} = require('./run-transport-experiment');
const {usageQueue,finalStatus} = require('./lib/evaluation-usage');
const {orderDefinitions} = require('../packages/world/src/maintenance-order');
const survey = require('../packages/control/src/survey-agent');

async function referenceAdapter({call, run, candidate}, options = {}) {
  if (run.phase === 'paused') run = await call('resume_run', {
    run_id: run.run_id, control_epoch: run.control_epoch, request_id: randomUUID(),
  });
  if (run.phase === 'reconciling') throw Error('Resolve the pending command before resuming this trial.');
  if (run.protocol === survey.protocol) {
    await survey.driveSurvey(call, run, candidate?.settings?.policy);
    return {input_tokens:0, output_tokens:0, cost_usd:0};
  }
  const contention = run.scene_id === 'industrial-park-contention-v1';
  const selectTasks = contention ? tasks => {
    const delivery = tasks.find(task => task.id === 'deliver' && task.candidates.length);
    return delivery ? [delivery] : tasks.filter(task => !['deliver', 'deliver-aux'].includes(task.id));
  } : tasks => tasks;
  const equipment = contention ? orderDefinitions(run.scene_id).flatMap(spec => Object.values(spec.tasks)) : [];
  await driveRun(call, run, selectTasks, equipment, options);
  return {input_tokens: 0, output_tokens: 0, cost_usd: 0};
}
referenceAdapter.supportedProtocols = [survey.protocol];

async function runWorker({call, candidateId, adapter, batchId, reference = false, log = console.log, usageDir}) {
  if (batchId!==undefined && !batchId.trim()) throw Error('Empty batch ID');
  const queue = await usageQueue({call,candidateId,batchId,usageDir,log});
  const filter = {candidate_id:candidateId,...(batchId?{batch_id:batchId}:{})};
  let count = 0;
  for (;;) {
    let candidate, cursor, running, pending, assigned=false, remaining=0, failures=0;
    do {
      const work = await call('list_evaluation_trials',cursor?{...filter,cursor}:filter);
      candidate = work.candidates.find(c=>c.id===candidateId);
      if (!candidate) throw Error('Candidate is not assigned to this integration.');
      if (reference && (candidate.provider !== 'builtin' || candidate.model !== 'none')) {
        throw Error('The reference adapter requires provider=builtin and model=none. Use a custom adapter for a model candidate.');
      }
      for (const t of work.trials) {
        if (t.candidate_id!==candidateId || (batchId && t.batch_id!==batchId)) throw Error('evaluation_scope_mismatch');
        assigned = true;
        if (await queue.replay(t)) continue;
        if (t.status==='running') { running ??= t; remaining++; }
        if (t.status==='pending') { pending ??= t; remaining++; }
        if (t.status==='infrastructure_error') failures++;
      }
      const next = work.next_cursor;
      if (next!=null && (!Number.isSafeInteger(next) || next<1 || (cursor!=null && next>=cursor)))
        throw Error('invalid_evaluation_cursor');
      cursor = next;
    } while (cursor);
    if (batchId && !assigned) throw Error('Batch is not assigned to this candidate.');
    const trial = running || pending;
    if (!trial) return {executed:count,infrastructure_errors:failures};
    if (trial.protocol && !adapter.supportedProtocols?.includes(trial.protocol)) {
      throw Error('Adapter must declare supportedProtocols including ' + trial.protocol + ' before starting a trial.');
    }
    if (trial.protocol === survey.protocol && adapter === referenceAdapter &&
        !survey.policies.includes(candidate.settings?.policy ?? 'adaptive')) throw Error('Unsupported survey policy.');
    let run = await call('start_evaluation_trial', {trial_id: trial.id,...(trial.protocol ? {protocol:trial.protocol} : {})});
    while (['starting', 'stopping'].includes(run.status)) {
      await delay(500); run = await call('get_run', {run_id: run.run_id});
    }
    if (run.status === 'running') {
      const mark = run.evaluation;
      if (mark && (mark.trial_id!==trial.id || mark.attempt!==trial.attempt ||
          mark.batch_id!==trial.batch_id || mark.candidate_id!==candidateId)) throw Error('evaluation_attempt_conflict');
      log(JSON.stringify({batch_id:trial.batch_id, seed:trial.seed, repeat:trial.repeat, attempt:trial.attempt, remaining, trial_id: trial.id, run_id: run.run_id, console_url: run.console_url}));
      const usage = await adapter({call, run, trial, candidate});
      const record = usage && await queue.save(trial,run,usage);
      if (['running','starting'].includes(await finalStatus(call,run.run_id))) {
        if (record) await queue.retire(record,'unfinished');
        throw Error('Adapter returned before the run finished; resume the same trial.');
      }
      if (record) await queue.send(record);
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
