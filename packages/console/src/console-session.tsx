import {useEffect, useRef, useSyncExternalStore} from 'react';

type Session = {loading:boolean;authenticated:boolean;configured:boolean;username?:string;error?:string};
let session:Session = {loading:true,authenticated:false,configured:false};
let pending:Promise<void>|undefined;
let redirecting = false;
const listeners = new Set<()=>void>();
function publish(value:Session){session=value;listeners.forEach(notify=>notify());}
const subscribe = (notify:()=>void)=>{listeners.add(notify);return()=>{listeners.delete(notify)};};
const snapshot = ()=>session;

export function loginUrl(){
  // A signed-in operator can open the run by ID. Keep the share key out of the login query.
  const hash=location.hash.replace(/&watch=[^&]*/g,'');
  return '/login?returnTo='+encodeURIComponent(location.pathname+location.search+hash);
}
export function requireLogin(){
  publish({...session,loading:false,authenticated:false});
  if(!redirecting&&location.protocol!=='file:'){redirecting=true;location.replace(loginUrl());}
}
function signedOut(){
  // Logging out of the operator console also clears this tab's account,
  // but an independent watch link can keep playing.
  if(location.hash.startsWith('#run=')&&location.hash.includes('&watch=')){
    publish({loading:false,authenticated:false,configured:session.configured});
  }else requireLogin();
}
async function loadSession(){
  if(location.protocol==='file:'){publish({loading:false,authenticated:false,configured:false});return;}
  try {
    const response=await fetch('/auth/session',{credentials:'same-origin',cache:'no-store'});
    if(!response.ok)throw Error('请通过已启用账号登录的 Console 服务打开。');
    const value=await response.json();
    publish({...value,loading:false});
  }catch(error){
    // A transient network failure on focus should not discard an active session.
    if(!session.authenticated)publish({loading:false,authenticated:false,configured:false,error:error instanceof Error?error.message:'无法检查登录状态'});
  }
}
export function useConsoleSession(required=false){
  const value=useSyncExternalStore(subscribe,snapshot);
  useEffect(()=>{pending??=loadSession();},[]);
  useEffect(()=>{if(required&&!value.loading&&!value.authenticated&&value.configured)requireLogin();},[required,value.loading,value.authenticated,value.configured]);
  return value;
}
export async function consoleFetch(route:string,options:RequestInit={}){
  const response=await fetch('/console-api'+route,{...options,credentials:'same-origin',cache:'no-store',
    headers:{'content-type':'application/json',...options.headers}});
  if(response.status===401){requireLogin();throw Error('登录已过期，正在跳转到登录页。');}
  return response;
}
export async function runRequest<T>(route:string,options:RequestInit={}):Promise<T>{
  const response=await consoleFetch('/runs/v1'+route,options);
  if(!response.ok){
    const data=await response.json().catch(()=>null);
    const seconds=response.headers.get('Retry-After')||'';
    throw Object.assign(Error(data?.code||data?.error||'请求失败'),{
      status:response.status,retryAfter:/^[0-9]{1,3}$/.test(seconds)?Math.min(5,Number(seconds))*1000:0
    });
  }
  return response.json();
}

export function ConsoleAccount(){
  const value=useConsoleSession();
  const channel=useRef<BroadcastChannel|null>(null);
  useEffect(()=>{
    if(!value.authenticated)return;
    // An idle replay no longer polls the entire run list. Notify other tabs
    // on logout without sharing session cookies or any account data.
    const bus=typeof BroadcastChannel==='function'?new BroadcastChannel('3dbox-console-session'):null;
    channel.current=bus;
    if(bus)bus.onmessage=event=>{if(event.data==='logout')signedOut()};
    let checking=false;
    const check=()=>{
      if(checking||!session.authenticated||redirecting)return;
      checking=true;
      void loadSession().finally(()=>{checking=false});
    };
    window.addEventListener('focus',check);
    return()=>{window.removeEventListener('focus',check);bus?.close();channel.current=null};
  },[value.authenticated]);
  if(value.loading||!value.configured)return null;
  return value.authenticated?<button className="mc-pill" title={'当前账号：'+value.username}
    aria-label={value.username+' · 退出登录'} onClick={()=>{
    void fetch('/auth/logout',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:'{}'})
      .then(response=>{
        if(!response.ok){alert('退出失败，请重试。');return}
        channel.current?.postMessage('logout');
        signedOut();
      }).catch(()=>alert('无法连接登录服务，请重试。'));
  }}><span>{value.username} · </span>退出登录</button>:<a className="mc-pill" href={loginUrl()}>登录</a>;
}
