'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),http=require('node:http');
const {createCourseStore}=require('../packages/world/server/drone-course-store'),{createHistoryStore}=require('../packages/world/server/drone-history-store'),{createTrainingService}=require('../packages/world/server/drone-training-service'),C=require('../packages/world/src/drone-training/course'),R=require('../packages/world/src/drone-training/runtime');
const key=()=>crypto.randomUUID(),draft=name=>({...C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+key()),name,countdownSeconds:0}),status=code=>e=>e.status===code;
test('course deletion frees both quotas, guards stale revisions, removes receipts and survives restart without resurrection',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-library-'));let store=createCourseStore(dir,{maxCourses:1,maxVersions:2});
 try{
  const a=draft('第一版'),payload={requestId:key(),draft:a,expectedRevision:0},v1=store.save(payload),v2=store.save({requestId:key(),draft:{...a,name:'第二版'},expectedRevision:1});
  assert.deepEqual(store.versions(a.id).versions.map(v=>[v.version,v.name]),[[2,'第二版'],[1,'第一版']]);assert.equal(store.get(a.id,1).courseHash,v1.courseHash);assert.equal(store.list()[0].versionCount,2);
  assert.throws(()=>store.save({requestId:key(),draft:draft('另一门'),expectedRevision:0}),/course_limit/);assert.throws(()=>store.save({requestId:key(),draft:a,expectedRevision:2}),/course_version_limit/);
  assert.throws(()=>store.remove(a.id,1),status(412));assert.equal(store.list().length,1);const deleted=store.remove(a.id,2);assert.equal(deleted.removedVersions,2);assert.deepEqual(store.remove(a.id,2),deleted);assert.equal(store.list().length,0);
  assert.throws(()=>store.save(payload),status(410));assert.throws(()=>store.get(a.id,1),status(410));assert.throws(()=>store.versions(a.id),status(410));assert.throws(()=>store.remove(a.id,1),status(412));
  const b=draft('容量已释放');assert.equal(store.save({requestId:key(),draft:b,expectedRevision:0}).version,1);store.close();store=createCourseStore(dir);assert.throws(()=>store.save(payload),status(410));assert.equal(store.get(b.id).course.name,b.name);assert.equal(v2.course.name,'第二版');
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('history filters are literal, combined before pagination, and read only bounded summaries',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-filter-')),store=createHistoryStore(dir);const config=C.compileDraft(draft('轻松课'));
 try{
  for(let i=0;i<25;i++){
   const course={...structuredClone(config),name:i===0?'100% 练习':i%2?'轻松课':'进阶课'},run=R.create(course),mode=i%3;
   if(mode)R.command(run,{type:'baseline',enabled:true});R.command(run,{type:'start'});R.step(run);
   if(mode===2)R.command(run,{type:'control',input:{forward:0,right:0,up:0,yaw:0,slow:false}});
   store.save({id:key(),createdAt:new Date(Date.UTC(2026,0,i+1)).toISOString(),checkpoint:{format:'3dbox-drone-checkpoint-v1',runtime:R.checkpoint(run),courseHash:'a'.repeat(64),engineHash:'b'.repeat(64),courseReference:null,courseSource:'draft'},finalized:i%4===0,reason:i%4===0?'reset':'checkpoint'});
  }
  const all=store.list();assert.equal(all.total,25);assert.equal(all.attempts.length,20);assert.equal(store.list({before:all.next}).attempts.length,5);
  const matching=store.list({query:'轻松',limit:3});assert.equal(matching.total,12);assert.equal(matching.totalAll,25);assert.equal(matching.attempts.length,3);const second=store.list({query:'轻松',limit:3,before:matching.next});assert.equal(second.total,12);assert(second.attempts.every(r=>r.courseName==='轻松课'));assert(!second.attempts.some(r=>matching.attempts.some(p=>p.id===r.id)));
  assert.equal(store.list({query:'%'}).total,1);assert.equal(store.list({query:'不存在'}).total,0);assert(store.list({mode:'baseline',outcome:'paused'}).attempts.every(r=>r.mode==='baseline'&&r.outcome==='paused'));assert(store.list({mode:'mixed'}).total>0);assert(store.list({outcome:'interrupted'}).total>0);
  assert.throws(()=>store.list({mode:'unknown'}),status(400));assert.throws(()=>store.list({query:'x'.repeat(81)}),status(400));
  const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(path.join(dir,'history.sqlite3'));db.prepare('UPDATE training_attempts SET body=?').run(Buffer.from([1]));db.close();assert.equal(store.list({query:'轻松'}).total,12,'listing does not decompress checkpoint bodies');
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('private course management preserves live sessions and restart recovery after deleting all source versions',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'drone-library-http-'));let server,service,base;
 async function start(){service=createTrainingService({operatorToken:'test-private',courseDataDir:dir});server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost')))res.end('{}')});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port+'/training/v1/'}
 async function stop(){service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
 async function call(route,method='GET',value,token='test-private'){const res=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:value===undefined?undefined:JSON.stringify(value)});return {status:res.status,...await res.json()}}
 async function ok(...args){const result=await call(...args);assert(result.status<300,JSON.stringify(result));return result}
 try{
  await start();const a=draft('原固定课程'),saved=await ok('courses/'+a.id,'PUT',{requestId:key(),draft:a,expectedRevision:0});
  assert.equal((await call('courses/'+a.id+'/versions','GET',undefined,'guest')).status,401);assert.equal((await call('courses/'+a.id,'DELETE',{expectedRevision:1},'guest')).status,401);
  const creation={record:true,clock:'manual',creationKey:key().replace(/-/g,''),courseRef:{id:a.id,version:1}},s=await ok('sessions','POST',creation);
  for(const type of ['baseline','start'])await ok('sessions/'+s.sessionId+'/commands','POST',{type,enabled:type==='baseline'?true:undefined,requestId:key(),episode:1},s.token);
  const before=await ok('sessions/'+s.sessionId+'/steps','POST',{requestId:key(),episode:1,count:200},s.token);assert.equal(before.state.status,'running');const attempt=before.history.id;
  await ok('courses/'+a.id,'PUT',{requestId:key(),draft:{...a,name:'新版'},expectedRevision:1});assert.equal((await call('courses/'+a.id,'DELETE',{expectedRevision:1})).status,412);await ok('courses/'+a.id,'DELETE',{expectedRevision:2});
  assert.equal((await call('courses/'+a.id+'/versions')).status,410);assert.equal((await call('sessions','POST',{...creation,creationKey:key().replace(/-/g,'')})).status,410);assert.equal((await ok('sessions','POST',creation)).sessionId,s.sessionId,'existing creation retry retains frozen session');assert.equal((await ok('sessions/'+s.sessionId+'/report','GET',undefined,s.token)).courseHash,saved.courseHash);
  assert.equal((await ok('attempts?query='+encodeURIComponent('原固定')+'&mode=baseline&outcome=paused')).total,1);assert.equal((await ok('attempts?mode=manual')).total,0);assert.equal((await call('attempts?mode=invalid')).status,400);
  await stop();await start();const restored=await ok('attempts/'+attempt+'/resume','POST',{requestId:key()});assert.equal(restored.state.status,'paused');assert.equal(restored.state.elapsed,before.state.elapsed);assert.equal(restored.courseReference.version,1);assert.equal(restored.course.name,'原固定课程');
  await ok('sessions/'+restored.sessionId+'/commands','POST',{type:'resume',requestId:key(),episode:restored.state.episode},restored.token);const end=await ok('sessions/'+restored.sessionId+'/steps','POST',{count:1000,requestId:key(),episode:restored.state.episode},restored.token);assert.equal(end.state.status,'completed');const report=await ok('attempts/'+attempt+'/report');assert(R.validateReport(report));assert.equal(report.courseHash,saved.courseHash);assert.equal((await ok('attempts?outcome=completed&mode=baseline')).total,1);assert.equal((await ok('courses')).courses.length,0);
 }finally{if(server?.listening)await stop();fs.rmSync(dir,{recursive:true,force:true})}
});
