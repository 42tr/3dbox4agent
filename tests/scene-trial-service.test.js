'use strict';
const assert=require('node:assert/strict');
const {after,before,test}=require('node:test');
const {buildSync}=require('esbuild');
const Module=require('node:module');
const Core=require('../packages/scene-core');
const Runtime=require('../packages/scene-core/src/runtime');
const E=require('../packages/world/src/world-core');
const Replay=require('../packages/world/src/replay');
const {createServer}=require('../packages/world/server/world-server');
const {outputFiles}=buildSync({entryPoints:['packages/console/src/scene-editor/world-trial.ts'],bundle:true,platform:'node',format:'cjs',write:false});
const clientModule=new Module(__filename);clientModule._compile(outputFiles[0].text,__filename);
const {WorldTrialClient,trialLimits,trialPolicy,retryTrialCleanup}=clientModule.exports;
const nativeFetch=globalThis.fetch,server=createServer({catalogPath:':memory:'});
let base,release;
before(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+server.address().port;
 release=await Core.createRelease(Core.createDocument(),E);
});
after(async()=>{globalThis.fetch=nativeFetch;await new Promise(resolve=>server.close(resolve))});
function intercept(fn){
 globalThis.fetch=(path,options)=>fn(path,options,()=>{
  assert.ok(path.startsWith('/control/'));
  return nativeFetch(base+(path==='/control/world/health'?'/health':path.slice('/control'.length)),options);
 });
}
const get=(id,token)=>nativeFetch(base+'/sessions/'+id,{headers:{authorization:'Bearer '+token}});
test('editor static compilation, existing release verification and scene preview never initialize the engine',async()=>{
 const deny=()=>{assert.fail('local world simulation invoked')};
 const staticEngine={...E,create:deny,step:deny,snapshot:deny};
 const options={staticOnly:true};
 assert.equal(Core.compileDocument(release.document,staticEngine,options).issues.length,0);
 const packet=await Runtime.createRuntime(release);
 assert.equal((await Runtime.verifyRuntime(packet,staticEngine,options)).id,release.id);
 const explicit=Core.fromScene(release.world,staticEngine,42,options).entities.find(x=>x.kind==='agent');
 assert.deepEqual(explicit.position,[20,0,30]);
 const source=E.getScene('industrial-park-v1'),preview=Core.fromScene(source,staticEngine,42,options);
 const compiled=Core.compileDocument(preview,staticEngine,options);
 assert.deepEqual(compiled.world.agents,source.agents);
});
test('late trial creation releases ownership after failed deletion and retries cleanup',async()=>{
 const client=new WorldTrialClient();let active=true,created,releaseResponse,resolveCreated;
 const createdReady=new Promise(resolve=>{resolveCreated=resolve});
 const responseGate=new Promise(resolve=>{releaseResponse=resolve});
 let creates=0;
 intercept(async(path,options,send)=>{
  if(options.method==='DELETE')throw Error('offline delete');
  if(path==='/control/sessions'){
   creates++;const response=await send();created=await response.clone().json();resolveCreated();
   await responseGate;return response;
  }
  return send();
 });
 const pending=client.start(release,44,()=>active);
 await createdReady;active=false;
 intercept(()=>Promise.reject(Error('offline')));
 assert.equal(await client.dispose(),1);
 releaseResponse();await assert.rejects(pending,/offline/);
 assert.equal((await get(created.sessionId,created.adminToken)).status,200);
 intercept((path,options,send)=>send());
 assert.equal(await retryTrialCleanup(),0);
 assert.equal((await get(created.sessionId,created.adminToken)).status,404);
 assert.equal(creates,1,'cleanup must not create another trial');
});
test('trial uses isolated paused World sessions and reuses lost creation and step requests',async()=>{
 const requests=[],drop=new Set(['/control/sessions','step']);
 intercept(async(path,options,send)=>{
  const response=await send();const route=path.endsWith('/step')?'step':path;
  requests.push({route,options});
  if(drop.delete(route)){assert.ok(response.ok);await response.arrayBuffer();throw Error('injected response loss')}
  return response;
 });
 const main=await nativeFetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({seed:111})}).then(r=>r.json());
 const client=new WorldTrialClient();
 await assert.rejects(client.start(release,123,()=>true),/response loss/);
 await assert.rejects(client.start(release,124,()=>true),/原场景和种子/);
 const trial=await client.start(release,123,()=>true);
 assert.notEqual(trial.id,main.sessionId);
 assert.equal(trial.world.tick,0);
 assert.deepEqual(requests.filter(x=>x.route==='/control/sessions').map(x=>x.options.body),Array(2).fill(requests.find(x=>x.route==='/control/sessions').options.body));
 await assert.rejects(client.step(trial),/response loss/);
 const next=await client.step(trial);
 assert.equal(next.world.tick,1);
 assert.deepEqual(next.frames.map(f=>f.tick),[0,1]);
 assert.equal((await get(trial.id,trial.credential).then(r=>r.json())).running,false);
 assert.deepEqual(requests.filter(x=>x.route==='step').map(x=>x.options.body),Array(2).fill(requests.find(x=>x.route==='step').options.body));
 assert.equal(await client.step({...next,recordingBytes:trialLimits.bytes}).then(x=>x.world.tick),1);
 const archive={format:'3dbox-prototype-v1',config:{seed:next.seed,policy:trialPolicy,sceneId:release.world.id,scene:release.world},frames:next.frames};
 assert.ok(Replay.validateArchive(archive,{createWorld:()=>trial.world}));
 assert.ok(!JSON.stringify(archive).includes(trial.credential));
 await client.end(next);
 assert.equal((await get(trial.id,trial.credential)).status,404);
 assert.equal((await get(main.sessionId,main.adminToken).then(r=>r.json())).world.tick,0);
 await client.end({id:main.sessionId,credential:main.adminToken});
});
test('unavailable or incompatible health never creates a session, and late creation is retired',async()=>{
 const client=new WorldTrialClient();
 intercept(async(path)=>{assert.equal(path,'/control/world/health');throw Error('offline')});
 await assert.rejects(client.start(release,42,()=>true),/offline/);
 intercept(async(path)=>{assert.equal(path,'/control/world/health');return Response.json({ok:true,protocol:4})});
 await assert.rejects(client.start(release,42,()=>true),/不支持/);
 let active=true,created;
 intercept(async(path,options,send)=>{
  const response=await send();
  if(path==='/control/sessions'){created=await response.clone().json();active=false}
  return response;
 });
 assert.equal(await client.start(release,42,()=>active),null);
 assert.equal((await get(created.sessionId,created.adminToken)).status,404);
});
test('unmounted trials retain failed deletion and recover unknown creation without duplicating worlds',async()=>{
 const client=new WorldTrialClient();
 intercept((path,options,send)=>send());
 const trial=await client.start(release,42,()=>true);
 intercept((path,options,send)=>options.method==='DELETE'?Promise.reject(Error('offline')):send());
 assert.equal(await client.dispose(trial),1);
 assert.equal((await get(trial.id,trial.credential)).status,200);
 intercept((path,options,send)=>send());
 assert.equal(await retryTrialCleanup(),0);
 assert.equal((await get(trial.id,trial.credential)).status,404);
 let created,first=true;
 intercept(async(path,options,send)=>{
  const response=await send();
  if(path==='/control/sessions'&&first){first=false;created=await response.clone().json();throw Error('response lost')}
  return response;
 });
 await assert.rejects(client.start(release,43,()=>true),/response lost/);
 assert.equal(await client.dispose(),0);
 assert.equal((await get(created.sessionId,created.adminToken)).status,404);
});
