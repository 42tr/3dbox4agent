'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const execFile=require('node:util').promisify(require('node:child_process').execFile);
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');
const {runWorker,referenceAdapter}=require('../../scripts/leaderboard-worker');
const {protocol,prepare,scene,register,publish,calibrate,batch,waitFor}=require('../../scripts/lib/survey-examples');
const {compareSurvey,firstDifference}=require('../../packages/control/src/survey-report');
const {worldRelay}=require('../fixtures/survey-relay');

const endpoint='/evaluations/v1/';
const boardPath='/leaderboard/v1/batches/';
function noSecrets(payload) {
  const restricted=['seed','seeds','reverse','case_id','expected','verdict','success','result','reason','conditions','choices_correct',
    'scene_id','release_id','suite_digest','runtime_digest','knownTasks','events','assessment','trace','credentials','session','observerToken'];
  function inspect(v){
    if(v&&typeof v==='object')for(const [k,val] of Object.entries(v)){
      assert(!restricted.includes(k),'unexpected private field '+k);
      inspect(val);
    }
  }
  inspect(payload);
}
async function demoCredential(f){
  const endpoint='/runs/v1/integrations';
  const enroll=(input,status)=>f.request(endpoint,f.operator,{label:'demo',...input},status);
  for(const invalid of [{evaluation_demo:true},{evaluation_demo:'yes',evaluation_only:true},
    {transport_demo:true,evaluation_demo:true,evaluation_only:true}]){
    assert.equal((await enroll(invalid,409)).code,'invalid_arguments');
  }
  const before=Math.floor(Date.now()/1000);
  const {integration,token}=await enroll({evaluation_demo:true,evaluation_only:true,max_concurrency:4});
  assert(integration.evaluation_demo&&integration.evaluation_only);
  assert.equal(integration.max_concurrency,1);
  assert(integration.expires_at>=before+3600&&integration.expires_at<=Math.floor(Date.now()/1000)+3600);
  assert.deepEqual(integration.scenes,[]);
  assert.deepEqual(integration.roles,[]);
  await f.request(endpoint,token,undefined,403);
  const response=await fetch(f.controlBase+endpoint+'/'+integration.id,{method:'DELETE',headers:{authorization:'Bearer '+f.operator}});
  assert.equal(response.status,200);
  await f.request(endpoint,token,undefined,401);
  console.log('Temporary evaluation credentials: scope, expiry, concurrency and revocation passed.');
}

async function tests(f){
  await demoCredential(f);
  const {operator,request}=f;
  const admin=(route,body,status)=>request(endpoint+route,operator,body,status);
  assert.deepEqual(await admin('access'),{publish:false,claim:false,reports:false});
  const enabled={publish:true,claim:true,reports:true};
  await admin('access',enabled);
  const {document,draft,release}=await prepare(f);
  const pub=await publish(f,draft);
  const {check,result,input,published}=pub;
  assert.match(check.evaluator_sha256,/^[a-f0-9]{64}$/);
  assert.equal(published.evaluator_sha256,check.evaluator_sha256);
  await admin('access',{...enabled,publish:false});
  assert.equal((await admin('releases',{...input,request_id:randomUUID()},409)).code,'evaluation_publication_disabled');
  await admin('access',enabled);
  assert.equal(check.total,16);assert.equal(result.results.length,16);
  assert.equal(check.changes.removed_nodes[0].type,'branch');
  assert.equal(check.changes.start.type,'wait');
  assert.notEqual(check.derived.releaseId,release.id);
  const source=await scene(f,'scenes/'+document.id+'/releases');
  assert.deepEqual(source.releases.map(t=>t.id),[release.id]);
  assert.equal((await admin('releases',input)).id,published.id);
  assert.equal((await admin('calibrations',pub.params)).id,result.id);
  const stale={...draft,decision:{...draft.decision,threshold_milli_percent:89999}};
  assert.equal((await admin('releases',{...input,request_id:randomUUID(),draft:stale},409)).code,'evaluation_preflight_stale');
  assert.equal((await admin('releases',{...input,request_id:randomUUID(),confirm_changes:false},409)).code,'evaluation_confirm_changes');
  for(const invalid of [
    {...draft,seeds:[7,7]},{...draft,unknown:1},{...draft,goals:{min_completed:1}},
    {...draft,decision:{...draft.decision,if_false:draft.decision.if_true}},
    {...draft,plan:{...draft.plan,start:{tick:3,gate_id:draft.plan.start.gate_id}}},
    {...draft,device_ids:['missing']},
  ])assert((await admin('preflight',{draft:invalid},409)).code);
  const positives=result.results.filter(t=>t.policy==='read');
  assert(positives.every(t=>t.verdict==='pass'&&t.choice.options.length===2&&t.choice.tick===23));
  assert.deepEqual([...new Set(positives.map(t=>t.choice.battery_milli_percent))].sort(),[86795,92795]);
  const wrong={...draft,decision:{...draft.decision,threshold_milli_percent:60000}};
  const invalid=await calibrate(f,wrong);
  assert.equal(invalid.result.status,'failed');assert.equal(invalid.result.error,'evaluation_unbalanced_cases');
  console.log('Immutable source, invalid drafts, calibration matrix and stale releases passed.');
  const a=await register(f,'adaptive'),b=await register(f,'first',{evaluation_protocol:protocol,policy:'first'});
  const old=await register(f,'old',{});
  await assert.rejects(batch(f,published,[old]),/evaluation_protocol_required/);
  const scheduled=await batch(f,published,[a,b]);
  const publicList=await request('/leaderboard/v1/public/batches');
  assert(!JSON.stringify(publicList).includes(published.id));
  const ta=a.owner.token;
  await request(endpoint+'access',ta,enabled,403);
  await request(endpoint+'releases',ta,undefined,403);
  await request(endpoint+'calibrations/'+result.id,ta,undefined,403);
  await request(boardPath+scheduled.id,ta,undefined,403);
  const capabilities=await a.call('get_capabilities',{});
  assert(capabilities.evaluation_protocols.includes(protocol));assert.equal(capabilities.scenes.length,0);
  const work=async()=>a.call('list_evaluation_trials',{batch_id:scheduled.id});
  const {trials}=await work();
  assert.equal(trials.length,4);
  noSecrets(trials);
  const trial_id=trials[0].id;
  const start=()=>a.call('start_evaluation_trial',{trial_id,protocol});
  await assert.rejects(b.call('start_evaluation_trial',{trial_id,protocol}),/forbidden/);
  await assert.rejects(a.call('start_evaluation_trial',{trial_id}),/evaluation_protocol_required/);
  const opts={call:a.call,batchId:scheduled.id,candidateId:a.candidate.id,usageDir:path.join(f.dir,'usage'),log:()=>{}};
  await assert.rejects(runWorker({...opts,adapter:async()=>{}}),/supportedProtocols/);
  assert((await work()).trials.every(t=>t.status==='pending'));
  let [run,duplicate]=await Promise.all([start(),start()]);
  await admin('access',{...enabled,claim:false,reports:false});
  assert.equal((await request(boardPath+scheduled.id,operator,undefined,409)).code,'evaluation_reports_disabled');
  await assert.rejects(a.call('start_evaluation_trial',{trial_id:trials[1].id,protocol}),/evaluation_claims_disabled/);
  noSecrets(run);noSecrets(duplicate);
  const {run_id}=run;
  assert.equal(duplicate.run_id,run_id);
  const runPath='/runs/v1/runs/'+run_id;
  await request(endpoint+'runs/'+run_id+'/evidence',ta,undefined,403);
  await request(runPath+'/observer',ta,{},403);
  for(const path of ['/report','/events/stream'])await request(runPath+path,ta,undefined,403);
  noSecrets(await request(runPath,ta));
  await assert.rejects(a.call('get_events',{run_id}),/evaluation_tool_not_allowed/);
  await assert.rejects(a.call('observe',{run_id,view:'agent',agent_id:draft.device_ids[0]}),/forbidden/);
  await assert.rejects(b.call('get_run',{run_id}),/forbidden|run_not_found/);
  const evidence=()=>admin('runs/'+run_id+'/evidence');
  const agent_id=draft.device_ids[0];
  const observe=async()=>{
    const obs=await a.call('observe',{run_id,view:'coordinator'});
    noSecrets(obs);run.world_revision=obs.world_revision;return obs.observation;
  };
  const write=()=>({run_id,control_epoch:run.control_epoch,expected_revision:run.world_revision,request_id:randomUUID()});
  async function advance(max_ticks=100){
    const r=await a.call('advance',{...write(),max_ticks});noSecrets(r);run=r.run;return r;
  }
  const [first,yes,no]=draft.plan.task_ids;
  const op=()=>({requestId:randomUUID(),type:'execute_task',targetTick:run.tick+1,expiresTick:run.tick+100});
  const action=taskId=>a.call('submit_action',{agent_id,run_id,control_epoch:run.control_epoch,action:{...op(),taskId}});
  assert.deepEqual((await observe()).tasks,[]);
  let next=await advance();assert.equal(next.end_tick,5);assert.equal(next.stop_reason,'assignment_required');
  assert.deepEqual((await observe()).tasks.map(t=>t.id),[first]);
  await assert.rejects(a.call('assign_task',{...write(),agent_id,task_id:yes}),/evaluation_task_not_offered/);
  await assert.rejects(a.call('assign_task',{...write(),agent_id:'other',task_id:first}),/forbidden/);
  await assert.rejects(action(first),/evaluation_assignment_required/);
  const assign={...write(),agent_id,task_id:first};
  const accepted=await a.call('assign_task',assign);
  noSecrets(accepted);
  assert.deepEqual(await a.call('assign_task',assign),accepted);
  await assert.rejects(a.call('assign_task',{...assign,task_id:no}),/request_id_conflict/);
  await observe();
  next=await advance();
  assert.equal(next.executed,0);assert.equal(next.stop_reason,'action_required');
  await f.restartControl();
  run=await start();
  assert.equal((await admin('access')).claim,false);
  await admin('access',enabled);
  assert.equal(run.run_id,run_id);
  assert.equal((await observe()).active[0].action_required,true);
  assert.deepEqual(await a.call('assign_task',assign),accepted);
  noSecrets(await action(first));await observe();next=await advance();
  assert.equal(next.stop_reason,'decision_required');
  assert.equal(next.end_tick,23);
  const visible=await observe();assert.equal(visible.tasks.length,2);
  assert.deepEqual(new Set(visible.tasks.map(t=>t.id)),new Set([yes,no]));
  assert.equal(visible.decision.sample.battery_milli_percent,visible.tasks[0].candidates[0].battery_milli_percent);
  const frozen=await advance();assert.equal(frozen.executed,0);assert.equal(frozen.stop_reason,'decision_required');
  const last=await observe();assert.equal(last.decision.id,visible.decision.id);assert(last.decision.remaining_ms<=visible.decision.remaining_ms);
  const chosen=visible.decision.sample.battery_milli_percent>=90000?yes:no;
  const lastDispatch={...write(),agent_id,task_id:chosen};
  f.relay.loseResponse('/coordinator/decisions');
  const uncertain=await request(runPath+'/commands/assign_task',ta,lastDispatch,502);
  assert.equal(uncertain.code,'outcome_unknown');
  assert.equal((await a.call('get_run',{run_id})).phase,'reconciling');
  await assert.rejects(a.call('assign_task',{...write(),agent_id,task_id:chosen===yes?no:yes}),/run_reconciling/);
  await f.restartControl();
  run=await start();
  assert.equal(run.phase,'waiting_for_agent');
  assert.equal((await observe()).active[0].action_required,true);
  const original=await a.call('assign_task',lastDispatch);
  assert.deepEqual(await a.call('assign_task',lastDispatch),original);
  await observe();
  await assert.rejects(a.call('assign_task',{...write(),agent_id,task_id:chosen===yes?no:yes}),/evaluation_choice_locked/);
  const state=await evidence();
  assert.equal(state.progress.claims.length,2);
  assert.equal(state.progress.choice.selected,chosen);
  assert.deepEqual(state.progress.claims[1].observation,last);
  assert(state.progress.claims[1].observed_at_ms<=state.progress.choice.committed_at_ms);
  console.log('Protocol gating, private projection, restart between dispatch and action, frozen frame and one-time choice passed.');

  const reference={...opts,reference:true,adapter:referenceAdapter};
  for(const agent of [a,b]){
    const r=await runWorker({...reference,candidateId:agent.candidate.id,call:agent.call});
    assert.equal(r.executed,4);assert.equal(r.infrastructure_errors,0);
  }
  const board=await request(boardPath+scheduled.id);
  assert.equal(board.status,'completed');
  assert.equal(board.ranked,false);
  assert.equal(board.entries.find(e=>e.candidate.id===a.candidate.id).successful,4);
  assert.equal(board.entries.find(e=>e.candidate.id===b.candidate.id).successful,2);
  assert(board.entries.every(e=>e.usage_samples===4));
  const privateResults=(await b.call('list_evaluation_trials',{batch_id:scheduled.id})).trials;
  assert(privateResults.every(t=>t.status==='completed'));noSecrets(privateResults);
  noSecrets(await a.call('get_run',{run_id}));
  const report=compareSurvey(board,a.candidate.id,b.candidate.id);
  assert.equal(report.evaluator_sha256,published.evaluator_sha256);
  assert.equal(report.summary.regressions,2);assert.equal(report.summary.both_passed,2);
  assert.deepEqual(report.summary.order_check,{baseline:{compared:2,consistent:2},candidate:{compared:2,consistent:0}});
  assert.equal(report.metrics.candidate.decision_reach_rate,1);
  assert.equal(report.metrics.candidate.choice_accuracy,0.5);
  assert.equal(report.metrics.candidate.execution_given_correct,1);
  const exported=path.join(f.dir,'comparison');
  await execFile(process.execPath,['scripts/evaluate-comparison.js','--survey','--batch',scheduled.id,
    '--baseline',a.candidate.id,'--candidate',b.candidate.id,'--out',exported],
    {env:{...process.env,BOX_CONTROL_URL:f.controlBase,BOX_CONSOLE_URL:f.consoleBase,BOX_RUNNER_OPERATOR_TOKEN:operator}});
  const saved=await fs.readFile(path.join(exported,'comparison.json'),'utf8');
  assert(!saved.includes(ta)&&!saved.includes(operator));
  assert.deepEqual(JSON.parse(saved).summary,report.summary);
  assert.match(await fs.readFile(path.join(exported,'comparison.md'),'utf8'),/换序一致/);
  const pair=report.cases.find(p=>p.change==='regression');
  const records=await Promise.all([pair.baseline,pair.candidate].map(row=>admin('runs/'+row.run_id+'/evidence')));
  assert.equal(firstDifference(...records).step,1);
  assert.deepEqual(firstDifference(...records),pair.first_difference);
  assert.equal(pair.first_difference.baseline_tick,23);
  assert(!JSON.stringify(pair.baseline.trace).includes('observation'));
  assert.deepEqual(JSON.parse(saved).cases.find(p=>p.change==='regression').first_difference,pair.first_difference);
  assert.match(await fs.readFile(path.join(exported,'comparison.md'),'utf8'),/派工不同 · 第 2 次 · T\+23 \/ T\+23/);
  for(const r of records) {
    assert.equal(r.evaluator_sha256,published.evaluator_sha256);
    assert.equal(r.runtime_digest,published.runtime_digest);
    assert(r.progress.claims.every(c=>c.action_receipt.status==='completed'&&c.completed_seq>c.assigned_seq));
    assert.equal(r.progress.choice.observation.tasks.length,2);
  }
  console.log('Paired worker runs, distinct verdicts, metrics and evidence passed.');

  const wh=await prepare(f,'warehouse');
  const conditional=structuredClone(wh.draft);
  conditional.plan.start={when:{match:'all',timeout:3,conditions:[
    {kind:'tick',op:'gte',value:20},{kind:'tick',op:'gte',value:2},
  ]}};
  const gated=await calibrate(f,conditional);
  assert.equal(gated.result.status,'failed');
  assert.equal(gated.result.error,'evaluation_reference_failed');
  assert(gated.result.results.length>0&&gated.result.results.every(r=>r.verdict==='invalid_case'&&!r.first_offer));
  const blockedInput={...gated.params,calibration_id:gated.result.id,request_id:randomUUID(),confirm_changes:true};
  assert.equal((await admin('releases',blockedInput,409)).code,'evaluation_calibration_required');
  conditional.plan.start.when.match='any';
  const opened=await calibrate(f,conditional);
  assert.equal(opened.result.status,'passed');
  assert(opened.result.results.every(r=>r.first_offer.tick===2));
  console.log('All/any opening conditions, timeout and impossible case rejection passed.');
  const w=await publish(f,wh.draft);
  const strategies=await Promise.all(['adaptive','early','serial','immediate'].map(policy=>register(f,policy,{evaluation_protocol:protocol,policy})));
  const warehouse=await batch(f,w.published,strategies);
  for(const worker of strategies){
    const r=await runWorker({...reference,candidateId:worker.candidate.id,call:worker.call,batchId:warehouse.id});
    assert.equal(r.executed,1);
  }
  const scheduling=await request(boardPath+warehouse.id);
  const measured=strategies.map(s=>scheduling.trials.find(t=>s.candidate.id===t.candidate_id));
  assert.deepEqual(measured.map(t=>t.reason),['requirements_met','early_assignment','overlap_missing','overlap_missing']);
  assert.deepEqual(measured[0].overlap_ticks,[20,21,22,23]);
  assert.equal(measured[3].overlap_ticks.length,0);
  const synced=await admin('runs/'+measured[0].run_id+'/evidence');
  assert(synced.progress.waits.some(w=>w.observed&&w.end_tick>w.start_tick));
  assert(scheduling.entries.every(e=>e.decisions===null&&e.decision_reach_rate===null));
  console.log('Warehouse work intervals and early closure passed.');

  const routes=structuredClone(wh.draft);
  routes.plan.task_ids.unshift('backup');
  routes.goals={min_completed:3,last_task:'verify',exclusion:{center:[50,63],radius:1.5}};
  const blocked=structuredClone(routes);
  blocked.goals.exclusion.center=[40,61];
  assert.equal((await admin('preflight',{draft:blocked},409)).code,'evaluation_exclusion_spawn');
  const multiple=await publish(f,routes);
  const reverse=await register(f,'reversed',{evaluation_protocol:protocol,policy:'serial_reverse'});
  const versions=[strategies[2],reverse,b,strategies[1]];
  const open=await batch(f,multiple.published,versions);
  for(const worker of versions){
    await runWorker({...reference,candidateId:worker.candidate.id,call:worker.call,batchId:open.id});
  }
  const routeBoard=await request(boardPath+open.id);
  const trialsByOrder=versions.map(s=>routeBoard.trials.find(t=>t.candidate_id===s.candidate.id));
  assert.deepEqual(trialsByOrder.map(t=>t.reason),['requirements_met','requirements_met','entered_exclusion','early_assignment']);
  const proofs=await Promise.all(trialsByOrder.map(t=>admin('runs/'+t.run_id+'/evidence')));
  assert.deepEqual(proofs.slice(0,2).map(p=>p.progress.claims.map(c=>c.task_id)),
    [['scan-w','scan-e','verify'],['scan-e','scan-w','verify']]);
  assert(proofs.every(p=>p.progress.zone_frames===p.progress.tick+1));
  assert(proofs[2].progress.first_zone_hit.tick>0);
  assert.equal(proofs[2].progress.first_offer.observation.device_positions.length,2);
  console.log('Warehouse optional targets, two legal orders, exclusion and premature closing passed.');

  // A platform incident can be retried, with its original run retained.
  const incident=await batch(f,w.published,[a]);
  const incidentWork=(await a.call('list_evaluation_trials',{batch_id:incident.id})).trials[0];
  const lost=await a.call('start_evaluation_trial',{trial_id:incidentWork.id,protocol});
  const observer=await request('/runs/v1/runs/'+lost.run_id+'/observer',operator,{});
  f.relay.loseSession(observer.sessionId);
  await assert.rejects(a.call('advance',{run_id:lost.run_id,control_epoch:lost.control_epoch,
    request_id:randomUUID(),expected_revision:lost.world_revision,max_ticks:10}),/world_session_lost/);
  const getIncident=()=>request(boardPath+incident.id);
  const invalidRun=await waitFor(async()=>{const r=await getIncident();return r.finished===1&&r});
  assert.equal(invalidRun.trials[0].verdict,'invalid_platform');
  assert.equal(invalidRun.entries[0].valid,0);
  assert.equal(invalidRun.entries[0].success_rate,null);
  const retryPath='/leaderboard/v1/trials/'+incidentWork.id+'/retry';
  await request(retryPath,operator,{expected_attempt:0});
  await request(retryPath,operator,{expected_attempt:0});
  await runWorker({...reference,batchId:incident.id});
  const retried=await getIncident();
  assert.equal(retried.trials[0].attempt,1);
  assert.equal(retried.trials[0].verdict,'pass');
  assert.equal(retried.trials[0].previous_attempts[0].run_id,lost.run_id);
  await request(retryPath,operator,{expected_attempt:1},409);
  console.log('Platform-only retry with retained attempt and null rates passed.');

  const timeout=await publish(f,{...draft,budget:{...draft.budget,wall_seconds:12},decision:{...draft.decision,timeout_seconds:3}});
  const due=await batch(f,timeout.published,[a]);
  const expired=(await a.call('list_evaluation_trials',{batch_id:due.id})).trials[0];
  run=await a.call('start_evaluation_trial',{trial_id:expired.id,protocol});
  const id=run.run_id,control_epoch=run.control_epoch;
  const writeDue=()=>({run_id:id,control_epoch,expected_revision:run.world_revision,request_id:randomUUID()});
  run=(await a.call('advance',{...writeDue(),max_ticks:100})).run;
  await a.call('assign_task',{...writeDue(),agent_id,task_id:first});
  run.world_revision=(await a.call('submit_action',{agent_id,run_id:id,control_epoch,action:{...op(),taskId:first}})).world_revision;
  const dueAt=await a.call('advance',{...writeDue(),max_ticks:100});
  assert.equal(dueAt.stop_reason,'decision_required');
  const timed=await waitFor(async()=>{
    const evidence=await admin('runs/'+id+'/evidence');
    return evidence.status==='timeout'&&evidence;
  },15000);
  assert.equal(timed.result.verdict,'timeout');
  assert.equal(timed.result.reason,'decision_timeout');
  assert.equal(timed.progress.tick,23);
  console.log('Decision timeout with no incoming requests and no extra tick passed.');

  const pending=(await a.call('list_evaluation_trials',{batch_id:due.id})).trials.filter(t=>t.status==='pending');
  assert.equal(pending.length,3);
  const begin=trial=>a.call('start_evaluation_trial',{trial_id:trial.id,protocol});
  const race=await begin(pending[0]);
  const base={run_id:race.run_id,control_epoch:race.control_epoch};
  const send=revision=>({...base,request_id:randomUUID(),expected_revision:revision});
  const go=revision=>a.call('advance',{...send(revision),max_ticks:100,until:[]});
  await assert.rejects(a.call('advance',{...send(race.world_revision),control_epoch:base.control_epoch+1,max_ticks:1}),/control_epoch_conflict/);
  const ready=await go(race.world_revision);
  assert.equal(ready.end_tick,5);
  await a.call('assign_task',{...send(ready.run.world_revision),agent_id,task_id:first});
  const act={...base,agent_id,action:{requestId:randomUUID(),type:'execute_task',taskId:first,targetTick:6,expiresTick:80}};
  const actionReceipts=await Promise.all([a.call('submit_action',act),a.call('submit_action',act)]);
  assert.deepEqual(actionReceipts[0],actionReceipts[1]);
  const openChoice=await go(actionReceipts[0].world_revision);
  assert.equal(openChoice.end_tick,23);
  const {observation,world_revision}=await a.call('observe',{run_id:race.run_id,view:'coordinator'});
  const correct=observation.decision.sample.battery_milli_percent>=90000?yes:no;
  const competing=await Promise.allSettled([correct,correct===yes?no:yes].map(task_id=>
    a.call('assign_task',{...send(world_revision),agent_id,task_id})));
  assert.equal(competing.filter(r=>r.status==='fulfilled').length,1);
  const winner=competing.find(r=>r.status==='fulfilled').value;
  const stopped=await go(winner.world_revision);
  assert.equal(stopped.stop_reason,'action_required');assert.equal(stopped.executed,0);
  const quit=await begin(pending[1]);
  noSecrets(await a.call('cancel_run',{run_id:quit.run_id,control_epoch:quit.control_epoch,request_id:randomUUID()}));
  await waitFor(async()=> (await a.call('get_run',{run_id:quit.run_id})).status==='failed');
  const adminCancel=await begin(pending[2]);
  await request('/runs/v1/runs/'+adminCancel.run_id+'/commands/cancel_run',operator,
    {control_epoch:adminCancel.control_epoch,request_id:randomUUID()});
  const end=await waitFor(async()=>{const result=await request(boardPath+due.id);return result.finished===4&&result},25000);
  const [abandoned,cancelled,omission]=[quit,adminCancel,race].map(r=>end.trials.find(t=>t.run_id===r.run_id));
  assert.equal(abandoned.verdict,'fail');assert.equal(abandoned.reason,'candidate_abandoned');
  assert.equal(cancelled.verdict,'cancelled');assert.equal(end.entries[0].valid,3);
  assert.equal(end.entries[0].cancelled,1);assert.equal(end.entries[0].invalid,0);
  assert.equal(omission.stop_reason,'wall_budget_exhausted');
  assert.equal(omission.verdict,winner.decision.taskId===correct?'timeout':'fail');
  assert.equal(omission.execution_completed,false);
  const proof=await admin('runs/'+race.run_id+'/evidence');
  assert.equal(proof.progress.claims.length,2);
  assert.equal(proof.progress.choice.selected,winner.decision.taskId);
  assert.equal(proof.progress.claims[1].action_request,null);
  assert.equal(proof.progress.tick,23);
  await request('/leaderboard/v1/trials/'+omission.id+'/retry',operator,{expected_attempt:0},409);
  console.log('Competing choices, idempotent actions, execution omission and cancellation accounting passed.');
}
(async()=>{
  const f=await startEvaluationServer({includeScene:true,worldRelay});
  try{await tests(f)}finally{await f.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
