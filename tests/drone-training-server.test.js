'use strict';
const assert=require('node:assert/strict'),http=require('node:http'),crypto=require('node:crypto');
const {createTrainingService}=require('../packages/world/server/drone-training-service');
const {requestOriginError}=require('../packages/world/server/request-origin');
const R=require('../packages/world/src/drone-training/runtime');
(async()=>{
 let now=1000;const service=createTrainingService({maxSessions:2,ttlMs:10000,now:()=>now}),server=http.createServer(async(req,res)=>{if(requestOriginError(req)){res.writeHead(403);res.end('{}');return}if(!await service.handle(req,res,new URL(req.url,'http://localhost'))){res.writeHead(404);res.end('{}')}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const call=async(path,method='GET',body,token,headers={})=>{const response=await fetch(base+'/training/v1/'+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});return {...await response.json(),httpStatus:response.status}};
 const ok=async(...args)=>{const v=await call(...args);assert(v.httpStatus<300,JSON.stringify(v));return v};
 const key=()=>crypto.randomBytes(24).toString('hex'),create=creationKey=>ok('sessions','POST',{presetId:'hall-basic-v1',clock:'manual',creationKey}),cmd=(s,type,extra={})=>ok('sessions/'+s.sessionId+'/commands','POST',{requestId:key(),episode:s.state.episode,type,...extra},s.token),steps=(s,count,extra={})=>ok('sessions/'+s.sessionId+'/steps','POST',{requestId:key(),episode:s.state.episode,count,...extra},s.token);
 try{
  assert.equal((await ok('presets')).presets.length,4);assert.equal((await call('presets','GET',undefined,undefined,{origin:'https://bad.invalid'})).httpStatus,403);
  const creationKey=key(),[a,again]=await Promise.all([create(creationKey),create(creationKey)]);assert.equal(a.sessionId,again.sessionId);assert.equal(a.token,again.token);
  assert.equal((await call('sessions','POST',{presetId:'hall-rings-v1',clock:'manual',creationKey})).httpStatus,409);
  const b=await create(key()),root='sessions/'+a.sessionId;
  assert.equal((await call(root)).httpStatus,401);assert.equal((await call(root,'GET',undefined,b.token)).httpStatus,401);assert.equal((await call('sessions','POST',{presetId:'hall-basic-v1',creationKey:key()})).httpStatus,429);
  await cmd(a,'baseline',{enabled:true});const requestId=key(),start={requestId,episode:1,type:'start'};await ok(root+'/commands','POST',start,a.token);await ok(root+'/commands','POST',start,a.token);
  assert.equal((await call(root+'/commands','POST',{...start,type:'pause'},a.token)).httpStatus,409);
  const stepId=key();await steps(a,100,{requestId:stepId});const replayed=await steps(a,100,{requestId:stepId});assert.equal(replayed.state.tick,100);
  await cmd(a,'pause');const paused=await ok(root,undefined,undefined,a.token);await steps(a,100);assert.deepEqual((await ok(root,undefined,undefined,a.token)).state,paused.state);
  await cmd(a,'resume');await steps(a,800);const finished=await ok(root,undefined,undefined,a.token);assert.equal(finished.state.status,'completed');assert.equal(finished.state.collisions,0);
  const report=await ok(root+'/report',undefined,undefined,a.token);R.validateReport(report);assert.equal(report.events.filter(e=>e.type==='start').length,1);assert.equal(report.events.filter(e=>e.type==='gate_passed').length,3);
  assert(!JSON.stringify(report).includes(a.token));assert(!JSON.stringify(finished).includes(a.token));
  const resetId=key(),reset={requestId:resetId,episode:1,type:'reset'};await ok(root+'/commands','POST',reset,a.token);assert.equal((await ok(root+'/commands','POST',reset,a.token)).state.episode,2);
  assert.equal((await call(root+'/commands','POST',{requestId:key(),episode:1,type:'start'},a.token)).httpStatus,409);
  a.state.episode=2;await cmd(a,'start');await steps(a,60);
  const input={forward:1,right:0,up:0,yaw:0,slow:false};await cmd(a,'control',{sequence:2,input});const old=await cmd(a,'control',{sequence:1,input:{...input,forward:-1}});assert.equal(old.ignored,true);
  assert.equal((await call(root+'/commands','POST',{requestId:key(),episode:2,type:'control',sequence:3,input:{...input,up:2}},a.token)).httpStatus,400);
  assert.equal((await call(root+'/commands','POST',{requestId:key(),episode:2,type:'hover',padding:'x'.repeat(9000)},a.token)).httpStatus,413);
  assert((await ok(root+'/observations',undefined,undefined,a.token)).clearance);
  await ok('sessions/'+b.sessionId,'DELETE',undefined,b.token);const realtime=await ok('sessions','POST',{presetId:'hall-basic-v1',creationKey:key()});assert.equal((await call('sessions/'+realtime.sessionId+'/steps','POST',{requestId:key(),episode:1,count:1},realtime.token)).httpStatus,409);
  now+=10001;await new Promise(r=>setTimeout(r,70));assert.equal((await call(root,'GET',undefined,a.token)).httpStatus,404);
  console.log('training HTTP: origin, bearer isolation, quotas/TTL, creation/command/step retries, episodes, ordered input, pause, baseline, reports and malformed bodies passed');
 }finally{service.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
})().catch(error=>{console.error(error);process.exitCode=1});
