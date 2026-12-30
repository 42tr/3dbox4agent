import React, {useEffect, useRef, useState} from 'react';
import {consoleFetch,useConsoleSession} from './console-session';
import {DEFAULT_SCENE_ID, DEFAULT_SCENE_NAME} from './world-settings';
import {releaseErrors} from './scene-editor/run-release';
import {equipmentName, orderStatus} from './maintenance-labels';
import type {MaintenanceContention} from '@42tr/3dbox4agent-world/maintenance-order';

type Capabilities = {
  scenes: string[];
  equipmentCommandScenes?: string[];
  physics: string[];
  faults: string[];
  strategies: string[];
  maxCoordinators: number;
  concurrency: number;
};

type Runner = {
  runnerId: string;
  label: string;
  online: boolean;
  capabilities: Capabilities | null;
};

type RunConfig = {
  sceneId: string;
  equipmentCommands?: boolean;
  seed: number;
  physics: string;
  coordinators: number;
  fault: string;
  maxTicks: number;
  timeoutSeconds: number;
  strategy: string;
};

type Run = {
  runId: string;
  runnerId: string;
  config: RunConfig;
  status: string;
  reason: string | null;
  progress: {tick: number; completedTasks: number; totalTasks: number} | null;
  canObserve: boolean;
  hasReplay: boolean;
  canRestock?: boolean;
  restockFromRunId?: string;
  replayError: string | null;
  sceneRelease?: {sceneId:string;releaseId:string;worldDigest:string;name:string};
};

const defaults: RunConfig = {
  sceneId: DEFAULT_SCENE_ID, seed: 42, physics: 'rapier',
  coordinators: 1, fault: 'none', maxTicks: 1000, timeoutSeconds: 45, strategy: 'planner',
};

const statuses: Record<string, string> = {
  queued: '排队中', starting: '启动中', running: '运行中', stopping: '正在收尾',
  completed: '已完成', cancelled: '已停止', failed: '失败', timeout: '达到运行上限',
};

const optionLabels: Record<string, string> = {
  [DEFAULT_SCENE_ID]: DEFAULT_SCENE_NAME,
  'industrial-park-v2': '现代工业园区',
  'industrial-park-contention-v1': '园区双工单争用',
  'industrial-park-v1': '经典工业园区',
  'industrial-park-parallel-v1': '工业园区并行巡检',
  'industrial-park-fixed-sensor-v1': '工业园区固定传感器',
  'lunar-base-v1': '月球基地', 'lunar-terrain-v1': '月面地形',
  'lunar-sampling-v1': '月面采样', 'lunar-outpost-v1': '月面基地设施协作',
  'shore-coordination-v1': '海岸协同', 'shore-surface-v1': '海岸地表',
  'shore-sea-state-v1': '海况扰动', 'shore-echelons-v1': '海岸梯队',
  'shore-rescue-v1': '海岸救援', planner: '内置规划器',
  none: '无', transport: '运输设备故障', recoverable: '可恢复故障', resident: '驻留设备故障',
  rapier: 'Rapier', kinematic: '运动学',
};

const errors: Record<string, string> = {
  ...releaseErrors,
  runner_unauthorized: '登录已过期，请重新登录。',
  runner_operator_token_required: '请先在 Control 中配置 Runner 管理令牌，再创建外部 Runner。',
  runner_offline: '所选 Runner 已离线。',
  runner_unsupported_config: '所选 Runner 不支持这组配置。',
  runner_world_incomplete: 'World 尚未完成场景。',
  runner_world_unavailable: 'World 会话已不可用，未能归档回放。',
  runner_lease_expired: 'Runner 已断开，运行已回收。',
  runner_registration_revoked: '外部 Runner 的接入权限已撤销。',
  runner_replay_unavailable: '回放尚不可用。',
  runner_run_not_found: '找不到这条运行记录。',
  runner_archive_failed: '回放归档失败。',
  world_worker_limit: 'World 并发已满，请释放一个会话后再试。',
  runner_queue_full: '运行队列已满，请稍后再试。',
  runner_experiment_error: 'Runner 执行实验时遇到错误。',
  worker_exited: '实验子进程提前退出。',
  tick_limit: '已达到仿真步数上限。',
  wall_timeout: '已达到运行时间上限。',
  runner_timeout: '已达到运行时间上限。',
  fault_not_injected: '场景结束前未触发指定故障。',
  part_unavailable: '备件已用尽，仍有工单等待补货。',
  runner_restock_unavailable: '缺件时的日志快照不可用，无法从该记录续跑。',
  runner_comparison_invalid: '两份回放未通过完整性或来源校验，无法对照。',
  runner_not_restock_branch: '这条运行记录没有补货来源。',
  runner_storage_failed: '无法读取运行记录，请重试。',
  fork_runtime_mismatch: '当前 World 版本或后端与缺件快照不一致。',
};

function message(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  return errors[code] || code;
}

function matchingConfig(config: RunConfig, caps: Capabilities, timeoutEdited:boolean): RunConfig {
  const {equipmentCommands, ...rest} = config;
  const sceneId = caps.scenes.includes(config.sceneId) ? config.sceneId : caps.scenes[0];
  return {
    ...rest, sceneId,
    timeoutSeconds: timeoutEdited ? config.timeoutSeconds : sceneId==='garden-maze-v1' ? 150 : defaults.timeoutSeconds,
    ...(equipmentCommands && caps.equipmentCommandScenes?.includes(sceneId) ? {equipmentCommands: true} : {}),
    physics: caps.physics.includes(config.physics) ? config.physics : caps.physics[0],
    fault: caps.faults.includes(config.fault) ? config.fault : caps.faults[0],
    strategy: caps.strategies.includes(config.strategy) ? config.strategy : caps.strategies[0],
    coordinators: Math.min(config.coordinators, caps.maxCoordinators),
  };
}

async function request<T>(route: string, options: RequestInit = {}): Promise<T> {
  if (location.protocol === 'file:') throw Error('请通过在线 Console 使用 Runner。');
  const response = await consoleFetch('/runners/v1' + route, {
    ...options, cache: 'no-store',
  });
  if (!response.ok) {
    const info = await response.json().catch(() => ({}));
    if (response.status === 404 && route === '/runners') throw Error('当前 Control 未启用 Runner。');
    throw Error(info.error || 'Runner 请求失败（' + response.status + '）');
  }
  return response.json();
}

type ObserverAccess = {format: string; sessionId: string; observerToken: string};
const loadReport = (id: string, signal?: AbortSignal) => request<unknown>('/runs/' + id + '/report', {signal});
const replayHash = /^#runner-replay=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})&event=(\d{1,16})$/;

export function RunnerReplayLink({hash, open}: {
  hash: string; open: (load: () => Promise<unknown>, signal: AbortSignal, seq: number) => Promise<void>;
}) {
  const target = replayHash.exec(hash);
  const id = target?.[1], seq = Number(target?.[2]);
  const session = useConsoleSession(!!id);
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!id || !Number.isSafeInteger(seq) || !session.authenticated) return;
    const controller = new AbortController();
    const {signal} = controller;
    setProblem('');
    open(() => loadReport(id, signal), signal, seq).then(() => {
      if (!signal.aborted && location.hash === hash) {
        history.replaceState(history.state, '', location.pathname + location.search);
        window.dispatchEvent(new Event('hashchange'));
      }
    }).catch(error => { if (!signal.aborted) setProblem(message(error)); });
    return () => controller.abort();
  }, [hash, id, seq, open, session.authenticated, attempt]);
  if (!id) return <p role="alert">回放链接无效。</p>;
  if (!Number.isSafeInteger(seq)) return <p role="alert">回放事件序号无效。</p>;
  if (!session.loading && !session.authenticated && !session.configured) return <p role="alert">{session.error || '请通过已配置登录的 Console 打开回放。'}</p>;
  return problem ? <p className="mc-agent-empty" role="alert">{problem} <button type="button" className="mc-pill"
    onClick={() => setAttempt(n => n + 1)}>重试</button></p> : <p className="mc-agent-empty" role="status">正在打开事件快照…</p>;
}

type OrderSnapshot = {
  status: keyof typeof orderStatus;
  consumedQuantity: number;
  evidenceCount: number;
  commandCount: number;
  verification: {tick: number; agentName: string; seq?: number} | null;
};
type RestockReport = {
  sourceRunId: string;
  replenishment: NonNullable<MaintenanceContention['replenishment']>;
  orders: {
    id: string; equipmentId: string; partId: string;
    before: OrderSnapshot; after: OrderSnapshot; evidenceMatches: boolean; commandsMatch: boolean;
  }[];
};

function OrderCell({value, verificationLink, inherited = false}: {
  value: OrderSnapshot; verificationLink: React.ReactNode; inherited?: boolean;
}) {
  return <td>
    <strong>{orderStatus[value.status] || value.status}</strong> · 消耗 {value.consumedQuantity} 件
    <small>{value.evidenceCount} 条证据 · {value.commandCount} 条命令回执</small>
    <small>{value.verification
      ? `T+${value.verification.tick} · ${value.verification.agentName} 独立复核`
      : '尚无独立复核记录'}</small>
    {inherited ? <small>沿用缺件时的复核</small> : verificationLink}
  </td>;
}

function RestockComparison({runId, busy, separateTab, openEvent}: {
  runId: string; busy: boolean; separateTab: boolean;
  openEvent: (id: string, seq: number, onError: (message: string) => void) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<RestockReport>();
  const [problem, setProblem] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [eventError, setEventError] = useState('');
  function eventLink(id: string, seq: number | undefined, label: string) {
    if (seq === undefined) return null;
    if (separateTab) return <a className="mc-pill" href={'/#runner-replay=' + id + '&event=' + seq}
      target="_blank" rel="noopener" aria-label={label + '（新标签页）'}>{label}</a>;
    return <button type="button" className="mc-pill" disabled={busy} onClick={() => {
      setEventError(''); void openEvent(id, seq, setEventError);
    }}>{label}</button>;
  }
  useEffect(() => {
    if (!open || data) return;
    const controller = new AbortController();
    request<RestockReport>('/runs/' + runId + '/restock-comparison', {signal: controller.signal})
      .then(report => { if (!controller.signal.aborted) setData(report); })
      .catch(error => { if (!controller.signal.aborted) setProblem(message(error)); });
    return () => controller.abort();
  }, [open, data, runId, attempt]);
  const receipt = data?.replenishment;
  const target = data?.orders.find(order => order.id === receipt?.orderId);
  return <details className="mc-restock-comparison" onToggle={event => {
    setOpen(event.currentTarget.open);
    setProblem('');
  }}>
    <summary>补货前后对照</summary>
    {open && (data && receipt && target ? <>
      <p>T+{receipt.tick} 为{equipmentName(target.equipmentId)}补入 {receipt.quantity} 件备件 <code>{target.partId}</code>
        <small>批次 <code>{receipt.batchId}</code> · {eventLink(data.sourceRunId, receipt.stockoutSeq, '缺件事件 #' + receipt.stockoutSeq)}</small>
      </p>
      {data.orders.map(order => <table key={order.id}>
        <caption>{equipmentName(order.equipmentId)}维修工单 <code>{order.id}</code></caption>
        <thead><tr><th scope="col">缺件时</th><th scope="col">续跑归档时</th></tr></thead>
        <tbody><tr>
          <OrderCell value={order.before} verificationLink={eventLink(data.sourceRunId, order.before.verification?.seq, '查看复核快照')}/>
          <OrderCell value={order.after} verificationLink={eventLink(runId, order.after.verification?.seq, '查看复核快照')}
            inherited={!!order.before.verification && order.evidenceMatches}/>
        </tr></tbody>
        {order.before.status === 'accepted' && <tfoot><tr><td colSpan={2}>
          验收证据{order.evidenceMatches ? '一致' : '有变化'} · 命令回执{order.commandsMatch ? '一致' : '有变化'}
        </td></tr></tfoot>}
      </table>)}
      {eventError && <p role="alert">{eventError}</p>}
    </> : problem ? <div role="alert">{problem} <button type="button" className="mc-pill" onClick={() => {
      setProblem(''); setAttempt(n => n + 1);
    }}>重试</button></div> : <p role="status">正在读取两份归档…</p>)}
  </details>;
}

export function RunnerPanel({
  active, canObserve, separateTab, openReplay, openObserver,
}: {
  active: boolean;
  canObserve: boolean;
  separateTab: boolean;
  openReplay: (load: () => Promise<unknown>, eventSeq?: number) => Promise<void>;
  openObserver: (access: ObserverAccess, sceneRuntime?:unknown) => Promise<void>;
}) {
  const [runners, setRunners] = useState<Runner[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [runnerId, setRunnerId] = useState('');
  const [config, setConfig] = useState(defaults);
  const [timeoutEdited, setTimeoutEdited] = useState(false);
  const session = useConsoleSession(active);
  const authenticated = session.authenticated;
  const [label, setLabel] = useState('');
  const [revoking, setRevoking] = useState('');
  const [enrollment, setEnrollment] = useState<{runnerId: string; runnerToken: string}>();
  const [problem, setProblem] = useState('');
  const [actionProblem, setActionProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingStart = useRef<{signature: string; requestId: string} | null>(null);
  const runner = runners.find(item => item.runnerId === runnerId);
  const caps = runner?.capabilities;

  useEffect(() => {
    if (!active || !authenticated) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const [registry, history] = await Promise.all([
          request<{runners: Runner[]}>('/runners', {signal: controller.signal}),
          request<{runs: Run[]}>('/runs', {signal: controller.signal}),
        ]);
        if (controller.signal.aborted) return;
        setRunners(registry.runners);
        setRuns(history.runs);
        setProblem('');
        setRunnerId(current => registry.runners.some(item => item.runnerId === current)
          ? current : registry.runners.find(item => item.online)?.runnerId || registry.runners[0]?.runnerId || '');
      } catch (error) {
        if (!controller.signal.aborted) setProblem(message(error));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 1000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, authenticated]);

  async function perform(task: () => Promise<void>, onError: (error: string) => void = setActionProblem) {
    setBusy(true);
    setActionProblem('');
    try {
      await task();
    } catch (error) {
      onError(message(error));
    } finally {
      setBusy(false);
    }
  }

  function upsert(run: Run) {
    setRuns(current => [run, ...current.filter(item => item.runId !== run.runId)]);
  }

  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (!caps || !runner?.online || busy) return;
    await submitRun('/runs', {runnerId, config: matchingConfig(config, caps, timeoutEdited)});
  }

  async function submitRun(route: string, draft: {runnerId?: string; config?: RunConfig}) {
    const signature = JSON.stringify([route, draft]);
    if (pendingStart.current?.signature !== signature) {
      const requestId = globalThis.crypto.randomUUID?.()
        ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      pendingStart.current = {signature, requestId};
    }
    const requestId = pendingStart.current.requestId;
    await perform(async () => {
      const result = await request<Run>(route, {
        method: 'POST', body: JSON.stringify({...draft, requestId}),
      });
      pendingStart.current = null;
      upsert(result);
    });
  }

  function stop(run: Run) {
    return perform(async () => upsert(await request<Run>('/runs/' + run.runId + '/cancel', {method: 'POST'})));
  }

  function replay(run: Run, download: boolean) {
    return perform(async () => {
      const load = () => loadReport(run.runId);
      if (!download) {
        await openReplay(load);
        return;
      }
      const report = await load();
      const url = URL.createObjectURL(new Blob([JSON.stringify(report)], {type: 'application/json'}));
      const link = document.createElement('a');
      link.href = url;
      link.download = '3dbox-runner-' + run.runId + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function observe(run: Run) {
    return perform(async () => {const sceneRuntime=run.sceneRelease?await request('/runs/'+run.runId+'/scene'):undefined;await openObserver(await request<ObserverAccess>('/runs/'+run.runId+'/observer',{method:'POST'}),sceneRuntime)});
  }

  async function enroll(event: React.FormEvent) {
    event.preventDefault();
    await perform(async () => {
      setEnrollment(await request('/runners', {method: 'POST', body: JSON.stringify({label})}));
      setLabel('');
    });
  }

  const shown = caps && matchingConfig(config, caps, timeoutEdited);
  return <section className="mc-runner-panel" aria-label="Runner 实验">
    {!authenticated&&<p role="status">{session.loading?'正在检查登录状态…':session.error||'请联系管理员配置 Console 登录账号。'}</p>}
    <form className="mc-runner-form" onSubmit={start}>
      <label>Runner<select value={runnerId} onChange={event => setRunnerId(event.target.value)} disabled={!runners.length}>
        {!runners.length && <option value="">暂无 Runner</option>}
        {runners.map(item => <option value={item.runnerId} key={item.runnerId}>
          {item.label} · {item.online ? '在线' : '离线'}
        </option>)}
      </select></label>
      {shown && caps && <>
        {([
          ['场景', 'sceneId', caps.scenes], ['物理模式', 'physics', caps.physics],
          ['调度策略', 'strategy', caps.strategies], ['故障模式', 'fault', caps.faults],
        ] as const).map(([name, field, choices]) => <label key={field}>{name}
          <select value={shown[field]} onChange={event => setConfig({...shown, [field]: event.target.value})}>
            {choices.map(choice => <option value={choice} key={choice}>{optionLabels[choice] || choice}</option>)}
          </select>
        </label>)}
        {caps.equipmentCommandScenes?.includes(shown.sceneId) && <label>设备执行方式
          <select value={shown.equipmentCommands ? 'equipment' : 'task'}
            onChange={event => setConfig({...shown, equipmentCommands: event.target.value === 'equipment'})}>
            <option value="task">通用任务动作</option>
            <option value="equipment">设备工单</option>
          </select>
        </label>}
        {([
          ['种子', 'seed', 0, 4294967295], ['协调器数量', 'coordinators', 1, caps.maxCoordinators],
          ['最大步数', 'maxTicks', 1, 10000], ['时间上限（秒）', 'timeoutSeconds', 2, 300],
        ] as const).map(([name, field, min, max]) => <label key={field}>{name}
          <input required type="number" min={min} max={max} value={Number.isNaN(shown[field]) ? '' : shown[field]}
            onChange={event => {
              if (field==='timeoutSeconds') setTimeoutEdited(true);
              setConfig({...shown, [field]: event.target.valueAsNumber});
            }}/>
        </label>)}
      </>}
      <button type="submit" className="mc-pill violet" disabled={busy || !runner?.online || !!problem}>启动实验</button>
    </form>
    {problem && <p role="status">{problem}</p>}
    {actionProblem && <p role="alert">{actionProblem}</p>}
    <h2>运行记录</h2>
    {runs.length === 0 && <p>暂无运行记录。</p>}
    <ul className="mc-runner-runs">{runs.map(run => <li key={run.runId}>
      <div><strong>{run.sceneRelease?.name || optionLabels[run.config.sceneId] || run.config.sceneId}</strong>
        <small>{runners.find(item => item.runnerId === run.runnerId)?.label || run.runnerId} · {run.runId.slice(0, 8)}{run.config.equipmentCommands && ' · 设备工单'}</small>
        {run.sceneRelease&&<small>场景版本 {run.sceneRelease.releaseId.slice(0,12)} · World {run.sceneRelease.worldDigest.slice(0,12)}</small>}
        {run.restockFromRunId && <small>从 {run.restockFromRunId.slice(0, 8)} 补货续跑</small>}
      </div>
      <div><span>{statuses[run.status] || run.status}</span>
        {run.progress && <small>第 {run.progress.tick} 步 · 任务 {run.progress.completedTasks}/{run.progress.totalTasks}</small>}
        {run.reason && <small>{errors[run.reason] || run.reason}</small>}
        {run.replayError && run.replayError !== run.reason && <small>{errors[run.replayError] || run.replayError}</small>}
      </div>
      <div className="mc-runner-actions">
        {['queued', 'starting', 'running'].includes(run.status) &&
          <button type="button" className="mc-pill" disabled={busy} onClick={() => void stop(run)}>停止</button>}
        {run.canObserve && <button type="button" className="mc-pill" disabled={busy || !canObserve}
          onClick={() => void observe(run)}>查看实时仿真</button>}
        {run.canRestock && <button type="button" className="mc-pill" disabled={busy || !runners.some(r => r.runnerId === run.runnerId && r.online)}
          onClick={() => void submitRun('/runs/' + run.runId + '/restock', {})}>补货续跑</button>}
        {run.hasReplay && <>
          <button type="button" className="mc-pill" disabled={busy} onClick={() => void replay(run, false)}>打开回放</button>
          <button type="button" className="mc-pill" disabled={busy} onClick={() => void replay(run, true)}>下载回放</button>
        </>}
      </div>
      {run.hasReplay && run.restockFromRunId && <RestockComparison runId={run.runId} busy={busy} separateTab={separateTab}
        openEvent={(id, seq, onError) => perform(() => openReplay(() => loadReport(id), seq), onError)}/>}
    </li>)}</ul>
    <details>
      <summary>外部 Runner 接入</summary>
      <form className="mc-runner-form" onSubmit={enroll}>
        <label>Runner 名称<input required maxLength={60} value={label}
          onChange={event => setLabel(event.target.value)}/></label>
        <button type="submit" className="mc-pill" disabled={busy || !authenticated}>签发接入凭据</button>
      </form>
      {!!authenticated && runners.some(item => item.runnerId !== 'builtin') && <ul className="mc-runner-runs">
        {runners.filter(item => item.runnerId !== 'builtin').map(item => <li key={item.runnerId}>
          <div><strong>{item.label}</strong><small>{item.online ? '在线' : '离线'}</small></div>
          {revoking === item.runnerId ? <div className="mc-runner-actions">
            <span>撤销会停止该 Runner 的当前实验。</span>
            <button type="button" className="mc-pill" disabled={busy} onClick={() => void perform(async () => {
              await request('/runners/' + item.runnerId, {method: 'DELETE'});
              setRunners(current => current.filter(runner => runner.runnerId !== item.runnerId));
              if (enrollment?.runnerId === item.runnerId) setEnrollment(undefined);
              setRevoking('');
            })}>确认撤销</button>
            <button type="button" className="mc-pill" onClick={() => setRevoking('')}>返回</button>
          </div> : <button type="button" className="mc-pill" onClick={() => setRevoking(item.runnerId)}>撤销接入</button>}
        </li>)}
      </ul>}
      {enrollment && <div>
        <p>请将这组凭据配置在外部 Runner 上。</p>
        <label>Runner ID<input readOnly value={enrollment.runnerId}/></label>
        <label>Runner Token<input readOnly value={enrollment.runnerToken}/></label>
        <button type="button" className="mc-pill" onClick={() => setEnrollment(undefined)}>关闭凭据</button>
      </div>}
    </details>
  </section>;
}
