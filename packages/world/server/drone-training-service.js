'use strict';
const crypto=require('node:crypto');
const fs=require('node:fs');
const Courses=require('../src/drone-training/course');
const Runtime=require('../src/drone-training/runtime');
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const engineHash=hash(['course','geometry','runtime'].map(name=>fs.readFileSync(require.resolve('../src/drone-training/'+name),'utf8')).join('\n'));
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
function json(res,status,data){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(data))}
function body(req){return new Promise((resolve,reject)=>{
 let size=0,chunks=[],done=false;
 req.on('data',part=>{if(done)return;size+=part.length;if(size>8192){done=true;chunks=[];req.resume();reject(Object.assign(Error('body_too_large'),{status:413}))}else chunks.push(part)});
 req.on('end',()=>{if(done)return;try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{})}catch{reject(Object.assign(Error('invalid_json'),{status:400}))}});
 req.on('error',reject);req.on('aborted',()=>reject(Object.assign(Error('upload_aborted'),{status:400})));
})}
function object(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!keys.includes(k)))fail(400,'invalid_fields')}
function createTrainingService({maxSessions=8,ttlMs=30*60*1000,now=Date.now}={}){
 const sessions=new Map(),creations=new Map();
 function sweep(){for(const [id,s] of sessions)if(now()-s.touched>ttlMs)sessions.delete(id);for(const [key,value] of creations)if(value.expires<now())creations.delete(key)}
 const timer=setInterval(()=>{sweep();for(const s of sessions.values())if(s.clock==='realtime')Runtime.step(s.run)},50);timer.unref();
 const describe=s=>({sessionId:s.id,courseHash:s.courseHash,clock:s.clock,state:Runtime.snapshot(s.run),events:s.run.events.slice(-60)});
 async function handle(req,res,url){
  if(!url.pathname.startsWith('/training/v1/'))return false;
  try{
   const parts=url.pathname.split('/').filter(Boolean).slice(2);
   if(parts.length===1&&parts[0]==='presets'&&req.method==='GET'){json(res,200,{protocol:1,physics:'kinematic-3d-v1',presets:Courses.presets()});return true}
   if(parts[0]!=='sessions')fail(404,'not_found');
   if(parts.length===1&&req.method==='POST'){
    const data=await body(req);object(data,['presetId','creationKey','clock']);
    if(typeof data.creationKey!=='string'||!/^[a-zA-Z0-9_-]{32,64}$/.test(data.creationKey))fail(400,'invalid_creation_key');
    if(data.clock!==undefined&&!['manual','realtime'].includes(data.clock))fail(400,'invalid_clock');
    const fingerprint=hash({presetId:data.presetId,clock:data.clock||'realtime'});sweep();
    const previous=creations.get(data.creationKey);
    if(previous){
     if(previous.fingerprint!==fingerprint)fail(409,'creation_key_conflict');
     const s=sessions.get(previous.id);if(!s)fail(410,'session_expired');
     json(res,200,{...describe(s),token:previous.token,course:s.run.config});return true;
    }
    if(sessions.size>=maxSessions)fail(429,'training_session_limit');
    if(creations.size>=maxSessions*64)fail(429,'creation_rate_limit');
    let course;try{course=Courses.preset(data.presetId)}catch{fail(400,'unknown_preset')}
    const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('base64url'),s={id,tokenHash:hash(token),clock:data.clock||'realtime',courseHash:hash(course),run:Runtime.create(course),requests:new Map(),sequence:-1,touched:now()};
    sessions.set(id,s);creations.set(data.creationKey,{id,token,fingerprint,expires:now()+ttlMs});
    json(res,201,{...describe(s),token,course});return true;
   }
   const s=sessions.get(parts[1]);if(!s)fail(404,'training_session_not_found');
   const auth=req.headers.authorization;
   if(typeof auth!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(auth)||!crypto.timingSafeEqual(Buffer.from(hash(auth.slice(7))),Buffer.from(s.tokenHash)))fail(401,'unauthorized');
   s.touched=now();
   if(parts.length===2){
    if(req.method==='GET'){json(res,200,describe(s));return true}
    if(req.method==='DELETE'){sessions.delete(s.id);json(res,200,{deleted:true});return true}
   }
   if(parts.length!==3)fail(404,'not_found');
   if(parts[2]==='observations'&&req.method==='GET'){json(res,200,Runtime.observation(s.run));return true}
   if(parts[2]==='report'&&req.method==='GET'){json(res,200,{...Runtime.report(s.run,s.courseHash),engineHash});return true}
   if(['commands','steps'].includes(parts[2])&&req.method==='POST'){
    const data=await body(req);object(data,parts[2]==='steps'?['requestId','episode','count']:['requestId','episode','type','input','enabled','sequence']);
    if(typeof data.requestId!=='string'||!/^[a-zA-Z0-9_-]{16,64}$/.test(data.requestId))fail(400,'invalid_request_id');
    if(!Number.isInteger(data.episode)||data.episode<1)fail(400,'invalid_episode');
    const fingerprint=hash(data),previous=s.requests.get(data.requestId);
    if(previous){if(previous!==fingerprint)fail(409,'request_id_conflict');json(res,200,describe(s));return true}
    if(data.episode!==s.run.state.episode)fail(409,'stale_episode');
    if(s.requests.size>=4096)fail(429,'command_limit');
    if(parts[2]==='steps'){
     if(s.clock!=='manual')fail(409,'manual_clock_required');
     if(!Number.isInteger(data.count)||data.count<1||data.count>1000)fail(400,'invalid_step_count');
     for(let i=0;i<data.count;i++)Runtime.step(s.run);
    }else{
     if(data.type==='control'){
      object(data.input,['forward','right','up','yaw','slow']);
      if(!Number.isSafeInteger(data.sequence)||data.sequence<0)fail(400,'invalid_sequence');
      if(data.sequence<=s.sequence){json(res,200,{...describe(s),ignored:true});return true}
     }
     if(data.type==='baseline'&&typeof data.enabled!=='boolean')fail(400,'invalid_baseline');
     try{Runtime.command(s.run,{type:data.type,...(data.type==='control'?{input:data.input}:{}),...(data.type==='baseline'?{enabled:data.enabled}:{})})}catch(error){fail(error.message==='state_conflict'?409:400,error.message)}
     if(data.type==='control')s.sequence=data.sequence;
     if(data.type==='reset'){s.sequence=-1;s.requests.clear()}
    }
    s.requests.set(data.requestId,fingerprint);json(res,200,describe(s));return true;
   }
   fail(404,'not_found');
  }catch(error){json(res,error.status||500,{error:error.status?error.message:'training_internal_error'})}
  return true;
 }
 return {handle,close(){clearInterval(timer);sessions.clear();creations.clear()}};
}
module.exports={createTrainingService};
