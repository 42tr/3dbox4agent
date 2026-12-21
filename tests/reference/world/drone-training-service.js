'use strict';
// In-process reference used only by tests and the legacy benchmark.
const crypto=require('node:crypto');
const {engineHash,compatibleEngine}=require('../../../packages/world/server/drone-engine-version');
const {score}=require('../../../packages/scene-core/src/training-options');
const Sensors=require('../../../packages/world/src/drone-training/sensors');
const {planRoute}=require('../../../packages/world/src/drone-training/navigation');
const Courses=require('../../../packages/world/src/drone-training/course');
const Runtime=require('../../../packages/world/src/drone-training/flight-runtime');
const {verifyBaseline}=require('../../../packages/world/src/drone-training/baseline');
const {buildBaselineTrajectory}=require('../../../packages/world/src/drone-training/baseline-trajectory');
const {createCourseStore}=require('../../../packages/world/server/drone-course-store');
const {createHistoryStore}=require('../../../packages/world/server/drone-history-store');
const {historyFilters,matchesHistory}=require('../../../packages/world/server/drone-history-query');
const {historyBatch}=require('../../../packages/world/server/drone-history-batch');
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const digest=x=>hash(Courses.canonical(x));
const courseDigest=course=>course.layout?digest(course):hash(course);
const fail=(status,error)=>{throw Object.assign(Error(error),{status})};
function json(res,status,data){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(data))}
function body(req,limit=8192){return new Promise((resolve,reject)=>{
 let size=0,chunks=[],done=false;
 req.on('data',part=>{if(done)return;size+=part.length;if(size>limit){done=true;chunks=[];req.resume();reject(Object.assign(Error('body_too_large'),{status:413}))}else chunks.push(part)});
 req.on('end',()=>{if(done)return;try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{})}catch{reject(Object.assign(Error('invalid_json'),{status:400}))}});
 req.on('error',reject);req.on('aborted',()=>reject(Object.assign(Error('upload_aborted'),{status:400})));
})}
function object(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!keys.includes(k)))fail(400,'invalid_fields')}
function createTrainingService({maxSessions=8,ttlMs=30*60*1000,now=Date.now,courseDataDir=null,operatorToken=process.env.BOX_RUNNER_OPERATOR_TOKEN||'',historyStoreFactory=createHistoryStore,checkpointMs=1000,leaseMs=3000}={}){
 // The guest Console polls while open. Reclaim its worker if page teardown never reaches us.
 const pageIdleMs=Math.min(ttlMs,2*60*1000);
 const sessions=new Map(),creations=new Map(),baselineCache=new Map(),trajectoryCache=new Map(),recoveries=new Map();let store=null,history=null;
 function privateAccess(req){
  if(!operatorToken)fail(503,'course_storage_unconfigured');
  const auth=req.headers.authorization||'',expected='Bearer '+operatorToken;
  if(Buffer.byteLength(auth)!==Buffer.byteLength(expected)||!crypto.timingSafeEqual(Buffer.from(auth),Buffer.from(expected)))fail(401,'operator_required');
 }
 function ownerAccess(req,s){if(sessions.get(s.id)!==s)fail(404,'training_session_not_found');const auth=req.headers.authorization;if(typeof auth!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(auth)||!crypto.timingSafeEqual(Buffer.from(hash(auth.slice(7))),Buffer.from(s.tokenHash)))fail(401,'unauthorized')}
 function courseStore(){if(!courseDataDir)fail(503,'course_storage_unconfigured');return store||(store=createCourseStore(courseDataDir))}
 function baseline(course){const key=digest(course);if(!baselineCache.has(key)){if(baselineCache.size>=32)baselineCache.delete(baselineCache.keys().next().value);baselineCache.set(key,verifyBaseline(course))}return baselineCache.get(key)}
 function historyStore(){if(!courseDataDir)fail(503,'history_unconfigured');return history||(history=historyStoreFactory(courseDataDir))}
 function started(s){return s.started&&s.recording}
 function terminal(s){return ['completed','failed'].includes(s.run.state.status)}
 function paused(s){if(['running','countdown'].includes(s.run.state.status))Runtime.command(s.run,{type:'pause'})}
 function courseSource(s){return s.courseReference?'saved':s.run.config.editableDraft?'draft':'preset'}
 function envelope(s){return {format:'3dbox-drone-checkpoint-v1',clock:s.clock,engineHash,courseHash:s.courseHash,courseReference:s.courseReference,courseSource:courseSource(s),runtime:Runtime.checkpoint(s.run)}}
 function persist(s,{force=false,finalize=false,reason='checkpoint'}={}){
  if(!started(s)||s.finalSaved||s.deleted)return true;
  if(!force&&(s.historyError||s.savedRevision===s.run.state.revision||now()-s.checkpointAt<checkpointMs))return !s.historyError;
  s.checkpointAt=now();
  try{
   const summary=historyStore().save({id:s.attemptId,createdAt:s.createdAt,checkpoint:envelope(s),finalized:finalize||terminal(s),reason:terminal(s)?s.run.state.status:reason});
   s.savedAt=summary.updatedAt;s.savedRevision=s.run.state.revision;s.finalSaved=summary.finalized;s.historyRevision=summary.revision;s.historyError=null;return true;
  }catch(error){s.historyError=error.message==='history_full'?'history_full':'history_save_failed';paused(s);return false}
 }
 function scoreFields(s){return s.run.config.scoring?{score:score(s.run.config,Runtime.snapshot(s.run))}:{}}
 function report(s){return {...Runtime.report(s.run,s.courseHash),...scoreFields(s),engineHash,courseReference:s.courseReference,courseSource:courseSource(s),...(started(s)?{history:{id:s.attemptId,createdAt:s.createdAt,savedAt:s.savedAt||null}}:{})}}
 function tracking(s){return {enabled:s.recording,id:s.started?s.attemptId:null,savedAt:s.savedAt||null,finalized:!!s.finalSaved,error:s.historyError||null,deleted:!!s.deleted}}
 const describe=s=>({engineHash,physics:s.run.config.flightModel||'kinematic-3d-v1',sessionId:s.id,courseHash:s.courseHash,clock:s.clock,baseline:s.baseline,courseReference:s.courseReference,history:tracking(s),state:Runtime.snapshot(s.run),...scoreFields(s),events:s.run.events.slice(-60)});
 function liveAttempt(id){return [...sessions.values()].find(s=>started(s)&&s.attemptId===id&&!s.deleted)}
 function summaryView(value){const s=liveAttempt(value.id);return s?{...value,...memorySummary(s),inUse:true}:{...value,active:false,resumable:!value.finalized&&compatibleEngine(value.engineHash)}}
 function memorySummary(s){const state=Runtime.snapshot(s.run);return {...scoreFields(s),...(s.run.config.difficulty?{difficulty:s.run.config.difficulty}:{}),id:s.attemptId,courseName:s.run.config.name,courseId:s.run.config.id,courseVersion:s.run.config.version,courseHash:s.courseHash,courseReference:s.courseReference,courseSource:courseSource(s),elapsed:state.elapsed,passed:state.next,total:state.progress,collisions:state.collisions,misses:state.misses,wrongDirection:state.wrongDirection,wrongOrder:state.wrongOrder,mode:s.run.commands.some(c=>c.type==='baseline'&&c.enabled)?s.run.commands.some(c=>c.type==='control')?'mixed':'baseline':'manual',outcome:terminal(s)?state.status:'paused',createdAt:s.createdAt,updatedAt:s.savedAt||s.createdAt,revision:s.historyRevision||0,finalized:!!s.finalSaved,engineHash,inUse:true,active:!terminal(s),resumable:!terminal(s)&&!s.finalSaved,error:s.historyError}}
 function sweep(){
  for(const [id,s] of sessions)if(now()-s.touched>(s.pageScoped?pageIdleMs:ttlMs)){paused(s);if(persist(s,{force:true,reason:'expired'}))sessions.delete(id);else s.touched=now()}
  for(const [key,value] of creations)if(value.expires<now())creations.delete(key);
  for(const [key,value] of recoveries)if(value.expires<now())recoveries.delete(key);
 }
 // Realtime sessions share a 50 ms clock. Release pending reads only after
 // all sessions have advanced, so readers receive the committed pose.
 const tickWaiters=new Set();
 function releaseTickWaiters(){for(const resolve of tickWaiters)resolve();tickWaiters.clear()}
 const timer=setInterval(()=>{
  sweep();for(const s of sessions.values()){
   if(s.clock==='realtime'){
    if(s.recording&&now()-s.ownerAt>leaseMs){paused(s);persist(s,{reason:'connection_lost'})}
    else if(!s.historyError)Runtime.step(s.run);
   }
   if(!s.historyError)persist(s,{force:terminal(s)});
  }
  releaseTickWaiters();
 },50);timer.unref();
 async function handle(req,res,url){
  if(!url.pathname.startsWith('/training/v1/'))return false;
  try{
   const parts=url.pathname.split('/').filter(Boolean).slice(2);
   if(parts.length===1&&parts[0]==='storage'&&req.method==='GET'){privateAccess(req);json(res,200,{history:historyStore().usage(),courses:courseStore().usage()});return true}
   if(parts.length===1&&parts[0]==='presets'&&req.method==='GET'){json(res,200,{protocol:1,physics:'kinematic-3d-v1',presets:Courses.presets()});return true}
   if(parts.length===1&&parts[0]==='replay-baseline'&&req.method==='POST'){
    const data=await body(req,1536*1024);object(data,['course','courseHash','engineHash']);
    if(!compatibleEngine(data.engineHash,data.course))fail(409,'baseline_engine_mismatch');
    let course;try{course=Courses.validatePresentation(data.course)}catch{fail(422,'invalid_replay_course')}
    const key=courseDigest(course);if(data.courseHash!==key)fail(422,'baseline_course_mismatch');
    if(!trajectoryCache.has(key)){if(trajectoryCache.size>=16)trajectoryCache.delete(trajectoryCache.keys().next().value);trajectoryCache.set(key,buildBaselineTrajectory(course))}
    json(res,200,{...trajectoryCache.get(key),courseHash:key,engineHash:data.engineHash,generatedEngineHash:engineHash,physics:course.flightModel||'kinematic-3d-v1'});return true;
   }
   if(parts.length===1&&parts[0]==='leaderboard'&&req.method==='GET'){
    privateAccess(req);if([...url.searchParams.keys()].some(k=>!['groupId','attemptId','offset','limit'].includes(k))||[...url.searchParams.keys()].some(k=>url.searchParams.getAll(k).length!==1))fail(400,'invalid_leaderboard_query');
    const options={};for(const k of ['groupId','attemptId'])if(url.searchParams.has(k))options[k]=url.searchParams.get(k);
    for(const k of ['offset','limit'])if(url.searchParams.has(k)){const value=url.searchParams.get(k);if(!/^\d+$/.test(value))fail(400,'invalid_leaderboard_query');options[k]=Number(value)}
    json(res,200,historyStore().leaderboard(options));return true;
   }
   if(parts[0]==='attempts'){
    privateAccess(req);
    if(parts.length===2&&['batch-export','batch-delete'].includes(parts[1])&&req.method==='POST'){const data=await body(req,16384),active=new Set([...sessions.values()].filter(s=>started(s)&&!s.deleted).map(s=>s.attemptId));json(res,200,historyBatch(historyStore(),data,parts[1],active));return true}
    if(parts.length===1&&req.method==='GET'){
     const filters=historyFilters({query:url.searchParams.get('query')||'',mode:url.searchParams.get('mode')||'all',outcome:url.searchParams.get('outcome')||'all'});
     const raw=url.searchParams.get('limit'),limit=raw===null?20:Number(raw),page=historyStore().list({before:url.searchParams.get('before'),limit,...filters});
     const pending=[...sessions.values()].filter(s=>started(s)&&!s.savedAt&&!s.deleted).map(memorySummary),extras=url.searchParams.has('before')?[]:pending.filter(row=>matchesHistory(row,filters));
     json(res,200,{...page,attempts:[...extras,...page.attempts.map(summaryView)],total:page.total+pending.filter(row=>matchesHistory(row,filters)).length,totalAll:page.totalAll+pending.length});return true;
    }
    const id=parts[1];if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id||''))fail(400,'invalid_attempt_id');
    let live=liveAttempt(id);
    if(parts.length===2&&req.method==='GET'){json(res,200,live?memorySummary(live):summaryView(historyStore().get(id).summary));return true}
    if(parts.length===3&&parts[2]==='report'&&req.method==='GET'){json(res,200,live?report(live):historyStore().report(id));return true}
    if(parts.length===2&&req.method==='DELETE'){
     if(live&&!terminal(live))fail(409,'attempt_active');const data=await body(req);object(data,['expectedRevision']);live=liveAttempt(id);if(live&&!terminal(live))fail(409,'attempt_active');const result=historyStore().remove(id,data.expectedRevision);if(live){live.deleted=true;live.historyError=null}json(res,200,result);return true;
    }
    if(parts.length===3&&parts[2]==='resume'&&req.method==='POST'){
     const data=await body(req);object(data,['requestId']);live=liveAttempt(id);if(!/^[a-zA-Z0-9_-]{16,64}$/.test(data.requestId||''))fail(400,'invalid_request_id');
     const previous=recoveries.get(data.requestId);
     if(previous){if(previous.attemptId!==id)fail(409,'request_id_conflict');const s=sessions.get(previous.id);if(!s||s.tokenHash!==hash(previous.token))fail(409,'recovery_superseded');json(res,200,{...describe(s),token:previous.token,course:s.run.config});return true}
     let run,createdAt,courseHash,courseReference,clock;
     if(live){if(terminal(live)||live.finalSaved)fail(409,'attempt_finished');paused(live);run=Runtime.recover(Runtime.checkpoint(live.run));({createdAt,courseHash,courseReference,clock}=live)}
     else{
      if(sessions.size>=maxSessions)fail(429,'training_session_limit');const value=historyStore().get(id);if(value.summary.finalized)fail(409,'attempt_finished');if(!compatibleEngine(value.checkpoint.engineHash,value.checkpoint.runtime?.config))fail(409,'attempt_runtime_mismatch');
      try{run=Runtime.recover(value.checkpoint.runtime)}catch{fail(422,'history_record_invalid')}
      createdAt=value.summary.createdAt;courseHash=value.checkpoint.courseHash;courseReference=value.checkpoint.courseReference;clock=value.checkpoint.clock||'realtime';
     }
     const token=crypto.randomBytes(32).toString('base64url'),s=live||{id:crypto.randomUUID()};
     Object.assign(s,{tokenHash:hash(token),clock,courseHash,courseReference,run,baseline:baseline(run.config),requests:new Map(),sequence:-1,touched:now(),ownerAt:now(),recording:true,started:true,attemptId:id,createdAt,checkpointAt:0,savedRevision:-1,finalSaved:false,historyError:null,deleted:false});
     sessions.set(s.id,s);persist(s,{force:true,reason:'recovered'});
     if(recoveries.size>=256)recoveries.delete(recoveries.keys().next().value);recoveries.set(data.requestId,{id:s.id,attemptId:id,token,expires:now()+ttlMs});
     for(const c of creations.values())if(c.id===s.id)c.token=token;
     json(res,200,{...describe(s),token,course:s.run.config});return true;
    }
    fail(404,'not_found');
   }
   if(parts[0]==='course-validation'&&parts.length===1&&req.method==='POST'){
    privateAccess(req);const data=await body(req,768*1024);object(data,['draft']);let course;try{course=Courses.compileDraft(data.draft)}catch(e){fail(422,e.message)}
    json(res,200,{courseHash:courseDigest(course),baseline:baseline(course),route:planRoute(course)});return true;
   }
   if(parts[0]==='courses'){
    privateAccess(req);
    if(parts.length===1&&req.method==='GET'){json(res,200,{courses:courseStore().list()});return true}
    if(parts.length===3&&parts[2]==='versions'&&req.method==='GET'){json(res,200,courseStore().versions(parts[1]));return true}
    if(parts.length===2&&req.method==='GET'){
     const raw=url.searchParams.get('version'),version=raw===null?undefined:Number(raw);if(raw!==null&&(!/^\d+$/.test(raw)||!Number.isSafeInteger(version)||version<1))fail(400,'invalid_course_version');
     json(res,200,courseStore().get(parts[1],version));return true;
    }
    if(parts.length===2&&req.method==='PUT'){
     const data=await body(req,768*1024);object(data,['requestId','draft','expectedRevision']);if(data.draft?.id!==parts[1])fail(400,'course_id_mismatch');json(res,200,courseStore().save(data));return true;
    }
    if(parts.length===2&&req.method==='DELETE'){const data=await body(req);object(data,['expectedRevision']);json(res,200,courseStore().remove(parts[1],data.expectedRevision));return true}
    fail(404,'not_found');
   }
   if(parts[0]!=='sessions')fail(404,'not_found');
   if(parts.length===1&&req.method==='POST'){
    const data=await body(req,768*1024);object(data,['presetId','draft','courseRef','creationKey','clock','record','pageScoped']);
    if(['presetId','draft','courseRef'].filter(k=>data[k]!==undefined).length!==1)fail(400,'select_one_course');
    if(typeof data.creationKey!=='string'||!/^[a-zA-Z0-9_-]{32,64}$/.test(data.creationKey))fail(400,'invalid_creation_key');
    if(data.clock!==undefined&&!['manual','realtime'].includes(data.clock))fail(400,'invalid_clock');
    if(data.record!==undefined&&typeof data.record!=='boolean')fail(400,'invalid_recording');
    if(data.pageScoped!==undefined&&(typeof data.pageScoped!=='boolean'||(data.pageScoped&&data.record)))fail(400,'invalid_fields');
    if(data.record)privateAccess(req);
    if(data.courseRef!==undefined)privateAccess(req);
    const fingerprint=digest({presetId:data.presetId,draft:data.draft,courseRef:data.courseRef,clock:data.clock||'realtime',record:!!data.record,pageScoped:!!data.pageScoped});sweep();
    const previous=creations.get(data.creationKey);
    if(previous){
     if(previous.fingerprint!==fingerprint)fail(409,'creation_key_conflict');
     const s=sessions.get(previous.id);if(!s)fail(410,'session_expired');
     json(res,200,{...describe(s),token:previous.token,course:s.run.config});return true;
    }
    if(sessions.size>=maxSessions)fail(429,'training_session_limit');
    if(creations.size>=maxSessions*64)fail(429,'creation_rate_limit');
    let course,courseReference=null;
    if(data.courseRef!==undefined){
     privateAccess(req);object(data.courseRef,['id','version']);if(typeof data.courseRef.id!=='string'||!Number.isSafeInteger(data.courseRef.version)||data.courseRef.version<1)fail(400,'invalid_course_reference');
     const record=courseStore().get(data.courseRef.id,data.courseRef.version);course=record.course;courseReference={id:record.id,version:record.version};
    }else if(data.draft!==undefined){try{course=Courses.compileDraft(data.draft)}catch(e){fail(422,e.message)}}
    else try{course=Courses.preset(data.presetId)}catch{fail(400,'unknown_preset')}
    const id=crypto.randomUUID(),token=crypto.randomBytes(32).toString('base64url'),s={id,tokenHash:hash(token),clock:data.clock||'realtime',courseHash:courseDigest(course),baseline:baseline(course),courseReference,run:Runtime.create(course),requests:new Map(),sequence:-1,touched:now(),ownerAt:now(),recording:!!data.record,pageScoped:!!data.pageScoped,started:false,attemptId:crypto.randomUUID(),createdAt:new Date(now()).toISOString(),savedRevision:-1,checkpointAt:0};
    sessions.set(id,s);creations.set(data.creationKey,{id,token,fingerprint,expires:now()+ttlMs});
    json(res,201,{...describe(s),token,course});return true;
   }
   const s=sessions.get(parts[1]);if(!s)fail(404,'training_session_not_found');
   ownerAccess(req,s);
   s.touched=now();s.ownerAt=now();
   if(parts.length===2){
    if(req.method==='GET'){
     const afterTick=url.searchParams.get('afterTick');
     if(afterTick!==null&&!/^\d{1,10}$/.test(afterTick))fail(400,'invalid_tick');
     const tickPolling=afterTick!==null&&s.clock==='realtime'&&s.run.state.status==='running';
     if(tickPolling&&Number(afterTick)===s.run.state.tick){
      await new Promise(resolve=>tickWaiters.add(resolve));
      ownerAccess(req,s);
     }
     json(res,200,{...describe(s),...(tickPolling?{tickPolling:true}:{})});return true;
    }
    if(req.method==='DELETE'){paused(s);if(!persist(s,{force:true,reason:'suspended'}))fail(503,s.historyError);sessions.delete(s.id);json(res,200,{deleted:true});return true}
   }
   if(parts.length!==3)fail(404,'not_found');
   if(parts[2]==='observations'&&req.method==='GET'){json(res,200,Sensors.observe(s.run));return true}
   if(parts[2]==='report'&&req.method==='GET'){json(res,200,report(s));return true}
   if(parts[2]==='suspend'&&req.method==='POST'){
    const data=await body(req);ownerAccess(req,s);object(data,['episode']);if(data.episode!==s.run.state.episode)fail(409,'stale_episode');paused(s);persist(s,{force:true,reason:'page_hidden'});json(res,200,describe(s));return true;
   }
   if(['commands','steps'].includes(parts[2])&&req.method==='POST'){
    const data=await body(req);ownerAccess(req,s);object(data,parts[2]==='steps'?['requestId','episode','count']:['requestId','episode','type','input','enabled','sequence']);
    if(typeof data.requestId!=='string'||!/^[a-zA-Z0-9_-]{16,64}$/.test(data.requestId))fail(400,'invalid_request_id');
    if(!Number.isInteger(data.episode)||data.episode<1)fail(400,'invalid_episode');
    const fingerprint=hash(data),previous=s.requests.get(data.requestId);
    if(previous){if(previous!==fingerprint)fail(409,'request_id_conflict');json(res,200,describe(s));return true}
    if(data.episode!==s.run.state.episode)fail(409,'stale_episode');
    if(s.requests.size>=4096)fail(429,'command_limit');
    if(parts[2]==='steps'){
     if(s.clock!=='manual')fail(409,'manual_clock_required');
     if(!Number.isInteger(data.count)||data.count<1||data.count>1000)fail(400,'invalid_step_count');
     for(let i=0;i<data.count&&!s.historyError;i++)Runtime.step(s.run);
    }else{
     if(data.type==='control'){
      object(data.input,['forward','right','up','yaw','slow']);
      if(!Number.isSafeInteger(data.sequence)||data.sequence<0)fail(400,'invalid_sequence');
      if(data.sequence<=s.sequence){json(res,200,{...describe(s),ignored:true});return true}
     }
     if(data.type==='baseline'&&typeof data.enabled!=='boolean')fail(400,'invalid_baseline');
     if(data.type==='baseline'&&data.enabled&&!s.baseline.available)fail(409,'baseline_unavailable');
     if(data.type==='save'){
      persist(s,{force:true});s.requests.set(data.requestId,fingerprint);json(res,200,describe(s));return true;
     }
     if(s.historyError&&!['hover','pause','reset'].includes(data.type))fail(409,'history_save_pending');
     if(data.type==='reset'&&!persist(s,{force:true,finalize:true,reason:'reset'}))fail(503,s.historyError);
     try{Runtime.command(s.run,{type:data.type,...(data.type==='control'?{input:data.input}:{}),...(data.type==='baseline'?{enabled:data.enabled}:{})})}catch(error){fail(error.message==='state_conflict'?409:400,error.message)}
     if(data.type==='start')s.started=true;
     if(data.type==='control')s.sequence=data.sequence;
     if(data.type==='reset'){s.sequence=-1;s.requests.clear();s.started=false;s.attemptId=crypto.randomUUID();s.createdAt=new Date(now()).toISOString();s.savedRevision=-1;s.savedAt=null;s.finalSaved=false;s.historyError=null;s.deleted=false;s.historyRevision=0}
    }
    s.requests.set(data.requestId,fingerprint);persist(s,{force:parts[2]==='steps'||data.type!=='control'});json(res,200,describe(s));return true;
   }
   fail(404,'not_found');
  }catch(error){json(res,error.status||500,{error:error.status?error.message:'training_internal_error'})}
  return true;
 }
 return {handle,inspect(){return [...sessions.values()].map(s=>({sessionId:s.id,historyId:s.started?s.attemptId:null,courseHash:s.courseHash,courseName:s.run.config.name,status:s.run.state.status,recording:s.recording,started:s.started,savedAt:s.savedAt||null,summary:s.started?memorySummary(s):null}))},manage(id,type){const s=sessions.get(id);if(!s)throw Error('training_session_not_found');if(type==='cancel'){paused(s);if(!persist(s,{force:true,finalize:true,reason:'cancelled'}))throw Error(s.historyError);s.cancelled=true;sessions.delete(id);return {status:'cancelled'}}if(!['pause','resume'].includes(type))throw Error('unsupported_managed_command');Runtime.command(s.run,{type});persist(s,{force:true,reason:type});return {status:s.run.state.status}},close(){clearInterval(timer);releaseTickWaiters();for(const s of sessions.values()){paused(s);persist(s,{force:true,reason:'shutdown'})}sessions.clear();creations.clear();store?.close();history?.close()}};
}
module.exports={createTrainingService};
