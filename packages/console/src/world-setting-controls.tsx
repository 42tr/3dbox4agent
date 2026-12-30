import React, {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {CaretRight} from '@phosphor-icons/react';
import {FlightSceneFields,SavedSceneActions,type TaskSceneMenu} from './task-scene-menu';
import {
  defaultWorldSettings, GARDEN_MAZE_ID, settingsBlock, settingsMessage, settingsOptions, validateSettings,
  type SettingField, type SettingSelect, type SettingsContext, type SettingsResult,
} from './world-settings';

type Operation = 'restart' | 'dispatch';
type SceneLayout = {
  worldSize?: number;
  obstacles: {x:number;y:number;w:number;h:number}[];
  agents: {label?:string;role:string;count:number}[];
  tasks: {name:string;target?:number[]}[];
};
type Props = {
  context?: SettingsContext;
  menu: TaskSceneMenu;
  standalone: boolean;
  runtimeControls?: React.ReactNode;
  previewScene?: (id:string) => SceneLayout | undefined;
  edit: (key:string,field:SettingField,value:string) => SettingsResult;
  submit: (key:string,operation:Operation) => Promise<SettingsResult>;
  global: () => void;
  live: () => void;
};

const sceneGroups = [
  ['花园迷宫', 'garden-'],
  ['工业园区', 'industrial-park-'],
  ['月球基地', 'lunar-'],
  ['海岸演练', 'shore-'],
] as const;
const groupedScenarios = sceneGroups.map(([name,prefix]) => ({
  name,
  options:settingsOptions.scenario.filter(([id]) => id.startsWith(prefix)),
}));
const otherScenarios = settingsOptions.scenario.filter(([id]) =>
  !sceneGroups.some(([,prefix]) => id.startsWith(prefix)));
const settingsLabel = (key:SettingSelect,value:string) =>
  settingsOptions[key].find(([option]) => option === value)?.[1] || value;
const advancedFields = [
  'policy', 'routePolicy', 'riskPolicy', 'linkProfile', 'radioVisibility', 'bandwidthProfile',
] as const;

function ScenarioPreview({scene}:{scene:SceneLayout}) {
  const size = scene.worldSize ?? 100;
  const count = scene.agents.reduce((total,group) => total + group.count,0);
  return <section className="mc-scenario-preview" aria-label="下次运行场景预览">
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="场景示意图，灰色为障碍，金色为任务目标">
      {scene.obstacles.map(({x,y,w,h},i) => <rect key={i} x={x} y={y} width={w} height={h} fill="#65758b"/>)}
      {scene.tasks.map(({target},i) => target && <circle key={i} cx={target[0]} cy={target[1]} r={size*.029}
        fill="#ffd484" stroke="#40372c" strokeWidth={size*.009}/>)}
    </svg>
    <div>
      <strong>{size} × {size} m · {count} 台设备 · {scene.tasks.length} 项任务</strong>
      <p>{scene.agents.map((group,i)=><span key={i}>{group.label || group.role}×{group.count}</span>)}</p>
      <details>
        <summary>任务目标</summary>
        <ul>{scene.tasks.map((t,i)=><li key={i}>{t.name}</li>)}</ul>
      </details>
    </div>
  </section>;
}

export function WorldSettingControls({context,menu,standalone,runtimeControls,previewScene,edit,submit,global,live}:Props) {
  const flight = menu.flight;
  const scenario = context?.focused || flight ? undefined : context?.values.scenario;
  const preview = React.useMemo(() => scenario && previewScene?.(scenario),[scenario,previewScene,context?.customLabel,context?.taskSceneId]);
  const [pending,setPending] = useState<Operation | null>(null);
  const [feedback,setFeedback] = useState<{message:string; error?:boolean}>();
  const alive = useRef(true);
  const dispatchField = useRef<HTMLSelectElement>(null);
  const dispatchButton = useRef<HTMLButtonElement>(null);
  const restoreDispatchFocus = useRef(false);
  const dispatchChanged = !!context?.current && context.values.dispatchMode !== context.current.dispatchMode;
  useEffect(() => {
    alive.current = true;
    return () => {alive.current = false};
  },[]);
  useLayoutEffect(() => {
    const select = dispatchField.current;
    if (dispatchChanged && select && document.activeElement === select) select.scrollIntoView({block:'nearest'});
  },[dispatchChanged]);
  useLayoutEffect(() => {
    if(pending!==null||!restoreDispatchFocus.current)return;
    restoreDispatchFocus.current=false;
    if(document.activeElement===document.body&&dispatchField.current?.closest('dialog')?.open){
      dispatchField.current.focus();
    }
  },[pending,dispatchChanged]);
  if (!context) return null;

  const {key,current,values} = context;
  const garden = (values.scenario==='_custom'?context.draftScene?.id:values.scenario) === GARDEN_MAZE_ID;
  const block = settingsBlock(context,'edit');
  const disabled = !!block || pending !== null || menu.pending;
  const invalid = validateSettings(context);
  const dispatchBlock = settingsBlock(context,'dispatch');
  const restartBlock = settingsBlock(context,'restart');
  const seedError = invalid === 'invalid_seed' && !block;
  const advancedOverrides = advancedFields.filter(field => values[field] !== defaultWorldSettings[field]).length;
  const validation = menu.error || menu.route?.error || (!flight&&invalid&&!block ? settingsMessage(invalid) : '');
  const status = menu.pending ? '正在读取任务场景…' : feedback?.message || (!flight&&context.notice) || (context.busy ? '正在处理世界操作…' : '');

  function change(field:SettingField,value:string) {
    if (field==='scenario') {
      const item = menu.rows.find(row=>row.id===value);
      if (item) {setFeedback(undefined);void menu.choose(item);return}
    }
    const result = edit(key,field,value);
    if (result.ok&&field==='scenario') menu.clear();
    setFeedback(result.ok ? undefined : {message:settingsMessage(result.reason),error:true});
  }

  async function send(operation:Operation) {
    if (disabled || menu.removing) return;
    if (flight) {
      if (operation==='restart'&&!restartBlock&&!validation) menu.start();
      return;
    }
    if (operation === 'restart' ? restartBlock || invalid : dispatchBlock || !dispatchChanged) return;
    const restoreFocus = operation==='dispatch'&&document.activeElement===dispatchButton.current;
    setPending(operation);
    setFeedback({message:operation === 'restart' ? '正在创建新的运行…' : '正在切换指挥方式…'});
    try {
      const result = await submit(key,operation);
      if (alive.current&&result.ok&&restoreFocus) restoreDispatchFocus.current=true;
      if (alive.current) setFeedback(result.ok
        ? {message:operation === 'restart' ? '新的运行已就绪。' : '指挥方式已切换。'}
        : {message:settingsMessage(result.reason),error:true});
    } catch {
      if (alive.current) setFeedback({message:settingsMessage(),error:true});
    } finally {
      if (alive.current) setPending(null);
    }
  }

  function field(id:SettingSelect,title:string) {
    const locked = garden && id==='executionMode';
    return <label>{title}
      <select name={id} disabled={locked} value={locked?'primitive':values[id]} ref={id==='dispatchMode'?dispatchField:undefined}
        onChange={event => change(id,event.target.value)}>
        {locked?<option value="primitive">定向移动 · 禁止自动寻路</option>:settingsOptions[id].map(([value,name]) => <option key={value} value={value}>{name}</option>)}
      </select>
    </label>;
  }

  return <section className="mc-world-settings" id="world-settings" data-anchor="world-settings" aria-label="场景与世界设置">
    <form noValidate onSubmit={event => {event.preventDefault();void send('restart')}}>
      <div className="mc-settings-content">
        {!standalone && <h2 className="mc-settings-title" tabIndex={-1}>场景与世界设置</h2>}
        <section className="mc-settings-current" aria-labelledby="world-current-title">
          <div className="mc-settings-current-head">
            <h3 id="world-current-title" aria-label="当前查看的世界">当前</h3>
            <p>{current?.name ?? '尚未连接世界服务'}</p>
            {current && <code>T+{current.tick}</code>}
            {runtimeControls}
          </div>
          {current ? <dl>
            <div><dt>种子</dt><dd>{current.seed}</dd></div>
            <div><dt>执行</dt><dd>{settingsLabel('executionMode',current.executionMode)}</dd></div>
            <div><dt>指挥</dt><dd>{settingsLabel('dispatchMode',current.dispatchMode)}</dd></div>
            <div><dt>分配</dt><dd>{settingsLabel('policy',current.policy)}</dd></div>
            <div><dt>物理</dt><dd>{settingsLabel('physicsMode',current.physicsMode)}</dd></div>
          </dl> : <p className="mc-settings-note">仅编辑下次连接配置。</p>}
          {context.networkSummary && <p className="mc-settings-note">{context.networkSummary}</p>}
        </section>

        <div className="mc-settings-next">
          <h3 id="world-next-title" tabIndex={-1}>{flight?'无人机训练配置':'下次连接或重开时生效'}</h3>
          {block && block !== 'busy' && <p className="mc-settings-notice">
            {settingsMessage(block)}
            {block === 'agent_view' && <button type="button" className="mc-pill" onClick={global}>返回全局视图</button>}
          </p>}
          <fieldset className="mc-settings-grid mc-settings-basic" disabled={disabled} aria-labelledby="world-next-title">
            <label>任务场景
              <select name="scenario" title="在场景编辑器中选择「文件 → 保存为任务场景」可添加自建场景" value={menu.value} onChange={event => change('scenario',event.target.value)}>
                {!!menu.rows.length&&<optgroup label="我的任务场景">
                  {menu.rows.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
                </optgroup>}
                {groupedScenarios.map(({name,options}) => <optgroup key={name} label={name}>
                  {options.map(([value,label]) => <option key={value} value={value}>{label}</option>)}
                </optgroup>)}
                {otherScenarios.map(([value,label]) => <option key={value} value={value}>{label}</option>)}
                {context.customLabel && (!context.taskSceneId || (values.scenario==='_custom'&&!menu.selected)) &&
                  <option value="_custom">{context.customLabel}</option>}
              </select>
            </label>
            {flight?<FlightSceneFields menu={menu}/>:<>
            <label>随机种子
              <input name="seed" type="number" min="0" max="4294967295" step="1" value={values.seed}
                aria-invalid={seedError || undefined}
                aria-describedby={seedError ? 'world-settings-validation' : undefined}
                onChange={event => change('seed',event.target.value)}/>
            </label>
            {preview && <ScenarioPreview key={scenario} scene={preview}/>}
            {field('executionMode','执行方式')}
            {field('dispatchMode','指挥方式')}
            {garden&&<p className="mc-inspector-note">派工后小车原地等待。在设备操作中按方向和距离移动，或从「Agent 接入」让 Agent 逐段控制。</p>}
            </>}
            <SavedSceneActions menu={menu}/>
          </fieldset>
          {!flight&&<details className="mc-settings-advanced">
            <summary>
              <CaretRight size={14} aria-hidden="true"/>
              <span>高级设置</span>
              <span className="mc-settings-advanced-meta">
                {advancedOverrides ? advancedOverrides + ' 项非默认' : '分配、导航与通信'}
              </span>
            </summary>
            <fieldset disabled={disabled}>
              <legend>分配与导航</legend>
              <div className="mc-settings-grid">
                {field('policy','分配策略')}
                {!garden&&field('routePolicy','地面寻路')}
                {field('riskPolicy','风险区域')}
              </div>
            </fieldset>
            <fieldset disabled={disabled}>
              <legend>通信模拟</legend>
              <div className="mc-settings-grid">
                {field('linkProfile','链路配置')}
                {field('radioVisibility','设备通信遮挡')}
                {field('bandwidthProfile','设备消息带宽')}
              </div>
              {values.linkProfile === 'long' && <p className="mc-settings-note">
                指令延迟 12 步，有效期 40 步。状态每 10 步上报，有效期 60 步。丢包率沿用场景配置。
              </p>}
            </fieldset>
          </details>}
        </div>
      </div>

      <footer className="mc-settings-apply">
        <p id="world-settings-validation" className="mc-settings-status is-error" role="status">{validation}</p>
        <p className={'mc-settings-status' + (feedback?.error ? ' is-error' : '')} role="status">{status}</p>
        {!flight && dispatchChanged && !block && <div className="mc-settings-dispatch">
          <p id="world-dispatch-note">{dispatchBlock ? settingsMessage(dispatchBlock) : '取消在途指令，已分配任务继续执行。'}</p>
          {dispatchBlock === 'history_view'
            ? <button type="button" className="mc-pill" onClick={live}>返回实时视图</button>
            : !dispatchBlock && <button type="button" className="mc-pill" ref={dispatchButton} disabled={disabled}
              aria-describedby="world-dispatch-note" onClick={() => void send('dispatch')}>仅切换当前指挥方式</button>}
        </div>}
        <div className="mc-settings-restart">
          <p id="world-restart-note">{flight?'独立训练，不影响当前世界。':'就绪后替换当前会话并暂停。回放请先导出。'}</p>
          {restartBlock && <p role="note">{settingsMessage(restartBlock)}</p>}
          <button className="mc-pill violet" type="submit" disabled={disabled || !!restartBlock || menu.removing || (flight ? !menu.route?.draft || !!menu.error : !!invalid)} aria-describedby="world-restart-note">
            {flight?'进入训练':pending === 'restart' ? '正在重新开始…' : '应用并重新开始'}
          </button>
        </div>
      </footer>
    </form>
  </section>;
}
