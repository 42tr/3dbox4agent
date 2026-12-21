'use strict';
require('./native-phase-http-support')(); // Explicit leaf-phase HTTP compatibility fixture.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),C=require('../server/native-components'),Physics=require('../server/rust-physics'),Control=require('../server/rust-world-control'),E=require('../src/engine'),Replay=require('../src/replay'),Dispatch=require('../server/rust-world-dispatch'),Ledger=require('../server/rust-world-ledger'),{createServer}=require('../server/world-server');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-dispatch-events-')),oldDispatch=Dispatch.create,oldLedger=Ledger.create,captured=new WeakSet(),staged=[],restored=[];let failCase=null;
 const modules=Object.fromEntries(['motion','tasks','environment','resources','actions','peer','reports','perceptions','requests'].map(k=>[k,require('../server/rust-world-'+k)])),oldModules=Object.fromEntries(Object.entries(modules).map(([k,m])=>[k,m.create])),oldControl=Control.create,oldPhysics=Physics.createPhysics,nativeByWorld=new WeakMap(),physicsByWorld=new WeakMap(),beforeNative=[],restoredNative=[];
 function register(w,k,n){let r=nativeByWorld.get(w);if(!r)nativeByWorld.set(w,r={});r[k]=n}
 function hashes(w){const result=Object.entries(nativeByWorld.get(w)).sort(([a],[b])=>a.localeCompare(b)).map(([k,n])=>[k,crypto.createHash('sha256').update(k==='motion'?n.snapshot()+n.snapshotExecution():n.snapshot()).digest('hex')]);const p=physicsByWorld.get(w);if(p)result.push(['physics',crypto.createHash('sha256').update(JSON.stringify(w.agents.map(a=>p.lidar(a,1.5,8,100)))).digest('hex')]);return result}
 function throwAfter(w){captured.add(w);staged.push(E.snapshot(w));assert.notDeepEqual(hashes(w),beforeNative.at(-1));throw Error('post-native dispatch event exception')}
 Physics.createPhysics=w=>{const p=oldPhysics(w);physicsByWorld.set(w,p);return p};
 for(const [k,m]of Object.entries(modules))m.create=(w,...args)=>{const store=oldModules[k](w,...args);if(k==='motion')return {...store,execution(world){const e=store.execution(world);register(w,k,C.reference(e,'execution').native);return e}};register(w,k,C.reference(store,k).native);return store};
 Control.create=(w,...args)=>{const c=oldControl(w,...args);register(w,'control',C.reference(c,'control').native);return {...c,time(...args){if(failCase)beforeNative.push(hashes(w));return c.time(...args)}}};
 Dispatch.create=w=>{const d=oldDispatch(w);register(w,'dispatch',C.reference(d,'dispatch').native);return {...d,get views(){return d.views},automaticEvents(...args){const r=d.automaticEvents(...args);if(failCase)throwAfter(w);return r}}};
 Ledger.create=w=>{const l=oldLedger(w);register(w,'ledger',C.reference(l,'ledger').native);return {...l,get tick(){return l.tick},get done(){return l.done},get failed(){return l.failed},get events(){return l.events},control(world){return l.control.call(this,world)},free(){if(captured.has(w)){restored.push(E.snapshot(w));restoredNative.push(hashes(w))}l.free()}}};

 const {server,base}=await require('./world-http').startNativeServer(createServer,dir);
 const req=require('./world-http').request(base);
 const root=s=>'/sessions/'+s.sessionId,kinds=['rule_multi','rule_cross_role','rule_resource','network_multi','network_retry','rule_primitive','rule_agent','no_candidates'];
 try{
  for(const kind of kinds){
   const scene=E.getScene('industrial-park-parallel-v1');Object.assign(scene.communication,{delay:2,ttl:30,decisionMaxAge:20,lossRate:kind==='network_retry'?1:0});
   if(kind==='rule_cross_role')scene.agents=scene.agents.map(a=>({...a,role:'support-'+a.role,mobility:a.role==='drone'?'air':'ground'}));
   if(kind==='rule_resource'){const d=scene.tasks.find(t=>t.behavior==='deliver');scene.tasks=[{...d,dependsOn:[],priority:90},{...scene.tasks[0],id:'extra',priority:20}]}
   if(kind==='no_candidates')scene.tasks=[{...scene.tasks[0],capability:'unavailable'}];
   const mode=kind.startsWith('network')?'networked':'rule',executionMode=kind==='rule_primitive'?'primitive':kind==='rule_agent'?'agent':'auto';
   const [code,s]=await req('/sessions','POST',{scene,dispatchMode:mode,executionMode,physicsMode:'rapier',sensorMode:'rapier'});assert.equal(code,201);assert.equal(s.recordingContext.runtime.worldAutomaticDispatchVersion,1);
   if(kind==='network_retry')assert.equal((await req(root(s)+'/step','POST',{count:4},s.adminToken))[0],200);
   const [,saved]=await req(root(s),'GET',undefined,s.adminToken);failCase=kind;const [failed,error]=await req(root(s)+'/step','POST',{count:1},s.adminToken);failCase=null;
   assert.equal(failed,503,kind);assert.deepEqual(error,{error:'world_step_failed'});assert.deepEqual(restored.at(-1),saved.world,kind+' raw world rollback');assert.deepEqual(restoredNative.at(-1),beforeNative.at(-1),kind+' all native/collider rollback');
   const stagedWorld=staged.at(-1);if(kind==='no_candidates')assert.equal(stagedWorld.tasks.filter(t=>t.status==='active').length,0);else if(mode==='rule'){assert(stagedWorld.tasks.filter(t=>t.status==='active').length>=2);if(kind==='rule_resource')assert.equal(stagedWorld.part.reservedBy,scene.tasks[0].id)}else assert(stagedWorld.communication.dispatchQueue.length>=2);
   const [,frozen]=await req(root(s),'GET',undefined,s.adminToken);assert.deepEqual(frozen.world,saved.world);assert.equal(frozen.revision,saved.revision);assert.equal(frozen.simulationError,'world_step_failed');
   const branches=[];for(let i=0;i<2;i++){const [status,b]=await req('/event-journals/'+s.sessionId+'/fork','POST',{revision:saved.revision},s.adminToken);assert.equal(status,201,kind);assert.deepEqual(b.world,saved.world);branches.push(b)}
   const actor=saved.world.agents[0].id;const [,sourceView]=await req(root(s)+'/observations/'+actor,'GET',undefined,s.adminToken),[,branchView]=await req(root(branches[0])+'/observations/'+actor,'GET',undefined,branches[0].adminToken);assert.deepEqual(sourceView,{...branchView,sessionError:'world_step_failed',simulationError:'world_step_failed'});
   for(const b of branches){const [status,next]=await req(root(b)+'/step','POST',{count:6},b.adminToken);assert.equal(status,200,kind+': '+next.error);if(kind==='no_candidates')assert(next.world.done&&next.world.failed);else if(mode==='rule')assert(next.world.tasks.some(t=>t.status==='active'));else assert(next.world.events.some(e=>e.kind==='dispatch_sent'));}
   // A mutation in one recovered branch never affects its sibling or source.
   const [,otherBefore]=await req(root(branches[1]),'GET',undefined,branches[1].adminToken);if(kind!=='no_candidates')assert.equal((await req(root(branches[0])+'/dispatch-mode','POST',{mode:'external'},branches[0].adminToken))[0],200);assert.deepEqual((await req(root(branches[1]),'GET',undefined,branches[1].adminToken))[1].world,otherBefore.world);assert.deepEqual((await req(root(s),'GET',undefined,s.adminToken))[1].world,saved.world);
   for(const b of [s,...branches]){const [,history]=await req(root(b)+'/history?after=-1','GET',undefined,b.adminToken);assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:history.frames.map(f=>f.world)}));assert.equal((await req(root(b),'DELETE',undefined,b.adminToken))[0],200)}
  }
  assert.equal(staged.length,kinds.length);assert.equal(restored.length,kinds.length);console.log(`Native automatic dispatch HTTP: ${kinds.length} post-batch assignment/resource/queue/retry/agent/primitive/empty failures restore every native component, collider queries and committed world/scoped observations/revision; two independent journal branches retain identical recovery and replay`);
 }finally{failCase=null;Dispatch.create=oldDispatch;Ledger.create=oldLedger;Control.create=oldControl;Physics.createPhysics=oldPhysics;for(const [k,m]of Object.entries(modules))m.create=oldModules[k];await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
