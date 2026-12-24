'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path');
const C=require('../packages/scene-core');
const B=require('../packages/scene-core/src/bundle');
const Runtime=require('../packages/scene-core/src/runtime');
const E=require('../src/engine');
const Flow=require('../packages/world/src/task-flow');
const Graph=require('../src/task-graph');
const Replay=require('../src/replay');
const native=process.argv.includes('--native');
const link=(from,to,port='out')=>({from,to,port});
function scenario(limit=60) {
  const d=C.createDocument('flow-patrol','分支巡检');
  const original=d.tasks[0];
  const task=(id,name,x,dependsOn=[])=>{
    const t={...original,id,name,target:[x,30],duration:2,dependsOn};delete t.targetEntityId;return t;
  };
  d.tasks=[task('pool','水池',22),task('north','廊架',25),task('south','返程',19),task('extra','补查',26,['north']),task('finish','签退',20)];
  const agentId='agent-rover';
  d.world.taskFlow={version:1,nodes:[
    {id:'start',type:'wait',name:'定时开始',match:'all',conditions:[{kind:'tick',op:'gte',value:4},{kind:'available',op:'gt',value:0}],timeout:6},
    {id:'charge',type:'branch',name:'检查电量',match:'all',conditions:[{kind:'battery',agentId,op:'gte',value:limit},{kind:'device',agentId,state:'idle'},{kind:'near',agentId,x:22,z:30,radius:1}]},
    {id:'delay',type:'delay',name:'等候',steps:3},
    {id:'join',type:'join',name:'结束',match:'any'},
  ],links:[link('start','pool','yes'),link('pool','charge'),link('charge','north','yes'),link('charge','south','no'),link('extra','delay'),link('delay','join'),link('south','join'),link('join','finish')]};
  return d;
}
function run(scene,mode) {
  const w=mode?require('../packages/world/server/rust-world-initialization').create(42,'nearest',scene):E.create(42,'nearest',scene);
  if(mode)require('./native-task-frame-support').bind(w,null,{actionBatch:true,worldBatch:mode===2});
  const frames=[E.snapshot(w)];
  assert.deepEqual(E.coordinatorObservation(w).tasks,[]);
  assert.equal(E.assign(w,w.tasks[0].id,w.agents[0].id).reason,'task_not_ready','manual dispatch cannot bypass a trigger');
  assert(!Graph.assignmentRows(w).some(t=>t.status==='pending'&&!t.dependsOn.length));
  while(!w.done&&w.tick<120) {
    E.step(w);
    frames.push(E.snapshot(w));
  }
  assert(w.done&&!w.failed,JSON.stringify(w.events.slice(-3)));
  assert(Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',scene},frames}));
  return frames;
}
function exercise(scene) {
  const frames=run(scene,0);
  if(native)for(const mode of [1,2]){
    const actual=run(scene,mode);
    assert.equal(actual.length,frames.length);
    frames.forEach((ref,i)=>{
      assert.deepEqual(actual[i].taskFlowState,ref.taskFlowState);
      assert.deepEqual(actual[i].tasks,ref.tasks);
      assert.deepEqual(actual[i].taskFlow,ref.taskFlow);
    });
  }
  return frames;
}
// Keep the projects linked in the guide runnable, including their alternate
// paths. Exercise their real anchor ids, asset manifests and scene defaults.
async function checkExamples(){
  for(const [file,thresholds,outcomes] of [
    ['courtyard',[60,100],['巡检水池,巡检廊架','巡检水池,返回入口']],
    ['warehouse',[2,3],['清点西区,清点东区,复查发货台','抽查缓冲区']]
  ]){
    const bytes=await fs.readFile(path.resolve(__dirname,'../output',file+'-workflow.3dbox'));
    const {document:d}=await B.importBundle(bytes);
    const trigger=d.world.taskFlow.nodes.find(n=>n.type===(file==='warehouse'?'wait':'branch'));
    assert.equal(trigger.conditions[0].value,thresholds[0]);
    for(const [i,value] of thresholds.entries()){
      trigger.conditions[0].value=value;
      const frames=exercise((await C.createRelease(d,E)).world);
      const last=frames.at(-1),trace=last.taskFlowState.nodes[trigger.id];
      assert.equal(last.tasks.filter(t=>t.status==='done').map(t=>t.name).join(','),outcomes[i]);
      assert.equal(trace.outcome,i?'no':'yes');
      if(file==='warehouse'){
        assert.equal(trace.at,i?7:1);
        if(!i)assert.equal(frames[1].tasks.filter(t=>t.status==='active').length,2);
      }else{
        assert.equal(trace.at,23);
        assert.equal(trace.readings[0].toFixed(1),'86.8');
        assert.equal(trace.readings[1],0);
      }
    }
  }
}
(async()=>{
  await checkExamples();
  for(const limit of [60,100]){
    const doc=scenario(limit);
    const release=await C.createRelease(doc,E);
    const {world}=release;
    assert.deepEqual(release.manifest.requiredFeatures,['explicit-agent-spawns','task-flow-v1']);
    const packet=await Runtime.createRuntime(release);
    assert.equal((await Runtime.verifyRuntime(packet,E)).id,release.id);
    await assert.rejects(Runtime.verifyRuntime({...packet,requiredFeatures:['explicit-agent-spawns']},E));
    const restored=await B.importBundle(await B.exportBundle(release,()=>{throw Error('unexpected asset')}));
    assert.deepEqual(restored.document,doc);
    assert.deepEqual(C.fromScene(world,E).world.taskFlow,doc.world.taskFlow);
    const frames=exercise(world), last=frames.at(-1), state=last.taskFlowState;
    assert.equal(frames[3].tasks[0].status,'pending');
    assert.equal(frames[4].tasks[0].status,'active');
    assert.equal(state.nodes.start.at,4);
    assert.equal(state.nodes.charge.outcome,limit===60?'yes':'no');
    assert.equal(state.nodes.join.outcome,'out');
    assert.equal(last.tasks.at(-1).status,'done');
    assert.deepEqual(state.skipped.sort(),limit===60?['south']:['extra','north']);
    for(const id of state.skipped){
      assert(!last.events.some(e=>e.taskId===id));
      assert.equal(Graph.rows(last).find(t=>t.id===id).status,'skipped');
    }
    assert.equal(E.metrics(last).skipped,state.skipped.length);
    assert.equal(Graph.rows(last).filter(r=>r.flowLabel).length,4);
    assert.equal(Graph.layout(Graph.rows(last)).nodes.find(t=>t.id==='finish').level,7);
    assert.equal(state.nodes.charge.checks[0],state.nodes.charge.readings[0]>=limit);
    const fake=structuredClone(frames);
    fake.at(-1).taskFlowState.nodes.charge.outcome=limit===60?'no':'yes';
    assert.throws(()=>Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',scene:world},frames:fake}));
    const replay=structuredClone(frames);
    replay.at(-1).taskFlow.nodes[0].conditions[0].value=500;
    assert.throws(()=>Replay.validateArchive({format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',scene:world},frames:replay}));
    if(limit===60)assert.equal(state.nodes.delay.at-state.nodes.delay.since,3);
    else assert.equal(state.nodes.delay.outcome,'skipped');
  }
  const doc=scenario();
  doc.tasks=doc.tasks.slice(0,2);
  doc.world.taskFlow={version:1,nodes:[{id:'sensor',type:'wait',name:'等待设备故障',match:'any',conditions:[{kind:'disabled',op:'gte',value:1},{kind:'completed',op:'gt',value:5}],timeout:2}],links:[link('sensor','pool','yes'),link('sensor','north','no')]};
  const scene=(await C.createRelease(doc,E)).world;
  const timed=exercise(scene).at(-1);
  assert.equal(timed.taskFlowState.nodes.sensor.at,3);
  assert.equal(timed.taskFlowState.nodes.sensor.outcome,'no');
  assert.equal(timed.tasks[1].status,'done');
  scene.taskFlow.links.pop();scene.tasks.pop();
  const empty=exercise(scene).at(-1);
  assert(!empty.failed&&empty.done&&Flow.skipped(empty,'pool'));
  for(const mutate of [
    f=>f.links.push(link('pool','sensor')), f=>f.links.push(link('missing','pool')),
    f=>f.links.push(link('sensor','pool','no')), f=>f.links[0].port='out',
    f=>f.nodes[0].conditions[0].value=-1, f=>f.nodes[0].timeout=0,
    f=>f.nodes[0].conditions[0]={kind:'device',agentId:'missing',state:'idle'},
    f=>f.nodes[0].conditions[0].kind='script', f=>f.links=[],
  ]){
    const bad=structuredClone(scene);mutate(bad.taskFlow);
    assert.throws(()=>E.normalizeScene(bad),/任务编排/);
    if(native)assert.throws(()=>require('../packages/world/server/rust-world-initialization').create(42,'nearest',bad));
  }
  // Two real agents can execute a fan-out concurrently. The join cannot
  // release the last task until the slower branch has completed.
  const fan=scenario();
  fan.tasks=[fan.tasks[0],fan.tasks[1],fan.tasks[4]];
  fan.tasks[1].duration=7;
  const agent=fan.entities.find(e=>e.kind==='agent');
  fan.entities.push({...structuredClone(agent),id:'second-rover',position:[25,0,36]});
  fan.world.taskFlow={version:1,nodes:[
    {id:'gate',type:'branch',name:'准备',match:'any',conditions:[{kind:'tick',op:'gt',value:50},{kind:'available',op:'eq',value:2}]},
    {id:'sync',type:'join',name:'同步',match:'all'},
  ],links:[link('gate','pool','yes'),link('gate','north','yes'),link('pool','sync'),link('north','sync'),link('sync','finish')]};
  const parallel=exercise((await C.createRelease(fan,E)).world);
  assert.equal(parallel[1].tasks.filter(t=>t.status==='active').length,2);
  const syncTick=parallel.at(-1).taskFlowState.nodes.sync.at;
  assert(parallel[syncTick-1].tasks.slice(0,2).every(t=>t.status==='done'));
  assert.equal(parallel[syncTick-1].tasks[2].status,'pending');
  assert.equal(parallel[syncTick].tasks[2].status,'active');
  assert.deepEqual(parallel.at(-1).taskFlowState.nodes.gate.checks,[false,true]);
  // The original reading is latched even after both devices become busy.
  assert.deepEqual(parallel.at(-1).taskFlowState.nodes.gate.readings,[1,2]);
  const exclusive=scenario(100);
  exclusive.world.taskFlow.nodes.find(n=>n.id==='join').match='all';
  const stopped=exercise((await C.createRelease(exclusive,E)).world).at(-1);
  assert.equal(stopped.taskFlowState.nodes.join.outcome,'skipped');
  assert(Flow.skipped(stopped,'finish'));
  const anchor=scenario(), condition=anchor.world.taskFlow.nodes[1].conditions[2];
  delete condition.x; delete condition.z;condition.targetEntityId='site';
  const result=C.compileDocument(anchor,E);
  assert.equal(result.issues.length,0);
  const compiled=result.world.taskFlow.nodes[1].conditions[2];
  assert.equal(compiled.x,anchor.entities.find(e=>e.id==='site').position[0]);
  assert.throws(()=>C.deleteEntities(anchor,['agent-rover']),/任务编排/);
  console.log('Task flow passed'+(native?' with native and JS schedulers':''));
})().catch(e=>{console.error(e);process.exitCode=1});
