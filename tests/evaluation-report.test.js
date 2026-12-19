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
