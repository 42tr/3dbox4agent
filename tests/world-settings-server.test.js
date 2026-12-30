'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),{buildSync}=require('esbuild'),E=require('../src/engine'),Replay=require('../src/replay'),{createServer}=require('../server/world-server');
const scope={module:{exports:{}},exports:{}};vm.runInNewContext(buildSync({entryPoints:['src/world-settings.ts'],bundle:true,write:false,format:'cjs',target:'es2020'}).outputFiles[0].text,scope);const S=scope.module.exports;
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-settings-')),{server,req}=await require('./world-http').startNativeServer(createServer,dir,{checkStatus:true}),created=[];
 const ctx=()=>({key:'pending',values:{...S.defaultWorldSettings},customLabel:null,observer:false,busy:false,focused:false,latest:true,imported:false,failed:false,done:false,server:true,rays:true,current:{name:'new',seed:42,policy:'nearest',executionMode:'auto',dispatchMode:'rule',physicsMode:'kinematic',tick:0}});
 try{
  let selections=0;
  for(const [id] of S.settingsOptions.scenario){
   const c=ctx(),requestedMode=['auto','agent','primitive'][selections%3];
   Object.assign(c.values,{scenario:id,seed:String(selections),executionMode:requestedMode,policy:selections%2?'battery':'nearest',physicsMode:'rapier',sensorMode:'rapier'});
   const garden=id==='garden-maze-v1',expectedMode=garden?'primitive':requestedMode;
   const payload=S.settingsSession(E,c,null);
   assert.equal(payload.executionMode,expectedMode,id);
   const s=await req('/sessions','POST',payload);
   created.push(s);
   assert.equal(s.world.sceneId,id);
   assert.equal(s.world.seed,selections);
   assert.equal(s.world.executionMode,expectedMode,id);
   assert.equal(s.world.policy,c.values.policy);
   assert.equal(s.world.sensorModel,'rapier-ray-v1');
   assert.equal(s.recordingContext.runtime.worldAgentObservationVersion,1);
   if(garden){
    const {world}=await req('/sessions/'+s.sessionId+'/step','POST',{count:6},s.adminToken);
    const [rover]=world.agents;
    assert.equal(rover.status,'assigned');
    assert.equal(rover.distance,0);
    assert.deepEqual(rover.route,[]);
   }
   selections++;
   await req('/sessions/'+s.sessionId,'DELETE',undefined,s.adminToken);
  }
  const c=ctx();Object.assign(c.values,{scenario:'industrial-park-v1',seed:'713',policy:'battery',physicsMode:'rapier',sensorMode:'rapier',dispatchMode:'networked',linkProfile:'long',radioVisibility:'off',bandwidthProfile:'8',routePolicy:'energy',riskPolicy:'avoid'});
  const sourceConfig=S.settingsSession(E,c,null),source=await req('/sessions','POST',sourceConfig);created.push(source);const root='/sessions/'+source.sessionId;let state=await req(root+'/step','POST',{count:1},source.adminToken);c.key=source.sessionId;c.current={name:'industrial',seed:713,policy:'battery',executionMode:'auto',dispatchMode:state.world.dispatchMode,physicsMode:'rapier',tick:state.world.tick};
  assert.equal(state.world.communication.config.delay,12);assert.equal(state.world.communication.config.bytesPerTick,8);assert.equal(state.world.communication.config.lineOfSight,false);assert.equal(state.world.navigation,'energy');assert.equal(state.world.riskNavigation,'avoid');assert(state.world.communication.dispatchQueue.length>0);
  const before=state,revision=state.revision;let calls=0;const control=S.createWorldSettingsController({read:()=>c,change(k,v){c.values[k]=v},restart(){throw Error('dispatch must not recreate world')},async dispatch(mode){calls++;await req(root+'/dispatch-mode','POST',{mode},source.adminToken);state=await req(root,'GET',undefined,source.adminToken);return {ok:true}}});
  assert(control.edit(c.key,'seed','123').ok);assert(control.edit(c.key,'routePolicy','time').ok);const unchanged=await req(root,'GET',undefined,source.adminToken);assert.deepEqual(unchanged.world,before.world,'editing configuration must not send a mutation');assert.equal(unchanged.revision,before.revision);
  const branch=await req('/event-journals/'+source.sessionId+'/fork','POST',{revision},source.adminToken);created.push(branch);assert.deepEqual(branch.world,before.world);
  assert(control.edit(c.key,'dispatchMode','external').ok);assert((await control.submit(c.key,'dispatch')).ok);assert.equal(calls,1);assert.equal(state.world.seed,713);assert.equal(state.world.navigation,'energy');assert.equal(state.world.dispatchMode,'external');assert.equal(state.world.communication.dispatchQueue.length,0);assert(state.revision>revision);
  assert.equal((await req('/sessions/'+branch.sessionId,'GET',undefined,branch.adminToken)).world.dispatchMode,'networked','fork keeps independent original pending mode');
  const results=[];for(const s of [source,branch]){const r='/sessions/'+s.sessionId;await req(r+'/dispatch-mode','POST',{mode:'rule'},s.adminToken);let last=await req(r+'/step','POST',{count:500},s.adminToken);assert(last.world.done&&!last.world.failed);assert.equal(last.world.tasks.filter(t=>t.status==='done').length,5);const history=await req(r+'/history?after=-1','GET',undefined,s.adminToken);Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:713,policy:'battery',sceneId:last.world.sceneId,scene:sourceConfig.scene},frames:history.frames.map(f=>f.world)});results.push({tick:last.world.tick,completed:5})}
  console.log(JSON.stringify({builtinSelections:selections,immediateDispatchCalls:calls,independentCompletedBranches:results}));
  console.log('World settings payload with actual full-native HTTP/Rapier/rays: all '+selections+' built-in scenes, three execution modes, policies/seeds, owned metadata, real long-link/bandwidth/visibility/navigation/risk settings; editing has no world/revision mutation, immediate dispatch applies only mode and cancels pending commands; independent pending journal branch, two5/5 missions and replay passed');
 }finally{for(const s of created)await req('/sessions/'+s.sessionId,'DELETE',undefined,s.adminToken).catch(()=>{});await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
