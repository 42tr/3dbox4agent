import {compareBoard,comparisonLabels,markdown,reasonText} from '../../control/src/evaluation-report';
import React,{useEffect,useRef,useState} from 'react';
import {ArrowClockwise,ArrowSquareOut,ArrowUpRight,Plus,Trophy} from '@phosphor-icons/react';
import {consoleFetch,loginUrl,useConsoleSession} from './console-session';
import {AgentConnectGuide,type Integration} from './agent-connect';
import {DroneLeaderboard} from './drone-leaderboard';
import {Shell} from './evaluation/studio';
import {BatchWorkspace} from './evaluation/batches';
import droneStyles from './drone-leaderboard.css';
import {randomUUID} from '../../scene-core/src/browser-crypto.js';

type Candidate={id:string;integration_id?:string;agent_name:string;agent_version:string;provider:string;model:string;model_version:string;settings?:Record<string,unknown>;config_sha256:string;agent_config_sha256:string};
type Suite={id:string;name:string;scene_id:string;seeds:number[];digest:string;config:{experiment?:{id:string};transport_route?:{warehouse:number[];site:number[]};max_ticks:number;max_wall_seconds:number};objective:{instruction:string};scoring_version:string};
type Batch={compatibility_only?:boolean;id:string;name:string;suite:Suite;candidate_ids:string[];repetitions:number;runtime_digest:string|null;created_at:number};
type ScoreKey='acceptance'|'completion'|'elapsed'|'ticks'|'tools';
type Score=Record<ScoreKey|'total',number|null>;
type ScorePolicy={version:string;max_score:number;wall_budget_seconds:number;tick_budget:number;tool_reference_calls:number;formula:string;components:{key:ScoreKey;label:string;weight:number;formula:string}[];definitions:string;aggregation:string;usage_policy:string};
type Trial={execution_report?:{outcome:string;evidence_sha256:string;source:string};id:string;candidate_id:string;seed:number;repeat:number;attempt:number;status:string;score:Score;run_id?:string;success?:boolean;tick?:number;reason?:string;elapsed_seconds?:number;task_completed?:number;task_total?:number;tool_calls?:number;archive_status?:string;previous_attempts:{run_id:string;reason:string;attempt:number}[]};
type Entry={execution_issue?:string|null;candidate:Candidate;rank:number|null;score:Score;expected:number;finished:number;successful:number;success_rate:number;completion_ticks:number|null;completion_samples:number;elapsed_seconds:number|null;tool_calls:number|null;tool_failures:number;usage_samples:number;input_tokens:number|null;output_tokens:number|null;cost_usd:number|null};
type Board={batch:Batch;status:string;ranked:boolean;expected:number;finished:number;entries:Entry[];trials:Trial[];scoring:string;scoring_policy:ScorePolicy};
const statusLabels:Record<string,string>={pending:'待领取',running:'执行中',completed:'已通过',failed:'失败',timeout:'超时',cancelled:'已取消',infrastructure_error:'平台故障'};
const reasonLabels:Record<string,string>={transport_interruption_missing:'未在故障时运输或缺少重新派车证据',execution_failed:'执行未完成',objective_satisfied:'目标验收通过',world_failed:'世界执行失败',spare_part_exhausted:'备件已耗尽',maintenance_evidence_incomplete:'维修或复核证据不完整',tick_budget_exhausted:'达到仿真步数上限',wall_budget_exhausted:'达到实际时间上限',budget_exhausted:'运行预算已用尽',operator_cancelled:'管理员已停止运行',agent_cancelled:'Agent 已停止运行',world_session_lost:'World 会话中断',session_limit:'World 并发会话已满',evaluation_runtime_mismatch:'运行环境与本批次不一致',evaluation_runtime_unavailable:'无法核验运行环境'};
const reasonLabel=(reason?:string)=>reason?reasonLabels[reason]||statusLabels[reason]||reason:'—';
const errorLabels:Record<string,string>={forbidden:'当前账号没有评测管理权限。',integration_not_found:'接入凭据已失效，请选择有效凭据。',evaluation_scope_mismatch:'接入凭据不支持这套评测的场景或时间预算。',request_id_conflict:'这次请求的配置发生变化，请刷新后重新提交。',evaluation_retry_not_allowed:'只有平台故障可以补跑，任务失败和超时会保留在成绩中。',suite_version_unavailable:'该套件的运行环境已升级，请使用当前版本创建新批次。',invalid_evaluation_field:'请填写完整的名称和版本信息。',invalid_evaluation_settings:'执行配置必须是 JSON 对象，且不超过 4 KB。',evaluation_retry_limit:'平台故障已达到补跑上限。'};
async function request<T>(route:string,options:RequestInit={}):Promise<T>{
  const response=await consoleFetch('/leaderboard/v1'+route,options),value=await response.json();
  if(!response.ok)throw Error(errorLabels[value.code||value.error]||value.code||value.error||'评测请求失败，请重试。');
  return value;
}
async function read<T>(route:string,options:RequestInit={}):Promise<T>{
  const response=await fetch('/control/leaderboard/v1/public'+route,{...options,credentials:'omit',cache:'no-store'}),value=await response.json();
  if(!response.ok)throw Error(errorLabels[value.code||value.error]||'无法读取排行榜，请重试。');
  return value;
}
const runHref=(runId:string,authenticated:boolean)=>authenticated?'#run='+runId:'/login?returnTo='+encodeURIComponent(location.pathname+location.search+'#run='+runId);
const number=(value:number|null|undefined,digits=0)=>value==null?'未采集':value.toLocaleString('zh-CN',{maximumFractionDigits:digits});
const percent=(value:number)=>`${(value*100).toFixed(1)}%`;
const scoreNumber=(value:number|null|undefined)=>value==null?'—':value.toFixed(2);
const agentName=(c:Candidate)=>`${c.agent_name} · ${c.agent_version}`;
const modelName=(c:Candidate)=>`${c.model} · ${c.model_version}`;
function RunLink({trial,authenticated}:{trial:Trial;authenticated:boolean}){
  return trial.run_id?<a href={runHref(trial.run_id,authenticated)} className="lb-run-link">{!authenticated?'登录查看回放':trial.archive_status==='ready'?'打开回放':'查看运行'}<ArrowSquareOut size={13} aria-hidden="true"/></a>:<span className="lb-muted">等待领取</span>;
}
function TrialStatus({trial}:{trial?:Trial}){
  if(trial?.execution_report?.outcome==='unsupported_protocol')return <span className="lb-status is-infrastructure_error">协议不兼容</span>;
  return trial?<span className={'lb-status is-'+(trial.success?'passed':trial.status)}>{trial.status==='completed'&&!trial.success?'验收未通过':statusLabels[trial.status]||trial.status}</span>:<span className="lb-muted">未测试</span>;
}
function ScoreBreakdown({score,policy}:{score:Score;policy:ScorePolicy}){
  return <div className="lb-table-scroll"><table className="lb-table lb-score-breakdown"><caption className="lb-sr-only">组合分项得分</caption><thead><tr><th scope="col">综合得分 / {policy.max_score}</th>{policy.components.map(c=><th key={c.key} scope="col">{c.label} / {c.weight}</th>)}</tr></thead><tbody><tr><td><strong>{scoreNumber(score.total)}</strong></td>{policy.components.map(c=><td key={c.key}>{scoreNumber(score[c.key])}</td>)}</tr></tbody></table></div>;
}
function ScoringFormula({policy}:{policy:ScorePolicy}){
  return <details className="lb-scoring"><summary>评分公式与权重 · 满分 {policy.max_score}</summary><p>{policy.formula}</p><div className="lb-table-scroll"><table className="lb-table lb-formula"><thead><tr><th scope="col">分项</th><th scope="col">满分</th><th scope="col">每次运行的得分公式</th></tr></thead><tbody>{policy.components.map(c=><tr key={c.key}><th scope="row">{c.label}</th><td>{c.weight}</td><td>{c.formula}</td></tr>)}</tbody></table></div><p>本批次 T = {number(policy.wall_budget_seconds)} 秒，K = {number(policy.tick_budget)} 步；工具调用参考值 = {number(policy.tool_reference_calls)} 次。</p><p>{policy.definitions}</p><p>{policy.aggregation}</p><p>{policy.usage_policy}</p></details>;
}

export function LeaderboardPanel({active,onDroneReplay}:{active:boolean;onDroneReplay:(id:string)=>Promise<boolean>}){
 const session=useConsoleSession(),[domain,setDomain]=useState('agent');
 return <section aria-label="排行榜"><style>{droneStyles}</style><div className="lb-source-nav" role="group" aria-label="排行榜类别"><button aria-pressed={domain==='agent'} onClick={()=>setDomain('agent')}>Agent × 模型</button><button aria-pressed={domain==='drone'} onClick={()=>setDomain('drone')}>飞行成绩</button></div>{domain==='agent'?<AgentLeaderboardPanel active={active}/>:<div className="lb-drone-results"><DroneLeaderboard authenticated={session.authenticated} active={active} onReplay={onDroneReplay}/></div>}</section>;
}
function AgentLeaderboardPanel({active}:{active:boolean}){
  const [privateTests,setPrivateTests]=useState(false);
  const session=useConsoleSession();
  const [suites,setSuites]=useState<Suite[]>([]),[candidates,setCandidates]=useState<Candidate[]>([]),[batches,setBatches]=useState<Batch[]>([]);
  const [integrations,setIntegrations]=useState<Integration[]|null>();
  const [issuing,setIssuing]=useState(false);
  const credentialField=useRef<HTMLSelectElement>(null);
  const [suiteId,setSuiteId]=useState(()=>new URLSearchParams(location.search).get('evaluationSuite')||''),[batchId,setBatchId]=useState(''),[board,setBoard]=useState<Board|null>(null);
  const [tab,setTab]=useState<'ranking'|'matrix'|'batches'>('ranking'),[form,setForm]=useState<'candidate'|'batch'|null>(null);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[loading,setLoading]=useState(false),[busy,setBusy]=useState(false),[refresh,setRefresh]=useState(0);
  const [filtersExpanded,setFiltersExpanded]=useState(false);
  const [agentFilter,setAgentFilter]=useState(''),[modelFilter,setModelFilter]=useState(''),[sort,setSort]=useState('rank');
  const [selected,setSelected]=useState<string[]>([]),[detailId,setDetailId]=useState(''),[comparing,setComparing]=useState(false);
  const [candidateDraft,setCandidateDraft]=useState({integration_id:'',agent_name:'',agent_version:'',provider:'',model:'',model_version:''}),[settings,setSettings]=useState('{}');
  const [batchName,setBatchName]=useState(''),[participantIds,setParticipantIds]=useState<string[]>([]),[repetitions,setRepetitions]=useState(1);
  const retryIds=useRef(new Map<string,string>());
  const suite=suites.find(s=>s.id===suiteId),filteredBatches=batches.filter(b=>b.suite.id===suiteId);

  useEffect(()=>{
    if(!active)return;
    const abort=new AbortController();setLoading(true);
    void Promise.all([
      read<{suites:Suite[]}>('/suites',{signal:abort.signal}),
      read<{batches:Batch[]}>('/batches',{signal:abort.signal}),
    ]).then(([s,b])=>{
      if(abort.signal.aborted)return;
      setSuites(s.suites);setBatches(b.batches);
      setSuiteId(old=>s.suites.some(x=>x.id===old)?old:b.batches.find(batch=>!batch.compatibility_only&&s.suites.some(x=>x.id===batch.suite.id))?.suite.id||b.batches[0]?.suite.id||s.suites[0]?.id||'');setError('');
    }).catch(e=>{if(!abort.signal.aborted)setError(e instanceof Error?e.message:'无法读取评测数据。')}).finally(()=>{if(!abort.signal.aborted)setLoading(false)});
    return()=>abort.abort();
  },[active,refresh]);
  useEffect(()=>{
    setIntegrations(undefined);
    if(!active||!session.authenticated){setCandidates([]);setForm(null);setIssuing(false);return;}
    if(!form&&!detailId)return;
    const abort=new AbortController();
    void Promise.all([
      request<{candidates:Candidate[]}>('/candidates',{signal:abort.signal}),
      consoleFetch('/runs/v1/integrations',{signal:abort.signal}).then(async response=>{if(!response.ok)throw Error('无法读取 Agent 接入凭据。');return response.json() as Promise<{integrations:Integration[]}>}),
    ]).then(([c,i])=>{if(!abort.signal.aborted){setCandidates(c.candidates);setIntegrations(i.integrations.filter(x=>!x.transport_demo&&!x.evaluation_demo&&!x.revoked&&x.expires_at>Date.now()/1000))}})
      .catch(e=>{if(!abort.signal.aborted){setIntegrations(null);setError(e instanceof Error?e.message:'无法读取管理配置。')}});
    return()=>abort.abort();
  },[active,session.authenticated,form,detailId,refresh]);
  useEffect(()=>{
    setBatchId(old=>filteredBatches.some(b=>b.id===old)?old:filteredBatches.find(batch=>!batch.compatibility_only)?.id||filteredBatches[0]?.id||'');
  },[suiteId,batches]);
  useEffect(()=>{setSelected([]);setDetailId('');setComparing(false);setAgentFilter('');setModelFilter('');setBoard(null)},[batchId]);
  useEffect(()=>{
    if(!active||!batchId)return;
    const abort=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function update(){
      try{const value=await read<Board>('/batches/'+batchId,{signal:abort.signal});if(abort.signal.aborted)return;setBoard(value);setError('');if(value.ranked)setNotice(old=>old==='批次已创建，等待各 Agent 领取试题。'?'':old)}
      catch(e){if(!abort.signal.aborted)setError(e instanceof Error?e.message:'无法读取排行榜。')}
      finally{if(!abort.signal.aborted)timer=setTimeout(update,4000)}
    }
    void update();return()=>{abort.abort();clearTimeout(timer)};
  },[active,batchId,refresh]);
  async function perform(fn:()=>Promise<void>){setBusy(true);setError('');setNotice('');try{await fn()}catch(e){setError(e instanceof Error?e.message:'操作失败，请重试。')}finally{setBusy(false)}}
  async function saveCandidate(event:React.FormEvent){
    event.preventDefault();await perform(async()=>{
      let parsed:unknown;try{parsed=JSON.parse(settings)}catch{throw Error('执行配置不是有效 JSON，请检查引号和逗号。')}
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('执行配置必须是 JSON 对象。');
      const value=await request<Candidate>('/candidates',{method:'POST',body:JSON.stringify({...candidateDraft,settings:parsed})});
      setParticipantIds(ids=>ids.includes(value.id)?ids:[...ids,value.id]);setForm(null);setNotice('组合已登记，版本和执行配置已固定。');setRefresh(x=>x+1);
    });
  }
  async function saveBatch(event:React.FormEvent){
    event.preventDefault();await perform(async()=>{
      const data={name:batchName,suite_id:suiteId,candidate_ids:[...participantIds].sort(),repetitions},key=JSON.stringify(data);
      let requestId=retryIds.current.get(key);if(!requestId){requestId=randomUUID();retryIds.current.set(key,requestId)}
      const value=await request<Batch>('/batches',{method:'POST',body:JSON.stringify({...data,request_id:requestId})});
      retryIds.current.delete(key);setBatches(old=>[value,...old.filter(b=>b.id!==value.id)]);setBatchId(value.id);setForm(null);setTab('ranking');setNotice('批次已创建，等待各 Agent 领取试题。');
    });
  }
  function selectCandidate(id:string){setSelected(ids=>ids.includes(id)?ids.filter(x=>x!==id):ids.length<4?[...ids,id]:ids)}
  const availableEntries=board?.entries||[],visibleEntries=availableEntries.filter(e=>(!agentFilter||agentName(e.candidate)===agentFilter)&&(!modelFilter||`${e.candidate.provider} / ${modelName(e.candidate)}`===modelFilter));
  const entries=[...visibleEntries].sort((a,b)=>{
    if(sort==='rank')return (a.rank??Infinity)-(b.rank??Infinity)||(b.score.total??-Infinity)-(a.score.total??-Infinity);
    const key=sort as 'completion_ticks'|'elapsed_seconds'|'tool_calls';return (a[key]??Infinity)-(b[key]??Infinity);
  });
  const detail=availableEntries.find(e=>e.candidate.id===detailId),detailTrials=board?.trials.filter(t=>t.candidate_id===detailId)||[];
  const compared=selected.map(id=>availableEntries.find(e=>e.candidate.id===id)).filter((e):e is Entry=>!!e);
  const caseKeys=[...new Set(board?.trials.map(t=>`${t.seed}:${t.repeat}`)||[])];
  const activeCandidates=candidates.filter(c=>integrations?.some(i=>i.id===c.integration_id));
  const credentialId=integrations?.some(i=>i.id===candidateDraft.integration_id)?candidateDraft.integration_id:'';
  function updateCredential(row:Integration){
    setIntegrations(current=>row.revoked?current?.filter(i=>i.id!==row.id):[row,...(current??[])]);
    setCandidateDraft(draft=>({...draft,integration_id:row.revoked?'':row.id}));
  }

  return <>
  <section className="lb-panel" aria-label="Agent 评测排行榜" aria-busy={loading||busy}>
    {active&&privateTests&&session.authenticated&&<Shell exit={()=>setPrivateTests(false)}>
      <div className="ev-head"><button onClick={()=>setPrivateTests(false)}>返回排行榜</button><strong>Agent 试题 · 批次与复盘</strong></div>
      <BatchWorkspace/>
    </Shell>}
    <div className="lb-heading"><div><h2><Trophy size={23} aria-hidden="true"/>Agent × 模型排行榜</h2><p>在相同任务、种子和预算下比较执行效果，从成绩追到每一次运行。</p></div><div className="lb-actions">
      <button type="button" className="lb-button" aria-label="刷新排行榜" disabled={loading||busy} onClick={()=>setRefresh(x=>x+1)}><ArrowClockwise size={16}/></button>
      {session.authenticated&&<button type="button" className="lb-button" onClick={()=>setPrivateTests(true)}>私有试题</button>}
      {session.authenticated?<><button type="button" className="lb-button" aria-expanded={form==='candidate'} onClick={()=>setForm(form==='candidate'?null:'candidate')}>登记组合</button>
      <button type="button" className="lb-button is-primary" disabled={!suite||busy} aria-expanded={form==='batch'} onClick={()=>setForm(form==='batch'?null:'batch')}><Plus size={16}/>新建评测</button></>:<a className="lb-button" href={loginUrl()}>登录管理</a>}
    </div></div>
    {error&&<div className="lb-message is-error" role="alert">{error}<button type="button" className="lb-text-button" disabled={busy} onClick={()=>setRefresh(x=>x+1)}>重新加载</button></div>}
    {notice&&<p className="lb-message" role="status">{notice}</p>}

    {session.authenticated&&form==='candidate'&&<form className="lb-form" onSubmit={saveCandidate}>
      <div className="lb-section-heading"><h3>登记执行组合</h3><button type="button" className="lb-text-button" onClick={()=>setForm(null)}>收起</button></div>
      <p className="lb-muted">每个组合固定 Agent、模型版本及执行配置。修改配置时登记新组合；身份与模型信息由登记方声明。</p>
      <fieldset disabled={busy} className="lb-fields">
        <div className="lb-credential">
          <label>接入凭据
            <select ref={credentialField} aria-label="Agent 接入凭据" required disabled={!integrations?.length} value={credentialId}
              onChange={e=>setCandidateDraft({...candidateDraft,integration_id:e.target.value})}>
              <option value="">{integrations===undefined?'正在加载凭据…':integrations===null?'无法读取凭据':integrations.length?'选择接入身份':'暂无可用凭据'}</option>
              {integrations?.map(i=><option key={i.id} value={i.id}>{i.label} · {i.id.slice(0,8)}</option>)}
            </select>
          </label>
          {integrations?.length===0&&<button type="button" className="lb-text-button" aria-haspopup="dialog"
            onClick={()=>setIssuing(true)}>签发新凭据 <ArrowUpRight size={14} aria-hidden="true"/></button>}
        </div>
        {([['agent_name','Agent 名称','例如：Planner Agent'],['agent_version','Agent 版本','例如：git commit 或发布版本'],['provider','模型提供方','例如：自建推理服务'],['model','模型名称','填写实际调用的模型'],['model_version','模型版本','填写固定快照或部署版本']] as const).map(([key,label,placeholder])=><label key={key}>{label}<input aria-label={label} required maxLength={160} value={candidateDraft[key]} placeholder={placeholder} onChange={e=>setCandidateDraft({...candidateDraft,[key]:e.target.value})}/></label>)}
        <label className="lb-field-wide">执行配置 JSON<textarea rows={3} value={settings} spellCheck={false} onChange={e=>setSettings(e.target.value)} aria-describedby="lb-settings-hint"/><small id="lb-settings-hint">记录推理强度、提示词摘要哈希、记忆策略和工具配置。配置用于标识组合，实际执行由 Agent 适配器负责。</small></label>
      </fieldset>
      <button className="lb-button is-primary" disabled={busy||!integrations?.length}>{busy?'正在登记…':'保存组合'}</button>
    </form>}
    <div className="lb-filters">
      <label>评测套件<select aria-label="评测套件" value={suiteId} disabled={!suites.length||busy} onChange={e=>setSuiteId(e.target.value)}>{!suites.length&&<option value="">{loading?'正在加载…':'暂无套件'}</option>}{suites.map(s=><option key={s.id} value={s.id}>{s.name}{s.config.transport_route?' · '+s.digest.slice(0,8):''}</option>)}</select></label>
      <label className="lb-batch-filter">评测批次<select aria-label="评测批次" value={batchId} disabled={!filteredBatches.length||busy} onChange={e=>setBatchId(e.target.value)}>{!filteredBatches.length&&<option value="">暂无批次</option>}{filteredBatches.map(b=><option key={b.id} value={b.id}>{b.name} · {new Date(b.created_at*1000).toLocaleDateString('zh-CN')}</option>)}</select></label>
    </div>
    {suite?.config.transport_route&&<p className="lb-muted">自定义路线 · 仓储点 [{suite.config.transport_route.warehouse.join(', ')}] → 作业点 [{suite.config.transport_route.site.join(', ')}] · 版本 {suite.digest.slice(0,12)}</p>}
    {session.authenticated&&form==='batch'&&<form className="lb-form" onSubmit={saveBatch}>
      <div className="lb-section-heading"><h3>创建固定评测批次</h3><button type="button" className="lb-text-button" onClick={()=>setForm(null)}>收起</button></div>
      <div className="lb-fields"><label>批次名称<input aria-label="批次名称" required maxLength={160} value={batchName} onChange={e=>setBatchName(e.target.value)} placeholder="例如：规划策略版本对比"/></label><label>每个种子重复次数<select aria-label="每个种子重复次数" value={repetitions} onChange={e=>setRepetitions(Number(e.target.value))}>{[1,2,3,4,5].map(n=><option key={n} value={n}>{n} 次</option>)}</select></label></div>
      <p className="lb-muted">{suite?.objective.instruction}。固定种子 {suite?.seeds.join('、')}；每次最多 {suite?.config.max_ticks} 仿真步、{suite?.config.max_wall_seconds} 秒。</p>
      <fieldset disabled={busy} className="lb-participants"><legend>参赛组合（最多 16 个）</legend>{activeCandidates.length?activeCandidates.map(c=><label key={c.id}><input type="checkbox" checked={participantIds.includes(c.id)} disabled={!participantIds.includes(c.id)&&participantIds.length>=16} onChange={()=>setParticipantIds(ids=>ids.includes(c.id)?ids.filter(x=>x!==c.id):[...ids,c.id])}/><span>{agentName(c)}<small>{c.provider} / {modelName(c)} · 配置 {c.config_sha256.slice(0,8)}</small></span></label>):<p>还没有可用组合，请先登记组合。</p>}</fieldset>
      <div className="lb-form-footer"><span>共 {(suite?.seeds.length||0)*repetitions*participantIds.length} 次运行；创建后由各 Agent 领取，平台不会自动调用模型。</span><button className="lb-button is-primary" disabled={busy||!suite||!participantIds.length}>{busy?'正在创建…':'创建批次'}</button></div>
    </form>}
    <div className="lb-tabs" role="tablist" aria-label="评测视图">{([['ranking','组合榜'],['matrix','Agent × 模型矩阵'],['batches','评测批次']] as const).map(([value,label])=><button key={value} type="button" role="tab" id={'lb-tab-'+value} aria-selected={tab===value} aria-controls="lb-tabpanel" tabIndex={tab===value?0:-1} onKeyDown={event=>{if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();const tabs=['ranking','matrix','batches'] as const,next=tabs[(tabs.indexOf(value)+(event.key==='ArrowRight'?1:2))%3];setTab(next);document.getElementById('lb-tab-'+next)?.focus()}}} onClick={()=>setTab(value)}>{label}</button>)}</div>
    <div id="lb-tabpanel" role="tabpanel" aria-labelledby={'lb-tab-'+tab}>
    {tab==='batches'?<div className="lb-batch-list">{filteredBatches.length?filteredBatches.map(b=><button type="button" key={b.id} className="lb-batch-item" onClick={()=>{setBatchId(b.id);setTab('ranking')}}><span><strong>{b.name}</strong><small>{b.compatibility_only?'接入检查 · 不参与排名 · ':''}{b.suite.name} · {b.candidate_ids.length} 个组合 · 每组合 {b.suite.seeds.length*b.repetitions} 次运行</small></span><span>{new Date(b.created_at*1000).toLocaleString('zh-CN')}<ArrowSquareOut size={15}/></span></button>):<div className="lb-empty"><h3>还没有评测批次</h3><p>{session.authenticated?'选择固定套件，登记组合后创建第一次评测。':'暂无公开评测批次。'}</p></div>}</div>:!batchId?<div className="lb-empty"><Trophy size={34} aria-hidden="true"/><h3>让组合在同一套任务上比较</h3><p>{session.authenticated?'先登记 Agent 与模型，再创建评测批次。真实运行完成后，成绩会显示在这里。':'暂无评测结果。发布评测后，可在这里直接查看排名与对比。'}</p>{session.authenticated&&<button className="lb-button" type="button" onClick={()=>setForm('candidate')}>登记首个组合</button>}</div>:!board?<p className="lb-message" role="status">正在读取评测结果…</p>:<>
      <div className="lb-progress"><span><strong>{board.ranked?'评测已完成':board.status==='runtime_mismatch'?'运行环境不一致，暂不排名':board.status==='metrics_missing'?'评分指标不完整，暂不排名':board.status==='incompatible'?'接入检查已完成，协议不兼容':'评测进行中，暂不排名'}</strong> · 已结束 {board.finished} / {board.expected} 次</span><span className="lb-muted">{board.scoring_policy.version} · 综合得分</span></div>
      <p className="lb-explanation">{board.scoring} 模型身份与用量为登记方声明，未采集的指标不会按零计算。</p>
      <ScoringFormula policy={board.scoring_policy}/>
      <button type="button" className="lb-button lb-filter-toggle" aria-expanded={filtersExpanded} aria-controls="lb-optional-filters" onClick={()=>setFiltersExpanded(value=>!value)}>筛选与排序</button><div id="lb-optional-filters" className={'lb-entry-filters'+(filtersExpanded?' is-expanded':'')}><label>Agent<select aria-label="Agent" value={agentFilter} onChange={e=>setAgentFilter(e.target.value)}><option value="">全部 Agent</option>{[...new Set(availableEntries.map(e=>agentName(e.candidate)))].map(name=><option key={name}>{name}</option>)}</select></label><label>模型<select aria-label="模型" value={modelFilter} onChange={e=>setModelFilter(e.target.value)}><option value="">全部模型</option>{[...new Set(availableEntries.map(e=>`${e.candidate.provider} / ${modelName(e.candidate)}`))].map(name=><option key={name}>{name}</option>)}</select></label>{tab==='ranking'&&<label>排序<select aria-label="排序" value={sort} onChange={e=>setSort(e.target.value)}><option value="rank">官方名次</option><option value="completion_ticks">成功完成步数</option><option value="elapsed_seconds">运行耗时</option><option value="tool_calls">工具调用</option></select></label>}</div>
      {tab==='ranking'?<>
        <div className="lb-table-scroll"><table className="lb-table lb-ranking"><caption className="lb-sr-only">当前批次 Agent 与模型组合成绩</caption><thead><tr><th scope="col">对比</th><th scope="col">名次</th><th scope="col">综合得分</th><th scope="col">Agent / 版本</th><th scope="col">模型 / 版本</th><th scope="col">验收通过率</th><th scope="col">完成度分</th><th scope="col">成功完成步数</th><th scope="col">平均耗时</th><th scope="col">工具调用</th><th scope="col">操作</th></tr></thead><tbody>{entries.map(e=><tr key={e.candidate.id} className={selected.includes(e.candidate.id)?'is-selected':''}>
          <td><input type="checkbox" aria-label={'对比 '+agentName(e.candidate)+' / '+modelName(e.candidate)+' / '+e.candidate.config_sha256.slice(0,8)} checked={selected.includes(e.candidate.id)} disabled={selected.length>=4&&!selected.includes(e.candidate.id)} onChange={()=>selectCandidate(e.candidate.id)}/></td><td className="lb-rank">{e.rank??'—'}</td><td className="lb-numeric lb-total-score"><strong>{scoreNumber(e.score.total)}</strong><small>/ 100 分{e.execution_issue?' · 协议不兼容':!board.ranked?' · 暂计':''}</small></td><td><strong>{e.candidate.agent_name}</strong><small>{e.candidate.agent_version} · 配置 {e.candidate.config_sha256.slice(0,8)}</small></td><td>{e.candidate.model}<small>{e.candidate.provider} · {e.candidate.model_version}</small></td><td className="lb-numeric"><strong>{percent(e.success_rate)}</strong><small>{e.successful} / {e.expected} 次 · 已结束 {e.finished}</small><small>得分 {scoreNumber(e.score.acceptance)} / 60</small></td><td className="lb-numeric">{scoreNumber(e.score.completion)}<small>/ 10 分</small></td><td className="lb-numeric">{e.completion_ticks==null?'—':number(e.completion_ticks,1)}<small>{e.completion_samples} 次成功运行</small><small>得分 {scoreNumber(e.score.ticks)} / 10</small></td><td className="lb-numeric">{number(e.elapsed_seconds,1)}<small>秒，含归档</small><small>得分 {scoreNumber(e.score.elapsed)} / 15</small></td><td className="lb-numeric">{number(e.tool_calls,1)}<small>平均次数 · 失败 {e.tool_failures}</small><small>得分 {scoreNumber(e.score.tools)} / 5</small></td><td><button type="button" className="lb-text-button" onClick={()=>{setDetailId(e.candidate.id);setComparing(false)}}>查看详情</button></td>
        </tr>)}</tbody></table></div>
        {!entries.length&&<p className="lb-message">没有符合筛选条件的组合。<button type="button" className="lb-text-button" onClick={()=>{setAgentFilter('');setModelFilter('')}}>清除筛选</button></p>}
        <div className="lb-compare-bar"><span>已选 {selected.length} 个组合，最多 4 个</span><div><button type="button" className="lb-text-button" disabled={!selected.length} onClick={()=>{setSelected([]);setComparing(false)}}>清空</button><button type="button" className="lb-button" disabled={selected.length<2} onClick={()=>{setComparing(true);setDetailId('')}}>按相同种子对比</button></div></div>
      </>:<Matrix entries={entries} open={id=>{setDetailId(id);setComparing(false)}}/>}
      {comparing&&compared.length>=2&&<section className="lb-detail" aria-label="逐次运行对比"><div className="lb-section-heading"><h3>相同种子的逐次对比</h3><button type="button" className="lb-text-button" onClick={()=>setComparing(false)}>收起</button></div><TransportDiff board={board} ids={selected} authenticated={session.authenticated} swap={()=>setSelected(old=>[...old].reverse())}/><div className="lb-table-scroll"><table className="lb-table"><thead><tr><th scope="col">种子 / 重复</th>{compared.map(e=><th key={e.candidate.id} scope="col">{agentName(e.candidate)}<small>{modelName(e.candidate)}</small></th>)}</tr></thead><tbody>{caseKeys.map(key=><tr key={key}><th scope="row">{key.replace(':',' / 第 ')} 次</th>{compared.map(e=>{const t=board.trials.find(t=>`${t.seed}:${t.repeat}`===key&&t.candidate_id===e.candidate.id);return <td key={e.candidate.id}><TrialStatus trial={t}/>{t&&<><strong>{scoreNumber(t.score.total)} / 100 分</strong><small>{t.tick==null?'—':`T+${t.tick}`} · {t.reason?reasonLabel(t.reason):'等待执行结果'}</small><RunLink trial={t} authenticated={session.authenticated}/></>}</td>})}</tr>)}</tbody></table></div></section>}
      {detail&&<section className="lb-detail" aria-label="组合详情"><div className="lb-section-heading"><h3>{agentName(detail.candidate)} / {modelName(detail.candidate)}</h3><button type="button" className="lb-text-button" onClick={()=>setDetailId('')}>收起</button></div>
        <ScoreBreakdown score={detail.score} policy={board.scoring_policy}/>
        {detail.execution_issue&&<p className="lb-message">该组合无法使用当前 Agent 的文本执行协议，已保留实际接入检查结果，不参与执行排名。协议兼容性由管理员依据 CLI 日志申报。</p>}
        <p>通过 {detail.successful} / {detail.expected} 次 · 输入 Token {number(detail.input_tokens)} · 输出 Token {number(detail.output_tokens)} · 费用 {detail.cost_usd==null?'未采集':`$${number(detail.cost_usd,4)}`}</p><p className="lb-muted">用量由 Agent 申报，已采集 {detail.usage_samples} / {detail.finished} 次已结束运行；覆盖不足时不显示总量。</p>
        <details><summary>固定执行配置与评测指纹</summary><pre>{JSON.stringify({candidate:candidates.find(c=>c.id===detail.candidate.id)||detail.candidate,suite_digest:board.batch.suite.digest,acceptance_version:board.batch.suite.scoring_version,scoring_version:board.scoring_policy.version,runtime_digest:board.batch.runtime_digest},null,2)}</pre></details>
        <div className="lb-table-scroll"><table className="lb-table"><thead><tr><th scope="col">种子 / 重复</th><th scope="col">结果</th><th scope="col">得分 / 分项</th><th scope="col">任务进度</th><th scope="col">仿真步数</th><th scope="col">结束原因</th><th scope="col">证据</th></tr></thead><tbody>{detailTrials.map(t=><tr key={t.id}><th scope="row">{t.seed} / {t.repeat}<small>尝试 {t.attempt+1}</small></th><td><TrialStatus trial={t}/></td><td><strong>{scoreNumber(t.score.total)} / 100</strong><small>验收 {scoreNumber(t.score.acceptance)} · 完成度 {scoreNumber(t.score.completion)}</small><small>耗时 {scoreNumber(t.score.elapsed)} · 步数 {scoreNumber(t.score.ticks)} · 工具 {scoreNumber(t.score.tools)}</small></td><td>{t.task_total?`${t.task_completed} / ${t.task_total}`:'—'}</td><td>{t.tick??'—'}</td><td>{t.execution_report?.outcome==='unsupported_protocol'?'模型不支持当前 Agent 协议':reasonLabel(t.reason)}{session.authenticated&&t.status==='infrastructure_error'&&<button type="button" className="lb-text-button" disabled={busy} onClick={()=>void perform(async()=>{await request('/trials/'+t.id+'/retry',{method:'POST',body:JSON.stringify({expected_attempt:t.attempt})});setRefresh(x=>x+1);setNotice('已安排平台故障补跑，等待 Agent 领取。')})}>补跑此试题</button>}</td><td><RunLink trial={t} authenticated={session.authenticated}/>{t.execution_report&&<details><summary>接入检查证据摘要</summary><p className="lb-muted">来源：管理员申报 · {t.execution_report.outcome}</p><pre>{t.execution_report.evidence_sha256}</pre></details>}{t.previous_attempts.length>0&&<details><summary>历史补跑记录</summary>{t.previous_attempts.map(a=><p key={a.run_id}><a href={runHref(a.run_id,session.authenticated)}>尝试 {a.attempt+1}</a> · {reasonLabel(a.reason)}</p>)}</details>}</td></tr>)}</tbody></table></div>
      </section>}
      {session.authenticated&&<details className="lb-connect"><summary>让 Agent 领取本批次试题</summary><p>批次 ID <code>{board.batch.id}</code>。将对应组合 ID 和批次 ID 分别设置到 BOX_EVALUATION_CANDIDATE 和 BOX_EVALUATION_BATCH。</p>{availableEntries.map(e=><p key={e.candidate.id}>{agentName(e.candidate)} · <code>{e.candidate.id}</code></p>)}<p>使用登记组合对应的接入凭据连接现有 MCP，调用 <code>box_list_evaluation_trials</code>，再用 <code>box_start_evaluation_trial</code> 领取。返回运行后沿用观察、分配、动作和推进工具，服务端会自动验收。</p><p>先恢复执行中的试题；网络中断后使用原试题 ID 重试。任务失败和超时保留在成绩中。</p></details>}
    </>}
    </div>
  </section>
  {active&&session.authenticated&&form==='candidate'&&issuing&&<AgentConnectGuide modal
    registration={{onChange:updateCredential,selected:!!credentialId}}
    close={()=>{
      setIssuing(false);
      if(credentialId)requestAnimationFrame(()=>credentialField.current?.focus({preventScroll:true}));
    }}/>}
  </>;
}

function Matrix({entries,open}:{entries:Entry[];open:(id:string)=>void}){
  const rowKey=(c:Candidate)=>JSON.stringify([c.agent_name,c.agent_version,c.agent_config_sha256]);
  const colKey=(c:Candidate)=>`${c.provider} / ${modelName(c)}`;
  const rows=[...new Map(entries.map(e=>[rowKey(e.candidate),e.candidate])).entries()],columns=[...new Set(entries.map(e=>colKey(e.candidate)))];
  return <><p className="lb-muted">同批次的实际测试组合；格内为综合得分、通过率和样本数，点击查看逐次结果。配置不同的 Agent 分行展示。</p><div className="lb-table-scroll"><table className="lb-table lb-matrix"><caption className="lb-sr-only">Agent 与模型组合综合得分矩阵</caption><thead><tr><th scope="col">Agent / 执行配置</th>{columns.map(c=><th key={c} scope="col">{c}</th>)}</tr></thead><tbody>{rows.map(([key,c])=><tr key={key}><th scope="row">{agentName(c)}<small>配置 {c.agent_config_sha256.slice(0,8)}</small></th>{columns.map(col=>{const matches=entries.filter(e=>rowKey(e.candidate)===key&&colKey(e.candidate)===col);return <td key={col}>{matches.length?matches.map(e=><button key={e.candidate.id} type="button" className="lb-matrix-cell" onClick={()=>open(e.candidate.id)}><strong>{scoreNumber(e.score.total)}<span className="lb-score-unit"> / 100</span></strong><small>通过率 {percent(e.success_rate)} · {e.successful} / {e.expected} 次{e.execution_issue?' · 协议不兼容':e.rank==null?' · 评测中':''}</small></button>):<span className="lb-muted">未测试</span>}</td>})}</tr>)}</tbody></table></div></>;
}

function downloadReport(filename:string,data:string,type:string) {
  const url=URL.createObjectURL(new Blob([data],{type}));
  const a=document.createElement('a');a.href=url;a.download=filename;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function TransportDiff({board,ids,authenticated,swap}:{board:Board;ids:string[];authenticated:boolean;swap:()=>void}){
  if (ids.length!==2 || !['transport-interruption-v1','transport-interruption-v2'].includes(board.batch.suite.config.experiment?.id||'')) return null;
  const report=compareBoard(board,ids[0],ids[1],location.origin+'/');
  const {summary}=report;
  const signed=(n:number|null)=>n==null?'—':(n>0?'+':'')+n;
  const file='transport-'+board.batch.id.slice(0,8);
  const [baseline,candidate]=comparisonLabels(report);
  return <section className="lb-diff" aria-label="运输中断差异">
    <div className="lb-section-heading"><h3>运输中断差异</h3><div className="lb-actions">
      <button type="button" className="lb-button" onClick={swap}>互换基线</button>
      <button type="button" className="lb-button" onClick={()=>downloadReport(file+'.json',JSON.stringify(report,null,2),'application/json')}>导出 JSON</button>
      <button type="button" className="lb-button" onClick={()=>downloadReport(file+'.md',markdown(report),'text/markdown')}>导出 Markdown</button>
    </div></div>
    <p>基线 {baseline} → 候选 {candidate}。正数表示候选多用的步数。</p>
    <p role="status">共 {summary.planned} 对 · 退化 {summary.regressions} 对 · 不完整 {summary.incomplete} 对 · 重新派车差值中位数 {signed(summary.distribution.reassignment_delay.median)} 步</p>
    <div className="lb-table-scroll"><table className="lb-table"><thead><tr><th>种子 / 轮次</th><th>重新派车（步）</th><th>总步数</th><th>判断</th><th>基线事件</th><th>候选事件</th></tr></thead>
      <tbody>{report.cases.map((row:any)=><tr key={row.seed+':'+row.repeat}>
        <th scope="row">{row.seed} / {row.repeat}</th>
        <td>{row.baseline?.metrics.reassignment_delay??'—'} → {row.candidate?.metrics.reassignment_delay??'—'}（{signed(row.deltas.reassignment_delay)}）</td>
        <td>{row.baseline?.metrics.total_ticks??'—'} → {row.candidate?.metrics.total_ticks??'—'}（{signed(row.deltas.total_ticks)}）</td>
        <td><strong>{row.status==='regression'?'退化':row.status==='incomplete'?'不可比较':'通过'}</strong><small>{row.issues.map(reasonText).join(' · ')}</small></td>
        {[row.baseline,row.candidate].map((r,i)=><td key={i}>{authenticated?
          [r?.replay.fault,r?.replay.reassignment].map((m,j)=>m?.href&&<a className="lb-run-link" key={j} href={m.href} target="_blank" rel="noopener">{j?'派车':'故障'} T+{m.tick}</a>):'登录查看'}</td>)}
      </tr>)}</tbody>
    </table></div>
  </section>;
}
