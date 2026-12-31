'use strict';

// Release-only stress case. Drive half a corridor, reverse, and repeat so
// action 1,001 is required and the full 3,600-tick budget is exercised.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');
const {action,localView}=require('../fixtures/maze-explorer.cjs');
const {unwrapArchive,MAX_BYTES}=require('../../packages/world/src/replay');
const {archiveForExport,archiveBlob}=require('../../packages/console/src/replay-files');

(async()=>{
  const server=await startEvaluationServer({releaseOnly:true});
  const {request,operator}=server;
  try{
    const root='/runs/v1/invitations';
    // 99 units can cover all 10,800 m. A rover starting at 88 units
    // reaches the physical low battery threshold on action 1,730.
    const lowBattery=process.argv[2]==='low-battery';
    const expectedActions=lowBattery?1730:1800;
    const inv=await request(root,operator,{scene_id:'garden-maze-v1',seed:lowBattery?42:19999,physics_mode:'kinematic',
      maze_mode:'explore',maze_difficulty:'hard'});
    const grant=await request(root+'/claim',inv.code,{request_id:randomUUID()});
    const {run_id,control_epoch}=grant.run;
    const tool=(name,input)=>request(root+'/tools/box_'+name,grant.access_token,{run_id,...input});
    let state=await tool('observe',localView);
    const first=state.observation.moves.find(m=>m.distanceM===6);
    for(let n=1;n<=expectedActions;n++){
      const bearing=(first.bearingDeg+(n%2?0:180))%360;
      const direction=state.observation.moves.find(m=>m.bearingDeg===bearing&&m.distanceM===6);
      assert(direction,'no half move at action '+n);
      state=await tool('step',{control_epoch,agent_id:localView.agent_id,expected_revision:state.world_revision,
        action:action(state.tick,{type:'move',direction})});
      assert.equal(state.tick,n*2);
      assert.equal(state.run.budget.remaining_actions,1800-n);
      assert.equal(state.run.budget.remaining_ticks,3600-2*n);
      if(n<expectedActions)assert.equal(state.run.status,'running',JSON.stringify(state.run.result));
      if(n%300===0||n===1001)console.log('Garden actions',n,'tick',state.tick);
    }
    assert.equal(state.run.status,'stopping');
    if(lowBattery){
      assert.equal(state.run.result.reason,'low_battery');
      assert.equal(state.observation.battery,4.96);
    }else assert.equal(state.run.reason,'tick_budget_exhausted');
    let view;
    for(let n=0;n<400;n++){
      view=await request(root+'/'+inv.id);
      if(view.archive_status!=='pending')break;
      await delay(500);
    }
    assert.equal(view.status,lowBattery?'failed':'timeout');
    assert.equal(view.archive_status,'ready');
    const report=await request('/runs/v1/runs/'+run_id+'/report');
    assert.equal(report.coverage.start,'complete',JSON.stringify(report.coverage));
    const loaded=unwrapArchive(report);
    const {frames}=loaded.archive;
    const download=archiveForExport(report,loaded);
    assert(download.frames===report.frames,'export should reuse the compact archive frames');
    const blob=archiveBlob(download);
    assert(blob.size>0&&blob.size<=MAX_BYTES);
    assert.equal(frames.length,1+expectedActions*3);
    assert.equal(frames.at(-1).tick,expectedActions*2);
    assert.equal(frames.at(-1).actions.length,expectedActions);
    assert.equal(frames.at(-1).actions.at(-1).status,'completed');
    console.log(lowBattery?'Physical low battery stop':'Full garden budget', 'with continuous replay and final action passed');
  }finally{await server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
