'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {compareBoard,compareFlights,eventEvidence,distribution,markdown,comparisonLabels} = require('../packages/control/src/evaluation-report');
const {exitCode,parse} = require('../scripts/evaluate-comparison');

function board() {
  const ids = ['A','B'];
  return {
    batch:{id:'batch',runtime_digest:'world',suite:{id:'transport-interruption-v2',digest:'digest',
      seeds:[42,43,44],config:{experiment:{id:'transport-interruption-v2'},max_ticks:1000,max_wall_seconds:1800}},repetitions:2},
    scoring_policy:{version:'composite-v2'},
    entries:ids.map(id=>({candidate:{id,agent_name:id,agent_version:'v1',model:'none',provider:'builtin',
      integration_id:'private',settings:{key:'private'}}})),
    trials:ids.flatMap(candidate_id=>[44,42,43].flatMap(seed=>[2,1].map(repeat=>{
      const delta=candidate_id==='B' && seed===43 && repeat===2 ? 7 : 0;
      return {run_id:randomUUID(),status:'completed',success:true,tick:150+delta,archive_status:'ready',
        runtime_digest:'world',candidate_id,seed,repeat,experiment_score:{interrupted:true,
          fault:{tick:50,seq:23,agent_id:'vehicle-3'},reassignment:{tick:50+delta,seq:24,agent_id:'vehicle-5'},reassignment_delay:delta}};
    }))),
  };
}
const compare = b=>compareBoard(b,'A','B','https://example.com/');

test('pairs by fixed seed and repeat, not row order or first place, and redacts enrollment details',()=>{
  const b=board(), r=compare(b);
  assert.equal(r.summary.planned,6);
  assert.equal(r.summary.regressions,1);
  assert.deepEqual(r.summary.distribution.reassignment_delay,{count:6,min:0,median:0,p95:7,max:7,mean:7/6});
  assert.equal(r.cases[3].deltas.reassignment_delay,7);
  assert.equal(r.cases[3].seed,43);
  assert.equal(r.cases[3].repeat,2);
  assert.equal(r.cases[0].baseline.metrics.reassignment_delay,0);
  assert(!JSON.stringify(r).includes('private'));
  assert.match(markdown(r),/43 \/ 2 .*\+7/);
  assert.match(markdown(r),/https:\/\/example.com\/#run=.+&event=24/);
  assert.equal(exitCode(r,true),1);
  assert.equal(exitCode(r,false),0);
  b.entries[1].candidate.model='stochastic';
  assert.equal(exitCode(compare(b),true),0);
  assert.equal(compareBoard(b,'B','A').cases[3].deltas.reassignment_delay,-7);
  assert.throws(()=>compareBoard(b,'A','A'),/distinct/);
});

test('the report identifies model revisions and configurations even when the Agent name is identical',()=>{
  const b=board();
  const [a,c]=b.entries.map(e=>e.candidate);
  for (const item of [a,c]) Object.assign(item,{agent_name:'Planner',provider:'provider',model:'test-model',model_version:'old'});
  c.model_version='new';
  assert.match(markdown(compare(b)),/Planner · v1 .*provider · test-model · old.*Planner · v1 .*provider · test-model · new/);
  c.model_version='old';
  a.config_sha256='1'.repeat(64); c.config_sha256='2'.repeat(64);
  assert.match(markdown(compare(b)),/111111111111.*222222222222/);
  c.config_sha256=a.config_sha256;
  const [left,right]=comparisonLabels(compare(b));
  assert(left.endsWith(' / A') && right.endsWith(' / B'));
  assert(!markdown(compare(b)).includes('private'));
});

test('missing evidence and incompatible runtimes never become zeroes or enter distributions',()=>{
  for (const [mutate,code] of [
    [b=>b.trials.pop(),'missing_trial'],
    [b=>b.trials.push(b.trials[0]),'duplicate_trial'],
    [b=>b.trials[0].runtime_digest='other','runtime_mismatch'],
    [b=>delete b.trials[0].runtime_digest,'runtime_missing'],
    [b=>b.trials[0].archive_status='pending','archive_unavailable'],
    [b=>b.trials[0].status='infrastructure_error','infrastructure_error'],
    [b=>b.trials[0].archive_start={revision:90,tick:51},'snapshot_truncated'],
    [b=>b.trials[0].experiment_score.fault=null,'missing_fault'],
    [b=>b.trials[0].experiment_score.interrupted=false,'not_interrupted'],
    [b=>b.trials[0].experiment_score.reassignment=null,'missing_reassignment'],
    [b=>b.trials[0].experiment_score.reassignment_delay=null,'invalid_delay'],
    [b=>b.trials[0].tick=null,'missing_metric'],
  ]) {
    const b=board();mutate(b);
    const r=compare(b), row=r.cases.find(c=>c.issues.includes(code));
    assert(row,code);
    assert.equal(row.deltas.reassignment_delay,null);
    assert.equal(row.deltas.total_ticks,null);
    assert.equal(exitCode(r,true),2);
    assert.equal(r.summary.distribution.reassignment_delay.count,5);
  }
  assert.equal(distribution([null,undefined,NaN]).mean,null);
  assert.equal(distribution([1,2,3,4]).median,2.5);
});

test('a lost acceptance is a regression even when a failed policy never dispatched',()=>{
  const b=board(), row=b.trials.at(-1);
  Object.assign(row,{status:'failed',success:false});
  row.experiment_score.reassignment=null;
  const r=compare(b);
  assert.equal(r.summary.regressions,2);
  assert.equal(r.summary.incomplete,0);
  assert(r.cases.some(c=>c.regressions.includes('acceptance') && c.deltas.reassignment_delay===null));
});

test('truncation hides unavailable event links without hiding later same-tick events',()=>{
  const row=board().trials[0];
  row.archive_start={revision:50,tick:50,last_event_seq:23};
  const e=eventEvidence(row);
  assert.equal(e.fault.href,null);
  assert(e.reassignment.href.endsWith('&event=24'));
  assert(e.run);
  assert.equal(eventEvidence({...row,archive_status:'failed'}).run,null);
});

test('flight evaluation keeps pairing per course and engine, physics, budget and acceptance checks',()=>{
  const a={format:'3dbox-drone-evaluation-v1',policy:'baseline',budget:{maxTicks:5000},
    results:[0,1].map(courseIndex=>({courseIndex,courseName:'Hall '+courseIndex,seed:42,repeat:0,
      completed:true,outcome:'completed',seconds:18,collisions:0,misses:0,engineHash:'engine',
      physics:'kinematic-3d-v1',courseHash:'course'+courseIndex,drone:{radius:.35}}))};
  const b=structuredClone(a);b.policy='custom-agent';b.results.reverse();b.results[0].misses=2;
  const report=compareFlights(a,b);
  assert.equal(report.summary.planned,2);
  assert.equal(report.cases[1].deltas.misses,2);
  assert.equal(report.cases[1].repeat,1);
  assert.match(markdown(report),/漏环.*碰撞.*完成用时/);
  for (const field of ['engineHash','courseHash','physics','drone']) {
    const c=structuredClone(b);c.results[0][field]='other';
    assert.equal(compareFlights(a,c).cases[1].deltas.misses,null);
  }
  b.budget.maxTicks=2500;
  assert.equal(compareFlights(a,b).summary.incomplete,2);
});
test('bounded CLI rejects ambiguous modes, incomplete comparisons and invalid budgets',()=>{
  for (const args of [[],['--demo','--local'],['--flights'],['--local','--timeout','0'],
    ['--local','--repetitions','6'],['--batch','bad','--baseline','a','--candidate','b']]) assert.throws(()=>parse(args));
});

test('CLI distinguishes missing defaults from empty shell arguments before any World starts',()=>{
  for (const flag of ['--baseline','--candidate','--out','--suite','--manifest','--batch','--timeout','--repetitions']) {
    for (const value of ['',' \t ']) assert.throws(()=>parse(['--local',flag,value]),new RegExp(flag));
  }
  assert.equal(parse(['--local']).suite,'transport-interruption-v2');
  assert.doesNotThrow(()=>parse(['--local','--baseline','same.js','--candidate','same.js']));
});

function flightReport() {
  return {format:'3dbox-drone-evaluation-v1',policy:'baseline',budget:{maxTicks:5000,stepTicks:8},
    plan:{courseCount:1,seeds:[42,43],repeats:2},summary:{attempts:4,completed:4},
    results:[42,43].flatMap(seed=>[0,1].map(repeat=>({seed,repeat,courseIndex:0,courseHash:'hall',
      completed:true,outcome:'completed',seconds:18,collisions:0,misses:0,engineHash:'engine',
      physics:'kinematic-3d-v1',drone:{shape:{radius:0.35,height:0.4},axes:[1,2,3]}})))};
}

test('planned flight pairs include missing rows even when both files dropped a whole seed',()=>{
  const a=flightReport(), b=flightReport();
  for (const r of [a,b]) {
    r.results.splice(2);
    r.summary.completed=2;
  }
  const result=compareFlights(a,b);
  assert.equal(result.summary.planned,4);
  assert.equal(result.summary.incomplete,2);
  assert.equal(result.summary.distribution.seconds.count,2);
  assert.deepEqual(result.cases.slice(2).map(r=>[r.seed,r.repeat,r.issues]),[[43,1,['missing_trial']],[43,2,['missing_trial']]]);
  assert.equal(exitCode(result,true),2);
  a.results[1].seed=44;
  assert(compareFlights(a,b).cases.some(row=>row.issues.includes('unexpected_trial')));
  assert.throws(()=>compareFlights(a,{...b,plan:{courseCount:1,seeds:[42,42],repeats:2}}),/invalid_drone_plan/);
  assert.throws(()=>compareFlights(a,{...b,plan:{...a.plan,repeats:1e9}}),/invalid_drone_plan/);
  assert.throws(()=>compareFlights(a,{...b,results:[b.results[0],b.results[0]]}),/duplicate_drone_trial/);
});

test('flight validation checks declared counts, result consistency and legacy grid holes',()=>{
  const a=flightReport(), b=flightReport();
  b.results[0].outcome='timeout';
  assert.equal(exitCode(compareFlights(a,b),true),2);
  b.results[0].completed=false;
  assert.equal(exitCode(compareFlights(a,b),true),2);
  b.summary.completed--;
  assert.equal(exitCode(compareFlights(a,b),true),1);
  delete a.plan;
  assert.match(markdown(compareFlights(a,a)),/旧报告缺少评测计划/);
  a.results.splice(2);
  a.summary.completed=2;
  assert(compareFlights(a,a).cases[0].issues.includes('attempts_mismatch'));
  a.summary.attempts=2;
  a.results[1].repeat=2;
  assert(compareFlights(a,a).cases[0].issues.includes('invalid_trial_grid'));
});

test('flight comparisons ignore JSON object order and preserve array order',()=>{
  const a=flightReport(), b=flightReport();
  b.budget={stepTicks:8,maxTicks:5000};
  b.results[1].drone={axes:[1,2,3],shape:{height:0.4,radius:0.35}};
  assert.equal(exitCode(compareFlights(a,b),true),0);
  b.results[1].drone.axes.reverse();
  assert(compareFlights(a,b).cases[1].issues.includes('course_mismatch'));
  a.courseDetails={hall:{sequence:['gate-a','gate-b']}};
  b.courseDetails={hall:{sequence:['gate-b','gate-a']}};
  assert(compareFlights(a,b).cases[0].issues.includes('course_mismatch'));
});

test('demo cleanup resolves a lost create response by request ID and leaves other runs alone',async t=>{
  const {demoComparison}=require('../scripts/lib/demo-comparison');
  const endpoint='http://127.0.0.1:8787/control/mcp/control';
  const stop=new AbortController(),seen=[];
  let requestId;
  const own={run_id:randomUUID(),status:'running',control_epoch:3,config:{experiment:{id:'transport-interruption-v1'}}};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if (String(url).endsWith('/control/runs/v1/runs')) {
      assert(!init.signal.aborted);
      return Response.json({runs:[{...own,run_id:randomUUID(),request_id:randomUUID()},
        {...own,run_id:randomUUID(),request_id:requestId,evaluation:{trial_id:'keep'}},
        {...own,request_id:requestId}]});
    }
    assert.equal(String(url),endpoint);
    const {params:{name,arguments:args}}=JSON.parse(init.body);
    const ok=structuredContent=>Response.json({result:{structuredContent}});
    if (name==='box_get_capabilities') return ok({experiments:[own.config.experiment]});
    if (name==='box_create_run') {
      requestId=args.request_id;
      stop.abort(Error('lost response'));
      throw stop.signal.reason;
    }
    seen.push(name);
    assert(!init.signal.aborted);
    assert.equal(args.run_id,own.run_id);
    if (name==='box_get_run') return ok(own);
    assert.equal(args.control_epoch,own.control_epoch);
    return ok({...own,status:'cancelled'});
  });
  await assert.rejects(demoComparison({endpoint,token:'test',consoleBase:'/',signal:stop.signal}),err=>{
    assert.equal(err.message,'lost response');
    assert.deepEqual(err.cleanup,{runs:[{run_id:own.run_id,status:'cancelled'}],
      unresolved_run_ids:[],unresolved_request_ids:[]});
    return true;
  });
  assert.deepEqual(seen,['box_get_run','box_cancel_run']);
});

test('failed demo cleanup keeps the original cause and reports the unresolved run',async t=>{
  const {demoComparison}=require('../scripts/lib/demo-comparison');
  const id=randomUUID();
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const {params:{name}}=JSON.parse(body);
    const ok=structuredContent=>Response.json({result:{structuredContent}});
    if (name==='box_get_capabilities') return ok({experiments:[{id:'transport-interruption-v1'}]});
    if (name==='box_create_run') return ok({run_id:id,status:'running'});
    if (name==='box_advance') return Response.json({result:{isError:true,structuredContent:{code:'world_session_lost'}}});
    return new Response('',{status:503});
  });
  await assert.rejects(demoComparison({endpoint:'http://localhost/mcp/control',token:'test',consoleBase:'/',
    signal:new AbortController().signal}),err=>{
    assert.equal(err.code,'world_session_lost');
    assert.deepEqual(err.cleanup.unresolved_run_ids,[id]);
    assert(markdown({status:'error',error:err.code,cleanup:err.cleanup}).includes(id));
    return true;
  });
});
