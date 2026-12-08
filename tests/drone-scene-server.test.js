'use strict';
const assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTrainingService}=require('../packages/world/server/drone-training-service'),S=require('../packages/world/src/drone-training/scene-course'),R=require('../packages/world/src/drone-training/runtime'),{trainingScene}=require('./fixtures/drone-scene');
(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'drone-scene-')),operator='test-scene-operator',key=()=>crypto.randomUUID();let service,server,base;
 async function start(){service=createTrainingService({courseDataDir:directory,operatorToken:operator});server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost')))res.end('{}')});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port+'/training/v1/'}
 async function stop(){service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
 async function call(route,method='GET',value,token=operator){const res=await fetch(base+route,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:value===undefined?undefined:JSON.stringify(value)}),data=await res.json();assert(res.ok,JSON.stringify({status:res.status,...data}));return data}
 try{
  await start();const d=S.draftFromScene(trainingScene());d.scene.world.trainingFixturePadding='x'.repeat(40000);
  const saved=await call('courses/'+d.id,'PUT',{requestId:key(),draft:d,expectedRevision:0});assert.equal(saved.course.source.asset,'scene-document-v1');
  const s=await call('sessions','POST',{courseRef:{id:d.id,version:1},record:true,clock:'manual',creationKey:key().replace(/-/g,'')});
  const command=type=>call('sessions/'+s.sessionId+'/commands','POST',{requestId:key(),episode:1,type,...(type==='baseline'?{enabled:true}:{})},s.token);await command('baseline');await command('start');
  const halfway=await call('sessions/'+s.sessionId+'/steps','POST',{requestId:key(),episode:1,count:200},s.token);assert.equal(halfway.state.status,'running');const attempt=halfway.history.id,elapsed=halfway.state.elapsed;
  const changed=structuredClone(d);changed.name='新场馆版本';changed.scene.entities.find(e=>e.id==='overhead').position[1]=9;await call('courses/'+d.id,'PUT',{requestId:key(),draft:changed,expectedRevision:1});
  await stop();await start();const recovered=await call('attempts/'+attempt+'/resume','POST',{requestId:key()});assert.equal(recovered.state.status,'paused');assert.equal(recovered.state.elapsed,elapsed);assert.equal(recovered.courseReference.version,1);assert.equal(recovered.course.boxes[0].center[1],8.2);assert.equal(recovered.courseHash,s.courseHash);
  await call('sessions/'+recovered.sessionId+'/commands','POST',{requestId:key(),episode:recovered.state.episode,type:'resume'},recovered.token);const complete=await call('sessions/'+recovered.sessionId+'/steps','POST',{requestId:key(),episode:recovered.state.episode,count:1000},recovered.token);assert.equal(complete.state.status,'completed');
  const report=await call('attempts/'+attempt+'/report');assert(R.validateReport(report));assert(report.events.some(e=>e.type==='finish_reached'));assert.equal(report.course.sceneDocument.name,d.scene.name);assert.equal(report.course.version,1);
  console.log('scene training HTTP: large snapshots, immutable course versions, persisted scene/finish, restart recovery and complete replay passed');
 }finally{if(server?.listening)await stop();fs.rmSync(directory,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
