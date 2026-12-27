'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto'),E=require('../src/engine'),C=require('../server/native-components'),NativeNav=require('../server/rust-navigation');
const Operations=require('../packages/world/src/task-operations');
const order=['execution','environment','tasks','actions','resources','peer','reports','perceptions','dispatch','requests','ledger'];
function bind(w,p,{batch=true,probe,actionBatch=false,actionProbe,worldBatch=false,worldProbe}={}){
 const stores={},participants=[];
 function add(name,method,value){let s=value||require('../server/rust-world-'+name).create(w,name==='perceptions'?p:undefined);if(worldProbe)s=Object.defineProperties({},Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(s)).map(([k,d])=>[k,{...d,configurable:true,...('value'in d?{writable:true}:{})}])));stores[name]=s;E[method](w,s);participants.push(s);return s}
 add('environment','bindWorldEnvironment');const ledger=add('ledger','bindWorldLedger'),control=ledger.control(w);
 add('control','bindWorldControl',{...control,...(probe?{advanceWorkingTasks(...args){return probe(w,stores,control,args)}}:{}),...(actionProbe?{advanceAcceptedActions(...args){return actionProbe(w,stores,control,args)}}:{}),...(worldProbe?{advanceWorldStep(...args){return worldProbe(w,stores,control,args)}}:{})});
 const motion=require('../server/rust-world-motion').create(w);E.bindWorldMotion(w,motion);add('execution','bindWorldExecution',motion.execution(w));
 for(const name of ['tasks','actions','peer','reports','dispatch','resources','perceptions','requests'])add(name,'bindWorld'+name[0].toUpperCase()+name.slice(1));
 E.bindNavigation(w,NativeNav);E.bindTaskRules(w,require('../server/rust-task-rules'));E.bindCommunicationRules(w,require('../server/rust-communication'));
 if(!E.bindWorldAgentObservations(w)||!E.bindWorldCoordinatorObservations(w))throw Error('observation binding required');
 if(batch&&!E.bindWorldTaskAdvance(w,p))throw Error('task frame binding required');
 if(actionBatch&&!E.bindWorldActionAdvance(w,p))throw Error('action frame binding required');
 if(worldBatch&&!E.bindWorldAdvance(w,p))throw Error('world frame binding required');
 E.bindWorldTransaction(w,require('../server/world-transaction').create(w,[...participants,...(p?[p]:[])],E.snapshot,E.restoreHostState));return stores;
}
function raw(stores){return Object.fromEntries([...order,'control'].map(k=>[k,C.reference(stores[k],k).native]))}
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
function componentHash([kind,native]){
 const execution=kind==='motion'||kind==='execution';
 return [kind,digest(native.snapshot()+(execution?native.snapshotExecution():''))];
}
function colliderHash(w,physics,rays){
 return digest(JSON.stringify(w.agents.map(a=>physics.lidar(a,1.5,rays,100))));
}
function hashes(stores,p,w){
 const rows=Object.entries(raw(stores)).map(componentHash);
 if(p)rows.push(['colliders',colliderHash(w,p,8)]);
 return rows;
}

// HTTP fault tests need the actual components of every session, including
// journal forks. Capture them before the test wraps a particular operation.
function trackNative({rays=0,execution,actions}={}){
 const components=new WeakMap(),physics=new WeakMap(),restore=[];
 function wrap(module,key,capture){
  const original=module[key];
  restore.push(()=>{module[key]=original});
  module[key]=(world,...args)=>capture(world,original(world,...args));
 }
 if(rays)wrap(require('../server/rust-physics'),'createPhysics',(w,p)=>{physics.set(w,p);return p});
 for(const kind of [...order,'control']){
  const name=kind==='execution'?'motion':kind;
  wrap(require('../server/rust-world-'+name),'create',(w,store)=>{
   if(!components.has(w))components.set(w,{});
   const record=value=>{components.get(w)[name]=C.reference(value,kind).native};
   if(kind==='execution')return {...store,execution(world){
    const e=store.execution(world);
    record(e);
    return execution?execution(w,e):e;
   }};
   record(store);
   return kind==='actions'&&actions?actions(w,store):store;
  });
 }
 return {
  hashes(w){
   const rows=Object.entries(components.get(w)).sort(([a],[b])=>a.localeCompare(b)).map(componentHash);
   const p=physics.get(w);
   if(p)rows.push(['physics',colliderHash(w,p,rays)]);
   return rows;
  },
  restore(){for(const undo of restore)undo()},
 };
}
function comparableAgentObservation(world,id){
 const observation=E.observe(world,id),agent=world.agents.find(a=>a.id===id);
 for(const row of observation.assignedTasks){
  if(!row.behavior)continue;
  const task=world.tasks.find(t=>t.id===row.id);
  const detail=E.taskOperationsSupported(world)&&Operations.supported(task,agent)?E.describeTaskOperation(world,task,agent):undefined;
  assert.deepEqual(row.workOperation,detail);
  // Work-operation details are a feature of the rules backend. Compare the
  // common primitive contract after checking the extension against its rules.
  delete row.workOperation;
 }
 return observation;
}
module.exports={bind,raw,hashes,order,trackNative,comparableAgentObservation};
