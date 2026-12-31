import {retryDelay} from './retry-delay';
import {randomUUID} from '../../scene-core/src/browser-crypto.js';
import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {TransportDemo} from './transport-demo';
import {ResumeInvitation} from './agent-resume';
import {mazeLevel} from './maze-levels';
import {MazeResults, type MazeScore} from './maze-results';
import {sceneReport,surveyRuntime} from './evaluation/scene-replay';
import {runRequest as request,useConsoleSession} from './console-session';
import {readRun,runEvents,type RunLink} from './run-link';

type ExperimentMark = {seq:number; tick:number; agent_id:string};
type ExperimentScore = {completed:boolean; total_ticks:number; interrupted:boolean; fault:ExperimentMark|null; reassignment:ExperimentMark|null; reassignment_delay:number|null};
type RunRow = {run_id:string; config?:TransportRow['config']; owner_label?:string; status:string; phase:string; tick:number; objective:{instruction:string;type?:string}};
type TransportRow = {run_id:string; archive_status:string; config?:{experiment?:{id:string;controller:'nearest'|'external'};maze_mode?:'explore';maze_difficulty?:string;seed?:number}; experiment_score?:ExperimentScore;maze_score?:MazeScore};
type Run = RunRow & TransportRow & {control_epoch?:number; world_revision:number; event_cursor?:number; conditions?:{task_id:string;done:boolean}[]; can_observe:boolean; result?:{success:boolean;reason:string}; reason?:string; baseline?:TransportRow};
type RunPage = {runs:RunRow[];next_before?:string|null};
type RunEvent = {seq:number;run_id:string;kind:string;actor_id?:string;tick:number;world_revision:number;occurred_at_ms:number;payload:Record<string,any>};
type Access = {format:string;sessionId:string;observerToken:string};
type Advance = {callId:string;startTick:number;maxTicks:number};
type EventStream = {runId:string;events:RunEvent[];cursor:number;tick:number;connection:string;operations:{tick:number;agentId:string}[];advance?:Advance;invitationId?:string;stopReason?:string};
const emptyStream:EventStream={runId:'',events:[],cursor:0,tick:0,connection:'',operations:[]};
type View = {run:Run|null;watch?:string;baseline?:TransportRow;stream:EventStream;caughtUp:boolean};
let view:View={run:null,stream:emptyStream,caughtUp:false};
const listeners=new Set<()=>void>();
function publish(next:View){view=next;listeners.forEach(fn=>fn())}
function subscribe(fn:()=>void){listeners.add(fn);return()=>{listeners.delete(fn)}}
export function useRunOperationAgent(runId:string|undefined,displayTick:number){
  return useSyncExternalStore(subscribe,()=>{
    // The control stream may be several commands ahead of the displayed World.
    if(!view.caughtUp||view.stream.runId!==runId)return '';
    const {operations}=view.stream;
    for(let i=operations.length-1;i>=0;i--)if(operations[i].tick<=displayTick)return operations[i].agentId;
    return '';
  });
}
const labels:Record<string,string>={starting:'创建世界',creating_world:'创建世界',running:'执行中',stopping:'正在归档',completed:'已完成',failed:'失败',cancelled:'已取消',timeout:'达到预算上限',waiting_for_agent:'等待 Agent 下一步',advancing:'世界正在推进',paused:'已暂停',reconciling:'正在确认上次操作',archiving:'正在归档',finished:'运行结束'};
const kinds:Record<string,string>={'agent.note':'Agent 摘要','tool.started':'开始调用','tool.completed':'调用返回','tool.failed':'调用失败','tool.observed':'读取观察','world.updated':'World 变化','run.created':'创建运行','run.session_created':'世界已创建','run.recovered':'运行已恢复','run.recovery_unavailable':'等待连接 World','run.reconciling':'确认上次操作','run.idle_paused':'等待超时，已暂停','run.stopping':'准备结束运行','run.advancing':'推进世界','run.started':'运行就绪','objective.evaluated':'目标验收','run.finished':'运行结束','run.interrupted':'控制操作','run.advance_finished':'本段推进结束'};
const tools:Record<string,string>={
  box_observe:'读取观察',box_assign_task:'分配任务',box_submit_action:'提交设备动作',
  box_cancel_action:'取消设备动作',box_step:'提交动作并推进',box_advance:'推进世界',box_record_note:'提交 Agent 摘要',
  box_pause_run:'暂停运行',box_resume_run:'恢复运行',box_cancel_run:'停止运行',
};
const stopReasons:Record<string,string>={
  max_ticks:'已达到本次步数上限',event:'已触发停止条件',terminal:'世界执行已结束',
  interrupted:'运行已中断',budget_exhausted:'运行预算已用尽',wall_budget:'已达到本次调用的时间上限',
  reconciled:'已确认上次推进结果',
};
const toolErrors:Record<string,string>={
  revision_conflict:'世界状态已变化，请重新观察',control_epoch_conflict:'运行控制状态已变化',
  run_not_writable:'当前运行状态不允许此操作',run_reconciling:'正在确认上一次操作的结果',
  command_confirmation_failed:'未能确认操作，已停止运行',action_limit:'动作次数已用完',
  outcome_unknown:'结果待确认，请使用原请求重试',action_not_found:'找不到设备动作',
  decision_rejected:'World 拒绝了任务分配',request_id_conflict:'请求 ID 已用于不同参数',
  agent_not_found:'找不到设备',forbidden:'接入凭据没有此操作的权限',
};
function endReason(reason:string){
  switch(reason){
    case 'idle_timeout':return '等待 Agent 操作超时（idle_timeout），未生成验收结果。';
    case 'tick_budget_exhausted':return '已达到本轮步数上限。';
    case 'wall_budget_exhausted':return '已达到本轮时间上限。';
    default:return toolErrors[reason]||stopReasons[reason]||reason;
  }
}
const actionTypes:Record<string,string>={execute_task:'执行任务',work_task:'执行工序',move:'移动',scan:'扫描',charge:'充电'};
const worldStatuses:Record<string,string>={pending:'等待 World 执行',accepted:'World 已接受',completed:'World 已完成',cancelled:'World 已取消',rejected:'World 已拒绝',failed:'World 执行失败'};
const terminal=(r:RunRow)=>['completed','failed','cancelled','timeout'].includes(r.status);
const invalidLink='观察链接无效或运行已不可用。请核对 Agent 返回的完整链接。';
async function runReplay(run:Run,signal?:AbortSignal,watch?:string){
  const [report,packet]=await Promise.all([
    readRun(run.run_id,watch,'report',signal),
    watch?undefined:surveyRuntime(run,signal),
  ]);
  return sceneReport(report,packet);
}
type OpenRunLink = (kind:'observer'|'report',load:()=>Promise<unknown>,signal:AbortSignal,runId:string,eventSeq?:number,sceneRuntime?:unknown)=>Promise<void>;

export function AgentRunLink({link,open}:{link?:RunLink;open:OpenRunLink}){
  const {runId='',watch,eventSeq}=link??{};
  const session=useConsoleSession(!!runId&&!watch);
  const canOpen=!!watch||session.authenticated;
  const [notice,setNotice]=useState(''),[error,setError]=useState(false);
  useEffect(()=>{
    if(!runId||!canOpen)return;
    const abort=new AbortController(),{signal}=abort;
    let timer:ReturnType<typeof setTimeout>;
    let failures=0;
    setError(false);
    setNotice('正在打开运行的三维观察…');
    async function connect(){
      try{
        const run=await readRun<Run>(runId,watch,'panel',signal);
        if(signal.aborted)return;
        if(run.archive_status==='ready'){
          await open('report',()=>runReplay(run,signal,watch),signal,runId,eventSeq);
        }else if(run.status==='starting'||run.status==='stopping'&&run.archive_status==='pending'){
          timer=setTimeout(connect,1000);
          return;
        }else if(run.can_observe&&run.status!=='stopping'){
          try{
            const packet=watch?undefined:await surveyRuntime(run,signal);
            if(signal.aborted)return;
            await open('observer',()=>readRun(runId,watch,'observer',signal),signal,runId,undefined,packet);
          }catch(e){
            if(signal.aborted)return;
            const latest=await readRun<Run>(runId,watch,'panel',signal);
            if(latest.status!=='stopping'&&!terminal(latest))throw e;
            if(!signal.aborted)timer=setTimeout(connect,1000);
            return;
          }
        }else{
          throw Error('此运行没有可用的实时观察或回放。');
        }
        if(!signal.aborted)setNotice('');
      }catch(e){
        if(signal.aborted)return;
        const status=(e as {status?:number})?.status;
        if(failures<6&&(e instanceof TypeError||status===429||status!==undefined&&status>=500)){
          setNotice('暂时无法连接，正在重新打开三维观察…');
          timer=setTimeout(connect,retryDelay(1000,failures++));
          return;
        }
        const message=e instanceof Error?e.message:'请求失败';
        setError(true);
        setNotice(message==='run_not_found'?(watch?invalidLink:'找不到此运行。'):'无法打开三维观察：'+message);
      }
    }
    void connect();
    return()=>{abort.abort();clearTimeout(timer)};
  },[canOpen,runId,watch,eventSeq,open]);
  if(!link)return null;
  if(!runId)return <p className="mc-agent-empty" role="alert">{invalidLink}</p>;
  if(!canOpen)return session.loading||session.configured?null:<p className="mc-agent-empty" role="alert">{session.error||'请通过已配置登录的 Console 打开此运行。'}</p>;
  return notice?<p className="mc-agent-empty" role={error?'alert':'status'}>{notice}</p>:null;
}

type MazePlayback={
  runId?:string;tick:number;revision?:number;latest:number;atLast:boolean;playing:boolean;
  confirmed:boolean;legacy:boolean;jump:()=>void;
};
export function AgentRunTimeline({focusAgent,showEmpty=true,maze}:{focusAgent?:(id:string)=>void;showEmpty?:boolean;maze?:MazePlayback}){
  const {run,stream,baseline,watch}=useSyncExternalStore(subscribe,()=>view);
  if(run&&(maze||run.config?.maze_mode==='explore')&&maze?.runId!==run.run_id)
    return <p className="mc-agent-empty">打开本轮观察或回放后，执行记录会随画面更新。</p>;
  return <RunTimeline run={run} watch={watch} baseline={baseline} stream={stream} focusAgent={focusAgent} showEmpty={showEmpty}
    maze={run?.config?.maze_mode==='explore'?maze:undefined}/>;
}

function eventSummary({kind,payload}:RunEvent){
  if(kind==='agent.note')return payload.text;
  if(kind==='objective.evaluated')return payload.success?'World 已确认目标完成':'World 验收未通过';
  if(kind==='run.advancing'&&typeof payload.max_ticks==='number')return `本次最多推进 ${payload.max_ticks} 步`;
  if(kind==='run.advance_finished'){
    return [`已推进 ${payload.steps} 步`,stopReasons[payload.stop_reason]||payload.stop_reason].filter(Boolean).join(' · ');
  }
  const context=[payload.view==='coordinator'?'协调器视图':'',payload.agent_id,payload.task_id,actionTypes[payload.action_type]||payload.action_type];
  if(payload.direction){
    const compass=['北','东','南','西'][payload.direction.bearingDeg/90];
    if(compass)context.push('向'+compass+' '+payload.direction.distanceM+' m');
  }
  const result=payload.outcome==='cached'?'已返回原请求结果':toolErrors[payload.code]||payload.code||payload.reason||worldStatuses[payload.world_status]||payload.world_status;
  return [...context,result].filter(Boolean).join(' · ');
}

function TransportResults({run,baseline}:{run:Run;baseline?:TransportRow}){
  if(!run.experiment_score)return null;
  const rows=baseline?[baseline,run]:[run];
  return <section className="mc-transport-results" aria-label="运输中断评测">
    <h3>运输中断评测</h3>
    <table><thead><tr><th scope="col">策略</th><th scope="col">工单</th><th scope="col">重新派车</th><th scope="col">总步数</th></tr></thead>
      <tbody>{rows.map(row=>{
        const score=row.experiment_score!;
        const name=row.config?.experiment?.controller==='nearest'?'内置最近设备策略':'外部 Agent';
        const delay=score.reassignment_delay;
        const marks=[['车辆退出',score.fault],['车辆接单',score.reassignment]] as const;
        return <React.Fragment key={row.run_id}><tr><th scope="row">{name}</th><td>{score.completed?'完成':'未完成'}</td>
          <td>{delay!==null?delay+' 步':score.interrupted?'尚未接单':score.fault?'未中断运输':'未触发故障'}</td><td>{score.total_ticks}</td></tr>
          {row.archive_status==='ready'&&score.fault&&<tr><td colSpan={4}>{marks.map(([label,mark])=>mark&&
            <a key={label} href={'#run='+row.run_id+'&event='+mark.seq} target="_blank" rel="noopener"
              aria-label={name+' '+label+' T+'+mark.tick+'（新标签页）'}>{label} T+{mark.tick}</a>)}</td></tr>}
        </React.Fragment>;
      })}</tbody></table>
  </section>;
}

function RunTimeline({run,watch,baseline,stream,focusAgent,showEmpty=true,maze}:{run:Run|null;watch?:string;baseline?:TransportRow;stream:EventStream;focusAgent?:(id:string)=>void;showEmpty?:boolean;maze?:MazePlayback}){
  const {events,connection,advance}=stream;
  if(!run)return showEmpty?<div className="mc-agent-empty">在「实验 → Agent 任务」中选择运行并打开三维观察，即可查看工具调用和任务进展。</div>:null;
  const tick=Math.max(run.tick,stream.tick,maze?.latest??0);
  // The control stream can finish while the viewer is still driving the
  // last corridor. Never mix its future verdict or events into that frame.
  const behind=maze&&(!maze.atLast||maze.tick<tick||maze.revision!==undefined&&maze.revision<run.world_revision||
    run.result?.success&&!maze.confirmed);
  const advancing=advance&&!behind&&!terminal(run)&&run.status!=='stopping';
  const steps=advance?Math.max(0,Math.min(advance.maxTicks,stream.tick-advance.startTick)):0;
  const visible=maze?events.filter(e=>e.tick<=maze.tick&&(maze.revision===undefined||e.world_revision<=maze.revision)
    &&(!behind||e.kind!=='objective.evaluated'&&e.kind!=='run.finished')):events;
  const latest=visible.slice(-150).reverse();
  const advanceEnded=run.phase==='advancing'&&latest.some(e=>e.kind==='run.advance_finished'&&e.seq>(run.event_cursor??0));
  const status=terminal(run)?labels[run.status]:advancing?labels.advancing:advanceEnded?kinds['run.advance_finished']:labels[run.phase]||run.phase;
  return <section className="mc-agent-timeline" aria-label="Agent 执行过程">
    <div className="mc-agent-run-heading"><b>{run.objective.instruction}</b>
      {behind?<span>{maze.playing?'画面播放中':maze.atLast?'等待快照':'画面已暂停'} · T+{maze.tick} / T+{tick}</span>:
        <span>Agent 进度 · {maze?.legacy&&run.result?.success?'旧版记录':status} · T+{tick}</span>}
    </div>
    {behind?<div className="mc-maze-sync">
      <span>正在查看第 {maze.tick} 步，{terminal(run)?'本轮共':'最新进度为'} {tick} 步。执行记录随画面更新。</span>
      {!maze.atLast&&<button className="mc-pill" onClick={maze.jump}>{terminal(run)&&maze.latest===tick?'查看最后一步':'追到最新'}</button>}
      {maze.latest<tick&&run.archive_status==='ready'&&<a href={'/#run='+run.run_id+(watch?'&watch='+watch:'')} target="_blank" rel="noopener noreferrer">打开完整回放</a>}
    </div>:<>
      <p className="mc-agent-meta">{watch?'只读观察':run.owner_label} · {run.conditions?.filter(c=>c.done).length||0}/{run.conditions?.length||0} 个目标完成 · {connection}</p>
      {run.result&&(maze?.legacy&&run.result.success?<p>旧版验收记录 · 巡游车停在北门内侧，未穿过门洞。</p>:
        <p className={run.result.success?'mc-agent-success':''}>验收：{run.result.success?'World 已确认目标完成':run.result.reason==='spare_part_exhausted'?'备件已耗尽，目标工单未全部完成':run.result.reason==='maze_exit_not_crossed'?'巡游车未穿过北门':run.result.reason==='low_battery'?'巡游车电量不足，无法继续探索':run.result.reason}</p>)}
    </>}
    {!behind&&terminal(run)&&!run.result&&(run.reason||stream.stopReason)&&
      <p>{endReason(run.reason||stream.stopReason!)}</p>}
    <TransportResults run={run} baseline={baseline}/>
    {run.config?.maze_mode==='explore'&&<p className="mc-agent-meta">自主探索 · {mazeLevel(run.config.maze_difficulty)?.name} · 种子 {run.config.seed} · 观察者可看全图，Agent 只能看附近通道</p>}
    {!behind&&run.maze_score&&<MazeResults score={run.maze_score}/>}
    {advancing&&<label className="mc-agent-advance">
      <span>本次推进 {steps} / {advance.maxTicks} 步</span>
      <progress value={steps} max={advance.maxTicks}/>
    </label>}
    <ol className="mc-agent-events" reversed>{latest.map(e=>{
      const tool=tools[e.payload.tool]||e.payload.tool;
      const kind=kinds[e.kind]||e.kind;
      const summary=maze?.legacy&&e.kind==='objective.evaluated'&&e.payload.success?'按旧规则完成门内确认':eventSummary(e);
      const timestamp=new Date(e.occurred_at_ms);
      return <li key={e.seq}>
        <time dateTime={timestamp.toISOString()} title={timestamp.toLocaleString()}>T+{e.tick??0}</time>
        <div>
          <b>{tool||kind}</b>{tool&&tool!==kind&&<span className={e.kind==='tool.failed'?'mc-agent-event-error':undefined}>{kind}</span>}
          {e.kind==='world.updated'?e.payload.events?.map((w:any,i:number)=><p key={i}>{w.message||w.kind}</p>):summary&&<p>{summary}</p>}
          {e.payload.agent_id&&focusAgent&&e.kind==='tool.started'&&<button className="mc-pill" onClick={()=>focusAgent(e.payload.agent_id)}>查看 {e.payload.agent_id}</button>}
          <details><summary>记录详情 · #{e.seq}</summary><pre>{JSON.stringify(e.payload,null,2)}</pre></details>
        </div>
      </li>;
    })}</ol>
    <small>工具返回“接受”后，执行结果由 World 后续事件确认。摘要为 Agent 提交的说明。</small>
  </section>;
}

function useRunEvents(runId:string,finalCursor?:number,explore=false,watch?:string){
  const cancel=useRef<AbortController|null>(null);
  const [stream,setStream]=useState(emptyStream);
  const noEvents=finalCursor===0;
  useEffect(()=>{
    if(!runId){setStream(emptyStream);return}
    if(noEvents){setStream({...emptyStream,runId,connection:'执行记录已同步'});return}
    const abort=new AbortController(),{signal}=abort;
    cancel.current=abort;
    let timer:ReturnType<typeof setTimeout>;
    let failures=0;
    let current:EventStream={...emptyStream,runId,connection:'连接记录流…'};
    // Device commands run under a per-run lock. Keep the most recent successful target between calls.
    let pendingDeviceCall:{id:string;agentId:string}|undefined;
    function update(changes:Partial<EventStream>){
      current={...current,...changes};
      setStream(current);
    }
    update({});
    async function connect(){
      if(signal.aborted)return;
      let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
      try{
        const response=await runEvents(runId,watch,current.cursor,signal);
        if(signal.aborted)return;
        if(response.status===204){
          update({connection:'执行记录已同步'});
          abort.abort();
          return;
        }
        if(response.status===401||response.status===403||response.status===404){
          update({connection:'无法读取此运行的执行记录。'});
          abort.abort();
          return;
        }
        if(!response.ok||!response.body)throw Error('执行记录连接失败');
        update({connection:'实时记录'});
        reader=response.body.getReader();
        const decoder=new TextDecoder();
        let buffer='';
        while(!signal.aborted){
          const {value,done}=await reader.read();
          if(done||signal.aborted)break;
          buffer+=decoder.decode(value,{stream:true});
          const events:RunEvent[]=[];
          let {advance,cursor,tick,operations,invitationId,stopReason}=current;
          let boundary;
          while((boundary=buffer.search(/\r?\n\r?\n/))>=0){
            const frame=buffer.slice(0,boundary);
            buffer=buffer.slice(boundary+(buffer[boundary]==='\r'?4:2));
            const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');
            if(!data)continue;
            const event=JSON.parse(data) as RunEvent;
            if(event.run_id!==runId||event.seq<=cursor)continue;
            if(event.seq!==cursor+1)throw Error('记录不连续');
            cursor=event.seq;
            tick=event.tick;
            // Keep the public invitation receipt even after the creation
            // event rolls off the visible timeline. The server checks ownership.
            if(event.kind==='run.created')invitationId=event.actor_id?.match(/^invite-([0-9a-f-]{36})$/)?.[1];
            if(event.kind==='run.stopping')stopReason=event.payload.reason;
            const {tool,call_id,command_id,agent_id,max_ticks,start_tick}=event.payload;
            // The advance result already has a timeline entry with the executed steps and stop reason.
            const repeatsAdvanceResult=event.kind==='tool.completed'&&tool==='box_advance'&&event.payload.outcome==='accepted';
            if(!repeatsAdvanceResult&&(event.kind!=='world.updated'||event.payload.events?.length))events.push(event);
            if(event.kind==='run.advancing'&&typeof call_id==='string'&&typeof start_tick==='number'&&typeof max_ticks==='number'&&max_ticks>0){
              advance={callId:call_id,startTick:start_tick,maxTicks:max_ticks};
            }else if(advance&&(event.kind==='run.advance_finished'||event.kind==='tool.failed')&&call_id===advance.callId){
              advance=undefined;
            }else if(['run.interrupted','run.recovered','run.reconciling','run.stopping','run.finished'].includes(event.kind)){
              advance=undefined;
            }
            const callId=call_id||command_id;
            if(event.kind==='tool.started'&&callId&&typeof agent_id==='string'
                &&['box_assign_task','box_submit_action','box_step','box_cancel_action'].includes(tool)){
              pendingDeviceCall={id:callId,agentId:agent_id};
            }else if(pendingDeviceCall&&pendingDeviceCall.id===callId){
              if(event.kind==='tool.completed'&&operations[operations.length-1]?.agentId!==pendingDeviceCall.agentId){
                operations=[...operations,{tick:event.tick,agentId:pendingDeviceCall.agentId}].slice(-150);
              }
              if(event.kind==='tool.completed'||event.kind==='tool.failed')pendingDeviceCall=undefined;
            }
          }
          // Keep earlier calls while a long maze is playing behind the feed.
          // Only the last 150 records up to the displayed revision are rendered.
          if(cursor!==current.cursor)failures=0;
          if(cursor!==current.cursor)update({events:events.length?[...current.events,...events].slice(explore?-16000:-150):current.events,
            cursor,tick,advance,operations,invitationId,stopReason});
        }
      }catch(e){
        if(!signal.aborted)update({connection:'连接中断，正在补拉记录…'});
      }finally{
        // A gap or corrupt frame must close the old stream before resuming.
        if(reader)void reader.cancel().catch(()=>{});
        if(!signal.aborted)timer=setTimeout(connect,retryDelay(1000,failures++));
      }
    }
    void connect();
    return()=>{abort.abort();clearTimeout(timer);cancel.current=null};
  },[runId,noEvents,explore,watch]);
  // Keep consuming a finished run until its durable event cursor is reached.
  // Closing as soon as the detail says "completed" would drop the tail on deep links.
  useEffect(()=>{
    if(!runId||stream.runId!==runId||!finalCursor||stream.cursor<finalCursor)return;
    cancel.current?.abort();
    setStream(prev=>prev.runId===runId?{...prev,connection:'执行记录已同步'}:prev);
  },[runId,stream.runId,stream.cursor,finalCursor]);
  return stream.runId===runId?stream:emptyStream;
}

function useRunDetail(runId:string,watch?:string){
  const [record,setRecord]=useState<{run:Run;watch?:string}>();
  const [error,setError]=useState('');
  const [version,setVersion]=useState(0);
  const run=record?.run.run_id===runId&&record.watch===watch?record.run:undefined;
  const stream=useRunEvents(run?.run_id??'',run&&terminal(run)?run.event_cursor:undefined,run?.config?.maze_mode==='explore',watch);
  const finished=stream.events.some(e=>e.kind==='run.finished');
  useEffect(()=>{
    setError('');
    if(!runId){setRecord(undefined);return}
    const abort=new AbortController(),{signal}=abort;
    let timer:ReturnType<typeof setTimeout>,failures=0;
    async function update(){
      try{
        const item=await readRun<Run>(runId,watch,'panel',signal);
        if(signal.aborted)return;
        failures=0;
        setRecord({run:item,watch});
        setError('');
        if(terminal(item))return;
      }catch(e){
        if(signal.aborted)return;
        failures++;
        const code=e instanceof Error?e.message:'';
        setError(code==='run_not_found'?'找不到此运行。':'无法读取运行详情。');
        if(code==='run_not_found'||code==='forbidden'){setRecord(undefined);return}
      }
      // SSE supplies live progress. Refresh only the selected run's command
      // state and conditions, with an immediate final read on run.finished.
      timer=setTimeout(update,retryDelay(2000,failures));
    }
    void update();
    return()=>{abort.abort();clearTimeout(timer)};
  },[runId,watch,finished,version]);
  return {run,stream,error,refresh:()=>setVersion(n=>n+1)};
}

function useRunPage(enabled:boolean){
  const [page,setPage]=useState<RunPage>();
  const [error,setError]=useState('');
  const [stack,setStack]=useState<string[]>([]);
  const before=stack[stack.length-1];
  useEffect(()=>{
    if(!enabled){setPage(undefined);setError('');return}
    const abort=new AbortController(),{signal}=abort;
    let timer:ReturnType<typeof setTimeout>,failures=0;
    async function update(){
      try{
        const path='/runs?view=summary&limit=50'+(before?'&before='+encodeURIComponent(before):'');
        const next=await request<RunPage>(path,{signal});
        if(signal.aborted)return;
        failures=0;
        setPage(next);
        setError('');
        if(before&&next.runs.every(terminal))return;
      }catch(e){
        if(signal.aborted)return;
        failures++;
        setError(e instanceof Error?e.message:'无法读取运行');
      }
      timer=setTimeout(update,retryDelay(3000,failures));
    }
    void update();
    return()=>{abort.abort();clearTimeout(timer)};
  },[enabled,before]);
  function move(cursors:string[]){setPage(undefined);setError('');setStack(cursors)}
  return {
    runs:enabled?page?.runs??[]:[],loading:!page&&!error,error,
    number:stack.length+1,previous:()=>move(stack.slice(0,-1)),
    more:!!page?.next_before,next:()=>{if(page?.next_before)move([...stack,page.next_before])}
  };
}

export function AgentRunPanel({active,link,canObserve,observerRunId,openObserver,openReplay}:{active:boolean;link?:RunLink;canObserve:boolean;observerRunId?:string;openObserver:(access:Access,runId:string,sceneRuntime?:unknown)=>Promise<void>;openReplay:(load:()=>Promise<unknown>,runId:string)=>Promise<void>}){
  const [selected,setSelected]=useState(link?.runId||''),[actionError,setActionError]=useState(''),[busy,setBusy]=useState(false);
  const session=useConsoleSession(active),authenticated=session.authenticated;
  const page=useRunPage(authenticated&&active);
  const workspaceRunId=observerRunId||selected;
  const watch=link?.runId===workspaceRunId?link.watch:undefined;
  const workspace=useRunDetail(watch||authenticated?workspaceRunId:'',watch);
  // Shared data never supplies the operator controls, even for a signed-in viewer.
  const reuseWorkspace=!watch&&selected===workspaceRunId;
  const detail=useRunDetail(authenticated&&active&&!reuseWorkspace?selected:'');
  const {run:workspaceRun,stream}=workspace;
  const selectedRun=reuseWorkspace?workspace:detail;
  const current=selectedRun.run?.control_epoch===undefined?undefined:selectedRun.run;
  const error=page.error||selectedRun.error;
  useEffect(()=>{
    // Opening an existing run should land on its current target without following earlier calls.
    const caughtUp=!!workspaceRun&&stream.runId===workspaceRun.run_id&&
      (stream.cursor>=(workspaceRun.event_cursor??0)||view.stream.runId===stream.runId&&view.caughtUp);
    publish({run:workspaceRun||null,watch,stream,caughtUp,baseline:workspaceRun?.baseline});
  },[workspaceRun,watch,stream]);
  const requests=useRef(new Map<string,string>());
  useEffect(()=>{if(link?.runId)setSelected(link.runId)},[link?.runId]);
  async function perform(fn:()=>Promise<void>){setBusy(true);setActionError('');try{await fn()}catch(e){setActionError(e instanceof Error?e.message:'操作失败')}finally{setBusy(false)}}
  async function command(name:string){
    if(!current)return;
    const key=current.run_id+':'+name+':'+current.control_epoch;
    let id=requests.current.get(key);
    if(!id){id=randomUUID();requests.current.set(key,id)}
    await request(`/runs/${current.run_id}/commands/${name}`,{
      method:'POST',body:JSON.stringify({control_epoch:current.control_epoch,request_id:id})
    });
    requests.current.delete(key);
    selectedRun.refresh();
  }
  return <section className="mc-runner-panel mc-agent-panel" aria-label="Agent 任务">
    <p className="mc-agent-intro">选择一次运行，查看三维状态、工具记录与验收结果。</p>
    {!authenticated&&<p role="status">{session.loading?'正在检查登录状态…':session.error||'请联系管理员配置 Console 登录账号。'}</p>}
    {!!(error||actionError)&&<p role="alert">{error||actionError}</p>}
    {authenticated&&<TransportDemo active={active}/>}
    <h2>任务运行</h2>
    <ul className="mc-runner-runs">{page.runs.map(row=>{
      const run=current?.run_id===row.run_id?current:row;
      return <li key={run.run_id} className={selected===run.run_id?'mc-agent-selected':''}>
        <div>
          <b>{run.objective.instruction}</b>
          {run.config?.maze_mode==='explore'&&<small>自主探索 · {mazeLevel(run.config.maze_difficulty)?.name} · 种子 {run.config.seed}</small>}
          <small>{run.owner_label} · {run.run_id.slice(0,8)}</small>
          <small>{terminal(run)?labels[run.status]:labels[run.phase]||run.phase} · T+{run.tick}</small>
        </div>
        <button className="mc-pill" onClick={()=>setSelected(run.run_id)}>选择运行</button>
      </li>;
    })}</ul>
    {authenticated&&(page.more||page.number>1)&&<nav className="mc-runner-actions" aria-label="任务运行分页">
      <button className="mc-pill" disabled={page.number===1} onClick={page.previous}>上一页</button>
      <span aria-live="polite">第 {page.number} 页</span>
      <button className="mc-pill" disabled={!page.more} onClick={page.next}>下一页</button>
    </nav>}
    {authenticated&&page.loading&&<p role="status">正在读取运行列表…</p>}
    {authenticated&&!page.loading&&!page.error&&!page.runs.length&&<p>暂无运行。外部 Agent 创建任务后，运行记录会显示在这里。</p>}
    {selected&&!current&&authenticated&&!selectedRun.error&&<p>正在查找链接中的运行。</p>}
    {authenticated&&current&&<div className="mc-agent-detail"><h2>{current.objective.instruction}</h2><div className="mc-runner-actions">
      <button className="mc-pill violet" disabled={busy||!current.can_observe||!canObserve} onClick={()=>void perform(async()=>openObserver(await request<Access>(`/runs/${selected}/observer`,{method:'POST',body:'{}'}),selected,await surveyRuntime(current)))}>打开三维观察与执行记录</button>
      <button className="mc-pill" disabled={busy||current.archive_status!=='ready'} onClick={()=>void perform(()=>openReplay(()=>runReplay(current),current.run_id))}>打开回放</button>
      <button className="mc-pill" disabled={busy||terminal(current)||current.status==='stopping'} onClick={()=>void perform(()=>command(current.phase==='paused'?'resume_run':'pause_run'))}>{current.phase==='paused'?'恢复':'暂停'}</button>
      <button className="mc-pill" disabled={busy||terminal(current)||current.status==='stopping'} onClick={()=>void perform(()=>command('cancel_run'))}>停止运行</button>
    </div>
    {authenticated&&active&&current.status==='running'&&current.phase==='waiting_for_agent'&&selectedRun.stream.invitationId&&
      <ResumeInvitation key={current.run_id} invitationId={selectedRun.stream.invitationId} runId={current.run_id} explore={current.config?.maze_mode==='explore'}/>}
    <RunTimeline run={current} baseline={current.baseline} stream={selectedRun.stream}/></div>}
  </section>;
}
