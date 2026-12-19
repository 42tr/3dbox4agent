'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {distribution} = require('../packages/control/src/evaluation-report');

function checkPilot(input,loadReport) {
  const check = (condition,message)=>{ if (!condition) throw Error(message); };
  check(input?.format==='3dbox-pilot-v1' && Array.isArray(input.firstUse) && Array.isArray(input.projects),
    'Expected a 3dbox-pilot-v1 file');
  const unique = (rows,field)=>{
    const ids = rows.map(row=>row.id);
    check(ids.every(id=>typeof id==='string' && id.trim()===id && id) && new Set(ids).size===ids.length,
      field+' requires a unique anonymous ID for every entry');
  };
  unique(input.firstUse,'firstUse');
  unique(input.projects,'projects');
  const cohort = input.firstUse.slice(0,5);
  const steps = new Map();
  const duration = value=>Number.isFinite(value) && value>=0;
  const successful = cohort.filter(row=>{
    check(typeof row.independent==='boolean' && typeof row.foundReassignment==='boolean' &&
      (row.seconds===null || duration(row.seconds)) && (row.deploymentSeconds==null || duration(row.deploymentSeconds)),
      'Invalid first use observation '+row.id);
    check(row.slowSteps==null || Array.isArray(row.slowSteps),'Invalid slow steps for '+row.id);
    const seen = new Set();
    for (const step of row.slowSteps || []) {
      const timed = typeof step!=='string';
      const name = timed ? step?.name : step;
      check(typeof name==='string' && name.trim() && !seen.has(name.trim()) && (!timed || duration(step.seconds)),
        'Invalid or repeated slow step for '+row.id);
      const key = name.trim();
      seen.add(key);
      const item = steps.get(key) || {name:key,mentions:0,seconds:[]};
      item.mentions++;
      if (timed) item.seconds.push(step.seconds);
      steps.set(key,item);
    }
    return row.independent && row.foundReassignment && row.seconds!==null && row.seconds<=900;
  });
  const batches = new Set();
  const projects = input.projects.map(project=>{
    check(Array.isArray(project.comparisons),'Missing comparisons for '+project.id);
    check(project.willingToRepeat==null || typeof project.willingToRepeat==='boolean',
      'Invalid follow-up response for '+project.id);
    const rows = project.comparisons.map(entry=>{
      const when = Date.parse(entry.at);
      check(Number.isFinite(when) && /(?:Z|[+-]\d\d:\d\d)$/.test(entry.at),'Include a time zone for '+project.id);
      const report = loadReport(entry.report);
      check(report?.format==='3dbox-comparison-v1' && report.domain==='transport' && report.batch_id &&
        Array.isArray(report.cases) && report.cases.length, 'Expected a transport batch report for '+project.id);
      check(!batches.has(report.batch_id),'Repeated batch for '+project.id);
      batches.add(report.batch_id);
      const differentVersions = ['agent_version','provider','model','model_version'].some(key=>
        report.baseline[key] && report.candidate[key] && report.baseline[key]!==report.candidate[key]);
      const eligible = ['pass','regression'].includes(report.status) && differentVersions && report.baseline.id!==report.candidate.id &&
        report.cases.every(c=>['pass','regression'].includes(c.status));
      const note = entry.finding;
      let located = false;
      if (note) {
        const row = report.cases.find(c=>c.seed===note.seed && c.repeat===note.repeat);
        const delta = row?.deltas?.[note.metric];
        located = Boolean(note.explanation?.trim() && row && (
          (['reassignment_delay','total_ticks'].includes(note.metric) && Number.isFinite(delta) && delta!==0) ||
          (note.metric==='acceptance' && row.regressions?.includes('acceptance'))));
        check(located,'Finding does not match a change in '+project.id);
      }
      const digest = typeof report.suite_digest==='string' ? report.suite_digest.trim() : '';
      return {when,eligible,located,digest};
    }).filter(row=>row.eligible);
    const verified = rows.filter(row=>row.digest);
    const qualified = verified.some(a=>a.located && verified.some(b=>
      a!==b && a.digest===b.digest && Math.abs(a.when-b.when)<=14*86400000));
    return {id:project.id,validComparisons:verified.length,pendingSuiteDigest:rows.length-verified.length,
      located:verified.some(r=>r.located),qualified};
  });
  const observedSteps = Array.from(steps.values(),s=>({...s,seconds:distribution(s.seconds)}));
  const firstUse = {observed:cohort.length,within15Minutes:successful.length,
    deploymentSeconds:distribution(cohort.map(row=>row.deploymentSeconds)),
    comparisonSeconds:distribution(cohort.map(row=>row.seconds)),
    slowestSteps:observedSteps.filter(step=>step.seconds.count)
      .sort((a,b)=>b.seconds.median-a.seconds.median || b.mentions-a.mentions).slice(0,2),
    untimedSteps:observedSteps.filter(step=>!step.seconds.count).map(({name,mentions})=>({name,mentions})),
    status:cohort.length<5?'pending':successful.length>=4?'pass':'revise'};
  const willing = input.projects.filter(p=>p.willingToRepeat===true).length;
  const answered = input.projects.filter(p=>typeof p.willingToRepeat==='boolean').length;
  const followUp = {answered,willing,unanswered:input.projects.length-answered,
    status:willing>=2?'ready':answered>=2?'interview':'pending'};
  const qualified = projects.filter(p=>p.qualified).length;
  const reuse = {qualified,required:3,status:qualified>=3?'pass':'pending',projects};
  return {firstUse,followUp,reuse,met:firstUse.status==='pass' && reuse.status==='pass'};
}

if (require.main===module) {
  try {
    const file = path.resolve(process.argv[2] || 'examples/evaluation/pilot.json');
    const read = name=>JSON.parse(fs.readFileSync(path.resolve(path.dirname(file),name),'utf8'));
    const result = checkPilot(read(file),read);
    console.log(JSON.stringify(result,null,2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
module.exports = {checkPilot};
