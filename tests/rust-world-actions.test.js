'use strict';
const assert=require('node:assert/strict'),E=require('../src/engine'),Actions=require('../server/rust-world-actions'),Motion=require('../server/rust-world-motion'),Tasks=require('../server/rust-world-tasks'),Ledger=require('../server/rust-world-ledger'),Rules=require('../server/rust-task-rules'),{WorldActions}=require('../rust/physics/target/release/box_physics.node');
const agents=['drone-1','drone-2'],initial={tick:0,agents,actions:[]},intent=(type,id='one',agentId='drone-1',extra={})=>({agentId,requestId:id,type,...(type==='move'?{target:{x:40,y:50}}:['execute_task','work_task'].includes(type)?{taskId:'inspect'}:{}),targetTick:1,expiresTick:100,submittedTick:0,status:'pending',...extra});
const native=(value=initial)=>new WorldActions(JSON.stringify(value)),submit=(n,a,now=0)=>JSON.parse(n.submit(JSON.stringify(a),now)),update=(n,i,p,now)=>JSON.parse(n.update(i,JSON.stringify(p),now));
for(const mutate of [v=>v.tick=-1,v=>v.agents=[],v=>v.agents.push('drone-1'),v=>v.actions=[intent('move','one','unknown')],v=>v.actions=[intent('move'),intent('move')],v=>v.actions=[intent('scan','one','drone-1',{progress:4})],v=>v.actions=[intent('move','one','drone-1',{target:{x:101,y:5}})],v=>v.actions=[intent('move','one','drone-1',{status:'failed'})]]){const value=structuredClone(initial);mutate(value);assert.throws(()=>native(value),/invalid world actions/)}
{
 const n=native(),a=intent('scan');assert.deepEqual(submit(n,a),{index:0,duplicate:false});const before=n.snapshot();assert.deepEqual(submit(n,{...a,submittedTick:5},5),{index:0,duplicate:true});assert.equal(n.snapshot(),before);assert.throws(()=>submit(n,{...a,expiresTick:99}),/invalid world actions/);assert.equal(n.snapshot(),before);assert.deepEqual(submit(n,intent('scan','one','drone-2')),{index:1,duplicate:false});
 update(n,0,{progress:0},1);update(n,0,{status:'accepted',updatedTick:1},1);
 for(const patch of [{progress:2},{target:{x:0,y:0}},{status:'pending',updatedTick:1},{reason:'not_a_transition'},{phase:'charging'},{result:{kind:'not_detected',observedTick:1}}]){const saved=n.snapshot();assert.throws(()=>update(n,0,patch,1),/invalid world actions/);assert.equal(n.snapshot(),saved)}
 for(let tick=1;tick<=3;tick++)update(n,0,{progress:tick},tick);update(n,0,{result:{kind:'anomaly',position:[40,50],observedTick:3}},3);update(n,0,{status:'completed',updatedTick:3},3);const saved=n.snapshot();for(const patch of [{status:'accepted',updatedTick:3},{result:{kind:'normal',position:[40,50],observedTick:3}},{progress:2}])assert.throws(()=>update(n,0,patch,3),/invalid world actions/);assert.equal(n.snapshot(),saved);
 update(n,1,{status:'cancelled',updatedTick:3,reason:'cancel_requested'},3);const restored=native({tick:3,agents,actions:JSON.parse(n.snapshot())});assert.deepEqual(JSON.parse(restored.snapshot()),JSON.parse(n.snapshot()));restored.free();n.free();n.free();for(const operation of [()=>n.snapshot(),()=>n.action(0),()=>submit(n,a),()=>update(n,0,{progress:1},4)])assert.throws(operation,/closed/);
}
{
 const n=native();for(const agent of agents)submit(n,intent('charge','charge',agent));for(const [i]of agents.entries()){update(n,i,{phase:'travel',energyAdded:0},1);update(n,i,{status:'accepted',updatedTick:1},1);update(n,i,{phase:'waiting'},1)}
 update(n,0,{phase:'charging'},1);let saved=n.snapshot();assert.throws(()=>update(n,1,{phase:'charging'},1),/invalid world actions/);assert.equal(n.snapshot(),saved);assert.throws(()=>update(n,0,{energyAdded:3},1),/invalid world actions/);assert.equal(n.snapshot(),saved);update(n,0,{energyAdded:2},2);update(n,0,{status:'completed',updatedTick:2},2);update(n,1,{phase:'charging'},2);update(n,1,{energyAdded:2},3);saved=n.snapshot();assert.throws(()=>update(n,1,{energyAdded:1},3),/invalid world actions/);assert.equal(n.snapshot(),saved);n.free();
 const limit=native();for(let i=0;i<1000;i++)submit(limit,intent('move','id-'+i));saved=limit.snapshot();assert.throws(()=>submit(limit,intent('move','overflow')),/invalid world actions/);assert.equal(limit.snapshot(),saved);assert(submit(limit,intent('move','id-0')).duplicate);limit.free();
 const garden=native({...initial,sceneId:'garden-maze-v1'});
 for(let i=0;i<1800;i++)assert.equal(submit(garden,intent('move','id-'+i)).index,i);
 assert.throws(()=>submit(garden,intent('move','overflow')),/invalid world actions/);
 const actions=JSON.parse(garden.snapshot());
 assert.equal(actions.length,1800);
 assert.equal(JSON.parse(garden.action(1799)).requestId,'id-1799');
 assert.equal(submit(garden,intent('move','id-1799')).duplicate,true);
 assert.throws(()=>native({...initial,actions}),/invalid world actions/);
 const restored=native({...initial,sceneId:'garden-maze-v1',actions});
 assert.equal(restored.snapshot(),garden.snapshot());
 restored.free();garden.free();
}
function bind(w){const m=Motion.create(w);E.bindWorldMotion(w,m);E.bindWorldExecution(w,m.execution(w));E.bindWorldTasks(w,Tasks.create(w));E.bindWorldLedger(w,Ledger.create(w));E.bindTaskRules(w,Rules,w.tick!==0);const store=Actions.create(w);E.bindWorldActions(w,store);return store}
function pair(setup=()=>{},options={}){const scene=E.getScene();scene.obstacles=[];const a=E.create(42,'nearest',scene,{dispatchMode:'external',...options});setup(a);const b=E.snapshot(a);bind(b);return [a,b]}
function both(worlds,fn){const x=fn(worlds[0]),y=fn(worlds[1]);assert.deepEqual(y,x);assert.deepEqual(E.snapshot(worlds[1]),E.snapshot(worlds[0]));return x}
function step(worlds){return both(worlds,w=>E.step(w).tick)}
{
 const worlds=pair(w=>{[w.agents[0].x,w.agents[0].y]=w.part.site});const input={requestId:'scan',type:'scan',targetTick:1,expiresTick:100};assert(both(worlds,w=>E.submitAction(w,'drone-1',input)).ok);assert(both(worlds,w=>E.submitAction(w,'drone-1',input)).duplicate);assert.equal(both(worlds,w=>E.submitAction(w,'drone-1',{...input,expiresTick:99})).reason,'request_id_conflict');const view=worlds[1].actions[0];
 for(let i=0;i<3;i++){step(worlds);assert.equal(worlds[1].actions[0],view)}assert.equal(view.status,'completed');assert.throws(()=>view.status='pending',TypeError);assert.throws(()=>view.result.position[0]=1,TypeError);assert.throws(()=>worlds[1].actions.push({}),TypeError);assert.throws(()=>worlds[1].actions=[],TypeError);E.disposeWorld(worlds[1]);
}
{
 const worlds=pair(w=>{for(const [i,a]of w.agents.slice(0,2).entries()){[a.x,a.y]=w.chargingStation;a.battery=i?20.07:77.123456789}});for(const id of ['drone-1','drone-2'])assert(both(worlds,w=>E.submitAction(w,id,{requestId:'charge',type:'charge',targetTick:1,expiresTick:100})).ok);let waited=false;
 for(let i=0;i<100&&!worlds[0].actions.every(a=>a.status==='completed');i++){step(worlds);const active=worlds[1].actions.filter(a=>a.status==='accepted'&&a.phase==='charging');assert(active.length<=1);waited||=worlds[1].actions.some(a=>a.status==='accepted'&&a.phase==='waiting')}
 assert(waited&&worlds[0].actions.every(a=>a.status==='completed'));assert.deepEqual(E.metrics(worlds[1]),E.metrics(worlds[0]));E.disposeWorld(worlds[1]);
}
for(const mode of ['agent','primitive']){
 const worlds=pair(()=>{},{executionMode:mode});assert(both(worlds,w=>E.assign(w,'inspect','drone-1')).ok);if(mode==='primitive'){const target=worlds[0].tasks[0].target;assert(both(worlds,w=>E.submitAction(w,'drone-1',{requestId:'move',type:'move',target:{x:target[0],y:target[1]},targetTick:w.tick+1,expiresTick:w.tick+100})).ok);for(let i=0;i<100&&worlds[0].actions[0].status!=='completed';i++)step(worlds)}
 const request={requestId:'work',type:mode==='agent'?'execute_task':'work_task',taskId:'inspect',targetTick:worlds[0].tick+1,expiresTick:worlds[0].tick+100};assert(both(worlds,w=>E.submitAction(w,'drone-1',request)).ok);step(worlds);assert(both(worlds,w=>E.cancelAction(w,'drone-1','work')).ok);assert(both(worlds,w=>E.cancelAction(w,'drone-1','work')).duplicate);assert.equal(worlds[1].tasks[0].status,'active');const at=worlds[0].tick;assert(both(worlds,w=>E.submitAction(w,'drone-1',{...request,requestId:'resume',targetTick:at+1,expiresTick:at+100})).ok);const fork=E.snapshot(worlds[1]);bind(fork);for(let i=0;i<100&&worlds[0].tasks[0].status!=='done';i++){step(worlds);E.step(fork);assert.deepEqual(E.snapshot(fork),E.snapshot(worlds[1]))}assert.equal(worlds[0].tasks[0].status,'done');E.disposeWorld(fork);E.disposeWorld(worlds[1]);
}
console.log('Rust action identity/limits/schedule, immutable terminal/results, charger queue, stable views, cancellation, task resumption and in-flight fork parity passed');
