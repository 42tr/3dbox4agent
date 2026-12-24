import {randomUUID} from '../../../scene-core/src/browser-crypto.js';

export const trialPolicy='nearest';
export const trialLimits={tick:3000,frames:1000,bytes:32*1024*1024};
type Trial={id:string;credential:string;release:any;seed:number;revision:number;world:any;frames:any[];recordingBytes:number};
type Attempt={release:any;seed:number;key:string;expiresAt:number};
const sessionPath=(id:string)=>'/sessions/'+encodeURIComponent(id);
const frameBytes=(world:any)=>JSON.stringify(world).length*3;

// A tab-scoped compensation log survives editor unmounts and page reloads.
// It contains credentials: never export it with scene files or reports.
const cleanupKey='world-trial-cleanup-v1';
type Cleanup={id:string;credential:string}|{attempt:Attempt};
const owned=new Set<string>();
let cleanups:Record<string,Cleanup>={};
try{const saved=JSON.parse(globalThis.sessionStorage?.getItem(cleanupKey)||'{}');if(saved&&typeof saved==='object'&&!Array.isArray(saved))cleanups=saved}catch{}
function saveCleanup(){try{globalThis.sessionStorage?.setItem(cleanupKey,JSON.stringify(cleanups))}catch{}}
function rememberCleanup(key:string,value:Cleanup){cleanups[key]=value;saveCleanup()}
function forgetCleanup(key:string){delete cleanups[key];owned.delete(key);saveCleanup()}
export async function retryTrialCleanup(){
 for(const [key,entry] of Object.entries(cleanups)){
  if(owned.has(key))continue;
  try{
   let session: {id:string;credential:string};
   if('attempt' in entry){
    const a=entry.attempt;
    const result=await request('/sessions','POST',{scene:a.release.world,seed:a.seed,policy:trialPolicy,creationKey:a.key,creationExpiresAt:a.expiresAt});
    if(!result.sessionId||!result.adminToken)continue;
    session={id:result.sessionId,credential:result.adminToken};
    rememberCleanup(key,session);
   }else session=entry;
   try{await request(sessionPath(session.id),'DELETE',undefined,session.credential)}catch(error:any){if(error.status!==404)throw error}
   forgetCleanup(key);
  }catch{/* Preserve uncertain creations and failed deletions for explicit retry. */}
 }
 return Object.keys(cleanups).filter(key=>!owned.has(key)).length;
}

async function request(path:string,method='GET',body?:any,credential?:string){
 const response=await fetch('/control'+path,{
  method,credentials:'same-origin',signal:AbortSignal.timeout(method==='GET'?5000:15000),
  headers:{'content-type':'application/json',...(credential?{authorization:'Bearer '+credential}:{})},
  body:body===undefined?undefined:JSON.stringify(body),keepalive:method==='DELETE'
 });
 const data=await response.json();
 if(!response.ok)throw Object.assign(Error(data.error??String(response.status)),{status:response.status});
 return data;
}

export function trialLimit(trial:Trial){
 return trial.world.tick>=trialLimits.tick||trial.frames.length>=trialLimits.frames||trial.recordingBytes>=trialLimits.bytes;
}

export class WorldTrialClient {
 private attempt:Attempt|null=null;
 private stepRequest:{id:string;revision:number;requestId:string}|null=null;

 async start(release:any,seed:number,isActive:()=>boolean):Promise<Trial|null>{
  if(await retryTrialCleanup())throw Error('上次试运行尚待清理，请恢复世界服务后重试');
  const health=await request('/world/health');
  if(release.manifest.requiredFeatures.includes('task-flow-v1')&&health.features?.taskFlow!==1)throw Error('世界服务尚未支持任务编排，请更新服务后再试运行');
  if(health.ok!==true||health.protocol!==3||health.features?.idempotentCreation!==1||health.features?.idempotentStep!==1||
   (release.manifest.requiredFeatures.includes('explicit-agent-spawns')&&health.features?.explicitAgentSpawns!==1))throw Error('世界服务不支持此场景试运行');
  if(!isActive())return null;
  if(this.attempt&&this.attempt.expiresAt<=Date.now()){
   owned.delete(this.attempt.key);
   throw Error('试运行创建确认窗口已过期，保留待清理记录；请由服务管理员核查孤儿会话后再运行');
  }
  if(this.attempt&&(this.attempt.release.id!==release.id||this.attempt.seed!==seed))throw Error('上次试运行创建结果未知，请使用原场景和种子重试，或等待请求到期');
  const attempt=this.attempt??={release,seed,key:Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join(''),expiresAt:Date.now()+90_000};
  owned.add(attempt.key);rememberCleanup(attempt.key,{attempt});
  let result;
  try{
   result=await request('/sessions','POST',{scene:attempt.release.world,seed:attempt.seed,policy:trialPolicy,creationKey:attempt.key,creationExpiresAt:attempt.expiresAt});
  }catch(error:any){
   if(error.status>=400&&error.status<500&&error.status!==408){this.attempt=null;forgetCleanup(attempt.key)}
   throw error;
  }
  if(typeof result.sessionId!=='string'||!result.sessionId||typeof result.adminToken!=='string'||!result.adminToken)throw Error('世界服务未返回有效试运行凭证');
  this.attempt=null;
  const session={id:result.sessionId,credential:result.adminToken};
  forgetCleanup(attempt.key);owned.add(session.id);rememberCleanup(session.id,session);
  if(!isActive()||result.running!==false||result.revision!==0||result.world?.tick!==0||
   result.world.seed!==seed||result.world.sceneId!==release.world.id||!Array.isArray(result.world.agents)||!Array.isArray(result.world.tasks)){
   await this.end(session);
   if(!isActive())return null;
   throw Error('世界服务未返回有效试运行初始帧');
  }
  return {...session,release,seed,revision:0,world:result.world,frames:[result.world],recordingBytes:frameBytes(result.world)};
 }

 async step(trial:Trial):Promise<Trial>{
  if(trial.world.done||trialLimit(trial))return trial;
  if(this.stepRequest&&(this.stepRequest.id!==trial.id||this.stepRequest.revision!==trial.revision))throw Error('试运行版本已变更');
  const step=this.stepRequest??={id:trial.id,revision:trial.revision,requestId:randomUUID()};
  const result=await request(sessionPath(trial.id)+'/step','POST',{count:1,expectedRevision:step.revision,requestId:step.requestId},trial.credential);
  if(result.sessionId!==trial.id||result.running!==false||result.revision!==trial.revision+1||
   result.receipt?.requestId!==step.requestId||result.receipt?.revision!==result.revision||
   result.receipt?.executed!==1||result.world?.tick!==trial.world.tick+1||
   !Array.isArray(result.world.agents)||!Array.isArray(result.world.tasks))throw Error('世界服务返回不连续的试运行帧');
  if(this.stepRequest===step)this.stepRequest=null;
  const bytes=frameBytes(result.world);
  if(trial.recordingBytes+bytes>trialLimits.bytes)return {...trial,world:result.world,revision:result.revision,recordingBytes:trialLimits.bytes};
  return {...trial,world:result.world,revision:result.revision,frames:[...trial.frames,result.world],recordingBytes:trial.recordingBytes+bytes};
 }

 async end(session:Pick<Trial,'id'|'credential'>){
  rememberCleanup(session.id,session);
  // Ending sessions are no longer active owners, including late create responses.
  // A failed DELETE must remain visible to the independent cleanup queue.
  owned.delete(session.id);
  try{await request(sessionPath(session.id),'DELETE',undefined,session.credential)}
  catch(error:any){if(error.status!==404||error.message!=='session_not_found')throw error}
  if(this.stepRequest?.id===session.id)this.stepRequest=null;
  forgetCleanup(session.id);
 }

 async dispose(session?:Pick<Trial,'id'|'credential'>|null){
  if(this.attempt)owned.delete(this.attempt.key);
  if(session){rememberCleanup(session.id,session);owned.delete(session.id)}
  return retryTrialCleanup();
 }
}
