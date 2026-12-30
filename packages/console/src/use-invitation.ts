import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {runRequest} from './console-session';
import {parameters, submission, type QuickScene} from './agent-prompt';
import type {MazeScore} from './maze-results';

export type Progress={
  scene_id:string;scene_sha256?:string|null;
  config:{seed:number;physics_mode:string;maze_mode?:'explore';maze_difficulty?:string}; objective:QuickScene['template']['objective'];
  maze_score?:MazeScore;
  status:'waiting'|'expired'|'revoked'|'starting'|'running'|'stopping'|'completed'|'failed'|'timeout'|'cancelled';
  run_id?:string;phase?:string;tick?:number;archive_status?:string;reason?:string;
  result?:{success:boolean;reason:string};
};
export type Invitation=Progress & {id:string;server_time:number;expires_at:number;resume_until?:number};
const root='/invitations';
const ended=(state:Progress)=>!['waiting','starting','running','stopping'].includes(state.status);
const validId=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Only non-secret receipt IDs survive reloads. The code exists in this page
// until claim, revocation or expiry, including while the side panel is closed.
const codes=new Map<string,{code:string;timer:number}>();
function forget(id:string){
  clearTimeout(codes.get(id)?.timer);
  codes.delete(id);
}
window.addEventListener('pagehide',()=>codes.forEach((_,id)=>forget(id)));
export function readReceipt(key:string){
  try{const id=sessionStorage.getItem(key);return id&&validId.test(id)?id:''}catch{return ''}
}
export function writeReceipt(key:string,id:string){
  try{if(id)sessionStorage.setItem(key,id);else sessionStorage.removeItem(key)}catch{/* Private browsing may disable storage. */}
}

const messages:Record<string,string>={
  invitation_limit:'待领取的邀请过多或本小时已达限额。请撤销不用的邀请，或稍后再试。',
  rate_limited:'操作太频繁，请稍后重试。',
  secure_origin_required:'请通过 HTTPS 或本机地址打开 Console。',
  already_claimed:'Agent 已领取。请在「Agent 任务」中管理这次运行。',
  scene_not_supported:'当前 Control 暂不支持这个场景。',
  invalid_task_scene:'无法校验仿真配置，请检查场景和世界服务后重试。',
  invalid_maze_config:'自主探索适用于日晷花园迷宫的运动学模式，请核对场景设置。',
  scene_id_reserved:'场景标识与内置场景重复，请重新加载场景。',
  scene_too_large:'仿真配置超过 60 KB，请精简后再试。',
  request_id_conflict:'这份提示词对应的场景已变化，请重新准备测试。',
  scene_version_changed:'场景或任务模板已更新，请刷新工作台后重新确认。',
  invitation_not_found:'已找不到这份邀请，请重新准备测试。',
  invitation_inactive:'这份邀请已失效，请重新准备测试。',
};
export function message(error:unknown){
  return error instanceof Error&&messages[error.message]||'无法连接接入服务，请检查网络和 Control 服务后重试。';
}
function matches(scene:QuickScene,data:Progress){
  const objective=scene.template.objective;
  return data.scene_id===scene.id&&data.config.seed===scene.seed&&data.config.physics_mode===scene.physics
    &&data.config.maze_mode===scene.mazeMode
    &&(!scene.mazeMode||(data.config.maze_difficulty??'easy')===scene.mazeLevel?.id)
    &&(data.scene_sha256??undefined)===scene.snapshot?.digest
    &&data.objective.type===objective.type&&data.objective.instruction===objective.instruction
    &&JSON.stringify('task_ids' in data.objective?data.objective.task_ids:[])===JSON.stringify('task_ids' in objective?objective.task_ids:[]);
}

// MCP credentials stay in the Agent. Only an authenticated operator may
// correlate its public request ID to a run, and only for the exact template.
export function usePromptRun(scene:QuickScene,requestId:string){
  const [view,show]=useState<{id:string;run?:Progress;notice?:string}>();
  useEffect(()=>{
    if(!requestId)return;
    const controller=new AbortController();
    let timer:number;
    async function poll(){
      try{
        const data=await runRequest<{run?:Progress;ambiguous?:boolean}>('/prompt-runs/'+requestId,{signal:controller.signal});
        if(controller.signal.aborted)return;
        if(data.ambiguous||data.run&&!matches(scene,data.run)){
          show({id:requestId,notice:'无法唯一确定本次运行，请通过 Agent 返回的链接查看。'});
          return;
        }
        show({id:requestId,run:data.run||undefined});
        if(data.run&&ended(data.run))return;
      }catch{
        if(controller.signal.aborted)return;
        show({id:requestId,notice:'暂时无法核对进度，可以通过 Agent 返回的链接查看。'});
      }
      timer=window.setTimeout(poll,2500);
    }
    void poll();
    return()=>{controller.abort();clearTimeout(timer)};
  },[requestId]);
  return view?.id===requestId?view:undefined;
}

export function useInvitation(scene:QuickScene,user?:string){
  const key='3dbox:invitation:'+JSON.stringify([user,parameters(scene)]);
  const [id,setId]=useState(()=>user?readReceipt(key):'');
  const [state,setState]=useState<Invitation>();
  const [error,setError]=useState('');
  const [remaining,setRemaining]=useState(0);
  const [busy,setBusy]=useState(false);
  const [version,refresh]=useState(0);
  const generation=useRef(0);
  const done=!!state&&ended(state);
  useLayoutEffect(()=>()=>{generation.current++},[]);
  function receive(data:Invitation){
    if(!matches(scene,data))throw Error('scene_version_changed');
    if(data.status!=='waiting')forget(data.id);
    setError('');setState(data);
    setRemaining(Math.max(0,(data.resume_until??data.expires_at)-data.server_time));
  }
  useEffect(()=>{
    if(!user||!id||done||busy)return;
    const controller=new AbortController();
    const ticket=generation.current;
    let timer:number;
    async function poll(){
      try{
        const current=await runRequest<Invitation>(root+'/'+id,{signal:controller.signal});
        if(controller.signal.aborted||ticket!==generation.current)return;
        receive(current);
        if(ended(current))return;
      }catch(e){
        if(controller.signal.aborted||ticket!==generation.current)return;
        setError(message(e));
        if(e instanceof Error&&['invitation_not_found','scene_version_changed'].includes(e.message)){
          forget(id);writeReceipt(key,'');setId('');setState(undefined);return;
        }
      }
      timer=window.setTimeout(poll,2000);
    }
    void poll();
    return()=>{controller.abort();clearTimeout(timer)};
  },[user,id,done,busy,version]);
  useEffect(()=>{
    if(!state||state.status!=='waiting'&&!state.resume_until)return;
    const end=Date.now()+((state.resume_until??state.expires_at)-state.server_time)*1000;
    const timer=window.setInterval(()=>{
      const left=Math.max(0,Math.ceil((end-Date.now())/1000));
      setRemaining(left);
      if(!left){forget(state.id);clearInterval(timer);refresh(n=>n+1)}
    },1000);
    return()=>clearInterval(timer);
  },[state]);

  async function act(copy?: (code:string)=>Promise<void>){
    if(!user||busy)return;
    const ticket=++generation.current;
    setBusy(true);setError('');
    try{
      if(!copy){
        const data=await runRequest<Invitation>(root+'/'+id,{method:'DELETE'});
        if(ticket===generation.current)receive(data);
        return;
      }
      let code='';
      if(id){
        const data=await runRequest<Invitation>(root+'/'+id);
        if(ticket!==generation.current)return;
        receive(data);
        if(data.status!=='waiting')return;
        code=codes.get(id)?.code||'';
      }else{
        const {code:fresh,...data}=await runRequest<Invitation&{code:string}>(root,{
          method:'POST',body:submission(scene)
        });
        if(ticket!==generation.current||!matches(scene,data)){
          // A different scene was selected while the request was in flight.
          void runRequest(root+'/'+data.id,{method:'DELETE',keepalive:true}).catch(()=>{});
          if(ticket===generation.current)throw Error('scene_version_changed');
          return;
        }
        code=fresh;
        codes.set(data.id,{code,timer:window.setTimeout(()=>forget(data.id),(data.expires_at-data.server_time)*1000)});
        receive(data);setId(data.id);writeReceipt(key,data.id);
      }
      if(code)await copy(code);
    }catch(e){if(ticket===generation.current)setError(message(e))}
    finally{if(ticket===generation.current)setBusy(false)}
  }
  function reset(){
    generation.current++;
    forget(id);writeReceipt(key,'');setId('');setState(undefined);setError('');setBusy(false);
  }
  return {state,error,busy,done,remaining,reset,act,restoring:!!id&&!state,
    canCopy:!id||state?.status==='waiting'&&remaining>0&&codes.has(id),refresh:()=>refresh(n=>n+1)};
}
