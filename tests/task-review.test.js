'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {buildSync} = require('esbuild');
const E = require('../src/engine');
const replay = require('../src/replay');
const context = {module:{exports:{}},require};
vm.runInNewContext(buildSync({
 stdin:{contents:`
   export * from './packages/console/src/task-review';
   export {projectTaskChain} from './src/task-chain';
   export {replayMarkers,createReplayNavigator} from './src/event-replay';`,resolveDir:process.cwd()},
 bundle:true,write:false,platform:'node',format:'cjs',
}).outputFiles[0].text,context);
const {taskSteps,projectTaskChain,replayMarkers,createReplayNavigator,nextTask} = context.module.exports;

const world = E.create(42,'nearest',E.getScene('industrial-park-v2'));
const frames = [E.snapshot(world)];
while(!world.done && frames.length<300){
 E.step(world);
 frames.push(E.snapshot(world));
}
assert(world.done && !world.failed);
function recording(snapshots,index=0){
 const view={key:'session',scope:'global',frames:snapshots,index,running:false,observer:false,imported:true,blocked:false,failed:false};
 return createReplayNavigator({read:()=>view,ops:replay}).project();
}
const initial=projectTaskChain(frames[0],null), view=recording(frames);
const order=initial.nodes.map(t=>t.id);
assert.equal(nextTask(initial.nodes).id,'inspect');
const priorities=[
 {status:'pending',readiness:'waiting'},
 {status:'pending',readiness:'ready'},
 {status:'pending',readiness:'queued'},
 {status:'active',readiness:'assigned'},
];
while(priorities.length){
 assert.equal(nextTask(priorities),priorities.at(-1));
 priorities.pop();
}
assert.equal(nextTask([{status:'skipped'},{status:'done'}]),undefined);
assert(taskSteps(initial).every(s=>!s.bookmark && !s.milestones.length),'live tasks do not expose a later recording');
const steps=taskSteps(initial,view);
assert.equal(steps.map(s=>s.label).join(' '),'巡检 确认 运输 维修 复核');
assert.deepEqual(initial.nodes.map(t=>t.id),order,'no in-place reordering of the chain');
const transport=steps.find(s=>s.task.id==='deliver');
assert.equal(transport.bookmark.kind,'part_loaded');
assert.equal(transport.bookmark.agentId,'vehicle-4');
assert.equal(transport.milestones.map(e=>e.tick).join(' '),'33 39 82');
assert.equal(transport.bookmark.frame,39);
assert.equal(transport.milestones[2].kind,'part_delivered');
const sampled=recording([frames[0],frames[50],frames[111]]);
assert.equal(taskSteps(initial,sampled)[2].bookmark.frame,1,'sampled recordings use an actual retained frame');
assert(!taskSteps(initial,recording(frames.slice(90)))[2].bookmark,'a discarded transport must not link to a newer frame');
const restricted={scope:'vehicle-4',get events(){throw Error('unexpected global event access')}};
assert.equal(taskSteps({...initial,scope:'vehicle-4'},view).length,0);
assert(taskSteps(initial,restricted).every(s=>!s.bookmark));
assert.equal(replayMarkers(restricted,400,26).length,0);
const flow={...initial,nodes:[...initial.nodes,{id:'branch',flowLabel:'条件分支'}]};
assert.equal(taskSteps(flow).length,steps.length);
const custom={...initial,maintenanceOrder:undefined};
assert.equal(taskSteps(custom)[0].label,custom.nodes[0].name);
const secondDelivery={...transport.task,id:'deliver-aux',name:'向东侧运输备件'};
const parallel=taskSteps({...initial,nodes:[...initial.nodes,secondDelivery]});
assert.deepEqual(Array.from(parallel.filter(s=>s.task.behavior==='deliver'),s=>s.label),
 [transport.task.name,secondDelivery.name],'parallel deliveries must keep distinct labels');

// Record two revisions at the load tick, then sample only the replacement's result.
const recovery=E.create(42,'nearest',E.getScene('industrial-park-v2'));
const history=[E.snapshot(recovery)];
while(!recovery.done && recovery.part.location!=='carried' && recovery.tick<300)E.step(recovery);
const firstCarrier=recovery.part.carrierId;
history.push(E.snapshot(recovery));
const reviewDelivery=()=>taskSteps(initial,recording(history)).find(s=>s.task.id==='deliver');
assert.equal(reviewDelivery().bookmark.agentId,firstCarrier);
assert(E.injectFault(recovery,{agentId:firstCarrier}).ok);
history.push(E.snapshot(recovery));
assert.equal(history[1].tick,history[2].tick);
assert.equal(reviewDelivery().bookmark,undefined);
while(!recovery.done && recovery.tick<300)E.step(recovery);
assert(recovery.done && !recovery.failed);
history.push(E.snapshot(recovery));
const replacement=reviewDelivery();
assert.equal(replacement.bookmark.kind,'part_loaded');
assert.notEqual(replacement.bookmark.agentId,firstCarrier);
assert.equal(replacement.bookmark.frame,history.length-1);
assert(replacement.milestones.every(e=>e.agentId===replacement.bookmark.agentId));

// A failed mission can still have completed tasks. Compare each replay link
// with the actual final assignee and with the first retained frame that proves it.
for(const [id,failed] of [
 ['industrial-park-priority-v1',true],['industrial-park-contention-v1',true],
 ['shore-echelons-v1',false],['lunar-sampling-v1',false],
]){
 const mission=E.create(42,'nearest',E.getScene(id));
 const samples=[E.snapshot(mission)];
 while(!mission.done && mission.tick<350){
  E.step(mission);
  if(mission.tick===5){
   samples.push(E.snapshot(mission));
   assert(E.fault(mission),id);
   samples.push(E.snapshot(mission));
  }else if(mission.tick%17===0||mission.done)samples.push(E.snapshot(mission));
 }
 assert(mission.done,id);
 assert.equal(mission.failed,failed,id);
 const reviews=taskSteps(projectTaskChain(samples[0],null),recording(samples));
 assert.equal(reviews.length,mission.tasks.length,id);
 for(const task of mission.tasks){
  const step=reviews.find(s=>s.task.id===task.id),label=id+'/'+task.id;
  assert(step,label);
  if(task.status!=='done'){
   assert.equal(step.bookmark,undefined,label);
   assert.equal(step.milestones.length,0,label);
   continue;
  }
  assert.equal(step.bookmark?.agentId,task.assignee,label);
  assert.equal(step.finish?.kind,'task_completed',label);
  for(const mark of step.milestones){
   assert.equal(mark.taskId,task.id,label);
   assert.equal(mark.agentId,task.assignee,label);
   assert.equal(mark.frame,replay.locateEvent(samples,mark.index).index,label);
  }
 }
}

const events=[];
function emit(kind,tick,agentId,assignmentId){
 events.push({kind,tick,taskId:'deliver',agentId,assignmentId,seq:events.length+1,message:kind});
}
emit('task_assigned',1,'a',1);
emit('part_loaded',2,'a',1);
emit('device_fault',3,'a',1);
const attempt=()=>taskSteps(initial,recording([{tick:0,events:[]},{tick:10,events}]))[2];
assert.equal(attempt().bookmark,undefined,'an interrupted load is not a successful transport');
emit('task_assigned',4,'b',2);
emit('task_work_started',4,'b',2);
emit('task_revoked',5,'b',1);
emit('part_loaded',6,'a',1);
emit('task_completed',10,'b');
assert.equal(attempt().bookmark.tick,4);
assert.equal(attempt().bookmark.agentId,'b');
assert.equal(attempt().milestones.length,2,'the previous assignment must not interrupt the current one');

// The same vehicle can accept the task again. Its ID alone cannot identify a load.
events.length=0;
emit('task_assigned',1,'a',1);
emit('task_revoked',2,'a',1);
emit('task_assigned',3,'a',2);
emit('task_work_started',4,'a',2);
emit('part_loaded',5,'a',1);
assert.equal(attempt().bookmark.kind,'task_work_started','an old load must not become the new bookmark');
emit('part_loaded',6,'a',2);
emit('part_delivered',10,'b',2);
emit('task_completed',10,'a');
assert.equal(attempt().bookmark.tick,6);
assert.equal(attempt().milestones.at(-1).kind,'task_completed','another device cannot prove delivery');

// A matching outcome must share the completion revision, even within one tick.
const delivered=[...events.slice(0,-2),{...events.at(-2),agentId:'a'}];
const separate=recording([
 {tick:0,events:[]},{tick:10,events:delivered},{tick:10,events:[...delivered,events.at(-1)]},
]);
assert.equal(taskSteps(initial,separate)[2].milestones.at(-1).kind,'task_completed');

const mobileMarkers=replayMarkers(view,325,30);
const loadMarker=mobileMarkers.find(group=>group.entries.includes(transport.bookmark));
assert.equal(loadMarker.event.id,transport.bookmark.id);
assert.equal(loadMarker.left,8+(325-16)*39/111);
const dense={...view,events:[
 {id:1,frame:0,level:'info'},{id:2,frame:0,level:'warning'},{id:3,frame:1,level:'error'},
 {id:4,frame:40,level:'success'},{id:5,frame:110,level:'warning'},{id:6,frame:111,level:'info'},
]};
for(const [width,size] of [[270,30],[700,26],[32,32]]){
 const markers=replayMarkers(dense,width,size);
 assert.equal(markers[0].event.id,3);
 assert.equal(markers.flatMap(m=>m.entries.map(e=>e.id)).join(','),'1,2,3,4,5,6');
 let edge=0;
 for(const mark of markers){
  assert(mark.left-size/2>=edge && mark.left+size/2<=width);
  edge=mark.left+size/2;
 }
}
console.log('Task review preserves scope, snapshot coverage, reassignment boundaries and non-overlapping event targets');
