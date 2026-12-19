'use strict';

const {flightIndex} = require('./flight-plan');

// The CLI and Console use the same pairing, evidence checks and sign convention.
const FORMAT = '3dbox-comparison-v1';
const finite = value => Number.isFinite(value) ? value : null;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reasons = {
  missing_trial:'缺少运行', duplicate_trial:'重复的试题记录', pending:'等待领取', running:'执行中',
  infrastructure_error:'平台故障', runtime_missing:'缺少环境指纹', runtime_mismatch:'运行环境不同',
  archive_unavailable:'归档未就绪', snapshot_truncated:'事件快照已截断',
  missing_fault:'缺少故障事件', not_interrupted:'运输未中断', missing_reassignment:'缺少重新派车事件',
  invalid_delay:'恢复步数与事件不一致', missing_metric:'缺少指标', baseline_failed:'基线未通过',
  course_mismatch:'课程或飞行参数不同', invalid_result:'运行结果不完整', cancelled:'运行取消',
  agent_execution_error:'Agent 执行异常', unsupported_protocol:'协议不兼容', budget_mismatch:'运行预算不同',
  budget_missing:'缺少运行预算', control_http_503:'Control 暂不可用', comparison_timeout:'命令超出时间预算',
  permission_denied:'没有访问权限', suite_version_unavailable:'试题摘要不匹配，请使用发布时的构建重跑',
  control_build_required:'请先构建 Control 服务', invalid_evaluation_manifest:'试题文件格式无效',
  missing_integration_token:'请设置 BOX_CONTROL_TOKEN', invalid_json:'无法读取 JSON 格式的输入',
  attempts_mismatch:'尝试次数与计划或明细不符', completion_mismatch:'完成次数与明细不符',
  invalid_trial_grid:'课程、种子或轮次有缺口', unexpected_trial:'运行不在评测计划内',
  invalid_drone_plan:'穿环评测计划无效', invalid_drone_trial:'穿环试题编号无效',
  duplicate_drone_trial:'穿环试题重复', invalid_drone_report:'穿环报告无效',
  comparison_interrupted:'对照已中断',
};
function reasonText(code) { return reasons[code] || code; }

function distribution(samples) {
  const values = samples.filter(Number.isFinite).sort((a,b) => a-b);
  const count = values.length;
  if (!count) return {count, min:null, median:null, p95:null, max:null, mean:null};
  return {count, min:values[0], median:(values[Math.floor((count-1)/2)] + values[Math.floor(count/2)])/2,
    p95:values[Math.ceil(count*.95)-1], max:values[count-1], mean:values.reduce((a,b) => a+b, 0)/count};
}

function eventEvidence(row, base = '') {
  const issues = [], score = row.experiment_score;
  const ready = row.archive_status === 'ready' && uuid.test(row.run_id);
  const run = ready ? base+'#run='+row.run_id : null;
  const start = row.archive_start;
  function link(mark) {
    if (!mark || !Number.isSafeInteger(mark.seq) || mark.seq < 1 || !Number.isSafeInteger(mark.tick)) return null;
    const truncated = start?.revision > 0 && (mark.tick < start.tick ||
      (mark.tick === start.tick && mark.seq <= start.last_event_seq));
    if (truncated) issues.push('snapshot_truncated');
    return {tick:mark.tick, seq:mark.seq, agent_id:mark.agent_id, href:run && !truncated ? run+'&event='+mark.seq : null};
  }
  if (!ready) issues.push('archive_unavailable');
  const fault = link(score?.fault), reassignment = link(score?.reassignment);
  let delay = null;
  if (!fault) issues.push('missing_fault');
  else if (!score.interrupted) issues.push('not_interrupted');
  else if (!reassignment) issues.push('missing_reassignment');
  else if (reassignment.seq <= fault.seq || reassignment.tick < fault.tick ||
      score.reassignment_delay !== reassignment.tick-fault.tick) issues.push('invalid_delay');
  else delay = score.reassignment_delay;
  return {run, fault, reassignment, delay, issues:[...new Set(issues)]};
}

function transportRow(row, base) {
  const evidence = eventEvidence(row, base);
  const issues = [...evidence.issues];
  if (['infrastructure_error','cancelled','running','pending'].includes(row.status)) issues.unshift(row.status);
  if (row.execution_report?.outcome) issues.unshift(row.execution_report.outcome);
  if (!['completed','failed','timeout'].includes(row.status) || typeof row.success !== 'boolean') issues.push('invalid_result');
  if (!row.runtime_digest) issues.push('runtime_missing');
  if (finite(row.tick) === null) issues.push('missing_metric');
  return {run_id:row.run_id || null, attempt:row.attempt, status:row.status, reason:row.reason || null,
    success:row.success ?? null, runtime:row.runtime_digest || null, archive_status:row.archive_status,
    metrics:{reassignment_delay:evidence.delay, total_ticks:finite(row.tick)},
    replay:{run:evidence.run, fault:evidence.fault, reassignment:evidence.reassignment}, issues};
}

function pair(key, left, right, metrics, expectedRuntime, extraIssues = []) {
  const issues = new Set([...extraIssues, ...(left?.issues || []), ...(right?.issues || [])]);
  if (!left || !right) issues.add('missing_trial');
  if (left && right && (left.runtime !== right.runtime ||
      (expectedRuntime && expectedRuntime !== left.runtime))) issues.add('runtime_mismatch');
  if (left?.success === false && !['pending','running','infrastructure_error','cancelled'].includes(left.status)) issues.add('baseline_failed');
  const deltas = Object.fromEntries(metrics.map(metric => {
    const a = left?.metrics[metric], b = right?.metrics[metric];
    return [metric, !issues.size && Number.isFinite(a) && Number.isFinite(b) ? b-a : null];
  }));
  const regressions = metrics.filter(metric => deltas[metric] > 0);
  // A lost acceptance is meaningful even when a failed strategy never dispatched again.
  const canCheckAcceptance = !left?.issues.length && [...issues].every(issue =>
    ['missing_fault','not_interrupted','missing_reassignment'].includes(issue));
  if (canCheckAcceptance && left?.success === true && right?.success === false) regressions.push('acceptance');
  const status = regressions.length ? 'regression' : issues.size ? 'incomplete' : 'pass';
  return {...key, baseline:left, candidate:right, deltas, issues:[...issues], regressions, status};
}

function finish(domain, metadata, cases, metrics) {
  if (!cases.length) throw Error('empty_comparison');
  const counts = status => cases.filter(row => row.status === status).length;
  const incomplete = counts('incomplete'), regressions = counts('regression');
  const summary = {planned:cases.length, passed:counts('pass'), incomplete, regressions,
    distribution:Object.fromEntries(metrics.map(metric => [metric, distribution(cases.map(row => row.deltas[metric]))]))};
  return {format:FORMAT, domain, ...metadata, status:incomplete ? 'incomplete' : regressions ? 'regression' : 'pass', summary, cases};
}

function identity(c) {
  const {id, agent_name, agent_version, provider, model, model_version, config_sha256} = c;
  return {id, agent_name, agent_version, provider, model, model_version, config_sha256};
}
const transportMetrics = ['reassignment_delay','total_ticks'];
function compareBoard(board, baselineId, candidateId, base = '') {
  const {batch, entries, trials} = board;
  const {suite, repetitions} = batch;
  if (!['transport-interruption-v1','transport-interruption-v2'].includes(suite.config.experiment?.id))
    throw Error('unsupported_comparison_suite');
  const find = id => entries.find(e => e.candidate.id === id)?.candidate;
  const baseline = find(baselineId), candidate = find(candidateId);
  if (!baseline || !candidate || baselineId === candidateId) throw Error('select_two_distinct_candidates');
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5 ||
      !Array.isArray(suite.seeds) || !suite.seeds.length || new Set(suite.seeds).size !== suite.seeds.length)
    throw Error('invalid_evaluation_manifest');
  const cases = [];
  for (const seed of suite.seeds) for (let repeat=1; repeat<=repetitions; repeat++) {
    const issues = [];
    if (!batch.runtime_digest) issues.push('runtime_missing');
    const row = id => {
      const matches = trials.filter(t => t.seed === seed && t.repeat === repeat && t.candidate_id === id);
      if (matches.length > 1) issues.push('duplicate_trial');
      return matches.length === 1 ? transportRow(matches[0],base) : null;
    };
    cases.push(pair({seed,repeat},row(baselineId),row(candidateId),transportMetrics,batch.runtime_digest,issues));
  }
  return finish('transport',{batch_id:batch.id, suite_id:suite.id, suite_name:suite.name, suite_digest:suite.digest,
    ...(suite.config.transport_route ? {transport_route:suite.config.transport_route} : {}),
    scene_sha256:suite.scene_sha256, scoring_version:board.scoring_policy.version,
    budget:{max_ticks:suite.config.max_ticks,max_wall_seconds:suite.config.max_wall_seconds},
    baseline:identity(baseline), candidate:identity(candidate)},cases,transportMetrics);
}

function compareDemo(reference, external, base = '') {
  const row = run => transportRow({...run, success:run.result?.success, reason:run.reason || run.result?.reason,
    runtime_digest:run.runtime_digest},base);
  const mismatch = reference.config.seed !== external.config.seed ||
    reference.config.max_wall_seconds !== external.config.max_wall_seconds ||
    reference.config.experiment.id !== external.config.experiment.id || reference.config.max_ticks !== external.config.max_ticks;
  return finish('transport', {suite_id:reference.config.experiment.id, baseline:{id:'nearest'}, candidate:{id:'external'},
    budget:{max_ticks:reference.config.max_ticks,max_wall_seconds:reference.config.max_wall_seconds}},
    [pair({seed:reference.config.seed,repeat:1},row(reference),row(external),transportMetrics,null,mismatch?['budget_mismatch']:[])],transportMetrics);
}

// JSON object order is immaterial. Array indices (including gate order) are not.
function sameJson(a,b) {
  if (a===b) return true;
  if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length===Object.keys(b).length &&
    keys.every(key=>Object.prototype.hasOwnProperty.call(b,key) && sameJson(a[key],b[key]));
}

function compareFlights(left,right) {
  const metrics = ['misses','collisions','seconds'];
  const a = flightIndex(left), b = flightIndex(right), cases = [];
  const sharedIssues = [...a.issues,...b.issues];
  if (![left,right].every(r=>Number.isInteger(r.budget?.maxTicks) && r.budget.maxTicks>0 &&
      (r.budget.stepTicks===undefined || Number.isInteger(r.budget.stepTicks) && r.budget.stepTicks>0)))
    sharedIssues.push('budget_missing');
  else if (!sameJson(left.budget,right.budget)) sharedIssues.push('budget_mismatch');
  const courses = {};
  function course(report,row) {
    const hash = row?.courseHash;
    if (/^[0-9a-f]{64}$/.test(hash) && report.courseDetails?.[hash]) courses[hash]=report.courseDetails[hash];
  }
  function sample(r) {
    if (!r) return null;
    const issues = [];
    if (r.outcome === 'error') issues.push('infrastructure_error');
    else if (!['completed','failed','timeout'].includes(r.outcome) || r.completed!==(r.outcome==='completed'))
      issues.push('invalid_result');
    if (!r.engineHash || !r.courseHash || !r.physics) issues.push('runtime_missing');
    if (typeof r.completed !== 'boolean' || !metrics.every(m => Number.isFinite(r[m]))) issues.push('missing_metric');
    return {status:r.outcome, success:r.completed, runtime:r.engineHash || null, course:r.courseName,
      course_hash:r.courseHash, physics:r.physics, dynamics:r.dynamicsProfile || null, drone:r.drone || null,
      metrics:{misses:finite(r.misses), collisions:finite(r.collisions), seconds:r.completed ? finite(r.seconds) : null},
      issues};
  }
  for (const key of new Set([...a.expected.keys(),...b.expected.keys(),...a.rows.keys(),...b.rows.keys()])) {
    const l = a.rows.get(key), r = b.rows.get(key);
    const x = sample(l), y = sample(r), trial = l || r || a.expected.get(key) || b.expected.get(key);
    course(left,l); course(right,r);
    const issues = [...sharedIssues];
    if ([a,b].some(index=>index.hasPlan && !index.expected.has(key))) issues.push('unexpected_trial');
    if (x && y && (x.course_hash !== y.course_hash ||
        !sameJson(left.courseDetails?.[x.course_hash],right.courseDetails?.[y.course_hash]) ||
        !sameJson(x.physics,y.physics) ||
        !sameJson(x.dynamics,y.dynamics) || !sameJson(x.drone,y.drone)))
      issues.push('course_mismatch');
    cases.push(pair({course_index:trial.courseIndex, course:trial.courseName || trial.courseHash || '课程 '+(trial.courseIndex+1),
      seed:trial.seed, repeat:trial.repeat+1},x,y,metrics,null,issues));
  }
  const flightIdentity = r=>({id:r.policy,...(r.policySha256 ? {policy_sha256:r.policySha256} : {})});
  const plans_available = a.hasPlan && b.hasPlan;
  return finish('drone',{baseline:flightIdentity(left),candidate:flightIdentity(right),courses,budget:left.budget,
    plans_available},cases,metrics);
}

const label = {reassignment_delay:'重新派车（步）',total_ticks:'总步数',misses:'漏环',collisions:'碰撞',seconds:'完成用时（秒）'};
const safe = value => String(value ?? '—').replace(/[|\r\n<>\[\]#]/g,' ');
const delta = value => value == null ? '—' : (value>0?'+':'') + Number(value.toFixed(4));
function comparisonLabels({baseline,candidate}) {
  const entries = [baseline,candidate];
  const labels = entries.map(c=>{
    if (!c.agent_version) return c.id+(c.policy_sha256?' / '+c.policy_sha256.slice(0,12):'');
    const name = c.agent_name+' · '+c.agent_version;
    if (c.provider==='builtin' && c.model==='none' && (!c.model_version || c.model_version==='none')) return name;
    return name+' / '+[c.provider,c.model,c.model_version].filter(Boolean).join(' · ');
  });
  if (labels[0]!==labels[1] || baseline.id===candidate.id) return labels;
  // Same Agent and model, but a different registered configuration or enrollment.
  const hashes = entries.map(c=>c.config_sha256?.slice(0,12));
  const distinct = hashes.every(Boolean) && hashes[0]!==hashes[1];
  return labels.map((name,i)=>name+' / '+(distinct ? hashes[i] : entries[i].id));
}
function evidence(row) {
  const replay = row?.replay;
  if (!replay?.run) return '—';
  const event = (name,mark) => !mark ? '' : mark.href ? ' ['+name+' T+'+mark.tick+']('+mark.href+')' : ' '+name+' T+'+mark.tick+' #'+mark.seq;
  return '[回放]('+replay.run+')'+event('故障',replay.fault)+event('派车',replay.reassignment);
}
function markdown(report) {
  if (report.status === 'error') {
    const lines = ['# 评测未完成','',safe(reasonText(report.error))+'（'+safe(report.error)+'）'];
    if (report.cleanup) {
      lines.push('','## 示例清理','');
      for (const run of report.cleanup.runs) lines.push('- '+safe(run.run_id)+' · '+safe(run.status));
      for (const id of report.cleanup.unresolved_run_ids) lines.push('- 请核对未确认结束的运行 '+safe(id));
      for (const id of report.cleanup.unresolved_request_ids) lines.push('- 请核对未确认的创建请求 '+safe(id));
    }
    return lines.join('\n')+'\n';
  }
  const transport = report.domain==='transport';
  const metrics = Object.keys(report.summary.distribution);
  const [baseline,candidate] = comparisonLabels(report);
  const lines = ['# '+(transport?'运输中断':'无人机穿环')+'对照报告','',
    '基线 **'+safe(baseline)+'** → 候选 **'+safe(candidate)+'**',''];
  if (transport) {
    lines.push('试题 '+safe(report.suite_name || report.suite_id)+(report.suite_digest?' · 版本 '+report.suite_digest.slice(0,12):''),
      '','每次运行最多 '+report.budget.max_ticks+' 步、'+report.budget.max_wall_seconds+' 秒。','');
    const route = report.transport_route;
    if (route) lines.push('仓储点 ('+route.warehouse.join(', ')+') → 作业点 ('+route.site.join(', ')+')','');
  } else if (report.budget) {
    lines.push('每次飞行最多 '+report.budget.maxTicks+' 步，每次推进 '+report.budget.stepTicks+' 步。','');
  }
  if (!transport && !report.plans_available)
    lines.push('旧报告缺少评测计划，只能核对现有明细和已记录的汇总，无法确认双方均未记录的课程或种子。','');
  lines.push(
    '共 '+report.summary.planned+' 对，退化 '+report.summary.regressions+' 对，不完整 '+report.summary.incomplete+' 对。差值为候选减基线，正数表示增加。','',
    '| 指标 | 样本 | 最小 | 中位数 | P95 | 最大 | 均值 |','|---|---:|---:|---:|---:|---:|---:|');
  for (const key of metrics) {
    const d = report.summary.distribution[key];
    lines.push('| '+label[key]+' | '+d.count+' | '+[d.min,d.median,d.p95,d.max,d.mean].map(delta).join(' | ')+' |');
  }
  lines.push('','| 试题 / 种子 / 轮次 | 判断 | '+metrics.map(k=>label[k]).join(' | ')+' |'+(transport?' 基线 | 候选 |':''),
    '|'+Array(metrics.length+(transport?4:2)).fill('---').join('|')+'|');
  for (const row of report.cases) {
    const state = {pass:'通过',regression:'退化',incomplete:'不完整'}[row.status];
    const values = metrics.map(key=>[row.baseline?.metrics[key]??'—',row.candidate?.metrics[key]??'—'].join(' → ')+' ('+delta(row.deltas[key])+')');
    lines.push('| '+[safe(row.course||report.suite_id)+' / '+row.seed+' / '+row.repeat,
      [state,...row.issues.map(reasonText).map(safe)].join(' · '), ...values,
      ...(transport?[evidence(row.baseline),evidence(row.candidate)]:[])].join(' | ')+' |');
  }
  return lines.join('\n')+'\n';
}

module.exports = {FORMAT, markdown, comparisonLabels, distribution, reasonText, eventEvidence, compareBoard, compareDemo, compareFlights};
