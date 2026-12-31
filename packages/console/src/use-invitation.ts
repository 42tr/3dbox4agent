import {retryDelay} from './retry-delay';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {randomUUID} from '../../scene-core/src/browser-crypto.js';
import {runRequest} from './console-session';
import {prompt, submission, type QuickScene} from './agent-prompt';
import type {Receipt} from './use-agent-receipts';
import type {MazeScore} from './maze-results';

export type Progress={
  scene_id:string;scene_sha256?:string|null;
  config:{seed:number;physics_mode:string;maze_mode?:'explore';maze_difficulty?:string}; objective:QuickScene['template']['objective'];
  maze_score?:MazeScore;
  agent_stage?:'claimed'|'observed'|'executing'|'reconciling'|'finished';
  budget?:{remaining_ticks:number;remaining_actions:number;remaining_seconds:number;idle_timeout_seconds:number};
  status:'waiting'|'expired'|'revoked'|'starting'|'running'|'stopping'|'completed'|'failed'|'timeout'|'cancelled';
  run_id?:string;console_path?:string;control_epoch?:number;phase?:string;tick?:number;archive_status?:string;reason?:string;
  result?:{success:boolean;reason:string};
};
type Invitation=Progress & {id:string;server_time:number;expires_at:number;resume_until?:number};
type Action='copy'|'revoke'|'stop';
const root='/invitations';
const ended=(state:Progress)=>!['waiting','starting','running','stopping'].includes(state.status);

// Only non-secret receipt IDs survive reloads. The code exists in this page
// until claim, revocation or expiry, including while the side panel is closed.
const codes=new Map<string,{code:string;timer:number}>();
function forget(id:string){
  clearTimeout(codes.get(id)?.timer);
  codes.delete(id);
}
window.addEventListener('pagehide',()=>codes.forEach((_,id)=>forget(id)));

const messages:Record<string,string>={
  invitation_limit:'待领取的邀请过多或本小时已达限额。请撤销不用的邀请，或稍后再试。',
  rate_limited:'操作太频繁，请稍后重试。',
  secure_origin_required:'请通过 HTTPS 或本机地址打开 Console。',
  already_claimed:'Agent 已领取，请核对进度后再决定是否结束接入。',
  control_epoch_conflict:'运行状态已变化，请核对最新进度后重试。',
  invalid_run_view:'无法唯一确定本次运行，请通过 Agent 返回的链接查看。',
  outcome_unknown:'未能确认操作结果，请核对本轮进度后重试。',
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

// MCP request IDs are unique per Agent identity. Never guess which run to
// display or stop if the same prompt was sent to more than one identity.
async function lookup(scene:QuickScene,id:string,mcp:boolean,signal?:AbortSignal){
  if(mcp){
    const data=await runRequest<{run?:Progress;ambiguous?:boolean}>('/prompt-runs/'+id,{signal});
    if(data.ambiguous||data.run&&!matches(scene,data.run))throw Error('invalid_run_view');
    return data.run||undefined;
  }
  const data=await runRequest<Invitation>(root+'/'+id,{signal});
  if(data.id!==id||!matches(scene,data))throw Error('scene_version_changed');
  return data;
}

// Only revoke the unused receipt returned by this issuance. DELETE is
// idempotent and the server refuses to revoke an already claimed invitation.
async function discardUnused(id:string){
  for(let attempt=0;attempt<4;attempt++){
    try{
      await runRequest(root+'/'+id,{method:'DELETE',keepalive:true,signal:AbortSignal.timeout(8000)});
      return;
    }catch(error){
      const {status,retryAfter}=error as {status?:number;retryAfter?:number};
      const transient=error instanceof TypeError||error instanceof DOMException&&error.name==='TimeoutError'
        ||status!==undefined&&[408,429,500,502,503,504].includes(status);
      if(!transient||attempt===3)return;
      await new Promise(resolve=>window.setTimeout(resolve,Math.max(retryAfter||0,retryDelay(500,attempt))));
    }
  }
}

async function stage(scene:QuickScene,id:string){
  const response=await runRequest<{scene_id:string;scene_sha256:string;request_id:string}>('/prompt-runs/'+id,{
    method:'POST',body:submission(scene)
  });
  if(response.scene_id!==scene.id||response.scene_sha256!==scene.snapshot?.digest||response.request_id!==id){
    throw Error('scene_version_changed');
  }
}

export function useConnection(scene:QuickScene,row:Receipt,mcp:boolean,authenticated:boolean,save:(id:string)=>void){
  const {id}=row;
  const [state,setState]=useState<Progress|Invitation>();
  const [readError,setReadError]=useState('');
  const [actionError,setActionError]=useState('');
  const [remaining,setRemaining]=useState(0);
  const [pending,setPending]=useState<Action>();
  const [version,refresh]=useState(0);
  const generation=useRef(0);
  const cancellation=useRef<{control_epoch:number;request_id:string}|null>(null);
  const done=!!state&&ended(state);
  const invitation=state&&'id' in state?state:undefined;
  useLayoutEffect(()=>()=>{generation.current++},[]);

  function receive(data?:Progress|Invitation){
    if(data&&'id' in data){
      if(data.status!=='waiting')forget(data.id);
      setRemaining(Math.max(0,(data.resume_until??data.expires_at)-data.server_time));
    }
    setReadError('');
    if(data&&(ended(data)||data.status==='stopping'))setActionError('');
    setState(data);
  }
  useEffect(()=>{
    if(!authenticated||!id||done||pending)return;
    const controller=new AbortController();
    const ticket=generation.current;
    let timer:number,failures=0;
    async function poll(){
      try{
        const current=await lookup(scene,id,mcp,controller.signal);
        if(controller.signal.aborted||ticket!==generation.current)return;
        failures=0;
        receive(current);
        if(current&&ended(current))return;
      }catch(e){
        if(controller.signal.aborted||ticket!==generation.current)return;
        failures++;
        setReadError(message(e));
        if(e instanceof Error&&['invitation_not_found','scene_version_changed','invalid_run_view'].includes(e.message)){
          if(!mcp)forget(id);
          setState(undefined);
          return;
        }
      }
      timer=window.setTimeout(poll,retryDelay(mcp?2500:2000,failures));
    }
    void poll();
    return()=>{controller.abort();clearTimeout(timer)};
  },[authenticated,id,done,pending,version]);
  useEffect(()=>{
    if(!invitation||invitation.status!=='waiting'&&!invitation.resume_until)return;
    const end=Date.now()+((invitation.resume_until??invitation.expires_at)-invitation.server_time)*1000;
    const timer=window.setInterval(()=>{
      const left=Math.max(0,Math.ceil((end-Date.now())/1000));
      setRemaining(left);
      if(!left){forget(invitation.id);clearInterval(timer);refresh(n=>n+1)}
    },1000);
    return()=>clearInterval(timer);
  },[invitation]);

  async function stop(run:Progress,ticket:number){
    // Recheck the target after confirmation. A second MCP identity might
    // have used this prompt or an operator may have paused the run.
    const current=await lookup(scene,id,mcp);
    if(!current?.run_id||current.run_id!==run.run_id)throw Error('invalid_run_view');
    if(ticket===generation.current)receive(current);
    if(current.status!=='starting'&&current.status!=='running')return;
    const epoch=current.control_epoch;
    if(!epoch||epoch!==run.control_epoch)throw Error('control_epoch_conflict');
    // Retrying an uncertain response must reuse the same request ID.
    if(cancellation.current?.control_epoch!==epoch){
      cancellation.current={control_epoch:epoch,request_id:randomUUID()};
    }
    const result=await runRequest<Progress>('/runs/'+current.run_id+'/commands/cancel_run',{
      method:'POST',body:JSON.stringify(cancellation.current)
    });
    if(result.run_id!==current.run_id)throw Error('outcome_unknown');
    if(ticket===generation.current&&result.status==='stopping'){
      receive({...current,status:result.status,phase:result.phase,resume_until:undefined});
    }
  }

  async function act(action:Action,copy?:(text:string)=>Promise<void>){
    const publicPrompt=action==='copy'&&mcp&&!scene.snapshot;
    if(pending||!authenticated&&!publicPrompt)return;
    const ticket=++generation.current;
    setPending(action);setActionError('');
    try{
      if(action==='stop'){
        if(state?.run_id)await stop(state,ticket);
        return;
      }
      if(action==='revoke'){
        const data=await runRequest<Invitation>(root+'/'+id,{method:'DELETE'});
        if(ticket===generation.current&&data.id===id)receive(data);
        return;
      }
      if(mcp){
        if(scene.snapshot)await stage(scene,row.key);
        if(ticket!==generation.current)return;
        if(!id)save(row.key);
        await copy?.(prompt(scene,'mcp',row.key).join('\n\n'));
        return;
      }
      let code='';
      if(id){
        const data=await lookup(scene,id,false);
        if(ticket!==generation.current)return;
        receive(data);
        if(data?.status!=='waiting')return;
        code=codes.get(id)?.code||'';
      }else{
        const {code:fresh,...data}=await runRequest<Invitation&{code:string}>(root,{
          method:'POST',body:submission(scene)
        });
        if(ticket!==generation.current||!matches(scene,data)){
          // The panel closed or the selected scene changed during issuance.
          if(data.id)void discardUnused(data.id);
          if(ticket===generation.current)throw Error('scene_version_changed');
          return;
        }
        code=fresh;
        codes.set(data.id,{code,timer:window.setTimeout(()=>forget(data.id),(data.expires_at-data.server_time)*1000)});
        receive(data);save(data.id);
      }
      if(code)await copy?.(prompt(scene,'invite','',code).join('\n\n'));
    }catch(e){if(ticket===generation.current)setActionError(message(e))}
    finally{
      if(ticket===generation.current){
        setPending(undefined);
        refresh(n=>n+1);
      }
    }
  }
  return {state,invitation,error:readError||actionError,pending,remaining,act,
    canCopy:!id||(mcp?!state||state.status==='running':state?.status==='waiting'&&remaining>0&&codes.has(id)),
    refresh:()=>refresh(n=>n+1)};
}
