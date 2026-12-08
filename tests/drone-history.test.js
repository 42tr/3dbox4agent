'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const C=require('../packages/world/src/drone-training/course'),R=require('../packages/world/src/drone-training/runtime');
const {createHistoryStore}=require('../packages/world/server/drone-history-store'),{createTrainingService}=require('../packages/world/server/drone-training-service');
const key=()=>crypto.randomUUID();
test('checkpoint recovery preserves pending gate clearance, course identity, baseline waypoints and elapsed time',()=>{
 const r=R.create(C.preset('hall-rings-v1'));r.state.status='running';r.state.tick=100;r.state.activeTicks=40;const [x,y,z]=r.config.gates[0].center;
 r.state.position=[x,y,z-.05];R.judge(r,[x,y,z+1],r.state.position);r.baselineExit=[x,y,z-1.5];r.baselineGate=r.config.gates[0].id;r.baselineApproach=true;
 const saved=R.checkpoint(r),restored=R.recover(saved);assert.equal(restored.state.status,'paused');assert.equal(restored.state.episode,2);assert.equal(restored.state.activeTicks,40);assert.deepEqual(restored.state.velocity,[0,0,0]);assert(restored.pending.has(r.config.gates[0].id));assert.deepEqual(restored.baselineExit,r.baselineExit);assert.deepEqual(restored.config,r.config);
 R.judge(restored,[x,y,z-.05],[x,y,z-.4]);assert.equal(restored.state.next,1);assert.equal(saved.state.status,'running');
 const corrupt=structuredClone(saved);corrupt.state.position=[null,0,0];assert.throws(()=>R.recover(corrupt));
});
test('history uses bounded compressed records, stable pagination, immutable results and guarded idempotent deletion',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'history-store-'));let store=createHistoryStore(dir,{maxAttempts:3,maxBytes:1024*1024});
 const run=R.create(C.preset('hall-basic-v1'));R.command(run,{type:'start'});
 const envelope=()=>({format:'3dbox-drone-checkpoint-v1',engineHash:'a'.repeat(64),courseHash:'b'.repeat(64),courseReference:null,courseSource:'preset',runtime:R.checkpoint(run)});
 try{
  const ids=[key(),key(),key()];for(let i=0;i<3;i++)store.save({id:ids[i],createdAt:new Date(i*1000).toISOString(),checkpoint:envelope(),finalized:true});
  const first=store.list({limit:2});assert.equal(first.total,3);assert.equal(first.attempts.length,2);assert(first.next);const next=store.list({limit:2,before:first.next});assert.equal(next.attempts.length,1);assert.equal(next.next,null);assert.equal(new Set([...first.attempts,...next.attempts].map(x=>x.id)).size,3);
  const row=store.get(ids[0]);R.command(run,{type:'pause'});store.save({id:ids[0],createdAt:'ignored',checkpoint:envelope(),finalized:true});assert.deepEqual(store.get(ids[0]),row,'final reports cannot be rewritten');
  assert.throws(()=>store.save({id:key(),createdAt:new Date().toISOString(),checkpoint:envelope()}),/history_full/);assert.throws(()=>store.remove(ids[0],999),/revision_conflict/);assert(store.remove(ids[0],row.summary.revision).deleted);assert(store.remove(ids[0],row.summary.revision).deleted);
  R.validateReport(store.report(ids[1]));store.close();store=createHistoryStore(dir);assert.equal(store.list().total,2);assert.throws(()=>store.get(ids[0]),/not_found/);
 }finally{store.close();fs.rmSync(dir,{recursive:true,force:true})}
});
test('HTTP history records each round, resumes safely across restart, rotates credentials, and isolates private data',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'history-api-')),operator='history-test-operator';let service,server,base,now=1000,failWrites=false;
 async function start(){service=createTrainingService({courseDataDir:directory,operatorToken:operator,now:()=>now,ttlMs:10000,historyStoreFactory:dir=>{const store=createHistoryStore(dir);return {...store,save(...args){if(failWrites)throw Error('disk error');return store.save(...args)}}}});server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://localhost'))){res.writeHead(404);res.end('{}')}});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port}
 async function stop(){service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
 async function call(route,method='GET',body,token){const r=await fetch(base+'/training/v1/'+route,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {code:r.status,...await r.json()}}
 async function ok(...args){const value=await call(...args);assert(value.code<300,JSON.stringify(value));return value}
 const create=(record=true,clock='manual')=>ok('sessions','POST',{presetId:'hall-basic-v1',creationKey:key().replace(/-/g,''),record,clock},record?operator:undefined);
 const cmd=(s,type,extra={})=>ok('sessions/'+s.sessionId+'/commands','POST',{type,requestId:key(),episode:s.state.episode,...extra},s.token);
 const steps=(s,count)=>ok('sessions/'+s.sessionId+'/steps','POST',{requestId:key(),episode:s.state.episode,count},s.token);
 try{
  await start();assert.equal((await call('sessions','POST',{presetId:'hall-basic-v1',record:true,creationKey:key().replace(/-/g,'')})).code,401);assert.equal((await call('attempts')).code,401);
  const guest=await create(false);await cmd(guest,'start');await steps(guest,100);assert.equal((await ok('attempts','GET',undefined,operator)).total,0);await ok('sessions/'+guest.sessionId,'DELETE',undefined,guest.token);
  const a=await create();assert.equal(a.history.id,null);await cmd(a,'baseline',{enabled:true});let saved=await cmd(a,'start');const attempt=saved.history.id;assert(attempt);saved=await steps(a,100);await cmd(a,'pause');const frozen=saved.state;
  let list=await ok('attempts','GET',undefined,operator);assert.equal(list.total,1);assert.equal(list.attempts[0].mode,'baseline');assert(list.attempts[0].active);assert.equal((await call('attempts/'+attempt,'DELETE',{expectedRevision:list.attempts[0].revision},operator)).code,409);
  assert(!JSON.stringify(list).includes(a.token));assert.equal((await call('attempts/'+attempt+'/report','GET',undefined,a.token)).code,401);
  await ok('sessions/'+a.sessionId,'DELETE',undefined,a.token);
  const slowDelete=http.request(base+'/training/v1/attempts/'+attempt,{method:'DELETE',headers:{authorization:'Bearer '+operator,'content-type':'application/json','transfer-encoding':'chunked'}});
  const deleteCode=new Promise((resolve,reject)=>{slowDelete.on('response',r=>{r.resume();resolve(r.statusCode)});slowDelete.on('error',reject)});slowDelete.write('{"expectedRevision":');await new Promise(r=>setTimeout(r,10));
  const contenders=await Promise.all([ok('attempts/'+attempt+'/resume','POST',{requestId:key()},operator),ok('attempts/'+attempt+'/resume','POST',{requestId:key()},operator)]);assert.equal(contenders[0].sessionId,contenders[1].sessionId,'concurrent recovery retains a single live session');
  const codes=await Promise.all(contenders.map(c=>call('sessions/'+c.sessionId,'GET',undefined,c.token).then(r=>r.code)));assert.deepEqual(codes.sort(),[200,401]);
  const active=(await ok('attempts/'+attempt,'GET',undefined,operator));slowDelete.end(String(active.revision)+'}');assert.equal(await deleteCode,409,'a slow delete cannot race past a recovery');
  // Select the actual owner again, then prove an already uploading old-owner
  // command cannot use a guessed new episode after credentials rotate.
  const owner=await ok('attempts/'+attempt+'/resume','POST',{requestId:key()},operator),upload=http.request(base+'/training/v1/sessions/'+owner.sessionId+'/commands',{method:'POST',headers:{authorization:'Bearer '+owner.token,'content-type':'application/json','transfer-encoding':'chunked'}});
  const uploadCode=new Promise((resolve,reject)=>{upload.on('response',r=>{r.resume();resolve(r.statusCode)});upload.on('error',reject)});upload.write('{"type":"hover",');await new Promise(r=>setTimeout(r,10));const replacement=await ok('attempts/'+attempt+'/resume','POST',{requestId:key()},operator);upload.end('"requestId":"'+key()+'","episode":'+replacement.state.episode+'}');assert.equal(await uploadCode,401);
  await stop();await start();
  const payload={requestId:key()},b=await ok('attempts/'+attempt+'/resume','POST',payload,operator),duplicate=await ok('attempts/'+attempt+'/resume','POST',payload,operator);assert.equal(b.token,duplicate.token);assert.equal(b.sessionId,duplicate.sessionId);assert.equal(b.state.status,'paused');assert.equal(b.state.elapsed,frozen.elapsed);assert.deepEqual(b.state.position,frozen.position);assert(b.state.episode>a.state.episode);assert.equal(b.history.id,attempt);
  const takeover=await ok('attempts/'+attempt+'/resume','POST',{requestId:key()},operator);assert.equal((await call('sessions/'+b.sessionId,'GET',undefined,b.token)).code,401);assert.equal((await call('attempts/'+attempt+'/resume','POST',payload,operator)).code,409);
  await cmd(takeover,'resume');const completed=await steps(takeover,1000);assert.equal(completed.state.status,'completed');assert(completed.history.finalized);list=await ok('attempts','GET',undefined,operator);assert.equal(list.total,1);assert.equal(list.attempts[0].outcome,'completed');assert.equal(list.attempts[0].resumable,false);
  const archived=await ok('attempts/'+attempt+'/report','GET',undefined,operator);R.validateReport(archived);assert.equal(archived.result.next,3);assert(!JSON.stringify(archived).includes(takeover.token));assert.equal((await call('attempts/'+attempt+'/resume','POST',{requestId:key()},operator)).code,409);
  assert.equal((await call('attempts/'+attempt,'DELETE',{expectedRevision:999},operator)).code,412);await ok('attempts/'+attempt,'DELETE',{expectedRevision:list.attempts[0].revision},operator);await ok('sessions/'+takeover.sessionId,'DELETE',undefined,takeover.token);assert.equal((await ok('attempts','GET',undefined,operator)).total,0,'deleted final result never resurrects');
  const reset=await create();const started=await cmd(reset,'start');await steps(reset,80);const resetResult=await cmd(reset,'reset');assert.equal(resetResult.history.id,null);list=await ok('attempts','GET',undefined,operator);assert.equal(list.total,1);assert.equal(list.attempts[0].outcome,'interrupted');assert.equal(list.attempts[0].reason,'reset');assert.equal(list.attempts[0].resumable,false);assert.equal(list.attempts[0].id,started.history.id);
  const failing=await create();failWrites=true;const failed=await cmd(failing,'start');assert.equal(failed.state.status,'paused');assert.equal(failed.history.error,'history_save_failed');assert.equal((await call('sessions/'+failing.sessionId,'DELETE',undefined,failing.token)).code,503);
  failWrites=false;const retried=await cmd(failing,'save');assert.equal(retried.history.error,null);assert(retried.history.savedAt);
  await cmd(failing,'baseline',{enabled:true});await cmd(failing,'resume');failWrites=true;const unsavedFinal=await steps(failing,1000);assert.equal(unsavedFinal.state.status,'completed');assert.equal(unsavedFinal.history.error,'history_save_failed');failWrites=false;
  const removable=await ok('attempts/'+unsavedFinal.history.id,'GET',undefined,operator);await ok('attempts/'+removable.id,'DELETE',{expectedRevision:removable.revision},operator);const removed=await ok('sessions/'+failing.sessionId,'GET',undefined,failing.token);assert.equal(removed.history.deleted,true);assert.equal(removed.history.error,null);await ok('sessions/'+failing.sessionId,'DELETE',undefined,failing.token);
  const realtime=await create(true,'realtime');await cmd(realtime,'baseline',{enabled:true});await cmd(realtime,'start');now+=4000;await new Promise(r=>setTimeout(r,70));const lease=await ok('sessions/'+realtime.sessionId,'GET',undefined,realtime.token);assert.equal(lease.state.status,'paused');assert.equal(lease.state.baseline,true);
  await cmd(realtime,'resume');now+=11000;await new Promise(r=>setTimeout(r,70));assert.equal((await call('sessions/'+realtime.sessionId,'GET',undefined,realtime.token)).code,404);const recoverable=(await ok('attempts','GET',undefined,operator)).attempts.find(x=>x.id===lease.history.id);assert(recoverable.resumable);
 }finally{if(server?.listening)await stop();fs.rmSync(directory,{recursive:true,force:true})}
});
