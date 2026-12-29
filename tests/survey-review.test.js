'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {proximity,baseline,entries,locate,conditionDetail}=require('../packages/console/src/evaluation/review');

function offer(){
  const device={id:'rover',x:10,y:10};
  const tasks=[
    {id:'far',name:'东站',target:[13,14],candidates:[device]},
    {id:'near',name:'西仓',target:[10,8],candidates:[device]},
    {id:'other',name:'北仓',target:[10,10],candidates:[{...device,id:'other'}]},
  ];
  const claim={assigned_tick:3,assigned_revision:4,task_id:'far',name:'东站',agent_id:device.id,observation:{tasks}};
  return {objective:{mode:'goals',requirements:{min_completed:2}},progress:{claims:[claim]}};
}

test('proximity only considers options offered to the dispatching vehicle and handles equal distances',()=>{
  const proof=offer();
  const [decision]=proximity(proof);
  assert.equal(decision.matched,false);
  assert.equal(decision.picked.meters,5);
  assert.equal(decision.nearest.meters,2);
  assert.equal(decision.revision,4);
  const options=proof.progress.claims[0].observation.tasks;
  options[0].target=[8,10];
  assert.equal(proximity(proof)[0].matched,true);
  options[1].target=[null,9];
  assert.equal(proximity(proof),undefined);
});

test('no preference is inferred for constrained choices or a missing observation',()=>{
  for(const constraint of [{exclusion:{radius:2}},{last_task_name:'西仓'},{overlap_names:['东站','西仓']}]){
    const proof=offer();
    Object.assign(proof.objective.requirements,constraint);
    assert.equal(proximity(proof),undefined);
  }
  const proof=offer();
  proof.objective.mode='decision';
  assert.equal(proximity(proof),undefined);
  proof.objective.mode='goals';
  delete proof.progress.claims[0].observation;
  assert.equal(proximity(proof),undefined);
  assert.equal(proximity(),undefined);
});

test('only a passing reference for the same case, seed and ordering is compared',()=>{
  const trial={case_id:'1',seed:42,reverse:false,verdict:'pass',tick:43};
  const row={...trial,policy:'plan',tick:55};
  const wrong=[{seed:44},{reverse:true},{verdict:'fail'},{policy:'first'},{case_id:'2'}]
    .map(changes=>({...row,...changes}));
  assert.equal(baseline(trial,{results:wrong}),undefined);
  const report={results:[...wrong,row]};
  assert.deepEqual(baseline(trial,report),{policy:'plan',tick:55,delta:-12});
  assert.equal(baseline({...trial,verdict:'fail'},report),undefined);
  assert.equal(baseline(trial,undefined),undefined);
});

test('observations, assignments and actions at one tick locate distinct revisions',()=>{
  const proof=offer();
  Object.assign(proof.progress.claims[0],{action_request:'request',action_revision:5,
    completed_tick:7,completed_revision:6});
  const frames=[3,4,5,6].map(revision=>({revision,eventSeq:revision+5}));
  const events=[{kind:'tool.observed',tick:3,world_revision:3,payload:{view:'coordinator'}},
    {kind:'tool.failed',tick:3,world_revision:4,payload:{code:'stale_revision'}}];
  const film={proof,frames,events,partial:true};
  const timeline=entries(film);
  assert.deepEqual(timeline.map(item=>[item.kind,item.index]),[['read',0],['claim',1],['error',1],['action',2],['done',3]]);
  assert.equal(locate(film,2,9),-1);
  assert.equal(locate(film,7,9),-1);
  assert.equal(locate(film,undefined,8),-1);
  assert.equal(locate(film,undefined,9),1);
  assert.equal(locate({...film,frames:[]},4,9),-1);
});

test('evidence renders human readable task names and no undefined placeholders',()=>{
  const frame={tasks:[{id:'a',name:'东站'},{id:'b',name:'西仓'}],agents:[]};
  assert.equal(conditionDetail({code:'trigger'},frame),'');
  assert.equal(conditionDetail({code:'first_choice',actual:'a',expected:'b'},frame),'选择「东站」，要求「西仓」');
  assert.equal(conditionDetail({code:'coverage',actual:0,expected:2},frame),'0 / 2');
});
