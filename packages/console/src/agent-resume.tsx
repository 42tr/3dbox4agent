import {useLayoutEffect, useRef, useState} from 'react';
import {CopySimple} from '@phosphor-icons/react';
import {resumePrompt} from './agent-prompt';
import {secure, usePromptCopy} from './agent-prompt-copy';
import {runRequest} from './console-session';
import {message} from './use-invitation';

type Replacement={run_id:string;code:string;server_time:number;expires_at:number};

export function ResumeInvitation({invitationId,runId,remaining,explore,compact=false}:{
  invitationId:string;runId:string;remaining?:string;explore?:boolean;compact?:boolean;
}){
  const clipboard=usePromptCopy();
  const pending=useRef<AbortController|null>(null);
  const timer=useRef<number|undefined>(undefined);
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState('');
  useLayoutEffect(()=>()=>{pending.current?.abort();clearTimeout(timer.current)},[]);
  if(!secure)return null;
  async function copy(){
    if(busy)return;
    const controller=pending.current=new AbortController();
    const write=clipboard.begin();
    setBusy(true);fail('');clearTimeout(timer.current);
    try{
      const data=await runRequest<Replacement>('/invitations/'+invitationId+'/resume',{
        method:'POST',body:JSON.stringify({run_id:runId}),signal:controller.signal,
      });
      if(controller.signal.aborted)return;
      if(data.run_id!==runId||!data.code?.startsWith('box_resume_'))throw Error('invitation_inactive');
      timer.current=window.setTimeout(clipboard.clear,(data.expires_at-data.server_time)*1000);
      await write(resumePrompt(runId,data.code,explore));
    }catch(e){
      if(!controller.signal.aborted)fail(e instanceof Error&&['invitation_inactive','run_not_writable'].includes(e.message)
        ?'仅能续接仍在等待 Agent 的运行，请核对当前状态。':message(e));
    }finally{if(!controller.signal.aborted)setBusy(false)}
  }
  return <div className="mc-agent-resume">
    <div className="mc-connect-row">
      <button className="mc-connect-link" type="button" disabled={busy} onClick={()=>void copy()}>
        <CopySimple size={15}/>{busy?'正在准备…':'复制续接提示词'}
      </button>
      {remaining&&<span><time aria-label="距离运行超时">{remaining}</time> 后超时</span>}
    </div>
    {(!compact||clipboard.feedback)&&<p>Agent 中断时可续接本轮。只发送最新一份，领取后旧令牌失效。{!remaining&&'连续 5 分钟没有操作会超时。'}</p>}
    {error&&<p role="alert">{error}</p>}
    {clipboard.feedback}
  </div>;
}
