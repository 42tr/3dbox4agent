import {useMemo,useState} from 'react';
import {ArrowCounterClockwise,ArrowSquareOut,CheckCircle,Circle,DownloadSimple,Pause,Play,SkipBack,SkipForward,Stop} from '@phosphor-icons/react';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {api,explain,policies,saveFile,statuses} from './api';
import {Instructions,TokenNotice} from './connect-panel';
import {Commands} from './connections';
import {sceneReport,surveyRuntime} from './scene-replay';
import {baseline,conditionDetail,entries,locate,proximity} from './review';
import type {useLaunch} from './launch';
import type {useBoard,usePlayback} from './observation';

type Player=ReturnType<typeof usePlayback>;
type Board=ReturnType<typeof useBoard>;
type Launch=ReturnType<typeof useLaunch>;
const number=(x?:number,unit='')=>x!=null&&Number.isFinite(x)?Number(x.toFixed(2))+unit:'—';

export function PlaybackBar({player:p,live}:{player:Player;live:boolean}){
  if(!p.world)return null;
  return <div className="wb-player" aria-label="观察控制">
    <div className="wb-seek">
      <input type="range" aria-label="快照时间轴" min="0" max={p.last} step="1" value={p.index}
        aria-valuetext={'第 '+p.world.tick+' 步，修订 '+p.world.revision} onChange={e=>p.jump(Number(e.target.value))}/>
    </div>
    <div className="ev-line">
      <button className="ev-icon" aria-label="上一步" disabled={!p.index} onClick={()=>p.jump(p.index-1)}><SkipBack weight="fill"/></button>
      <button className="ev-primary" aria-label={p.atEnd?'从头回放':p.playing?'暂停画面':'播放画面'} onClick={p.toggle}>
        {p.atEnd?<ArrowCounterClockwise/>:p.playing?<Pause weight="fill"/>:<Play weight="fill"/>}
      </button>
      <button className="ev-icon" aria-label="下一步" disabled={p.index>=p.last} onClick={()=>p.jump(p.index+1)}><SkipForward weight="fill"/></button>
      <select aria-label="回放速度" value={p.speed} onChange={e=>p.rate(Number(e.target.value))}>
        {[.5,1,2,4].map(speed=><option key={speed} value={speed}>{speed}×</option>)}
      </select>
      <b>T+{String(p.world.tick).padStart(3,'0')}</b>
      <small>修订 {p.world.revision}</small><span className="ev-grow"/>
      {live?<button className="ev-text" onClick={p.live}>{p.index===p.last&&p.playing?'实时':'跟上实时'}</button>
        :<button className="ev-text" onClick={()=>p.jump(p.last)}>到结尾</button>}
    </div>
    {live&&<small>暂停和单步仅控制画面，Agent 仍在运行，计时继续。</small>}
  </div>;
}

const metrics={distance:'行驶里程',energy:'总能耗',time:'本轮用时',calls:'调用失败 / 总数',baseline:'参考策略',proximity:'就近派工'};
type Metric=keyof typeof metrics;
type InsightProps={trial:any;player:Player;calibration:any};

function Insights({trial,player,calibration}:InsightProps){
  const {film}=player;
  const [hidden,hide]=useState<Metric[]>([]);
  const [saving,setSaving]=useState(false);
  async function download(){
    setSaving(true);
    try{
      const packet=await surveyRuntime({run_id:trial.run_id,objective:film.proof?.objective},undefined,film.proof);
      saveFile('replay-'+trial.run_id+'.json',sceneReport(film.archive,packet));
    }finally{setSaving(false)}
  }
  const options=useMemo(()=>proximity(film.proof),[film.proof]);
  const first=options?.[0];
  const ref=baseline(trial,calibration);
  const summary=film.metrics;
  const failed=trial.conditions?.find((c:any)=>!c.done);
  const difference=ref&&(ref.delta===0?'步数相同':(ref.delta<0?'少用 ':'多用 ')+Math.abs(ref.delta)+' 步');
  const values={
    distance:number(summary?.distance,' m'),energy:number(summary?.energyUsed),
    time:number(trial.elapsed_seconds,' s'),calls:number(trial.tool_failures)+' / '+number(trial.tool_calls)
  };
  const visible=(key:Metric)=>!hidden.includes(key);
  const shown=(Object.keys(values) as (keyof typeof values)[]).filter(visible);
  const enabled=(Object.keys(metrics) as Metric[]).filter(k=>k==='baseline'?!!ref:k==='proximity'?!!first:true);
  const index=first?locate(film,first.revision,undefined):-1;
  return <section className="wb-insights" aria-label="本轮分析">
    <div className="ev-line ev-wrap">
      <strong data-grade={trial.verdict}>{statuses[trial.verdict]||trial.verdict} · {trial.tick} 步</strong>
      <span className="ev-grow"/>
      {film.archive&&<button className="ev-text" onClick={player.replay}>回放本轮</button>}
    </div>
    <div className="wb-reason">
      <p>{explain(trial.reason)}{failed?' · '+failed.label:''}</p>
      <details>
        <summary>分析指标</summary>
        <div className="wb-filters">
          {enabled.map(k=><label key={k} className="ev-check"><input type="checkbox" checked={visible(k)}
            onChange={()=>hide(prev=>prev.includes(k)?prev.filter(v=>v!==k):[...prev,k])}/>{metrics[k]}</label>)}
        </div>
        <small>仅调整本轮显示，验收条件和成绩保持不变。</small>
      </details>
    </div>
    {shown.length>0&&<div className="wb-measures">
      {shown.map(k=><div key={k}><small>{metrics[k]}</small><strong>{values[k]}</strong></div>)}
    </div>}
    {ref&&visible('baseline')&&<p>同用例参考策略「{policies[ref.policy]}」用时 {ref.tick} 步，{difference}。</p>}
    {first&&visible('proximity')&&<div className="wb-insight">
      <div className="ev-line ev-wrap">
        <strong>就近派工 {options.filter(c=>c.matched).length} / {options.length}</strong><span className="ev-grow"/>
        {index>=0&&<button className="ev-text" onClick={()=>player.jump(index)}><SkipBack/>定位这次选择</button>}
      </div>
      <p>T+{first.tick} 选择「{first.picked.name}」{first.picked.meters.toFixed(1)} m，
        {first.matched?'是当时最近的可选目标。':'最近的是「'+first.nearest.name+'」'+first.nearest.meters.toFixed(1)+' m。'}</p>
      <details>
        <summary>查看备选距离 · 不计入验收</summary>
        <small>只比较派工时同一台设备可选目标的直线距离，实际行程还受障碍物影响。</small>
        {options.map((option,i)=>{
          const frame=locate(film,option.revision,undefined);
          return <div className="wb-choice" key={i}>
            <button className="ev-text" disabled={frame<0} onClick={()=>player.jump(frame)}>T+{option.tick} · 第 {i+1} 次可比较的派工</button>
            {option.options.map(o=><div key={o.id} className="ev-line"><span>{o.id===option.picked.id?'✓ ':''}{o.name}</span>
              <span className="ev-grow"/>{o.meters.toFixed(1)} m</div>)}
          </div>;
        })}
      </details>
    </div>}
    <details className="wb-evidence"><summary>查看证据</summary>
      {trial.conditions?.map((c:any)=>{
        const frame=locate(film,c.revision,c.event_seq);
        const detail=conditionDetail(c,player.world);
        return <div key={c.code} className="ev-line ev-wrap">
          <span>{c.done?'✓':'×'} {c.label}{detail?' · '+detail:''}</span>
          {frame>=0&&<button className="ev-text" onClick={()=>player.jump(frame)}>定位 T+{c.tick}</button>}
        </div>;
      })}
      <div className="ev-line ev-wrap">
        {film.proof&&<button className="ev-text" onClick={()=>saveFile('evidence-'+trial.run_id+'.private.json',film.proof)}><DownloadSimple/>私有证据</button>}
        {film.archive&&<button className="ev-text" disabled={saving} onClick={download}><DownloadSimple/>下载回放</button>}
        {trial.archive_status==='ready'&&<a target="_blank" rel="noopener noreferrer" href={'/#run='+trial.run_id}>三维回放 <ArrowSquareOut/></a>}
      </div>
    </details>
  </section>;
}

function Timeline({player}:{player:Player}){
  const [chosen,highlight]=useState(-1),[all,showAll]=useState(true);
  const items=useMemo(()=>{
    const list=entries(player.film);
    return all?list:list.filter(t=>t.kind!=='read');
  },[player.film,all]);
  const latest=items.reduce((current:number,item,i)=>item.index>=0&&item.index<=player.index?i:current,-1);
  const atRevision=items.findIndex(t=>t.index===player.index&&t.kind!=='read');
  const index=player.playing?latest:items[chosen]?.index===player.index?chosen:atRevision>=0?atRevision:latest;
  const selected=items[index];
  const claim=selected?.kind==='claim'&&player.film.proof?.progress?.claims?.find((c:any)=>c.assigned_revision===selected.revision);
  const driver=claim&&player.world?.agents.find(a=>a.id===claim.agent_id);
  const choices=claim&&claim.observation?.tasks.filter((t:any)=>t.candidates?.some((a:any)=>a.id===claim.agent_id));
  return <div className="wb-events">
    <div className="ev-line ev-wrap"><h3>Agent 执行记录</h3><small>点击定位</small><span className="ev-grow"/>
      <label className="ev-check"><input type="checkbox" checked={all} onChange={()=>{highlight(-1);showAll(!all)}}/>显示观察</label>
    </div>
    {items.length===0&&<p>{all?'等待第一条观察或派工记录。':'等待派工和执行动作。'}</p>}
    {items.map((item,i)=><button key={i} className="ev-text" data-kind={item.kind}
      aria-current={i===index?'step':undefined} disabled={item.index<0} onClick={()=>{highlight(i);player.jump(item.index)}}>
      {item.kind==='done'?<CheckCircle weight="fill"/>:<Circle weight={i===index?'fill':'regular'}/>}
      <small>T+{item.tick}</small><span>{item.text}
        {i===index&&!player.playing&&driver&&choices?.length>0&&<small>{driver.name} · 可选 {choices.length} 项 · 修订 {selected.revision}</small>}
      </span>
    </button>)}
  </div>;
}

function StopTrial({id}:{id:string}){
  const [waiting,busy]=useState(false),[error,fail]=useState('');
  async function cancel(){
    if(!window.confirm('确认结束当前轮次？服务端会停止本轮并记录为已取消，其他轮次不受影响。'))return;
    busy(true);fail('');
    try{
      const route='/runs/v1/runs/'+id;
      const {control_epoch}=await api(route+'?view=panel');
      await api(route+'/commands/cancel_run',{control_epoch,request_id:randomUUID()});
    }catch(e:any){fail(e.message);busy(false)}
  }
  return <><button disabled={waiting} onClick={()=>void cancel()}><Stop/>结束本轮</button>
    {error&&<span role="alert">{error}</span>}</>;
}

type Props={launch:Launch;board:Board;player:Player;change:()=>void;back:()=>void;history:()=>void;calibration:any};
export function Monitor({launch,board,player,change,back,history,calibration}:Props){
  const {active,error,issued,playing,busy}=launch;
  const {trial,all,data}=board;
  const {film,world}=player;
  if(!active)return null;
  const done=data&&data.finished===data.expected;
  const waiting=!trial?.run_id&&!done;
  const status=done?'测试结束':board.live?'Agent 执行中':playing?'示例启动中':'等待 Agent 领取';
  const disabled=busy||playing||!!issued;
  const objective=film.proof?.objective;
  const total=objective?.mode==='decision'?2:objective?.requirements?.min_completed;
  const count=world?.tasks.filter((t:any)=>t.status==='done').length??0;
  const minimum=world&&objective?.mode==='goals'&&total<world.tasks.length;
  return <>
    <div className="wb-scroll">
      <div className="ev-line ev-wrap"><h2 role="status">{status}</h2><span className="ev-grow"/>
        {data&&<small>{data.finished} / {data.expected} 结束</small>}
      </div>
      <div className="wb-status"><span className="wb-dot"/>{active.candidate.agent_name} · {active.candidate.agent_version}</div>
      {board.error&&<p role="alert" className="ev-alert">{board.error}</p>}
      {error&&<p role="alert" className="ev-alert">{error}</p>}
      {all.length>1&&<label>查看轮次<select value={board.chosen} onChange={e=>board.select(e.target.value)}>
        <option value="">跟随当前轮次 · {trial?.case_id}</option>
        {all.map(t=><option value={t.id} key={t.id}>{t.case_id} · {statuses[t.verdict||t.status]||t.status}</option>)}
      </select></label>}
      {waiting?<Instructions launch={launch}/>:<>
        <TokenNotice launch={launch}/>
        {trial?.verdict&&<Insights key={trial.id} trial={trial} player={player} calibration={calibration}/>}
        {world&&<div className="wb-progress" aria-label="当前快照进度"><div className="ev-line">
          <strong>画面进度</strong><span className="ev-grow"/><span>已完成 {count}{minimum?' 项 · 至少需要 '+total:' / '+(total??world.tasks.length)} 项</span>
        </div><progress value={Math.min(count,total??world.tasks.length)} max={total??world.tasks.length}/></div>}
        {film.errors.length>0&&<p role="alert" className="ev-alert">{film.errors.join(' ')}
          <button onClick={player.reload}>重试</button></p>}
        {film.partial&&<p>归档缺少早期快照，部分事件无法定位。</p>}
        {trial?.verdict&&trial.archive_status!=='ready'&&<p>{trial.archive_status==='pending'?'正在生成回放…':'本轮没有完整回放，请核对验收证据。'}</p>}
        <Timeline key={trial?.run_id} player={player}/>
        {!done&&active.config.mode!=='demo'&&<details className="ev-connect"><summary>断线恢复与接入命令</summary>
          <Commands candidate={active.candidate} batchId={active.id} initialPath={active.config.path} onPath={launch.updatePath}/>
        </details>}
      </>}
    </div>
    <footer className="wb-next ev-line ev-wrap">
      <button className="ev-text" disabled={disabled} onClick={history}>专业评测</button><span className="ev-grow"/>
      {done?<><button disabled={disabled} onClick={back}>修改场景</button>
        <button disabled={disabled} onClick={change}>修改 Agent</button>
        <button className="ev-primary" disabled={disabled} onClick={launch.again}>再次测试</button></>
        :trial?.status==='running'&&trial.run_id?<StopTrial key={trial.run_id} id={trial.run_id}/>
        :<button disabled={disabled} onClick={change}>更换接入</button>}
    </footer>
  </>;
}
