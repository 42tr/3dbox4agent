'use strict';
require('./native-phase-http-support')(); // Explicit leaf-phase HTTP compatibility fixture.
const acceptedFrameProbe=require('./native-commit-probe');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),Control=require('../server/rust-world-control'),E=require('../src/engine'),Replay=require('../src/replay'),Ledger=require('../server/rust-world-ledger'),{createServer}=require('../server/world-server');
(async()=>{
 const {hashes,restore}=require('./native-task-frame-support').trackNative({rays:8,execution(w,e){return {...e,replan(...args){const result=e.replan(...args);if(failCase&&result.replanned&&w.agents[args[0]].id==='worker-1')throwAfter(w);return result}}}});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-dispatch-events-')),oldLedger=Ledger.create,captured=new WeakSet(),staged=[],restored=[];let failCase=null;
 const oldControl=Control.create,beforeNative=[],restoredNative=[];
 function throwAfter(w){captured.add(w);staged.push(E.snapshot(w));assert.notDeepEqual(hashes(w),beforeNative.at(-1));throw Error('post-native dispatch event exception')}
 Control.create=(w,...args)=>{const c=oldControl(w,...args);return {...c,time(...args){if(failCase)beforeNative.push(hashes(w));return c.time(...args)}}};
 Ledger.create=w=>{const l=oldLedger(w);return {...l,get tick(){return l.tick},get done(){return l.done},get failed(){return l.failed},get events(){return l.events},append(event){const result=l.append(event);if(failCase&&event.kind==='collision_replan'&&event.agentId==='rover-3')throwAfter(w);return result},control(world){return l.control.call(this,world)},free(){if(captured.has(w)){restored.push(E.snapshot(w));restoredNative.push(hashes(w))}l.free()}}};

 const beforeActionProbe=Control.create;Control.create=(w,...args)=>acceptedFrameProbe(beforeActionProbe(w,...args),w,()=>!!failCase,(before,after)=>{if(after.events.slice(before.events.length).some(e=>e.kind==='collision_replan'&&e.agentId==='worker-1'))throwAfter(w)});
 const {server,req}=await require('./world-http').startNativeServer(createServer,dir);
 async function ok(...args){const [code,value]=await req(...args);assert(code>=200&&code<300,JSON.stringify({code,value}));return value}
 const root=s=>'/sessions/'+s.sessionId;
 try{
  for(const mode of ['auto','agent','primitive']){
   const scene=E.getScene();scene.obstacles=[];scene.terrain=[];scene.agents=[{role:'worker',label:'Worker',count:1,mobility:'ground',capabilities:['inspect'],speed:2,workEnergyPerTick:5},{role:'parked',label:'Parked',count:1,mobility:'ground',capabilities:['hold'],speed:1}];scene.tasks=[{...scene.tasks[0],role:'worker',behavior:'survey',target:[75,75],dependsOn:[]}];const sample=E.create(42,'nearest',scene),[a,b]=sample.agents;scene.resource.warehouse=[2*b.x-a.x,2*b.y-a.y];assert(scene.resource.warehouse.every(n=>n>=3&&n<=97));
   const s=await ok('/sessions','POST',{scene,executionMode:mode,dispatchMode:'external',physicsMode:'rapier',...(mode==='primitive'?{sensorMode:'rapier'}:{})});assert.equal(s.recordingContext.runtime.worldCollisionReplanVersion,1);
   await ok(root(s)+'/agents/worker-1/actions','POST',{requestId:'drain',type:'scan',targetTick:1,expiresTick:100},s.adminToken);let saved=await ok(root(s)+'/step','POST',{count:3},s.adminToken);assert(saved.world.agents[0].battery<80);
   if(mode!=='auto')await ok(root(s)+'/assign','POST',{taskId:scene.tasks[0].id,agentId:'worker-1'},s.adminToken);
   await ok(root(s)+'/agents/worker-1/actions','POST',{requestId:'charge',type:'charge',targetTick:4,expiresTick:100},s.adminToken);
   for(let i=0;i<70;i++){saved=await ok(root(s)+'/step','POST',{count:1},s.adminToken);if(saved.world.agents[0].blockedTicks===9)break}assert.equal(saved.world.agents[0].blockedTicks,9);const parked=saved.world.agents[1];
   failCase='charge-'+mode;const [failed,error]=await req(root(s)+'/step','POST',{count:1},s.adminToken);failCase=null;assert.equal(failed,503);assert.deepEqual(error,{error:'world_step_failed'});assert.deepEqual(restored.at(-1),saved.world);assert.deepEqual(restoredNative.at(-1),beforeNative.at(-1));const stagedActor=staged.at(-1).agents[0],end=stagedActor.route.at(-1);assert(Math.hypot(end[0]-scene.resource.warehouse[0],end[1]-scene.resource.warehouse[1])<=3);
   const frozen=await ok(root(s),'GET',undefined,s.adminToken);assert.equal(frozen.revision,saved.revision);assert.deepEqual(frozen.world,saved.world);
   const branches=[];for(let i=0;i<2;i++)branches.push(await ok('/event-journals/'+s.sessionId+'/fork','POST',{revision:saved.revision},s.adminToken));const sourceView=await ok(root(s)+'/observations/worker-1','GET',undefined,s.adminToken),branchView=await ok(root(branches[0])+'/observations/worker-1','GET',undefined,branches[0].adminToken);assert.deepEqual(sourceView,{...branchView,sessionError:'world_step_failed',simulationError:'world_step_failed'});
   for(const branch of branches){const state=await ok(root(branch)+'/step','POST',{count:80},branch.adminToken),w=state.world;assert.equal(w.actions.find(a=>a.requestId==='charge').status,'completed');assert.equal(w.agents[0].battery,80);assert(Math.hypot(w.agents[0].x-scene.resource.warehouse[0],w.agents[0].y-scene.resource.warehouse[1])<=3+1e-5);for(const k of ['x','y','battery','distance','disabled','status'])assert.equal(w.agents[1][k],parked[k]);if(mode!=='auto'){assert.equal(w.agents[0].status,'assigned');assert.equal(w.tasks[0].status,'active');if(mode==='agent')assert(w.agents[0].taskNeedsRoute)}}
   assert.deepEqual((await ok(root(s),'GET',undefined,s.adminToken)).world,saved.world);
   for(const item of [s,...branches]){const history=await ok(root(item)+'/history?after=-1','GET',undefined,item.adminToken);assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:history.frames.map(f=>f.world)}));await ok(root(item),'DELETE',undefined,item.adminToken)}
  }
  assert.equal(staged.length,3);assert.equal(restored.length,3);console.log('Native collision recovery HTTP: three standalone/assigned/primitive charge post-commit exceptions restore every native component, collider query and committed raw/scoped state/revision; independent journal retries charge inside3 units to80, retain parked equipment and preserve assigned tasks/replay');
 }finally{failCase=null;restore();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
