'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(process.argv[2]||'src/app.html','utf8');
const start=html.lastIndexOf('\nreset();const catalogReplayHash=');
assert(start>=0);
const bootstrap=html.slice(start,html.indexOf('\n</script>',start));
const transport=html.slice(html.indexOf('function controlFetch('),html.indexOf('function stopRemoteAccess('));
const stream=html.slice(html.indexOf('function startStream('),html.indexOf('async function remoteAction('));
const health=html.slice(html.indexOf('async function checkWorldHealth('),html.indexOf('function renderEmptyMission('));

async function boot(address,{available=true,opener=false}={}){
 const nodes=new Map(),requests=[],handoffs=[],streams=[],restores=[],connections=[];
 const context={
  location:new URL(address),window:{opener:opener?{}:null},
  $(id){if(!nodes.has(id))nodes.set(id,{hidden:true,textContent:''});return nodes.get(id)},
  viewDisconnected:false,savedServerSession:null,pendingWorldCreation:null,connectFromWorkbench(){connections.push("connect")},
  reset(){},restoreWorldSessionAfterReload(...args){restores.push(args)},render(){},loadSceneReplay(){},history:{replaceState(){}},
  async fetch(route,options){requests.push({route,options});if(!available)throw Error('not a world service');return {ok:true,json:async()=>({protocol:3,features:{observerAccess:1,decisionPreconditions:1,worldProcessIsolation:1},worldProcesses:{limit:2},runtime:{physicsBackend:'rust',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust'}})}},
  WebSocket:class {constructor(url){streams.push(url)}},
  remoteId:null,remoteToken:'test-token',remoteObserver:false,observerEnded:false,remoteFailure:false,epoch:1,socket:null,
  busy:false,healthChecking:false,connectionError:'',importedArchive:null,geometrySettingsAvailable:false,
  AbortSignal,terminalRemoteFailure(){return false},requireServiceWrite(){},
  SandboxCatalogHandoff:{receiver(...args){handoffs.push(args)}},
  serverSettingsAvailable:false,planGuardsAvailable:false,observerAvailable:false,journalAvailable:false,raySettingsAvailable:false,taskBackend:'js',communicationBackend:'js',navigationBackend:'js',
 };
 vm.runInNewContext(transport+stream+health+bootstrap,context);
 await new Promise(resolve=>setImmediate(resolve));
 return {context,nodes,requests,handoffs,streams,restores,connections};
}

(async()=>{
 for(const address of ['https://3dbox.42tr.cn/','http://192.0.2.1:8787/','http://127.0.0.1:8787/']){
  const result=await boot(address);
  assert.deepEqual(result.requests.map(request=>request.route),['/control/world/health']);
  assert.deepEqual(result.restores,[[]]);
  assert.deepEqual(result.connections,['connect'],'fresh workbench connects after health check');
  result.context.remoteId='session';
  await result.context.request('/sessions/session/step','POST',{count:1});
  assert.equal(result.requests[1].route,'/control/sessions/session/step');
  assert.equal(result.requests[1].options.headers.authorization,'Bearer test-token');
  result.context.startStream('session','test-token',1);
  const url=new URL(address);
  assert.deepEqual(result.streams,[(url.protocol==='https:'?'wss:':'ws:')+'//'+url.host+'/stream']);
  assert.equal(result.nodes.get('connect').hidden,false);
  assert.equal(result.context.observerAvailable,true);
  assert.equal(result.context.raySettingsAvailable,true);
 }
 // Repeated socket failures must not keep pushing the history retry back.
 {
  const timers=[];
  let offline=true, calls=0;
  const c=vm.createContext({epoch:1,remoteId:'session',streamReady:false,observerEnded:false,
   remoteObserver:true,pollTimer:null,terminalRemoteFailure:()=>false,showError(){},
   setTimeout(fn,ms){timers.push({fn,ms});return timers.length},
   async syncRemote(){calls++; c.schedulePoll(1);if(offline)throw Error('502')},
  });
  vm.runInContext(html.slice(html.indexOf('let pollDelay='),html.indexOf('function stopStream(')),c);
  for(const wait of [200,1000,2000,4000,8000,15000,15000]){
   c.schedulePoll(1);c.schedulePoll(1);
   assert.equal(timers.length,1);
   const next=timers.shift();
   assert.equal(next.ms,wait);
   await next.fn();
  }
  offline=false;
  await timers.shift().fn();
  assert.equal(calls,8);
  assert.equal(timers.length,1);
  assert.equal(timers[0].ms,200);
  c.streamReady=true;
  await timers.shift().fn();
  assert.equal(calls,8);
  assert.equal(timers.length,0);
 }
 // A slow first render can delay subscribe past the World handshake deadline.
 // Keep the same session and require a new subscription, including for observers.
 for(const observer of [false,true]){
  const {context:c,streams}=await boot('http://127.0.0.1:8787/');
  const polls=[],stops=[],retries=[];
  Object.assign(c,{
   remoteId:'session',remoteObserver:observer,streamReady:false,streamBackoff:250,pollTimer:null,
   schedulePoll:token=>polls.push(token),clearTimeout(){},
   setTimeout:(fn,ms)=>retries.push({fn,ms}),
   endObserver:()=>stops.push('observer'),stopRemoteAccess:(_,kind)=>stops.push(kind),
  });
  c.startStream('session',c.remoteToken,1);
  const first=c.socket;
  first.onclose({code:1008,reason:'authentication timeout'});
  assert.deepEqual(stops,[]);
  assert.deepEqual(polls,[1]);
  assert.equal(retries.length,1);
  assert.equal(retries[0].ms,250);
  retries[0].fn();
  assert.equal(streams.length,2);
  assert.notEqual(c.socket,first);
  assert.equal(c.remoteId,'session');
  c.socket.onclose({code:1008,reason:'credential revoked'});
  assert.deepEqual(stops,[observer?'observer':'session_closed']);
  assert.equal(retries.length,1);
 }
 const staticPage=await boot('https://show.42tr.cn/3dbox4agent/',{available:false});
 assert.equal(staticPage.context.serverSettingsAvailable,false);
 assert.match(staticPage.context.connectionError,/世界服务不可用/);
 assert.equal(staticPage.requests.filter(request=>request.options.method!=='GET').length,0);
 assert.equal(staticPage.restores.length,1,'unavailable service must not restore or create a session');
 const file=await boot('file:///tmp/index.html');assert.deepEqual(file.requests,[]);
 assert.match(file.context.connectionError,/HTTP\/HTTPS/);
 assert.equal(file.restores.length,1);
 const nonce='0123456789abcdef0123456789abcdef';
 const replay=await boot('https://3dbox.42tr.cn/#catalog-replay='+nonce,{opener:true});
 assert.deepEqual(replay.connections,[]);
 assert.equal(replay.handoffs.length,1);
 assert.equal(replay.handoffs[0][1],'https://3dbox.42tr.cn');
 assert.equal(replay.handoffs[0][2],nonce);
 assert.equal(replay.restores.length,1,'explicit replay handoff must prevent automatic session restore');
 console.log('Console Control HTTP/auth and World WebSocket routes, unavailable service, file protocol and explicit replay handoff passed');
})().catch(error=>{console.error(error);process.exitCode=1});
