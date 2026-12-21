'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),{buildSync}=require('esbuild'),{spawn}=require('node:child_process'),R=require('../src/replay'),{fixture}=require('./fleet-fault-support'),{createServer}=require('../server/world-server');
const scope={module:{exports:{}},exports:{},URL};vm.runInNewContext(buildSync({entryPoints:['src/device-credentials.ts'],bundle:true,write:false,platform:'node',format:'cjs'}).outputFiles[0].text,scope);const D=scope.module.exports;
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-rescue-search-')),server=createServer({physicsBackend:'rust',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust',journalDir:dir,replayJournal:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port,owned=[],children=[];
 const req=require('./world-http').request(base,{checkStatus:true,alwaysJson:true});
 try{for(const sensorMode of ['geometry','rapier']){
  const scene=fixture();scene.sensorRange=12;scene.tasks[1].duration=200;const s=await req('/sessions','POST',{scene,seed:42,physicsMode:'rapier',sensorMode});owned.push(s);const root='/sessions/'+s.sessionId,post=(route,data)=>req(root+route,'POST',data,s.adminToken);let state=s;
  for(let i=0;i<100&&state.world.tasks[0].status!=='done';i++)state=await post('/step',{count:1});assert.equal(state.world.tasks[0].status,'done');const target=state.world.agents.find(a=>a.id==='relay-1'),before=structuredClone(target);state=await post('/fault',{agentId:target.id,expectedFaultGeneration:0});
  let credential,busy=false;const issue=D.createDeviceCredentialController({read:()=>({key:s.sessionId,selected:'rescuer-1',observer:false,imported:false,latest:true,failed:false,done:false,busy,running:false,remote:true,connection:{origin:base,sessionId:s.sessionId},agents:state.world.agents.map(a=>({...a,...(a.rescue?{rescueWorkTicks:a.rescue.workTicks}:{})}))}),setBusy(v){busy=v},async issue(id){credential=await post('/agents/'+id+'/credentials',{});return credential}}),result=await issue(s.sessionId,'rescuer-1',true);assert(result.ok);
  const own=await req(root+'/observations/rescuer-1','GET',undefined,credential.agentToken);assert(!own.memory.some(c=>c.id===target.id&&c.status==='fault'));await assert.rejects(req(root,'GET',undefined,credential.agentToken),e=>e.status===403);
  const child=sensorMode==='geometry'?spawn('/bin/sh',['-c',result.command+' --poll .01'],{stdio:['ignore','pipe','pipe']}):spawn('python3',['tests/rescue_search_grpc_test.py'],{env:{...process.env,PYTHONPATH:'sdk/python',URL:base,SID:s.sessionId,TOKEN:credential.agentToken},stdio:['ignore','pipe','pipe']});children.push(child);let output='',failure='',exit=null;child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>failure+=b);child.once('close',code=>exit=code);
  // The rescuer is the only agent polling this session. Both transports
  // finish the previous policy step before requesting another observation.
  // Two reads after each tick give the helper one full turn even on a busy CPU.
  const reads=async()=>(await req(root+'/observation-transport','GET',undefined,s.adminToken)).agent.httpResponses;
  for(let i=0;i<300&&!state.world.done;i++){
   const next=await reads()+2,deadline=Date.now()+5000;
   while(await reads()<next){
    assert.equal(exit,null,'scoped process exited early: '+failure.slice(0,300));
    assert(Date.now()<deadline,'rescuer stopped polling at tick '+state.world.tick+' ('+sensorMode+')');
    await new Promise(r=>setTimeout(r,10));
   }
   state=await post('/step',{count:1});
  }
  assert(state.world.done&&!state.world.failed);if(exit===null)exit=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('helper exit timeout')),5000);child.once('close',code=>{clearTimeout(timer);resolve(code)})});assert.equal(exit,0,failure.slice(0,300));
  const reset=state.world.events.find(e=>e.kind==='rescue_completed'&&e.targetAgentId===target.id);assert(reset);assert.equal(reset.workTicks,6);const final=state.world.agents.find(a=>a.id===target.id);assert(!final.disabled);assert.deepEqual(final.relayState,before.relayState);assert.deepEqual([final.x,final.y],[before.x,before.y]);assert.equal(final.battery,before.battery);assert(state.world.actions.some(a=>a.agentId==='rescuer-1'&&a.requestId.includes('-search-')&&a.status==='cancelled'));assert.equal(state.world.replans,0);
  const h=await req(root+'/history?after=-1','GET',undefined,s.adminToken);assert(R.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:scene.id,scene},frames:h.frames.map(f=>f.world)}));
  console.log(JSON.stringify({sensorMode,transport:sensorMode==='geometry'?'generated HTTP SDK command':'scoped gRPC',initialFaultUnseen:true,actualPatrolFoundContact:true,patrolCancelledForRescue:true,resetTick:reset.tick,residentIdentityChargeAndPositionPreserved:true,completedTasks:2,archiveFrames:h.frames.length}));
 }}finally{for(const c of children)if(c.exitCode===null)c.kill('SIGTERM');for(const s of owned)await req('/sessions/'+s.sessionId,'DELETE',undefined,s.adminToken).catch(()=>{});await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
