import {useEffect, useRef, useState} from 'react';
import {ArrowRight, CopySimple} from '@phosphor-icons/react';
import {loginUrl, useConsoleSession} from '../console-session';
import {PromptPreview, usePromptCopy} from '../agent-prompt-copy';
import type {SceneRelease} from '../world-settings';
import {api} from './api';
import {trialPrompt} from './trial-prompt';

type Assignment={
  scene_id:string;release_id:string;name:string;batch_id:string;batch_name:string;candidate_id:string;
  agent_name:string;agent_version:string;model:string;pending:number;running:number;claim:boolean;
};
type Available={source_release_id:string;published:boolean;available:boolean;claim:boolean;assignments:Assignment[]};
const key=(a:Assignment)=>a.batch_id+'/'+a.candidate_id;
const label=(a:Assignment)=>[a.name,a.batch_name,a.agent_name,a.agent_version,a.model,a.batch_id.slice(0,8)].join(' · ');

export function AssignedTests({release,open,disabled}:{release:SceneRelease;open:()=>void;disabled:boolean}){
  const session=useConsoleSession();
  const [data,show]=useState<Available>();
  const [selected,choose]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState('');
  const request=useRef<AbortController|null>(null);
  const clipboard=usePromptCopy();
  const choices=data?.assignments??[];
  const current=choices.find(a=>key(a)===selected)??(choices.length===1&&!selected?choices[0]:undefined);
  async function load(copy?:Assignment){
    request.current?.abort();
    const {signal}=request.current=new AbortController();
    const write=copy&&clipboard.begin();
    if(!copy)clipboard.clear();
    fail('');setBusy(true);
    try{
      const next=await api<Available>('/evaluations/v1/assignments/'+release.id,undefined,signal);
      if(signal.aborted)return;
      if(next.source_release_id!==release.id||next.assignments.some(a=>a.scene_id!==release.world.id))throw Error('试题与场景版本不一致，请重新发布。');
      show(next);
      if(copy&&write){
        const permitted=next.assignments.find(a=>key(a)===key(copy)&&a.release_id===copy.release_id&&a.claim===copy.claim);
        if(!permitted){
          choose('');fail('领取状态已变化，请核对最新分配。');return;
        }
        await write(trialPrompt(permitted.candidate_id,permitted.batch_id,permitted.claim));
      }
    }catch(e){
      if(!signal.aborted)fail(e instanceof Error?e.message:'无法核对试题分配。');
    }finally{if(!signal.aborted)setBusy(false)}
  }
  useEffect(()=>{
    if(session.authenticated)void load();
    return()=>request.current?.abort();
  },[session.authenticated,release.id]);
  const reason=!data?.published?'当前版本还没有发布试题。请先校题、确认发布，再分配给 MCP 接入版本。':
    !data.claim?'工作区已暂停新试题领取。':!data.available?'该版本已停用或不可用，请重新校题发布。':
    '没有待领取或可恢复的 MCP 轮次。请核对批次分配和凭据有效期。';
  return <div className="mc-test-body">
    <h3>已配置 MCP · 私有试题</h3>
    {session.loading||busy&&!data?<p role="status">正在核对场景版本和分配…</p>:
      !session.authenticated?<><p>请登录管理员账号核对这个版本的试题和批次。不会自动上传本机草稿。</p>
        {session.configured&&<a className="mc-connect-action" href={loginUrl()}>登录后查看分配</a>}</>:
      data&&(!choices.length?<p>{reason}</p>:<>
        <label>试题、批次与接入版本
          <select disabled={busy} value={current?key(current):''} onChange={e=>{choose(e.target.value);clipboard.clear();fail('')}}>
            {!current&&<option value="">选择要测试的组合</option>}
            {choices.map(a=><option key={key(a)} value={key(a)}>{label(a)}</option>)}
          </select>
        </label>
        {current&&<>
          <p>{current.agent_name} · {current.agent_version} · {current.model}<br/>
            {current.claim?'待领取 '+current.pending:'暂停新领取'} · 执行中 {current.running}</p>
          <PromptPreview parts={trialPrompt(current.candidate_id,current.batch_id,current.claim).split('\n')}/>
          <button className="mc-connect-action" type="button" disabled={busy||disabled} onClick={()=>void load(current)}>
            <CopySimple size={17}/>复制领题指令</button>
          {clipboard.feedback}
          <p>仅发给绑定此版本的 Agent。不含凭据或私有验收规则。</p>
        </>}
      </>)}
    {error&&<p role="alert">{error} <button className="mc-connect-link" onClick={()=>void load()}>重试</button></p>}
    <button type="button" className="mc-connect-link" onClick={open}>测试我的 Agent <ArrowRight size={15}/></button>
  </div>;
}
