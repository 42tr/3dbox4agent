import {useEffect,useRef,useState} from 'react';
import {ArrowRight,Flask,LockSimple,Play,UploadSimple} from '@phosphor-icons/react';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import Bundle from '../../../scene-core/src/bundle.js';
import {assetBytes} from '../scene-editor/storage';
import {rules,operators,devices,type Condition} from '../scene-editor/task-flow-model';
import {loginUrl,useConsoleSession} from '../console-session';
import {alreadyPublished,api,explain,policies,publishCopy,saveFile,statuses} from './api';
import {cases,compile,describe,short,source,type Source} from './model';
import type {EditorProps} from './graph';
import {PublicView} from './inspector';
import {AccessPanel,type Access} from './access';

type Props={editor:EditorProps;doc:any;save:(signal:AbortSignal)=>Promise<string>;published:(id:string,calibration:any)=>void;compact?:boolean;setBusy:(b:boolean)=>void};
function TrialMatrix({job,name}:{job:any;name:(id:string)=>string}){
  const [selected,setSelected]=useState(0);
  const chosen=job.results[selected];
  const options=chosen?.choice?.options;
  return <>
    <div className="ev-line"><h3>基线对照</h3><span className="ev-grow"/><b data-grade={job.status}>{statuses[job.status]}</b><span>{job.completed} / {job.total}</span></div>
    <progress value={job.completed} max={job.total}/>
    {job.error&&<div className="ev-alert" role="alert">{explain(job.error)}</div>}
    {job.results.length>0&&<>
      <div className="ev-scroll"><table aria-label="校题矩阵">
        <thead><tr><th>种子</th><th>参考策略</th><th>{options?'顺序':'开放'}</th><th>{options?'触发电量':'同时作业'}</th><th>步数</th><th>判定</th></tr></thead>
        <tbody>{job.results.map((r:any,i:number)=><tr key={i} data-active={i===selected} onClick={()=>setSelected(i)}>
          <td>{r.seed}</td><td><button className="ev-text" onClick={()=>setSelected(i)}>{policies[r.policy]}</button></td>
          <td>{r.choice?r.reverse?'反序':'正序':'T+'+(r.first_offer?.tick??'—')}</td>
          <td>{r.choice?(r.choice.battery_milli_percent/1000)+'%':r.overlap_ticks.length+' 步'}</td>
          <td>{r.tick}</td><td data-grade={r.verdict}>{statuses[r.verdict]}</td>
        </tr>)}</tbody>
      </table></div>
      {chosen&&<div className="ev-help">
        <strong>{policies[chosen.policy]} · {explain(chosen.reason)}</strong>
        {chosen.first_zone_hit&&<p>T+{chosen.first_zone_hit.tick} · {chosen.first_zone_hit.agent_id} 进入禁区，坐标 ({chosen.first_zone_hit.position.join(', ')})。</p>}
        {options&&<p>T+{chosen.choice.tick} · 同时开放 {options.map((o:any)=>o.name).join(' / ')}，选择「{name(chosen.choice.selected)}」。</p>}
        <p>{chosen.conditions.map((c:any)=>(c.done?'✓ ':'× ')+c.label).join('  ·  ')}</p>
        {chosen.first_offer&&<details><summary>首次开放时的真实观察</summary><pre>{JSON.stringify(chosen.first_offer.observation,null,2)}</pre></details>}
        {chosen.choice?.observation&&<details><summary>决策点的真实观察</summary><pre>{JSON.stringify(chosen.choice.observation,null,2)}</pre></details>}
      </div>}
    </>}
  </>;
}
function Changes({changes,doc,name}:{changes:any;doc:any;name:(id:string)=>string}){
  const label=(id:string)=>[...doc.tasks,...doc.entities,...(doc.world.taskFlow?.nodes||[])].find((i:any)=>i.id===id)?.name||name(id);
  const condition=(c:any)=>{
    const value=c.kind==='near'?'距'+(c.targetEntityId?label(c.targetEntityId):'('+c.x+', '+c.z+')')+' ≤ '+c.radius+' 米'
      :c.kind==='device'?devices[c.state]:rules[c.kind as Condition]+' '+operators[c.op]+' '+c.value+(c.kind==='battery'?'%':'');
    return (c.agentId?label(c.agentId)+' ':'')+value;
  };
  const describe=(block:any)=>block.conditions.map(condition).join(block.match==='any'?' 或 ':' 且 ');
  const list=(arr:any[])=>arr.map(n=>n.name).join('、')||'无';
  const edge=(item:any)=>label(item.from)+' → '+label(item.to);
  return <>
    <p>开放条件 · {changes.start?describe(changes.start)+'，最多等待 '+changes.start.timeout+' 步':'立即开放'}</p>
    {changes.removed_nodes.filter((n:any)=>n.type==='branch').map((n:any)=><div className="ev-help" key={n.id}>
      <strong>移除自动分支「{n.name}」</strong>
      <p>原条件为{describe(n)}。这些条件不再过滤可选作业。</p>
      {changes.after_task&&<p>完成「{name(changes.after_task)}」后同时给出两个去向，由 Agent 按公开题面中的电量规则选择。</p>}
    </div>)}
    <p>保留作业 · {changes.task_ids.map(name).join('、')}</p>
    <p>新增作业 · {list(changes.added_tasks)}</p>
    <p>移除控制节点 · {list(changes.removed_nodes)}</p>
    <p>排除作业 · {list(changes.removed_tasks)}</p>
    <details><summary>核对替换的连线和依赖</summary>
      <p>原连线 · {changes.old_links?.map(edge).join('、')||'无'}</p>
      <p>原依赖 · {changes.removed_dependencies.map((item:any)=>item.depends_on.map((id:string)=>label(id)+' → '+label(item.id)).join('、')).join('、')||'无'}</p>
      <p>新连线 · {changes.new_links?.map(edge).join('、')||'无'}</p>
      {changes.after_task&&<p>新依赖 · 完成「{name(changes.after_task)}」后同时公开其余两个作业，由 Agent 选择。</p>}
    </details>
  </>;
}

export function Publication({doc,save,editor,published,setBusy,compact=false}:Props){
  const {d,lib,errors,select}=editor;
  const {name}=describe(d,lib);
  const [origin,setOrigin]=useState<Source>();
  const [ready,setReady]=useState(false);
  const [busy,working]=useState(false),[error,fail]=useState('');
  const [check,preview]=useState<any>(),[job,report]=useState<any>(),[confirm,accept]=useState(false);
  const session=useConsoleSession();
  const [access,configure]=useState<Access>();
  const controller=useRef<AbortController|undefined>(undefined);
  const publishing=useRef(randomUUID());
  const running=job?.status==='running';
  const count=cases(d).length*(d.mode==='decision'?2:1);
  const prefix='/evaluations/v1/';
  async function run(fn:(signal:AbortSignal)=>Promise<void>){
    if(controller.current&&!controller.current.signal.aborted)return;
    const abort=new AbortController();
    controller.current=abort;
    fail('');working(true);setBusy(true);
    try{await fn(abort.signal)}
    catch(e:any){if(!abort.signal.aborted)fail(e.message)}
    finally{if(!abort.signal.aborted){controller.current=undefined;working(false);setBusy(false)}}
  }
  async function preflight(s:Source,signal:AbortSignal,launch=false){
    const result=await api(prefix+'preflight',{draft:compile(d,s)},signal);
    preview(result);
    if(launch){await start(s,result.digest,signal);return}
    let id:string|null=null;
    try{id=localStorage.getItem('ev-check-'+result.digest)}catch{return}
    if(id&&/^[a-f0-9-]{36}$/.test(id)){
      const previous=await api(prefix+'calibrations/'+id,undefined,signal).catch(()=>null);
      if(previous?.digest===result.digest)report(previous);
    }
  }
  useEffect(()=>{
    if(errors.length||session.loading)return;
    void run(async signal=>{
      const s=await source(doc,d);signal.throwIfAborted();setOrigin(s);
      if(session.authenticated&&await alreadyPublished(s,signal)){setReady(true);await preflight(s,signal)}
    });
    return ()=>{controller.current?.abort();controller.current=undefined;setBusy(false)};
  },[session.authenticated,session.loading]);
  useEffect(()=>{
    if(!running)return;
    const abort=new AbortController();
    let handle:number;
    const refresh=async()=>{
      try{
        const latest=await api(prefix+'calibrations/'+job.id,undefined,abort.signal);
        if(abort.signal.aborted)return;
        report(latest);fail('');
        if(latest.status==='running')handle=window.setTimeout(refresh,650);
      }catch(e:any){if(!abort.signal.aborted){fail(e.message);handle=window.setTimeout(refresh,2500)}}
    };
    handle=window.setTimeout(refresh,400);
    return()=>{abort.abort();clearTimeout(handle)};
  },[job?.id,running]);
  function pin(){
    if(!origin)return;
    void run(async signal=>{
      const id=origin.copy?await publishCopy(origin,signal):await save(signal);
      if(id!==origin.release)throw Error('服务端场景与当前工程摘要不同，请检查保存的版本。');
      setReady(true);await preflight(origin,signal,compact);
    });
  }
  const file=origin?'practice-'+short(origin.release):'';
  function downloadScene(){
    if(!origin)return;
    void run(async signal=>{
      const bytes=await Bundle.exportBundle(origin.compiled,assetBytes);
      signal.throwIfAborted();
      saveFile(file+'.3dbox',new Blob([bytes as BlobPart],{type:'application/zip'}));
    });
  }
  async function start(s:Source,digest:string,signal:AbortSignal){
    accept(false);publishing.current=randomUUID();
    const next=await api(prefix+'calibrations',{draft:compile(d,s),digest,request_id:randomUUID()},signal);
    report(next);
    try{localStorage.setItem('ev-check-'+digest,next.id)}catch{/* The live report still works without storage. */}
  }
  function calibrate(){
    if(check&&origin)void run(signal=>start(origin,check.digest,signal));
  }
  function publish(){
    if(!confirm||job?.status!=='passed'||!check||!origin)return;
    void run(async signal=>{
      const release=await api(prefix+'releases',{draft:compile(d,origin),digest:check.digest,calibration_id:job.id,confirm_changes:true,request_id:publishing.current},signal);
      published(release.id,job);
    });
  }
  const matrix=job&&<TrialMatrix key={job.id} job={job} name={name}/>;
  const changes=check&&<Changes changes={check.changes} doc={origin?.document||doc} name={name}/>;
  return <div className={compact?'wb-publish wb-scroll':'ev-content'}>
    <div className="ev-grid">
      <section className="ev-card">
        <div className="ev-line"><h2>确认场景与作业</h2><span className="ev-grow"/><span>{count} 个用例</span></div>
        {errors.length>0?<><p>请先修复以下设置。草稿仍保留在本地。</p>{errors.map((e,i)=><button className="ev-rule" key={i} onClick={()=>select(e.pin)}>{e.text}<ArrowRight/></button>)}</>
        :!session.authenticated?<p>{session.loading?'正在检查登录状态…':<>校题与发布需要操作员权限。<a href={loginUrl()}>登录 Console</a></>}</p>:<>
          {origin&&<p>场景 · {origin.document.name} · <code title={origin.release}>{short(origin.release)}</code></p>}
          <AccessPanel onChange={configure}/>
          {access&&!access.publish&&<p>本机可继续编排和校题。正式发布前，请先开启“发布新题”。</p>}
          {!ready&&origin&&<>
            <p>{origin.copy?'原工程还没有作业。将所选题内作业和场景另存为独立副本，生成可运行版本。当前工程保持原样。':'当前场景尚无对应的已发布版本。将本地工程及模型保存至服务器，发布后用它生成独立试题。'}</p>
            <button disabled={busy} className="ev-primary" onClick={pin}><UploadSimple/>{compact?(origin.copy?'发布场景副本并校题':'保存发布场景并校题'):origin.copy?'发布试题场景副本':'保存并发布场景版本'}</button>
          </>}
          {ready&&check&&<>
            <p>试题派生版本 · <code title={check.derived.releaseId}>{short(check.derived.releaseId)}</code> · 下列调整仅在本题生效。</p>
            {compact?<details><summary>核对场景变更</summary>{changes}</details>:changes}
            <div className="ev-divider"/>
            <h3>真实仿真校题</h3>
            <p>{count} 个用例 × {check.policies.length} 种策略，共 {check.total} 轮。校题不调用模型，也不计入成绩。</p>
            <button disabled={busy||running} className="ev-primary" onClick={calibrate}><Play weight="fill"/>{running?'校题中…':job?'重新校题':'开始校题'}</button>
          </>}
          {busy&&<p role="status">正在核对版本…</p>}
        </>}
        {origin&&<details><summary>导出本地练习文件</summary>
          <p>将两份文件保存在同一目录。定义含种子和验收规则，仅用于自测。无需发布即可在本机运行。</p>
          <div className="ev-line ev-wrap">
            <button disabled={busy} onClick={downloadScene}>下载练习场景</button>
            <button disabled={busy} onClick={()=>saveFile(file+'.draft.json',compile(d,origin))}>下载试题定义</button>
          </div>
          <p>在项目根目录运行，文件名可替换为实际路径。</p>
          <pre>npm run eval:survey -- --scene {file}.3dbox --draft {file}.draft.json</pre>
        </details>}
        {error&&<div className="ev-alert" role="alert">{error}
          {origin&&ready&&!check&&<button onClick={()=>void run(s=>preflight(origin,s))}>重试预检</button>}</div>}
      </section>
      {compact?<div className="ev-brief"><strong>Agent 可见 · {d.name}</strong><p>{check?.objective?.instruction||describe(d,lib).instruction}</p></div>:
      <section className="ev-card ev-preview"><h2>{check?'正式题面':'题面预览'}</h2><PublicView props={editor} objective={check?.objective}/></section>}
      {job&&<section className="ev-card ev-wide">
        {compact&&job.status==='passed'?<>
          <strong data-grade="passed">{statuses[job.status]}</strong>
          <details><summary>基线对照 · {job.completed} / {job.total} 轮</summary>{matrix}</details>
        </>:matrix}
        {job.status==='failed'&&(['session_limit','evaluation_calibration_interrupted'].includes(job.error)
          ? <button disabled={busy||!access?.publish} onClick={calibrate}><Play/>重试当前校题</button>
          : <button onClick={()=>select(job.error==='evaluation_unbalanced_cases'?'rule':'cases')}><Flask/>返回调整</button>)}
        {job.status==='passed'&&<div className="ev-publish">
          <label className="ev-check"><input type="checkbox" checked={confirm} onChange={e=>accept(e.target.checked)}/>已核对场景变更、题面和用例，仅指定的接入版本可领取。</label>
          <button disabled={busy||!confirm||!access?.publish} className="ev-primary" onClick={publish}><LockSimple/>发布试题</button>
        </div>}
      </section>}
    </div>
  </div>;
}
