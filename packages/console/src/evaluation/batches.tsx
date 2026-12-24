import React,{useEffect,useRef,useState} from 'react';
import {ArrowClockwise,Key,Plus,UsersThree} from '@phosphor-icons/react';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {useConsoleSession,loginUrl} from '../console-session';
import {api,policies,explain,saveFile} from './api';
import {protocol,short,uniq} from './model';
import {identity,Results} from './results';
import {AccessPanel,type Access} from './access';

type Owner={id:string;label:string;revoked:boolean;expires_at:number;transport_demo?:boolean;coordinator:boolean;max_wall_seconds:number};
type Candidate={id:string;integration_id:string;agent_name:string;agent_version:string;settings:{evaluation_protocol:string;policy?:string};provider:string;model:string};
const eligible=(o:Owner)=>o.coordinator&&!o.transport_demo&&!o.revoked&&o.expires_at*1000>Date.now();
const leader='/leaderboard/v1/';
function Enroll({owners,changed,created}:{owners:Owner[];changed:()=>void;created:(id:string)=>void}){
  const [owner,setOwner]=useState(owners[0]?.id||'');
  const [token,setToken]=useState(''),[label,setLabel]=useState('');
  const [name,setName]=useState(''),[version,setVersion]=useState('v1'),[policy,choose]=useState('adaptive');
  const [model,setModel]=useState({provider:'',model:'',model_version:''});
  const [adapter,setAdapter]=useState(''),[busy,working]=useState(false),[error,fail]=useState('');
  const [status,message]=useState('');
  const custom=policy==='custom';
  async function submit(enroll=false){
    fail('');message('');working(true);
    try{
      if(enroll){
        const result=await api('/runs/v1/integrations',{label:label.trim(),evaluation_only:true});
        setToken(result.token);setOwner(result.integration.id);changed();setLabel('');
      }else{
        const candidate=await api(leader+'candidates',{integration_id:owner,agent_name:name.trim(),agent_version:version.trim(),
          ...(custom?model:{provider:'builtin',model:'none',model_version:'none'}),
          settings:{evaluation_protocol:protocol,...(custom?{adapter:adapter.trim()}:{policy})}});
        created(candidate.id);message('已登记并选中「'+candidate.agent_name+'」。');setName('');
      }
    }catch(e:any){fail(e.message)}finally{working(false)}
  }
  return <section className="ev-card">
    <h3>登记接入版本</h3>
    <p>可复用现有接入，或创建只能领取指定试题的凭据。不同团队请使用各自的接入。</p>
    <div className="ev-line ev-inline">
      <label>新接入名称<input maxLength={90} value={label} onChange={e=>setLabel(e.target.value)} placeholder="例如 庭院调度组"/></label>
      <button disabled={busy||!!token||!label.trim()} onClick={()=>void submit(true)}><Key/>创建凭据</button>
    </div>
    {token&&<div className="ev-help">
      <strong>令牌仅本次显示，请在接入方私下保存为 BOX_CONTROL_TOKEN。</strong>
      <input readOnly aria-label="一次性显示的接入令牌" value={token} onFocus={e=>e.target.select()}/>
      <button onClick={()=>setToken('')}>已保存，隐藏令牌</button>
    </div>}
    <form className="ev-stack" onSubmit={e=>{e.preventDefault();void submit()}}>
      <div className="ev-inline">
        <label>接入凭据<select required value={owner} onChange={e=>setOwner(e.target.value)}><option value="">请选择</option>
          {owners.map(o=><option key={o.id} value={o.id}>{o.label} · {o.id.slice(0,6)}</option>)}</select></label>
        <label>策略<select value={policy} onChange={e=>choose(e.target.value)}>
          <option value="custom">我的适配器</option>{['adaptive','first','always_true','always_false','serial','serial_reverse','early','immediate'].map(p=>
            <option key={p} value={p}>参考 · {policies[p]}</option>)}</select></label>
      </div>
      <div className="ev-inline">
        <label>Agent 名称<input value={name} required maxLength={80} onChange={e=>setName(e.target.value)}/></label>
        <label>Agent 版本<input required maxLength={80} value={version} onChange={e=>setVersion(e.target.value)}/></label>
      </div>
      {custom&&<>
        <div className="ev-inline">
          {([['provider','提供方'],['model','模型'],['model_version','模型版本']] as const).map(([k,text])=>
            <label key={k}>{text}<input required maxLength={100} value={model[k]} onChange={e=>setModel({...model,[k]:e.target.value})}/></label>)}
        </div>
        <label>适配器和提示配置版本<input required maxLength={150} value={adapter} onChange={e=>setAdapter(e.target.value)} placeholder="只填版本标识，不要填写密钥或提示词"/></label>
        <p>适配器须声明支持 {protocol}，模型密钥只保留在 Worker 环境中。</p>
      </>}
      <button className="ev-primary" type="submit" disabled={busy||!owner||!name.trim()||!version.trim()}>登记并选中</button>
    </form>
    {status&&<p role="status" className="ev-good">{status}</p>}
    {error&&<div className="ev-alert" role="alert">{error}</div>}
  </section>;
}

function Connections({items,batchId,waiting}:{items:Candidate[];batchId:string;waiting:boolean}){
  const [selected,choose]=useState('');
  const candidate=items.find(c=>c.id===selected)||items[0];
  if(!candidate)return null;
  const custom=!candidate.settings?.policy;
  const command=[
    'export BOX_MCP_URL="'+location.origin+'/control/mcp/control"',
    'export BOX_EVALUATION_CANDIDATE="'+candidate.id+'"',
    'export BOX_EVALUATION_BATCH="'+batchId+'"',
    'node scripts/leaderboard-worker.js'+(custom?' ./my-adapter.cjs':''),
  ].join('\n');
  return <details className="ev-card ev-connect" open={waiting}>
    <summary>让外部 Agent 领取试题</summary>
    <p>在仓库根目录运行。先将所选接入的令牌放入进程环境变量 BOX_CONTROL_TOKEN。每个组合分别启动一次。</p>
    <label>接入版本<select value={candidate.id} onChange={e=>choose(e.target.value)}>{items.map(t=>
      <option key={t.id} value={t.id}>{identity(t)}</option>)}</select></label>
    <pre>{command}</pre>
    {custom?<p>把 ./my-adapter.cjs 换为实际路径。导出异步函数，并声明 module.exports.supportedProtocols = ['{protocol}']。</p>:
      <p>参考策略 · {policies[candidate.settings.policy||'']}。通过真实 MCP 控制仿真，不调用模型。</p>}
  </details>;
}

export function BatchWorkspace({initial=''}:{initial?:string}){
  const session=useConsoleSession();
  const [access,configure]=useState<Access>();
  const [releases,setReleases]=useState<any[]>([]),[batches,setBatches]=useState<any[]>([]);
  const [owners,setOwners]=useState<Owner[]>([]),[items,setItems]=useState<Candidate[]>([]);
  const [selected,select]=useState(initial),[current,view]=useState('');
  const [chosen,choose]=useState<string[]>([]);
  const [board,show]=useState<any>();
  const [form,edit]=useState(false),[enroll,open]=useState(false);
  const [name,setName]=useState(''),[repeat,setRepeat]=useState(1);
  const [error,fail]=useState(''),[busy,working]=useState(false),[loaded,ready]=useState(false);
  const [version,refresh]=useState(0);
  const request=useRef({key:'',id:''});
  const release=releases.find(r=>r.id===selected);
  const list=batches.filter(b=>b.suite.id===selected);
  const active=list.find(b=>b.id===current)||list[0];
  const canUse=(c:Candidate)=>owners.some(o=>c.integration_id===o.id&&o.max_wall_seconds>=(release?.config.max_wall_seconds||0));
  const participants=chosen.filter(id=>items.some(c=>c.id===id&&canUse(c)));
  const reload=()=>refresh(v=>v+1);
  useEffect(()=>{
    if(!session.authenticated)return;
    const cancel=new AbortController();
    const read=(s:string)=>api(s,undefined,cancel.signal);
    void Promise.all([read('/evaluations/v1/releases'),read(leader+'batches'),read('/runs/v1/integrations'),read(leader+'candidates')])
      .then(([r,b,o,c])=>{
        if(cancel.signal.aborted)return;
        setReleases(r.releases);
        select(prev=>r.releases.some((item:any)=>item.id===prev)?prev:r.releases[0]?.id||'');
        setBatches(b.batches.filter((item:any)=>item.suite.protocol===protocol));
        setOwners(o.integrations.filter(eligible));setItems(c.candidates.filter((item:any)=>item.settings?.evaluation_protocol===protocol));
        ready(true);fail('');
      }).catch(e=>{if(!cancel.signal.aborted)fail(e.message)});
    return()=>cancel.abort();
  },[version,session.authenticated]);
  useEffect(()=>{
    if(!active||!session.authenticated||!access?.reports)return;
    const cancel=new AbortController();
    let timer:number;
    const poll=async()=>{
      try{
        const result=await api(leader+'batches/'+active.id,undefined,cancel.signal);
        if(cancel.signal.aborted)return;
        show(result);
        if(result.status==='running'||result.trials.some((t:any)=>t.status==='running'))timer=window.setTimeout(poll,2000);
      }catch(e:any){if(!cancel.signal.aborted)fail(e.message)}
    };
    void poll();return()=>{cancel.abort();clearTimeout(timer)};
  },[active?.id,version,session.authenticated,access?.reports]);
  async function run(fn:()=>Promise<void>){
    working(true);fail('');
    try{await fn();reload()}catch(e:any){fail(e.message)}finally{working(false)}
  }
  function create(){
    void run(async()=>{
      const config={name:name.trim()||release.name+' · 对照',evaluation_release_id:selected,candidate_ids:participants,repetitions:repeat};
      const key=JSON.stringify(config);
      if(key!==request.current.key)request.current={key,id:randomUUID()};
      const record=await api(leader+'batches',{...config,request_id:request.current.id});
      request.current={key:'',id:''};view(record.id);edit(false);open(false);setName('');
    });
  }
  function retry(t:any){void run(async()=>{await api(leader+'trials/'+t.id+'/retry',{expected_attempt:t.attempt})})}
  function downloadDefinition(){
    void run(async()=>{
      const stored=await api('/evaluations/v1/releases/'+release.id);
      saveFile(release.id+'.draft.json',stored.draft);
    });
  }
  const making=!active||form;
  const row=active&&board?.batch.id===active.id?board:null;
  return <div className="ev-content">
    <div className="ev-stack ev-width">
      <section className="ev-card">
        <div className="ev-line ev-wrap">
          <h2>私有评测</h2><span className="ev-grow"/>
          <button disabled={busy} onClick={reload}><ArrowClockwise/>刷新</button>
          {release&&!release.unavailable&&<button onClick={()=>edit(!form)} disabled={!active||busy}><Plus/>{form?'返回本批次':'新建批次'}</button>}
        </div>
        {session.authenticated&&<AccessPanel onChange={configure}/>}
        {access&&!access.claim&&<p>已暂停新批次和新领取，进行中的轮次不受影响。</p>}
        {access&&!access.reports&&<p>工作区已关闭私有成绩展示。</p>}
        {!session.authenticated?<p>{session.loading?'正在检查登录状态…':<>请先<a href={loginUrl()}>登录 Console</a> 管理接入和批次。</>}</p>
        :!loaded?<p>正在读取私有版本…</p>:!release?<p>还没有发布的试题。在场景搭建中打开“Agent 试题”，通过校题后发布。</p>:<>
          <div className="ev-inline">
            <label>试题版本<select value={selected} onChange={e=>{select(e.target.value);view('');choose([]);edit(false);open(false)}}>
              {releases.map(r=><option key={r.id} value={r.id}>{r.name} · {short(r.id)}</option>)}
            </select></label>
            {!making&&<label>评测批次<select value={active.id} onChange={e=>view(e.target.value)}>
              {list.map(b=><option key={b.id} value={b.id}>{b.name} · {short(b.id)}</option>)}
            </select></label>}
          </div>
          {(release.blocked||row?.blocked)&&<div className="ev-alert" role="alert">{explain('evaluation_release_blocked')}</div>}
          {release.unavailable&&<div className="ev-alert" role="alert">{explain('evaluation_version_unavailable')}</div>}
          <details><summary>核对版本和公开题面</summary><p>{release.objective.instruction}</p>
            <p>场景 {release.scene_id} · 来源 {short(release.source_release_id)} · 派生 {short(release.derived_release_id)} · 验收 {release.verifier}</p>
            <p>评测程序 <code title={release.evaluator_sha256}>{short(release.evaluator_sha256)}</code> · 仿真环境 <code title={release.runtime_digest}>{short(release.runtime_digest)}</code></p>
            <code>{release.id}</code>
            <p>定义包含种子和验收规则，请勿发给接入方。打开来源工程，在“草稿”中导入可创建独立副本。</p>
            <button disabled={busy} onClick={downloadDefinition}>下载已发布定义</button></details>
        </>}
        {error&&<div className="ev-alert" role="alert">{error}</div>}
      </section>
      {release&&!release.unavailable&&making&&<>
        <section className="ev-card">
          {initial===selected&&!active&&<p className="ev-good">试题已发布。选择接入版本并创建评测批次。</p>}
          <div className="ev-line ev-wrap"><h3>选择接入版本</h3><span className="ev-grow"/>
            <button aria-expanded={enroll} onClick={()=>open(!enroll)}><UsersThree/>{enroll?'收起登记':'登记版本'}</button></div>
          {items.length?<div className="ev-options">{items.map(c=><label key={c.id} className="ev-check">
            <input type="checkbox" disabled={!canUse(c)||(!participants.includes(c.id)&&participants.length>=16)}
              checked={participants.includes(c.id)} onChange={e=>choose(e.target.checked?uniq([...chosen,c.id]):chosen.filter(id=>id!==c.id))}/>
            {identity(c)}<small>{!canUse(c)?'接入失效或时限不足':policies[c.settings.policy||'']||c.provider}</small>
          </label>)}</div>:<p>还没有声明支持本协议的接入版本。先登记一个参考策略或自己的适配器。</p>}
        </section>
        {enroll&&<Enroll owners={owners} changed={reload} created={id=>{choose(ids=>uniq([...ids,id]));reload()}}/>}
        <section className="ev-card">
          <h3>创建评测批次</h3>
          <div className="ev-inline">
            <label>批次名称<input maxLength={100} placeholder={release.name+' · 对照'} value={name} onChange={e=>setName(e.target.value)}/></label>
            <label>每用例重复次数<select value={repeat} onChange={e=>setRepeat(Number(e.target.value))}>{[1,2,3,4,5].map(n=><option key={n} value={n}>{n} 次</option>)}</select></label>
          </div>
          <p>{participants.length} 个版本 × {release.case_count} 个用例 × {repeat} 次，共 {participants.length*release.case_count*repeat} 轮。每轮最多 {release.config.max_ticks} 步、{release.config.max_wall_seconds} 秒。</p>
          <button className="ev-primary" disabled={busy||!participants.length||participants.length>16||!access?.claim||release.blocked||row?.blocked} onClick={create}>创建批次，等待领取</button>
        </section>
      </>}
      {!making&&access&&!release.unavailable&&<Connections key={'connect-'+active.id} batchId={active.id}
        items={items.filter(c=>active.candidate_ids.includes(c.id))} waiting={!row||row.finished===0}/>}
      {!making&&row&&access?.reports&&<Results key={'results-'+row.batch.id} board={row} retry={retry}/>}
    </div>
  </div>;
}
