import {useEffect,useRef,useState} from 'react';
import {ArrowRight,CheckCircle,CircleDashed,Clock,Robot} from '@phosphor-icons/react';
import {readinessLabels,taskColumns,taskProgress,type TaskChainView,type TaskFilter} from './task-chain';
import type {CompetingOrder,MaintenanceOrder} from '@42tr/3dbox4agent-world/maintenance-order';
import type {ReplayView,ReplayRequest} from './event-replay';
import {filterEchelonTasks} from './echelon-view';
import {workLabels} from './device-actions';
import {equipmentName,orderStatus} from './maintenance-labels';
import {assignmentBlock,assignmentMessage,assignmentTasks,type AssignmentContext} from './manual-assignment';
type Props={active?:boolean;focusTask?:{id:string};onChoose?:(id:string)=>void;showEvents?:(id:string,name:string)=>void;view?:TaskChainView;replay?:ReplayView;navigateReplay:(request:ReplayRequest)=>void;history:boolean;source:string;assignment?:AssignmentContext;assign:(id:string)=>void;observe:(id:string)=>void};
const deadlineLabels={met:'按期完成',missed:'逾期完成',overdue:'已超过截止',pending:'尚未超过截止',unknown:'完成时刻未记录'};
const evidenceLabel={loaded:'装载备件',dropped:'运输中断，备件落地',handoff:'备件交接',installed:'安装备件',self_test:'自检通过',verified:'独立复核通过'};
const commandStage={deliver:'备件配送',repair:'设备维修',verify:'独立复核'};
const commandStatus={pending:'已提交',accepted:'执行中',completed:'已完成',cancelled:'已取消',failed:'执行失败',rejected:'已拒绝'};
function MaintenanceRecord({order,replay,navigateReplay}:{order:MaintenanceOrder|CompetingOrder;replay?:ReplayView;navigateReplay:Props['navigateReplay']}){
 const queue='blockedBy' in order?order:undefined;
 const equipment=equipmentName(order.equipmentId);
 const waiting=queue?.blockedBy.map(resource=>resource==='vehicle'?'运输车':'备件').join('和');
 const status=waiting?'等待'+waiting:queue?.readyTick===null?'待确认':queue?.firstDispatchTick===null?'待派车':orderStatus[order.status];
 return <details className="mc-maintenance-record">
  <summary>{equipment}维修工单 · {status}{queue&&<small>优先级 {queue.priority}</small>}</summary>
  {queue&&queue.readyTick!==null&&<p>T+{queue.readyTick} 可派车 · {queue.firstDispatchTick===null?'尚未派车':'T+'+queue.firstDispatchTick+' 首次派车'} · 首派等待 {queue.waitTicks} 步</p>}
  <p>工单 <code>{order.id}</code> · {equipment} <code>{order.equipmentId}</code></p>
  <p>备件 <code>{order.partId}</code> · 已消耗 {order.consumedQuantity} 件</p>
  {queue&&order.consumedQuantity>0&&<p>安装批次 <code>{order.batchId}</code></p>}
  {order.evidence.length?<ol>{order.evidence.map((mark,index)=>{
   const event=replay?.imported&&mark.seq!==null?replay.events.find(e=>e.seq===mark.seq):undefined;
   return <li key={index}><span>{evidenceLabel[mark.stage]} · {mark.agentName}</span>
    {replay&&event&&mark.tick>=replay.firstTick?<button type="button" className="mc-pill"
     disabled={replay.busy||replay.pending} aria-label={`定位${evidenceLabel[mark.stage]} T+${mark.tick}`}
     onClick={()=>navigateReplay({kind:'event',id:event.id,key:replay.key,base:replay.base,scope:replay.scope})}>T+{mark.tick}</button>
     :<time>T+{mark.tick}</time>}</li>;
  })}</ol>:!queue&&<p>等待运输车领取备件。</p>}
  {order.status==='incomplete_evidence'&&<p>已记录的事件不足以核验全部工序。</p>}
  {!!order.commands?.length&&<details className="mc-equipment-commands"><summary>设备命令（{order.commands.length}）</summary>
   <ol>{order.commands.map(c=><li key={c.agentId+'/'+c.requestId}><span>{workLabels[c.workOperation??c.stage]??commandStage[c.stage]} · {commandStatus[c.status]}<br/>
    <code>{c.agentId} / {c.requestId}</code>{c.reason&&<> · {c.reason}</>}</span><time>T+{c.updatedTick??c.submittedTick}</time></li>)}</ol>
  </details>}
 </details>;
}
export function TaskChainPanel({active=true,showEvents,view,replay,navigateReplay,history,source,assignment,assign,observe,focusTask,onChoose}:Props){
 const [echelonId,setEchelonId]=useState(''),[selected,setSelected]=useState(''),[query,setQuery]=useState(''),[filter,setFilter]=useState<TaskFilter>('all'),[expanded,setExpanded]=useState(false),root=useRef<HTMLDivElement>(null);
 const detail=useRef<HTMLDetailsElement>(null);
 // Only an explicit link from the overview clears filters. Returning from
 // event history must preserve the user's search, selection and scroll.
 useEffect(()=>{
  if(!focusTask)return;
  setEchelonId('');setQuery('');setFilter('all');
  setSelected(focusTask.id);setExpanded(true);
 },[focusTask]);
 const groupView=active?filterEchelonTasks(view,echelonId):undefined;
 const columns=groupView?taskColumns(groupView,query,filter):[],visible=columns.flatMap(c=>c.nodes),task=visible.find(t=>t.id===selected)||visible.find(t=>['active','assigned'].includes(t.readiness))||visible.find(t=>t.readiness==='ready')||visible[0];
 const taskId=task?.id;
 useEffect(()=>{
  if(!active||!taskId||!root.current)return;
  const container=root.current;
  const card=Array.from(container.querySelectorAll<HTMLButtonElement>('[data-task-card]')).find(el=>el.dataset.taskCard===taskId);
  if(!card)return;
  const bounds=container.getBoundingClientRect(),target=card.getBoundingClientRect();
  if(target.left<bounds.left||target.right>bounds.right)container.scrollLeft+=target.left-bounds.left;
  if(target.top<bounds.top||target.bottom>bounds.bottom)container.scrollTop+=target.top-bounds.top;
 },[active,taskId,query,filter,echelonId]);
 useEffect(()=>{
  if(active&&expanded)detail.current?.scrollIntoView({block:'nearest'});
 },[active,expanded,focusTask]);
 if(!active)return null;
 if(!view)return <p className="mc-chain-empty">任务快照尚未载入。</p>;
 const {nodes:jobs,completed,skipped}=taskProgress(view);
 const block=assignment?assignmentBlock(assignment):'session_stopped',ready=!!task&&task.readiness==='ready'&&!!assignment&&assignmentTasks(assignment.tasks).some(t=>t.id===task.id),canAssign=ready&&!block;
 const choose=(id:string)=>{
  setSelected(id);setExpanded(true);onChoose?.(id);
  if(expanded)requestAnimationFrame(()=>detail.current?.scrollIntoView({block:'nearest'}));
 },navigate=(id:string)=>{setEchelonId('');setQuery('');setFilter('all');choose(id)};
 const summary=[history?'历史快照':source,'T+'+view.tick,completed+'/'+jobs.length+' 完成',skipped&&skipped+' 跳过'].filter(Boolean).join(' · ');
 const hint=view.kind==='scoped'?'设备观察未提供完整依赖，仅显示本机任务。':
  view.kind==='unavailable'?'任务观察不可用。':view.kind==='list'?'依赖不完整，按列表显示。':'';
 return <section className="mc-task-chain" aria-label="任务依赖与详情" aria-description={summary}>
  {hint&&<div className="mc-chain-header"><span>{hint}</span><small>{summary}</small></div>}
  {view.maintenanceOrder&&<MaintenanceRecord order={view.maintenanceOrder} replay={replay} navigateReplay={navigateReplay}/>}
  {view.maintenanceContention&&<section className="mc-contention" aria-label="两张工单的备件分配">
   <p>共享备件 · 可分配 {view.maintenanceContention.availableKits} 件 · 已消耗 {view.maintenanceContention.consumedQuantity} 件</p>
   {view.maintenanceContention.replenishment&&<p>T+{view.maintenanceContention.replenishment.tick} 仓库补入 1 件备件 · 批次 <code>{view.maintenanceContention.replenishment.batchId}</code></p>}
   {view.maintenanceContention.orders.map(order=><MaintenanceRecord key={order.id} order={order} replay={replay} navigateReplay={navigateReplay}/>)}
  </section>}
  {view.echelons&&<section className="mc-echelon-overview" aria-label="梯队协同">
   <div className="mc-echelon-title">
    <strong title="按场景分组，执行顺序以任务依赖为准">梯队协同</strong>
    <button className="mc-pill" aria-pressed={!echelonId} onClick={()=>setEchelonId('')}>全部梯队</button>
    {!!view.echelons.unclassified.length&&<button className="mc-pill" aria-pressed={echelonId==='*'}
     onClick={()=>{setSelected('');setEchelonId('*')}}>未分组 {view.echelons.unclassified.length}</button>}
   </div>
   <div className="mc-echelon-grid">{view.echelons.groups.map(g=>{
    const counts=[g.active&&'活动／待启动 '+g.active,g.ready&&'可开始 '+g.ready,g.queued&&'指令在途 '+g.queued]
     .filter(Boolean).join(' · ');
    const dependencies=g.incoming.map(p=>p.name).join('、');
    const participants=g.participants.map(p=>p.name).join('、');
    const description=[dependencies?'跨梯队前置 '+dependencies:'无跨梯队前置',
     participants?'已记录执行设备 '+participants:'执行设备尚未记录'].join(' · ');
    return <button type="button" key={g.id} className={'mc-echelon-card'+(echelonId===g.id?' selected':'')}
     aria-pressed={echelonId===g.id} title={description} aria-description={description}
     onClick={()=>{setSelected('');setEchelonId(echelonId===g.id?'':g.id)}}>
     <strong>{g.name}</strong><span>完成 {g.done}/{g.taskIds.length}</span>
     <progress value={g.done} max={g.taskIds.length} aria-label={g.name+'完成进度'}/>
     {counts&&<small>{counts}</small>}
     {dependencies&&<small>前置 {dependencies}</small>}
     {participants&&<small>{participants}</small>}
    </button>;
   })}</div>
  </section>}
  {!!view.nodes.length&&<div className="mc-chain-filters">
   <input aria-label="查找任务" value={query} placeholder="任务名称、ID 或设备" onChange={e=>setQuery(e.target.value)}/>
   <select aria-label="任务状态筛选" value={filter} onChange={e=>setFilter(e.target.value as TaskFilter)}>
    <option value="all">全部任务</option><option value="ready">依赖就绪</option><option value="pending">待处理</option>
    <option value="active">执行中／待启动</option><option value="done">已完成</option>
    {view.nodes.some(n=>n.status==='skipped')&&<option value="skipped">已跳过</option>}
   </select>
   {(query||filter!=='all'||!!echelonId)&&<>
    <small>{visible.length}/{view.nodes.length} 条</small>
    <button className="mc-pill" onClick={()=>{setEchelonId('');setQuery('');setFilter('all')}}>清除筛选</button>
   </>}
  </div>}
  <div className="mc-chain-scroll" ref={root} tabIndex={visible.length?0:undefined}
   aria-label={view.kind==='graph'?'任务依赖分层，可横向滚动':'当前可见任务'}>
   <div className="mc-chain-columns">{columns.map(({level,nodes})=>{
    const label=view.kind==='graph'?'依赖层 '+(level+1):view.scope?'本机任务':'任务列表';
    return <section className="mc-chain-column" aria-label={label} key={level}>
     <h3 title={view.kind==='graph'?'按前置依赖分层，同层任务不一定同时执行。':undefined}>
      {label}{nodes.length>1&&<span>{nodes.length}</span>}{view.kind==='graph'&&<ArrowRight size={12}/>}
     </h3>
     {nodes.map(n=>{
      const status=n.flowLabel??readinessLabels[n.readiness];
      const dependencies=n.dependencies===null?'前置关系未提供':n.dependencies.length?'前置任务 '+n.dependencies.map(d=>d.name).join('、'):'无前置任务';
      return <button type="button" data-task-card={n.id} key={n.id}
       className={'mc-chain-node '+n.readiness+(task?.id===n.id?' selected':'')}
       title={[n.id,dependencies,n.assignee?.id].filter(Boolean).join(' · ')}
       aria-label={(n.flowLabel?'流程节点 ':'任务 ')+n.name+' · '+status}
       aria-pressed={task?.id===n.id} onClick={()=>choose(n.id)}>
       <strong>{n.name}</strong>
       <span className="mc-chain-node-top">
        {n.status==='done'?<CheckCircle size={14}/>:n.readiness==='queued'?<Clock size={14}/>:<CircleDashed size={14}/>}
        {status}
       </span>
       {n.assignee&&<small className="mc-chain-owner">{n.assignee.name}</small>}
      </button>;
     })}
    </section>;
   })}</div>
  </div>
  {!visible.length&&<p className="mc-chain-empty">{view.nodes.length?'当前筛选下暂无任务。':view.kind==='unavailable'?'任务观察尚未就绪。':view.scope?'当前快照暂无本机已分配任务。':'当前快照没有任务。'}</p>}
  {task&&<details ref={detail} className="mc-chain-detail" open={expanded} onToggle={e=>setExpanded(e.currentTarget.open)}><summary>{task.flowLabel?'节点详情':'任务详情'} · {task.name}<code>{task.id}</code></summary><div className="mc-chain-detail-body"><div className="mc-chain-detail-heading"><strong>{task.flowLabel??readinessLabels[task.readiness]}</strong>
    {!task.flowLabel&&!view.scope&&replay?.scope==='global'&&showEvents&&<button className="mc-pill" onClick={()=>showEvents(task.id,task.name)}>查看任务事件</button>}
    {task.assignee&&<button className="mc-pill" disabled={task.assignee.id===view.scope} onClick={()=>observe(task.assignee!.id)}><Robot size={14}/> 查看执行设备</button>}{!view.scope&&!task.flowLabel&&<button className="mc-pill violet" disabled={!canAssign} title={block?assignmentMessage(block):!ready?'任务尚未满足分配条件':'选择执行设备并确认分配'} onClick={()=>canAssign&&assign(task.id)}>选择设备并分配</button>}</div>
   {!task.flowLabel&&<dl>{task.materials&&<><dt>{task.materials.kind==='reserved'?'本机耗材预留':'耗材配置'}</dt><dd>{task.materials.items.map(i=>i.name+' ×'+i.amount).join(' · ')}</dd></>}<dt>目标</dt><dd>{task.target?task.target.map(n=>Number(n.toFixed(1))).join(' / '):'未提供'}</dd>{task.role&&<><dt>设备类型</dt><dd>{task.role}</dd></>}{task.capability&&<><dt>所需能力</dt><dd>{task.capability}</dd></>}{task.behavior&&<><dt>任务行为</dt><dd>{task.behavior}</dd></>}{task.duration!==undefined&&<><dt>作业时长</dt><dd>{task.duration} 步（不含移动等待）</dd></>}{task.priority!==undefined&&<><dt>优先级</dt><dd>{task.priority}</dd></>}{task.phase&&<><dt>当前阶段</dt><dd>{task.phase}</dd></>}{task.assignmentId!==undefined&&<><dt>分配代次</dt><dd>{task.assignmentId}</dd></>}{task.deadline!==undefined&&<><dt>截止</dt><dd>T+{task.deadline} · {deadlineLabels[task.deadlineResult||'unknown']}</dd></>}{task.waypoint&&<><dt>当前作业点</dt><dd>{task.waypoint.map(n=>Number(n.toFixed(1))).join(' / ')}</dd></>}{task.approachPoint!==undefined&&<><dt>合法接近点</dt><dd>{task.approachPoint?task.approachPoint.map(n=>Number(n.toFixed(1))).join(' / '):'暂未提供'}</dd></>}{task.withinReach!==undefined&&<><dt>作业范围</dt><dd>{task.withinReach?'已到达':'尚未到达'}</dd></>}{task.queue&&<><dt>在途指令</dt><dd>#{task.queue.id} → {task.queue.agentId} · 最早T+{task.queue.dueTick} · 截止T+{task.queue.expiresTick}</dd></>}</dl>}
   {task.dependencies!==null&&<div className="mc-chain-relations"><b>前置任务</b>{task.dependencies.length?task.dependencies.map(d=><button className="mc-pill" disabled={!d.known} key={d.id} onClick={()=>navigate(d.id)}>{d.name} · {d.status==='done'?'已完成':d.status==='skipped'?'已跳过':d.known?'未完成':'未记录'}</button>):<span>无</span>}</div>}
   {!!task.successors?.length&&<div className="mc-chain-relations"><b>后续任务</b>{task.successors.map(d=><button className="mc-pill" key={d.id} onClick={()=>navigate(d.id)}>{d.name}</button>)}</div>}
   {!view.scope&&!task.flowLabel&&<p className="mc-chain-attempt">当前快照记录 {task.recordedAttempts} 次任务尝试{task.attempt?.startedTick!==null&&task.attempt?.startedTick!==undefined?' · 执行开始T+'+task.attempt.startedTick:' · 执行起点未记录'}{task.attempt?.endedTick!==null&&task.attempt?.endedTick!==undefined?' · 结束T+'+task.attempt.endedTick:''}{task.attempt?.elapsed!==null&&task.attempt?.elapsed!==undefined?' · 推进'+task.attempt.elapsed+'步（含移动、等待和作业）':''}。</p>}
   {!!task.events.length&&<ol className="mc-chain-events">{task.events.map((e,i)=><li key={i}><time>T+{e.tick}</time>{e.message}</li>)}</ol>}
  </div></details>}
 </section>;
}
