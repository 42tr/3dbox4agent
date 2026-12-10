'use strict';
// One child process per world; this is not an OS security sandbox.
const http=require('node:http'),crypto=require('node:crypto'),path=require('node:path'),{fork}=require('node:child_process');
const {WebSocket,WebSocketServer}=require('ws'),{createServer}=require('./world-server');
const {requestOriginError}=require('./request-origin');
const {createDroneSupervisor}=require('./drone-supervisor');
const {createManagedRunStore}=require('./managed-run-store');
const {createRegistry}=require('./creation-registry');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,TOKEN=/^[A-Za-z0-9_-]{43}$/;
function createSupervisor({maxWorkers=4,maxSessions=32,startTimeoutMs=10000,requestTimeoutMs=30000,failedSessionTtlMs=300000,worldOptions={},controlUrl}={}){
 for(const [name,n,max] of [['worker limit',maxWorkers,32],['session limit',maxSessions,32],['startup timeout',startTimeoutMs,60000],['request timeout',requestTimeoutMs,120000],['failed session TTL',failedSessionTtlMs,3600000]])if(!Number.isInteger(n)||n<1||n>max)throw Error('invalid '+name);
 const allowed=['maxHistoryBytes','catalogPath','physicsBackend','taskBackend','communicationBackend','navigationBackend','journalDir','replayJournal','sessionTtlMs','trainingDataDir','trainingOperatorToken'];
 if(!worldOptions||typeof worldOptions!=='object'||Array.isArray(worldOptions)||Object.keys(worldOptions).some(k=>!allowed.includes(k)))throw Error('invalid worker options');
 const creations=createRegistry();
 const options=structuredClone(worldOptions),control=createServer({...options,controlUrl}),routes=new Map(),workers=new Set();
 const trainingDirectory=options.trainingDataDir||process.env.BOX_TRAINING_DATA_DIR||path.join(path.dirname(options.catalogPath||path.join(__dirname,'../../../.3dbox/experiment-catalog.sqlite3')),'training');
 const managedRuns=createManagedRunStore(trainingDirectory);
 const training=createDroneSupervisor({directory:trainingDirectory,operatorToken:options.trainingOperatorToken||process.env.BOX_RUNNER_OPERATOR_TOKEN||'',runStore:managedRuns,startTimeoutMs,requestTimeoutMs,reserve(count){if(workers.size+count>=maxWorkers)throw Object.assign(Error('world_worker_limit'),{status:429});if([...routes.values()].filter(w=>w.state!=='failed').length+count>=maxSessions)throw Object.assign(Error('session_limit'),{status:429})}});
 const wss=new WebSocketServer({noServer:true,maxPayload:8192,perMessageDeflate:false});let closing=false;
 function json(res,status,value){if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value))}
 function originAllowed(req){return requestOriginError(req)===null}
 function headers(req,port,length){const out={host:`127.0.0.1:${port}`};for(const name of ['authorization','content-type','accept','content-length'])if(req.headers[name]!==undefined)out[name]=req.headers[name];if(req.headers.origin)out.origin=`http://127.0.0.1:${port}`;if(length!==undefined)out['content-length']=length;return out}
 function responseHeaders(upstream){return {'content-type':upstream.headers['content-type']||'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}}
 function retire(entry){
  if(entry.retiring)return;entry.retiring=true;if(entry.sessionId&&managedRuns.get(entry.sessionId))managedRuns.save({id:entry.sessionId,kind:'world',status:'suspended',reason:'worker_retired'});entry.state='retiring';clearTimeout(entry.failedTimer);
  if(entry.sessionId&&routes.get(entry.sessionId)===entry){routes.delete(entry.sessionId);creations.closeSession(entry.sessionId)}
  if(entry.exited)return;
  entry.child.kill('SIGTERM');const timer=setTimeout(()=>{if(!entry.exited)entry.child.kill('SIGKILL')},3500);timer.unref();entry.done.finally(()=>clearTimeout(timer));
 }
 function launch(){
  if(closing)throw Object.assign(Error('supervisor_closing'),{status:503});
  if(workers.size+training.workers().filter(w=>!w.exited&&!w.retiring).length>=maxWorkers)throw Object.assign(Error('world_worker_limit'),{status:429});
  const activeSessions=[...routes.values()].filter(w=>w.state!=='failed').length;
  if(activeSessions+[...workers].filter(w=>!w.sessionId).length+training.workers().filter(w=>!w.exited&&!w.retiring).length>=maxSessions)throw Object.assign(Error('session_limit'),{status:429});
  const child=fork(path.join(__dirname,'world-worker.js'),[],{stdio:['ignore','ignore','ignore','ipc'],execArgv:[]});
  const entry={child,state:'starting',sessionId:null,exited:false,retiring:false};workers.add(entry);
  let finishExit;entry.done=new Promise(r=>finishExit=r);
  const ready=new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{retire(entry);reject(Object.assign(Error('world_worker_start_timeout'),{status:503}))},startTimeoutMs);timer.unref();
   child.once('message',message=>{if(message?.type!=='ready'||!Number.isInteger(message.port)||message.port<1||message.port>65535){clearTimeout(timer);retire(entry);reject(Object.assign(Error('world_worker_start_failed'),{status:503}));return}clearTimeout(timer);entry.port=message.port;entry.state='ready';resolve(entry)});
   child.once('error',()=>{clearTimeout(timer);retire(entry);reject(Object.assign(Error('world_worker_start_failed'),{status:503}))});
   child.once('exit',()=>{clearTimeout(timer);reject(Object.assign(Error('world_worker_start_failed'),{status:503}))});
  });
  child.on('message',message=>{if(message?.type==='session_expired'&&(!entry.sessionId||message.sessionId===entry.sessionId))retire(entry)});
  child.once('close',()=>{entry.exited=true;workers.delete(entry);if(!entry.retiring&&entry.sessionId&&routes.get(entry.sessionId)===entry){creations.closeSession(entry.sessionId);entry.state='failed';managedRuns.save({id:entry.sessionId,kind:'world',status:'crashed',reason:'worker_exit'});entry.failedTimer=setTimeout(()=>{if(routes.get(entry.sessionId)===entry)routes.delete(entry.sessionId)},failedSessionTtlMs);entry.failedTimer.unref();for(const client of wss.clients)if(client.worker===entry)client.close(1011,'world process exited')}finishExit()});
  child.send({type:'initialize',options},error=>{if(error)retire(entry)});return {entry,ready};
 }
 function readBody(req,limit){return new Promise((resolve,reject)=>{
  let size=0,parts=[],settled=false;const fail=(status,error)=>{if(settled)return;settled=true;parts=[];req.resume();reject(Object.assign(Error(error),{status}))};
  if(Number(req.headers['content-length'])>limit)return fail(413,'body too large');
  req.on('data',chunk=>{if(settled)return;size+=chunk.length;if(size>limit)fail(413,'body too large');else parts.push(chunk)});
  req.on('end',()=>{if(!settled){settled=true;resolve(Buffer.concat(parts))}});req.on('aborted',()=>fail(400,'request_aborted'));req.on('error',()=>fail(400,'request_aborted'));
 })}
 function createRequest(req,entry,body){return new Promise((resolve,reject)=>{
  const up=http.request({hostname:'127.0.0.1',port:entry.port,path:req.url,method:req.method,headers:headers(req,entry.port,body.length)},response=>{
   let bytes=0,chunks=[];response.on('data',chunk=>{bytes+=chunk.length;if(bytes>32*1024*1024){up.destroy();reject(Object.assign(Error('world_response_too_large'),{status:502}))}else chunks.push(chunk)});
   response.on('end',()=>resolve({status:response.statusCode,headers:responseHeaders(response),body:Buffer.concat(chunks)}));response.on('error',()=>reject(Object.assign(Error('world_process_unavailable'),{status:503})));
  });
  up.setTimeout(requestTimeoutMs,()=>{up.destroy();retire(entry);reject(Object.assign(Error('world_worker_timeout'),{status:504}))});
  up.on('error',()=>reject(Object.assign(Error('world_process_unavailable'),{status:503})));up.end(body);
 })}
 async function createWorld(req,res,limit){
  const body=await readBody(req,limit);if(req.aborted||res.destroyed)return;
  let input;try{input=JSON.parse(body)}catch{throw Object.assign(Error('invalid_json'),{status:400})}
  const result=await creations.run(input,async()=>{
   const {entry,ready}=launch();const cancel=()=>{if(!input?.creationKey&&!res.writableFinished)retire(entry)};res.once('close',cancel);
   try{
    await ready;if(entry.retiring)throw Object.assign(Error('world_process_unavailable'),{status:503});
    const result=await createRequest(req,entry,body);
    if(result.status>=200&&result.status<300){let value;try{value=JSON.parse(result.body)}catch{}if(!value||!UUID.test(value.sessionId)||typeof value.adminToken!=='string'||!TOKEN.test(value.adminToken)||routes.has(value.sessionId)||entry.exited||entry.retiring)throw Object.assign(Error('invalid_world_response'),{status:502});entry.sessionId=value.sessionId;entry.adminHash=crypto.createHash('sha256').update(value.adminToken).digest('hex');entry.state='active';routes.set(entry.sessionId,entry);managedRuns.save({id:entry.sessionId,kind:'world',status:'active',capabilities:['cancel'],reportPath:'/event-journals/'+entry.sessionId+'/replay'});result.sessionId=entry.sessionId}else retire(entry);
    return result;
   }catch(error){retire(entry);throw error}finally{res.removeListener('close',cancel)}
  },{replayOnly:req.headers['x-3dbox-creation-replay-only']==='1'});
  if(!res.destroyed){res.writeHead(result.status,result.headers);res.end(result.body)}
 }
 function proxy(req,res,entry){
  let deadline=null,responded=false;const clearDeadline=()=>clearTimeout(deadline);
  const up=http.request({hostname:'127.0.0.1',port:entry.port,path:req.url,method:req.method,headers:headers(req,entry.port)},response=>{
   responded=true;clearDeadline();res.writeHead(response.statusCode,responseHeaders(response));response.pipe(res);response.on('error',()=>res.destroy());
   response.once('end',()=>{if(req.method==='DELETE'&&new URL(req.url,'http://localhost').pathname.split('/').filter(Boolean).join('/')==='sessions/'+entry.sessionId&&response.statusCode===200)retire(entry)});
  });
  up.once('finish',()=>{if(responded||up.destroyed)return;deadline=setTimeout(()=>{up.destroy();if(!res.headersSent)json(res,504,{error:'world_worker_timeout'});else res.destroy();entry.state='failed';entry.child.kill('SIGKILL')},requestTimeoutMs);deadline.unref()});up.once('close',clearDeadline);
  up.on('error',()=>{clearDeadline();if(res.writableEnded||res.destroyed)return;if(!res.headersSent)json(res,503,{error:entry.exited?'world_process_exited':'world_process_unavailable'});else res.destroy()});req.on('aborted',()=>up.destroy());res.on('close',()=>{if(!res.writableFinished)up.destroy()});req.pipe(up);
 }
 const server=http.createServer(async(req,res)=>{
  try{
   if(!originAllowed(req))return json(res,403,{error:'invalid_host_or_origin'});
   const url=new URL(req.url,'http://localhost'),parts=url.pathname.split('/').filter(Boolean);
   if(url.pathname==='/runtime/v1/runs'||parts[0]==='runtime'&&parts[1]==='v1'&&parts[2]==='runs'){
    training.privateAccess(req);
    if(req.method==='POST'&&parts.length===4&&parts[3]==='prune'){const payload=await readBody(req,16384);let data;try{data=JSON.parse(payload.toString())}catch{return json(res,400,{error:'invalid_json'})}const active=new Set([...workers,...training.workers()].filter(w=>!w.exited).map(w=>w.sessionId));return json(res,200,managedRuns.prune(data,active))}
    const id=parts[3];if(id&&!UUID.test(id))return json(res,400,{error:'invalid_run_id'});
    if(req.method==='GET'&&parts.length===3){if([...url.searchParams.keys()].some(k=>!['kind','limit','before'].includes(k)||url.searchParams.getAll(k).length!==1))return json(res,400,{error:'invalid_run_page'});const page=managedRuns.page({kind:url.searchParams.get('kind')||'all',limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):20,before:url.searchParams.get('before')});const active=new Set([...workers,...training.workers()].filter(w=>!w.exited).map(w=>w.sessionId));page.runs=page.runs.map(r=>({...r,inUse:active.has(r.id)}));return json(res,200,page)}
    const record=id?managedRuns.get(id):null;if(id&&!record)return json(res,404,{error:'managed_run_not_found'});
    if(req.method==='GET'&&parts.length===4)return json(res,200,record);
    if(req.method==='POST'&&parts.length===6&&parts[4]==='commands'&&['pause','resume','cancel'].includes(parts[5])){
     let data;try{data=JSON.parse((await readBody(req,8192)).toString()||'{}')}catch{return json(res,400,{error:'invalid_json'})}if(!data||typeof data!=='object'||Array.isArray(data))return json(res,400,{error:'invalid_fields'});if(Object.keys(data).some(k=>k!=='requestId')||!/^[A-Za-z0-9_-]{16,64}$/.test(data.requestId||''))return json(res,400,{error:'invalid_request_id'});
     if(record.kind==='drone-training')return json(res,200,await training.manage(id,parts[5],data.requestId));
     if(parts[5]!=='cancel')return json(res,409,{error:'unsupported_managed_command'});const entry=routes.get(id);if(entry)retire(entry);managedRuns.save({...record,status:'cancelled',reason:'operator_cancel'});return json(res,200,{status:'cancelled'});
    }
    return json(res,404,{error:'not_found'});
   }
   if(await training.handle(req,res,url))return;
   if(req.method==='GET'&&url.pathname==='/health'){const diagnostic=control.diagnostics();return json(res,200,{ok:true,...diagnostic,features:{...diagnostic.features,worldProcessIsolation:1,droneProcessIsolation:1,managedRunLifecycle:1},runtimeScope:'supervisor',trainingProcesses:{active:training.workers().filter(w=>!w.exited&&!w.retiring).length,limit:maxWorkers},worldProcesses:{limit:maxWorkers,sessionLimit:maxSessions,active:[...workers].filter(w=>w.state==='active').length,starting:[...workers].filter(w=>!w.sessionId).length,failed:[...routes.values()].filter(w=>w.state==='failed').length}})}
   if(req.method==='POST'&&(url.pathname==='/sessions'||parts.length===3&&parts[0]==='event-journals'&&parts[2]==='fork'))return await createWorld(req,res,url.pathname==='/sessions'?65536:16384);
   if(parts[0]==='sessions'&&parts[1]){
    const entry=routes.get(parts[1]);if(!entry)return json(res,404,{error:'session_not_found'});
    if(entry.state==='failed'||entry.exited){
     if(req.method==='DELETE'&&parts.length===2){const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1];if(!token||crypto.createHash('sha256').update(token).digest('hex')!==entry.adminHash)return json(res,401,{error:'unauthorized'});retire(entry);return json(res,200,{ok:true})}
     return json(res,503,{error:'world_process_exited'});
    }
    return proxy(req,res,entry);
   }
   if(parts[0]==='event-journals'&&parts[1]){const entry=routes.get(parts[1]);if(entry&&!entry.exited&&entry.state==='active')return proxy(req,res,entry)}
   // Parent handles only static content, diagnostics and journals without a live owner.
   control.emit('request',req,res);
  }catch(error){json(res,error.status||500,{error:error.status?error.message:'supervisor_request_failed'})}
 });
 server.on('upgrade',(req,socket,head)=>{if(closing||req.url!=='/stream'||!originAllowed(req)||wss.clients.size>=64){socket.destroy();return}wss.handleUpgrade(req,socket,head,client=>wss.emit('connection',client,req))});
 function relaySend(target,data,binary){if(target.readyState!==WebSocket.OPEN)return;if(target.bufferedAmount>2*1024*1024){target.terminate();return}target.send(data,{binary},error=>{if(error)target.terminate()})}
 wss.on('connection',(client,req)=>{
  let upstream=null,subscribed=false;client.isAlive=true;client.on('pong',()=>client.isAlive=true);client.on('error',()=>{});
  const timer=setTimeout(()=>client.close(1008,'authentication timeout'),5000);timer.unref();
  client.on('close',()=>{clearTimeout(timer);if(upstream)upstream.terminate()});
  client.on('message',(raw,binary)=>{
   if(subscribed){if(upstream?.readyState!==WebSocket.OPEN)return client.close(1008,'invalid message');return relaySend(upstream,raw,binary)}
   let message;try{if(binary)throw Error();message=JSON.parse(raw.toString())}catch{return client.close(1008,'invalid message')}
   if(message?.type!=='subscribe'||typeof message.sessionId!=='string'||typeof message.token!=='string'||!TOKEN.test(message.token))return client.close(1008,'invalid subscription');
   const entry=routes.get(message.sessionId);if(!entry||entry.exited||entry.state!=='active')return client.close(1008,'world unavailable');subscribed=true;clearTimeout(timer);client.worker=entry;
   upstream=new WebSocket(`ws://127.0.0.1:${entry.port}/stream`,{headers:req.headers.origin?{origin:`http://127.0.0.1:${entry.port}`}:{},maxPayload:32*1024*1024,perMessageDeflate:false});
   upstream.once('open',()=>{if(client.readyState!==WebSocket.OPEN)return upstream.terminate();relaySend(upstream,raw,false)});
   upstream.on('message',(data,isBinary)=>relaySend(client,data,isBinary));upstream.on('error',()=>client.close(1011,'world connection failed'));
   upstream.on('close',(code,reason)=>{if(client.readyState===WebSocket.OPEN)client.close(code===1005||code===1006?1011:code,reason.toString().slice(0,100))});
  });
 });
 const heartbeat=setInterval(()=>{for(const client of wss.clients){if(!client.isAlive){client.terminate();continue}client.isAlive=false;client.ping()}},20000);heartbeat.unref();
 server.inspectWorkers=()=>[...new Set([...workers,...routes.values(),...training.workers()])].map(w=>({sessionId:w.sessionId,pid:w.child.pid,state:w.state,exited:w.exited,kind:w.kind||'world'}));
 const closeBase=server.close.bind(server);server.close=function(callback){
  closing=true;clearInterval(heartbeat);for(const client of wss.clients)client.terminate();const pending=[...workers];for(const entry of pending)retire(entry);const trainingClosed=training.close();control.close(()=>{});
  closeBase(error=>{Promise.all([...pending.map(w=>w.done),trainingClosed]).then(()=>{routes.clear();managedRuns.close();wss.close();callback?.(error)})});server.closeIdleConnections?.();return server;
 };return server;
}
function run(){
 const port=Number(process.env.WORLD_PORT||8787),bind=process.env.WORLD_BIND||'127.0.0.1',maxWorkers=Number(process.env.BOX_WORLD_WORKERS||4);
 if(!Number.isInteger(port)||port<1||port>65535||!['127.0.0.1','0.0.0.0'].includes(bind))throw Error('invalid world listener');
 const server=createSupervisor({maxWorkers});server.listen(port,bind,()=>console.log(`Isolated world API: http://${bind}:${port}`));
 let stopping=false;const stop=()=>{if(stopping)return;stopping=true;server.close(()=>process.exit(0));const deadline=setTimeout(()=>process.exit(1),5000);deadline.unref()};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
if(require.main===module)run();
module.exports={createSupervisor,run};
