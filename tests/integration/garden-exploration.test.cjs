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
const {objective,difficulties} = require('../../packages/control/schemas/garden-exploration.v1.json');
const root = '/runs/v1/invitations', scene_id = 'garden-maze-v1', agent_id = 'rover-1';
const config = {seed:42,physics_mode:'kinematic',maze_mode:'explore',execution_mode:'primitive'};
const offer = {scene_id,seed:42,physics_mode:'kinematic',maze_mode:'explore'};
const {exploreGarden,privateMap,localView,direction,action,deltas}=require('../fixtures/maze-explorer.cjs');
const ui = {module:{exports:{}}};
vm.runInNewContext(buildSync({entryPoints:['packages/console/src/maze-view.ts'],bundle:true,format:'cjs',write:false}).outputFiles[0].text,ui);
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
  const level=difficulties.find(d=>d.id===initial.config.maze_difficulty);
  const half=120/(level.side-1);
  assert.deepEqual([...new Set(first.observation.moves.map(m=>m.distanceM))],[2*half,half]);
  assert.deepEqual(pose,{x:128,y:248});
  privateMap(first);
  const toExit={...base,agent_id,task_id:'exit',expected_revision:first.world_revision,request_id:randomUUID()};
  await assert.rejects(()=>call('assign_task',toExit),{code:'maze_exit_not_ready'});
  await assert.rejects(()=>submit(action(0,direction(180,2*half))),{code:'maze_move_not_available'});
  await assert.rejects(()=>submit(action(0,{type:'work_task',taskId:'exit'})),{code:'maze_exit_not_ready'});
  if(replace){
    const a=action(0,direction(first.observation.moves[0].bearingDeg,half));
    const receipt=await submit(a);
    assert.equal(receipt.action.status,'pending');
    assert.deepEqual(await submit(a),receipt);
    await assert.rejects(()=>submit(action(0,direction(0,2*half))),{code:'maze_action_pending'});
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
    assert(mid.moves.every(m=>m.distanceM===half));
    const back=mid.moves.find(m=>m.bearingDeg===(a.direction.bearingDeg+180)%360);
    const backReceipt=await submit(action(mid.tick,{type:'move',direction:back}));
    await call('advance',advance(backReceipt.world_revision));
    assert.deepEqual((await read()).observation.position,pose);
  }
  let reachedGate=false,checkedLane=false;
  const result=await exploreGarden(async(name,input)=>{
    const firstTickInLane=reachedGate&&!checkedLane&&name==='advance';
    const response=await call(name,firstTickInLane?{...input,max_ticks:1}:input);
    if(firstTickInLane){
      checkedLane=true;
      const {observation:lane,world_revision}=await read();
      assert.equal(response.run.status,'running');
      assert.equal(lane.position.y,Math.max(2,8-half/2));
      if(lane.position.y>2){
        assert.equal(lane.at_exit,false);
        assert.deepEqual(lane.moves,[]);
        await assert.rejects(()=>call('assign_task',{...toExit,request_id:randomUUID(),expected_revision:world_revision}),{code:'maze_action_pending'});
      }else assert.equal(lane.at_exit,true);
    }
    const o=response.observation;
    if(name==='observe'&&o.position.x===128&&o.position.y===8&&!o.pending_action){
      reachedGate=true;
      assert.equal(o.at_exit,false);
      assert.deepEqual(o.moves,[{bearingDeg:0,distanceM:6}]);
      await assert.rejects(()=>call('assign_task',{...toExit,request_id:randomUUID(),expected_revision:response.world_revision}),{code:'maze_exit_not_ready'});
      await assert.rejects(()=>submit(action(o.tick,{type:'work_task',taskId:'exit'})),{code:'maze_exit_not_ready'});
      await assert.rejects(()=>submit(action(o.tick,direction(0,2*half))),{code:'maze_move_not_available'});
    }
    return response;
  },initial);
  assert(reachedGate&&checkedLane);
  return result;
}

// Independently reconstruct the navigable graph from the recorded physical
// hedges, checking both local sensors and the reported optimal distance.
async function verify(server,{run,visited},extra=0) {
  const report=await server.request('/runs/v1/runs/'+run.run_id+'/report');
  const {maze_score:s}=report;
  const {unwrapArchive}=require('../../packages/world/src/replay');
  const {archiveForExport,archiveBlob}=require('../../packages/console/src/replay-files');
  const loaded=unwrapArchive(report);
  const {frames}=loaded.archive;
  const file=archiveBlob(archiveForExport(report,loaded));
  const download=JSON.parse(await file.text());
  const reopened=unwrapArchive(download);
  assert.deepEqual(reopened.coverage,loaded.coverage);
  assert.equal(reopened.archive.frames.length,frames.length);
  assert.deepEqual(reopened.archive.frames.at(-1),frames.at(-1));
  if(report.config.maze_difficulty==='hard'){
    const index=download.frames.findIndex(f=>f.logPrefix?.actions>0&&f.actions[0]?.direction&&f.events.length);
    assert(index>0);
    const altered=change=>{
      const copy={...download,frames:download.frames.slice()};
      const frame=copy.frames[index]=structuredClone(copy.frames[index]);
      change(frame);
      assert.throws(()=>unwrapArchive(copy));
    };
    altered(f=>f.logPrefix.events--);
    altered(f=>f.actions[0].direction.distanceM=-1);
    altered(f=>f.actions[0].resumeTaskId='unknown');
    altered(f=>f.events[0].tick=f.tick+1);
    altered(f=>f.events[0].coordinatorId='invalid id');
    // Shared prefixes may reuse validation, but the last frame is an
    // independent copy and must still prove its entire event history.
    download.frames.at(-1).events[0].message+=' changed';
    assert.throws(()=>unwrapArchive(download));
  }
  assert.equal(report.config.maze_mode,'explore');
  const level=difficulties.find(d=>d.id===run.config.maze_difficulty);
  assert.equal(report.config.maze_difficulty,level.id);
  const pitch=240/(level.side-1);
  assert.deepEqual(s,run.maze_score);
  assert.equal(frames[0].tick,0);
  assert.equal(frames.at(-1).tick,run.tick);
  assert.equal(frames.at(-1).done,true);
  assert(frames.every(f=>f.agents[0].route.length<=1));
  assert(frames.at(-1).actions.every(a=>a.type==='work_task'||(a.type==='move'&&a.direction)));
  const walls=frames[0].obstacles;
  const gate=walls.find(o=>o.id==='border-01');
  assert.deepEqual(frames[0].tasks[0].target,[128,2]);
  const last=frames.at(-1).agents[0];
  assert(Math.abs(last.x-128)<1e-5&&Math.abs(last.y-2)<1e-5);
  assert(last.y+1.54<gate.y,'even the back of the rover must clear the north wall');
  const crossing=frames.at(-1).actions.at(-2);
  assert.equal(crossing.direction.bearingDeg,0);
  assert.equal(crossing.direction.distanceM,6);
  assert(Math.abs(crossing.direction.start.y-8)<1e-5);
  assert.equal(crossing.status,'completed');
  assert.equal(run.tick,crossing.updatedTick+3);
  assert(frames.every(f=>f.tick>=crossing.updatedTick||f.tasks[0].status==='pending'));
  assert(frames.every(f=>f.done===(f.tick===run.tick)));
  const legal=(x,y)=>deltas.flatMap(([dx,dy],i)=>{
    const inside=(a,b)=>a>=8&&b>=8&&a<=248&&b<=248;
    if(!inside(x+pitch*dx,y+pitch*dy))return [];
    const mx=x+pitch*dx/2,my=y+pitch*dy/2;
    return walls.some(o=>mx>=o.x&&mx<=o.x+o.w&&my>=o.y&&my<=o.y+o.h)?[]:[i*90];
  });
  for(const {x,y,moves,tick} of visited){
    assert.deepEqual(moves.map(m=>m.bearingDeg),x===128&&y===8?[0]:legal(x,y));
    const view=explorationView(frames.find(f=>f.tick===tick));
    assert.equal(view.options.map(o=>o.name).join(),moves.map(m=>'北东南西'[m.bearingDeg/90]).join());
  }
  const final=explorationView(frames.at(-1));
  assert.equal(final.status,'已走出北门');
  const noCrossing=explorationView({...frames.at(-1),actions:frames.at(-1).actions.filter(a=>a!==crossing)});
  assert.equal(noCrossing.confirmed,false);
  assert.equal(noCrossing.status,'缺少完整的穿门记录');
  const legacy=explorationView({...frames.at(-1),tasks:[{id:'exit',status:'done',target:[128,8]}],
    agents:[{...last,y:8}],actions:frames.at(-1).actions.slice(0,-2)});
  assert.equal(legacy.status,'旧规则 · 已在门内确认出口');
  assert.equal(final.level.id,level.id);
  assert.equal(final.pitch,pitch);
  assert.equal(final.distance,s.distance_m);
  assert.equal(final.repeated,s.repeated_distance_m);
  assert.equal(explorationView(frames[0]).segments.length,0);
  for(const f of frames){
    const view=explorationView(f);
    assert.equal(view.distance,Math.min(f.tick*pitch/4,s.distance_m));
    assert.equal(view.confirmed,f.done);
    const drawn=view.segments.reduce((sum,s)=>sum+Math.max(s.w,s.h),0);
    assert.equal(drawn+view.repeated,view.distance);
    assert(view.segments.length<=f.actions.length*2);
    if(f.actions.some(a=>['pending','accepted'].includes(a.status)))assert.equal(view.options.length,0);
  }
  const queue=[[128,248]], distances=new Map([['128,248',0]]);
  let edges=0;
  for(const [x,y] of queue)for(const angle of legal(x,y)){
    edges++;
    const [dx,dy]=deltas[angle/90],next=[x+pitch*dx,y+pitch*dy];
    if(!distances.has(next.join(','))){
      distances.set(next.join(','),distances.get([x,y].join(','))+pitch);
      queue.push(next);
    }
  }
  assert.equal(distances.size,level.side**2-1);
  assert.equal(edges,(distances.size-1)*2);
  assert(!distances.has('128,128'));
  assert.equal(s.shortest_distance_m,distances.get('128,8')+6);
  assert.equal(s.distance_m,(visited.length-1)*pitch+extra+6);
  assert.equal(s.elapsed_ticks,run.tick);
  assert(s.wrong_turns>0&&s.backtracks>0&&s.dead_ends>0&&s.repeated_distance_m>0);
  assert.equal(s.efficiency,s.shortest_distance_m/s.distance_m);
  console.log(level.id,'seed',run.config.seed,'ticks',run.tick,'distance',s.distance_m,'wrong turns',s.wrong_turns,'backtracks',s.backtracks);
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
    assert.equal(grant.run.config.maze_difficulty,'easy');
    assert.equal(grant.run.config.max_ticks,1000);
    const variants=grant.tools.find(t=>t.name==='box_submit_action').inputSchema.properties.action.oneOf;
    assert.equal(variants.length,2);
    assert.deepEqual(variants.find(v=>v.properties.direction).properties.direction.properties.distanceM.enum,[6,15,30]);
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
    await assert.rejects(()=>mcp('step',{...legacy,agent_id,expected_revision:plain.world_revision,
      action:action(0,direction(0,6))}),{code:'maze_tool_not_allowed'});
    await mcp('cancel_run',{...legacy,request_id:randomUUID()});
    const caps=await mcp('get_capabilities',{scene_id,maze_mode:'explore'});
    assert.equal(caps.scenes[0].maze_mode,'explore');
    assert.equal(caps.scenes[0].maze_difficulty,'easy');
    assert.deepEqual(caps.maze_difficulties,difficulties);
    await assert.rejects(()=>mcp('get_capabilities',{scene_id,maze_difficulty:'hard'}),{code:'invalid_maze_config'});
    await assert.rejects(()=>mcp('get_capabilities',{scene_id,maze_mode:'explore',maze_difficulty:'custom'}),{code:'invalid_arguments'});
    assert.match(caps.workflow,/pending_action/);
    assert.deepEqual(caps.physics_modes,['kinematic']);
    assert(!caps.scenes[0].obstacles);
    const create=(changes,request_id=randomUUID())=>mcp('create_run',{request_id,scene_id,objective,config:{...config,...changes}});
    await assert.rejects(()=>create({maze_difficulty:'custom'}),{code:'invalid_arguments'});
    for(const change of [{physics_mode:'rapier'},{execution_mode:'agent'},{maze_mode:undefined,maze_difficulty:'normal'}]){
      await assert.rejects(()=>create(change),{code:'invalid_maze_config'});
    }
    const second=await create({seed:123});
    assert.equal((await create({seed:123,maze_difficulty:'easy'},second.request_id)).run_id,second.run_id);
    await assert.rejects(()=>create({seed:123,maze_difficulty:'hard'},second.request_id),{code:'request_id_conflict'});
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
    const same=await create({maze_difficulty:'easy'});
    const completed=await pilot(mcp,same);
    assert.deepEqual(walls,await verify(server,completed));
    assert.equal(first.run.maze_score.distance_m-completed.run.maze_score.distance_m,30);
    assert.equal(first.run.maze_score.repeated_distance_m-completed.run.maze_score.repeated_distance_m,30);

    // Exercise the real controller, invitation schema, persisted score, and
    // observer replay at both new scales, including a handoff inside a move.
    const normal=await create({maze_difficulty:'normal'});
    assert.equal(normal.config.maze_difficulty,'normal');
    const summary='/runs/v1/runs?view=summary&limit=1';
    const row=(await request(summary)).runs[0];
    assert.equal(row.run_id,normal.run_id);
    assert.deepEqual(row.config,{maze_mode:'explore',maze_difficulty:'normal',seed:42});
    assert.equal((await request(summary,token)).runs[0].config,undefined);
    assert.deepEqual((await request('/runs/v1/runs/'+normal.run_id+'?view=panel')).config,row.config);
    assert.equal((await request('/runs/v1/prompt-runs/'+normal.request_id)).run.config.maze_difficulty,'normal');
    const medium=await exploreGarden(mcp,normal,true);
    await verify(server,medium);
    assert(medium.run.maze_score.shortest_distance_m>=800);

    const hardCaps=await mcp('get_capabilities',{scene_id,maze_mode:'explore',maze_difficulty:'hard'});
    assert.match(hardCaps.workflow,/21×21.*12 米.*6 米/);
    assert.equal(hardCaps.scenes[0].maze_difficulty,'hard');
    for(const change of [{maze_difficulty:'custom'},{maze_mode:undefined,maze_difficulty:'hard'}]){
      assert.equal((await request(root,operator,{...offer,...change},409)).code,'invalid_maze_config');
    }
    // This seed exercises the 64-obstacle limit without an exhaustive walk.
    const hard=await request(root,operator,{...offer,seed:7,maze_difficulty:'hard'});
    grant=await request(root+'/claim',hard.code,{request_id:randomUUID()});
    assert.equal(grant.run.config.maze_difficulty,'hard');
    assert.equal(grant.run.config.max_ticks,3600);
    const schema=grant.tools.find(t=>t.name==='box_submit_action').inputSchema.properties.action.oneOf;
    assert.deepEqual(schema.find(v=>v.properties.direction).properties.direction.properties.distanceM.enum,[6,12]);
    const large=await pilot(invite,grant.run,async()=>{
      const {run_id}=grant.run;
      const resume=await request(root+'/'+hard.id+'/resume',operator,{run_id});
      grant=await request(root+'/claim',resume.code,{request_id:randomUUID()});
      assert.equal(grant.run.config.maze_difficulty,'hard');
      assert.match(grant.instructions.join(''),/21×21.*12 米.*6 米/);
    });
    await verify(server,large,12);
    assert(large.run.maze_score.shortest_distance_m>medium.run.maze_score.shortest_distance_m);
    assert.equal((await request(root+'/'+hard.id)).config.maze_difficulty,'hard');

    const direct=await create({maze_difficulty:'hard'});
    assert.equal(direct.config.max_ticks,3600);
    await assert.rejects(()=>mcp('submit_action',{run_id:direct.run_id,control_epoch:direct.control_epoch,agent_id,
      action:action(0,direction(0,30))}),{code:'maze_move_not_available'});
    await mcp('cancel_run',{run_id:direct.run_id,control_epoch:direct.control_epoch,request_id:randomUUID()});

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
