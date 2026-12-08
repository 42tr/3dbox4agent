'use strict';
const assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createTrainingService}=require('../packages/world/server/drone-training-service');
const C=require('../packages/world/src/drone-training/course'),R=require('../packages/world/src/drone-training/runtime');
(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'drone-courses-')),operator='test-course-operator';let service,server,base;
 async function start(){service=createTrainingService({courseDataDir:directory,operatorToken:operator});server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost'))){res.writeHead(404);res.end('{}')}});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port}
 async function stop(){service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
 const key=()=>crypto.randomBytes(24).toString('hex');
 async function call(route,method='GET',value,token){const response=await fetch(base+'/training/v1/'+route,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:value===undefined?undefined:JSON.stringify(value)});return {code:response.status,...await response.json()}}
 async function ok(...args){const result=await call(...args);assert(result.code<300,JSON.stringify(result));return result}
 try{
  await start();assert.equal((await call('courses')).code,401);assert.equal((await call('courses','GET',undefined,'bad')).code,401);
  const draft=C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+crypto.randomUUID());draft.sequence=[draft.sequence[0]];draft.drone.radius=.35;
  const payload={requestId:key(),draft,expectedRevision:0},record=await ok('courses/'+draft.id,'PUT',payload,operator);
  assert.equal(record.version,1);assert.equal((await ok('courses/'+draft.id,'PUT',payload,operator)).version,1);assert.equal((await ok('courses',undefined,undefined,operator)).courses.length,1);
  const conflict=await call('courses/'+draft.id,'PUT',{...payload,requestId:key()},operator);assert.equal(conflict.code,412);
  assert.equal((await call('courses/'+draft.id,'PUT',{...payload,draft:{...draft,name:'changed'}},operator)).code,409);
  const ref={id:draft.id,version:1},creation={courseRef:ref,creationKey:key(),clock:'manual'};
  assert.equal((await call('sessions','POST',creation)).code,401);const session=await ok('sessions','POST',creation,operator);assert.equal(session.courseReference.version,1);assert.equal(session.courseHash,record.courseHash);
  assert.equal((await call('sessions','POST',creation)).code,401,'private creation retries remain authenticated');
  const newer=await ok('courses/'+draft.id,'PUT',{requestId:key(),draft:{...draft,name:'second version',drone:{...draft.drone,radius:.45}},expectedRevision:1},operator);assert.equal(newer.version,2);
  const root='sessions/'+session.sessionId;for(const cmd of [{type:'baseline',enabled:true},{type:'start'}])await ok(root+'/commands','POST',{...cmd,requestId:key(),episode:1},session.token);
  const finish=await ok(root+'/steps','POST',{requestId:key(),episode:1,count:1000},session.token);assert.equal(finish.state.status,'completed');
  const report=await ok(root+'/report','GET',undefined,session.token);R.validateReport(report);assert.equal(report.course.version,1);assert.equal(report.course.drone.radius,.35);assert.equal(report.course.name,record.course.name);assert.equal(report.courseHash,record.courseHash);
  const publicDraft=await ok('sessions','POST',{draft,creationKey:key(),clock:'manual'});assert.equal(publicDraft.courseReference,null);
  const bad={...draft,gates:draft.gates.map((g,i)=>i===0?{...g,center:[50,15,50]}:g)};assert.equal((await call('sessions','POST',{draft:bad,creationKey:key()})).code,422);
  assert.equal((await call('course-validation','POST',{draft})).code,401);assert.equal((await ok('course-validation','POST',{draft},operator)).baseline.available,true);
  const short=await ok('sessions','POST',{draft:{...draft,timeLimitSeconds:10},creationKey:key()});assert.equal(short.baseline.available,false);assert.equal((await call('sessions/'+short.sessionId+'/commands','POST',{requestId:key(),episode:1,type:'baseline',enabled:true},short.token)).code,409);
  await stop();await start();const loaded=await ok('courses/'+draft.id,'GET',undefined,operator);assert.equal(loaded.version,2);assert.equal(loaded.course.drone.radius,.45);
  const old=await ok('courses/'+draft.id+'?version=1','GET',undefined,operator);assert.equal(old.courseHash,record.courseHash);assert.equal(old.course.drone.radius,.35);
  assert.equal((await call('courses/'+draft.id+'?version=abc','GET',undefined,operator)).code,400);
  console.log('course HTTP/store: private management, save retry/conflicts, immutable versions, fixed run references, persistence after restart, local drafts and baseline eligibility passed');
 }finally{if(server?.listening)await stop();fs.rmSync(directory,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
