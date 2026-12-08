'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),http=require('node:http');
const C=require('../packages/world/src/drone-training/course'),R=require('../packages/world/src/drone-training/runtime'),{verifyBaseline}=require('../packages/world/src/drone-training/baseline'),{buildBaselineTrajectory}=require('../packages/world/src/drone-training/baseline-trajectory');
const S=require('../packages/world/src/drone-training/scene-course'),{trainingScene}=require('./fixtures/drone-scene'),{createTrainingService}=require('../packages/world/server/drone-training-service');
test('reference trajectories exactly reproduce preset and scene baselines without changing engine or course state',()=>{
 for(const course of [...C.presets().map(p=>C.preset(p.id)),C.compileDraft(S.draftFromScene(trainingScene()))]){
  const before=JSON.stringify(course),result=buildBaselineTrajectory(course);assert.equal(result.available,true);assert.equal(result.elapsed,verifyBaseline(course).elapsed);assert.equal(result.frames[0].elapsed,0);assert.equal(result.frames.at(-1).elapsed,result.elapsed);assert.equal(JSON.stringify(course),before);
  const run=R.create(course);R.command(run,{type:'baseline',enabled:true});R.command(run,{type:'start'});while(['countdown','running'].includes(run.state.status))R.step(run);assert.deepEqual(result.frames.at(-1).position,run.state.position);assert.equal(run.state.collisions,0);
 }
 const draft=C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+crypto.randomUUID());draft.timeLimitSeconds=10;const blocked=buildBaselineTrajectory(C.compileDraft(draft));assert.equal(blocked.available,false);assert.equal(blocked.frames,undefined,'failed references never appear as a partial successful route');
});
test('collision windows clip to recorded bounds, skip countdown and use authoritative contacts safely',async()=>{
 const {collisionWindow,collisionPoint,frameAtTick}=await import('../packages/console/src/drone-replay.mjs');
 const frames=[{tick:0,elapsed:0,status:'ready',position:[0,.25,0]},...Array.from({length:100},(_,i)=>({tick:i+1,elapsed:0,status:'countdown',position:[0,.25,0]})),...Array.from({length:101},(_,i)=>({tick:101+i,elapsed:i*.05,status:'running',position:[i,2.5,0]}))];
 const event={tick:141,time:2,position:[39.5,2.5,0]};assert.deepEqual(collisionWindow(frames,event),{start:101,end:181,at:141});assert.deepEqual(collisionPoint(frames,event),event.position);
 assert.deepEqual(collisionPoint(frames,{tick:141,position:[NaN]}),frames[141].position);assert.equal(frameAtTick(frames,141.9),141);assert.equal(frameAtTick(frames,9999),201);
 const nearStart=collisionWindow(frames,{tick:103});assert.equal(nearStart.start,101);assert.equal(nearStart.end,143);const nearEnd=collisionWindow(frames,{tick:200});assert.equal(nearEnd.end,201);
 const one=[{tick:10,elapsed:0,status:'running',position:[0,1,0]}];assert.deepEqual(collisionWindow(one,{tick:10}),{start:0,end:0,at:0});
});
test('ghost alignment interpolates active flight time and clamps completed references; mismatched data is refused',async()=>{
 const {sampleBaseline,positionDifference,validateReference}=await import('../packages/console/src/drone-replay.mjs');
 const frames=[{elapsed:0,position:[0,2,0]},{elapsed:1,position:[2,4,0]},{elapsed:2,position:[4,4,0]}];
 assert.deepEqual(sampleBaseline(frames,.5),{position:[1,3,0],finished:false});assert.deepEqual(sampleBaseline(frames,99),{position:[4,4,0],finished:true});assert.equal(positionDifference([1,3,3],sampleBaseline(frames,.5)),3);
 const archive={engineHash:'engine',courseHash:'course'},valid={...archive,physics:'kinematic-3d-v1',available:true,elapsed:2,frames};assert.equal(validateReference(valid,archive),valid);
 for(const value of [{...valid,courseHash:'wrong'},{...valid,engineHash:'wrong'},{...valid,elapsed:3},{...valid,frames:[{elapsed:0,position:[NaN,0,0]}]},{...valid,frames:[frames[1],frames[0]]}])assert.throws(()=>validateReference(value,archive));
});
test('public read-only reference API pins both fingerprints and does not allocate a training session',async()=>{
 const service=createTrainingService({maxSessions:1}),server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost')))res.end('{}')});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/training/v1/';
 async function call(route,method='GET',body,token){const res=await fetch(base+route,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,...await res.json()}}
 try{
  const session=await call('sessions','POST',{presetId:'hall-basic-v1',clock:'manual',creationKey:crypto.randomUUID().replace(/-/g,'')});assert.equal(session.status,201);
  const report=await call('sessions/'+session.sessionId+'/report','GET',undefined,session.token),payload={course:report.course,courseHash:report.courseHash,engineHash:report.engineHash};
  const reference=await call('replay-baseline','POST',payload);assert.equal(reference.status,200);assert.equal(reference.available,true);assert.equal(reference.elapsed,22.5);assert(reference.frames.length>400);assert(!JSON.stringify(reference).includes(session.token));assert(!reference.course);assert(!reference.history);
  const again=await call('replay-baseline','POST',payload);assert.deepEqual(again,reference);assert.equal((await call('sessions/'+session.sessionId,'GET',undefined,session.token)).state.tick,0,'reference never advances current session');
  assert.equal((await call('replay-baseline','POST',{...payload,engineHash:'0'.repeat(64)})).status,409);assert.equal((await call('replay-baseline','POST',{...payload,courseHash:'0'.repeat(64)})).status,422);
  const forged=structuredClone(payload);forged.course.gates[0].center[0]++;assert.equal((await call('replay-baseline','POST',forged)).status,422);
  const draft=S.draftFromScene(trainingScene());const config=C.compileDraft(draft),hash=crypto.createHash('sha256').update(JSON.stringify(C.canonical(config))).digest('hex');const scene=await call('replay-baseline','POST',{engineHash:report.engineHash,courseHash:hash,course:config});assert.equal(scene.status,200);assert.equal(scene.available,true);assert.deepEqual(scene.frames.at(-1).position,buildBaselineTrajectory(config).frames.at(-1).position);
  const tooShort=C.compileDraft({...draft,scene:{...draft.scene,droneTraining:{...draft.scene.droneTraining,timeLimitSeconds:10}}});const unavailable=await call('replay-baseline','POST',{engineHash:report.engineHash,courseHash:crypto.createHash('sha256').update(JSON.stringify(C.canonical(tooShort))).digest('hex'),course:tooShort});assert.equal(unavailable.available,false);assert.equal(unavailable.frames,undefined);
 }finally{service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
});
