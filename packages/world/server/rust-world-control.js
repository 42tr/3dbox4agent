'use strict';
const {guard, cachedFields, expose, reference} = require('./native-components');
const {WorldControl}=require('../native/physics/target/release/box_physics.node');
const fields=['version','sceneId','seed','policy','physicsMode','executionMode','sensorModel','peerMessageMetricsVersion','boundaryMonitoringVersion','footprintMonitoringVersion','riskMonitoringVersion','recoveryEventsVersion','terrainRouteAssessmentsVersion','dispatchMode','faults','replans','collisionContacts','chargeRecovery'];
const guarded = guard('worldControlFailure');
const agentKinds = ['execution','environment','tasks','actions','resources','peer','reports','perceptions'];
const worldKinds = [...agentKinds,'dispatch','requests'];
const workChanges = new Set(['execution','tasks','actions','resources']);
const worldChanges = new Set([...agentKinds,'dispatch']);
function references(kinds, stores) {
 return kinds.map((kind, i) => reference(stores[i], kind));
}
function create(world,ledger,owner){
 const native=new WorldControl(JSON.stringify({state:Object.fromEntries(fields.map(k=>[k,world[k]])),agents:world.agents.map(a=>a.id),tasks:world.tasks.map(t=>t.id)}),ledger);
 const {methods, active, refresh, commit} = cachedFields(native, guarded, fields);
 function bound(method) {
  return guarded(() => { active(); return native[method](); });
 }
 function observationArgs(kinds, stores) {
  active();
  return [...references(kinds, stores).map(ref => ref.native), ledger];
 }
 function callPhase(method, physics, refs, ...prefix) {
  const args = [...prefix, ...refs.map(ref => ref.native), ledger];
  if (physics) physics[method](native, ...args);
  else native[method](...args);
 }
 function bind(method, physics, stores) {
  guarded(() => { active(); callPhase(method, physics, references(worldKinds, stores)); });
 }
 function advance(method, tick, physics, stores, changed) {
  commit(() => {
   const refs = references(worldKinds, stores);
   callPhase(method, physics, refs, tick);
   for (const ref of refs) if (changed.has(ref.kind)) ref.refresh();
   reference(owner, 'ledger').refresh();
  });
 }
 return expose({
  validateCommit(){guarded(()=>native.validateCommit(ledger))},
  ...methods,
  owner,
  operating(now,execution,environment,tasks,actions,resources,worldLedger){return commit(()=>{const refs=[['execution',execution],['environment',environment],['tasks',tasks],['actions',actions],['resources',resources],['ledger',worldLedger]].map(([kind,store])=>reference(store,kind));native.advanceOperatingEnergy(now,...refs.map(r=>r.native));for(const r of refs)r.refresh();return true})},
  observe(sequence){commit(()=>native.observe(sequence,ledger))},
  mode(mode){commit(()=>native.setMode(JSON.stringify(mode),ledger))},
  recover(agentIds,s){return commit(()=>native.recover(JSON.stringify({agentIds,agents:s.agents.map(a=>({id:a.id,battery:a.battery,disabled:a.disabled,idle:a.status==='idle'}))}),ledger))},
  registerTask(id){commit(()=>native.registerTask(id,ledger))},
  agentObservationVersion:1,
  agentObservationsBound(){return bound('agentObservationsBound')},
  bindAgentObservations(...stores){guarded(()=>native.bindAgentObservations(...observationArgs(agentKinds,stores)))},
  agentObservation(agentId,tick,...stores){return guarded(()=>JSON.parse(native.agentObservation(agentId,tick,...observationArgs(agentKinds,stores))))},
  coordinatorObservationVersion:1,
  coordinatorObservationsBound(){return bound('coordinatorObservationsBound')},
  worldAdvanceVersion:1,
  worldStepBound(){return bound('worldStepBound')},
  bindWorldStep(physics,...stores){bind('bindWorldStep',physics,stores)},
  advanceWorldStep(tick,physics,...stores){advance('advanceWorldStep',tick,physics,stores,worldChanges)},
  actionAdvanceVersion:1,
  acceptedActionsBound(){return bound('acceptedActionsBound')},
  bindAcceptedActions(physics,...stores){bind('bindAcceptedActions',physics,stores)},
  advanceAcceptedActions(tick,physics,...stores){advance('advanceAcceptedActions',tick,physics,stores,workChanges)},
  taskAdvanceVersion:1,
  workingTasksBound(){return bound('workingTasksBound')},
  bindWorkingTasks(physics,...stores){bind('bindWorkingTasks',physics,stores)},
  advanceWorkingTasks(tick,physics,...stores){advance('advanceWorkingTasks',tick,physics,stores,workChanges)},
  bindCoordinatorObservations(...stores){guarded(()=>native.bindCoordinatorObservations(...observationArgs(worldKinds,stores)))},
  coordinatorObservation(tick,...stores){return guarded(()=>JSON.parse(native.coordinatorObservation(tick,...observationArgs(worldKinds,stores))))},
  finalizationVersion:1,
  settleTick(execution,environment,tasks,actions,resources,tick,peer,reports,dispatch){return guarded(()=>{
   active();const e=reference(execution,'execution'),env=reference(environment,'environment'),t=reference(tasks,'tasks'),a=reference(actions,'actions'),r=reference(resources,'resources'),l=reference(owner,'ledger');
   let outcome;if(peer&&reports&&dispatch){const p=reference(peer,'peer'),rp=reference(reports,'reports'),d=reference(dispatch,'dispatch');outcome=native.settleWorld(tick,e.native,env.native,t.native,a.native,r.native,p.native,rp.native,d.native,ledger);for(const ref of [e,a,p,rp,d])ref.refresh()}else outcome=native.settleTick(tick,e.native,env.native,t.native,a.native,r.native,ledger);l.refresh();refresh();return outcome;
  })},
  time(execution,environment,tasks,peer,tick,physics,roads,terrain,planning){return guarded(()=>{
   active();const e=reference(execution,'execution'),env=reference(environment,'environment'),t=reference(tasks,'tasks'),p=reference(peer,'peer'),l=reference(owner,'ledger'),args=[e.native,env.native,t.native,p.native,ledger];let ticket,point;
   const refreshParticipants=()=>{for(const ref of [e,env,t,p,l])ref.refresh();refresh()};
   const synchronous=operation=>{const result=operation();if(result&&typeof result.then==='function')throw Error('asynchronous time transition')};
   try{
    if(physics)point=physics.checkpoint();ticket=native.beginTime(tick,...args);const plan=JSON.parse(ticket.plan());let planned;if(planning){const a=reference(planning.actions,'actions'),r=reference(planning.resources,'resources');planned=[e.native,env.native,t.native,a.native,r.native,p.native,ledger];native.planTimeRoadRoutes(ticket,...planned)}refreshParticipants();synchronous(()=>roads(plan.roadblocks));
    native.timeTerrain(ticket,...args);if(planned)native.planTimeTerrainRoutes(ticket,...planned);refreshParticipants();synchronous(()=>terrain(plan.terrain));native.finishTime(ticket,...args);refreshParticipants();native.commitTime(ticket,...args);
   }catch(error){let rollbackError;try{if(ticket){native.abortTime(ticket,...args);refreshParticipants()}}catch(failure){rollbackError=failure}try{if(point)physics.rollback(point)}catch(failure){rollbackError??=failure}throw rollbackError||error}
   finally{try{ticket?.free()}catch{}try{point?.free()}catch{}}
  })},
 },'control',native,refresh);
}
module.exports={create,fields};
