import {formatTick} from './event-replay';
import {CaretRight, Warning} from '@phosphor-icons/react';
import type {ReplayRequest, ReplayView} from './event-replay';
import {taskProgress,type TaskChainView} from './task-chain';
import {equipmentName, orderStatus} from './maintenance-labels';
import {nextTask} from './task-review';

type Props = {
  scene: string;
  chain: TaskChainView;
  failed: boolean;
  replay?: ReplayView;
  trackingAgent?: boolean;
  activeDevice?: string;
  assignedLabel?: string;
  detailedTaskId?: string;
  setup?: string;
  showTasks: () => void;
  showIssues?: () => void;
  navigate: (request: ReplayRequest) => void;
};

export function RunSummary({scene, chain, failed, replay, trackingAgent, activeDevice, assignedLabel = '等待启动', detailedTaskId, setup, showTasks, showIssues, navigate}: Props) {
  if (chain.scope !== null || chain.kind === 'unavailable') return null;
  const {done, tick, maintenanceOrder: order} = chain;
  const {nodes, completed, skipped} = taskProgress(chain);
  const waiting = chain.nodes.find(node => node.flowWaiting);
  const active = nodes.filter(task => task.status === 'active');
  const current = nextTask(nodes);
  const history = replay && replay.frame < replay.frames - 1;
  const position = history && trackingAgent ? '距最新 ' + (replay.lastTick - tick) + ' 步' : '历史快照';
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
  const inProgress = active.length > 0 && current?.readiness !== 'assigned';
  const taskLabel = current?.readiness === 'assigned' ? assignedLabel :
    current?.readiness === 'queued' ? '指令在途' : inProgress ? '当前' : '待执行';
  const heading = done ? objective || state : current?.name || waiting?.name || (nodes.length ? '等待任务更新' : '暂无任务');
  const detail = done ? (objective ? state : '') : current ?
    (inProgress ? activeDevice || '执行中' : taskLabel) : waiting ? '等待中' : '';
  const more = !done && active.length > 1 ? active.length - 1 : 0;
  const showingCurrent = !done && !more && detailedTaskId && current?.id === detailedTaskId;
  const count = nodes.length ? completed + ' / ' + nodes.length : '任务链';
  const progress = count + (nodes.length ? ' 已完成' : '') + (skipped ? ' · ' + skipped + ' 跳过' : '');
  const description = [scene, progress, objective, done ? state : current ? taskLabel + ' · ' + heading : heading,
    !done && activeDevice, more && '另有 ' + more + ' 项进行中', history ? position : !done && setup]
    .filter(Boolean).join(' · ');
  const issueCount = [warnings.length && warnings.length + ' 警告', errors.length && errors.length + ' 错误']
    .filter(Boolean).join(' · ');
  return <section className="mc-run-summary" aria-label="任务概览" data-failed={failed}>
    <button className="mc-progress-link" type="button" onClick={showTasks}
      aria-label={'查看任务链 · ' + description} title={'查看任务链\n' + description}>
      <span className="mc-progress-title">
        <span className="mc-scene-name">{scene}</span>
        {history && <span className="mc-history" title="可在时间轴返回最新快照">{position}</span>}
        {nodes.length > 0 && <progress aria-label={skipped ? '已处理任务进度' : '任务完成进度'}
          max={nodes.length} value={completed + skipped} aria-valuetext={progress}/>}
        <span className="mc-progress-count">{count}{skipped ? ' · ' + skipped + ' 跳过' : ''}</span>
        <CaretRight size={14} aria-hidden="true"/>
      </span>
      {!showingCurrent && <span className="mc-current-task">
        <strong>{heading}</strong>
        {detail && <span>{detail}</span>}
        {!!more && <span>+{more}</span>}
      </span>}
    </button>
    {records && <div className="mc-result-counts">
      <span>{tick} 步</span><span title={records.length + ' 条保留事件'}>{records.length} 条事件</span>
      {issue && (showIssues ? <button type="button" className="has-issue" onClick={showIssues}
        title={'查看所有警告和错误\n' + tick + ' 步 · ' + records.length + ' 条保留事件'}>
        {issueCount} <CaretRight size={13}/>
      </button> : <span>{issueCount}</span>)}
    </div>}
    {issue && replay && <button type="button" className="mc-review-issue"
      disabled={replay.busy || replay.pending}
      onClick={() => navigate({key: replay.key, base: replay.base, scope: replay.scope, kind: 'event', id: issue.id})}>
      <Warning size={16}/><span title={issue.message}>{issue.message}</span><b>回看 {formatTick(issue.tick)}</b>
    </button>}
  </section>;
}
