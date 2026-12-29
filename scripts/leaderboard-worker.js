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

// Share pagination and scope checks. Only the execution path may replay usage or start a trial.
async function* workPages({call,candidateId,batchId,reference}) {
  if (batchId!==undefined && !batchId.trim()) throw Error('Empty batch ID');
  const filter = {candidate_id:candidateId,...(batchId?{batch_id:batchId}:{})};
  let cursor, assigned=false;
  do {
    const work = await call('list_evaluation_trials',cursor?{...filter,cursor}:filter);
    const candidate = work.candidates.find(c=>c.id===candidateId);
    if (!candidate) throw Object.assign(Error('Candidate is not assigned to this integration.'),{code:'candidate'});
    if (reference && (candidate.provider !== 'builtin' || candidate.model !== 'none')) {
      throw Object.assign(Error('The reference adapter requires provider=builtin and model=none. Use a custom adapter for a model candidate.'),{code:'adapter'});
    }
    for (const t of work.trials) {
      if (t.candidate_id!==candidateId || (batchId && t.batch_id!==batchId)) throw Error('evaluation_scope_mismatch');
      assigned = true;
    }
    const next = work.next_cursor;
    if (next!=null && (!Number.isSafeInteger(next) || next<1 || (cursor!=null && next>=cursor)))
      throw Error('invalid_evaluation_cursor');
    yield {candidate,trials:work.trials};
    cursor = next;
  } while (cursor);
  if (batchId && !assigned) throw Object.assign(Error('Batch is not assigned to this candidate.'),{code:'batch'});
}

function checkProtocol(adapter,candidate,trial) {
  if (trial.protocol && (!Array.isArray(adapter.supportedProtocols) || !adapter.supportedProtocols.includes(trial.protocol))) {
    throw Object.assign(Error('Adapter must declare supportedProtocols including ' + trial.protocol + ' before starting a trial.'),{code:'protocol'});
  }
  if (trial.protocol === survey.protocol && adapter === referenceAdapter &&
      !survey.policies.includes(candidate.settings?.policy ?? 'adaptive'))
    throw Object.assign(Error('Unsupported survey policy.'),{code:'adapter'});
}

async function checkWorker(options) {
  const counts={pending:0,running:0,other:0};
  for await (const {candidate,trials} of workPages(options)) {
    for (const trial of trials) {
      if (trial.status==='pending' || trial.status==='running') {
        checkProtocol(options.adapter,candidate,trial);
        counts[trial.status]++;
      } else counts.other++;
    }
  }
  return counts;
}

async function runWorker({call, candidateId, adapter, batchId, reference = false, log = console.log, usageDir}) {
  const queue = await usageQueue({call,candidateId,batchId,usageDir,log});
  let count = 0;
  for (;;) {
    let candidate, running, pending, remaining=0, failures=0;
    for await (const page of workPages({call,candidateId,batchId,reference})) {
      candidate = page.candidate;
      for (const t of page.trials) {
        if (await queue.replay(t)) continue;
        if (t.status==='running') { running ??= t; remaining++; }
        if (t.status==='pending') { pending ??= t; remaining++; }
        if (t.status==='infrastructure_error') failures++;
      }
    }
    const trial = running || pending;
    if (!trial) return {executed:count,infrastructure_errors:failures};
    checkProtocol(adapter,candidate,trial);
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

const fixes = {
  credentials:'请设置 BOX_CONTROL_TOKEN，使用所选版本的有效接入令牌，勿使用操作员令牌。',
  candidate:'请核对 BOX_EVALUATION_CANDIDATE 及其所属的接入凭据。',
  batch:'请从当前批次复制 BOX_EVALUATION_BATCH，确认已分配给此版本。',
  adapter:'请核对适配器文件路径和函数导出。自定义版本必须提供适配器。',
  protocol:'适配器须用 supportedProtocols 数组声明支持当前试题协议。',
  connection:'无法读取 MCP 分配。请检查 BOX_MCP_URL、服务状态及网络连接。',
  no_work:'无待领取或可恢复的轮次。请查看批次成绩或新建批次。',
};

async function main(args) {
  const check=args.includes('--check'), json=args.includes('--json');
  const paths=args.filter(arg=>arg!=='--check'&&arg!=='--json');
  const adapterPath=paths[0];
  if (paths.length>1 || adapterPath?.startsWith('-') || (json&&!check)) throw Error('Usage: node scripts/leaderboard-worker.js [--check [--json]] [adapter.cjs]');
  const {BOX_CONTROL_TOKEN:token,BOX_EVALUATION_CANDIDATE:candidateId,BOX_EVALUATION_BATCH:batchId,
    BOX_MCP_URL:url='http://127.0.0.1:8789/mcp/control'}=process.env;
  function report(code,counts) {
    const ok=!code;
    const message=ok?'接入预检通过。MCP、凭据、接入版本、批次与适配器协议匹配。':fixes[code];
    if (json) console.log(JSON.stringify({ok,code:code||'ready',message,...counts}));
    else {
      console.log(message);
      if (counts) console.log('待领取 '+counts.pending+' 轮，可恢复 '+counts.running+' 轮。预检未启动仿真。');
    }
    if (!ok) process.exitCode=1;
  }
  if (check) {
    if (!token?.trim()) return report('credentials');
    if (!candidateId?.trim()) return report('candidate');
    if (!batchId?.trim()) return report('batch');
  }
  if (!token || !candidateId) throw Error('Set BOX_CONTROL_TOKEN and BOX_EVALUATION_CANDIDATE.');
  let adapter;
  try {
    adapter = adapterPath ? require(path.resolve(adapterPath)) : referenceAdapter;
    if (typeof adapter !== 'function') throw Error('The adapter must export an async function.');
  } catch (error) {
    if (check) return report('adapter');
    throw error;
  }
  const options={call:mcpClient(url,token,check?AbortSignal.timeout(15000):undefined),candidateId,adapter,batchId,reference:!adapterPath};
  if (check) {
    try {
      const counts=await checkWorker(options);
      return report(counts.pending||counts.running?null:'no_work',counts);
    } catch (error) {
      if ([401,403].includes(error.status)||error.code==='integration_token_required') return report('credentials');
      return report(Object.hasOwn(fixes,error.code)?error.code:'connection');
    }
  }
  const result = await runWorker(options);
  console.log(JSON.stringify(result));
  if (result.infrastructure_errors) process.exitCode = 1;
}
if (require.main === module) main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1});
module.exports = {runWorker, referenceAdapter, checkWorker};
