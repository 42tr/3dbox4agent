'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),Control=require('../server/rust-world-control'),E=require('../src/engine'),Replay=require('../src/replay'),Ledger=require('../server/rust-world-ledger'),{createServer}=require('../server/world-server');
(async()=>{
 const {hashes,restore}=require('./native-task-frame-support').trackNative({rays:8,execution(w,e){return {...e,replan(...args){const result=e.replan(...args);if(failCase&&result.replanned&&w.agents[args[0]].id==='rover-3')throwAfter(w);return result}}}});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-dispatch-events-')),oldLedger=Ledger.create,captured=new WeakSet(),staged=[],restored=[];let failCase=null;
 const oldControl=Control.create,beforeNative=[],restoredNative=[];
 function throwAfter(w){captured.add(w);staged.push(E.snapshot(w));assert.notDeepEqual(hashes(w),beforeNative.at(-1));throw Error('post-native dispatch event exception')}
 Control.create=(w,...args)=>{const c=oldControl(w,...args);return {...c,advanceWorldStep(...args){if(failCase)beforeNative.push(hashes(w));const start=w.events.length,result=c.advanceWorldStep(...args);if(failCase&&w.events.slice(start).some(e=>e.kind==='collision_replan'&&e.agentId==='rover-3'))throwAfter(w);return result},time(...args){if(failCase)beforeNative.push(hashes(w));return c.time(...args)},advanceWorkingTasks(...args){const start=w.events.length,result=c.advanceWorkingTasks(...args);if(failCase&&w.events.slice(start).some(e=>e.kind==='collision_replan'&&e.agentId==='rover-3'))throwAfter(w);return result}}};
 Ledger.create=w=>{const l=oldLedger(w);return {...l,get tick(){return l.tick},get done(){return l.done},get failed(){return l.failed},get events(){return l.events},append(event){const result=l.append(event);if(failCase&&event.kind==='collision_replan'&&event.agentId==='rover-3')throwAfter(w);return result},control(world){return l.control.call(this,world)},free(){if(captured.has(w)){restored.push(E.snapshot(w));restoredNative.push(hashes(w))}l.free()}}};

 const {server,req}=await require('./world-http').startNativeServer(createServer,dir);
 async function ok(...args){const [code,value]=await req(...args);assert(code>=200&&code<300,JSON.stringify({code,value}));return value}
 const root=s=>'/sessions/'+s.sessionId;
 try{
  for(const dispatchMode of ['rule','networked'])for(const rays of [false,true]){
   const s=await ok('/sessions','POST',{sceneId:'lunar-outpost-v1',policy:'battery',physicsMode:'rapier',dispatchMode,...(rays?{sensorMode:'rapier'}:{})});
   let saved=s;
   for(let n=0;n<650&&!saved.world.done;n++){
    const verifying=saved.world.tasks.find(t=>t.id==='verify').status==='active';
    if(verifying&&saved.world.agents.find(a=>a.id==='rover-3').blockedTicks===9)break;
    saved=await ok(root(s)+'/step','POST',{count:verifying?1:10},s.adminToken);
   }
   const warm=saved.world.tick;
   assert(!saved.world.done);const target=saved.world.tasks.find(t=>t.id==='verify');assert.equal(target.assignee,'rover-3');assert.equal(saved.world.agents.find(a=>a.id==='rover-3').blockedTicks,9);
   const parked=saved.world.agents.find(a=>a.id==='rover-4');assert.equal(parked.status,'idle');assert(Math.hypot(parked.x-60,parked.y-52)<1e-6);
   failCase=dispatchMode+(rays?'-rays':'-geometry');const [failed,error]=await req(root(s)+'/step','POST',{count:1},s.adminToken);failCase=null;
   assert.equal(failed,503);assert.deepEqual(error,{error:'world_step_failed'});assert.deepEqual(restored.at(-1),saved.world,'raw native world restored before disposal');assert.deepEqual(restoredNative.at(-1),beforeNative.at(-1),'all native stores and actual collider queries restored');
   const stagedActor=staged.at(-1).agents.find(a=>a.id==='rover-3'),approach=stagedActor.route.at(-1);assert(approach&&Math.hypot(approach[0]-60,approach[1]-52)<=4);assert(Math.hypot(approach[0]-parked.x,approach[1]-parked.y)>1.6);assert.equal(stagedActor.collisionReplans,1);
   const frozen=await ok(root(s),'GET',undefined,s.adminToken);assert.equal(frozen.revision,saved.revision);assert.deepEqual(frozen.world,saved.world);assert.equal(frozen.sessionError,'world_step_failed');
   const branches=[];for(let i=0;i<2;i++){const b=await ok('/event-journals/'+s.sessionId+'/fork','POST',{revision:saved.revision},s.adminToken);assert.deepEqual(b.world,saved.world);branches.push(b)}
   const sourceView=await ok(root(s)+'/observations/rover-3','GET',undefined,s.adminToken),branchView=await ok(root(branches[0])+'/observations/rover-3','GET',undefined,branches[0].adminToken);assert.deepEqual(sourceView,{...branchView,sessionError:'world_step_failed',simulationError:'world_step_failed'});
   const resumed=[];for(const b of branches){const state=await ok(root(b)+'/step','POST',{count:1},b.adminToken);assert(state.world.events.some(e=>e.kind==='collision_replan'&&e.agentId==='rover-3'&&e.tick===warm+1));resumed.push(state)}assert.deepEqual(resumed[0].world,resumed[1].world);
   await ok(root(branches[0])+'/dispatch-mode','POST',{mode:'external'},branches[0].adminToken);assert.deepEqual((await ok(root(branches[1]),'GET',undefined,branches[1].adminToken)).world,resumed[1].world);
   for(const b of branches){const final=await ok(root(b)+'/step','POST',{count:100},b.adminToken);assert(final.world.done&&!final.world.failed);assert.equal(final.world.tasks.filter(t=>t.status==='done').length,7);const stillParked=final.world.agents.find(a=>a.id==='rover-4');for(const k of ['x','y','battery','distance','status','disabled'])assert.equal(stillParked[k],parked[k]);assert.equal(final.world.asset.condition,'operational');assert.equal(final.world.part.location,'consumed')}
   assert.deepEqual((await ok(root(s),'GET',undefined,s.adminToken)).world,saved.world);
   for(const b of [s,...branches]){const history=await ok(root(b)+'/history?after=-1','GET',undefined,b.adminToken);assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'battery',sceneId:'lunar-outpost-v1'},frames:history.frames.map(f=>f.world)}));await ok(root(b),'DELETE',undefined,b.adminToken)}
  }
  assert.equal(staged.length,4);assert.equal(restored.length,4);console.log('Occupied work target HTTP: four rule/networked geometry/ray post-native-replan exceptions restore every native component and actual collider query, raw world/scoped observations/revision; independent journal retries retain parked bodies, finish7/7 and replay');
 }finally{failCase=null;restore();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
