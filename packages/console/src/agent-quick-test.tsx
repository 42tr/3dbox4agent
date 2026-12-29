import {useLayoutEffect, useState} from 'react';
import {ArrowClockwise, ArrowRight, ArrowSquareOut, CheckCircle, Clock, CopySimple, Cube, LockSimple, SignIn, WarningCircle} from '@phosphor-icons/react';
import {randomUUID} from '../../scene-core/src/browser-crypto.js';
import {loginUrl, type useConsoleSession} from './console-session';
import {prompt, parameters, sceneKey, testScene, type Park, type TestScene} from './agent-prompt';
import {readReceipt, useInvitation, usePromptRun, writeReceipt, type Progress} from './use-invitation';
import type {SceneRelease, SettingsContext} from './world-settings';
import {PromptPreview, usePromptCopy} from './agent-prompt-copy';
import {AssignedTests} from './evaluation/assigned-tests';

type Session=ReturnType<typeof useConsoleSession>;
export type QuickContext={
  sceneId:string; settings?:SettingsContext; openSettings:()=>void; beforeLogin:()=>void;
  openEvaluation:(release:SceneRelease)=>void; openEditor:()=>void;
};
const local=/^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname);
const secure=location.protocol==='https:'||local&&location.protocol==='http:';
const formatTime=(s:number)=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
const reasons:Record<string,string>={
  objective_satisfied:'测试目标已达成。',spare_part_exhausted:'备件已经耗尽，主设备未能通过独立复核。',
  maintenance_evidence_incomplete:'维修或独立复核证据不完整。',world_failed:'仿真未能完成目标。',
  idle_timeout:'Agent 超过 5 分钟没有操作。',wall_budget_exhausted:'已达到本轮运行时限。',
  tick_budget_exhausted:'已达到本轮仿真步数上限。',budget_exhausted:'已达到测试步数或时间上限。',world_session_lost:'世界服务会话已丢失。',
  session_limit:'世界服务没有空闲名额，请结束其他运行后重试。',cancelled:'这次测试已取消。',
};

function Status({state,remaining=0,reset,revoke,busy,canCopy}:{
  state:Progress;remaining?:number;reset:()=>void;revoke?:()=>void;busy?:boolean;canCopy?:boolean;
}){
  const {status,tick,phase,run_id,result,archive_status}=state;
  const waiting=status==='waiting',inactive=status==='expired'||status==='revoked';
  const finished=['completed','failed','timeout','cancelled'].includes(status);
  const passed=status==='completed'&&result?.success===true;
  const paused=status==='running'&&phase==='paused';
  const reason=result?.reason||state.reason;
  const title=waiting?'等待 Agent 领取':status==='expired'?'邀请已过期':status==='revoked'?'邀请已撤销':
    status==='starting'?'Agent 已领取':status==='stopping'?'正在归档':status==='timeout'?'测试超时':
    status==='cancelled'?'测试已取消':paused?'测试已暂停':finished?passed?'验收通过':'验收未通过':'Agent 已接入';
  const detail=waiting?canCopy?'领取后才会创建独立运行。':remaining?'当前页面没有保留邀请码。可以继续等待，或撤销后重新生成。':'正在核对领取状态…':
    inactive?'原提示词已失效，没有启动仿真。':status==='starting'?'正在准备独立世界…':
    paused?'请到「Agent 任务」中恢复运行。':status==='stopping'?'正在保存本次运行与回放。':
    finished?reason&&(reasons[reason]||reason):'在新标签页观察本轮仿真，当前工作台保持不变。';
  const visibleLink=run_id&&(status==='running'||finished&&archive_status==='ready');
  const warn=inactive||waiting||paused||finished&&!passed;
  const Icon=waiting||status==='starting'||status==='stopping'?Clock:warn?WarningCircle:CheckCircle;
  return <div className="mc-test-status" data-tone={warn?(finished?'bad':'wait'):'ok'}>
    <div className="mc-connect-row">
      <strong role="status"><Icon size={17} weight="fill"/>{title}{(status==='running'||finished)&&' · 第 '+tick+' 步'}</strong>
      {waiting&&<time aria-label="剩余领取时间">{formatTime(remaining)}</time>}
    </div>
    {detail&&<p>{detail}</p>}
    {finished&&archive_status!=='ready'&&<p>本次回放不可用。</p>}
    <div className="mc-connect-row">
      {visibleLink&&<a target="_blank" rel="noopener noreferrer" href={'/#run='+run_id}>
        {finished?'查看回放':'查看运行'}<ArrowSquareOut size={15}/>
      </a>}
      {waiting&&<button type="button" className="mc-connect-link" disabled={busy} onClick={revoke}>撤销邀请</button>}
      {(finished||inactive)&&<button type="button" className="mc-connect-link" onClick={reset}><ArrowClockwise size={15}/>{finished?'再测一次':'准备新邀请'}</button>}
    </div>
  </div>;
}

function Login({session}:{session:Session}){
  if(session.loading)return <p role="status">正在检查登录状态…</p>;
  return session.configured?<a className="mc-connect-action" href={loginUrl()}><SignIn size={17}/>登录后接入</a>:
    <p><LockSimple size={14}/> {session.error||'当前 Console 尚未配置管理员登录。'}已有 MCP 凭据可直接切换。</p>;
}

function InviteTest({scene,session,disabled}:{scene:Park;session:Session;disabled:boolean}){
  const invite=useInvitation(scene,session.authenticated?session.username||'admin':undefined);
  const {state,canCopy,busy}=invite;
  const clipboard=usePromptCopy();
  const waiting=state?.status==='waiting';
  useLayoutEffect(()=>{if(!canCopy)clipboard.clear()},[canCopy]);
  return <>
    {state&&<Status {...invite} state={state} revoke={()=>{clipboard.clear();void invite.act()}}/>}
    {invite.restoring&&!invite.error&&<p role="status">正在核对邀请状态…</p>}
    {invite.error&&<p role="alert">{invite.error} {invite.restoring&&<button className="mc-connect-link" onClick={invite.refresh}>重试</button>}</p>}
    {canCopy&&<>
      {!waiting&&<p>{local?'请发给这台电脑上能发送 HTTP 请求的 Agent。':'请发给能访问本站并发送 HTTP 请求的 Agent。'}</p>}
      <PromptPreview parts={prompt(scene,'invite','')}/>
      {!secure?<p role="alert">签发临时邀请需要 HTTPS 或本机地址。也可使用已配置的 MCP。</p>:
        !session.authenticated?<Login session={session}/>:
        <button className="mc-connect-action" type="button" disabled={disabled||busy}
          onClick={()=>void invite.act(code=>clipboard.copy(prompt(scene,'invite','',code).join('\n\n')))}>
          <CopySimple size={17}/>{busy?'正在准备…':waiting?'再次复制同一邀请':'复制接入提示词'}
        </button>}
      {clipboard.feedback}
      <p className="mc-test-hint">限 5 分钟内领取一次，只发给可信的 Agent。最多 1,000 步或 15 分钟。{local&&'远程 Agent 无法通过本机地址接入。'}</p>
    </>}
  </>;
}

function McpTest({scene,disabled,track}:{scene:Park;disabled:boolean;track:boolean}){
  const key='3dbox:mcp-test:'+JSON.stringify(parameters(scene));
  const [requestId,update]=useState(()=>readReceipt(key)||randomUUID());
  const [sent,mark]=useState(()=>!!readReceipt(key));
  const clipboard=usePromptCopy();
  const parts=prompt(scene,'mcp',requestId);
  const view=usePromptRun(scene,sent&&track?requestId:'');
  function reset(){
    clipboard.clear();writeReceipt(key,'');update(randomUUID());mark(false);
  }
  return <>
    {view?.run?<Status state={view.run} reset={reset}/>:<p>{view?.notice||
      (sent&&track?'等待 Agent 创建运行。':'直接发给已配置本站 3DBox MCP 的 Agent。')}</p>}
    <PromptPreview parts={parts}/>
    <button className="mc-connect-action" type="button" disabled={disabled} onClick={()=>{
      writeReceipt(key,requestId);mark(true);void clipboard.copy(parts.join('\n\n'));
    }}><CopySimple size={17}/>复制测试提示词</button>
    {clipboard.feedback}
    <p className="mc-test-hint">不含令牌。同一身份重发会继续同一轮，通过 Agent 返回的链接查看进度。</p>
    {sent&&!view?.run&&<button type="button" className="mc-connect-link" onClick={reset}>
      <ArrowClockwise size={15}/>再测一次</button>}
  </>;
}

function SceneTest({scene,ctx,session,chooseNext}:{scene:TestScene;ctx:QuickContext;session:Session;chooseNext?:()=>void}){
  const [mcp,switchMode]=useState(false);
  const [agreed,agree]=useState(false);
  const {template,release,blocked,custom,differences}=scene;
  const needsConsent=scene.next&&!ctx.settings?.current||differences.length>0;
  const disabled=!!ctx.settings?.busy||needsConsent&&!agreed;
  const park=template?{...scene,template}:undefined;
  return <div className="mc-test">
    <div className="mc-test-scene">
      <div className="mc-connect-row"><span><Cube size={15}/>{scene.next?'下次运行':'当前场景'}</span>
        {chooseNext&&<button type="button" className="mc-connect-link" onClick={chooseNext}>{scene.next?'返回当前场景':'改用下次设置'}</button>}
      </div>
      <h3>{scene.name}</h3>
      {park&&!blocked?<p>种子 {scene.seed} · {scene.physics==='rapier'?'Rapier 碰撞':'运动学'} · 从第 0 步开始<br/>外部指挥 · 设备执行 · 不影响工作台</p>:
        release?<p>场景版本 {release.id.slice(0,10)} · 使用试题指定的种子和预算</p>:null}
    </div>
    {blocked?<p role="alert">{blocked}</p>:park||release?<>
      {needsConsent&&<div className="mc-test-consent">
        {!!differences.length&&<p>本次测试不保留{differences.join('、')}。</p>}
        {scene.next&&!ctx.settings?.current&&<p>工作台尚未连接世界服务，以上为下次运行设置。</p>}
        <label><input type="checkbox" checked={agreed} onChange={e=>agree(e.target.checked)}/>
          {differences.length?release?'按已发布版本测试':'按标准模板测试':'按下次设置测试'}</label>
      </div>}
      {park?<div className="mc-test-body">
        <div className="mc-connect-transport" role="group" aria-label="Agent 接入方式">
          <button type="button" aria-pressed={!mcp} onClick={()=>switchMode(false)}>一次性邀请</button>
          <button type="button" aria-pressed={mcp} onClick={()=>switchMode(true)}>已配置 MCP</button>
        </div>
        {mcp?<McpTest scene={park} disabled={disabled} track={session.authenticated}/>:<InviteTest scene={park} session={session} disabled={disabled}/>}
      </div>:release&&<AssignedTests release={release} disabled={disabled} open={()=>ctx.openEvaluation(release)}/>}
    </>:custom?<><h3>先为这个场景出一道题</h3><p>当前场景没有可核对的固定版本。请在场景编辑器里打开原工程，选择「测试我的 Agent」，校题、发布并分配。</p>
      <button type="button" className="mc-connect-link" onClick={ctx.openEditor}>打开场景编辑器 <ArrowRight/></button></>:
      <><h3>暂不支持直接测试</h3><p>「{scene.name}」暂未开放任务级接入。可在场景设置中选择「现代工业园区」或「园区双工单争用」。</p></>}
    {(blocked||!park&&!custom)&&<button type="button" className="mc-connect-link" onClick={ctx.openSettings}>打开场景设置 <ArrowRight/></button>}
  </div>;
}

export function QuickTest({ctx,session}:{ctx:QuickContext;session:Session}){
  const [next,select]=useState(false);
  const c=ctx.settings;
  if(!c)return <p role="status">正在读取工作台场景…</p>;
  const current=testScene(ctx.sceneId,c,false);
  const draft=testScene(ctx.sceneId,c,true);
  const different=!!c.current&&!current.blocked&&sceneKey(current)!==sceneKey(draft);
  const scene=different&&next?draft:current;
  return <>
    {different&&<p className="mc-test-next">{next?'已应用':'下次运行（未应用）'} · {next?current.name:draft.name} · 种子 {next?current.seed:Number.isFinite(draft.seed)?draft.seed:'待修正'}</p>}
    <SceneTest key={JSON.stringify([sceneKey(scene),scene.next,session.authenticated,session.username])}
      ctx={ctx} scene={scene} session={session} chooseNext={different?()=>select(!next):undefined}/>
  </>;
}
