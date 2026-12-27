'use strict';
const acceptedFrameProbe=require('./native-commit-probe');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),E=require('../src/engine'),Replay=require('../src/replay'),Actions=require('../server/rust-world-actions'),Ledger=require('../server/rust-world-ledger'),{createServer}=require('../server/world-server');
// Run the same cancellation, travel and rollback cases both with the ordinary
// phase adapter and with additional native state and collider checks.
module.exports=async function lifecycle({events=false}={}){
 const uninstall=require('./native-phase-http-support')();
 const probe=events?require('./native-task-frame-support').trackNative({rays:12}):null;
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-lifecycle-events-')),oldActions=Actions.create,oldLedger=Ledger.create,Control=require('../server/rust-world-control'),oldControl=Control.create,capture=new WeakSet(),staged=[],restored=[];let failOn=null;
 const beforeNative=[],stagedNative=[],restoredNative=[];
 function failAfter(w,message){
  capture.add(w);
  staged.push(E.snapshot(w));
  if(probe)stagedNative.push(probe.hashes(w));
  throw Error(message);
 }
 Actions.create=w=>{const a=oldActions(w);return {...a,get views(){return a.views},lifecycle(kind,index,...args){if(probe&&failOn?.startsWith('cancel_')&&kind==='cancel')beforeNative.push(probe.hashes(w));const phase=Number.isInteger(index)?w.actions[index]?.phase:null,result=a.lifecycle(kind,index,...args),action=Number.isInteger(index)?w.actions[index]:null;
  const fail=failOn&&(failOn.startsWith('cancel_')?kind==='cancel'&&result.ok&&!result.duplicate:failOn==='run_end'?kind==='run'&&result.some(e=>e.kind==='action_cancelled'):kind==='travel'&&action?.requestId==='target'&&(failOn==='travel_arrive'?phase==='travel'&&action.phase==='waiting':failOn==='travel_move'?action.status==='completed':action.reason==='energy_depleted'));
  if(fail)failAfter(w,'host exception after native lifecycle commit');return result;
 }}};
 Ledger.create=w=>{const l=oldLedger(w);return {...l,get tick(){return l.tick},get done(){return l.done},get failed(){return l.failed},get events(){return l.events},control(world){return l.control.call(this,world)},advance(...args){if(probe&&failOn&&!failOn.startsWith('cancel_'))beforeNative.push(probe.hashes(w));return l.advance(...args)},free(){if(capture.has(w)){restored.push(E.snapshot(w));if(probe)restoredNative.push(probe.hashes(w));}l.free()}}};
 Control.create=(w,...args)=>{const c=oldControl(w,...args);return {...c,time(...values){if(probe&&failOn&&!failOn.startsWith('cancel_'))beforeNative.push(probe.hashes(w));return c.time(...values)},settleTick(...values){const result=c.settleTick(...values);if(failOn==='run_end'&&w.done&&w.actions.some(a=>a.status==='cancelled'&&a.reason==='run_ended'))failAfter(w,'host exception after native finalization commit');return result}}};
 const beforeActionProbe=Control.create;Control.create=(w,...args)=>acceptedFrameProbe(beforeActionProbe(w,...args),w,()=>!!failOn&&failOn.startsWith('travel_'),(before,after)=>{const a=after.actions.find(a=>a.requestId==='target'),b=before.actions.find(a=>a.requestId==='target');const match=a&&(failOn==='travel_arrive'?b?.phase==='travel'&&a.phase==='charging':failOn==='travel_move'?a.status==='completed':a.reason==='energy_depleted');if(match)failAfter(w,'post native travel lifecycle batch commit');});
 const communication=events&&process.env.BOX_TEST_LIFECYCLE_COMM||'rust';
 const {server,req,root,state,fork}=await require('./world-http').startNativeServer(createServer,dir,{communicationBackend:communication});
 async function action(s,id,type,extra={},requestId='target'){const current=await state(s),[code,result]=await req(root(s)+'/agents/'+id+'/actions','POST',{requestId,type,targetTick:current.world.tick+1,expiresTick:current.world.tick+100,...extra},s.adminToken);assert.equal(code,200,JSON.stringify(result));return result}
 async function steps(s,count=1){const [code,result]=await req(root(s)+'/step','POST',{count},s.adminToken);assert.equal(code,200,JSON.stringify(result));return result}
 const cases=['cancel_pending','cancel_move','cancel_scan','cancel_charge','cancel_execute_task','cancel_work_task','cancel_wait','travel_move','travel_arrive','travel_move_depleted','travel_charge_depleted','run_end'].filter(name=>!process.env.BOX_TEST_LIFECYCLE_CASE||name===process.env.BOX_TEST_LIFECYCLE_CASE);
 try{for(const kind of cases){
  const scene=E.getScene('lunar-outpost-v1');scene.obstacles=[];scene.terrain=[];
  const cargo=kind.endsWith('_depleted');if(cargo){for(const group of scene.agents)group.count=1;const spawn=E.create(42,'nearest',scene).agents.find(a=>a.role==='vehicle');scene.tasks=[{...scene.tasks.find(t=>t.id==='deliver'),target:[spawn.x+8,spawn.y],dependsOn:[]}];scene.resource.warehouse=[spawn.x,spawn.y];scene.resource.site=scene.tasks[0].target.slice();Object.assign(scene.agents.find(a=>a.role==='vehicle'),{moveEnergyPerUnit:5,workEnergyPerTick:kind==='travel_charge_depleted'?5:.08})}
  if(kind==='cancel_work_task'||kind==='run_end'){const spawn=E.create(42,'nearest',scene).agents[0];if(kind==='cancel_work_task')scene.tasks.find(t=>t.id==='inspect').target=[spawn.x,spawn.y];else scene.tasks=[{...scene.tasks.find(t=>t.id==='survey'),target:[spawn.x,spawn.y],duration:1,dependsOn:[]}]}
  const mode=cargo||kind==='cancel_work_task'?'primitive':kind==='cancel_execute_task'?'agent':'auto',[created,s]=await req('/sessions','POST',{scene,dispatchMode:'external',executionMode:mode,physicsMode:'rapier',sensorMode:'rapier'});assert.equal(created,201,JSON.stringify(s));assert.equal(s.recordingContext.runtime.worldLifecycleVersion,1);if(probe)assert.equal(s.recordingContext.runtime.worldLifecycleEventsVersion,1);let actor=cargo?s.world.agents.find(a=>a.role==='vehicle').id:s.world.agents[0].id;
  if(['cancel_charge','travel_arrive'].includes(kind))assert.equal((await req(root(s)+'/low-energy','POST',{agentId:actor,level:5},s.adminToken))[0],200);
  if(['cancel_execute_task','cancel_work_task'].includes(kind))assert.equal((await req(root(s)+'/assign','POST',{taskId:'inspect',agentId:actor},s.adminToken))[0],200);
  if(cargo){assert.equal((await req(root(s)+'/assign','POST',{taskId:'deliver',agentId:actor},s.adminToken))[0],200);await action(s,actor,'work_task',{taskId:'deliver'},'load');assert.equal((await steps(s,4)).world.part.location,'carried');if(kind==='travel_charge_depleted'){await action(s,actor,'move',{target:{x:scene.tasks[0].target[0]+3,y:scene.tasks[0].target[1]}},'outbound');let current;for(let n=0;n<60;n++){current=await steps(s);if(current.world.actions.at(-1).status!=='accepted')break}assert.equal(current.world.actions.at(-1).status,'completed')}}
  if(kind==='run_end')assert.equal((await req(root(s)+'/assign','POST',{taskId:'survey',agentId:actor},s.adminToken))[0],200);
  if(['cancel_wait','run_end'].includes(kind))assert.equal((await req(root(s)+'/roadblock','POST',{rect:{x:55,y:0,w:4,h:100},duration:30},s.adminToken))[0],200);
  if(kind==='run_end'){actor=s.world.agents[1].id;await action(s,actor,'move',{target:{x:80,y:28}});await action(s,s.world.agents[2].id,'move',{target:{x:90,y:28},targetTick:10},'future');await action(s,s.world.agents[3].id,'scan',{},'scanning');await steps(s)}
  else{const type=['cancel_charge','travel_arrive','travel_charge_depleted'].includes(kind)?'charge':kind==='cancel_scan'?'scan':kind==='cancel_execute_task'?'execute_task':kind==='cancel_work_task'?'work_task':'move';await action(s,actor,type,type==='move'?{target:{x:cargo?90:80,y:cargo?scene.tasks[0].target[1]:28}}:['execute_task','work_task'].includes(type)?{taskId:'inspect'}:{});if(kind.startsWith('cancel_')&&kind!=='cancel_pending')await steps(s)}
  let saved=await state(s);failOn=kind;let failure,error;
  if(kind.startsWith('cancel_'))[failure,error]=await req(root(s)+'/agents/'+actor+'/actions/cancel','POST',{requestId:'target'},s.adminToken);
  else for(let n=0;n<240;n++){const [code,next]=await req(root(s)+'/step','POST',{count:1},s.adminToken);if(code===503){failure=code;error=next;break}assert.equal(code,200,JSON.stringify(next));saved=next;if(next.world.done)break}
  failOn=null;if(failure!==503){const diagnostic=await state(s);console.error(JSON.stringify({kind,tick:diagnostic.world.tick,done:diagnostic.world.done,failed:diagnostic.world.failed,actor:diagnostic.world.agents.find(a=>a.id===actor),target:diagnostic.world.actions.find(a=>a.requestId==='target'),part:diagnostic.world.part,lastEvents:diagnostic.world.events.slice(-4)},null,2))}assert.equal(failure,503,kind);assert.deepEqual(error,{error:'world_step_failed'});assert.deepEqual(restored.at(-1),saved.world,kind+' restored live native state');
  if(probe){
   assert.deepEqual(restoredNative.at(-1),beforeNative.at(-1),kind+' all native hashes and collider queries restored');
   assert.notDeepEqual(stagedNative.at(-1),beforeNative.at(-1));
  }
  const frozen=await state(s);assert.deepEqual(frozen.world,saved.world);assert.equal(frozen.revision,saved.revision);assert.equal(frozen.simulationError,'world_step_failed');assert.equal((await req(root(s)+'/step','POST',{count:1},s.adminToken))[0],503);
  const branch=await fork(s,saved.revision);assert.deepEqual(branch.world,saved.world);const [,sourceView]=await req(root(s)+'/observations/'+actor,'GET',undefined,s.adminToken),[,branchView]=await req(root(branch)+'/observations/'+actor,'GET',undefined,branch.adminToken);assert.deepEqual(sourceView,{...branchView,sessionError:'world_step_failed',simulationError:'world_step_failed'});
  const raw=staged.at(-1),target=raw.actions.find(a=>a.requestId==='target');assert.equal(target.status,kind.startsWith('cancel_')||kind==='run_end'?'cancelled':kind==='travel_arrive'?'accepted':cargo?'failed':'completed');if(kind==='travel_arrive'){assert.equal(target.phase,s.recordingContext.runtime.worldActionAdvanceVersion===1?'charging':'waiting');if(s.recordingContext.runtime.worldActionAdvanceVersion===1)assert(target.energyAdded>0&&target.energyAdded<=2)}if(cargo){assert.equal(raw.part.location,'ground');assert.equal(raw.tasks[0].status,'pending')}if(kind==='run_end'){assert(raw.done);assert(raw.agents.every(a=>!a.roadblockWait))}
  const sessions=[s,branch];if(kind.startsWith('cancel_')){const [code,cancelled]=await req(root(branch)+'/agents/'+actor+'/actions/cancel','POST',{requestId:'target'},branch.adminToken);assert.equal(code,200,JSON.stringify(cancelled));assert.equal((await state(branch)).world.actions.find(a=>a.requestId==='target').status,'cancelled');const continued=await fork(s,saved.revision);sessions.push(continued);const next=await steps(continued,150);assert.equal(next.world.actions.find(a=>a.requestId==='target').status,'completed',kind);if(['cancel_execute_task','cancel_work_task'].includes(kind)){await action(branch,actor,kind==='cancel_work_task'?'work_task':'execute_task',{taskId:'inspect'},'resume');assert.equal((await steps(branch,150)).world.tasks.find(t=>t.id==='inspect').status,'done')}}
  else{const next=await steps(branch,150);if(kind==='run_end'){assert(next.world.done);assert(next.world.actions.every(a=>a.status==='cancelled'&&a.reason==='run_ended'))}else if(cargo){assert.equal(next.world.part.location,'ground');assert.equal(next.world.part.reservedBy,null);assert.equal(next.world.actions.find(a=>a.requestId==='target').reason,'energy_depleted')}else assert.equal(next.world.actions.find(a=>a.requestId==='target').status,'completed')}
  assert.deepEqual((await state(s)).world,saved.world);for(const item of sessions){const [,history]=await req(root(item)+'/history?after=-1','GET',undefined,item.adminToken);assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:history.frames.map(f=>f.world)}));assert.equal((await req(root(item),'DELETE',undefined,item.adminToken))[0],200)}
 }
 assert.equal(staged.length,cases.length);assert.equal(restored.length,cases.length);if(probe)assert.equal(restoredNative.length,cases.length);
 console.log('Native lifecycle HTTP:',cases.length,'cancellation, travel, cargo, run-end failures, restored state and independent journal replay passed',probe?'with native hashes, colliders and '+communication+' peer':'');
 }finally{
  failOn=null;
  if(probe)probe.restore();
  else {Actions.create=oldActions;Ledger.create=oldLedger;Control.create=oldControl}
  uninstall();
  await new Promise(r=>server.close(r));
  fs.rmSync(dir,{recursive:true,force:true});
 }
};
