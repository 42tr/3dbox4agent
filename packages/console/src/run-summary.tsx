import {formatTick} from './event-replay';
import React from 'react';
import {CaretRight, ClockCounterClockwise, Warning} from '@phosphor-icons/react';
import type {ReplayRequest, ReplayView} from './event-replay';
import {taskProgress,type TaskChainView} from './task-chain';
import {equipmentName, orderStatus} from './maintenance-labels';

type Props = {
  scene: string;
  chain: TaskChainView;
  failed: boolean;
  replay?: ReplayView;
  activeDevice?: string;
  showTasks: () => void;
  showIssues?: () => void;
  navigate: (request: ReplayRequest) => void;
};

export function RunSummary({scene, chain, failed, replay, activeDevice, showTasks, showIssues, navigate}: Props) {
  if (chain.scope !== null || chain.kind === 'unavailable') return null;
  const {done, tick, maintenanceOrder: order} = chain;
  const {nodes, completed, skipped} = taskProgress(chain);
  const waiting = chain.nodes.find(node => node.flowWaiting);
  const active = nodes.filter(task => task.status === 'active');
  const current = active[0] ?? nodes.find(task => task.readiness === 'queued')
    ?? nodes.find(task => task.readiness === 'ready') ?? nodes.find(task => task.status === 'pending');
  const history = replay && replay.frame < replay.frames - 1;
  // Replay events cover the whole recording, including later revisions of the same tick.
  const records = done && !history && replay?.scope === 'global' ? replay.events : undefined;
  const warnings = records?.filter(event => event.level === 'warning') ?? [];
  const errors = records?.filter(event => event.level === 'error') ?? [];
  const issue = errors[0] ?? warnings[0];
  const objective = order ? equipmentName(order.equipmentId) + '维修工单' :
    chain.maintenanceContention ? '双工单备件分配' : '';
  const state = failed ? '任务失败' : order ? orderStatus[order.status] :
    skipped && completed + skipped === nodes.length ? '流程结束' :
    completed === nodes.length && nodes.length ? '全部完成' : '运行结束';
  const taskLabel = current?.readiness === 'assigned' ? '等待启动' :
    current?.readiness === 'queued' ? '指令在途' : active.length ? '当前' : '待执行';
  const description = done ? [objective, state].filter(Boolean).join(' · ') :
    current ? [taskLabel + ' · ' + current.name, activeDevice, active.length > 1 ? '另有 ' + (active.length - 1) + ' 项进行中' : ''].filter(Boolean).join(' · ') :
    waiting ? waiting.name + ' · 等待中' : nodes.length ? '等待更新任务状态' : '当前场景未配置任务';
  return <section className="mc-run-summary" aria-label="任务概览">
    <button className="mc-progress-link" type="button" onClick={showTasks} title="查看任务链">
      <span className="mc-progress-title">
        <strong title={scene}>{scene}</strong>
        <span>{nodes.length ? completed + ' / ' + nodes.length + ' 已完成' + (skipped ? ' · ' + skipped + ' 跳过' : '') : '任务链'} <CaretRight size={14}/></span>
      </span>
      {nodes.length > 0 && <progress aria-label={skipped ? '已处理任务进度' : '任务完成进度'} max={nodes.length} value={completed + skipped}/>}
      {!done && objective && <b>{objective}</b>}
      <span className="mc-current-task" title={description}>{description}</span>
    </button>
    {records && <div className="mc-result-counts">
      <span>{tick} 步</span><span>{records.length} 条保留事件</span>
      {issue && showIssues ? <button type="button" className="has-issue" onClick={showIssues} title="查看所有警告和错误">
        {warnings.length} 警告 · {errors.length} 错误 <CaretRight size={13}/>
      </button> : <span>{warnings.length} 警告 · {errors.length} 错误</span>}
    </div>}
    {issue && replay && <button type="button" className="mc-review-issue"
      disabled={replay.busy || replay.pending}
      onClick={() => navigate({key: replay.key, base: replay.base, scope: replay.scope, kind: 'event', id: issue.id})}>
      <Warning size={16}/><span title={issue.message}>{issue.message}</span><b>回看 {formatTick(issue.tick)}</b>
    </button>}
    {history && <button type="button" className="mc-review-return" disabled={replay.busy || replay.pending}
      onClick={() => navigate({key: replay.key, base: replay.base, scope: replay.scope, kind: 'latest'})}>
      <ClockCounterClockwise size={15}/> 历史快照 {formatTick(tick)}<b>返回最新 {formatTick(replay.lastTick)}</b>
    </button>}
  </section>;
}
