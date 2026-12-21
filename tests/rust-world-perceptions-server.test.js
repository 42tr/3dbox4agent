'use strict';
require('./native-phase-http-support')(); // Explicit leaf-phase perception HTTP fixture.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),E=require('../src/engine'),R=require('../src/replay'),N=require('../server/rust-world-perceptions'),{createServer}=require('../server/world-server');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-perceptions-')),original=N.create;let inject=false,injectSync=false,rejected=0;
 N.create=(world,physics)=>{const linked=physics?{...physics,syncRoadblocks(blocks){if(injectSync){rejected++;return physics.syncRoadblocks([{id:'invalid',x:0,y:0,w:0,h:1,height:1}])}return physics.syncRoadblocks(blocks)}}:null;const store=original(world,linked);return {...store,refresh(s){if(inject){rejected++;return store.refresh({...s,agents:s.agents.map((a,i)=>i===1?s.agents[0]:a)})}return store.refresh(s)}}};
 const {server,base}=await require('./world-http').startNativeServer(createServer,dir);
 const req=require('./world-http').request(base,{alwaysJson:true});
 const created=[];
 try{
  const [,health]=await req('/health');assert.equal(health.runtime.worldPerceptionsBackend,'rust');assert.equal(health.features.worldPerceptions,1);
  for(const sensorMode of ['geometry','rapier']){
   const scene=E.getScene();scene.obstacles=[];scene.sensorRange=10000;const [code,source]=await req('/sessions','POST',{scene,physicsMode:'rapier',sensorMode,dispatchMode:'external'});assert.equal(code,201);created.push(source);const root='/sessions/'+source.sessionId;assert.equal(source.recordingContext.runtime.worldPerceptionsBackend,'rust');
   const [,credential]=await req(root+'/agents/drone-1/credentials','POST',{},source.adminToken),[,other]=await req(root+'/agents/drone-2/credentials','POST',{},source.adminToken);assert.equal((await req(root+'/observations/drone-1','GET',undefined,other.agentToken))[0],403);const [,observed]=await req(root+'/observations/drone-1','GET',undefined,credential.agentToken);assert.equal(observed.self.id,'drone-1');assert.equal(observed.nearby.length,14);
   // Native refresh rejection after graph/motion/execution/resource mutations
   // on assignment must retain the previous state, including scoped memory.
   inject=true;const [fail,error]=await req(root+'/assign','POST',{taskId:'inspect',agentId:'drone-1'},source.adminToken);inject=false;assert.equal(fail,503);assert.deepEqual(error,{error:'world_step_failed'});const [,frozen]=await req(root,'GET',undefined,source.adminToken);assert.equal(frozen.revision,0);assert.equal(frozen.sessionError,'world_step_failed');assert.deepEqual(frozen.world,source.world);assert.deepEqual((await req(root+'/observations/drone-1','GET',undefined,credential.agentToken))[1],{...observed,sessionError:'world_step_failed',simulationError:'world_step_failed'});assert.equal((await req(root+'/step','POST',{count:1},source.adminToken))[0],503);
   const [forkCode,fork]=await req('/event-journals/'+source.sessionId+'/fork','POST',{revision:0},source.adminToken);assert.equal(forkCode,201);created.push(fork);assert.deepEqual(fork.world,source.world);const fr='/sessions/'+fork.sessionId;assert.equal((await req(fr+'/assign','POST',{taskId:'inspect',agentId:'drone-1'},fork.adminToken))[0],200);let [,moving]=await req(fr+'/step','POST',{count:4},fork.adminToken);assert(moving.world.agents[0].distance>0);
   inject=true;const [stepFail,stepError]=await req(fr+'/step','POST',{count:1},fork.adminToken);inject=false;assert.equal(stepFail,503);assert.equal(stepError.error,'world_step_failed');assert.deepEqual((await req(fr,'GET',undefined,fork.adminToken))[1].world,moving.world);
   // Fork the committed moving snapshot twice. Only one observer is disabled;
   // its memory ages out at exactly 31 ticks while its sibling refreshes.
   const children=[];for(let i=0;i<2;i++){const [status,child]=await req('/event-journals/'+fork.sessionId+'/fork','POST',{revision:moving.revision},fork.adminToken);assert.equal(status,201);created.push(child);children.push(child);assert.deepEqual(child.world,moving.world)}
   const disabled=children[0],live=children[1],dr='/sessions/'+disabled.sessionId,lr='/sessions/'+live.sessionId;
   const [faultCode,fault]=await req(dr+'/fault','POST',{},disabled.adminToken);assert.equal(faultCode,200);assert(fault.world.agents[0].disabled);const [,then]=await req(dr+'/observations/drone-1','GET',undefined,disabled.adminToken);assert.equal(then.nearby.length,0);assert(then.memory.some(x=>!x.current));
   const [,aged]=await req(dr+'/step','POST',{count:31},disabled.adminToken);assert(!aged.world.done);assert.equal(aged.world.perceptions['drone-1'].memory.length,0);const [,fresh]=await req(lr+'/step','POST',{count:31},live.adminToken);assert(fresh.world.perceptions['drone-1'].memory.some(x=>x.observedTick===fresh.world.tick));assert.equal((await req(root,'GET',undefined,source.adminToken))[1].world.tick,0);
   for(const s of [source,fork,...children]){const [,history]=await req('/sessions/'+s.sessionId+'/history?after=-1','GET',undefined,s.adminToken);assert(R.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:history.frames.map(f=>f.world)}))}
  }
  const [syncCode,sync]=await req('/sessions','POST',{physicsMode:'rapier',sensorMode:'rapier',dispatchMode:'external'});assert.equal(syncCode,201);created.push(sync);injectSync=true;assert.equal((await req('/sessions/'+sync.sessionId+'/assign','POST',{taskId:'inspect',agentId:'drone-1'},sync.adminToken))[0],503);injectSync=false;const [,frozenSync]=await req('/sessions/'+sync.sessionId,'GET',undefined,sync.adminToken);assert.equal(frozenSync.sessionError,'world_step_failed');assert.equal(frozenSync.revision,sync.revision);assert.deepEqual(frozenSync.world,sync.world);
  assert.equal(rejected,5);for(const s of created)assert.equal((await req('/sessions/'+s.sessionId,'DELETE',undefined,s.adminToken))[0],200);
  console.log('Native perception HTTP credentials, assignment/step failure isolation, committed ray/geometry observations, independently aging/fresh journal forks and replay passed');
 }finally{inject=false;injectSync=false;N.create=original;await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
