import {useLayoutEffect, useState} from 'react';
import {ArrowClockwise, ArrowRight, ArrowSquareOut, CheckCircle, Clock, Compass, CopySimple, Cube, DiceFive, LockSimple, Path, Plus, SignIn, StopCircle, WarningCircle} from '@phosphor-icons/react';
import {loginUrl, type useConsoleSession} from './console-session';
import {parameters, prompt, sceneKey, testScene, explorationScene, type QuickScene, type TestScene} from './agent-prompt';
import {mazeLevel,mazeLevels,mazePitch,mazeSize} from './maze-levels';
import {MazeResults} from './maze-results';
import {useConnection, type Progress} from './use-invitation';
import {useReceipts, type Receipt} from './use-agent-receipts';
import type {SceneRelease, SettingsContext} from './world-settings';
import {local, secure, PromptPreview, usePromptCopy} from './agent-prompt-copy';
import {AssignedTests} from './evaluation/assigned-tests';
import {ResumeInvitation} from './agent-resume';

type Session=ReturnType<typeof useConsoleSession>;
export type QuickContext={
  sceneId:string; settings?:SettingsContext; openSettings:()=>void; beforeLogin:()=>void;
  openEvaluation:(release:SceneRelease)=>void;
};
const formatTime=(s:number)=>Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
const reasons:Record<string,string>={
  low_battery:'巡游车电量不足，无法继续探索。',
  maze_exit_not_crossed:'未确认巡游车完整穿过北门。',
  objective_satisfied:'测试目标已达成。',spare_part_exhausted:'备件已经耗尽，主设备未能通过独立复核。',
  maintenance_evidence_incomplete:'维修或独立复核证据不完整。',world_failed:'仿真未能完成目标。',
  action_limit:'动作次数已用完，本轮已结束。',command_confirmation_failed:'未能确认上一条指令的执行结果，已停止本轮以防重复操作。',
  idle_timeout:'等待 Agent 操作超时，本轮已结束，未生成验收结果。',wall_budget_exhausted:'已达到本轮运行时限。',
  tick_budget_exhausted:'已达到本轮仿真步数上限。',budget_exhausted:'已达到测试步数或时间上限。',world_session_lost:'世界服务会话已丢失。',
  session_limit:'世界服务没有空闲名额，请结束其他运行后重试。',cancelled:'这次测试已取消。',
};

function Status({state,access,remove,multiple,recopy}:{
  state:Progress;access:ReturnType<typeof useConnection>;remove:()=>void;multiple:boolean;recopy:React.ReactNode;
}){
  const {remaining,canCopy,pending,invitation}=access;
  const [confirming,confirm]=useState(false);
  const {status,tick,phase,run_id,result,archive_status}=state;
  const waiting=status==='waiting',inactive=status==='expired'||status==='revoked';
  const finished=['completed','failed','timeout','cancelled'].includes(status);
  const passed=status==='completed'&&result?.success===true;
  const paused=status==='running'&&phase==='paused';
  const reason=result?.reason||state.reason;
  const title=waiting?'等待 Agent 领取':status==='expired'?'邀请已过期':status==='revoked'?'邀请已撤销':
    status==='starting'?'Agent 已领取':status==='stopping'?'正在归档':status==='timeout'?'测试超时':
    status==='cancelled'?'测试已取消':paused?'测试已暂停':finished?passed?'验收通过':'验收未通过':'Agent 已接入';
  const detail=waiting?canCopy?'':remaining?'当前页面没有保留邀请码。可以继续等待，或撤销后重新生成。':'正在核对领取状态…':
    inactive?'原提示词已失效，没有启动仿真。':status==='starting'?'正在准备独立世界…':
    paused?'请到「Agent 任务」中恢复运行。':status==='stopping'?'正在保存本次运行与回放。':
    passed&&state.config.maze_mode==='explore'?'本轮独立测试已结束，打开回放可查看终点。当前工作台保持不变。':
    status==='cancelled'?'本轮已结束，Agent 无法继续操作。':finished?reason&&(reasons[reason]||reason):'';
  const visibleLink=run_id&&(status==='running'||finished&&archive_status==='ready');
  const canStop=run_id&&(status==='starting'||status==='running');
  const warn=inactive||waiting||paused||finished&&!passed;
  const Icon=waiting||status==='starting'||status==='stopping'?Clock:warn?WarningCircle:CheckCircle;
  return <div className="mc-test-progress" data-tone={warn?(finished?'bad':'wait'):'ok'}>
    <div className="mc-connect-row">
      <strong role="status"><Icon size={17} weight="fill"/>{title}{(status==='running'||finished)&&' · 第 '+tick+' 步'}</strong>
      {waiting&&<time aria-label="剩余领取时间">{formatTime(remaining)}</time>}
    </div>
    {detail&&<p>{detail}</p>}
    {status==='running'&&!paused&&state.budget&&<>
      <p>{state.agent_stage==='claimed'?'已领取，等待首次观察或操作':state.agent_stage==='observed'?'已观察，等待首次操作':
        state.agent_stage==='reconciling'?'正在核对上次操作，无需重复提交':'正在执行'}</p>
      <p className="mc-test-hint">本轮剩余 {formatTime(state.budget.remaining_seconds)} · {state.budget.remaining_ticks} 步 · {state.budget.remaining_actions} 次动作
        {invitation&&phase==='waiting_for_agent'&&<>。连续 {state.budget.idle_timeout_seconds/60} 分钟没有观察或操作，本轮将结束。</>}
      </p>
    </>}
    {state.maze_score&&<MazeResults score={state.maze_score}/>}
    {finished&&archive_status!=='ready'&&<p>本次回放不可用。</p>}
    <div className="mc-connect-row">
      {visibleLink&&<a target="_blank" rel="noopener noreferrer" href={state.console_path||'/#run='+run_id}>
        {finished?'查看回放':'查看运行'}<ArrowSquareOut size={15}/>
      </a>}
      {waiting&&recopy}
      {waiting&&<button type="button" className="mc-connect-link mc-test-end" disabled={!!pending} onClick={()=>void access.act('revoke')}>撤销邀请</button>}
      {canStop&&!confirming&&<button type="button" className="mc-connect-link mc-test-end" disabled={!!pending}
        onClick={()=>confirm(true)}><StopCircle size={16}/>结束接入</button>}
      {(finished||inactive)&&<button type="button" className="mc-connect-link" onClick={remove}
        title={multiple?'从本页移除，已归档的运行和回放仍保留':undefined}>
        {!multiple&&<ArrowClockwise size={15}/>}{multiple?'移除记录':finished?'再测一次':'准备新邀请'}</button>}
    </div>
    {!confirming&&visibleLink&&state.console_path?.includes('&watch=')&&<p>持有链接的人无需登录即可查看本轮运行和回放。</p>}
    {canStop&&confirming&&<div className="mc-test-confirm">
      <p>结束运行 {run_id.slice(0,8)}？本轮无法再续接，其他接入不受影响。</p>
      <div className="mc-connect-row">
        <button type="button" className="mc-connect-link" autoFocus disabled={!!pending} onClick={()=>confirm(false)}>保留运行</button>
        <button type="button" className="mc-connect-link mc-test-end" disabled={!!pending}
          onClick={()=>void access.act('stop')}>{pending==='stop'?'正在结束…':'确认结束'}</button>
      </div>
    </div>}
    {!confirming&&invitation?.resume_until&&run_id&&remaining>0&&
      <ResumeInvitation invitationId={invitation.id} runId={run_id} remaining={formatTime(remaining)}
        compact={multiple} explore={state.config.maze_mode==='explore'}/>}
    {!confirming&&!invitation&&status==='running'&&recopy}
  </div>;
}

function Login({session,custom}:{session:Session;custom:boolean}){
  if(session.loading)return <p role="status">正在检查登录状态…</p>;
  return session.configured?<a className="mc-connect-action" href={loginUrl()}><SignIn size={17}/>登录后接入</a>:
    <p><LockSimple size={14}/> {session.error||'当前 Console 尚未配置管理员登录。'}{custom?'提交自建场景需要管理员登录。':'已有 MCP 凭据可直接切换。'}</p>;
}

type TestProps={scene:QuickScene;session:Session;disabled:boolean;mcp:boolean};

function Connection({scene,session,disabled,mcp,row,save,remove,multiple}:TestProps&{
  row:Receipt;save:(id:string)=>void;remove:()=>void;multiple:boolean;
}){
  const access=useConnection(scene,row,mcp,session.authenticated,save);
  const {state,pending,canCopy,error}=access;
  const clipboard=usePromptCopy();
  useLayoutEffect(()=>{if(!canCopy)clipboard.clear()},[canCopy]);
  const copy=()=>void access.act('copy',clipboard.begin());
  const copyLabel=pending==='copy'?'正在准备…':mcp?'复制测试提示词':'复制接入提示词';
  const recopy=canCopy&&<button className="mc-connect-link" type="button" disabled={disabled||!!pending} onClick={copy}>
    <CopySimple size={15}/>{!mcp?'再次复制同一邀请':multiple?'再次复制测试提示词':copyLabel}
  </button>;

  if(!row.id){
    const maxTicks=scene.mazeLevel?.invitation_ticks??(scene.id==='garden-maze-v1'&&!scene.custom?2000:1000);
    const requiresLogin=!mcp||scene.custom;
    return <>
      <p>{multiple?'复制后发给另一位 Agent，每份提示词对应独立运行。':mcp?'直接发给已配置本站 3DBox MCP 的 Agent。':
        local?'请发给这台电脑上能发送 HTTP 请求的 Agent。':'请发给能访问本站并发送 HTTP 请求的 Agent。'}</p>
      <PromptPreview parts={prompt(scene,mcp?'mcp':'invite',row.key)}/>
      {requiresLogin&&!secure?<p role="alert">{mcp?'提交自建场景需要 HTTPS 或本机地址。':'签发临时邀请需要 HTTPS 或本机地址。也可使用已配置的 MCP。'}</p>:
        requiresLogin&&!session.authenticated?<Login session={session} custom={scene.custom}/>:
        <button className="mc-connect-action" type="button" disabled={disabled||!!pending} onClick={copy}>
          <CopySimple size={17}/>{copyLabel}
        </button>}
      {error&&<p role="alert">{error}</p>}
      <p className="mc-test-hint">{mcp?<>不含令牌。{scene.snapshot&&'请在 1 小时内启动，只发给可信的 Agent。'}同一身份重发会继续同一轮，通过 Agent 返回的链接查看进度。</>:
        <>限 10 分钟内领取一次，只发给可信的 Agent。最多 {maxTicks.toLocaleString('en-US')} 步或 15 分钟。领取后请在 10 分钟内首次观察或操作，之后空闲 5 分钟会结束。{local&&'远程 Agent 无法通过本机地址接入。'}</>}</p>
    </>;
  }
  const label=row.id.slice(0,8);
  return <div className="mc-test-status" role="group" aria-label={'接入 '+label}>
    <div className="mc-connect-row mc-test-id">
      <span>{mcp?'MCP 请求':'邀请'} <code>{label}</code></span>
      {state?.run_id&&<span>运行 <code>{state.run_id.slice(0,8)}</code></span>}
    </div>
    {state?<Status key={state.run_id} state={state} access={access} remove={remove} multiple={multiple} recopy={recopy}/>:
      !error&&<p role="status">{!mcp?'正在核对邀请状态…':session.authenticated?'等待 Agent 创建运行。':'通过 Agent 返回的链接查看进度。'}</p>}
    {mcp&&!state&&<div className="mc-connect-row">
      {recopy}
      <button type="button" className="mc-connect-link" disabled={!!pending} onClick={remove}
        title="已发出的指令仍可使用，不会停止运行">
        {multiple?'停止跟踪':<><ArrowClockwise size={15}/>再测一次</>}</button>
    </div>}
    {error&&<p role="alert">{error} {!state&&<button type="button" className="mc-connect-link" onClick={access.refresh}>重试</button>}
      {!state&&!mcp&&<button type="button" className="mc-connect-link" onClick={remove}>移除记录</button>}</p>}
    {clipboard.feedback}
  </div>;
}

function Connections({seedPicker,...props}:TestProps&{seedPicker:(locked:boolean)=>React.ReactNode}){
  const {scene,session,mcp}=props;
  const storage=!session.authenticated&&(!mcp||scene.custom)?'':
    mcp?'3dbox:mcp-test:'+JSON.stringify(parameters(scene)):
    '3dbox:invitation:'+JSON.stringify([session.username||'admin',parameters(scene)]);
  const {rows,save,remove,add,preparing,count}=useReceipts(storage);
  return <>
    {seedPicker(!preparing)}
    {count>0&&<div className="mc-connect-row mc-test-list-head">
      <span>接入列表 · {count}</span>
      {preparing?<button className="mc-connect-link" type="button" onClick={()=>remove(rows[0])}>取消新增</button>:
        <button className="mc-connect-link" type="button" onClick={add}><Plus size={16}/>新增接入</button>}
    </div>}
    {rows.map(row=><Connection {...props} key={row.key} row={row} save={id=>save(row,id)}
      remove={()=>remove(row)} multiple={rows.length>1}/>)}
  </>;
}

function SceneTest({scene,ctx,session,chooseNext}:{scene:TestScene;ctx:QuickContext;session:Session;chooseNext?:()=>void}){
  const [mcp,switchMode]=useState(false);
  const [agreed,agree]=useState(false);
  const {template,release,blocked,custom,differences}=scene;
  const garden=!!template&&!blocked&&!custom&&scene.id==='garden-maze-v1';
  const modeKey='3dbox:garden-mode:'+JSON.stringify([scene.seed,scene.physics]);
  const [mazeSeed,setMazeSeed]=useState(()=>{
    if(garden)try{
      const saved=sessionStorage.getItem(modeKey+':seed');
      if(saved&&/^\d+$/.test(saved)&&Number(saved)<=4294967295)return Number(saved);
    }catch{}
    return scene.seed;
  });
  const [explore,setExplore]=useState(()=>{
    try{return garden&&sessionStorage.getItem(modeKey)==='explore'}catch{return false}
  });
  const [difficulty,setDifficulty]=useState(()=>{
    if(garden)try{
      const saved=sessionStorage.getItem(modeKey+':difficulty');
      // A previously selected exploration without a level is a legacy 9×9 run.
      if(saved)return mazeLevel(saved)?.id??'normal';
      if(explore)return 'easy';
    }catch{}
    return 'normal';
  });
  function chooseDifficulty(id:string){
    setDifficulty(id);
    try{sessionStorage.setItem(modeKey+':difficulty',id)}catch{}
  }
  function chooseMode(value:boolean){
    if(value)chooseDifficulty(difficulty);
    setExplore(value);
    try{if(value)sessionStorage.setItem(modeKey,'explore');else sessionStorage.removeItem(modeKey)}catch{}
  }
  function changeSeed(seed:number){
    setMazeSeed(seed);
    try{sessionStorage.setItem(modeKey+':seed',String(seed))}catch{}
  }
  function seedPicker(locked:boolean){
    if(!garden||!explore)return null;
    return <div className="mc-maze-seed">
      <span>种子 {mazeSeed}</span>
      {!locked&&<>
        {mazeSeed!==scene.seed&&<button type="button" className="mc-connect-link" onClick={()=>changeSeed(scene.seed)}>恢复原值</button>}
        <button type="button" className="mc-connect-link" onClick={()=>{
          const seed=crypto.getRandomValues(new Uint32Array(1))[0];
          changeSeed(seed===mazeSeed?(seed+1)>>>0:seed);
        }}><DiceFive size={16}/>换个种子</button>
      </>}
    </div>;
  }
  const needsConsent=scene.next&&!ctx.settings?.current||differences.length>0;
  const disabled=!!ctx.settings?.busy||needsConsent&&!agreed;
  const preset=template?{...scene,template}:undefined;
  const quick=garden&&explore&&preset?explorationScene({...preset,seed:mazeSeed},difficulty):preset;
  return <div className="mc-test">
    <div className="mc-test-scene">
      <div className="mc-connect-row"><span><Cube size={15}/>{scene.next?'下次运行':'当前场景'}</span>
        {chooseNext&&<button type="button" className="mc-connect-link" onClick={chooseNext}>{scene.next?'返回当前场景':'改用下次设置'}</button>}
      </div>
      <h3>{scene.name}</h3>
      {garden&&<div className="mc-maze-modes" role="group" aria-label="迷宫模式">
        <button type="button" aria-pressed={!explore} onClick={()=>chooseMode(false)}><Path size={17}/>六站巡游</button>
        <button type="button" aria-pressed={explore} onClick={()=>chooseMode(true)}><Compass size={17}/>自主探索</button>
      </div>}
      {quick?.mazeLevel&&<div className="mc-maze-levels" role="group" aria-label="探索难度">
        <div><span>探索难度</span><span>{quick.mazeLevel.side**2-1} 个可达格 · 每格 {mazePitch(quick.mazeLevel)} 米</span></div>
        {mazeLevels.map(level=><button key={level.id} type="button" aria-pressed={level.id===difficulty}
          onClick={()=>chooseDifficulty(level.id)}>
          {level.name}<span>{mazeSize(level)}</span>
        </button>)}
      </div>}
      {quick&&!blocked&&<p>{!quick.mazeMode&&<>种子 {scene.seed} · {quick.physics==='rapier'?'Rapier 碰撞':'运动学'} · 从第 0 步开始<br/></>}
        {garden?explore?'Agent 只看附近通道，从南门出发，穿过北门后在门外确认出口。相同难度和种子可复现同一张地图。':'按顺序探访五处地标和北门。小车禁止自动寻路，Agent 逐段控制方向和距离，到站后作业。':'外部指挥 · 设备执行 · 不影响工作台'}
      </p>}
      {garden&&explore&&scene.physics==='rapier'&&<p className="mc-test-hint">本次探索使用运动学，工作台保留 Rapier 设置。</p>}
    </div>
    {blocked?<p role="alert">{blocked}</p>:quick?<>
      {needsConsent&&<div className="mc-test-consent">
        {!!differences.length&&<p>本次测试不保留{differences.join('、')}。</p>}
        {scene.next&&!ctx.settings?.current&&<p>工作台尚未连接世界服务，以上为下次运行设置。</p>}
        <label><input type="checkbox" checked={agreed} onChange={e=>agree(e.target.checked)}/>
          {differences.length?custom?'按初始配置测试':'按标准模板测试':'按下次设置测试'}</label>
      </div>}
      <div className="mc-test-body" key={quick.mazeMode?'explore-'+difficulty+'-'+mazeSeed:'dispatch'}>
        <div className="mc-connect-transport" role="group" aria-label="Agent 接入方式">
          <button type="button" aria-pressed={!mcp} onClick={()=>switchMode(false)}>一次性邀请</button>
          <button type="button" aria-pressed={mcp} onClick={()=>switchMode(true)}>已配置 MCP</button>
        </div>
        {custom&&<p>复制时会将仿真配置提交到本站，工程文件和模型保留在本机。</p>}
        <Connections key={mcp?'mcp':'invite'} mcp={mcp} scene={quick} session={session} disabled={disabled} seedPicker={seedPicker}/>
      </div>
      {release&&<AssignedTests release={release} disabled={disabled} open={()=>ctx.openEvaluation(release)}/>}
    </>:<p role="alert">无法读取这个场景的任务配置，请重新选择场景。</p>}
    {(blocked||!quick||!ctx.settings?.current)&&<button type="button" className="mc-connect-link" onClick={ctx.openSettings}>打开场景设置 <ArrowRight/></button>}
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
