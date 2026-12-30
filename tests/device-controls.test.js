'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{transformSync}=require('esbuild'),E=require('../src/engine');
const scope={module:{exports:{}},exports:{}};vm.runInNewContext(transformSync(fs.readFileSync('src/device-actions.ts','utf8'),{loader:'ts',format:'cjs',target:'es2020'}).code,scope);const D=scope.module.exports;
function world(mode='auto'){const s=E.getScene('lunar-outpost-v1');s.obstacles=[];s.terrain=[];s.agents=[{role:'worker',label:'Worker',count:1,capabilities:['inspect'],speed:3,mobility:'ground'}];s.tasks=[{id:'work',name:'Work',behavior:'survey',role:'worker',capability:'inspect',target:[35,20],duration:3,dependsOn:[]}];s.resource={warehouse:[20,20],site:[80,70]};const w=E.create(42,'nearest',s,{dispatchMode:'external',executionMode:mode});Object.assign(w.agents[0],{x:20,y:20,battery:70,initialBattery:70});return w}
function context(w){return {key:'one',observer:false,imported:false,latest:true,failed:false,done:w.done,busy:false,running:false,remote:false,tick:w.tick,mode:w.executionMode,selected:'worker-1',agents:w.agents,tasks:E.observe(w,'worker-1').assignedTasks,actions:w.actions}}
{
 const w=E.create(42,'nearest',E.getScene('garden-maze-v1')),selected='rover-1';
 const c={selected,agents:w.agents,tick:0,directionOnly:true,mode:'primitive',tasks:[],actions:[],directionRange:{minimum:0.5,maximum:30}};
 for(const draft of [{type:'charge'},{type:'execute_task',taskId:'rose'},{type:'move',x:'128',y:'12'}]){
  assert.equal(D.prepareDeviceIntent(c,selected,draft,'test').reason,'maze_direction_required');
 }
 assert.equal(D.prepareDeviceIntent({...c,atCharger:true},selected,{type:'charge'},'test').intent.type,'charge');
 const move=D.prepareDeviceIntent(c,selected,{type:'move',bearingDeg:'0',distanceM:'12'},'test').intent;
 assert.equal(move.direction.distanceM,12);
 assert.equal(move.target,undefined);
}
function local(w){let serial=0,busy=false,writes=0,reads=0,frames=[E.snapshot(w)];return {get writes(){return writes},get reads(){return reads},frames,submit:D.createDeviceController({read:()=>({...context(w),busy}),id:()=>'test-'+(++serial),setBusy(v){busy=v},send(a,i){writes++;const r=E.submitAction(w,a,i);if(r.ok&&!r.duplicate)frames.push(E.snapshot(w));return r},cancel(a,id){writes++;const r=E.cancelAction(w,a,id);if(r.ok&&!r.duplicate)frames.push(E.snapshot(w));return r},refresh(){reads++}})}}
(async()=>{
 for(const type of ['move','scan','charge']){const w=world(),c=local(w),r=await c.submit('one','worker-1',type==='move'?{type,x:'35',y:'20'}:{type});assert(r.ok);assert.equal(w.actions[0].status,'pending');assert.equal(r.targetTick,1);assert.equal(c.frames.length,2);assert.equal(c.frames[1].tick,0);for(let n=0;n<100&&w.actions[0].status!=='completed';n++)E.step(w);assert.equal(w.actions[0].status,'completed',type);assert.equal(c.writes,1);assert.equal(c.reads,1)}
 for(const mode of ['agent','primitive']){const w=world(mode);w.tasks[0].target=[20,20];assert(E.assign(w,'work','worker-1').ok);const c=local(w),r=await c.submit('one','worker-1',{type:mode==='primitive'?'work_task':'execute_task',taskId:'work'});assert(r.ok);assert.equal((await c.submit('one','worker-1',{type:mode==='primitive'?'work_task':'execute_task',taskId:'work'})).reason,'action_pending');for(let n=0;n<10&&!w.done;n++)E.step(w);assert.equal(w.tasks[0].status,'done');assert.equal(w.actions[0].status,'completed')}
 for(const accepted of [false,true]){const w=world(),c=local(w),r=await c.submit('one','worker-1',{type:'move',x:'80',y:'20'});if(accepted)E.step(w);const cancelled=await c.submit('one','worker-1',{type:'cancel',requestId:r.requestId});assert(cancelled.ok);assert.equal(cancelled.cancelled,true);assert.equal(w.actions[0].status,'cancelled');assert.equal((await c.submit('one','worker-1',{type:'cancel',requestId:r.requestId})).reason,'action_not_cancellable')}
 for(const[field,value,reason]of [['observer',true,'read_only'],['imported',true,'imported_replay'],['latest',false,'history_view'],['failed',true,'session_stopped'],['done',true,'world_finished'],['busy',true,'busy']]){const c={...context(world()),[field]:value};let writes=0;const submit=D.createDeviceController({read:()=>c,id:()=> 'id',setBusy(){throw Error('blocked operation locked')},send(){writes++;return {ok:true}},cancel(){writes++;return {ok:true}},refresh(){writes++}});assert.equal((await submit('one','worker-1',{type:'scan'})).reason,reason);assert.equal(writes,0)}
 {const w=world(),c=local(w);for(const x of ['', ' ', 'NaN','Infinity','-1','101'])assert.equal((await c.submit('one','worker-1',{type:'move',x,y:'20'})).reason,'invalid_target');assert.equal((await c.submit('one','other',{type:'scan'})).reason,'selection_changed');assert.equal(c.writes,0);const p=D.prepareDeviceIntent({...context(w),remote:true,running:true,tick:12},'worker-1',{type:'scan'},'future');assert.equal(p.intent.targetTick,22);assert.equal(p.intent.expiresTick,62);for(const speed of [1,2,5]){const q=D.prepareDeviceIntent({...context(w),remote:true,running:true,speed,tick:12},'worker-1',{type:'scan'},'speed');assert.equal(q.intent.targetTick,12+speed*10);assert.equal(q.intent.expiresTick,52+speed*10);assert(q.intent.expiresTick<=112)}assert.equal(D.prepareDeviceIntent({...context(w),tick:10000000},'worker-1',{type:'scan'},'last').reason,'invalid_schedule')}
 {const w=world('primitive');assert(E.assign(w,'work','worker-1').ok);const c=local(w);assert.equal((await c.submit('one','worker-1',{type:'work_task',taskId:'work'})).reason,'out_of_reach');assert.equal(c.writes,0)}
 {const c=context(world());let release,writes=0;const gate=new Promise(r=>release=r),submit=D.createDeviceController({read:()=>c,id:()=> 'one',setBusy(v){c.busy=v},async send(){writes++;await gate;return {ok:true}},cancel(){throw Error('unexpected')},refresh(){}}),first=submit('one','worker-1',{type:'scan'});assert.equal((await submit('one','worker-1',{type:'scan'})).reason,'busy');release();assert((await first).ok);assert.equal(writes,1)}
 {let c=context(world()),releaseOld,releaseNew,reads=0;const oldGate=new Promise(r=>releaseOld=r),newGate=new Promise(r=>releaseNew=r),submit=D.createDeviceController({read:()=>c,id:()=> 'id',setBusy(v){c.busy=v},async send(){const k=c.key;await(k==='one'?oldGate:newGate);return {ok:true}},cancel(){throw Error('unexpected')},refresh(){reads++}}),old=submit('one','worker-1',{type:'scan'});c={...context(world()),key:'two'};const fresh=submit('two','worker-1',{type:'scan'});releaseOld();assert.equal((await old).reason,'context_changed');assert.equal(c.busy,true);assert.equal(reads,0);releaseNew();assert((await fresh).ok);assert.equal(reads,1);assert.equal(c.busy,false)}
 {const c=context(world());let writes=0;const submit=D.createDeviceController({read:()=>c,id:()=> 'id',setBusy(v){c.busy=v},send(){writes++;return {ok:true}},cancel(){throw Error('unexpected')},refresh(){throw Error('read lost')},onError(){}}),r=await submit('one','worker-1',{type:'scan'});assert(r.ok&&r.refreshPending);assert.equal(writes,1)}
 for(const running of [false,true]){
  const w=world();let busy=false,advances=0;
  const submit=D.createDeviceController({read:()=>({...context(w),running,busy}),id:()=> 'direct-scan',setBusy(value){busy=value},
   send:(agentId,intent)=>E.submitAction(w,agentId,intent),cancel:(agentId,id)=>E.cancelAction(w,agentId,id),refresh(){},
   async advancePausedAction(key,agentId,requestId){
    assert(busy);assert.equal(key,'one');advances++;
    const action=()=>w.actions.find(a=>a.agentId===agentId&&a.requestId===requestId);
    for(let i=0;i<5&&['pending','accepted'].includes(action().status);i++)E.step(w);
    assert.equal(action().status,'completed');
   }});
  assert((await submit('one','worker-1',{type:'scan'})).ok);
  assert.equal(advances,running?0:1);
  assert.equal(w.actions[0].status,running?'pending':'completed');
  if(running)assert((await submit('one','worker-1',{type:'cancel',requestId:'direct-scan'})).cancelled);
  assert.equal(advances,running?0:1);
  assert.equal(busy,false);
 }
 for(const reason of ['constructor','__proto__','toString','private token'])assert.equal(typeof D.deviceMessage(reason),'string');
 console.log('Typed device controls: five real local action completions, pending/accepted cancellation and same-tick snapshots; six blocked modes, invalid coordinates/schedules/scope, primitive reach, duplicate starts, single-flight and independent world-key locks, accepted-but-unsynced result and bounded diagnostics passed');
})().catch(e=>{console.error(e);process.exitCode=1});
