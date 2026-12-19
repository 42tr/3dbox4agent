'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {checkPilot} = require('../scripts/check-evaluation-pilot');
const empty = require('../examples/evaluation/pilot.json');

const report = batch_id=>({format:'3dbox-comparison-v1',domain:'transport',status:'regression',
  batch_id,suite_digest:'a'.repeat(64),baseline:{id:'a',agent_version:'v1'},candidate:{id:'b',agent_version:'v2'},
  cases:[{status:'regression',seed:42,repeat:1,deltas:{reassignment_delay:7}}]});
const project = id=>({id,comparisons:[
  {at:'2027-01-01T10:00:00+08:00',report:id+'-a.json'},
  {at:'2027-01-15T10:00:00+08:00',report:id+'-b.json',finding:{seed:42,repeat:1,
    metric:'reassignment_delay',explanation:'备车晚 7 步接单'}},
]});
const sample = ()=>({...empty,firstUse:[1,2,3,4,5].map(i=>({id:'P'+i,independent:true,foundReassignment:true,
  seconds:i===1?901:900})),projects:['One','Two','Three'].map(project)});

test('empty observations are pending, never substitute automated demos for people',()=>{
  const r=checkPilot(empty,report);
  assert.equal(r.met,false);
  assert.equal(r.firstUse.status,'pending');
  assert.equal(r.reuse.status,'pending');
  assert.equal(r.followUp.status,'pending');
  assert.deepEqual(r.firstUse.slowestSteps,[]);
  assert.equal(r.firstUse.deploymentSeconds.median,null);
});
test('separates setup time, ranks timed steps, and keeps interest distinct from actual reuse',()=>{
  const data=sample();
  Object.assign(data.firstUse[0],{deploymentSeconds:120,slowSteps:['入口',{name:'登录',seconds:30},{name:'定位回放',seconds:70}]});
  Object.assign(data.firstUse[1],{deploymentSeconds:180,slowSteps:[{name:'登录',seconds:10},{name:'启动测试',seconds:35}]});
  data.projects[0].willingToRepeat=true;
  data.projects[1].willingToRepeat=false;
  const r=checkPilot(data,report);
  assert.equal(r.firstUse.deploymentSeconds.median,150);
  assert.equal(r.firstUse.comparisonSeconds.median,900);
  assert.deepEqual(r.firstUse.slowestSteps.map(s=>s.name),['定位回放','启动测试']);
  assert.deepEqual(r.firstUse.untimedSteps,[{name:'入口',mentions:1}]);
  assert.deepEqual(r.followUp,{answered:2,willing:1,unanswered:1,status:'interview'});
  assert.equal(r.reuse.qualified,3);
  data.projects[2].willingToRepeat=true;
  assert.equal(checkPilot(data,report).followUp.status,'ready');
  data.firstUse[0].slowSteps.push({name:'回放',seconds:-1});
  assert.throws(()=>checkPilot(data,report),/slow step/);
});
test('inclusive 15 minute and 14 day limits, assistance and project-level findings',()=>{
  const data=sample();
  assert.equal(checkPilot(data,report).met,true);
  assert.equal(checkPilot(data,id=>{
    const r=report(id);r.candidate.agent_version='v1';return r;
  }).reuse.qualified,0);
  data.firstUse[1].independent=false;
  data.projects[0].comparisons[1].at='2027-01-15T10:00:01+08:00';
  const r=checkPilot(data,report);
  assert.equal(r.firstUse.status,'revise');
  assert.equal(r.reuse.qualified,2);
  assert.equal(r.met,false);
});
test('reused batches, false findings and repeated participants are rejected',()=>{
  const data=sample();
  assert.throws(()=>checkPilot(data,()=>report('one')),/Repeated batch/);
  data.projects[1].comparisons[1].finding.seed=44;
  assert.throws(()=>checkPilot(data,report),/does not match/);
  data.firstUse.push(data.firstUse[0]);
  assert.throws(()=>checkPilot(data,report),/unique/);
});

test('reuse and its finding must belong to two distinct batches on one verified suite',()=>{
  const data=sample();
  const mixed = id=>({...report(id),suite_digest:(id.endsWith('-b.json')?'b':'a').repeat(64)});
  assert.equal(checkPilot(data,mixed).reuse.qualified,0);
  for (const missing of [null,undefined,'','  ',42]) {
    const pending=checkPilot(data,id=>({...report(id),suite_digest:missing})).reuse;
    assert.equal(pending.qualified,0);
    assert.equal(pending.projects[0].pendingSuiteDigest,2);
    assert.equal(pending.projects[0].validComparisons,0);
  }
  data.projects[0].comparisons.push({at:'2027-01-08T08:00:00Z',report:'One-c.json'});
  // The finding is in B, so a second A alone is insufficient.
  assert.equal(checkPilot(data,mixed).reuse.qualified,0);
  assert.equal(checkPilot(data,id=>id==='One-c.json'?{...report(id),suite_digest:'b'.repeat(64)}:mixed(id)).reuse.qualified,1);
});
