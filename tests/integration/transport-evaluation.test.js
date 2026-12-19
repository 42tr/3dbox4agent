'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {startFixture} = require('../fixtures/leaderboard-server');
const {mcpClient,driveRun} = require('../../scripts/run-transport-experiment');
const {runWorker} = require('../../scripts/leaderboard-worker');
const {compareBoard} = require('../../packages/control/src/evaluation-report');
const nearest = require('../../examples/evaluation/nearest');
const delayed = require('../../examples/evaluation/delayed');

(async () => {
  const fixture = await startFixture();
  try {
    const {operator,request} = fixture;
    const post = (route,data,code=200) => request(route,operator,data,code);
    const endpoint = '/leaderboard/v1/suites';
    const scene = structuredClone(require('../../packages/world/scenes/industrial-park-v2.json'));
    const input = {scene, name:'东侧取货路线'};
    const demo = await post('/runs/v1/integrations',{label:'Temporary',transport_demo:true});
    assert.equal(demo.integration.max_concurrency,1);
    assert.equal(demo.integration.max_wall_seconds,300);
    const restricted = mcpClient(fixture.controlBase+'/mcp/control',demo.token);
    await assert.rejects(restricted('create_run',{request_id:'not-demo',scene_id:'industrial-park-v2',
      objective:{type:'scene_completed',instruction:'完成任务'},config:{max_wall_seconds:300}}),/forbidden/);
    const rejected = await post('/leaderboard/v1/candidates',{integration_id:demo.integration.id,agent_name:'Temporary',
      agent_version:'v1',provider:'builtin',model:'none',model_version:'none'},404);
    assert.equal(rejected.code,'integration_not_found');
    const revoke = await fetch(fixture.controlBase+'/runs/v1/integrations/'+demo.integration.id,
      {method:'DELETE',headers:{authorization:'Bearer '+operator}});
    assert.equal(revoke.status,200);
    const user = await post('/runs/v1/integrations',{label:'Test driver'});
    assert.deepEqual((await request('/runs/v1/integrations')).integrations,[user.integration]);
    await request(endpoint,user.token,input,403);
    for (const [change,code] of [
      [s => s.agents.pop(), 'invalid_transport_devices'],
      [s => s.tasks[2].target = [1,2], 'invalid_transport_tasks'],
      [s => s.resource.warehouse = [30,60], 'transport_route_blocked'],
      [s => s.resource.warehouse = s.resource.site, 'invalid_transport_route'],
      [s => s.obstacles.pop(), 'invalid_transport_template'],
    ]) {
      const draft = structuredClone(input);
      change(draft.scene);
      assert.equal((await post(endpoint,draft,409)).code, code);
    }
    scene.resource.warehouse = [70,102];
    const suite = await post(endpoint,input);
    assert.equal((await post(endpoint,input)).id,suite.id);
    scene.resource.warehouse = [71,102];
    assert.notEqual((await post(endpoint,input)).id,suite.id);
    await fixture.restartControl();
    const catalog = await request(endpoint);
    assert.deepEqual(catalog.suites.find(s=>s.id===suite.id),suite);
    assert.deepEqual(suite.config.transport_route.warehouse,[70,102]);
    const candidate = version => post('/leaderboard/v1/candidates',{integration_id:user.integration.id,
      agent_name:'Dispatch',agent_version:version,provider:'builtin',model:'none',model_version:'none'});
    const ids = [(await candidate('nearest')).id,(await candidate('delayed')).id];
    const batch = await post('/leaderboard/v1/batches',{name:'三种子两轮',request_id:'matrix',
      suite_id:suite.id,candidate_ids:ids,repetitions:2});
    const other = await post('/leaderboard/v1/batches',{name:'其他批次',request_id:'other',
      suite_id:'transport-interruption-v1',candidate_ids:ids,repetitions:1});
    const call = mcpClient(fixture.consoleBase+'/control/mcp/control',user.token);
    const page = await call('list_evaluation_trials',{candidate_id:ids[0],batch_id:batch.id,limit:2});
    const tail = await call('list_evaluation_trials',{candidate_id:ids[0],batch_id:batch.id,cursor:page.next_cursor});
    assert.equal(page.trials.length,2);
    assert.equal(tail.trials.length,4);
    assert.equal(tail.next_cursor,null);
    assert.equal(new Set([...page.trials,...tail.trials].map(t=>t.id)).size,6);
    assert([...page.trials,...tail.trials].every(t=>t.batch_id===batch.id && t.candidate_id===ids[0]));
    await assert.rejects(call('list_evaluation_trials',{limit:101}),/invalid_arguments/);
    const execute = (i,adapter) => runWorker({call,adapter,candidateId:ids[i],batchId:batch.id,log:()=>{}});
    let count = 0, lost;
    // Simulate process loss after one finished trial and a committed assignment,
    // before the matching device action has been submitted.
    await assert.rejects(execute(0, async ctx => {
      if (!count++) return nearest(ctx);
      lost = ctx.run.run_id;
      return nearest({...ctx,call:async (tool,args) => {
        const result = await call(tool,args);
        if (tool === 'assign_task') throw Error('connection lost');
        return result;
      }});
    }),/connection lost/);
    const read = id => request('/leaderboard/v1/batches/'+id);
    const partial = await read(batch.id);
    assert.equal(partial.finished,1);
    const finishedId = partial.trials.find(t=>t.status==='completed').run_id;
    assert.equal((await execute(0,nearest)).executed,5);
    assert.equal((await execute(0,nearest)).executed,0);
    assert.equal((await execute(1,delayed)).executed,6);
    const board = await read(batch.id);
    assert.equal(board.finished,12);
    assert.equal(board.ranked,true);
    assert.equal(new Set(board.trials.map(t=>t.run_id)).size,12);
    assert(board.trials.every(t=>t.status==='completed' && t.attempt===0 && t.archive_status==='ready'));
    assert(board.trials.some(t=>t.run_id===lost));
    assert(board.trials.some(t=>t.run_id===finishedId));
    assert((await read(other.id)).trials.every(t=>t.status==='pending'));
    const published = await (await fetch(fixture.controlBase+'/leaderboard/v1/public/batches/'+batch.id)).json();
    const report = compareBoard(published,...ids);
    assert.deepEqual(report,compareBoard(board,...ids));
    assert.equal(report.summary.regressions,6);
    assert.equal(report.summary.distribution.reassignment_delay.median,7);
    assert.equal(report.summary.incomplete,0);
    const out = path.join(fixture.dir,'public-export');
    const {stdout} = await promisify(execFile)(process.execPath,['scripts/evaluate-comparison.js',
      '--batch',batch.id,'--baseline',ids[0],'--candidate',ids[1],'--out',out],{env:{...process.env,
        BOX_CONTROL_URL:fixture.consoleBase+'/control',BOX_CONSOLE_URL:'',BOX_CONTROL_TOKEN:''}});
    assert.equal(JSON.parse(stdout).exit_code,0);
    const exported = JSON.parse(await fs.readFile(path.join(out,'comparison.json'),'utf8'));
    assert.equal(exported.status,'regression');
    assert.deepEqual(exported.summary,report.summary);
    assert.deepEqual(exported.transport_route.warehouse,[70,102]);
    assert(exported.cases[0].candidate.replay.reassignment.href.startsWith(fixture.consoleBase+'/#run='));
    for (const row of report.cases) {
      assert.equal(row.deltas.reassignment_delay,7);
      assert.equal(row.baseline.replay.fault.tick,50);
      assert.equal(row.candidate.replay.reassignment.tick,57);
      assert(row.candidate.replay.reassignment.href.endsWith('&event='+row.candidate.replay.reassignment.seq));
    }
    const archive = await request('/runs/v1/runs/'+lost+'/report');
    assert.deepEqual(archive.config.scene.resource.warehouse,[70,102]);
    assert.deepEqual(archive.frames[0].part.position,[70,102]);
    // Finishing the work order cannot bypass the requested interruption.
    const late = await post('/leaderboard/v1/batches',{name:'故障后首次派车',request_id:'late',
      suite_id:'transport-interruption-v2',candidate_ids:[ids[0]],repetitions:1});
    const trial = (await read(late.id)).trials[0];
    const initial = await call('start_evaluation_trial',{trial_id:trial.id});
    const ended = await driveRun(call,initial,(tasks,view)=>tasks.filter(t=>t.id!=='deliver' || view.tick>=50));
    assert.equal(ended.status,'failed');
    assert.equal(ended.experiment_score.completed,true);
    assert.equal(ended.experiment_score.interrupted,false);
    assert.equal((await read(late.id)).trials.find(t=>t.id===trial.id).reason,'transport_interruption_missing');
    console.log('Transport: 12 unique trials, interruption/resumption, immutable custom route, six +7 tick regressions passed');
  } finally { await fixture.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
