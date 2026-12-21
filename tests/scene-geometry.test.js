'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const E=require('../src/engine'),C=require('../packages/scene-core'),Replay=require('../src/replay'),Edits=require('../packages/world/src/scene-edits'),{createServer}=require('../server/world-server'),Journal=require('../server/event-journal');
const Physics=require('../server/rust-physics'),Perceptions=require('../server/rust-world-perceptions');
const scene=C.compileDocument(C.createDocument(),E).world;
scene.agents[0].camera={enabled:true,mount:[0,1.4,.9],yaw:0,pitch:-6,fov:70,range:50,updateTicks:10,resolution:[160,90]};
const rect=(id='box',x=40,y=43,w=8,h=9)=>({id,x,y,w,h,height:5});
const command=(requestId,revision=0,geometry=0,operations=[{op:'add',id:'box',obstacle:rect()}])=>({requestId,expectedRevision:revision,expectedGeometryRevision:geometry,operations});
function checkHistory(frames){const a={format:'3dbox-prototype-v2',config:{seed:42,policy:'nearest',scene,sceneId:scene.id},frames};assert(Replay.validateArchive(a));return a}
(async()=>{
 const w=E.create(42,'nearest',scene,{dispatchMode:'external'}),before=E.snapshot(w),q=command('first');
 assert(E.assign(w,'task-survey','agent-rover').ok);const assigned=E.snapshot(w),preview=E.previewSceneGeometry(w,q);assert(preview.ok&&preview.replanned===1);assert.deepEqual(E.snapshot(w),assigned,'preview is read only');
 assert(E.editSceneGeometry(w,q).ok);assert.equal(w.geometryEdits.revision,1);assert.notDeepEqual(w.agents[0].route,assigned.agents[0].route);assert(E.editSceneGeometry(w,q).duplicate);
 assert.equal(E.editSceneGeometry(w,{...q,operations:[{op:'remove',id:'box'}]}).reason,'geometry_request_conflict');
 const edited=E.snapshot(w),archive=checkHistory([before,assigned,edited]);
 for(const change of [a=>a.frames[2].obstacles[0].x++,a=>a.frames[2].geometryEdits.edits[0].operations[0].obstacle.x++,a=>a.frames[2].events.pop(),a=>a.frames[2].geometryEdits.edits[0].expectedRevision++,a=>a.frames[2].geometryEdits.edits[0].expectedGeometryRevision++,a=>a.format='3dbox-prototype-v1',a=>a.frames.push(assigned)]){const bad=structuredClone(archive);change(bad);assert.throws(()=>Replay.validateArchive(bad))}
 assert(checkHistory([edited]),'truncated history derives from immutable baseline');
 const invalid=[{ops:[{op:'add',id:'occupied',obstacle:rect('occupied',20,30,2,2)}],reason:'geometry_agent_occupied'},{ops:[{op:'add',id:'target',obstacle:rect('target',74,74,2,2)}],reason:'geometry_blocks_target'},{ops:[{op:'remove',id:'missing'}],reason:'unknown_obstacle'},{ops:[{op:'add',id:'box',obstacle:rect()}],reason:'obstacle_id_exists'}];
 for(const [i,test] of invalid.entries()){const saved=E.snapshot(w);assert.equal(E.editSceneGeometry(w,command('invalid'+i,0,1,test.ops)).reason,test.reason);assert.deepEqual(E.snapshot(w),saved)}
 assert.equal(E.previewSceneGeometry(w,command('blocked',0,1,[{op:'add',id:'wall',obstacle:rect('wall',30,0,4,100)}])).reason,'geometry_route_unreachable');
 await require('../server/physics').initialize();
 for(const backend of ['../server/physics','../server/rust-physics']){
  const world=E.create(42,'nearest',scene,{dispatchMode:'external',physicsMode:'rapier'}),other=E.create(42,'nearest',scene,{dispatchMode:'external',physicsMode:'rapier'}),adapter=require(backend),physics=adapter.createPhysics(world),reference=adapter.createPhysics(other),saved=E.snapshot(world);
  try{const broken={...physics,replaceObstacles(obstacles){physics.replaceObstacles(obstacles);throw Error('after standalone collider update')}};assert.throws(()=>E.editSceneGeometry(world,command('standalone',0,0,[{op:'add',id:'nearby',obstacle:rect('nearby',25,29,3,4)}]),broken),e=>e.rollbackRestored===true);assert.deepEqual(E.snapshot(world),saved);assert.deepEqual(physics.move(world.agents[0],10,0),reference.move(other.agents[0],10,0),'standalone physical fallback restores free movement')}finally{physics.free();reference.free()}
 }
 const originalPhysics=Physics.createPhysics,originalPerceptions=Perceptions.create;let failPhysics=false,failPerceptions=false;
 Physics.createPhysics=s=>{const p=originalPhysics(s);return {...p,replaceObstacles(obs){p.replaceObstacles(obs);if(failPhysics){failPhysics=false;throw Error('after static colliders changed')}}}};
 Perceptions.create=(s,p)=>{const v=originalPerceptions(s,p);return {...v,refresh(world){v.refresh(world);if(failPerceptions){failPerceptions=false;throw Error('after sensor refresh')}}}};
 try{for(const [i,options] of [{},{physicsBackend:'wasm'},{physicsBackend:'rust',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust'}].entries()){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scene-edit-')),server=require('./service-fixtures').createServer({...options,journalDir:dir,replayJournal:true});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
   const base='http://127.0.0.1:'+server.address().port;async function api(route,method='GET',data,token,status=200,geometry){const r=await fetch(base+route,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),...(data!==undefined?{'content-type':'application/json'}:{}),...(geometry===undefined?{}:{'x-3dbox-geometry-revision':String(geometry)})},body:data===undefined?undefined:JSON.stringify(data)}),v=await r.json();assert.equal(r.status,status,JSON.stringify(v));return v}
   const created=await api('/sessions','POST',{scene,seed:42,dispatchMode:'external',...(i?{physicsMode:'rapier',...(i===2?{sensorMode:'rapier'}:{})}:{})},undefined,201),root='/sessions/'+created.sessionId,token=created.adminToken;
   const scoped=await api(root+'/agents/agent-rover/credentials','POST',{},token,201),observer=await api(root+'/observer/credentials','POST',{},token,201);
   await api(root+'/scene-geometry','POST',q,scoped.agentToken,403);await api(root+'/scene-geometry','POST',q,observer.observerToken,403);
   await api(root+'/run','POST',{},token);assert.equal((await api(root+'/scene-geometry','POST',q,token,409)).error,'world_running');await api(root+'/pause','POST',{},token);
   let current=await api(root,'GET',undefined,token);assert.equal((await api(root+'/scene-geometry','POST',command('stale',current.revision+1),token,409)).error,'world_revision_changed');
   const input=command('http-first',current.revision);const p=await api(root+'/scene-geometry-preview','POST',input,token);assert.equal(p.obstacles.length,1);assert.deepEqual((await api(root,'GET',undefined,token)).world,current.world);
   if(i===2&&!process.env.BOX_BACKEND_BIN){const lidar=(await api(root+'/agents/agent-rover/lidar','POST',{count:36,range:30},token)).distances;
    for(const failure of ['physics','perceptions']){if(failure==='physics')failPhysics=true;else failPerceptions=true;const failed=await api(root+'/scene-geometry','POST',input,token,503);assert.equal(failed.rollbackRestored,true);const saved=await api(root,'GET',undefined,token);assert.equal(saved.revision,current.revision);assert.deepEqual(saved.world,current.world);assert.deepEqual((await api(root+'/agents/agent-rover/lidar','POST',{count:36,range:30},token)).distances,lidar)}
   }
   current=await api(root+'/scene-geometry','POST',input,token);assert.equal(current.world.geometryEdits.revision,1);assert.equal(current.world.obstacles.length,1);assert.equal(current.receipt.geometryRevision,1);assert.equal((await api(root+'/scene-geometry','POST',input,token)).duplicate,true);
   assert.equal((await api(root+'/agents/agent-rover/actions','POST',{requestId:'stale-action',type:'scan',targetTick:current.world.tick+1,expiresTick:current.world.tick+5},scoped.agentToken,409)).error,'geometry_revision_changed');
   assert.equal((await api(root+'/observations/agent-rover','GET',undefined,scoped.agentToken)).geometryRevision,1);
   await api(root+'/agents/agent-rover/actions','POST',{requestId:'fresh-action',type:'scan',targetTick:current.world.tick+1,expiresTick:current.world.tick+5},scoped.agentToken,200,1);
   await api(root+'/step','POST',{count:6},token);current=await api(root,'GET',undefined,token);
   const moved=command('move',current.revision,1,[{op:'replace',id:'box',obstacle:rect('box',45,43)}]);current=await api(root+'/scene-geometry','POST',moved,token);assert.equal(current.world.obstacles[0].x,45);assert.equal(current.cameraFrames['agent-rover'].tick,current.world.tick,'geometry commit refreshes cameras between scheduled sensor ticks');
   const fork=await api('/event-journals/'+created.sessionId+'/fork','POST',{revision:current.revision},token,201);assert.deepEqual(fork.world.geometryEdits,current.world.geometryEdits);assert.equal(fork.world.obstacles[0].x,45);await api('/sessions/'+fork.sessionId+'/scene-geometry','POST',moved,fork.adminToken,409);
   current=await api(root+'/scene-geometry','POST',command('remove',current.revision,2,[{op:'remove',id:'box'}]),token);assert.equal(current.world.obstacles.length,0);
   assert.equal((await api(root+'/scene-geometry','POST',input,token)).receipt.geometryRevision,1,'retry retains original receipt after later edits');
   const history=await api(root+'/history?after=-1&camera=0','GET',undefined,token);checkHistory(history.frames.map(f=>f.world));
   await api(root+'/assign','POST',{taskId:'task-survey',agentId:'agent-rover'},token);current=await api(root,'GET',undefined,token);current=await api(root+'/scene-geometry','POST',command('detour',current.revision,3),token);assert.equal(current.receipt.replanned,1);
   while(!current.world.done&&current.world.tick<200)current=await api(root+'/step','POST',{count:10},token);assert(current.world.done&&!current.world.failed,'edited session completes using new physics and routes');
   await api('/sessions/'+fork.sessionId,'DELETE',undefined,fork.adminToken);await api(root,'DELETE',undefined,token);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
 }}finally{Physics.createPhysics=originalPhysics;Perceptions.create=originalPerceptions}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scene-edit-journal-'));let fail=false;const server=createServer({journalDir:dir,replayJournal:true,journalApi:{...Journal,create(...args){const j=Journal.create(...args);return {...j,append(...a){if(fail)throw Error('disk unavailable');return j.append(...a)}}}}});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{const base='http://127.0.0.1:'+server.address().port;let r=await fetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scene,dispatchMode:'external'})}),s=await r.json();fail=true;const opts={method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+s.adminToken},body:JSON.stringify(q)};r=await fetch(base+'/sessions/'+s.sessionId+'/scene-geometry',opts);assert.equal(r.status,503);assert.equal((await r.json()).rollbackRestored,true);r=await fetch(base+'/sessions/'+s.sessionId,{headers:opts.headers});const after=await r.json();assert.deepEqual(after.world,s.world);assert.equal(after.revision,s.revision);assert.equal(after.journal.healthy,false);assert.equal((await fetch(base+'/sessions/'+s.sessionId+'/scene-geometry',opts)).status,503)}finally{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
 assert(Edits.validRequest(q));console.log('Live geometry: preview purity, occupancy/target/path guards, add/replace/remove, route completion, JS/WASM/Rust, native rollback after collider/perception failures, atomic journal failure, scoped revision fence, idempotency, journal fork and v2 replay integrity passed');
})().catch(e=>{console.error(e);process.exitCode=1});
