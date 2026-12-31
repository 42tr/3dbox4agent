'use strict';

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const agent_id='rover-1';
const localView = {view:'agent',agent_id};
const direction = (bearingDeg,distanceM=30) => ({type:'move',direction:{bearingDeg,distanceM}});
const action = (tick,fields) => ({requestId:randomUUID(),targetTick:tick+1,expiresTick:tick+20,...fields});
const deltas = [[0,-1],[1,0],[0,1],[-1,0]];

function privateMap(value) {
  assert(!/"(?:maze_state|open|trail|obstacles|route|tasks|returnEnergyEstimate|waypoints|shortest_distance_m|maze_score|observer_token|admin_token)"\s*:/.test(JSON.stringify(value)),
    'the exploration response revealed the map, score, or a privileged view');
}

async function exploreGarden(call,{run_id,control_epoch},combined=false){
  const read=()=>call('observe',{run_id,...localView});
  const base={run_id,control_epoch};
  const submit=a=>call('submit_action',{...base,agent_id,action:a});
  const advance=(revision,max_ticks=4)=>({...base,expected_revision:revision,request_id:randomUUID(),max_ticks,until:['action_finished','failure']});
  // Depth-first exploration with a private stack. No map, seed or target
  // coordinates are used in the choice of direction.
  const seen=new Set(), stack=[], visited=[];
  let run=await call('get_run',{run_id});
  let next;
  for(let i=0;i<1000&&run.status==='running';i++){
    const {observation:o,world_revision}=next??await read();
    next=undefined;
    privateMap(o);
    assert.equal(o.tick,run.tick);
    if(o.pending_action){
      run=(await call('advance',advance(world_revision))).run;
      continue;
    }
    const {x,y}=o.position;
    let command;
    if(o.at_exit){
      assert.deepEqual(o.moves,[]);
      if(!o.exit_assigned){
        assert(run.next_actions.includes('box_assign_task'));
        const a=await call('assign_task',{...base,agent_id,task_id:'exit',request_id:randomUUID(),expected_revision:world_revision});
        assert.equal(a.decision.status,'accepted');
        assert.equal((await read()).observation.exit_assigned,true);
      }
      command={type:'work_task',taskId:'exit'};
    }else{
      const distance=Math.max(...o.moves.map(m=>m.distanceM));
      const choices=o.moves.filter(m=>m.distanceM===distance);
      visited.push({x,y,moves:choices,tick:o.tick});
      seen.add([x,y].join(','));
      let step=choices.find(m=>{
        const [dx,dy]=deltas[m.bearingDeg/90];
        return !seen.has([x+dx*distance,y+dy*distance].join(','));
      });
      if(step)stack.push((step.bearingDeg+180)%360);
      else{
        const back=stack.pop();
        step=choices.find(m=>m.bearingDeg===back);
      }
      assert(step,'no path to the gate or back to a known junction');
      command={type:'move',direction:step};
    }
    if(combined&&command.type==='move'){
      next=await call('step',{...base,agent_id,expected_revision:world_revision,action:action(o.tick,command)});
      run=next.run;
      if(run.status==='running'){
        privateMap(next);
        assert.equal(next.observation.tick,run.tick);
      }
      continue;
    }
    const submitted=await submit(action(o.tick,command));
    assert.equal(submitted.action.status,'pending');
    const advanced=await call('advance',advance(submitted.world_revision));
    run=advanced.run;
    if(run.status==='running')privateMap(advanced);
  }
  // The World verifies the full journal before returning a large replay.
  for(let i=0;i<1900&&run.status==='stopping';i++){
    await delay(100);
    run=await call('get_run',{run_id});
  }
  assert.equal(run.status,'completed');
  assert.equal(run.result.success,true);
  assert.equal(run.result.reason,'objective_satisfied');
  assert.equal(run.archive_status,'ready');
  return {run,visited};
}

module.exports={exploreGarden,privateMap,localView,direction,action,deltas};
