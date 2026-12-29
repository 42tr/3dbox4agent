'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {compareSurvey,surveyMarkdown,firstDifference}=require('../packages/control/src/survey-report');
const {parse,exitCode}=require('../scripts/evaluate-comparison');
const {protocol}=require('../packages/control/src/survey-agent');

function fixture(){
  const batch={id:randomUUID(),runtime_digest:'fixed',repetitions:2,suite:{protocol,id:'exam-test',name:'庭院巡检',
    case_count:2,config:{max_ticks:100,max_wall_seconds:200},verifier:'survey-proof-v1'}};
  const entries=['a','b'].map(id=>({candidate:{id,agent_name:'巡检'+id,agent_version:'v1',provider:'builtin',model:'none',settings:{secret:'HIDDEN'}}}));
  const trials=[];
  for (const repeat of [1,2])for(const reverse of [true,false])for(const candidate_id of ['a','b']){
    trials.push({id:randomUUID(),run_id:randomUUID(),candidate_id,repeat,reverse,case_id:reverse?'case-2':'case-1',seed:42,
      runtime_digest:'fixed',conditions:[{code:'execution',done:true}],archive_status:'ready',
      success:true,verdict:'pass',tick:candidate_id==='a'?40:41,tool_calls:12});
  }
  return {batch,trials,entries};
}
test('survey pairs keep order variants and repetitions distinct, with no implicit usage',()=>{
  const b=fixture();
  const r=compareSurvey(b,'a','b');
  assert.equal(r.summary.both_passed,4);
  assert.equal(r.summary.mean_deltas.ticks,1);
  assert.equal(r.summary.mean_deltas.cost_usd,null);
  assert.equal(r.summary.mean_deltas.seconds,null);
  assert.equal(r.summary.mean_deltas.tools,0);
  assert.equal(r.status,'pass');
  assert(!JSON.stringify(r).includes('HIDDEN'));
  assert.match(surveyMarkdown(r),/均通过 4/);
  assert.throws(()=>compareSurvey(b,'a','a'),/select_two_distinct_candidates/);
  const options=parse(['--survey','--batch',b.batch.id,'--baseline','a','--candidate','b']);
  assert(options.survey);
  assert.throws(()=>parse(['--survey','--demo']),/requires --batch/);
});
test('reports explain the assessed capability and only claim recorded navigation assistance',()=>{
  const b=fixture();
  assert.match(surveyMarkdown(compareSurvey(b,'a','b')),/未记录.*导航辅助/);
  for(const [mode,expected] of [['decision',/电量判断/],['goals',/作业选择、调度/]]){
    b.batch.suite.objective={mode,assistance:'automatic_navigation'};
    const report=compareSurvey(b,'a','b');
    assert.equal(report.mode,mode);
    assert.equal(report.assistance,'automatic_navigation');
    assert.match(surveyMarkdown(report),expected);
    assert.match(surveyMarkdown(report),/自动导航.*不反映底层驾驶或避障能力/);
  }
});
test('survey rejects invalid, incomplete, mixed or duplicated observations as comparable pairs',()=>{
  for(const change of [
    b=>b.trials.pop(),b=>b.trials.push(b.trials[0]),b=>b.trials[0].runtime_digest='other',
    b=>b.trials[0].reverse=!b.trials[0].reverse,b=>b.trials[0].verdict='invalid_platform',
    b=>b.trials[0].conditions=[],b=>b.trials[0].archive_status='missing',
  ]){
    const b=fixture();change(b);
    const r=compareSurvey(b,'a','b');
    assert.equal(r.summary.incomplete,1);assert.equal(r.summary.both_passed,3);
    assert.equal(exitCode(r,true),2);
  }
});
test('only shared successes contribute to efficiency and only scripted agents can gate CI',()=>{
  const b=fixture();
  Object.assign(b.trials[1],{success:false,verdict:'timeout',tick:100});
  const r=compareSurvey(b,'a','b');
  assert.equal(r.status,'regression');
  assert.equal(r.summary.regressions,1);assert.equal(r.summary.mean_deltas.ticks,1);
  assert.equal(exitCode(r,true),1);
  assert.equal(exitCode(r,false),0);
  const reversed=compareSurvey(b,'b','a');
  assert.equal(reversed.summary.improvements,1);assert.equal(reversed.summary.mean_deltas.ticks,-1);
  r.candidate.model='test-model';
  assert.equal(exitCode(r,true),0);
});
test('a missing execution is different from a changed dispatch',()=>{
  const a={progress:{claims:[{task_id:'west',agent_id:'x',action_request:'a',assigned_tick:5,assigned_seq:3}]}};
  const b=structuredClone(a);
  b.progress.claims[0].action_request='b';
  assert.equal(firstDifference(a,b),null);
  b.progress.claims[0].action_request=null;
  assert.equal(firstDifference(a,b).reason,'执行进度不同');
  b.progress.claims[0].agent_id='y';
  assert.equal(firstDifference(a,b).reason,'派工不同');
});

test('a recorded proof remains usable without the 3D replay and a blocked release is never comparable',()=>{
  const b=fixture();
  Object.assign(b.trials[0],{evidence_status:'recorded',archive_status:'missing'});
  let r=compareSurvey(b,'a','b');
  assert.equal(r.summary.paired,4);
  assert.match(surveyMarkdown(r),/缺少回放/);
  b.blocked=true;
  r=compareSurvey(b,'a','b');
  assert.equal(r.summary.incomplete,4);
  assert.equal(r.status,'incomplete');
  assert(r.cases.every(item=>item.issues.includes('evaluation_release_blocked')));
  assert.equal(r.summary.mean_deltas.ticks,null);
  assert.equal(exitCode(r,true),2);
});

test('first difference in concurrent work follows the simulation clock, not job completion order',()=>{
  const a={progress:{claims:[
    {task_id:'west',agent_id:'x',action_request:'a',assigned_tick:1,assigned_seq:3,
      work_ticks:[10,11],completed_tick:11,completed_seq:8},
    {task_id:'east',agent_id:'y',assigned_tick:4,assigned_seq:6},
  ]}};
  const b=structuredClone(a);
  const [west,east]=b.progress.claims;
  west.work_ticks=[11,12];west.completed_tick=12;
  east.assigned_tick=5;
  const diff=firstDifference(a,b);
  assert.equal(diff.step,1);
  assert.equal(diff.reason,'派工不同');
  assert.equal(diff.baseline_tick,4);
  assert.equal(diff.candidate_tick,5);
  east.assigned_tick=4;
  assert.equal(firstDifference(a,b).baseline_tick,10);
  east.assigned_tick=5;
  west.action_request=null;
  assert.equal(firstDifference(a,b).reason,'执行进度不同');
  assert.equal(firstDifference(a,b).step,0);
});

test('private reports use event links and portable practice paths without embedding credentials',()=>{
  const b=fixture();
  for (const row of b.trials) {
    row.trace={claims:[{task_id:row.candidate_id,agent_id:'x',assigned_seq:12,assigned_tick:23}]};
  }
  Object.assign(b.trials[0],{verdict:'fail',success:false,reason:'wrong_choice'});
  b.trials[0].archive_start={last_event_seq:12};
  const r=compareSurvey(b,'a','b','https://console.example/');
  const md=surveyMarkdown(r);
  assert.match(md,/首次选择不符合电量条件/);
  assert.match(md,/派工不同 · 第 1 次 · T\+23 \/ T\+23/);
  assert(md.includes('https://console.example/#run='+b.trials[1].run_id+'&event=12'));
  assert(!md.includes(b.trials[0].run_id+'&event=12'));
  assert(!md.includes('HIDDEN'));
  r.practice=true;
  const row=r.cases[0].baseline;
  row.href='replays/'+row.run_id+'.json';
  row.evidence='evidence/'+row.run_id+'.private.json';
  assert(surveyMarkdown(r).includes('[证据]('+row.evidence+') [回放]('+row.href+')'));
  assert.match(surveyMarkdown(r),/本机练习/);
  row.href='javascript:alert(document.cookie)';
  assert(!surveyMarkdown(r).includes('javascript:'));
});

test('demo shows observed overlap and finish ticks even when only one policy passed',()=>{
  const {parse,summaryText}=require('../scripts/evaluate-survey');
  assert.ok(!parse([]).summary);
  assert.equal(parse(['--example','warehouse','--summary']).summary,true);
  const b=fixture();
  for (const row of b.trials){
    const success=row.candidate_id==='b';
    Object.assign(row,{tick:43,success,verdict:success?'pass':'fail',
      conditions:[{code:'overlap',actual:success?4:0,expected:1,done:success}]});
  }
  const report=compareSurvey(b,'a','b');
  const text=summaryText(report,'out');
  assert.match(text,/baseline .*fail.*end tick 43.*overlap 0 ticks/);
  assert.match(text,/candidate .*pass.*end tick 43.*overlap 4 ticks/);
  assert.match(surveyMarkdown(report),/结束步 43 · 共同作业 0 步（至少 1 步）/);
  assert.match(surveyMarkdown(report),/结束步 43 · 共同作业 4 步/);
  assert.equal(report.summary.mean_deltas.ticks,null);
  report.cases[0].baseline.conditions[0].actual=null;
  assert.match(summaryText(report,'out'),/overlap — ticks/);
  assert.match(surveyMarkdown(report),/共同作业 — 步/);
  report.cases[0].issues=['evidence_missing'];
  assert.match(summaryText(report,'out'),/Incomplete: evidence_missing/);
  assert(!text.includes('HIDDEN'));
});
