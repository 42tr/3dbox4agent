import {consoleFetch,runRequest} from './console-session';

export type RunLink={runId:string;watch?:string;eventSeq?:number};

export function readRunLink():RunLink|undefined{
  if(!location.hash.startsWith('#run='))return;
  const match=/^#run=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:&watch=([a-f0-9]{64}))?(?:&event=([1-9][0-9]{0,8}))?$/.exec(location.hash);
  if(!match)return {runId:''};
  return {runId:match[1],watch:match[2],eventSeq:match[3]?Number(match[3]):undefined};
}

// Shared views never send a session cookie, borrow the operator identity or
// fall back to a login redirect when the link is invalid.
function watchFetch(id:string,watch:string,path:string,signal?:AbortSignal){
  return fetch('/control/runs/v1/watch/'+encodeURIComponent(id)+path,{
    headers:{authorization:'Bearer '+watch},credentials:'omit',redirect:'error',cache:'no-store',signal,
  });
}

export async function readRun<T>(id:string,watch:string|undefined,resource:'panel'|'observer'|'report',signal?:AbortSignal):Promise<T>{
  if(!watch){
    const route='/runs/'+encodeURIComponent(id)+(resource==='panel'?'?view=panel':'/'+resource);
    return runRequest<T>(route,resource==='observer'?{method:'POST',body:'{}',signal}:{signal});
  }
  const response=await watchFetch(id,watch,resource==='panel'?'':'/'+resource,signal);
  if([401,403,404].includes(response.status))throw Error('run_not_found');
  if(!response.ok){
    const data=await response.json().catch(()=>null);
    throw Object.assign(Error(data?.code||data?.error||'请求失败'),{status:response.status});
  }
  return response.json();
}

export function runEvents(id:string,watch:string|undefined,cursor:number,signal:AbortSignal){
  const path='/events/stream?after='+cursor;
  return watch?watchFetch(id,watch,path,signal):consoleFetch('/runs/v1/runs/'+encodeURIComponent(id)+path,{signal});
}
