'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),http=require('node:http');
const O=require('../packages/scene-core/src/training-options'),C=require('../packages/world/src/drone-training/course'),S=require('../packages/world/src/drone-training/scene-course'),R=require('../packages/world/src/drone-training/runtime'),{trainingScene}=require('./fixtures/drone-scene'),{createTrainingService}=require('../packages/world/server/drone-training-service'),{compatibleEngine}=require('../packages/world/server/drone-engine-version');
const key=()=>crypto.randomUUID(),legacy='a1b838c24fd48b57e66ea56452eed8d6f92accb4179229b6e61b669705978b3a';
test('named difficulty versions change flight limits and time, preserving all scene, body, route and score settings',()=>{
 const original=C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+key());original.drone.radius=.3;original.scoring=O.defaultScoring();const scene=trainingScene();
 for(const p of O.difficultyPresets()){
  const hall=O.applyDifficulty(original,p.id);assert.equal(hall.drone.radius,.3);assert.deepEqual(hall.gates,original.gates);assert.deepEqual(hall.spawn,original.spawn);assert.deepEqual(hall.scoring,original.scoring);assert.equal(C.compileDraft(hall).difficulty,p.id);
  const copy=structuredClone(scene);copy.droneTraining=O.applyDifficulty(copy.droneTraining,p.id);const course=C.compileDraft(S.draftFromScene(copy));assert.equal(course.difficulty,p.id);assert.deepEqual(course.gates.map(g=>g.center),C.compileDraft(S.draftFromScene(scene)).gates.map(g=>g.center));
  const edited=O.normalizeOptions({...hall,timeLimitSeconds:200});assert.equal(edited.difficulty,'custom');assert(C.compileDraft(edited));
 }
 assert.equal(original.difficulty,undefined);assert.throws(()=>C.compileDraft({...original,difficulty:'challenge-v1'}),/不匹配/);
});
test('versioned collision scoring is opt-in, deterministic, completion-aware and rejects unknown rules',()=>{
 const course=C.compileDraft({...C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+key()),scoring:O.defaultScoring()});
 assert.deepEqual(O.score(course,{elapsed:12.35,collisions:2,status:'completed'}),{format:'3dbox-drone-score-v1',ruleId:'elapsed-collision-v1',collisionPenaltySeconds:5,rawSeconds:12.35,collisions:2,penaltySeconds:10,adjustedSeconds:22.35,completed:true});assert.equal(O.score(course,{elapsed:10,collisions:1,status:'paused'}).completed,false);assert.equal(O.score(C.preset('hall-basic-v1'),{elapsed:10,collisions:1,status:'completed'}),null);
 for(const scoring of [{...O.defaultScoring(),id:'future-rule'},{...O.defaultScoring(),collisionPenaltySeconds:-1},{...O.defaultScoring(),collisionPenaltySeconds:61},{...O.defaultScoring(),collisionPenaltySeconds:1.5},{...O.defaultScoring(),unknown:true}])assert.throws(()=>C.compileDraft({...course.editableDraft,scoring}),/计分规则/);
 const free={...course,scoring:{...O.defaultScoring(),collisionPenaltySeconds:0}};assert.equal(O.score(free,{elapsed:12.35,collisions:3,status:'completed'}).adjustedSeconds,12.35);
 const checkpoint=R.checkpoint(R.create(course));assert.deepEqual(R.recover({...checkpoint,state:{...checkpoint.state,status:'running'},baselineApproach:false}).config.scoring,course.scoring);
});
test('predecessor engine identity is accepted only for legacy settings under unchanged flight implementation',()=>{
 assert(compatibleEngine(legacy,C.preset('hall-basic-v1')));assert(!compatibleEngine(legacy,{...C.preset('hall-basic-v1'),scoring:O.defaultScoring()}));assert(!compatibleEngine('0'.repeat(64)));assert(!compatibleEngine(legacy,{...C.preset('hall-basic-v1'),difficulty:'standard-v1'}));
});
test('real collision scoring survives restart, immutable version edits and history/export; legacy references still work',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-score-'));let service,server,base;
 async function start(){service=createTrainingService({courseDataDir:dir,operatorToken:'test-private'});server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost')))res.end('{}')});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port+'/training/v1/'}
 async function stop(){service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
 async function call(route,method='GET',body,token='test-private'){const res=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,...await res.json()}}
 async function ok(...args){const result=await call(...args);assert(result.status<300,JSON.stringify(result));return result}
 try{
  await start();const scene=trainingScene();scene.droneTraining=O.applyDifficulty(scene.droneTraining,'standard-v1');scene.droneTraining.scoring=O.defaultScoring();scene.droneTraining.countdownSeconds=0;scene.entities.push({id:'wall',name:'碰撞验收墙',kind:'obstacle',position:[52.5,0,70],size:[.2,5,4],rotation:0,config:{}});
  const draft=S.draftFromScene(scene),v1=await ok('courses/'+draft.id,'PUT',{requestId:key(),draft,expectedRevision:0});let s=await ok('sessions','POST',{record:true,clock:'manual',courseRef:{id:draft.id,version:1},creationKey:key().replace(/-/g,'')});
  const command=(type,extra={})=>ok('sessions/'+s.sessionId+'/commands','POST',{type,...extra,episode:s.state.episode,requestId:key()},s.token),steps=count=>ok('sessions/'+s.sessionId+'/steps','POST',{count,episode:s.state.episode,requestId:key()},s.token);
  await command('start');await steps(1);for(let i=0;i<4;i++){await command('control',{sequence:i,input:{forward:0,right:1,up:0,yaw:0,slow:false}});await steps(8)}const before=await ok('sessions/'+s.sessionId,'GET',undefined,s.token);assert.equal(before.state.collisions,1);assert.equal(before.score.penaltySeconds,5);assert.equal(before.score.completed,false);const attempt=before.history.id;
  const changed=structuredClone(draft);changed.scene.droneTraining.scoring.collisionPenaltySeconds=20;await ok('courses/'+draft.id,'PUT',{requestId:key(),draft:changed,expectedRevision:1});await stop();await start();s=await ok('attempts/'+attempt+'/resume','POST',{requestId:key()});assert.equal(s.score.penaltySeconds,5);assert.equal(s.courseHash,v1.courseHash);await command('resume');
  for(let i=0;i<2;i++){await command('control',{sequence:i,input:{forward:0,right:-1,up:0,yaw:0,slow:false}});await steps(8)}await command('baseline',{enabled:true});const finished=await steps(1000);assert.equal(finished.state.status,'completed');assert.equal(finished.score.completed,true);assert.equal(finished.score.penaltySeconds,finished.state.collisions*5);assert.equal(finished.score.adjustedSeconds,Math.round((finished.state.elapsed+finished.state.collisions*5)*100)/100);
  const report=await ok('attempts/'+attempt+'/report');assert(R.validateReport(report));assert.equal(report.score.collisionPenaltySeconds,5);const summary=(await ok('attempts')).attempts.find(a=>a.id===attempt);assert.deepEqual(summary.score,report.score);assert.equal(summary.difficulty,'standard-v1');assert.equal((await ok('courses/'+draft.id)).course.scoring.collisionPenaltySeconds,20);
  const old=await ok('sessions','POST',{presetId:'hall-basic-v1',clock:'manual',creationKey:key().replace(/-/g,'')});const oldReport=await ok('sessions/'+old.sessionId+'/report','GET',undefined,old.token);assert.equal(oldReport.score,undefined);assert.equal((await ok('replay-baseline','POST',{course:oldReport.course,courseHash:oldReport.courseHash,engineHash:legacy})).engineHash,legacy);assert.equal((await call('replay-baseline','POST',{course:report.course,courseHash:report.courseHash,engineHash:legacy})).status,409);
 }finally{if(server?.listening)await stop();fs.rmSync(dir,{recursive:true,force:true})}
});
