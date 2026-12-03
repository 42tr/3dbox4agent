'use strict';
const assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {startFixture}=require('../fixtures/leaderboard-server');
const {mcpClient}=require('../../scripts/run-transport-experiment');
const {runWorker,referenceAdapter}=require('../../scripts/leaderboard-worker');

(async()=>{
  const fixture=await startFixture(),{request,operator}=fixture;
  try{
    const suites=(await request('/leaderboard/v1/suites')).suites;
    assert.equal(suites.length,3);assert.deepEqual(suites.find(s=>s.id==='transport-interruption-v1').seeds,[42]);
    await request('/leaderboard/v1/suites','invalid',undefined,401);
    const a=await request('/runs/v1/integrations',operator,{label:'Reference agent'}),b=await request('/runs/v1/integrations',operator,{label:'Cancelled agent'});
    await request('/leaderboard/v1/candidates',a.token,undefined,403);
    const draft={integration_id:a.integration.id,agent_name:'Reference Agent',agent_version:'v1',provider:'builtin',model:'none',model_version:'none',settings:{policy:'nearest'}};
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
    const result=await runWorker({call:callA,candidateId:candidate.id,adapter:referenceAdapter,reference:true,log:()=>{}});
    assert.equal(result.executed,1);assert.equal(result.infrastructure_errors,0);
    board=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(board.ranked,true);assert.equal(board.finished,2);
    const winner=board.entries.find(e=>e.candidate.id===candidate.id),loser=board.entries.find(e=>e.candidate.id===cancelled.id);
    assert.equal(winner.rank,1);assert.equal(winner.successful,1);assert.equal(winner.input_tokens,0);assert.equal(winner.cost_usd,0);
    assert.equal(loser.rank,2);assert.equal(loser.expected,1);assert.equal(loser.success_rate,0);assert.equal(loser.cost_usd,null);
    const successful=board.trials.find(t=>t.candidate_id===candidate.id);
    assert.equal(board.trials.find(t=>t.candidate_id===cancelled.id).reason,'cancelled');
    assert.equal(successful.archive_status,'ready');assert(successful.tool_calls>0);assert(successful.experiment_score.interrupted);
    assert.equal((await request('/runs/v1/runs/'+successful.run_id+'/report')).format,'3dbox-prototype-v1');
    await assert.rejects(callA('report_evaluation_usage',{trial_id:successful.id,input_tokens:100,output_tokens:1}),/usage_already_reported/);
    await assert.rejects(callA('report_evaluation_usage',{trial_id:successful.id,input_tokens:-1,output_tokens:0}),/invalid_arguments/);
    await fixture.restartControl();
    const persisted=await request('/leaderboard/v1/batches/'+batch.id);
    assert.equal(persisted.ranked,true);assert.deepEqual(persisted.entries,board.entries);
    console.log('leaderboard integration: immutable setup, scoped MCP work, idempotent starts, authoritative ranking, cancellation, usage, replay and restart passed');
  }finally{await fixture.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
