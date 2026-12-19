'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {startFixture}=require('../fixtures/leaderboard-server');
const {mcpClient}=require('../../scripts/run-transport-experiment');
const {runWorker,referenceAdapter}=require('../../scripts/leaderboard-worker');

(async()=>{
  const fixture=await startFixture(),{request,operator}=fixture;
  try{
    const suites=(await request('/leaderboard/v1/suites')).suites;
    assert.equal(suites.length,4);assert.deepEqual(suites.find(s=>s.id==='transport-interruption-v2').seeds,[42,43,44]);assert.deepEqual(suites.find(s=>s.id==='transport-interruption-v1').seeds,[42]);
    await request('/leaderboard/v1/suites','invalid',undefined,401);
    const a=await request('/runs/v1/integrations',operator,{label:'Reference agent'}),b=await request('/runs/v1/integrations',operator,{label:'Cancelled agent'});
    await request('/leaderboard/v1/candidates',a.token,undefined,403);
    const draft={integration_id:a.integration.id,agent_name:'Reference Agent',agent_version:'v1',provider:'builtin',model:'none',model_version:'none',settings:{policy:'nearest',api_key:'DO_NOT_PUBLISH'}};
    const candidate=await request('/leaderboard/v1/candidates',operator,draft);
    assert.equal((await request('/leaderboard/v1/candidates',operator,draft)).id,candidate.id);
    const cancelled=await request('/leaderboard/v1/candidates',operator,{...draft,integration_id:b.integration.id,agent_name:'Cancelled Agent'});
    const input={request_id:'integration-evaluation',name:'运输中断对比',suite_id:'transport-interruption-v1',candidate_ids:[candidate.id,cancelled.id],repetitions:1};
    const batch=await request('/leaderboard/v1/batches',operator,input);
    assert.equal((await request('/leaderboard/v1/batches',operator,input)).id,batch.id);
    await request('/leaderboard/v1/batches',operator,{...input,name:'changed'},409);
    let board=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(board.expected,2);assert.equal(board.ranked,false);assert.equal(board.entries[0].rank,null);
    const callA=mcpClient(fixture.controlBase+'/mcp/control',a.token),callB=mcpClient(fixture.controlBase+'/mcp/control',b.token);
    const workA=await callA('list_evaluation_trials',{candidate_id:candidate.id}),workB=await callB('list_evaluation_trials',{});
    assert.equal(workA.trials.length,1);assert.equal(workB.trials.length,1);assert(!JSON.stringify(workA).includes(cancelled.id));
    await assert.rejects(callB('start_evaluation_trial',{trial_id:workA.trials[0].id}),/forbidden/);
    const run=await callB('start_evaluation_trial',{trial_id:workB.trials[0].id});
    assert.equal(run.config.seed,42);assert.equal(run.config.max_ticks,1000);assert.equal(run.evaluation.candidate_id,cancelled.id);
    assert.equal((await callB('start_evaluation_trial',{trial_id:workB.trials[0].id})).run_id,run.run_id);
    await assert.rejects(callB('report_evaluation_usage',{trial_id:workB.trials[0].id,input_tokens:10,output_tokens:5}),/evaluation_not_finished/);
    await callB('cancel_run',{run_id:run.run_id,control_epoch:run.control_epoch,request_id:'cancel-evaluation'});
    for(let i=0;i<40;i++){if((await callB('get_run',{run_id:run.run_id})).status==='cancelled')break;await delay(250)}
    await request('/leaderboard/v1/trials/'+workB.trials[0].id+'/retry',operator,{expected_attempt:0},409);
    const worker={candidateId:candidate.id,batchId:batch.id,usageDir:path.join(fixture.dir,'usage'),
      adapter:referenceAdapter,reference:true,log:()=>{}};
    let sent;
    await assert.rejects(runWorker({...worker,call:async(name,args)=>{
      if(name==='report_evaluation_usage'){sent=args;throw Error('usage delivery interrupted');}
      return callA(name,args);
    }}),/delivery interrupted/);
    const before=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(before.entries.find(e=>e.candidate.id===candidate.id).usage_samples,0);
    assert.equal(before.entries.find(e=>e.candidate.id===candidate.id).cost_usd,null);
    assert.equal(sent.run_id,before.trials.find(t=>t.candidate_id===candidate.id).run_id);
    assert.equal(sent.attempt,0);
    await assert.rejects(callA('report_evaluation_usage',{...sent,attempt:1}),/evaluation_attempt_conflict/);
    await assert.rejects(callA('report_evaluation_usage',{...sent,run_id:run.run_id}),/evaluation_run_conflict/);
    await fixture.restartControl();
    const result=await runWorker({...worker,call:callA});
    assert.equal(result.executed,0);assert.equal(result.infrastructure_errors,0);
    await callA('report_evaluation_usage',sent);
    board=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(board.ranked,true);assert.equal(board.finished,2);
    const winner=board.entries.find(e=>e.candidate.id===candidate.id),loser=board.entries.find(e=>e.candidate.id===cancelled.id);
    assert.equal(winner.rank,1);assert.equal(winner.successful,1);assert.equal(winner.input_tokens,0);assert.equal(winner.cost_usd,0);
    assert.equal(winner.usage_samples,1);
    assert.equal(loser.rank,2);assert.equal(loser.expected,1);assert.equal(loser.success_rate,0);assert.equal(loser.cost_usd,null);
    assert.equal(board.scoring_policy.version,'composite-v2');
    assert(winner.score.total>70);assert(loser.score.total<=10);
    for(const row of board.entries)assert(Math.abs(row.score.total-['acceptance','completion','elapsed','ticks','tools'].reduce((sum,key)=>sum+row.score[key],0))<1e-8);
    for(const route of ['/leaderboard/v1/public/suites','/leaderboard/v1/public/batches','/leaderboard/v1/public/batches/'+batch.id]){
      const response=await fetch(fixture.controlBase+route);assert.equal(response.status,200);assert(!JSON.stringify(await response.json()).includes('DO_NOT_PUBLISH'));
    }
    const publicResponse=await fetch(fixture.consoleBase+'/control/leaderboard/v1/public/batches/'+batch.id);
    assert.equal(publicResponse.status,200);
    const published=await publicResponse.json();assert.equal(published.ranked,true);assert.equal(published.finished,board.finished);
    assert.deepEqual(published.entries.map(e=>[e.candidate.id,e.rank,e.successful,e.success_rate]),board.entries.map(e=>[e.candidate.id,e.rank,e.successful,e.success_rate]));
    assert.deepEqual(published.scoring_policy,board.scoring_policy);assert.deepEqual(published.entries.map(e=>e.score),board.entries.map(e=>e.score));
    assert(!JSON.stringify(published).includes('integration_id'));assert(!JSON.stringify(published).includes('settings'));
    assert(JSON.stringify(board).includes('DO_NOT_PUBLISH'));
    for(const route of ['/leaderboard/v1/candidates','/leaderboard/v1/batches','/runs/v1/integrations','/runs/v1/runs'])assert.equal((await fetch(fixture.controlBase+route)).status,401);
    for(const route of ['/leaderboard/v1/candidates','/leaderboard/v1/batches','/leaderboard/v1/trials/'+workB.trials[0].id+'/retry','/leaderboard/v1/public/batches'])assert.equal((await fetch(fixture.controlBase+route,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,401);
    assert.equal((await fetch(fixture.controlBase+'/leaderboard/v1/public/suites',{headers:{origin:'https://attacker.example'}})).status,403);
    assert.equal((await fetch(fixture.consoleBase+'/console-api/leaderboard/v1/batches')).status,401);
    const successful=board.trials.find(t=>t.candidate_id===candidate.id);
    assert.equal(board.trials.find(t=>t.candidate_id===cancelled.id).reason,'cancelled');
    assert.equal(successful.archive_status,'ready');assert(successful.tool_calls>0);assert(successful.experiment_score.interrupted);
    assert.equal((await request('/runs/v1/runs/'+successful.run_id+'/report')).format,'3dbox-prototype-v1');
    await assert.rejects(callA('report_evaluation_usage',{trial_id:successful.id,input_tokens:100,output_tokens:1}),/usage_already_reported/);
    await assert.rejects(callA('report_evaluation_usage',{trial_id:successful.id,input_tokens:-1,output_tokens:0}),/invalid_arguments/);
    const reportRoute='/leaderboard/v1/trials/'+workB.trials[0].id+'/execution-report',report={run_id:run.run_id,outcome:'unsupported_protocol',evidence_sha256:'a'.repeat(64)};
    assert.equal((await fetch(fixture.controlBase+reportRoute,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(report)})).status,401);
    await request(reportRoute,b.token,report,403);
    await request('/leaderboard/v1/trials/'+successful.id+'/execution-report',operator,{...report,run_id:successful.run_id},409);
    await request(reportRoute,operator,{...report,evidence_sha256:'invalid'},409);
    await request(reportRoute,operator,report);await request(reportRoute,operator,report);
    await request(reportRoute,operator,{...report,outcome:'agent_execution_error'},409);
    board=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(board.entries.find(e=>e.candidate.id===cancelled.id).rank,null);
    assert.equal(board.entries.find(e=>e.candidate.id===candidate.id).rank,1);
    const checked=await (await fetch(fixture.controlBase+'/leaderboard/v1/public/batches/'+batch.id)).json();
    assert.equal(checked.trials.find(t=>t.candidate_id===cancelled.id).execution_report.outcome,'unsupported_protocol');
    assert.equal(checked.trials.find(t=>t.candidate_id===cancelled.id).execution_report.source,'operator_reported');
    await fixture.restartControl();
    const persisted=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(persisted.ranked,true);assert.deepEqual(persisted.entries,board.entries);
    console.log('leaderboard integration: immutable setup, scoped MCP work, idempotent starts, authoritative ranking, cancellation, usage, replay and restart passed');
  }finally{await fixture.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
