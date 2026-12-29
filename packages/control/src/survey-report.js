'use strict';

// Operator-only paired comparison. Never copy an entire candidate record
// into an export: settings can include information unrelated to measurement.
function identity({id,agent_name,agent_version,model,provider,model_version,config_sha256}) {
  return {id,agent_name,agent_version,model,provider,model_version,config_sha256};
}
function metrics(entry) {
  const fields=['expected','claimed','finished','successful','valid','failed','invalid','invalid_case','invalid_platform',
    'cancelled','timeouts','success_rate','decision_reached','decision_reach_rate','decisions','correct_choices',
    'choice_accuracy','completed_after_correct','execution_given_correct','completion_ticks','tool_calls','elapsed_seconds',
    'usage_samples','input_tokens','output_tokens','cost_usd'];
  return Object.fromEntries(fields.map(key=>[key,Number.isFinite(entry[key])?entry[key]:null]));
}
const valid = row => ['pass','fail','timeout'].includes(row?.verdict);
const mean = values => values.length && values.every(Number.isFinite)
  ? values.reduce((sum,v) => sum + v,0)/values.length : null;

/**
 * @returns {{reason:string, step:number|null, baseline_seq:number|null, candidate_seq:number|null,
 *   baseline_tick:number|null, candidate_tick:number|null}|null}
 */
function firstDifference(left,right) {
  const a=left?.progress??left?.trace,b=right?.progress??right?.trace;
  if (!a || !b) return null;
  // Jobs may overlap. A difference in the completion of job 1 can occur
  // *after* a different assignment of job 2. Compare on the simulation clock.
  let earliest=Infinity, difference=null;
  function mark(reason,step,u,v,tx,ty) {
    const first=Math.min(tx??Infinity,ty??Infinity);
    if (difference && first>=earliest) return;
    earliest=first;
    difference={reason,step,baseline_seq:u??null,candidate_seq:v??null,baseline_tick:tx??null,candidate_tick:ty??null};
  }
  for(let i=0;i<Math.max(a.claims.length,b.claims.length);i++){
    const x=a.claims[i], y=b.claims[i];
    if (!x || !y || x.task_id!==y.task_id || x.agent_id!==y.agent_id || x.assigned_tick!==y.assigned_tick){
      mark('派工不同',i,x?.assigned_seq,y?.assigned_seq,x?.assigned_tick,y?.assigned_tick);
      break;
    }
    if (!!x.action_request!==!!y.action_request)
      mark('执行进度不同',i,x.assigned_seq,y.assigned_seq,x.assigned_tick,y.assigned_tick);
    const p=x.work_ticks||[],q=y.work_ticks||[];
    let k=0;
    while (k<p.length && p[k]===q[k]) k++;
    if (k<p.length || k<q.length || x.completed_tick!==y.completed_tick)
      mark('执行进度不同',i,x.completed_seq||x.assigned_seq,y.completed_seq||y.assigned_seq,
        p[k]??x.completed_tick,q[k]??y.completed_tick);
    if (i===0 && (a.choice?.battery_milli_percent!==b.choice?.battery_milli_percent || a.choice?.tick!==b.choice?.tick))
      mark('触发帧不同',0,a.choice?.event_seq,b.choice?.event_seq,a.choice?.tick,b.choice?.tick);
  }
  if (!difference && (left.result?.reason??left.reason)!==(right.result?.reason??right.reason))
    mark('结束原因不同',null,null,null,left.tick??a.tick,right.tick??b.tick);
  return difference;
}

// Swapped list order is a robustness check for a seed, not an independent environment.
function orderCheck(cases,side) {
  const groups=new Map();
  for (const item of cases) {
    const row=item[side];
    if (item.issues.length || !row) continue;
    const choice=row.conditions.find(c=>c.code==='first_choice');
    if (!choice?.actual || !Number.isInteger(choice.battery_milli_percent)) continue;
    const key=[row.seed,row.repeat,choice.battery_milli_percent].join('/');
    if (!groups.has(key)) groups.set(key,new Map());
    groups.get(key).set(row.reverse,choice.actual);
  }
  const full=[...groups.values()].filter(pair=>pair.has(true)&&pair.has(false));
  return {compared:full.length,consistent:full.filter(pair=>pair.get(true)===pair.get(false)).length};
}

function assessmentScope({mode,assistance}){
  const focus=mode==='decision'?'电量判断、派工和执行':mode==='goals'?'作业选择、调度和执行':'派工和执行';
  const aid=assistance==='automatic_navigation'
    ?'平台负责自动导航，成绩不反映底层驾驶或避障能力。'
    :'未记录可识别的导航辅助方式。';
  return '本题检查'+focus+'。'+aid;
}

function compareSurvey(board,baselineId,candidateId,base=''){
  const {batch,entries,trials}=board;
  const suite=batch.suite;
  if (suite.protocol!=='survey-evaluation-v1' || !(suite.case_count>=1 && suite.case_count<=16)
      || !Number.isInteger(suite.case_count) || !Number.isInteger(batch.repetitions) || batch.repetitions<1 || batch.repetitions>5)
    throw Error('invalid_evaluation_manifest');
  const a=entries.find(e=>e.candidate.id===baselineId), b=entries.find(e=>e.candidate.id===candidateId);
  if(!a || !b || a===b)throw Error('select_two_distinct_candidates');
  const cases=[];
  for(let n=1;n<=suite.case_count;n++)for(let repeat=1;repeat<=batch.repetitions;repeat++){
    const case_id='case-'+n;
    const issues=new Set();
    if(board.blocked)issues.add('evaluation_release_blocked');
    function find(id){
      const rows=trials.filter(t=>t.case_id===case_id && t.candidate_id===id && t.repeat===repeat);
      if(rows.length!==1){issues.add(rows.length?'duplicate_trial':'missing_trial');return null;}
      const row=rows[0];
      if(!valid(row))issues.add(row.verdict||row.status);
      if(valid(row) && (!batch.runtime_digest || row.runtime_digest!==batch.runtime_digest))issues.add('runtime_mismatch');
      if(valid(row) && (!row.conditions?.length || row.evidence_status==='missing' ||
        (row.evidence_status!=='recorded' && row.archive_status!=='ready')))issues.add('evidence_missing');
      const link=row.archive_status==='ready'&&/^[a-f0-9-]{36}$/.test(row.run_id)?base+'#run='+row.run_id:null;
      return {...row,href:link};
    }
    const baseline=find(baselineId), candidate=find(candidateId);
    if(baseline&&candidate&&(baseline.seed!==candidate.seed || baseline.reverse!==candidate.reverse))issues.add('case_mismatch');
    const common=!issues.size && baseline.success && candidate.success;
    const change=issues.size?'incomplete':common?'both_passed':baseline.success?'regression':candidate.success?'improvement':'both_failed';
    const delta=(x,y)=>common&&Number.isFinite(x)&&Number.isFinite(y)?y-x:null;
    const trace=baseline?.trace && candidate?.trace?{first_difference:firstDifference(baseline,candidate)}:{};
    cases.push({case_id,repeat,baseline,candidate,change,issues:[...issues],...trace,deltas:{
      ticks:delta(baseline?.tick,candidate?.tick),seconds:delta(baseline?.elapsed_seconds,candidate?.elapsed_seconds),
      tools:delta(baseline?.tool_calls,candidate?.tool_calls),cost_usd:delta(baseline?.usage?.cost_usd,candidate?.usage?.cost_usd),
    }});
  }
  const count=key=>cases.filter(row=>row.change===key).length;
  const both=cases.filter(row=>row.change==='both_passed');
  const summary={planned:cases.length,paired:cases.length-count('incomplete'),incomplete:count('incomplete'),
    seed_count:new Set(trials.map(r=>r.seed).filter(Number.isInteger)).size,repetitions:batch.repetitions,
    order_check:suite.objective?.mode==='decision'?{baseline:orderCheck(cases,'baseline'),candidate:orderCheck(cases,'candidate')}:null,
    regressions:count('regression'),improvements:count('improvement'),both_failed:count('both_failed'),both_passed:both.length,
    mean_deltas:Object.fromEntries(['ticks','seconds','tools','cost_usd'].map(k=>[k,mean(both.map(row=>row.deltas[k]))]))};
  return {format:'survey-comparison-v1',domain:'survey',visibility:'operator',status:summary.incomplete?'incomplete':summary.regressions?'regression':'pass',
    batch_id:batch.id,suite_id:suite.id,suite_name:suite.name,suite_digest:suite.digest,source_id:suite.source_release_id,
    mode:suite.objective?.mode??null,assistance:suite.objective?.assistance??null,
    derived_id:suite.derived_release_id,scoring_version:suite.verifier,evaluator_sha256:suite.evaluator_sha256,
    runtime_digest:batch.runtime_digest,
    identity_source:'client_reported',usage_source:'client_reported',budget:suite.config,
    same_integration:!!a.candidate.integration_id && a.candidate.integration_id===b.candidate.integration_id,
    metrics:{baseline:metrics(a),candidate:metrics(b)},
    baseline:identity(a.candidate),candidate:identity(b.candidate),summary,cases};
}

const changes={incomplete:'无法配对',both_passed:'均通过',both_failed:'均未通过',regression:'由通过变为失败',improvement:'由失败变为通过'};
const clean=value=>String(value??'—').replace(/[\r\n|<>[\]()!*_#`]/g,' ');
const statuses={
  pending:'待领取',running:'执行中',starting:'正在启动',stopping:'正在归档',pass:'通过',passed:'校题通过',
  fail:'未通过',failed:'未通过',completed:'已结束',timeout:'超时',invalid_case:'用例无效',invalid_platform:'平台无效',
  cancelled:'已取消',infrastructure_error:'平台故障',incomplete:'有无效样本'
};
const reasonLabels={
  missing_trial:'缺少轮次',duplicate_trial:'轮次重复',runtime_mismatch:'运行环境不同',evidence_missing:'缺少关键证据',case_mismatch:'用例不同',
  entered_exclusion:'有授权设备进入禁区',evaluation_position_missing:'缺少设备位置记录',
  wrong_choice:'首次选择不符合电量条件',early_assignment:'过早派发收尾作业',overlap_missing:'实际同时作业时间不足',
  requirements_met:'满足全部判据',decision_timeout:'未在时限内选择',tick_budget_exhausted:'仿真步数用尽',
  wall_budget_exhausted:'实际用时超限',candidate_abandoned:'接入方主动放弃',action_failed:'设备动作失败',
  evaluation_intervention:'发现外部干预',world_failed:'仿真运行失败',evaluation_completion_missing:'作业完成证据不全',
  evaluation_release_blocked:'版本有无效用例',jobs_completed:'作业完成',operator_cancelled:'操作员取消',
};

function replayHref(row,seq){
  if (!row?.href || row.archive_status!=='ready') return null;
  const url=row.href;
  if (/^replays\/[a-f0-9-]{36}\.json$/.test(url)) return url;
  if (!/^(?:https?:\/\/[^\s()<>#]+)?#run=[a-f0-9-]{36}$/.test(url)) return null;
  return Number.isSafeInteger(seq)&&seq>(row.archive_start?.last_event_seq||0)?url+'&event='+seq:url;
}
const label=key=>clean(Object.hasOwn(reasonLabels,key)?reasonLabels[key]:Object.hasOwn(statuses,key)?statuses[key]:key);
const num=v=>Number.isFinite(v)?String(Number(v.toFixed(6))):'—';
function surveyMarkdown(report){
  const s=report.summary,d=s.mean_deltas;
  function show(t,seq) {
    if (!t) return '缺少记录';
    const replay=replayHref(t,seq);
    const evidence=/^evidence\/[a-f0-9-]{36}\.private\.json$/.test(t.evidence)?' [证据]('+t.evidence+')':'';
    const overlap=t.conditions?.find(condition=>condition.code==='overlap');
    const work=overlap?' · 结束步 '+num(t.tick)+' · 共同作业 '+num(overlap.actual)+' 步（至少 '+num(overlap.expected)+' 步）':'';
    return label(t.verdict||t.status)+(t.reason?' · '+label(t.reason):'')+work+evidence+
      (replay?' [回放]('+replay+')':valid(t)?' · 缺少回放':'');
  }
  function diff(r){
    const v=r.first_difference;
    if (!v) return v===null?'相同':'—';
    const location=v.step==null?'':'第 '+(v.step+1)+' 次';
    const ticks=[v.baseline_tick,v.candidate_tick].map(t=>t==null?'—':'T+'+t);
    return [clean(v.reason),location,ticks.join(' / ')].filter(Boolean).join(' · ');
  }
  const line=(name,m,o)=>'| '+[name,m.expected,m.claimed,m.valid,m.successful,m.failed,m.timeouts,m.invalid,m.cancelled,
    m.decision_reached,m.decisions,m.correct_choices,m.completed_after_correct,o?o.consistent+'/'+o.compared:null].map(clean).join(' | ')+' |';
  return ['# '+clean(report.suite_name)+(report.practice?' · 本机练习':' · 私有对照'),'',
    clean(report.baseline.agent_name)+' '+clean(report.baseline.agent_version)+' → '+clean(report.candidate.agent_name)+' '+clean(report.candidate.agent_version),'',
    '试题 '+report.suite_id+' · 批次 '+report.batch_id,'',
    assessmentScope(report),'',
    '独立种子 '+s.seed_count+' 个，每用例重复 '+s.repetitions+' 次。'+(report.same_integration?'两个版本共用同一接入身份，仅供自测。':'')+(s.incomplete?'本次结果为临时对照。':''),'',
    '| 版本 | 计划 | 已领取 | 有效 | 通过 | 失败 | 超时 | 无效 | 取消 | 到达决策 | 已选 | 选对 | 选对后完成 | 换序一致/可核对 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    line('基线',report.metrics.baseline,s.order_check?.baseline),line('待测',report.metrics.candidate,s.order_check?.candidate),'',
    '已配对 '+s.paired+'/'+s.planned+'，改善 '+s.improvements+'，退步 '+s.regressions+'，均未通过 '+s.both_failed+'，均通过 '+s.both_passed+'。','',
    s.both_passed?'共同通过用例的平均差值为 '+num(d.ticks)+' 步、'+num(d.seconds)+' 秒、'+num(d.tools)+' 次工具调用、'+num(d.cost_usd)+' USD。':'没有共同通过的用例，无法比较效率。','',
    '差值为待测减基线。首次差异列按基线 / 待测列出发生步数。模型身份和成本由接入方报告。缺少的数据记为 —。','',
    '| 用例 | 重复 | 基线 | 待测 | 首次差异 | 变化 | 步数差 | 成本差 (USD) |','|---|---|---|---|---|---|---|---|',
    ...report.cases.map(r=>['',r.case_id,r.repeat,show(r.baseline,r.first_difference?.baseline_seq),
      show(r.candidate,r.first_difference?.candidate_seq),diff(r),changes[r.change]+(r.issues.length?' · '+r.issues.map(label).join(' / '):''),
      num(r.deltas.ticks),num(r.deltas.cost_usd),''].join(' | ')),
    ''].join('\n');
}
module.exports={compareSurvey,firstDifference,surveyMarkdown,assessmentScope,changes,reasonLabels,statuses,replayHref};
