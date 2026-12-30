'use strict';

// Only the verifier may read the completed archive. The pilot has the same
// local observation, action receipts and revision checks as a remote Agent.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {buildSync} = require('esbuild');
const vm = require('node:vm');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {mcpClient} = require('../../packages/control/src/mcp-client');
const {objective} = require('../../packages/control/schemas/garden-exploration.v1.json');
const root = '/runs/v1/invitations', scene_id = 'garden-maze-v1', agent_id = 'rover-1';
const config = {seed:42,physics_mode:'kinematic',maze_mode:'explore',execution_mode:'primitive'};
const offer = {scene_id,seed:42,physics_mode:'kinematic',maze_mode:'explore'};
const {exploreGarden,privateMap,localView,direction,action,deltas}=require('../fixtures/maze-explorer.cjs');
const ui = {module:{exports:{}}};
vm.runInNewContext(buildSync({entryPoints:['packages/console/src/maze-view.ts'],format:'cjs',write:false}).outputFiles[0].text,ui);
const {explorationView}=ui.module.exports;

async function pilot(call,initial,replace) {
  const {run_id,control_epoch}=initial;
  assert.equal(initial.config.execution_mode,'primitive');
  assert.deepEqual(initial.objective.task_ids,['exit']);
  privateMap(initial);
  const read=()=>call('observe',{run_id,...localView});
  const base={run_id,control_epoch};
  const submit=a=>call('submit_action',{...base,agent_id,action:a});
  const advance=(revision,max_ticks=4)=>({...base,expected_revision:revision,request_id:randomUUID(),max_ticks,until:['action_finished','failure']});
  const first=await read();
  const pose=first.observation.position;
  assert.deepEqual(pose,{x:128,y:248});
  privateMap(first);
  const toExit={...base,agent_id,task_id:'exit',expected_revision:first.world_revision,request_id:randomUUID()};
  await assert.rejects(()=>call('assign_task',toExit),{code:'maze_exit_not_ready'});
  await assert.rejects(()=>submit(action(0,direction(180))),{code:'maze_move_not_available'});
  await assert.rejects(()=>submit(action(0,{type:'work_task',taskId:'exit'})),{code:'maze_exit_not_ready'});
  if(replace){
    const a=action(0,direction(first.observation.moves[0].bearingDeg,15));
    const receipt=await submit(a);
    assert.equal(receipt.action.status,'pending');
    assert.deepEqual(await submit(a),receipt);
    await assert.rejects(()=>submit(action(0,direction(0))),{code:'maze_action_pending'});
    const advanceBody=advance(receipt.world_revision,1);
    const partial=await call('advance',advanceBody);
    assert.deepEqual(partial.run.next_actions,['box_observe','box_advance']);
    assert.deepEqual(await call('advance',advanceBody),partial);
    assert.equal(partial.run.tick,1);
    await replace();
    const progress=await read();
    assert.equal(progress.observation.pending_action.requestId,a.requestId);
    assert.deepEqual(progress.observation.moves,[]);
    assert.equal(progress.observation.tick,1);
    await call('advance',advance(progress.world_revision));
    const mid=(await read()).observation;
    assert.equal(mid.tick,2);
    assert.equal(mid.moves.length,2);
    assert(mid.moves.every(m=>m.distanceM===15));
    const back=mid.moves.find(m=>m.bearingDeg===(a.direction.bearingDeg+180)%360);
    const backReceipt=await submit(action(mid.tick,{type:'move',direction:back}));
    await call('advance',advance(backReceipt.world_revision));
    assert.deepEqual((await read()).observation.position,pose);
  }
  return exploreGarden(call,initial);
}

// Independently reconstruct the navigable graph from the recorded physical
// hedges, checking both local sensors and the reported optimal distance.
async function verify(server,{run,visited},extra=0) {
  const report=await server.request('/runs/v1/runs/'+run.run_id+'/report');
  const {maze_score:s}=report;
  const {frames}=require('../../packages/world/src/replay').unwrapArchive(report).archive;
  assert.equal(report.config.maze_mode,'explore');
  assert.deepEqual(s,run.maze_score);
  assert.equal(frames[0].tick,0);
  assert.equal(frames.at(-1).tick,run.tick);
  assert.equal(frames.at(-1).done,true);
  assert(frames.every(f=>f.agents[0].route.length<=1));
  assert(frames.at(-1).actions.every(a=>a.type==='work_task'||(a.type==='move'&&a.direction)));
  const walls=frames[0].obstacles;
  const legal=(x,y)=>deltas.flatMap(([dx,dy],i)=>{
    const inside=(a,b)=>a>=8&&b>=8&&a<=248&&b<=248;
    if(!inside(x+30*dx,y+30*dy))return [];
    const mx=x+15*dx,my=y+15*dy;
    return walls.some(o=>mx>=o.x&&mx<=o.x+o.w&&my>=o.y&&my<=o.y+o.h)?[]:[i*90];
  });
  for(const {x,y,moves,tick} of visited){
    assert.deepEqual(moves.map(m=>m.bearingDeg),legal(x,y));
    const view=explorationView(frames.find(f=>f.tick===tick));
    assert.equal(view.options.map(o=>o.name).join(),moves.map(m=>'北东南西'[m.bearingDeg/90]).join());
  }
  const final=explorationView(frames.at(-1));
  assert.equal(final.status,'已走出北门');
  assert.equal(final.distance,s.distance_m);
  assert.equal(final.repeated,s.repeated_distance_m);
  assert.equal(explorationView(frames[0]).segments.length,0);
  for(const f of frames){
    const view=explorationView(f);
    assert.equal(view.distance,Math.min(f.tick*7.5,s.distance_m));
    if(f.actions.some(a=>['pending','accepted'].includes(a.status)))assert.equal(view.options.length,0);
  }
  const queue=[[128,248]], distances=new Map([['128,248',0]]);
  let edges=0;
  for(const [x,y] of queue)for(const angle of legal(x,y)){
    edges++;
    const [dx,dy]=deltas[angle/90],next=[x+30*dx,y+30*dy];
    if(!distances.has(next.join(','))){
      distances.set(next.join(','),distances.get([x,y].join(','))+30);
      queue.push(next);
    }
  }
  assert.equal(distances.size,80);
  assert.equal(edges,79*2);
  assert.equal(s.shortest_distance_m,distances.get('128,8'));
  assert.equal(s.distance_m,visited.length*30+extra);
  assert.equal(s.elapsed_ticks,run.tick);
  assert(s.wrong_turns>0&&s.backtracks>0&&s.dead_ends>0&&s.repeated_distance_m>0);
  assert.equal(s.efficiency,s.shortest_distance_m/s.distance_m);
  console.log('seed',run.config.seed,'ticks',run.tick,'distance',s.distance_m,'wrong turns',s.wrong_turns,'backtracks',s.backtracks);
  return walls;
}

(async()=>{
  const server=await startEvaluationServer();
  const {operator,request}=server;
  try{
    for(const change of [{scene_id:'industrial-park-v2'},{physics_mode:'rapier'},{maze_mode:'unknown'}]){
      assert.equal((await request(root,operator,{...offer,...change},409)).code,'invalid_maze_config');
    }
    const inv=await request(root,operator,offer);
    let grant=await request(root+'/claim',inv.code,{request_id:randomUUID()});
    const variants=grant.tools.find(t=>t.name==='box_submit_action').inputSchema.properties.action.oneOf;
    assert.equal(variants.length,2);
    assert(variants.every(v=>v.properties.direction||v.properties.type.enum[0]==='work_task'));
    assert(!JSON.stringify(grant.instructions).includes('execute_task'));
    const invite=(name,input)=>request(root+'/tools/box_'+name,grant.access_token,input);
    for(const view of ['coordinator','equipment']){
      await assert.rejects(()=>invite('observe',{run_id:grant.run.run_id,agent_id,view}),{code:'invalid_arguments'});
    }
    const first=await pilot(invite,grant.run,async()=>{
      const {run_id}=grant.run, previous=grant.access_token;
      await server.restartControl();
      const resume=await request(root+'/'+inv.id+'/resume',operator,{run_id});
      grant=await request(root+'/claim',resume.code,{request_id:randomUUID()});
      assert.equal(grant.run.run_id,run_id);
      assert.equal(grant.run.tick,1);
      assert(grant.instructions.join('').includes('pending_action'));
      await request(root+'/tools/box_get_run',previous,{run_id},401);
    });
    const walls=await verify(server,first,30);
    assert.deepEqual((await request(root+'/'+inv.id)).maze_score,first.run.maze_score);

    const {token}=await request('/runs/v1/integrations',operator,{label:'Maze pilot'});
    const mcp=mcpClient(server.controlBase+'/mcp/control',token);
    const standard=await mcp('get_capabilities',{scene_id});
    assert.deepEqual(standard.execution_modes,['primitive']);
    assert(standard.scenes[0].direction_only&&!standard.scenes[0].obstacles);
    const plain=await mcp('create_run',{request_id:randomUUID(),scene_id,
      objective:{type:'scene_completed',instruction:'六站巡游'},config:{execution_mode:'agent',seed:42}});
    assert.equal(plain.config.execution_mode,'primitive');
    const legacy={run_id:plain.run_id,control_epoch:plain.control_epoch};
    for(const spec of [{type:'execute_task',taskId:'rose'},{type:'move',target:{x:68,y:176}}]){
      await assert.rejects(()=>mcp('submit_action',{...legacy,agent_id,action:action(0,spec)}),{code:'maze_direction_required'});
    }
    await mcp('cancel_run',{...legacy,request_id:randomUUID()});
    const caps=await mcp('get_capabilities',{scene_id,maze_mode:'explore'});
    assert.equal(caps.scenes[0].maze_mode,'explore');
    assert.match(caps.workflow,/pending_action/);
    assert.deepEqual(caps.physics_modes,['kinematic']);
    assert(!caps.scenes[0].obstacles);
    const create=changes=>mcp('create_run',{request_id:randomUUID(),scene_id,objective,config:{...config,...changes}});
    for(const change of [{physics_mode:'rapier'},{execution_mode:'agent'}]){
      await assert.rejects(()=>create(change),{code:'invalid_maze_config'});
    }
    const second=await create({seed:123});
    privateMap(second);
    const {run_id,control_epoch}=second;
    const task='/runs/v1/runs/'+run_id;
    await request(task+'/observer',token,{},403);
    await request(task+'/report',token,undefined,403);
    for(const args of [{view:'coordinator'},{agent_id,view:'equipment'},{...localView,include_device:true}]){
      await assert.rejects(()=>mcp('observe',{run_id,...args}),{code:'maze_local_view_only'});
    }
    const submit=fields=>mcp('submit_action',{run_id,agent_id,control_epoch,action:action(0,fields)});
    for(const fields of [direction(45),direction(0,28),{type:'move',target:{x:128,y:8}}]){
      await assert.rejects(()=>submit(fields),{code:'maze_move_not_available'});
    }
    await assert.rejects(()=>submit({type:'execute_task',taskId:'exit'}),{code:'maze_action_not_allowed'});
    await assert.rejects(()=>mcp('cancel_action',{run_id,agent_id,control_epoch,action_request_id:'test',request_id:randomUUID()}),{code:'maze_tool_not_allowed'});
    privateMap(await mcp('get_events',{run_id}));
    assert.equal((await request('/runs/v1/prompt-runs/'+second.request_id)).run.config.maze_mode,'explore');
    const other=await verify(server,await pilot(mcp,second));
    assert.notDeepEqual(walls,other);
    const same=await create({});
    const completed=await pilot(mcp,same);
    assert.deepEqual(walls,await verify(server,completed));
    assert.equal(first.run.maze_score.distance_m-completed.run.maze_score.distance_m,30);
    assert.equal(first.run.maze_score.repeated_distance_m-completed.run.maze_score.repeated_distance_m,30);

    // A budget can expire before the next junction. Use the actual partial
    // distance and never award an efficiency above zero to an unfinished run.
    const short=await create({max_ticks:1});
    const base={run_id:short.run_id,control_epoch:short.control_epoch};
    const receipt=await mcp('submit_action',{...base,agent_id,action:action(0,direction(0))});
    const exhausted=await mcp('advance',{...base,request_id:randomUUID(),max_ticks:4,expected_revision:receipt.world_revision});
    assert.equal(exhausted.run.reason,'budget_exhausted');
    assert.equal(exhausted.run.maze_score.distance_m,7.5);
    assert.equal(exhausted.run.maze_score.efficiency,0);
    let timedOut=exhausted.run;
    for(let i=0;i<150&&timedOut.status==='stopping';i++){
      await delay(100);
      timedOut=await mcp('get_run',{run_id:short.run_id});
    }
    assert.equal(timedOut.status,'timeout');
    assert.notEqual(timedOut.result?.success,true);
    assert.equal(timedOut.tick,1);
    assert.equal(timedOut.archive_status,'ready');
    const timeoutReport=await request('/runs/v1/runs/'+short.run_id+'/report');
    assert.deepEqual(timeoutReport.maze_score,exhausted.run.maze_score);
  }finally{await server.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
