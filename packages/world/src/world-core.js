/* Shared deterministic world model. One step is one simulation tick. */
(function(root){
'use strict';
const Nav=typeof module!=='undefined'?require('./navigation'):root.SandboxNavigation;
const SceneEdits=typeof module!=='undefined'?require('./scene-edits'):root.SandboxSceneEdits;
const Device=typeof module!=='undefined'?require('./device-capabilities'):root.SandboxDeviceCapabilities;
const Operations=typeof module!=='undefined'?require('./task-operations'):root.SandboxTaskOperations;
const Maintenance=typeof module!=='undefined'?require('./maintenance-order'):root.SandboxMaintenanceOrder;
const Survey=typeof module!=='undefined'?require('./rover-survey'):root.SandboxRoverSurvey;
const Flight=typeof module!=='undefined'?require('./flight'):root.SandboxFlight;
const Sensors=typeof module!=='undefined'?require('./sensors'):root.SandboxSensors;
const Elevation=typeof module!=='undefined'?require('./elevation'):root.SandboxElevation;
const Surface=typeof module!=='undefined'?require('./surface-domain'):root.SandboxSurfaceDomain;
const Thermal=typeof module!=='undefined'?require('./thermal'):root.SandboxThermal;
const Power=typeof module!=='undefined'?require('./operating-power'):root.SandboxOperatingPower;
const Echelons=typeof module!=='undefined'?require('./echelons'):root.SandboxEchelons;
const Materials=typeof module!=='undefined'?require('./materials'):root.SandboxMaterials;
const Relay=typeof module!=='undefined'?require('./relay'):root.SandboxRelay;
const Construction=typeof module!=='undefined'?require('./construction'):root.SandboxConstruction;
const Rescue=typeof module!=='undefined'?require('./rescue'):root.SandboxRescue;
const thermalQueues=new WeakMap();
const MEMORY_TTL=30;
// Native query adapters are runtime-only: snapshots contain the model name, not handles.
const sensorProviders=new WeakMap(),worldPhysicsProviders=new WeakMap();
// Optional native assignment rules are attached to a live session only.
const taskRuleProviders=new WeakMap();
const worldTransactions=new WeakMap();
function bindWorldTransaction(s,driver){if(worldTransactions.has(s)||typeof driver?.run!=='function')throw Error('world transaction unavailable');worldTransactions.set(s,driver)}
const hostTransactions=new WeakSet();
function withWorldTransaction(s,operation,beforeCommit,participant=null){
 const driver=worldTransactions.get(s);if(driver)return driver.run(operation,beforeCommit);if(hostTransactions.has(s))return operation();
 const before=snapshot(s),point=participant?.checkpoint();hostTransactions.add(s);try{const result=operation();if(result&&typeof result.then==='function')throw Error('asynchronous world mutation');if(beforeCommit)beforeCommit(result);return result}catch(cause){let restored=false;try{if(point)participant.rollback(point);restoreHostState(s,before);restored=SceneEdits.same(snapshot(s),before)}catch{}throw Object.assign(Error('world_step_failed'),{status:503,worldTransactionFailure:true,rollbackRestored:restored,cause})}finally{point?.free();hostTransactions.delete(s)}
}
function sceneEditingSupported(s,physics=null){if([worldEnvironments,worldPerceptions,worldExecutions,worldLedgers].some(map=>map.has(s))&&!worldTransactions.has(s))return false;return (!worldPerceptions.has(s)||worldPerceptions.get(s).geometryEditingVersion===1)&&(!worldEnvironments.has(s)||worldEnvironments.get(s).geometryEditingVersion===1)&&(!physics||physics.geometryEditingVersion===1)&&(!(s.physicsMode==='rapier')||!!physics)}
function previewSceneGeometry(s,input,physics=null){
 if(!sceneEditingSupported(s,physics))return {ok:false,reason:'geometry_backend_unsupported'};
 const prepared=SceneEdits.prepare(s,input);if(!prepared.ok||prepared.duplicate)return prepared;
 const protectedPoints=[...s.tasks.map(t=>t.target),s.chargingStation,s.part?.site,s.part?.position,...(s.fixedSensors??[]).map(f=>[f.x,f.y])].filter(p=>Array.isArray(p));
 const inside=(p,b)=>p[0]>=b.x&&p[0]<=b.x+b.w&&p[1]>=b.y&&p[1]<=b.y+b.h;
 for(const op of input.operations){const old=s.obstacles.find(b=>b.id===op.id);if(old&&protectedPoints.some(p=>inside(p,old)))return {ok:false,reason:'geometry_obstacle_referenced',obstacleId:op.id};if(op.obstacle&&protectedPoints.some(p=>inside(p,op.obstacle)))return {ok:false,reason:'geometry_blocks_target',obstacleId:op.id}}
 for(const agent of s.agents)for(const b of prepared.obstacles){if(!input.operations.some(o=>o.id===b.id&&o.op!=='remove'))continue;const occupied=Sensors.isAir(agent)?((agent.flightZ??16)>=-.8&&(agent.flightZ??16)<=b.height+.8&&agent.x>=b.x-.8&&agent.x<=b.x+b.w+.8&&agent.y>=b.y-.8&&agent.y<=b.y+b.h+.8):!Nav.free(agent.x,agent.y,[b],Nav.RADIUS,s.worldSize??100);if(occupied)return {ok:false,reason:'geometry_agent_occupied',agentId:agent.id}}
 const physical=prepared.obstacles.concat(s.roadblocks??[]),routes=[];
 for(const agent of s.agents){if(agent.disabled||Sensors.isAir(agent))continue;if(agent.route.length){const path=groundRoute(s,[agent.x,agent.y],agent.route.at(-1),physical,agent);if(!path)return {ok:false,reason:'geometry_route_unreachable',agentId:agent.id};if(!SceneEdits.same(path,agent.route))routes.push({agent,path})}else if(agent.status==='working'){const task=s.tasks.find(t=>t.status==='active'&&t.assignee===agent.id),goal=task&&taskWaypoint(s,task);if(goal&&Nav.clearSegment([agent.x,agent.y],goal,worldObstacles(s),0,s.worldSize??100)&&!Nav.clearSegment([agent.x,agent.y],goal,physical,0,s.worldSize??100))return {ok:false,reason:'geometry_blocks_work',agentId:agent.id}}}
 return {...prepared,routes,replanned:routes.length};
}
function editSceneGeometry(s,input,physics=null){
 const prepared=previewSceneGeometry(s,input,physics);if(!prepared.ok||prepared.duplicate)return prepared;const routes=prepared.routes;
 return withWorldTransaction(s,()=>{
  const environment=worldEnvironments.get(s);if(environment)environment.replaceObstacles(prepared.obstacles);else s.obstacles=prepared.obstacles;
  physics?.replaceObstacles(prepared.obstacles);worldPerceptions.get(s)?.replaceObstacles(prepared.obstacles);groundRouteCaches.delete(s);
  for(const {agent,path}of routes)setAgentExecution(s,agent,{route:path,blockedTicks:0,progressWaypoint:''});
  s.geometryEdits=prepared.geometryEdits;log(s,'静态障碍编辑已提交','info',{kind:'scene_geometry_edited',requestId:input.requestId,expectedRevision:input.expectedRevision,geometryRevision:prepared.geometryEdits.revision,operations:clone(input.operations),replanned:routes.length});refreshPerceptions(s);
  return {ok:true,duplicate:false,geometryRevision:prepared.geometryEdits.revision,replanned:routes.length};
 },undefined,physics);
}
function restoreHostState(s,before){
 const restored=new WeakSet();
 function restore(target,source){
  if(restored.has(target))return;restored.add(target);
  for(const key of Object.keys(target)){const d=Object.getOwnPropertyDescriptor(target,key);if(d.configurable&&!Object.hasOwn(source,key))delete target[key]}
  for(const [key,value] of Object.entries(source)){
   const d=Object.getOwnPropertyDescriptor(target,key);
   if(!d||d.writable){if(d&&d.value&&value&&typeof d.value==='object'&&typeof value==='object'&&Array.isArray(d.value)===Array.isArray(value)&&!Object.isFrozen(d.value)&&!restored.has(d.value))restore(d.value,value);else target[key]=clone(value)}
   else if('value' in d&&d.value&&typeof d.value==='object')restore(d.value,value);
  }
  if(Array.isArray(target)&&Object.getOwnPropertyDescriptor(target,'length').writable)target.length=source.length;
 }
 restore(s,before);groundRouteCaches.delete(s);thermalQueues.delete(s);
}
const worldLedgers=new WeakMap(),boundWorldLedgers=new WeakSet();
const worldControls=new WeakMap(),boundWorldControls=new WeakSet();
const controlFields=['version','sceneId','seed','policy','physicsMode','executionMode','sensorModel','peerMessageMetricsVersion','boundaryMonitoringVersion','footprintMonitoringVersion','riskMonitoringVersion','recoveryEventsVersion','terrainRouteAssessmentsVersion','dispatchMode','faults','replans','collisionContacts','chargeRecovery'];
function bindWorldControl(s,store){
 if(!worldLedgers.has(s)||worldControls.has(s)||!store||store.owner!==worldLedgers.get(s)||boundWorldControls.has(store)||['read','observe','mode','recover','registerTask','snapshot','free'].some(k=>typeof store[k]!=='function')||controlFields.some(k=>Object.getOwnPropertyDescriptor(s,k)?.configurable===false)||componentEncoding(Object.fromEntries(controlFields.map(k=>[k,s[k]])))!==componentEncoding(store.snapshot())||controlFields.some(k=>componentEncoding(s[k])!==componentEncoding(store.read(k))))throw Error('world control unavailable');
 for(const key of controlFields)Object.defineProperty(s,key,{enumerable:true,configurable:false,get:()=>store.read(key)});worldControls.set(s,store);boundWorldControls.add(store);
}
function incrementWorldCounter(s,key){if(!worldControls.has(s))s[key]++}
const worldMotions=new WeakMap(),boundWorldMotions=new WeakSet();
const motionFields=['x','y','battery','initialBattery','distance'];
const worldExecutions=new WeakMap(),boundWorldExecutions=new WeakSet();
const executionFields=['operatingState','faultGeneration','relayState','thermalState','status','disabled','work','route','deliveryTravel','activity','roadblockWaitTicks','taskNeedsRoute','roadblockWait','boundaryActive','boundaryLastTick','collisionActive','collisionReplans','blockedTicks','progressWaypoint','bestWaypointDistance','terrainDistance','terrainEffectDistance'];
const worldActions=new WeakMap(),boundWorldActions=new WeakSet();
function bindWorldActions(s,store){
 if(worldActions.has(s)||!store||boundWorldActions.has(store)||['append','update','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'actions')?.configurable||!Array.isArray(store.views)||componentEncoding(store.snapshot())!==componentEncoding(s.actions)||componentEncoding(store.views)!==componentEncoding(s.actions))throw Error('world actions unavailable');
 const indices=new WeakMap();store.views.forEach((a,i)=>indices.set(a,i));Object.defineProperty(s,'actions',{enumerable:true,configurable:false,get:()=>store.views});worldActions.set(s,{store,indices});boundWorldActions.add(store);
}
function appendAction(s,action){const binding=worldActions.get(s);if(binding){const value=binding.store.append(action,s.tick);binding.indices.set(value,s.actions.indexOf(value));return value}s.actions.push(action);return action}
function setAction(s,action,patch){const binding=worldActions.get(s);if(binding){const index=binding.indices.get(action);if(index===undefined)throw Error('world action unavailable');binding.store.update(index,patch,s.tick)}else Object.assign(action,patch)}
const worldPeers=new WeakMap(),boundWorldPeers=new WeakSet();
const peerFields=['config','nextId','queue','inboxes','sentTick','sentBy','outages','messageRequests'];
function bindWorldPeer(s,store){
 if(worldPeers.has(s)||!store||boundWorldPeers.has(store)||['read','send','interrupt','restore','advance','cancel','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'communication')?.configurable||peerFields.some(key=>Object.getOwnPropertyDescriptor(s.communication,key)?.configurable===false))throw Error('world peer communication unavailable');
 const initial=Object.fromEntries(peerFields.map(key=>[key,s.communication[key]]));if(componentEncoding(store.snapshot())!==componentEncoding(initial)||peerFields.some(key=>componentEncoding(store.read(key))!==componentEncoding(initial[key])))throw Error('world peer communication unavailable');
 for(const key of peerFields)Object.defineProperty(s.communication,key,{enumerable:true,configurable:false,get:()=>store.read(key)});Object.defineProperty(s,'communication',{value:s.communication,enumerable:true,writable:false,configurable:false});worldPeers.set(s,store);boundWorldPeers.add(store);
}
const worldReports=new WeakMap(),boundWorldReports=new WeakSet();
const reportFields=['fixedSensors','fixedSensorState','evidenceReports','sampleReports'];
function bindWorldReports(s,store){
 if(worldReports.has(s)||!store||boundWorldReports.has(store)||['read','evidence','sample','schedule','advance','fixed','cancel','snapshot','free'].some(key=>typeof store[key]!=='function')||reportFields.some(key=>Object.getOwnPropertyDescriptor(s,key)?.configurable===false)||Object.getOwnPropertyDescriptor(s.communication,'reporting')?.configurable===false)throw Error('world reports unavailable');
 const initial={...Object.fromEntries(reportFields.map(key=>[key,s[key]])),reporting:s.communication.reporting};if(componentEncoding(initial)!==componentEncoding(store.snapshot())||Object.keys(initial).some(key=>componentEncoding(initial[key])!==componentEncoding(store.read(key))))throw Error('world reports unavailable');
 for(const key of reportFields)Object.defineProperty(s,key,{enumerable:true,configurable:false,get:()=>store.read(key)});Object.defineProperty(s.communication,'reporting',{enumerable:true,configurable:false,get:()=>store.read('reporting')});worldReports.set(s,store);boundWorldReports.add(store);
}
const worldDispatches=new WeakMap(),boundWorldDispatches=new WeakSet();
function bindWorldDispatch(s,store){
 const fields=['dispatchQueue','dispatchAvoid','nextDispatchId'];if(worldDispatches.has(s)||!store||boundWorldDispatches.has(store)||['read','immediate','external','enqueue','registerTask','ready','settle','cancel','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'decisions')?.configurable||fields.some(key=>Object.getOwnPropertyDescriptor(s.communication,key)?.configurable===false)||!Array.isArray(store.views))throw Error('world dispatch unavailable');
 const initial={decisions:s.decisions,...Object.fromEntries(fields.map(key=>[key,s.communication[key]]))};if(componentEncoding(initial)!==componentEncoding(store.snapshot())||componentEncoding(store.views)!==componentEncoding(s.decisions)||fields.some(key=>componentEncoding(store.read(key))!==componentEncoding(initial[key])))throw Error('world dispatch unavailable');
 for(const key of fields)Object.defineProperty(s.communication,key,{enumerable:true,configurable:false,get:()=>store.read(key)});Object.defineProperty(s,'decisions',{enumerable:true,configurable:false,get:()=>store.views});worldDispatches.set(s,store);boundWorldDispatches.add(store);
}
const worldResources=new WeakMap(),boundWorldResources=new WeakSet();
const worldRequests=new WeakMap(),boundWorldRequests=new WeakSet();
function bindWorldRequests(s,store){
 if(worldRequests.has(s)||!store||boundWorldRequests.has(store)||['read','propose','prepareRevocation','commitRevocation','snapshot','free'].some(k=>typeof store[k]!=='function')||['proposals','revocations'].some(k=>Object.getOwnPropertyDescriptor(s,k)?.configurable===false)||componentEncoding({proposals:s.proposals,revocations:s.revocations})!==componentEncoding(store.snapshot())||['proposals','revocations'].some(k=>componentEncoding(s[k])!==componentEncoding(store.read(k))))throw Error('world coordinator requests unavailable');
 for(const key of ['proposals','revocations'])Object.defineProperty(s,key,{enumerable:true,configurable:false,get:()=>store.read(key)});worldRequests.set(s,store);boundWorldRequests.add(store);
}
function requestMutation(s,fn){try{return fn()}catch(error){if(worldRequests.has(s))throw Object.assign(Error('world_step_failed'),{status:503,worldRequestsFailure:true});throw error}}
const worldEnvironments=new WeakMap(),boundWorldEnvironments=new WeakSet();
const environmentFields=['surfaceDomain','obstacles','riskZones','terrain','heightfield','navigation','riskNavigation','chargingStation','sensorRange','roadblocks','terrainEffects'];
function bindWorldEnvironment(s,store){
 if(worldEnvironments.has(s)||!store||boundWorldEnvironments.has(store)||['read','effectiveTerrain','due','roadblock','effect','expireRoadblocks','expireTerrain','snapshot','free'].some(k=>typeof store[k]!=='function')||environmentFields.some(k=>Object.getOwnPropertyDescriptor(s,k)?.configurable===false))throw Error('world environment unavailable');
 const fields=s.worldSize===undefined?environmentFields:[...environmentFields,'worldSize'];
 const initial=Object.fromEntries(fields.map(k=>[k,s[k]]));if(componentEncoding(initial)!==componentEncoding(store.snapshot())||fields.some(k=>componentEncoding(initial[k])!==componentEncoding(store.read(k))))throw Error('world environment unavailable');
 for(const key of fields)Object.defineProperty(s,key,{enumerable:true,configurable:false,get:()=>store.read(key)});worldEnvironments.set(s,store);boundWorldEnvironments.add(store);
}
const worldPerceptions=new WeakMap(),boundWorldPerceptions=new WeakSet();
function bindWorldPerceptions(s,store){
 if(worldPerceptions.has(s)||!store||boundWorldPerceptions.has(store)||['read','refresh','register','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'perceptions')?.configurable||componentEncoding(s.perceptions)!==componentEncoding(store.snapshot())||componentEncoding(s.perceptions)!==componentEncoding(store.read()))throw Error('world perceptions unavailable');
 Object.defineProperty(s,'perceptions',{enumerable:true,configurable:false,get:()=>store.read()});worldPerceptions.set(s,store);boundWorldPerceptions.add(store);
}
function bindWorldResources(s,store){
 const fields=['asset','part',...(s.construction!==undefined?['construction']:[]),...(s.materials!==undefined?['materials']:[])],state=Object.fromEntries(fields.map(k=>[k,s[k]]));
 if(worldResources.has(s)||!store||boundWorldResources.has(store)||['command','register','snapshot','free'].some(key=>typeof store[key]!=='function')||!fields.every(key=>Object.getOwnPropertyDescriptor(s,key)?.configurable)||componentEncoding(state)!==componentEncoding(store.snapshot())||componentEncoding({asset:store.asset,part:store.part,...(s.construction!==undefined?{construction:store.readConstruction?.()}:{}),...(s.materials!==undefined?{materials:store.readMaterials?.()}: {})})!==componentEncoding(store.snapshot()))throw Error('world resources unavailable');
 for(const key of ['asset','part'])Object.defineProperty(s,key,{value:store[key],enumerable:true,writable:false,configurable:false});if(s.construction!==undefined)Object.defineProperty(s,'construction',{enumerable:true,configurable:false,get:()=>store.readConstruction()});if(s.materials!==undefined)Object.defineProperty(s,'materials',{enumerable:true,configurable:false,get:()=>store.readMaterials()});worldResources.set(s,store);boundWorldResources.add(store);
}
function componentEncoding(value){const ordered=v=>Array.isArray(v)?v.map(ordered):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).filter(key=>v[key]!==undefined).sort().map(key=>[key,ordered(v[key])])):v;return JSON.stringify(ordered(value))}
function bindWorldExecution(s,store){
 if(!worldMotions.has(s)||worldExecutions.has(s)||!store||boundWorldExecutions.has(store)||['read','update','snapshot','free'].some(key=>typeof store[key]!=='function'))throw Error('world execution unavailable');
 const initial=store.snapshot(),current=s.agents.map(a=>Object.fromEntries(Object.entries(a).filter(([key])=>!motionFields.includes(key))));if(componentEncoding(initial)!==componentEncoding(current)||s.agents.some(a=>executionFields.some(key=>Object.getOwnPropertyDescriptor(a,key)?.configurable===false)))throw Error('world execution unavailable');
 const indices=new WeakMap();s.agents.forEach((a,index)=>{indices.set(a,index);for(const key of Object.keys(initial[index]))if(!executionFields.includes(key)&&key!=='id')Object.defineProperty(a,key,{value:store.read(index,key),enumerable:true,writable:false,configurable:false});for(const key of executionFields)Object.defineProperty(a,key,{enumerable:true,configurable:false,get:()=>store.read(index,key)});Object.freeze(a)});
 worldExecutions.set(s,{store,indices});boundWorldExecutions.add(store);
}
function setAgentExecution(s,a,patch){const binding=worldExecutions.get(s);if(binding){const index=binding.indices.get(a);if(index===undefined)throw Error('world execution agent unavailable');binding.store.update(index,patch)}else for(const [key,value] of Object.entries(patch)){if(value===null&&['taskNeedsRoute','roadblockWait'].includes(key))delete a[key];else a[key]=value}}
const worldTasks=new WeakMap(),boundWorldTasks=new WeakSet();
function taskEncoding(t){return componentEncoding(t)}
function bindWorldTasks(s,store){
 if(worldTasks.has(s)||!store||boundWorldTasks.has(store)||['command','append','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'tasks')?.configurable||!Array.isArray(s.tasks)||!Array.isArray(store.views))throw Error('world tasks unavailable');
 const initial=store.snapshot();if(!Array.isArray(initial)||initial.length!==s.tasks.length||store.views.length!==initial.length||initial.some((t,i)=>taskEncoding(t)!==taskEncoding(s.tasks[i])||taskEncoding(t)!==taskEncoding(store.views[i])))throw Error('world tasks unavailable');
 Object.defineProperty(s,'tasks',{enumerable:true,configurable:false,get:()=>store.views});worldTasks.set(s,store);boundWorldTasks.add(store);
}
function changeTask(s,t,kind,detail={}){
 const store=worldTasks.get(s);if(store){store.command(t.id,kind,{...(kind==='assign'?{}:{assignmentId:t.assignmentId}),...detail});return}
 if(kind==='assign'){t.status='active';t.assignee=detail.agentId;t.assignmentId=detail.assignmentId;if(t.behavior==='deliver')t.phase=Operations.unloaded(t)?'to_site':'to_pickup';else if(t.behavior==='repair')t.phase='repairing'}
 else if(kind==='requeue'){t.status='pending';t.assignee=null;if(detail.clearPhase)t.phase=null}
 else if(kind==='start')t.startedAssignmentId=t.assignmentId;
 else if(kind==='complete'){t.status='done';t.phase=null}
 else if(kind==='phase')t.phase=detail.phase;
}
function requeueTask(s,t,clearPhase=false){changeTask(s,t,'requeue',{clearPhase})}
function setTaskPhase(s,t,phase){changeTask(s,t,'phase',{phase})}
function appendTask(s,t){const store=worldTasks.get(s);if(store)store.append(t);else s.tasks.push(t);const dispatch=worldDispatches.get(s);if(dispatch)dispatch.registerTask(t.id,s.tick);const resources=worldResources.get(s);if(resources)resources.register(t,s.tick);const perceptions=worldPerceptions.get(s);if(perceptions)perceptions.register(t,s.tick);const control=worldControls.get(s);if(control)control.registerTask(t.id)}
function bindWorldMotion(s,store){
 if(worldMotions.has(s)||!store||boundWorldMotions.has(store)||['read','apply','snapshot','free'].some(key=>typeof store[key]!=='function')||!Object.getOwnPropertyDescriptor(s,'agents')?.configurable||!Array.isArray(s.agents)||s.agents.some(a=>['id',...motionFields].some(key=>!Object.getOwnPropertyDescriptor(a,key)?.configurable)))throw Error('world motion unavailable');
 const initial=store.snapshot();if(initial.length!==s.agents.length||initial.some((a,i)=>['id',...motionFields].some(key=>a[key]!==s.agents[i][key])))throw Error('world motion unavailable');
 const indices=new WeakMap();s.agents.forEach((a,index)=>{indices.set(a,index);Object.defineProperty(a,'id',{value:a.id,enumerable:true,writable:false,configurable:false});for(const key of motionFields)Object.defineProperty(a,key,{enumerable:true,configurable:false,get:()=>store.read(index,key)})});
 Object.defineProperty(s,'agents',{value:Object.freeze(s.agents),enumerable:true,writable:false,configurable:false});worldMotions.set(s,{store,indices});boundWorldMotions.add(store);
}
function setAgentMotion(s,a,patch){const binding=worldMotions.get(s);if(binding){const index=binding.indices.get(a);if(index===undefined)throw Error('world motion agent unavailable');binding.store.apply(index,patch)}else Object.assign(a,patch)}
function bindWorldLedger(s,ledger){
 if(worldLedgers.has(s)||boundWorldLedgers.has(ledger)||!['tick','done','failed','events'].every(key=>Object.getOwnPropertyDescriptor(s,key)?.configurable)||!ledger||['advance','finish','append','free'].some(key=>typeof ledger[key]!=='function')||ledger.tick!==s.tick||ledger.done!==s.done||ledger.failed!==s.failed||JSON.stringify(ledger.events)!==JSON.stringify(s.events))throw Error('world ledger unavailable');
 worldLedgers.set(s,ledger);boundWorldLedgers.add(ledger);for(const key of ['tick','done','failed','events'])Object.defineProperty(s,key,{enumerable:true,configurable:false,get:()=>ledger[key]});
}
function disposeWorld(s){worldTransactions.delete(s);worldPhysicsProviders.delete(s);sensorProviders.delete(s);let failure;for(const map of [worldLedgers,worldActions,worldExecutions,worldMotions,worldTasks,worldPeers,worldReports,worldDispatches,worldResources,worldPerceptions,worldEnvironments,worldRequests,worldControls]){const binding=map.get(s);if(!binding)continue;try{(binding.store||binding).free()}catch(error){failure??=error}finally{map.delete(s)}}if(failure)throw failure}
function finishWorld(s,failed=false){const ledger=worldLedgers.get(s);if(ledger)ledger.finish(failed);else{s.done=true;s.failed=failed}}
const communicationRuleProviders=new WeakMap();
const navigationProviders=new WeakMap();
function bindNavigation(s,provider,restored=false){
 if(!s||(!restored&&s.tick!==0)||!Number.isSafeInteger(s.tick)||s.tick<0||!provider||typeof provider.plan!=='function')throw Error('navigation backend unavailable');
 navigationProviders.set(s,provider);groundRouteCaches.delete(s);
}
function planNavigation(s,start,target,obstacles,zones=[],metric='distance',heightfield=s.heightfield){
 const provider=navigationProviders.get(s);if(!provider)return Nav.plan(start,target,obstacles,zones,metric,heightfield,s.worldSize??100);
 const inputObstacles=obstacles.map(o=>({x:o.x,y:o.y,w:o.w,h:o.h,...(o.padding!==undefined?{padding:o.padding}:{})}));
 const inputZones=zones.map(z=>({x:z.x,y:z.y,w:z.w,h:z.h,speedFactor:z.speedFactor,energyFactor:z.energyFactor}));
 const path=provider.plan(start.slice(),target.slice(),inputObstacles,inputZones,metric,heightfield,s.worldSize??100);
 if(path===null)return null;
 if(!Array.isArray(path)||!path.length||path.length>4096)throw Error('invalid native navigation result');
 let from=start;for(const point of path){if(!Array.isArray(point)||point.length!==2||!point.every(Number.isFinite)||(!Nav.clearSegment(from,point,obstacles,Nav.RADIUS,s.worldSize??100)||!Elevation.traversable(heightfield,from,point,2)))throw Error('invalid native navigation result');from=point}
 if(from[0]!==target[0]||from[1]!==target[1])throw Error('invalid native navigation result');
 return path.map(p=>p.slice());
}
function bindCommunicationRules(s,provider,restored=false){if(!s||(!restored&&s.tick!==0)||!Number.isSafeInteger(s.tick)||s.tick<0||!provider||typeof provider.tick!=='function'||typeof provider.central!=='function')throw Error('communication backend unavailable');communicationRuleProviders.set(s,provider)}
function bindTaskRules(s,provider,restored=false){if(!s||(!restored&&s.tick!==0)||!Number.isSafeInteger(s.tick)||s.tick<0||!provider||typeof provider.check!=='function'||typeof provider.transition!=='function'||typeof provider.checkRevocation!=='function'||typeof provider.revokeTransition!=='function'||typeof provider.workTick!=='function'||typeof provider.checkAction!=='function'||typeof provider.stationaryTick!=='function'||typeof provider.termination!=='function'||typeof provider.timed!=='function'||typeof provider.terrain!=='function'||typeof provider.movementBudget!=='function'||typeof provider.movementAccounting!=='function'||typeof provider.movementGuard!=='function')throw Error('task rule backend unavailable');taskRuleProviders.set(s,provider)}
function bindRaySensors(s,physics,restored=false){
 if(worldControls.has(s))throw Error('ray sensors must be bound before native world control');
 if(worldPerceptions.has(s))throw Error('ray sensors must be bound before native perceptions');
 if((!restored&&s.tick!==0)||!Number.isSafeInteger(s.tick)||s.tick<0||s.physicsMode!=='rapier'||(restored&&s.sensorModel!=='rapier-ray-v1')||!physics||typeof physics.visible!=='function'||typeof physics.syncRoadblocks!=='function')throw Error('ray sensor backend unavailable');
 sensorProviders.set(s,physics);if(!restored){s.sensorModel='rapier-ray-v1';s.perceptions={};refreshPerceptions(s)}
}
function sensorVisible(s,from,to,range){
 if(Math.hypot(to.x-from.x,to.y-from.y)>range)return false;
 if(s.sensorModel!=='rapier-ray-v1')return Sensors.visible(from,to,range,worldObstacles(s),s.heightfield);
 const provider=sensorProviders.get(s);if(!provider)throw Error('ray sensor backend required');return provider.visible(from,to);
}

const SCENE={id:'industrial-park-v1',name:'工业园区',sensorRange:22,communication:{range:60,delay:3,lossRate:0.1,ttl:15,maxPerTick:4,maxBytes:256,statusInterval:5,statusMaxAge:20,decisionMaxAge:5},resource:{warehouse:[36,50],site:[75,37]},obstacles:[{id:'warehouse',x:9,y:9,w:22,h:20,height:8},{id:'workshop',x:57.5,y:10,w:25,h:18,height:11},{id:'equipment',x:59,y:67.5,w:28,h:21,height:7},{id:'control',x:7.5,y:70.5,w:21,h:15,height:6}],agents:[
 {role:'drone',label:'无人机',count:5,capabilities:['inspect','confirm'],speed:2.8,camera:{enabled:true,mount:[0,1.6,.8],yaw:0,pitch:-8,fov:72,range:60,updateTicks:10,resolution:[320,180]}},
 {role:'vehicle',label:'运输车',count:5,capabilities:['deliver'],speed:1.8,camera:{enabled:true,mount:[0,1.1,.9],yaw:0,pitch:-5,fov:68,range:45,updateTicks:10,resolution:[320,180]}},
 {role:'robot',label:'维修机器人',count:5,capabilities:['repair'],speed:1.8}
],tasks:[
 {id:'inspect',behavior:'detect',name:'巡检异常区域',role:'drone',capability:'inspect',target:[70,28],duration:8,dependsOn:[]},
 {id:'confirm',behavior:'confirm',name:'确认设备异常',role:'drone',capability:'confirm',target:[75,37],duration:7,dependsOn:['inspect']},
 {id:'deliver',behavior:'deliver',name:'运输维修备件',role:'vehicle',capability:'deliver',target:[75,37],duration:9,dependsOn:['confirm']},
 {id:'repair',behavior:'repair',name:'维修设备',role:'robot',capability:'repair',target:[75,37],duration:12,dependsOn:['deliver']},
 {id:'verify',behavior:'verify',name:'复核设备状态',role:'drone',capability:'confirm',target:[75,37],duration:5,dependsOn:['repair']}
]};
function clone(x){return JSON.parse(JSON.stringify(x))}
function validCamera(camera){
 if(!camera||typeof camera!=='object'||Array.isArray(camera)||typeof camera.enabled!=='boolean')return false;
 if(!Array.isArray(camera.mount)||camera.mount.length!==3||camera.mount.some(n=>!Number.isFinite(n)||n<-100||n>100))return false;
 if(!Number.isFinite(camera.yaw)||camera.yaw<-180||camera.yaw>180||!Number.isFinite(camera.pitch)||camera.pitch<-90||camera.pitch>90)return false;
 if(!Number.isFinite(camera.fov)||camera.fov<30||camera.fov>120||!Number.isFinite(camera.range)||camera.range<=0||camera.range>1000)return false;
 if(!Number.isInteger(camera.updateTicks)||camera.updateTicks<1||camera.updateTicks>1000)return false;
 return Array.isArray(camera.resolution)&&camera.resolution.length===2&&camera.resolution.every(Number.isInteger)&&camera.resolution[0]>=160&&camera.resolution[0]<=640&&camera.resolution[1]>=90&&camera.resolution[1]<=360;
}
function normalizeCamera(camera){return camera===undefined?undefined:{enabled:camera.enabled,mount:camera.mount.slice(),yaw:camera.yaw,pitch:camera.pitch,fov:camera.fov,range:camera.range,updateTicks:camera.updateTicks,resolution:camera.resolution.slice()}}
const FIXED_SENSOR_SCENE=clone(SCENE);FIXED_SENSOR_SCENE.id='industrial-park-fixed-sensor-v1';FIXED_SENSOR_SCENE.name='园区固定传感器演示';FIXED_SENSOR_SCENE.fixedSensors=[{id:'sensor-1',name:'设备区固定传感器',x:70,y:42,height:3,range:25,interval:10}];
const PARALLEL_SCENE=clone(SCENE);PARALLEL_SCENE.id='industrial-park-parallel-v1';PARALLEL_SCENE.name='工业园区并行巡检';PARALLEL_SCENE.tasks.splice(1,0,{id:'survey',behavior:'survey',name:'巡检第二片区域',role:'drone',capability:'inspect',target:[77,58],duration:8,dependsOn:[]});PARALLEL_SCENE.tasks.find(t=>t.behavior==='confirm').dependsOn=['inspect','survey'];
const DEADLINE_SCENE=clone(PARALLEL_SCENE);DEADLINE_SCENE.id='industrial-park-priority-v1';DEADLINE_SCENE.name='工业园区限时巡检';DEADLINE_SCENE.agents.find(a=>Sensors.isAir(a)).count=1;Object.assign(DEADLINE_SCENE.tasks.find(t=>t.id==='inspect'),{priority:1,deadline:45});Object.assign(DEADLINE_SCENE.tasks.find(t=>t.id==='survey'),{priority:10,deadline:30});
// Lunar prototype reuses the task/resource engine with ground rovers and an abstract long-delay link.
const LUNAR_SCENE={id:'lunar-base-v1',name:'月球基地抽象原型',sensorRange:25,communication:{range:50,delay:12,lossRate:.1,ttl:40,maxPerTick:4,maxBytes:256,statusInterval:10,statusMaxAge:60,decisionMaxAge:40},resource:{warehouse:[30,50],site:[75,40]},obstacles:[{id:'habitat',x:8,y:6,w:21,h:10,height:6},{id:'ridge',x:43,y:20,w:8,h:25,height:4},{id:'crater',x:46,y:65,w:9,h:14,height:3},{id:'power',x:65,y:70,w:21,h:11,height:5}],agents:[
 {role:'rover',label:'勘察车',count:4,capabilities:['inspect','confirm'],speed:1.5,camera:{enabled:true,mount:[0,1.4,.9],yaw:0,pitch:-6,fov:70,range:50,updateTicks:10,resolution:[320,180]}},
 {role:'vehicle',label:'物资车',count:4,capabilities:['deliver'],speed:1.5,camera:{enabled:true,mount:[0,1.2,.8],yaw:0,pitch:-5,fov:68,range:42,updateTicks:10,resolution:[320,180]}},
 {role:'robot',label:'作业机器人',count:4,capabilities:['repair'],speed:1.4}
],tasks:[
 {id:'inspect',behavior:'detect',name:'勘察基地供能设施',role:'rover',capability:'inspect',target:[70,30],duration:8,dependsOn:[]},
 {id:'survey',behavior:'survey',name:'勘察第二作业区',role:'rover',capability:'inspect',target:[80,55],duration:8,dependsOn:[]},
 {id:'confirm',behavior:'confirm',name:'确认供能设施故障',role:'rover',capability:'confirm',target:[75,40],duration:7,dependsOn:['inspect','survey']},
 {id:'deliver',behavior:'deliver',name:'运送维修组件',role:'vehicle',capability:'deliver',target:[75,40],duration:9,dependsOn:['confirm']},
 {id:'repair',behavior:'repair',name:'修复供能设施',role:'robot',capability:'repair',target:[75,40],duration:12,dependsOn:['deliver']},
 {id:'verify',behavior:'verify',name:'复核供能设施',role:'rover',capability:'confirm',target:[75,40],duration:5,dependsOn:['repair']}
]};
const LUNAR_TERRAIN_SCENE=clone(LUNAR_SCENE);LUNAR_TERRAIN_SCENE.id='lunar-terrain-v1';LUNAR_TERRAIN_SCENE.name='月球基地地表通行原型';LUNAR_TERRAIN_SCENE.terrain=[{id:'soft-regolith',name:'松软月壤',x:32,y:42,w:28,h:20,speedFactor:.55,energyFactor:1.8},{id:'rough-ground',name:'碎石地带',x:56,y:16,w:30,h:20,speedFactor:.7,energyFactor:1.4}];
// Sampling is recorded as an event; physical storage and transport are not simulated.
const LUNAR_SAMPLING_SCENE=clone(LUNAR_TERRAIN_SCENE);LUNAR_SAMPLING_SCENE.id='lunar-sampling-v1';LUNAR_SAMPLING_SCENE.name='月球基地勘察采样原型';LUNAR_SAMPLING_SCENE.agents.find(a=>a.role==='rover').capabilities.push('sample');LUNAR_SAMPLING_SCENE.tasks.splice(2,0,{id:'sample',behavior:'sample',name:'采集月壤样本',role:'rover',capability:'sample',target:[80,55],duration:8,dependsOn:['survey']});LUNAR_SAMPLING_SCENE.tasks.find(t=>t.id==='confirm').dependsOn=['inspect','sample'];
// Reference-aligned outpost is a separate version: old task layouts and archives stay stable.
const LUNAR_OUTPOST_SCENE=clone(LUNAR_SAMPLING_SCENE);LUNAR_OUTPOST_SCENE.id='lunar-outpost-v1';LUNAR_OUTPOST_SCENE.name='月面基地设施协作';
LUNAR_OUTPOST_SCENE.resource={warehouse:[20,74],site:[60,52]};
LUNAR_OUTPOST_SCENE.obstacles=[
 {id:'habitat',x:46,y:27,w:18,h:18,height:9},
 {id:'hangar',x:29,y:34,w:14,h:12,height:7},
 {id:'warehouse',x:16,y:50,w:9,h:12,height:6},
 {id:'greenhouse',x:66,y:29,w:23,h:9,height:5},
 {id:'power',x:63,y:56,w:28,h:16,height:2.8},
 {id:'generator',x:51,y:56,w:6,h:7,height:3},
 {id:'comms',x:27,y:23,w:5,h:5,height:8}
];
LUNAR_OUTPOST_SCENE.terrain=[{id:'soft-regolith',name:'松软月壤',x:68,y:40,w:25,h:13,speedFactor:.55,energyFactor:1.8},{id:'rough-ground',name:'碎石地带',x:35,y:76,w:24,h:14,speedFactor:.7,energyFactor:1.4}];
for(const t of LUNAR_OUTPOST_SCENE.tasks)t.target=t.id==='survey'?[85,45]:t.id==='sample'?[90,46]:[60,52];
// An optional heightfield scenario keeps all older layouts and archives stable.
const LUNAR_HEIGHTFIELD_SCENE=clone(LUNAR_OUTPOST_SCENE);LUNAR_HEIGHTFIELD_SCENE.id='lunar-heightfield-v1';LUNAR_HEIGHTFIELD_SCENE.name='月面基地高度地形';
LUNAR_HEIGHTFIELD_SCENE.heightfield={rows:13,cols:13,maxSlopeDegrees:20,heights:Array.from({length:169},(_,i)=>{const x=i%13*100/12,y=Math.floor(i/13)*100/12;return Math.round((.025*x+7*Math.exp(-((x-83)**2+(y-87)**2)/150))*1000)/1000})};
LUNAR_HEIGHTFIELD_SCENE.navigation='energy';
const LUNAR_THERMAL_SCENE=clone(LUNAR_HEIGHTFIELD_SCENE);LUNAR_THERMAL_SCENE.id='lunar-thermal-v1';LUNAR_THERMAL_SCENE.name='月面基地热控约束';
for(const a of LUNAR_THERMAL_SCENE.agents)a.thermal={ambientC:-20,initialC:15,limitC:55,resumeC:30,coolingCPerTick:1.2,heatCPerEnergy:30};
// Abstract shore scenario: shared survey, transport and repair semantics; no maritime physics.
const LUNAR_MATERIALS_SCENE=clone(LUNAR_THERMAL_SCENE);LUNAR_MATERIALS_SCENE.id='lunar-materials-v1';LUNAR_MATERIALS_SCENE.name='月面基地耗材约束';LUNAR_MATERIALS_SCENE.materials=[{id:'sample-case',name:'采样容器',quantity:1},{id:'repair-kit',name:'维修耗材',quantity:2}];
LUNAR_MATERIALS_SCENE.tasks.find(t=>t.behavior==='sample').materialCost=[{id:'sample-case',amount:1}];LUNAR_MATERIALS_SCENE.tasks.find(t=>t.behavior==='repair').materialCost=[{id:'repair-kit',amount:2}];
const LUNAR_RELAY_SCENE=clone(LUNAR_MATERIALS_SCENE);LUNAR_RELAY_SCENE.id='lunar-relay-v1';LUNAR_RELAY_SCENE.name='月面基地中继部署';LUNAR_RELAY_SCENE.materials.push({id:'relay-kit',name:'中继部署套件',quantity:2});LUNAR_RELAY_SCENE.agents.push({role:'relay',label:'中继车',count:3,mobility:'ground',capabilities:['relay'],speed:1.4,deployableRelay:true,communicationRange:50});LUNAR_RELAY_SCENE.tasks.unshift({id:'deploy-west',behavior:'deploy',name:'部署西侧通信中继',role:'relay',capability:'relay',target:[40,24],duration:8,dependsOn:[],materialCost:[{id:'relay-kit',amount:1}]},{id:'deploy-east',behavior:'deploy',name:'部署东侧通信中继',role:'relay',capability:'relay',target:[76,46],duration:8,dependsOn:[],materialCost:[{id:'relay-kit',amount:1}]});LUNAR_RELAY_SCENE.tasks.find(t=>t.id==='inspect').dependsOn=['deploy-west'];LUNAR_RELAY_SCENE.tasks.find(t=>t.id==='survey').dependsOn=['deploy-east'];
const LUNAR_CONSTRUCTION_SCENE=clone(LUNAR_RELAY_SCENE);LUNAR_CONSTRUCTION_SCENE.id='lunar-construction-v1';LUNAR_CONSTRUCTION_SCENE.name='月面基地建设';LUNAR_CONSTRUCTION_SCENE.constructionSites=[{id:'greenhouse',name:'月面温室',obstacleId:'greenhouse'},{id:'generator',name:'供能设施',obstacleId:'generator'}];LUNAR_CONSTRUCTION_SCENE.materials.push({id:'construction-kit',name:'设施建造材料',quantity:2});LUNAR_CONSTRUCTION_SCENE.agents.find(a=>a.role==='robot').capabilities.push('build');LUNAR_CONSTRUCTION_SCENE.tasks.push({id:'build-greenhouse',name:'建设月面温室',behavior:'build',buildSite:'greenhouse',role:'robot',capability:'build',target:[78,42],duration:14,dependsOn:['sample'],materialCost:[{id:'construction-kit',amount:1}]},{id:'build-generator',name:'建设供能设施',behavior:'build',buildSite:'generator',role:'robot',capability:'build',target:[60,60],duration:12,dependsOn:['deliver'],materialCost:[{id:'construction-kit',amount:1}]});LUNAR_CONSTRUCTION_SCENE.tasks.find(t=>t.id==='repair').dependsOn=['deliver','build-generator'];

const LUNAR_RESCUE_SCENE=clone(LUNAR_CONSTRUCTION_SCENE);LUNAR_RESCUE_SCENE.id='lunar-rescue-v1';LUNAR_RESCUE_SCENE.name='月面设备协同救援';for(const a of LUNAR_RESCUE_SCENE.agents)if(!Sensors.isAir(a))a.recoverableFault=true;const rescueRobots=LUNAR_RESCUE_SCENE.agents.find(a=>a.role==='robot');rescueRobots.count=5;rescueRobots.capabilities.push('rescue');rescueRobots.rescue={workTicks:6};LUNAR_RESCUE_SCENE.agents.find(a=>a.role==='relay').count=2;

const LUNAR_POWER_SCENE=clone(LUNAR_RESCUE_SCENE);LUNAR_POWER_SCENE.id='lunar-power-v1';LUNAR_POWER_SCENE.name='月面基础运行耗电';for(const a of LUNAR_POWER_SCENE.agents)a.operatingEnergyPerTick=a.role==='relay'?.4:.01;

const SHORE_SCENE={id:'shore-coordination-v1',name:'海岸协同演练原型',sensorRange:24,communication:{range:55,delay:6,lossRate:.1,ttl:24,maxPerTick:4,maxBytes:256,statusInterval:6,statusMaxAge:30,decisionMaxAge:12},resource:{warehouse:[25,50],site:[78,48]},obstacles:[{id:'reef',x:38,y:10,w:10,h:22,height:3},{id:'coastal-debris',x:58,y:66,w:15,h:12,height:4},{id:'shelter',x:80,y:12,w:13,h:13,height:5}],terrain:[{id:'shore-crossing',name:'浅滩通行区',x:35,y:0,w:20,h:100,speedFactor:.6,energyFactor:1.6}],agents:[
 {role:'drone',label:'侦察无人机',count:4,capabilities:['inspect','confirm'],speed:2.8,camera:{enabled:true,mount:[0,1.6,.8],yaw:0,pitch:-8,fov:72,range:60,updateTicks:10,resolution:[320,180]}},
 {role:'vehicle',label:'两栖运输车',count:4,capabilities:['deliver'],speed:1.8,camera:{enabled:true,mount:[0,1.1,.9],yaw:0,pitch:-5,fov:68,range:45,updateTicks:10,resolution:[320,180]}},
 {role:'robot',label:'救援作业机器人',count:4,capabilities:['repair'],speed:1.8}
],tasks:[
 {id:'inspect',behavior:'detect',name:'侦察岸上通信设施',role:'drone',capability:'inspect',target:[72,38],duration:8,dependsOn:[]},
 {id:'survey',behavior:'survey',name:'侦察岸线通行区域',role:'drone',capability:'inspect',target:[75,62],duration:8,dependsOn:[]},
 {id:'confirm',behavior:'confirm',name:'确认通信设施受损',role:'drone',capability:'confirm',target:[78,48],duration:7,dependsOn:['inspect','survey']},
 {id:'deliver',behavior:'deliver',name:'运送通信修复物资',role:'vehicle',capability:'deliver',target:[78,48],duration:9,dependsOn:['confirm']},
 {id:'repair',behavior:'repair',name:'恢复现场通信设施',role:'robot',capability:'repair',target:[78,48],duration:12,dependsOn:['deliver']},
 {id:'verify',behavior:'verify',name:'复核设施运行',role:'drone',capability:'confirm',target:[78,48],duration:5,dependsOn:['repair']}
]};
const RISK_SCENE=clone(SCENE);RISK_SCENE.id='industrial-park-risk-v1';RISK_SCENE.name='园区风险区域演示';RISK_SCENE.riskZones=[{id:'restricted-strip',name:'风险通行带',x:35,y:0,w:15,h:100}];
const RISK_DETOUR_SCENE=clone(RISK_SCENE);RISK_DETOUR_SCENE.id='industrial-park-risk-detour-v1';RISK_DETOUR_SCENE.name='园区避险绕行演示';RISK_DETOUR_SCENE.riskZones=[{id:'risk-area',name:'风险作业区',x:40,y:34,w:12,h:32}];RISK_DETOUR_SCENE.riskNavigation='avoid';
const SHORE_SURFACE_SCENE=typeof module!=='undefined'?require('../scenes/shore-surface.json'):/* SHORE_SURFACE_SCENE */ null;
const SHORE_SEA_STATE_SCENE=typeof module!=='undefined'?require('../scenes/shore-sea-state.json'):/* SHORE_SEA_STATE_SCENE */ null;
const SHORE_ECHELONS_SCENE=typeof module!=='undefined'?require('../scenes/shore-echelons.json'):/* SHORE_ECHELONS_SCENE */ null;
const SHORE_RESCUE_SCENE=typeof module!=='undefined'?require('../scenes/shore-rescue.json'):/* SHORE_RESCUE_SCENE */ null;
const INDUSTRIAL_SCENE=typeof module!=='undefined'?require('../scenes/industrial-park-v2.json'):/* INDUSTRIAL_SCENE */ null;
const CONTENTION_SCENE=typeof module!=='undefined'?require('../scenes/industrial-park-contention-v1.json'):/* CONTENTION_SCENE */ null;
function getScene(id=SCENE.id){if(id===CONTENTION_SCENE.id)return clone(CONTENTION_SCENE);if(id===INDUSTRIAL_SCENE.id)return clone(INDUSTRIAL_SCENE);if(id===SHORE_RESCUE_SCENE.id)return clone(SHORE_RESCUE_SCENE);if(id===SHORE_ECHELONS_SCENE.id)return clone(SHORE_ECHELONS_SCENE);if(id===SHORE_SEA_STATE_SCENE.id)return clone(SHORE_SEA_STATE_SCENE);if(id===SHORE_SURFACE_SCENE.id)return clone(SHORE_SURFACE_SCENE);if(id===FIXED_SENSOR_SCENE.id)return clone(FIXED_SENSOR_SCENE);if(id===RISK_DETOUR_SCENE.id)return clone(RISK_DETOUR_SCENE);if(id===RISK_SCENE.id)return clone(RISK_SCENE);if(id===SCENE.id)return clone(SCENE);if(id===PARALLEL_SCENE.id)return clone(PARALLEL_SCENE);if(id===DEADLINE_SCENE.id)return clone(DEADLINE_SCENE);if(id===LUNAR_SCENE.id)return clone(LUNAR_SCENE);if(id===LUNAR_TERRAIN_SCENE.id)return clone(LUNAR_TERRAIN_SCENE);if(id===LUNAR_SAMPLING_SCENE.id)return clone(LUNAR_SAMPLING_SCENE);if(id===LUNAR_RELAY_SCENE.id)return clone(LUNAR_RELAY_SCENE);if(id===LUNAR_RESCUE_SCENE.id)return clone(LUNAR_RESCUE_SCENE);if(id===LUNAR_POWER_SCENE.id)return clone(LUNAR_POWER_SCENE);if(id===LUNAR_CONSTRUCTION_SCENE.id)return clone(LUNAR_CONSTRUCTION_SCENE);if(id===LUNAR_MATERIALS_SCENE.id)return clone(LUNAR_MATERIALS_SCENE);if(id===LUNAR_THERMAL_SCENE.id)return clone(LUNAR_THERMAL_SCENE);if(id===LUNAR_HEIGHTFIELD_SCENE.id)return clone(LUNAR_HEIGHTFIELD_SCENE);if(id===LUNAR_OUTPOST_SCENE.id)return clone(LUNAR_OUTPOST_SCENE);if(id===SHORE_SCENE.id)return clone(SHORE_SCENE);throw Error('unknown scene')}
function validateScene(scene){
 const size=scene?.worldSize??100;
 if((scene?.worldSize!==undefined&&(!Number.isSafeInteger(scene.worldSize)||size<100||size>256))||(size!==100&&(scene?.heightfield!==undefined||scene?.surfaceDomain!==undefined)))throw Error('invalid world size');
 if(scene?.heightfield!==undefined)Elevation.validate(scene.heightfield);
 if(scene?.surfaceDomain!==undefined){Surface.validate(scene.surfaceDomain);if(scene.heightfield!==undefined)throw Error('surface domains require a flat map')}
 const spawnIds=new Set();
 for(const a of scene?.agents||[])if(a.spawns!==undefined){
  if(!Array.isArray(a.spawns)||a.spawns.length!==a.count)throw Error('invalid explicit agent spawns');
  for(const p of a.spawns){if(!p||typeof p.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.id)||['__proto__','constructor','prototype'].includes(p.id)||spawnIds.has(p.id)||![p.x,p.y,p.heading].every(Number.isFinite)||p.x<0||p.x>size||p.y<0||p.y>size||Math.abs(p.heading)>Math.PI*2)throw Error('invalid explicit agent spawn');spawnIds.add(p.id)}
 }
 for(const a of scene?.agents||[]){if(a.spawnArea!==undefined)Surface.spawnArea(a.spawnArea,scene.worldSize??100);if(a.mobility==='water'&&scene.surfaceDomain===undefined)throw Error('water mobility requires surface domain')}
 if(scene?.materials!==undefined)Materials.validate(scene.materials,scene.tasks);else if(scene?.tasks?.some(t=>t.materialCost!==undefined))throw Error('material costs require configured stock');
 if(!scene||typeof scene.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(scene.id)||!Array.isArray(scene.tasks)||!scene.tasks.length||scene.tasks.length>100||!Array.isArray(scene.agents)||!scene.agents.length||scene.agents.length>100)throw Error('scene requires a valid ID, agents and tasks');
 if(typeof scene.name!=='string'||!scene.name||scene.name.length>100)throw Error('invalid scene name');
 if(!Number.isFinite(scene.sensorRange)||scene.sensorRange<=0||scene.sensorRange>10000)throw Error('invalid sensor range');
 const r=scene.resource;if(!r||![r.warehouse,r.site].every(p=>Array.isArray(p)&&p.length===2&&p.every(v=>Number.isFinite(v)&&v>=0&&v<=size)))throw Error('invalid resource locations');
 const c=scene.communication;if(!c||!Number.isFinite(c.range)||c.range<=0||c.range>10000||!Number.isInteger(c.delay)||c.delay<1||c.delay>10000||!Number.isInteger(c.ttl)||c.ttl<1||c.ttl>10000||!Number.isFinite(c.lossRate)||c.lossRate<0||c.lossRate>1||!Number.isInteger(c.maxPerTick)||c.maxPerTick<1||c.maxPerTick>100||!Number.isInteger(c.maxBytes)||c.maxBytes<1||c.maxBytes>4096)throw Error('invalid communication config');
 if(c.lineOfSight!==undefined&&typeof c.lineOfSight!=='boolean')throw Error('invalid communication line of sight');
 if(c.bytesPerTick!==undefined&&(!Number.isInteger(c.bytesPerTick)||c.bytesPerTick<1||c.bytesPerTick>4096))throw Error('invalid communication bandwidth');
 if(['statusInterval','statusMaxAge','decisionMaxAge'].some(k=>c[k]!==undefined&&(!Number.isInteger(c[k])||c[k]<1||c[k]>10000)))throw Error('invalid communication timing');
 for(const a of scene.agents)Relay.spec(a);
 for(const a of scene.agents)Power.spec(a);
 for(const a of scene.agents)if(a.camera!==undefined&&!validCamera(a.camera))throw Error('invalid camera config');
 for(const a of scene.agents)if(a.thermal!==undefined)Thermal.validate(a.thermal,a.workEnergyPerTick??.08);
 if(scene.riskNavigation!==undefined&&!['monitor','avoid'].includes(scene.riskNavigation))throw Error('invalid risk navigation');
 if(scene.navigation!==undefined&&!['distance','time','energy'].includes(scene.navigation))throw Error('invalid navigation policy');
 if(scene.terrain!==undefined&&(!Array.isArray(scene.terrain)||scene.terrain.length>32||scene.terrain.some(z=>!z||typeof z.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(z.id)||typeof z.name!=='string'||!z.name||z.name.length>100||![z.x,z.y,z.w,z.h,z.speedFactor,z.energyFactor].every(Number.isFinite)||z.x<0||z.y<0||z.w<=0||z.h<=0||z.x+z.w>size||z.y+z.h>size||z.speedFactor<.2||z.speedFactor>1||z.energyFactor<1||z.energyFactor>5)||new Set(scene.terrain.map(z=>z.id)).size!==scene.terrain.length))throw Error('invalid terrain zones');
 if(scene.riskZones!==undefined&&(!Array.isArray(scene.riskZones)||scene.riskZones.length>32||scene.riskZones.some(z=>!z||typeof z.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(z.id)||typeof z.name!=='string'||!z.name||z.name.length>100||![z.x,z.y,z.w,z.h].every(Number.isFinite)||z.x<0||z.y<0||z.w<=0||z.h<=0||z.x+z.w>size||z.y+z.h>size)||new Set(scene.riskZones.map(z=>z.id)).size!==scene.riskZones.length))throw Error('invalid risk zones');
 if(scene.fixedSensors!==undefined&&(!Array.isArray(scene.fixedSensors)||scene.fixedSensors.length>32||scene.fixedSensors.some(f=>!f||typeof f.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(f.id)||['__proto__','constructor','prototype'].includes(f.id)||typeof f.name!=='string'||!f.name||f.name.length>100||![f.x,f.y,f.height,f.range].every(Number.isFinite)||f.x<0||f.x>size||f.y<0||f.y>size||f.height<0||f.height>1000||f.range<=0||f.range>10000||!Number.isInteger(f.interval)||f.interval<1||f.interval>10000)||new Set(scene.fixedSensors.map(f=>f.id)).size!==scene.fixedSensors.length))throw Error('invalid fixed sensors');
 if(!Array.isArray(scene.obstacles)||scene.obstacles.length>64||scene.obstacles.some(o=>!o||typeof o.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(o.id)||![o.x,o.y,o.w,o.h,o.height].every(Number.isFinite)||o.w<=0||o.h<=0||o.height<=0||o.height>1000||o.x<0||o.y<0||o.x+o.w>size||o.y+o.h>size))throw Error('invalid obstacles');
 for(const a of scene.agents)if(typeof a.role!=='string'||!/^[A-Za-z0-9_-]{1,48}$/.test(a.role)||typeof a.label!=='string'||!a.label||a.label.length>100||!Number.isInteger(a.count)||a.count<1||a.count>100||!Array.isArray(a.capabilities)||!a.capabilities.length||a.capabilities.length>32||a.capabilities.some(c=>typeof c!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(c))||!Number.isFinite(a.speed)||a.speed<=0||a.speed>100||(a.mobility!==undefined&&!['air','ground','water'].includes(a.mobility))||(a.sensorRange!==undefined&&(!Number.isFinite(a.sensorRange)||a.sensorRange<=0||a.sensorRange>10000))||(a.communicationRange!==undefined&&(!Number.isFinite(a.communicationRange)||a.communicationRange<=0||a.communicationRange>10000))||(a.communicationBytesPerTick!==undefined&&(!Number.isInteger(a.communicationBytesPerTick)||a.communicationBytesPerTick<1||a.communicationBytesPerTick>4096))||['moveEnergyPerUnit','workEnergyPerTick'].some(k=>a[k]!==undefined&&(!Number.isFinite(a[k])||a[k]<.001||a[k]>5)))throw Error('invalid agent type');
 if(scene.agents.reduce((n,a)=>n+a.count,0)>50||new Set(scene.agents.map(a=>a.role)).size!==scene.agents.length||new Set(scene.obstacles.map(o=>o.id)).size!==scene.obstacles.length)throw Error('duplicate types or scene capacity exceeded');
 const ids=new Set();for(const t of scene.tasks){if(typeof t.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(t.id)||['__proto__','constructor','prototype'].includes(t.id)||ids.has(t.id)||typeof t.name!=='string'||!t.name||t.name.length>100||typeof t.role!=='string'||!/^[A-Za-z0-9_-]{1,48}$/.test(t.role)||typeof t.capability!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(t.capability)||!['survey','detect','confirm','deliver','repair','verify','sample','deploy','build'].includes(t.behavior)||!Array.isArray(t.dependsOn)||t.dependsOn.length>100||t.dependsOn.some(x=>typeof x!=='string')||!Array.isArray(t.target)||t.target.length!==2||t.target.some(n=>!Number.isFinite(n)||n<0||n>size)||!Number.isInteger(t.duration)||t.duration<1||t.duration>10000)throw Error('invalid task');ids.add(t.id)}
 for(const t of scene.tasks)if((t.behavior==='sample'&&t.capability!=='sample')||(t.behavior==='deploy'&&(t.capability!=='relay'||!scene.agents.some(a=>a.role===t.role&&a.deployableRelay===true))))throw Error('task requires compatible capability and device configuration');
 for(const t of scene.tasks)if(t.priority!==undefined&&(!Number.isInteger(t.priority)||t.priority<0||t.priority>100)||t.deadline!==undefined&&(!Number.isSafeInteger(t.deadline)||t.deadline<1||t.deadline>10000000))throw Error('invalid task priority or deadline');
 const visiting=new Set(),visited=new Set(),byId=new Map(scene.tasks.map(t=>[t.id,t]));
 function visit(id){if(!byId.has(id))throw Error('missing task dependency: '+id);if(visiting.has(id))throw Error('cyclic task dependency');if(visited.has(id))return;visiting.add(id);for(const dep of byId.get(id).dependsOn)visit(dep);visiting.delete(id);visited.add(id)}
 for(const id of ids)visit(id);Construction.validateProfile(scene);Rescue.validateProfile(scene);if(scene.echelons!==undefined)Echelons.validate(scene.echelons,scene.tasks);return true;
}
// Strip unknown fields so external scene JSON cannot smuggle runtime state or special object keys.
 function normalizeScene(scene){validateScene(scene);const c=scene.communication;return {id:scene.id,name:scene.name,...(scene.worldSize!==undefined?{worldSize:scene.worldSize}:{}),...(scene.echelons!==undefined?{echelons:Echelons.normalize(scene.echelons,scene.tasks)}:{}),sensorRange:scene.sensorRange,...(scene.surfaceDomain!==undefined?{surfaceDomain:Surface.normalize(scene.surfaceDomain)}:{}),...(scene.constructionSites!==undefined?{constructionSites:Construction.normalize(scene.constructionSites)}:{}),...(scene.materials!==undefined?{materials:Materials.normalize(scene.materials)}:{}),...(scene.heightfield!==undefined?{heightfield:Elevation.normalize(scene.heightfield)}:{}),...(scene.navigation!==undefined?{navigation:scene.navigation}:{}),...(scene.riskNavigation!==undefined?{riskNavigation:scene.riskNavigation}:{}),...(scene.riskZones!==undefined?{riskZones:scene.riskZones.map(z=>({id:z.id,name:z.name,x:z.x,y:z.y,w:z.w,h:z.h}))}:{}),...(scene.terrain!==undefined?{terrain:scene.terrain.map(z=>({id:z.id,name:z.name,x:z.x,y:z.y,w:z.w,h:z.h,speedFactor:z.speedFactor,energyFactor:z.energyFactor}))}:{}),...(scene.fixedSensors!==undefined?{fixedSensors:scene.fixedSensors.map(f=>({id:f.id,name:f.name,x:f.x,y:f.y,height:f.height,range:f.range,interval:f.interval}))}:{}),communication:{range:c.range,delay:c.delay,lossRate:c.lossRate,ttl:c.ttl,maxPerTick:c.maxPerTick,maxBytes:c.maxBytes,...(c.lineOfSight!==undefined?{lineOfSight:c.lineOfSight}:{}),...(c.bytesPerTick!==undefined?{bytesPerTick:c.bytesPerTick}:{}),statusInterval:c.statusInterval??5,statusMaxAge:c.statusMaxAge??20,decisionMaxAge:c.decisionMaxAge??5},resource:{warehouse:scene.resource.warehouse.slice(),site:scene.resource.site.slice()},obstacles:scene.obstacles.map(o=>({id:o.id,x:o.x,y:o.y,w:o.w,h:o.h,height:o.height})),agents:scene.agents.map(a=>({...Rescue.fields(a),...(a.spawnArea!==undefined?{spawnArea:Surface.spawnArea(a.spawnArea,scene.worldSize??100)}:{}),...(a.spawns!==undefined?{spawns:a.spawns.map(p=>({id:p.id,x:p.x,y:p.y,heading:p.heading}))}:{}),...Power.fields(a),role:a.role,label:a.label,count:a.count,capabilities:a.capabilities.slice(),speed:a.speed,...(a.mobility!==undefined?{mobility:a.mobility}:{}),...(a.deployableRelay!==undefined?{deployableRelay:a.deployableRelay}:{}),...(a.camera!==undefined?{camera:normalizeCamera(a.camera)}:{}),...(a.sensorRange!==undefined?{sensorRange:a.sensorRange}:{}),...(a.communicationRange!==undefined?{communicationRange:a.communicationRange}:{}),...(a.communicationBytesPerTick!==undefined?{communicationBytesPerTick:a.communicationBytesPerTick}:{}),...(a.moveEnergyPerUnit!==undefined?{moveEnergyPerUnit:a.moveEnergyPerUnit}:{}),...(a.workEnergyPerTick!==undefined?{workEnergyPerTick:a.workEnergyPerTick}:{}),...(a.thermal!==undefined?{thermal:Thermal.normalize(a.thermal,a.workEnergyPerTick??.08)}:{})})),tasks:scene.tasks.map(t=>({id:t.id,behavior:t.behavior,name:t.name,role:t.role,capability:t.capability,target:t.target.slice(),duration:t.duration,dependsOn:t.dependsOn.slice(),...(t.buildSite!==undefined?{buildSite:t.buildSite}:{}),...(t.materialCost!==undefined?{materialCost:t.materialCost.map(x=>({id:x.id,amount:x.amount}))}:{}),...(t.priority!==undefined?{priority:t.priority}:{}),...(t.deadline!==undefined?{deadline:t.deadline}:{})}))}}
function withLinkProfile(scene,profile='default'){const result=normalizeScene(scene);if(profile==='long')Object.assign(result.communication,{delay:12,ttl:40,statusInterval:10,statusMaxAge:60,decisionMaxAge:40});else if(profile!=='default')throw Error('unknown link profile');return result}
function rng(seed){let n=seed>>>0;return ()=>{n=(Math.imul(n,1664525)+1013904223)>>>0;return n/4294967296}}
function create(seed=42,policy='nearest',config=SCENE,options={}){
 if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff)throw Error('seed must be an unsigned 32-bit integer');if(!['nearest','battery'].includes(policy))throw Error('unknown policy');if(!['rule','networked','external','networked_external','networked_reported'].includes(options.dispatchMode??'rule'))throw Error('unknown dispatch mode');if(!['kinematic','rapier'].includes(options.physicsMode??'kinematic'))throw Error('unknown physics mode');if(!['auto','agent','primitive'].includes(options.executionMode??'auto'))throw Error('unknown execution mode');validateScene(config);
 const scene=normalizeScene(config),random=rng(seed),agents=[],size=scene.worldSize??100;
 for(const spec of scene.agents)for(let i=0;i<spec.count;i++){let x,y,attempt=0;const spawn=spec.spawns?.[i];const free=()=>Nav.free(x,y,scene.obstacles,Nav.RADIUS,size)&&Nav.free(x,y,Surface.masks(scene.surfaceDomain,spec.mobility??(spec.role==='drone'?'air':'ground')),Nav.RADIUS,size)&&(Sensors.isAir(spec)||Nav.free(x,y,Elevation.blockedCells(scene.heightfield),Nav.RADIUS,size))&&!agents.some(a=>Sensors.isAir(a)===Sensors.isAir(spec)&&Math.hypot(a.x-x,a.y-y)<2);
 if(spawn){x=spawn.x;y=spawn.y;if(!free())throw Error('invalid explicit spawn position: '+spawn.id)}else{do{x=spec.spawnArea?spec.spawnArea.x+Math.floor(random()*Math.ceil(spec.spawnArea.w/2))*2:12+Math.floor(random()*10)*2;y=spec.spawnArea?spec.spawnArea.y+Math.floor(random()*Math.ceil(spec.spawnArea.h/2))*2:20+Math.floor(random()*30)*2;if(++attempt>1000)throw Error('no free spawn position')}while(!free())}const id=spawn?.id??spec.role+'-'+(i+1);if(agents.some(a=>a.id===id))throw Error('duplicate agent IDs');const battery=85+Math.floor(random()*15);agents.push({...Rescue.fields(spec),...Power.fields(spec),...(spec.operatingEnergyPerTick!==undefined?{operatingState:Power.initial()}:{}),...(spec.recoverableFault?{faultGeneration:0}:{}),id,...(spawn?{initialHeading:spawn.heading}:{}),name:spec.label+' '+(i+1),role:spec.role,...(spec.mobility!==undefined?{mobility:spec.mobility}:{}),...(spec.deployableRelay?{deployableRelay:true,relayState:Relay.initial()}:{}),...(spec.camera!==undefined?{camera:normalizeCamera(spec.camera)}:{}),...(spec.sensorRange!==undefined?{sensorRange:spec.sensorRange}:{}),...(spec.communicationRange!==undefined?{communicationRange:spec.communicationRange}:{}),...(spec.communicationBytesPerTick!==undefined?{communicationBytesPerTick:spec.communicationBytesPerTick}:{}),...(spec.moveEnergyPerUnit!==undefined?{moveEnergyPerUnit:spec.moveEnergyPerUnit}:{}),...(spec.workEnergyPerTick!==undefined?{workEnergyPerTick:spec.workEnergyPerTick}:{}),...(spec.thermal?{thermal:spec.thermal,thermalState:Thermal.initial(spec.thermal)}:{}),capabilities:spec.capabilities.slice(),speed:spec.speed,x,y,battery,initialBattery:battery,status:'idle',disabled:false,work:0,distance:0,deliveryTravel:{emptyDistance:0,loadedDistance:0,emptyTicks:0,loadedTicks:0},route:[],roadblockWaitTicks:0,activity:{task:0,taskWaiting:0,manual:0,chargeWaiting:0,idle:0,unavailable:0}})}
 if(new Set(agents.map(a=>a.id)).size!==agents.length)throw Error('duplicate agent IDs');
 const world={version:9,peerMessageMetricsVersion:1,boundaryMonitoringVersion:1,footprintMonitoringVersion:1,riskMonitoringVersion:2,riskZones:scene.riskZones||[],recoveryEventsVersion:1,terrainRouteAssessmentsVersion:1,roadblocks:[],sceneId:scene.id,...(scene.worldSize!==undefined?{worldSize:scene.worldSize}:{}),seed,policy,physicsMode:options.physicsMode??'kinematic',collisionContacts:0,dispatchMode:options.dispatchMode??'rule',executionMode:options.executionMode??'auto',tick:0,sensorRange:scene.sensorRange,obstacles:scene.obstacles,...(scene.surfaceDomain?{surfaceDomain:scene.surfaceDomain}:{}),...(scene.heightfield?{heightfield:scene.heightfield}:{}),...(scene.riskNavigation!==undefined?{riskNavigation:scene.riskNavigation}:{}),...(scene.navigation!==undefined?{navigation:scene.navigation}:{}),...(scene.terrain!==undefined?{terrain:scene.terrain}:{}),...(scene.materials?{materials:Materials.initial(scene.materials)}:{}),...(scene.constructionSites?{construction:Construction.initial(scene.constructionSites)}:{}),chargingStation:scene.resource.warehouse.slice(),agents,tasks:scene.tasks.map(t=>({...t,status:'pending',assignee:null})),events:[],faults:0,replans:0,done:false,failed:false,perceptions:{},actions:[],decisions:[],asset:{condition:'fault',diagnosis:'unknown'},part:{location:'warehouse',position:scene.resource.warehouse,carrierId:null,reservedBy:null,site:scene.resource.site},communication:{config:scene.communication,outages:[],dispatchQueue:[],dispatchAvoid:{},nextDispatchId:1,nextId:1,queue:[],inboxes:Object.fromEntries(agents.map(a=>[a.id,[]])),sentTick:-1,sentBy:{}}};if(scene.fixedSensors?.length){world.fixedSensors=scene.fixedSensors;world.fixedSensorState={nextId:1,queue:[],reports:{},sent:0,delivered:0,failed:0}}if(world.dispatchMode==='networked_reported'){world.communication.reporting={interval:world.communication.config.statusInterval,maxAge:world.communication.config.statusMaxAge,nextId:1,queue:[],reports:{},sent:0,delivered:0,failed:0};scheduleCoordinatorReports(world)}refreshPerceptions(world);return world;
}
const coordinatorContexts=new WeakMap();
function withCoordinator(s,coordinatorId,requestId,operation){
 if(coordinatorId===undefined)return operation();if(typeof coordinatorId!=='string'||!/^[A-Za-z0-9_-]{1,40}$/.test(coordinatorId)||typeof operation!=='function')throw Error('invalid coordinator context');const prior=coordinatorContexts.get(s);coordinatorContexts.set(s,{coordinatorId,requestId});try{return operation()}finally{if(prior)coordinatorContexts.set(s,prior);else coordinatorContexts.delete(s)}
}
function attributed(s,record){const context=coordinatorContexts.get(s);return context&&record.requestId===context.requestId?{...record,coordinatorId:context.coordinatorId}:record}
function thermalChange(s,a,result){
 if(!a.thermal)return;if(result.state!==a.thermalState)setAgentExecution(s,a,{thermalState:result.state});
 if(result.effects?.length){let records=thermalQueues.get(s);if(!records){records=[];thermalQueues.set(s,records)}for(const effect of result.effects)records.push(Thermal.event(a.name,a.id,effect))}
}
function thermalWork(s,a){if(!a.thermal)return true;const result=Thermal.guardWork(a.thermal,a.thermalState,Math.min(a.battery,a.workEnergyPerTick??.08));thermalChange(s,a,result);return result.allowed}
function thermalSpent(s,a,energy){if(a.thermal)thermalChange(s,a,Thermal.spend(a.thermal,a.thermalState,energy))}
function operatingEnergy(s){
 if(!s.agents.some(a=>a.operatingEnergyPerTick!==undefined))return;
 const control=worldControls.get(s),execution=worldExecutions.get(s)?.store,environment=worldEnvironments.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,resources=worldResources.get(s),ledger=worldLedgers.get(s);
 if(control?.operating&&execution&&environment&&tasks&&actions&&resources&&ledger){control.operating(s.tick,execution,environment,tasks,actions,resources,ledger);return}
 let depleted;if(execution?.operatingTick)depleted=execution.operatingTick(s.tick);else{depleted=[];for(const a of s.agents){const result=Power.advance(a,s.tick);if(!result)continue;setAgentMotion(s,a,{battery:result.battery});setAgentExecution(s,a,{operatingState:result.operatingState});if(result.depleted)depleted.push(a.id)}}
 for(const id of depleted){const a=s.agents.find(a=>a.id===id),task=s.tasks.find(t=>t.status==='active'&&t.assignee===id);
  for(const action of s.actions.filter(x=>x.agentId===id&&['pending','accepted'].includes(x.status)))actionStatus(s,action,action.status==='pending'?'rejected':'failed','energy_depleted');
  if(task)releaseTaskResource(s,task,a);clearRoadblockWait(s,a,'cancelled');if(task){requeueTask(s,task);incrementWorldCounter(s,'replans')}setAgentExecution(s,a,{disabled:true,status:'fault',route:[],work:0,taskNeedsRoute:null});
  log(s,`${a.name} 基础运行耗电后电量耗尽${task?'，任务重新分配':''}`,'warning',{kind:'energy_depleted',agentId:id,source:'operating',...(task?{taskId:task.id}:{})});
 }
}
function finishThermals(s){
 const store=worldExecutions.get(s)?.store;let records=thermalQueues.get(s)||[];thermalQueues.delete(s);
 if(store?.finishThermals)records=records.concat(store.finishThermals(s.tick));
 else for(const a of s.agents)if(a.thermal){const result=Thermal.finish(a.thermal,a.thermalState,s.tick);if(result.state!==a.thermalState)setAgentExecution(s,a,{thermalState:result.state});for(const effect of result.effects)records.push(Thermal.event(a.name,a.id,effect))}
 const order=new Map(s.agents.map((a,i)=>[a.id,i]));records.sort((a,b)=>order.get(a.agentId)-order.get(b.agentId)||(a.kind==='thermal_protection_entered'?0:1)-(b.kind==='thermal_protection_entered'?0:1));
 for(const record of records){const{message,type,...detail}=record;log(s,message,type,detail)}
}
function log(s,message,type='info',detail={}){detail=attributed(s,detail);const ledger=worldLedgers.get(s);if(ledger)ledger.append({message,type,...detail});else s.events.push({seq:s.events.length+1,tick:s.tick,message,type,...detail});const control=worldControls.get(s);if(control)control.observe(s.events.length)}
function ready(s,t){return t.status==='pending'&&t.dependsOn.every(id=>s.tasks.some(d=>d.id===id&&d.status==='done'))}
// Only summaries explicitly available to the dispatcher form its decision input.
function orderedReady(s){return s.tasks.filter(t=>ready(s,t)).sort((a,b)=>(b.priority??0)-(a.priority??0)||(a.deadline??Infinity)-(b.deadline??Infinity))}
// Cached routes are immutable inside the cache; callers receive their own copy.
const groundRouteCaches=new WeakMap();
function worldObstacles(s){return (s.roadblocks?.length?s.obstacles.concat(s.roadblocks):s.obstacles)}
// Risk rectangles guide ground routes only; they are not physical colliders.
function planningObstacles(s,physical=worldObstacles(s),a=null){const blocks=physical.concat(Elevation.blockedCells(s.heightfield),Surface.masks(s.surfaceDomain,a?.mobility??(a?.role==='drone'?'air':'ground')));return s.riskNavigation==='avoid'?blocks.concat((s.riskZones||[]).map(z=>({x:z.x,y:z.y,w:z.w,h:z.h}))):blocks}
function groundRoute(s,start,target,physical=worldObstacles(s),a=null){const obstacles=planningObstacles(s,physical,a);if((s.navigation??'distance')==='distance'||(!s.terrain?.length&&!Elevation.hasCosts(s.heightfield)))return planNavigation(s,start,target,obstacles);const terrain=effectiveTerrain(s);let cache=groundRouteCaches.get(s);if(!cache){cache=new Map();groundRouteCaches.set(s,cache)}const key=JSON.stringify([start,target,s.navigation,terrain,obstacles,s.heightfield]);if(!cache.has(key)){if(cache.size>=4096)cache.clear();cache.set(key,planNavigation(s,start,target,obstacles,terrain,s.navigation))}const path=cache.get(key);return path?path.map(p=>p.slice()):null}
function surfaceRoute(s,a,start,target,reach=0,physical=worldObstacles(s),zones=effectiveTerrain(s)){
 if(Sensors.isAir(a))return [target.slice()];
 if(!s.surfaceDomain)return groundRoute(s,start,target,physical,a);
 const obstacles=planningObstacles(s,physical,a),metric=s.navigation??'distance',direct=planNavigation(s,start,target,obstacles,zones,metric);
 if(direct||!reach||Nav.free(...target,Surface.masks(s.surfaceDomain,a.mobility??'ground'),Nav.RADIUS,s.worldSize??100))return direct;
 let best=null,bestCost=Infinity;for(const point of Surface.approaches(target,reach)){
  if(!Nav.free(...point,obstacles,Nav.RADIUS,s.worldSize??100)||!Nav.clearSegment(point,target,physical,0,s.worldSize??100))continue;
  const path=planNavigation(s,start,point,obstacles,zones,metric);if(!path)continue;let cost=0,previous=start;for(const p of path){cost+=Nav.segmentCost(previous,p,zones,metric);previous=p}if(cost<bestCost){bestCost=cost;best=path}
 }return best;
}
function routeBetween(s,a,target,reach=0){
 if(a.flightZ!==undefined){
  const from=Sensors.position(a,s.heightfield),to={x:target[0],y:target[1],z:from.z};
  return Flight.horizontalRoute(s,from,to)?.map(({x,y})=>[x,y])??null;
 }
 return s.surfaceDomain?surfaceRoute(s,a,[a.x,a.y],target,reach):Sensors.isAir(a)?[target.slice()]:groundRoute(s,[a.x,a.y],target,worldObstacles(s),a)}
function effectiveTerrain(s){const store=worldEnvironments.get(s);if(store)return store.effectiveTerrain();return (s.terrain||[]).map(z=>{const effect=(s.terrainEffects||[]).find(e=>e.zoneId===z.id);return effect?{...z,speedFactor:z.speedFactor*effect.speedFactor,energyFactor:z.energyFactor*effect.energyFactor}:z})}
// The authorized estimate uses the published static map, not hidden live disturbances.
function routeEnergyCost(s,a,start,route,terrain){if(!route)return null;
 let previous=start,cost=0,time=0;for(const point of route){cost+=Nav.segmentCost(previous,point,terrain,'energy',Sensors.isAir(a)?null:s.heightfield)*(a.moveEnergyPerUnit??.045);if(a.operatingEnergyPerTick!==undefined)time+=Nav.segmentCost(previous,point,terrain,'time',Sensors.isAir(a)?null:s.heightfield);previous=point}if(a.operatingEnergyPerTick!==undefined)cost+=a.operatingEnergyPerTick*Math.max(0,Math.ceil(time/a.speed-1e-9));return Number.isFinite(cost)?cost:null;
}
function returnEnergyEstimate(s,a){
 if(!s.chargingStation)return null;const terrain=Sensors.isAir(a)?[]:(s.terrain||[]),start=[a.x,a.y];const route=s.surfaceDomain?surfaceRoute(s,a,start,s.chargingStation,2.8,s.obstacles,terrain):Sensors.isAir(a)?[s.chargingStation.slice()]:planNavigation(s,start,s.chargingStation,planningObstacles(s,s.obstacles,a),terrain,s.navigation??'distance');if(!route)return null;
 return routeEnergyCost(s,a,start,route,terrain);
}
function taskPrecondition(s,t){if(t.behavior==='deliver'){if(!['warehouse','ground'].includes(s.part.location)||s.part.reservedBy||s.tasks.some(other=>other.id!==t.id&&other.status!=='done'&&Operations.unloaded(other)))return 'part_unavailable'}if(t.behavior==='repair'){if(s.asset.diagnosis!=='confirmed')return 'anomaly_unconfirmed';if(s.part.location!==(Operations.installed(t)?'consumed':'site')||s.part.reservedBy)return 'part_unavailable'}if(t.behavior==='verify'&&s.asset.condition!=='repaired')return 'repair_required';if(!Materials.available(s.materials,t.materialCost))return 'materials_unavailable';return null}
// A low-energy device can recover only if it can reach the shared charger and serve a ready task.
function chargeRecoveryCandidates(s,tasks){
 if(!s.chargingStation)return [];const terrain=effectiveTerrain(s);return s.agents.filter(a=>{
  if(a.disabled||a.status!=='idle'||a.battery<=0||a.battery>5||!tasks.some(t=>!taskPrecondition(s,t)&&a.capabilities.includes(t.capability)&&(t.behavior!=='deploy'||a.deployableRelay)&&!sampleSlotsFull(s,t,a)&&routeFor(s,a,t)!==null))return false;
  function affordable(route,zones){if((a.operatingEnergyPerTick??0)>=2)return false;const cost=routeEnergyCost(s,a,[a.x,a.y],route,zones);return cost!==null&&a.battery>cost+(a.operatingEnergyPerTick??0)+1e-9}
  const air=Sensors.isAir(a),route=routeBetween(s,a,s.chargingStation,2.8);if(affordable(route,air?[]:terrain))return true;
  // A temporary terrain effect will expire; retain the opportunity to wait for it.
  if(!air&&s.terrainEffects?.length){const baseline=s.terrain||[],future=s.surfaceDomain?surfaceRoute(s,a,[a.x,a.y],s.chargingStation,2.8,worldObstacles(s),baseline):planNavigation(s,[a.x,a.y],s.chargingStation,planningObstacles(s,worldObstacles(s),a),baseline,s.navigation??'distance');return affordable(future,baseline)}return false;
 });
}
function flightRecoveryPossible(s,tasks){
 return s.agents.some(a=>{
  if(a.flightZ===undefined||a.disabled||a.status!=='idle'||Flight.flightState(s,a)==='airborne'||a.battery<=0)return false;
  if(a.battery<=5&&(!Flight.landedAtStation(s,a)||(a.operatingEnergyPerTick??0)>=2))return false;
  if(!tasks.some(t=>a.capabilities.includes(t.capability)&&!taskPrecondition(s,t)))return false;
  const start=Sensors.position(a,s.heightfield);
  return !Flight.planControl(s,a,start,{mode:'takeoff',heightM:Flight.takeoffHeight.default}).reason;
 });
}
function rescueRecoveryPossible(s,tasks){
 for(const target of s.agents){if(!target.recoverableFault||!target.disabled||target.battery<=5||!Rescue.faultAt(s.events,target.id)||!tasks.some(t=>!taskPrecondition(s,t)&&target.capabilities.includes(t.capability)&&!sampleSlotsFull(s,t,target)&&routeFor(s,target,t)!==null))continue;
  for(const helper of s.agents){if(helper.disabled||helper.status!=='idle'||!helper.rescue||helper.battery<=5||helper.id===target.id)continue;const route=routeBetween(s,helper,[target.x,target.y],3.7);if(route){const cost=helper.operatingEnergyPerTick!==undefined&&taskReachable(s,helper,{target:[target.x,target.y]})?0:routeEnergyCost(s,helper,[helper.x,helper.y],route,effectiveTerrain(s));if(cost!==null&&helper.battery>cost+helper.rescue.workTicks*((helper.workEnergyPerTick??.08)+(helper.operatingEnergyPerTick??0))+1e-9)return true}}
 }return false;
}
function routeFor(s,a,t){
 if(Operations.unloaded(t))return routeBetween(s,a,t.target,3.7);
 if(t.behavior==='deliver'){const from=s.part.position;if(!from)return null;const first=routeBetween(s,a,from,3.7);if(first===null)return null;const second=s.surfaceDomain?surfaceRoute(s,a,first.at(-1)??[a.x,a.y],t.target,3.7):Sensors.isAir(a)?[t.target.slice()]:groundRoute(s,from,t.target,worldObstacles(s),a);if(second===null)return null;return first}
 return routeBetween(s,a,t.target,t.behavior?3.7:0);
}
function dispatchObservation(s,t){const target=t.behavior==='deliver'&&s.part.position?s.part.position:t.target;return {tick:s.tick,task:{id:t.id,capability:t.capability,target:target.slice()},candidates:taskPrecondition(s,t)?[]:s.agents.filter(a=>!a.disabled&&a.status==='idle'&&a.battery>5&&a.capabilities.includes(t.capability)&&(t.behavior!=='deploy'||a.deployableRelay)&&!sampleSlotsFull(s,t,a)&&routeFor(s,a,t)!==null).map(a=>({id:a.id,x:a.x,y:a.y,battery:a.battery}))}}
function choose(obs,policy){const candidates=obs.candidates.slice(),distance2=a=>{const dx=a.x-obs.task.target[0],dy=a.y-obs.task.target[1];return dx*dx+dy*dy};candidates.sort((a,b)=>{const diff=policy==='battery'?b.battery-a.battery:distance2(a)-distance2(b);return diff||a.id.localeCompare(b.id,'en')});return candidates[0]?.id||null}
function ownedAssign(s,taskId,agentId){
 const tasks=worldTasks.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 if(typeof tasks?.assign!=='function'||!execution||!environment||!resources||!control||!ledger)return null;
 const result=tasks.assign(taskId,agentId,execution.store,environment,resources,control,ledger,s.tick);
 if(!result||typeof result.ok!=='boolean')throw Error('invalid native assignment result');if(!result.ok)return {ok:false,reason:result.reason};
 const t=s.tasks.find(t=>t.id===taskId),a=s.agents.find(a=>a.id===agentId);if(!t||!a||t.assignmentId!==result.assignmentId)throw Error('invalid native assignment result');
 if(!result.published){if(result.clearedWait)logCancelledWait(s,a,result.clearedWait);log(s,`${a.name} 接受「${t.name}」`,'info',{kind:'task_assigned',taskId:t.id,agentId:a.id,assignmentId:t.assignmentId})}refreshPerceptions(s);return {ok:true};
}
function assign(s,taskId,agentId){
 const native=ownedAssign(s,taskId,agentId);if(native)return native;
 const t=s.tasks.find(x=>x.id===taskId),a=s.agents.find(x=>x.id===agentId),rules=taskRuleProviders.get(s);
 if(rules){const reason=rules.check(s,taskId,agentId);if(reason!==null){if(!['world_finished','unknown_task','unknown_agent','task_not_ready','agent_unavailable','low_battery','missing_capability','part_unavailable','anomaly_unconfirmed','repair_required','materials_unavailable'].includes(reason))throw Error('invalid native task rule result');return {ok:false,reason}}if(!t||!a)throw Error('invalid native task rule acceptance')}
 else{if(s.done)return {ok:false,reason:'world_finished'};if(!t)return {ok:false,reason:'unknown_task'};if(!a)return {ok:false,reason:'unknown_agent'};if(!ready(s,t))return {ok:false,reason:'task_not_ready'};if(a.disabled||a.status!=='idle')return {ok:false,reason:'agent_unavailable'};if(a.battery<=5)return {ok:false,reason:'low_battery'};if(!a.capabilities.includes(t.capability)||t.behavior==='deploy'&&!a.deployableRelay)return {ok:false,reason:'missing_capability'};if(sampleSlotsFull(s,t,a))return {ok:false,reason:'sample_slots_full'};const blocked=taskPrecondition(s,t);if(blocked)return {ok:false,reason:blocked}}
 const route=routeFor(s,a,t);if(route===null)return {ok:false,reason:'unreachable_target'};
 let transition=null;if(rules){const nextId=s.events.length+(a.roadblockWait?2:1);transition=rules.transition(s,t,a,route,nextId);if(!transition||transition.taskId!==t.id||transition.agentId!==a.id||transition.assignmentId!==nextId||transition.taskStatus!=='active'||!['working','assigned'].includes(transition.agentStatus)||!Array.isArray(transition.route)||transition.route.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite))||transition.work!==0||transition.collisionReplans!==0||typeof transition.reservePart!=='boolean'||(transition.reservePart?!['to_pickup','repairing'].includes(transition.phase):transition.phase!==null))throw Error('invalid native task transition')}
 clearRoadblockWait(s,a,'cancelled');if(transition){setAgentExecution(s,a,{route:transition.route});changeTask(s,t,'assign',{agentId:transition.agentId,assignmentId:transition.assignmentId});setAgentExecution(s,a,{status:transition.agentStatus});setAgentExecution(s,a,{work:transition.work});setAgentExecution(s,a,{collisionReplans:transition.collisionReplans});if(!worldResources.has(s)&&transition.reservePart)s.part.reservedBy=transition.taskId}
 else{setAgentExecution(s,a,{route:s.executionMode==='primitive'?[]:route});changeTask(s,t,'assign',{agentId:a.id,assignmentId:s.events.length+1});setAgentExecution(s,a,{status:s.executionMode==='auto'?'working':'assigned'});setAgentExecution(s,a,{work:0});setAgentExecution(s,a,{collisionReplans:0});if(!worldResources.has(s)&&(t.behavior==='deliver'||t.behavior==='repair'))s.part.reservedBy=t.id}
 const resources=worldResources.get(s);if(resources)resources.command('assign',t,a,s.tick);else if(t.materialCost)s.materials=Materials.reserve(s.materials,t,a.id,t.assignmentId);
 log(s,`${a.name} 接受「${t.name}」`,'info',{kind:'task_assigned',taskId:t.id,agentId:a.id,assignmentId:t.assignmentId});refreshPerceptions(s);return {ok:true};
}
// Coordinator sees only ready work and authorized dispatch summaries, never the global snapshot.
function reportedDispatchObservation(s,t){const target=t.behavior==='deliver'&&s.part.position?s.part.position:t.target,reporting=s.communication.reporting;const candidates=taskPrecondition(s,t)?[]:Object.values(reporting.reports).filter(r=>s.tick-r.capturedTick<=reporting.maxAge&&r.status==='idle'&&r.battery>5&&r.capabilities.includes(t.capability)).map(r=>({id:r.id,x:r.x,y:r.y,battery:r.battery,reportedTick:r.capturedTick,receivedTick:r.receivedTick,age:s.tick-r.capturedTick}));return {tick:s.tick,task:{id:t.id,capability:t.capability,target:target.slice()},candidates}}
// A queued command reserves a device for dispatch planning, but does not prevent its own actions.
function dispatchCandidates(s,task){const obs=s.dispatchMode==='networked_reported'?reportedDispatchObservation(s,task):dispatchObservation(s,task);if(['networked','networked_external','networked_reported'].includes(s.dispatchMode)){const reserved=new Set(s.communication.dispatchQueue.map(p=>p.agentId));obs.candidates=obs.candidates.filter(a=>!reserved.has(a.id))}return obs}
function taskBlockedSince(s,a,t){const w=a?.roadblockWait;if(!w||!t)return null;if(w.owner.kind==='task')return w.owner.taskId===t.id&&w.owner.assignmentId===t.assignmentId?w.startedTick:null;const action=s.actions.find(x=>x.agentId===a.id&&x.requestId===w.owner.requestId&&x.status==='accepted');return action?.resumeTaskId===t.id?w.startedTick:null}
function reportedActiveStatus(s,t){const r=s.communication.reporting?.reports[t.assignee],match=r?.activeAssignment;if(!match||match.taskId!==t.id||match.assignmentId!==t.assignmentId)return null;const age=s.tick-r.capturedTick;return {status:r.status,routeBlockedSince:r.routeBlockedSince??null,capturedTick:r.capturedTick,receivedTick:r.receivedTick,age,fresh:age<=s.communication.reporting.maxAge}}
function coordinatorObservation(s){const native=coordinatorObservationComponents(s);if(native?.control.coordinatorObservationVersion===1&&native.control.coordinatorObservationsBound())return native.control.coordinatorObservation(s.tick,...native.args);const reported=s.dispatchMode==='networked_reported',networked=['networked_external','networked_reported'].includes(s.dispatchMode),reporting=s.communication.reporting;return clone({version:1,...((s.worldSize??100)!==100?{worldSize:s.worldSize}:{}),tick:s.tick,done:s.done,failed:s.failed,tasks:orderedReady(s).filter(t=>!(networked&&s.communication.dispatchQueue.some(p=>p.actor==='external'&&p.taskId===t.id))).map(t=>{const obs=dispatchCandidates(s,t);return {...obs.task,name:t.name,behavior:t.behavior,duration:t.duration,priority:t.priority??0,...(t.deadline!==undefined?{deadline:t.deadline}:{}),candidates:obs.candidates.map(c=>{const spec=s.agents.find(a=>a.id===c.id);return spec&&Number.isFinite(spec.speed)?{...c,speed:spec.speed}:c})}}),active:s.tasks.filter(t=>t.status==='active').map(t=>({id:t.id,name:t.name,assignee:t.assignee,assignmentId:t.assignmentId,...(reported?{statusReport:reportedActiveStatus(s,t)}:{})})),decisions:s.decisions.filter(d=>d.actor==='external'),revocations:s.revocations||[],proposals:s.proposals||[],evidence:(s.evidenceReports||[]).filter(r=>r.status==='delivered').map(r=>({id:r.id,agentId:r.agentId,role:r.role,canSurvey:r.canSurvey,scanRequestId:r.scanRequestId,result:r.result,receivedTick:r.appliedTick})),sampleReports:(s.sampleReports||[]).filter(r=>r.status==='delivered').map(r=>({id:r.id,agentId:r.agentId,taskId:r.taskId,position:r.position,collectedTick:r.collectedTick,receivedTick:r.appliedTick,surveyRoles:[...new Set(s.agents.filter(a=>a.capabilities.includes('inspect')).map(a=>a.role))]})),fixedSensorReports:Object.values(s.fixedSensorState?.reports||{}).map(r=>({...clone(r),surveyRoles:[...new Set(s.agents.filter(a=>a.capabilities.includes('inspect')).map(a=>a.role))]})),knownTasks:s.tasks.map(t=>({id:t.id,name:t.name,status:t.status})),...(reported?{reporting:{interval:reporting.interval,maxAge:reporting.maxAge,known:Object.keys(reporting.reports).length,fresh:Object.values(reporting.reports).filter(r=>s.tick-r.capturedTick<=reporting.maxAge).length,total:s.agents.length,sent:reporting.sent,delivered:reporting.delivered,failed:reporting.failed}}:{})});}
// A proposal can introduce a bounded survey task, not arbitrary executable behavior.
function normalizeSurveyTask(t,worldSize=100){
 if(!t||typeof t.id!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(t.id)||['__proto__','constructor','prototype'].includes(t.id)||typeof t.name!=='string'||!t.name.trim()||t.name.length>100||typeof t.role!=='string'||!/^[A-Za-z0-9_-]{1,48}$/.test(t.role)||!Array.isArray(t.target)||t.target.length!==2||t.target.some(n=>!Number.isFinite(n)||n<0||n>worldSize)||!Number.isInteger(t.duration)||t.duration<1||t.duration>1000||!Array.isArray(t.dependsOn)||t.dependsOn.length>100||t.dependsOn.some(x=>typeof x!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(x))||new Set(t.dependsOn).size!==t.dependsOn.length||(t.behavior!==undefined&&t.behavior!=='survey')||(t.capability!==undefined&&t.capability!=='inspect')||(t.priority!==undefined&&(!Number.isInteger(t.priority)||t.priority<0||t.priority>100))||(t.deadline!==undefined&&(!Number.isSafeInteger(t.deadline)||t.deadline<1||t.deadline>10000000)))throw Error('invalid_task_proposal');
 return {id:t.id,behavior:'survey',name:t.name,role:t.role,capability:'inspect',target:t.target.slice(),duration:t.duration,dependsOn:t.dependsOn.slice(),...(t.priority!==undefined?{priority:t.priority}:{}),...(t.deadline!==undefined?{deadline:t.deadline}:{})};
}
function proposeSurvey(s,input){
 return requestMutation(s,()=>proposeSurveyImpl(s,input));
}
function finishProposal(s,p){
 const task=p.task,detail={requestId:p.requestId,taskId:task.id,...(p.evidenceId!==undefined?{evidenceId:p.evidenceId}:{}),...(p.sensorEvidenceId!==undefined?{sensorEvidenceId:p.sensorEvidenceId}:{}),...(p.sampleReportId!==undefined?{sampleReportId:p.sampleReportId}:{})};
 if(p.reason)log(s,'临时勘察任务提案被拒绝','warning',{kind:'proposal_rejected',...detail,reason:p.reason});else{appendTask(s,{...task,status:'pending',assignee:null});log(s,`新增临时勘察任务「${task.name}」${p.evidenceId!==undefined?'（报告 #'+p.evidenceId+'）':p.sensorEvidenceId!==undefined?'（固定传感器报告 #'+p.sensorEvidenceId+'）':p.sampleReportId!==undefined?'（采样报告 #'+p.sampleReportId+'）':''}`,'info',{kind:'task_proposed',...detail});refreshPerceptions(s)}return {ok:true,duplicate:false,proposal:clone(p)};
}
function ownedProposal(s,input,task){
 const requests=worldRequests.get(s),tasks=worldTasks.get(s),resources=worldResources.get(s),perceptions=worldPerceptions.get(s),dispatch=worldDispatches.get(s),reports=worldReports.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 if(typeof requests?.proposeWorld!=='function'||!tasks||!resources||!perceptions||!dispatch||!reports||!control||!ledger)return null;
 const proposal=attributed(s,{requestId:input.requestId,observedTick:input.observedTick,task,...(input.evidenceId!==undefined?{evidenceId:input.evidenceId}:{}),...(input.sensorEvidenceId!==undefined?{sensorEvidenceId:input.sensorEvidenceId}:{}),...(input.sampleReportId!==undefined?{sampleReportId:input.sampleReportId}:{})});
 const result=requests.proposeWorld(proposal,tasks,resources,perceptions,dispatch,reports,control,ledger,s.tick);if(!result||typeof result.ok!=='boolean')throw Error('invalid native proposal result');if(result.ok&&!result.duplicate&&result.proposal.status==='accepted')refreshPerceptions(s);return result;
}
function proposeSurveyImpl(s,input){
 if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||!Number.isSafeInteger(input.observedTick)||input.observedTick<0||(input.evidenceId!==undefined&&(!Number.isSafeInteger(input.evidenceId)||input.evidenceId<1))||(input.sensorEvidenceId!==undefined&&(!Number.isSafeInteger(input.sensorEvidenceId)||input.sensorEvidenceId<1))||(input.sampleReportId!==undefined&&(!Number.isSafeInteger(input.sampleReportId)||input.sampleReportId<1))||[input.evidenceId,input.sensorEvidenceId,input.sampleReportId].filter(x=>x!==undefined).length>1)return {ok:false,reason:'invalid_proposal'};let task;try{task=normalizeSurveyTask(input.task,s.worldSize??100)}catch{return {ok:false,reason:'invalid_task_proposal'}}
 const native=ownedProposal(s,input,task);if(native)return native;
 const store=worldRequests.get(s);if(store){const result=store.propose(attributed(s,{requestId:input.requestId,observedTick:input.observedTick,task,...(input.evidenceId!==undefined?{evidenceId:input.evidenceId}:{}),...(input.sensorEvidenceId!==undefined?{sensorEvidenceId:input.sensorEvidenceId}:{}),...(input.sampleReportId!==undefined?{sampleReportId:input.sampleReportId}:{})}),s);if(!result.ok||result.duplicate)return result;return finishProposal(s,result.proposal)}
 const history=s.proposals||[],prior=history.find(p=>p.requestId===input.requestId);if(prior){const same=prior.observedTick===input.observedTick&&prior.evidenceId===input.evidenceId&&prior.sensorEvidenceId===input.sensorEvidenceId&&prior.sampleReportId===input.sampleReportId&&JSON.stringify(prior.task)===JSON.stringify(task);return same?{ok:true,duplicate:true,proposal:clone(prior)}:{ok:false,reason:'request_id_conflict'}}
 if(s.done)return {ok:false,reason:'world_finished'};if(!['external','networked_external','networked_reported'].includes(s.dispatchMode))return {ok:false,reason:'external_mode_required'};if(history.length>=1000)return {ok:false,reason:'proposal_limit'};
 let reason=null;if(input.observedTick>s.tick||s.tick-input.observedTick>(s.communication.config.decisionMaxAge??5))reason='stale_observation';else if(s.tasks.length>=100)reason='task_limit';else if(s.tasks.some(t=>t.id===task.id))reason='duplicate_task';else if(task.dependsOn.some(id=>!s.tasks.some(t=>t.id===id)))reason='unknown_dependency';else if(!s.agents.some(a=>a.role===task.role&&a.capabilities.includes('inspect')))reason='unsupported_role';
 if(!reason&&input.evidenceId!==undefined){const report=(s.evidenceReports||[]).find(r=>r.id===input.evidenceId);if(!report||report.status!=='delivered'||report.appliedTick>input.observedTick)reason='evidence_unavailable';else if(s.tick-report.result.observedTick>60)reason='evidence_stale';else if(report.result.kind!=='anomaly'||!report.canSurvey||report.role!==task.role||JSON.stringify(report.result.position)!==JSON.stringify(task.target))reason='evidence_mismatch'}
 if(!reason&&input.sensorEvidenceId!==undefined){const report=s.events.find(e=>e.kind==='fixed_sensor_delivered'&&e.reportId===input.sensorEvidenceId&&Number.isSafeInteger(e.observedTick));if(!report||report.tick>input.observedTick)reason='evidence_unavailable';else if(s.tick-report.observedTick>60)reason='evidence_stale';else if(report.result!=='anomaly'||JSON.stringify(report.position)!==JSON.stringify(task.target))reason='evidence_mismatch'}
 if(!reason&&input.sampleReportId!==undefined){const report=(s.sampleReports||[]).find(r=>r.id===input.sampleReportId);if(!report||report.status!=='delivered'||report.appliedTick>input.observedTick)reason='evidence_unavailable';else if(s.tick-report.collectedTick>60)reason='evidence_stale';else if(JSON.stringify(report.position)!==JSON.stringify(task.target))reason='evidence_mismatch'}
 const proposal=attributed(s,{requestId:input.requestId,observedTick:input.observedTick,appliedTick:s.tick,status:reason?'rejected':'accepted',task,...(input.evidenceId!==undefined?{evidenceId:input.evidenceId}:{}),...(input.sensorEvidenceId!==undefined?{sensorEvidenceId:input.sensorEvidenceId}:{}),...(input.sampleReportId!==undefined?{sampleReportId:input.sampleReportId}:{}),...(reason?{reason}:{})});if(!s.proposals)s.proposals=history;history.push(proposal);
 return finishProposal(s,proposal);
}
function dispatchEventsContext(s){const context=reportEventsContext(s),reports=worldReports.get(s);return context&&reports?{...context,reports}:null}
function ownedAutomaticDispatch(s){const store=worldDispatches.get(s),context=dispatchEventsContext(s);if(!context||typeof store?.automaticEvents!=='function')return false;const result=store.automaticEvents(s.tick,context);if(!result||!Number.isSafeInteger(result.assignments)||result.assignments<0||!Number.isSafeInteger(result.enqueued)||result.enqueued<0||!Number.isSafeInteger(result.decisions)||result.decisions<0)throw Error('invalid native automatic dispatch result');if(result.assigned)refreshPerceptions(s);return true}
function ownedDecision(s,input,actor,queued=false){const store=worldDispatches.get(s),context=dispatchEventsContext(s),method=queued?'externalEvents':'immediateEvents';if(!context||typeof store?.[method]!=='function')return null;const intent=attributed(s,{actor,requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,observedTick:input.observedTick}),result=store[method](intent,s.tick,context);if(!result||typeof result.ok!=='boolean')throw Error('invalid native decision result');if(result.assigned)refreshPerceptions(s);return result.ok?{ok:true,duplicate:result.duplicate,decision:clone(result.decision)}:{ok:false,reason:result.reason}}
function submitDecision(s,input,actor='external'){
 if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||typeof input.taskId!=='string'||input.taskId.length>64||typeof input.agentId!=='string'||input.agentId.length>64||(!Number.isSafeInteger(input.observedTick)||input.observedTick<0))return {ok:false,reason:'invalid_decision'};
 const prior=s.decisions.find(d=>d.actor===actor&&d.requestId===input.requestId);if(prior){const same=prior.taskId===input.taskId&&prior.agentId===input.agentId&&prior.observedTick===input.observedTick;return same?{ok:true,duplicate:true,decision:clone(prior)}:{ok:false,reason:'request_id_conflict'}}
 const native=ownedDecision(s,input,actor);if(native)return native;
 if(s.done)return {ok:false,reason:'world_finished'};if(s.decisions.length>=1000)return {ok:false,reason:'decision_limit'};
 let reason=null;if(input.observedTick>s.tick||s.tick-input.observedTick>(s.communication.config.decisionMaxAge??5))reason='stale_observation';else{const task=s.tasks.find(t=>t.id===input.taskId&&ready(s,t));if(!task||!dispatchObservation(s,task).candidates.some(a=>a.id===input.agentId))reason='not_available'}
 if(!reason){const result=assign(s,input.taskId,input.agentId);if(!result.ok)reason='not_available'}
 const store=worldDispatches.get(s),intent=attributed(s,{actor,requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,observedTick:input.observedTick,reason}),decision=store?store.immediate(intent,s.tick).decision:attributed(s,{actor,requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,observedTick:input.observedTick,appliedTick:s.tick,status:reason?'rejected':'accepted',...(reason?{reason}:{})});if(!store)s.decisions.push(decision);log(s,reason?'指挥分配被拒绝':'指挥分配已接受',reason?'warning':'info',{kind:reason?'decision_rejected':'decision_accepted',requestId:input.requestId,actor,taskId:input.taskId,agentId:input.agentId,...(reason?{reason}:{})});return {ok:true,duplicate:false,decision:clone(decision)};
}
// External decisions can either execute immediately or enter the simulated command link.
function submitExternalDecision(s,input){
 if(!['networked_external','networked_reported'].includes(s.dispatchMode))return submitDecision(s,input);
 if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||typeof input.taskId!=='string'||!input.taskId||input.taskId.length>64||typeof input.agentId!=='string'||!input.agentId||input.agentId.length>64||(!Number.isSafeInteger(input.observedTick)||input.observedTick<0))return {ok:false,reason:'invalid_decision'};
 const prior=s.decisions.find(d=>d.actor==='external'&&d.requestId===input.requestId);if(prior){const same=prior.taskId===input.taskId&&prior.agentId===input.agentId&&prior.observedTick===input.observedTick;return same?{ok:true,duplicate:true,decision:clone(prior)}:{ok:false,reason:'request_id_conflict'}}
 const native=ownedDecision(s,input,'external',true);if(native)return native;
 if(s.done)return {ok:false,reason:'world_finished'};if(s.decisions.length>=1000)return {ok:false,reason:'decision_limit'};if(s.communication.dispatchQueue.length>=100)return {ok:false,reason:'queue_full'};
 if(s.communication.dispatchQueue.some(p=>p.actor==='external'&&p.taskId===input.taskId))return {ok:false,reason:'task_in_transit'};
 let reason=null;if(input.observedTick>s.tick||s.tick-input.observedTick>(s.communication.config.decisionMaxAge??5))reason='stale_observation';else{const task=s.tasks.find(t=>t.id===input.taskId&&ready(s,t));if(!task||!dispatchCandidates(s,task).candidates.some(a=>a.id===input.agentId))reason='not_available'}
 const store=worldDispatches.get(s);if(store){const result=store.external(attributed(s,{actor:'external',requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,observedTick:input.observedTick,reason}),s.tick),d=result.decision;if(reason)log(s,'指挥分配被拒绝','warning',{kind:'decision_rejected',requestId:d.requestId,actor:'external',taskId:d.taskId,agentId:d.agentId,reason});else log(s,'外部任务指令已排队','info',{kind:'dispatch_sent',dispatchId:result.packet.id,requestId:d.requestId,taskId:d.taskId,agentId:d.agentId});return {ok:true,duplicate:result.duplicate,decision:clone(d)}}
 const d=attributed(s,{actor:'external',requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,observedTick:input.observedTick,submittedTick:s.tick,status:reason?'rejected':'pending',...(reason?{appliedTick:s.tick,reason}:{})});s.decisions.push(d);
 if(reason)log(s,'指挥分配被拒绝','warning',{kind:'decision_rejected',requestId:d.requestId,actor:'external',taskId:d.taskId,agentId:d.agentId,reason});else{const n=s.communication,id=n.nextDispatchId++,c=n.config;n.dispatchQueue.push({id,actor:'external',requestId:d.requestId,taskId:d.taskId,agentId:d.agentId,observedTick:d.observedTick,dueTick:s.tick+c.delay,expiresTick:s.tick+c.ttl});log(s,'外部任务指令已排队','info',{kind:'dispatch_sent',dispatchId:id,requestId:d.requestId,taskId:d.taskId,agentId:d.agentId})}
 return {ok:true,duplicate:false,decision:clone(d)};
}
function finishExternalDispatch(s,p,transportReason){
 const d=s.decisions.find(x=>x.actor==='external'&&x.requestId===p.requestId);if(!d||d.status!=='pending')throw Error('missing pending decision');let reason=transportReason;
 if(!reason&&s.tick-p.observedTick>(s.communication.config.decisionMaxAge??5))reason='stale_observation';
 if(!reason){const t=s.tasks.find(t=>t.id===p.taskId&&ready(s,t));if(!t||!dispatchObservation(s,t).candidates.some(a=>a.id===p.agentId))reason='not_available'}
 if(!reason&&!assign(s,p.taskId,p.agentId).ok)reason='not_available';
 const store=worldDispatches.get(s);if(store)store.settle(p.id,reason,s.tick);else{d.status=reason?(transportReason?'failed':'rejected'):'accepted';d.appliedTick=s.tick;if(reason)d.reason=reason;}
 log(s,reason?'外部任务指令失败或被拒绝':'外部任务指令已接受',reason?'warning':'info',{kind:reason?'decision_rejected':'decision_accepted',requestId:p.requestId,actor:'external',taskId:p.taskId,agentId:p.agentId,...(d.coordinatorId?{coordinatorId:d.coordinatorId}:{}),...(reason?{reason}:{})});return reason;
}
function refreshPerceptions(s){
 // Roadblock commands publish their physical map in the same transaction; the
 // native tick can then validate its actual input before cloning any state.
 const physical=worldPhysicsProviders.get(s);if(physical&&s.sensorModel!=='rapier-ray-v1')physical.syncRoadblocks(s.roadblocks||[]);
 const store=worldPerceptions.get(s);if(store){store.refresh(s);return}
 if(s.sensorModel==='rapier-ray-v1'){const provider=sensorProviders.get(s);if(!provider)throw Error('ray sensor backend required');provider.syncRoadblocks(s.roadblocks||[])}
 for(const self of s.agents){const previous=s.perceptions[self.id]?.memory||[],current=[];
  if(!self.disabled){const from=Sensors.position(self,s.heightfield),range=self.sensorRange??s.sensorRange;
   for(const a of s.agents)if(a.id!==self.id&&sensorVisible(s,from,Sensors.position(a,s.heightfield),range))current.push({kind:'agent',id:a.id,...(a.status==='fault'&&a.faultGeneration>0?{faultGeneration:a.faultGeneration}:{}),role:a.role,x:a.x,y:a.y,...(a.flightZ!==undefined?{z:a.flightZ}:{}),status:a.status,observedTick:s.tick,source:'sensor'});
   for(const t of s.tasks)if(sensorVisible(s,from,{x:t.target[0],y:t.target[1],z:1+Elevation.height(s.heightfield,t.target[0],t.target[1])},range))current.push({kind:'target',id:t.id,x:t.target[0],y:t.target[1],observedTick:s.tick,source:'sensor'});
  }
  const updated=new Map(previous.filter(x=>s.tick-x.observedTick<=MEMORY_TTL).map(x=>[x.kind+':'+x.id,x]));for(const item of current)updated.set(item.kind+':'+item.id,item);
  s.perceptions[self.id]={current,memory:[...updated.values()].sort((a,b)=>(a.kind+':'+a.id).localeCompare(b.kind+':'+b.id,'en'))};
 }
}
function describeTaskOperation(s,t,a){
 if(!taskOperationsSupported(s))return null;
 const detail=Operations.describe(s,t,a);
 if(!detail)return null;
 return {...detail,reason:detail.reason||(taskReachable(s,a,t)?null:'out_of_reach')};
}
function taskWaypoint(s,t){return t.behavior==='deliver'&&['to_pickup','loading'].includes(t.phase)?s.part.position:t.target}
function taskReachable(s,a,t){const p=taskWaypoint(s,t);return !!p&&Math.hypot(a.x-p[0],a.y-p[1])<=4&&(Sensors.isAir(a)?Flight.flightState(s,a)==='airborne':Nav.clearSegment([a.x,a.y],p,worldObstacles(s),0,s.worldSize??100)&&Elevation.traversable(s.heightfield,[a.x,a.y],p,0))}
function agentObservationComponents(s){const control=worldControls.get(s),execution=worldExecutions.get(s)?.store,environment=worldEnvironments.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,resources=worldResources.get(s),peer=worldPeers.get(s),reports=worldReports.get(s),perceptions=worldPerceptions.get(s);return control&&execution&&environment&&tasks&&actions&&resources&&peer&&reports&&perceptions?{control,args:[execution,environment,tasks,actions,resources,peer,reports,perceptions]}:null}
function bindWorldAgentObservations(s){const c=agentObservationComponents(s);if(!c||typeof c.control.bindAgentObservations!=='function')return false;c.control.bindAgentObservations(...c.args);return true}
function coordinatorObservationComponents(s){const c=agentObservationComponents(s),dispatch=worldDispatches.get(s),requests=worldRequests.get(s);return c&&dispatch&&requests?{control:c.control,args:[...c.args,dispatch,requests]}:null}
function bindWorldCoordinatorObservations(s){const c=coordinatorObservationComponents(s);if(!c||typeof c.control.bindCoordinatorObservations!=='function')return false;c.control.bindCoordinatorObservations(...c.args);return true}
function bindWorldAdvance(s,physics=null){const c=coordinatorObservationComponents(s);if(!c||typeof c.control.bindWorldStep!=='function'||physics&&typeof physics.bindWorldStep!=='function')return false;c.control.bindWorldStep(physics,...c.args);if(physics)worldPhysicsProviders.set(s,physics);return true}
function ownedWorldAdvance(s,physics){const c=coordinatorObservationComponents(s);if(!c||c.control.worldAdvanceVersion!==1||!c.control.worldStepBound())return false;c.control.advanceWorldStep(s.tick,physics,...c.args);return true}
function bindWorldActionAdvance(s,physics=null){const c=coordinatorObservationComponents(s);if(!c||typeof c.control.bindAcceptedActions!=='function'||physics&&typeof physics.bindAcceptedActions!=='function')return false;c.control.bindAcceptedActions(physics,...c.args);return true}
function ownedActionAdvance(s,physics){const c=coordinatorObservationComponents(s);if(!c||c.control.actionAdvanceVersion!==1||!c.control.acceptedActionsBound())return false;c.control.advanceAcceptedActions(s.tick,physics,...c.args);return true}
function bindWorldTaskAdvance(s,physics=null){const c=coordinatorObservationComponents(s);if(!c||typeof c.control.bindWorkingTasks!=='function'||physics&&typeof physics.bindWorkingTasks!=='function')return false;c.control.bindWorkingTasks(physics,...c.args);return true}
function ownedTaskAdvance(s,physics){const c=coordinatorObservationComponents(s);if(!c||c.control.taskAdvanceVersion!==1||!c.control.workingTasksBound())return false;c.control.advanceWorkingTasks(s.tick,physics,...c.args);return true}
function observedApproach(s,a,goal){
 if(!s.surfaceDomain||!goal||Sensors.isAir(a)||Surface.free(s.surfaceDomain,a.mobility??'ground',goal,2))return {};
 const path=surfaceRoute(s,a,[a.x,a.y],goal,3.7,s.obstacles,s.terrain||[]);return {approachPoint:path?.at(-1)?.slice()??null};
}
function observe(s,agentId){
 const self=s.agents.find(a=>a.id===agentId);if(!self)return null;const native=agentObservationComponents(s);if(native?.control.agentObservationVersion===1&&native.control.agentObservationsBound())return native.control.agentObservation(agentId,s.tick,...native.args);const data=s.perceptions[agentId]||{current:[],memory:[]};const ids=new Set(data.current.map(x=>x.kind+':'+x.id));
 return clone({version:2,...((s.worldSize??100)!==100?{worldSize:s.worldSize}:{}),tick:s.tick,done:s.done,executionMode:s.executionMode??'auto',self:{id:self.id,role:self.role,...Rescue.fields(self),...Power.fields(self),...(self.operatingState?{operatingState:self.operatingState}:{}),...(self.recoverableFault?{faultGeneration:self.faultGeneration}:{}),...(s.materials?{materialReservations:Materials.own(s.materials,self.id)}:{}),...(self.mobility!==undefined?{mobility:self.mobility}:{}),...(self.deployableRelay?{deployableRelay:true,relayState:clone(self.relayState)}:{}),x:self.x,y:self.y,...(self.flightZ!==undefined?{z:self.flightZ,flightState:Flight.flightState(s,self)}:{}),...(s.heightfield?{elevation:Elevation.height(s.heightfield,self.x,self.y),slopeDegrees:Elevation.surface(s.heightfield,self.x,self.y).slopeDegrees}:{}),battery:self.battery,status:self.status,sensorRange:self.sensorRange??s.sensorRange,communicationRange:self.communicationRange??s.communication.config.range,...(s.communication.config.lineOfSight!==undefined?{communicationLineOfSight:s.communication.config.lineOfSight}:{}),communicationBytesPerTick:self.communicationBytesPerTick??s.communication.config.bytesPerTick??null,moveEnergyPerUnit:self.moveEnergyPerUnit??.045,workEnergyPerTick:self.workEnergyPerTick??.08,capabilities:self.capabilities,...(self.thermal?{thermal:Thermal.observation(self.thermal,self.thermalState)}:{}),routeBlockedSince:self.roadblockWait?.startedTick??null,returnEnergyEstimate:returnEnergyEstimate(s,self),communicationInterrupted:(s.communication.outages||[]).some(o=>o.agentId===self.id&&s.tick<=o.untilTick)},nearby:data.current.filter(x=>x.kind==='agent'),visibleTargets:data.current.filter(x=>x.kind==='target'),assignedTasks:s.tasks.filter(t=>t.assignee===self.id).map(t=>({id:t.id,name:t.name,target:t.target.slice(),status:t.status,...(s.executionMode==='primitive'&&t.status==='active'?{behavior:t.behavior,phase:t.phase||null,waypoint:taskWaypoint(s,t)?.slice()||null,...observedApproach(s,self,taskWaypoint(s,t)),withinReach:taskReachable(s,self,t),...(taskOperationsSupported(s)&&Operations.supported(t,self)?{workOperation:describeTaskOperation(s,t,self)}:{})}:{})})),memory:data.memory.map(x=>({...x,current:ids.has(x.kind+':'+x.id),age:s.tick-x.observedTick})),inbox:s.communication.inboxes[agentId],actions:s.actions.filter(a=>a.agentId===agentId),evidenceReports:(s.evidenceReports||[]).filter(r=>r.agentId===agentId),...(s.tasks.some(t=>t.behavior==='sample')?{sampleReports:(s.sampleReports||[]).filter(r=>r.agentId===agentId),samples:s.events.filter(e=>e.kind==='sample_collected'&&e.agentId===agentId).map(e=>({taskId:e.taskId,position:e.position.slice(),collectedTick:e.tick}))}:{})});
}
// Drop decisions depend only on seed and message id, separate from world initialization RNG.
function messageRoll(seed,id){let x=(seed^Math.imul(id,0x9e3779b9))>>>0;x=Math.imul(x^(x>>>16),0x7feb352d)>>>0;x=Math.imul(x^(x>>>15),0x846ca68b)>>>0;return ((x^(x>>>16))>>>0)/4294967296}
function centralOutcomes(s,entries,offset,fixed=false){
 const provider=communicationRuleProviders.get(s);if(!provider)return null;if(!entries.length)return [];
 const packets=entries.map(p=>{const a=fixed?null:s.agents.find(x=>x.id===p.agentId);return {id:p.id,dueTick:p.dueTick,expiresTick:p.expiresTick,unavailable:!fixed&&(!a||a.disabled),interrupted:!fixed&&(s.communication.outages||[]).some(o=>o.agentId===p.agentId&&s.tick<=o.untilTick)}}),result=provider.central(s,packets,offset),valid=['waiting','delivered','expired','unavailable','interrupted','dropped'];
 if(!Array.isArray(result)||result.length!==packets.length||result.some((r,i)=>!r||r.id!==packets[i].id||!valid.includes(r.state)||fixed&&['unavailable','interrupted'].includes(r.state)))throw Error('invalid native central link result');return result.map(r=>r.state);
}
// The coordinator receives delayed, lossy per-agent status snapshots over a separate abstract link.
function reportEventsContext(s,fixed=false){const context=peerEventsContext(s),tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,resources=worldResources.get(s),peer=worldPeers.get(s),physics=fixed&&s.sensorModel==='rapier-ray-v1'?sensorProviders.get(s):undefined;return context&&tasks&&actions&&resources&&peer&&(!physics||typeof physics.fixedReportEvents==='function')?{...context,tasks,actions,resources,peer,...(physics?{physics}:{})}:null}
function scheduleCoordinatorReports(s){const store=worldReports.get(s);if(store){const context=reportEventsContext(s);if(context){store.schedule(null,s.tick,context);return}const sources=s.agents.map(a=>{const task=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);return {id:a.id,x:a.x,y:a.y,battery:a.battery,status:a.status,disabled:a.disabled,activeAssignment:task?{taskId:task.id,assignmentId:task.assignmentId}:null,routeBlockedSince:taskBlockedSince(s,a,task)}});store.schedule(sources,s.tick);return}const r=s.communication.reporting,c=s.communication.config;for(const a of s.agents){if(a.disabled||r.queue.some(p=>p.agentId===a.id))continue;const id=r.nextId++,task=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);r.queue.push({id,agentId:a.id,capturedTick:s.tick,dueTick:s.tick+c.delay,expiresTick:s.tick+c.ttl,payload:{id:a.id,x:a.x,y:a.y,battery:a.battery,status:a.status,capabilities:a.capabilities.slice(),activeAssignment:task?{taskId:task.id,assignmentId:task.assignmentId}:null,routeBlockedSince:taskBlockedSince(s,a,task)}});r.sent++}}
function processCoordinatorReports(s){const store=worldReports.get(s);if(store){store.advance('status',s,reportEventsContext(s));return}const r=s.communication.reporting,c=s.communication.config,waiting=[],outcomes=centralOutcomes(s,r.queue,2000000);let index=0;for(const p of r.queue){const outcome=outcomes?.[index++];if(outcomes?outcome==='waiting':s.tick<p.dueTick&&s.tick<=p.expiresTick){waiting.push(p);continue}const a=s.agents.find(x=>x.id===p.agentId),failed=outcomes?outcome!=='delivered':s.tick>p.expiresTick||!a||a.disabled||(s.communication.outages||[]).some(o=>o.agentId===p.agentId&&s.tick<=o.untilTick)||messageRoll(s.seed,p.id+2000000)<c.lossRate;if(failed)r.failed++;else{r.delivered++;r.reports[p.agentId]={...p.payload,capturedTick:p.capturedTick,receivedTick:s.tick}}}r.queue=waiting}
// An interruption covers the next `duration` simulation steps; queued packets fail if due while either endpoint is interrupted.
function peerEventsContext(s){const execution=worldExecutions.get(s)?.store,environment=worldEnvironments.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);return execution&&environment&&control&&ledger?{execution,environment,control,ledger}:null}
function interruptCommunication(s,agentId,duration){
 if(s.done)return {ok:false,reason:'world_finished'};const a=s.agents.find(x=>x.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};if(a.disabled)return {ok:false,reason:'agent_unavailable'};if(!Number.isInteger(duration)||duration<1||duration>1000)return {ok:false,reason:'invalid_duration'};
 const outages=s.communication.outages||(s.communication.outages=[]);if(outages.some(o=>o.agentId===agentId))return {ok:false,reason:'already_interrupted'};const untilTick=s.tick+duration,store=worldPeers.get(s);if(store){const result=store.interrupt(agentId,duration,s.tick,peerEventsContext(s));if(result?.published)return result}else outages.push({agentId,startedTick:s.tick,untilTick});log(s,`${a.name} 通信中断 ${duration} 步`,'warning',{kind:'communication_interrupted',agentId,untilTick});return {ok:true,untilTick};
}
function ownedEnvironmentDisturbance(s,input){const environment=worldEnvironments.get(s),execution=worldExecutions.get(s)?.store,tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,resources=worldResources.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);if(typeof environment?.disturb!=='function'||!execution||!tasks||!actions||!resources||!control||!ledger)return null;const result=environment.disturb(input,s.tick,{execution,tasks,actions,resources,control,ledger});if(typeof result?.ok!=='boolean'||!result.published)throw Error('invalid native environment planning result');if(result.ok&&input.kind==='roadblock')refreshPerceptions(s);return result}
// Re-evaluate remaining ground routes after a terrain condition transition.
function replanTerrainRoutes(s,transition,zoneIds){
 const metric=s.navigation??'distance';if(metric==='distance')return;const terrain=effectiveTerrain(s);
 function cost(start,route){let p=start,total=0;for(const q of route){total+=Nav.segmentCost(p,q,terrain,metric,s.heightfield);p=q}return total}
 for(const agent of s.agents){if(Sensors.isAir(agent)||agent.disabled||!['manual','working'].includes(agent.status)||!agent.route.length||hasDirectionalMove(s,agent))continue;
  const start=[agent.x,agent.y],goal=agent.route[agent.route.length-1],path=groundRoute(s,start,goal,worldObstacles(s),agent),previousCost=cost(start,agent.route),newCost=path?cost(start,path):null;
  const result=!path?'unreachable':newCost>=previousCost-1e-6?'retained':'changed';
  if(s.terrainRouteAssessmentsVersion===1)log(s,`${agent.name} 地表路线评估：${result==='changed'?'调整':result==='retained'?'保持原路线':'未找到路线'}`,result==='unreachable'?'warning':'info',{kind:'terrain_route_assessed',agentId:agent.id,transition,zoneIds,policy:metric,result,previousCost,newCost});
  if(result!=='changed')continue;
  setAgentExecution(s,agent,{route:path});setAgentExecution(s,agent,{blockedTicks:0});setAgentExecution(s,agent,{progressWaypoint:''});log(s,`${agent.name} 因地表条件变化调整路线`,'info',{kind:'terrain_route_replanned',agentId:agent.id,transition,policy:metric,previousCost,newCost});
 }
}
// Track an interrupted route without treating an empty route as arrival.
function waitOwner(s,a){if(a.status==='manual'){const action=s.actions.find(x=>x.agentId===a.id&&x.status==='accepted'&&['move','charge'].includes(x.type));return action?{kind:'action',requestId:action.requestId}:null}const task=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);return task?{kind:'task',taskId:task.id,assignmentId:task.assignmentId}:null}
function validRoadblockWait(s,a){const w=a.roadblockWait;if(!w||a.disabled)return false;if(w.owner.kind==='action')return a.status==='manual'&&s.actions.some(x=>x.agentId===a.id&&x.requestId===w.owner.requestId&&x.status==='accepted'&&['move','charge'].includes(x.type));return ['working','assigned'].includes(a.status)&&s.tasks.some(t=>t.id===w.owner.taskId&&t.status==='active'&&t.assignee===a.id&&t.assignmentId===w.owner.assignmentId)}
function clearRoadblockWait(s,a,outcome){if(!a.roadblockWait)return;const wait=a.roadblockWait;setAgentExecution(s,a,{roadblockWait:null});log(s,`${a.name} ${outcome==='resumed'?'恢复通行':'结束道路等待'}`,outcome==='resumed'?'success':'info',{kind:'roadblock_wait_ended',agentId:a.id,roadblockId:wait.roadblockId,startedTick:wait.startedTick,outcome})}
function startRoadblockWait(s,a,goal,roadblockId,mode='route'){const owner=waitOwner(s,a);if(!owner)throw Error('roadblock wait lacks an active route owner');setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{roadblockWait:{goal:goal.slice(),roadblockId,startedTick:s.tick,owner,mode}});log(s,`${a.name} 道路不可达，等待封闭解除`,'warning',{kind:'roadblock_wait_started',agentId:a.id,roadblockId,goal:goal.slice(),mode})}
// Add a temporary physical roadblock; affected routes are replanned or wait for reopening.
function injectRoadblock(s,rect,duration){
 if(s.done)return {ok:false,reason:'world_finished'};
 if(!rect||![rect.x,rect.y,rect.w,rect.h].every(Number.isFinite)||rect.x<0||rect.y<0||rect.w<2||rect.h<2||rect.x+rect.w>(s.worldSize??100)||rect.y+rect.h>(s.worldSize??100)||!Number.isInteger(duration)||duration<1||duration>1000)return {ok:false,reason:'invalid_roadblock'};
 if((s.roadblocks||[]).length>=8)return {ok:false,reason:'roadblock_limit'};
 const barrier={id:'roadblock-'+(s.events.length+1),x:rect.x,y:rect.y,w:rect.w,h:rect.h,height:4,startedTick:s.tick,untilTick:s.tick+duration};
 if(s.agents.some(a=>{
  if(!Sensors.isAir(a))return !Nav.free(a.x,a.y,[barrier],Nav.RADIUS,s.worldSize??100);
  if(a.flightZ===undefined)return false;
  const block=Elevation.prism(s.heightfield,barrier);
  return a.flightZ>= (block.base??0)-.8&&a.flightZ<=block.height+.8&&
   a.x>=block.x-.8&&a.x<=block.x+block.w+.8&&a.y>=block.y-.8&&a.y<=block.y+block.h+.8;
 }))return {ok:false,reason:'agent_in_roadblock'};
 const native=ownedEnvironmentDisturbance(s,{kind:'roadblock',rect:{x:rect.x,y:rect.y,w:rect.w,h:rect.h},duration});if(native)return native;
 const prior=s.roadblocks||[],routes=[],physical=s.obstacles.concat(prior,barrier);
 for(const a of s.agents){if(a.disabled||Sensors.isAir(a)||!a.route.length||hasDirectionalMove(s,a))continue;let p=[a.x,a.y],blocked=false;for(const q of a.route){if(!Nav.clearSegment(p,q,[barrier],Nav.RADIUS,s.worldSize??100)){blocked=true;break}p=q}if(!blocked)continue;const goal=a.route[a.route.length-1].slice(),path=groundRoute(s,[a.x,a.y],goal,physical,a);if(!waitOwner(s,a))return {ok:false,reason:'route_owner_unavailable',agentId:a.id};routes.push({a,path,goal})}
 const environment=worldEnvironments.get(s);if(environment)environment.roadblock(rect,duration,s);else s.roadblocks=prior.concat(barrier);
 log(s,'临时道路封闭已生效','warning',{kind:'roadblock_started',...barrier});let replanned=0,waiting=0;for(const {a,path,goal} of routes){if(!path){startRoadblockWait(s,a,goal,barrier.id);waiting++;continue}setAgentExecution(s,a,{route:path});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{progressWaypoint:''});replanned++;log(s,`${a.name} 绕行临时封闭区域`,'info',{kind:'roadblock_replanned',roadblockId:barrier.id,agentId:a.id})}refreshPerceptions(s);return {ok:true,roadblock:clone(barrier),replanned,waiting};
}
// Calculate time boundaries before applying any of the tick's transitions.
function timeTransitions(s){
 const environment=worldEnvironments.get(s),due=environment?.due(s.tick),groups={roadblocks:environment?[]:s.roadblocks||[],terrain:environment?[]:s.terrainEffects||[],outages:s.communication.outages||[],deadlines:s.tasks},rules=taskRuleProviders.get(s);
 if(!rules)return {roadblocks:due?.roadblocks??groups.roadblocks.filter(x=>s.tick>x.untilTick),terrain:due?.terrain??groups.terrain.filter(x=>s.tick>x.untilTick),outages:groups.outages.filter(x=>s.tick>x.untilTick),deadlines:groups.deadlines.filter(t=>t.deadline!==undefined&&s.tick===t.deadline+1&&t.status!=='done')};
 const result=rules.timed({tick:s.tick,roadblocks:groups.roadblocks.map(x=>x.untilTick),terrain:groups.terrain.map(x=>x.untilTick),outages:groups.outages.map(x=>x.untilTick),tasks:groups.deadlines.map(t=>({deadline:t.deadline??null,status:t.status}))});
 if(!result||typeof result!=='object'||Array.isArray(result))throw Error('invalid native timed transitions');const selected={};
 for(const key of Object.keys(groups)){const indices=result[key],items=groups[key];if(!Array.isArray(indices)||indices.some((n,i)=>!Number.isSafeInteger(n)||n<0||n>=items.length||(i>0&&n<=indices[i-1])))throw Error('invalid native timed transitions');selected[key]=indices.map(i=>items[i])}if(due){selected.roadblocks=due.roadblocks;selected.terrain=due.terrain}return selected;
}
function restoreRoadblocks(s,expired,owned=false){const environment=worldEnvironments.get(s),blocks=s.roadblocks||[],removed=new Set(expired);if(!owned){if(environment)expired=environment.expireRoadblocks(s.tick);else if(expired.length)s.roadblocks=blocks.filter(b=>!removed.has(b));if(expired.length)for(const b of expired)log(s,'临时道路封闭已解除','success',{kind:'roadblock_ended',roadblockId:b.id,startedTick:b.startedTick,untilTick:b.untilTick})}for(const a of s.agents){const wait=a.roadblockWait;if(!wait)continue;if(!validRoadblockWait(s,a)){clearRoadblockWait(s,a,'cancelled');continue}if(!expired.length)continue;const action=wait.owner?.kind==='action'?s.actions.find(x=>x.requestId===wait.owner.requestId):null,reach=action?(action.type==='charge'?2.8:action.type==='execute_task'?3.7:0):3.7,path=s.surfaceDomain?routeBetween(s,a,wait.goal,reach):groundRoute(s,[a.x,a.y],wait.goal,worldObstacles(s),a);if(path){if(wait.mode==='route')setAgentExecution(s,a,{route:path});clearRoadblockWait(s,a,'resumed')}}}
// Temporary traversability perturbation of a configured zone.
function injectTerrainEffect(s,zoneId,duration,speedFactor=.5,energyFactor=1.8){
 if(s.done)return {ok:false,reason:'world_finished'};const zone=(s.terrain||[]).find(z=>z.id===zoneId);if(!zone)return {ok:false,reason:'unknown_zone'};
 if(!Number.isInteger(duration)||duration<1||duration>1000||!Number.isFinite(speedFactor)||speedFactor<.2||speedFactor>1||!Number.isFinite(energyFactor)||energyFactor<1||energyFactor>5)return {ok:false,reason:'invalid_effect'};
 const effects=s.terrainEffects||[];if(effects.some(e=>e.zoneId===zoneId))return {ok:false,reason:'zone_already_affected'};
 const native=ownedEnvironmentDisturbance(s,{kind:'terrain',zoneId,duration,speedFactor,energyFactor});if(native)return native;
 const environment=worldEnvironments.get(s),effect=environment?environment.effect(zoneId,duration,speedFactor,energyFactor,s.tick):{zoneId,startedTick:s.tick,untilTick:s.tick+duration,speedFactor,energyFactor};if(!environment){if(!s.terrainEffects)s.terrainEffects=effects;effects.push(effect)}log(s,`${zone.name} 通行条件恶化 ${duration} 步`,'warning',{kind:'terrain_effect_started',...effect});replanTerrainRoutes(s,'started',[zoneId]);return {ok:true,effect:clone(effect)};
}
function restoreTerrainEffects(s,expired,owned=false){const effects=s.terrainEffects||[],removed=new Set(expired);if(!owned){for(const effect of expired){const zone=(s.terrain||[]).find(z=>z.id===effect.zoneId);log(s,`${zone.name} 通行条件恢复`,'success',{kind:'terrain_effect_ended',zoneId:effect.zoneId,startedTick:effect.startedTick,untilTick:effect.untilTick})}const environment=worldEnvironments.get(s);if(environment)environment.expireTerrain(s.tick);else if(s.terrainEffects)s.terrainEffects=effects.filter(e=>!removed.has(e))}if(expired.length)replanTerrainRoutes(s,'ended',expired.map(e=>e.zoneId))}
function ownedTimeTransitions(s,physics){const control=worldControls.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),tasks=worldTasks.get(s),peer=worldPeers.get(s);if(typeof control?.time!=='function'||!execution||!environment||!tasks||!peer)return false;const actions=worldActions.get(s)?.store,resources=worldResources.get(s),planning=environment.disturbancePlanningVersion===1&&actions&&resources?{actions,resources}:null;control.time(execution.store,environment,tasks,peer,s.tick,physics,expired=>{if(!planning)restoreRoadblocks(s,expired,true);if(physics)physics.syncRoadblocks(s.roadblocks||[])},expired=>{if(!planning)restoreTerrainEffects(s,expired,true)},planning);return true}
function restoreCommunication(s,expired){const outages=s.communication.outages||[],removed=new Set(expired);for(const o of expired){const a=s.agents.find(x=>x.id===o.agentId);log(s,`${a.name} 通信恢复`,'success',{kind:'communication_restored',agentId:o.agentId})}const store=worldPeers.get(s);if(store)store.restore(s.tick);else s.communication.outages=outages.filter(o=>!removed.has(o))}
function sendMessage(s,fromId,toId,text,via=[],requestId=undefined){
 const network=s.communication,c=network.config;if(requestId!==undefined&&(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(requestId)))return {ok:false,reason:'invalid_request_id'};
 if(requestId!==undefined){const prior=(network.messageRequests||[]).find(r=>r.from===fromId&&r.requestId===requestId);if(prior){const same=prior.to===toId&&prior.text===text&&Array.isArray(via)&&JSON.stringify(prior.via)===JSON.stringify(via);return same?{ok:true,messageId:prior.messageId,duplicate:true}:{ok:false,reason:'request_id_conflict'}}}
 if(s.done)return {ok:false,reason:'world_finished'};const from=s.agents.find(a=>a.id===fromId),to=s.agents.find(a=>a.id===toId);
 if(!from||!to)return {ok:false,reason:'unknown_agent'};if(fromId===toId)return {ok:false,reason:'same_agent'};if(from.disabled)return {ok:false,reason:'sender_unavailable'};if(to.disabled)return {ok:false,reason:'recipient_unavailable'};
 if(!Array.isArray(via)||via.length>3||via.some(id=>typeof id!=='string'||!s.agents.some(a=>a.id===id))||new Set([fromId,...via,toId]).size!==via.length+2)return {ok:false,reason:'invalid_relay_route'};if(via.some(id=>!Relay.ready(s.agents.find(a=>a.id===id))))return {ok:false,reason:'relay_unavailable'};
 if(typeof text!=='string'||!text.trim()||new TextEncoder().encode(text).length>c.maxBytes)return {ok:false,reason:'invalid_message'};
 if(requestId!==undefined&&(network.messageRequests||[]).length>=1000)return {ok:false,reason:'message_request_limit'};const store=worldPeers.get(s);if(store){const result=store.send({from:fromId,to:toId,text,via,...(requestId!==undefined?{requestId}:{})},s,peerEventsContext(s));if(result.ok&&!result.duplicate&&!result.published)log(s,`${from.name} 向 ${to.name} 发送消息`,'info',{kind:'message_sent',messageId:result.messageId,from:fromId,to:toId,bytes:new TextEncoder().encode(text).length,...(requestId!==undefined?{requestId}:{})});return result}const sentBy=network.sentTick===s.tick?network.sentBy:{};if((sentBy[fromId]||0)>=c.maxPerTick)return {ok:false,reason:'rate_limit'};if(network.queue.length>=256)return {ok:false,reason:'queue_full'};network.sentTick=s.tick;network.sentBy=sentBy;
 network.sentBy[fromId]=(network.sentBy[fromId]||0)+1;const rate=from.communicationBytesPerTick??c.bytesPerTick,size=new TextEncoder().encode(text).length,id=network.nextId++,packet={id,from:fromId,to:toId,text,sentTick:s.tick,dueTick:s.tick+c.delay+(rate===undefined?0:Math.ceil(size/rate)-1),expiresTick:s.tick+c.ttl,...(rate!==undefined?{txRemaining:size}:{}),...(via.length?{via:via.slice(),hop:0}:{})};network.queue.push(packet);if(requestId!==undefined){if(!network.messageRequests)network.messageRequests=[];network.messageRequests.push({requestId,from:fromId,to:toId,text,via:via.slice(),messageId:id})}log(s,`${from.name} 向 ${to.name} 发送消息`,'info',{kind:'message_sent',messageId:id,from:fromId,to:toId,bytes:size,...(requestId!==undefined?{requestId}:{})});return {ok:true,messageId:id,...(requestId!==undefined?{duplicate:false}:{})};
}
// Only the source agent can report a completed scan; its captured result is copied by the world.
function submitEvidence(s,agentId,input){
 const a=s.agents.find(a=>a.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||typeof input.scanRequestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.scanRequestId))return {ok:false,reason:'invalid_evidence_request'};
 const reports=s.evidenceReports||[],prior=reports.find(r=>r.agentId===agentId&&r.requestId===input.requestId);if(prior)return prior.scanRequestId===input.scanRequestId?{ok:true,duplicate:true,report:clone(prior)}:{ok:false,reason:'request_id_conflict'};
 if(s.done)return {ok:false,reason:'world_finished'};if(a.disabled)return {ok:false,reason:'agent_unavailable'};if(reports.length>=1000)return {ok:false,reason:'evidence_limit'};const scan=s.actions.find(x=>x.agentId===agentId&&x.requestId===input.scanRequestId&&x.type==='scan'&&!x.survey&&x.status==='completed'&&x.result);if(!scan)return {ok:false,reason:'scan_not_available'};if(reports.some(r=>r.agentId===agentId&&r.scanRequestId===input.scanRequestId&&['pending','delivered'].includes(r.status)))return {ok:false,reason:'scan_already_reported'};
 const store=worldReports.get(s);if(store){const result=store.evidence({agentId,requestId:input.requestId,scanRequestId:input.scanRequestId,result:scan.result,disabled:a.disabled,done:s.done},s.tick,reportEventsContext(s));if(result.published)return result;if(!result.duplicate)log(s,`${a.name} 已提交扫描报告`,'info',{kind:'evidence_sent',reportId:result.report.id,agentId});return {ok:true,...result}}const c=s.communication.config,report={id:reports.length+1,agentId,role:a.role,canSurvey:a.capabilities.includes('inspect'),requestId:input.requestId,scanRequestId:input.scanRequestId,result:clone(scan.result),submittedTick:s.tick,dueTick:s.tick+c.delay,expiresTick:s.tick+c.ttl,status:'pending'};if(!s.evidenceReports)s.evidenceReports=reports;reports.push(report);log(s,`${a.name} 已提交扫描报告`,'info',{kind:'evidence_sent',reportId:report.id,agentId});return {ok:true,duplicate:false,report:clone(report)};
}
// Reports reference a world-recorded collection, never a payload supplied by the sender.
function submitSampleReport(s,agentId,input){
 const a=s.agents.find(a=>a.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||typeof input.taskId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.taskId))return {ok:false,reason:'invalid_sample_report'};
 const reports=s.sampleReports||[],prior=reports.find(r=>r.agentId===agentId&&r.requestId===input.requestId);if(prior)return prior.taskId===input.taskId?{ok:true,duplicate:true,report:clone(prior)}:{ok:false,reason:'request_id_conflict'};
 if(s.done)return {ok:false,reason:'world_finished'};if(a.disabled)return {ok:false,reason:'agent_unavailable'};if(reports.length>=1000)return {ok:false,reason:'sample_report_limit'};const sample=s.events.find(e=>e.kind==='sample_collected'&&e.agentId===agentId&&e.taskId===input.taskId);if(!sample)return {ok:false,reason:'sample_not_available'};if(reports.some(r=>r.agentId===agentId&&r.taskId===input.taskId&&['pending','delivered'].includes(r.status)))return {ok:false,reason:'sample_already_reported'};
 const store=worldReports.get(s);if(store){const result=store.sample({agentId,requestId:input.requestId,taskId:sample.taskId,position:sample.position,collectedTick:sample.tick,disabled:a.disabled,done:s.done},s.tick,reportEventsContext(s));if(result.published)return result;if(!result.duplicate)log(s,`${a.name} 已提交采样报告`,'info',{kind:'sample_report_sent',reportId:result.report.id,agentId,taskId:result.report.taskId});return {ok:true,...result}}const c=s.communication.config,r={id:reports.length+1,agentId,taskId:sample.taskId,position:sample.position.slice(),collectedTick:sample.tick,requestId:input.requestId,submittedTick:s.tick,dueTick:s.tick+c.delay,expiresTick:s.tick+c.ttl,status:'pending'};if(!s.sampleReports)s.sampleReports=reports;reports.push(r);log(s,`${a.name} 已提交采样报告`,'info',{kind:'sample_report_sent',reportId:r.id,agentId,taskId:r.taskId});return {ok:true,duplicate:false,report:clone(r)};
}
function logOwnedReport(s,kind,r){const reason=r.reason,ended=reason==='run_ended',sample=kind==='sample';log(s,sample?(reason?`采样报告未送达（${{expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',dropped:'丢包',run_ended:'实验结束'}[reason]}）`:'采样报告已送达指挥者'):(reason?`扫描报告未送达${ended?'（实验结束）':''}`:'扫描报告已送达指挥者'),reason?'warning':'success',{kind:sample?(reason?'sample_report_failed':'sample_report_delivered'):(reason?'evidence_failed':'evidence_delivered'),reportId:r.id,agentId:r.agentId,...(sample?{taskId:r.taskId}:{}),...(reason?{reason}:{})})}
function logOwnedFixed(s,effect){const p=effect.report;if(effect.kind==='sent'){const f=s.fixedSensors.find(f=>f.id===p.sensorId);log(s,`${f.name} 提交固定传感器报告`,'info',{kind:'fixed_sensor_sent',sensorId:p.sensorId,reportId:p.id})}else if(effect.kind==='failed')log(s,`固定传感器报告未送达${effect.reason==='run_ended'?'（实验结束）':''}`,'warning',{kind:'fixed_sensor_failed',sensorId:p.sensorId,reportId:p.id,reason:effect.reason});else log(s,'固定传感器报告已送达指挥者','info',{kind:'fixed_sensor_delivered',sensorId:p.sensorId,reportId:p.id,result:p.result,position:p.position,observedTick:p.observedTick})}
function processSampleReports(s){const store=worldReports.get(s);if(store){const effects=store.advance('sample',s,reportEventsContext(s));if(!effects.published)for(const r of effects)logOwnedReport(s,'sample',r);return}const pending=(s.sampleReports||[]).filter(x=>x.status==='pending'),outcomes=centralOutcomes(s,pending,6000000);let index=0;for(const r of pending){let reason=null;const outcome=outcomes?.[index++],a=s.agents.find(x=>x.id===r.agentId);if(outcomes){if(outcome==='waiting')continue;reason=outcome==='delivered'?null:outcome}else if(s.tick>r.expiresTick)reason='expired';else if(s.tick<r.dueTick)continue;else if(!a||a.disabled)reason='unavailable';else if((s.communication.outages||[]).some(o=>o.agentId===r.agentId&&s.tick<=o.untilTick))reason='interrupted';else if(messageRoll(s.seed,r.id+6000000)<s.communication.config.lossRate)reason='dropped';r.status=reason?'failed':'delivered';r.appliedTick=s.tick;if(reason)r.reason=reason;log(s,reason?`采样报告未送达（${{expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',dropped:'丢包'}[reason]}）`:'采样报告已送达指挥者',reason?'warning':'success',{kind:reason?'sample_report_failed':'sample_report_delivered',reportId:r.id,agentId:r.agentId,taskId:r.taskId,...(reason?{reason}:{})})}}
function cancelSampleReports(s){const store=worldReports.get(s);if(store){for(const r of store.cancel('sample',s))logOwnedReport(s,'sample',r);return}for(const r of (s.sampleReports||[]).filter(x=>x.status==='pending')){r.status='failed';r.reason='run_ended';r.appliedTick=s.tick;log(s,'采样报告未送达（实验结束）','warning',{kind:'sample_report_failed',reportId:r.id,agentId:r.agentId,taskId:r.taskId,reason:'run_ended'})}}
// Fixed instruments sample only what has line of sight, then report over the abstract central link.
function updateFixedSensors(s){const state=s.fixedSensorState;if(!state)return;const store=worldReports.get(s);if(store){const context=reportEventsContext(s,true);if(context){store.fixed(s,null,context);return}const [x,y]=s.part.site,sight=s.fixedSensors.map(f=>({sensorId:f.id,visible:sensorVisible(s,{x:f.x,y:f.y,z:f.height+Elevation.height(s.heightfield,f.x,f.y)},{x,y,z:1+Elevation.height(s.heightfield,x,y)},f.range)}));for(const effect of store.fixed(s,sight))logOwnedFixed(s,effect);return}const c=s.communication.config,outcomes=centralOutcomes(s,state.queue,5000000,true);let index=0;for(const p of state.queue){const outcome=outcomes?.[index++];if(outcomes){if(outcome==='waiting')continue;if(outcome!=='delivered')p.failure=outcome}else if(s.tick>p.expiresTick){p.failure='expired'}else if(s.tick<p.dueTick)continue;else if(messageRoll(s.seed,p.id+5000000)<c.lossRate)p.failure='dropped';if(p.failure){state.failed++;log(s,'固定传感器报告未送达','warning',{kind:'fixed_sensor_failed',sensorId:p.sensorId,reportId:p.id,reason:p.failure})}else{state.delivered++;state.reports[p.sensorId]={sensorId:p.sensorId,reportId:p.id,result:p.result,position:p.position,observedTick:p.observedTick,receivedTick:s.tick};log(s,'固定传感器报告已送达指挥者','info',{kind:'fixed_sensor_delivered',sensorId:p.sensorId,reportId:p.id,result:p.result,position:p.position,observedTick:p.observedTick})}p.finished=true}state.queue=state.queue.filter(p=>!p.finished);for(const f of s.fixedSensors){if(s.tick%f.interval||state.queue.some(p=>p.sensorId===f.id))continue;const [x,y]=s.part.site;if(!sensorVisible(s,{x:f.x,y:f.y,z:f.height+Elevation.height(s.heightfield,f.x,f.y)},{x,y,z:1+Elevation.height(s.heightfield,x,y)},f.range))continue;const p={id:state.nextId++,sensorId:f.id,result:s.asset.condition==='fault'?'anomaly':'normal',position:[x,y],observedTick:s.tick,dueTick:s.tick+c.delay,expiresTick:s.tick+c.ttl};state.queue.push(p);state.sent++;log(s,`${f.name} 提交固定传感器报告`,'info',{kind:'fixed_sensor_sent',sensorId:f.id,reportId:p.id})}}
function cancelFixedSensorReports(s){const state=s.fixedSensorState;if(!state)return;const store=worldReports.get(s);if(store){for(const effect of store.cancel('fixed',s))logOwnedFixed(s,effect);return}for(const p of state.queue){state.failed++;log(s,'固定传感器报告未送达（实验结束）','warning',{kind:'fixed_sensor_failed',sensorId:p.sensorId,reportId:p.id,reason:'run_ended'})}state.queue=[]}
function processEvidenceReports(s){const store=worldReports.get(s);if(store){const effects=store.advance('evidence',s,reportEventsContext(s));if(!effects.published)for(const r of effects)logOwnedReport(s,'evidence',r);return}const pending=(s.evidenceReports||[]).filter(x=>x.status==='pending'),outcomes=centralOutcomes(s,pending,4000000);let index=0;for(const r of pending){let reason=null;const outcome=outcomes?.[index++],a=s.agents.find(x=>x.id===r.agentId);if(outcomes){if(outcome==='waiting')continue;reason=outcome==='delivered'?null:outcome}else if(s.tick>r.expiresTick)reason='expired';else if(s.tick<r.dueTick)continue;else if(!a||a.disabled)reason='unavailable';else if((s.communication.outages||[]).some(o=>o.agentId===r.agentId&&s.tick<=o.untilTick))reason='interrupted';else if(messageRoll(s.seed,r.id+4000000)<s.communication.config.lossRate)reason='dropped';r.status=reason?'failed':'delivered';r.appliedTick=s.tick;if(reason)r.reason=reason;log(s,reason?'扫描报告未送达':'扫描报告已送达指挥者',reason?'warning':'success',{kind:reason?'evidence_failed':'evidence_delivered',reportId:r.id,agentId:r.agentId,...(reason?{reason}:{})})}}
function cancelEvidenceReports(s){const store=worldReports.get(s);if(store){for(const r of store.cancel('evidence',s))logOwnedReport(s,'evidence',r);return}for(const r of (s.evidenceReports||[]).filter(x=>x.status==='pending')){r.status='failed';r.reason='run_ended';r.appliedTick=s.tick;log(s,'扫描报告未送达（实验结束）','warning',{kind:'evidence_failed',reportId:r.id,agentId:r.agentId,reason:'run_ended'})}}
function nativeMessages(s,rules){
 const network=s.communication,c=network.config,packets=network.queue.map(packet=>{const via=packet.via||[],hop=packet.hop??0,route=[packet.from,...via,packet.to],source=route[hop],destination=route[hop+1],from=s.agents.find(a=>a.id===source),to=s.agents.find(a=>a.id===destination),unavailable=!from||!to||from.disabled||to.disabled||hop>0&&!Relay.ready(from)||hop<via.length&&!Relay.ready(to);return {id:packet.id,source,hop,viaLength:via.length,dueTick:packet.dueTick,expiresTick:packet.expiresTick,txRemaining:packet.txRemaining??null,size:new TextEncoder().encode(packet.text).length,rate:from?.communicationBytesPerTick??c.bytesPerTick??null,relayRate:to?.communicationBytesPerTick??c.bytesPerTick??null,unavailable,interrupted:(network.outages||[]).some(o=>(o.agentId===source||o.agentId===destination)&&s.tick<=o.untilTick),outOfRange:!unavailable&&Math.hypot(from.x-to.x,from.y-to.y)>Math.min(from.communicationRange??c.range,to.communicationRange??c.range),obstructed:!unavailable&&!!c.lineOfSight&&!Sensors.visible(Sensors.position(from,s.heightfield),Sensors.position(to,s.heightfield),Infinity,worldObstacles(s),s.heightfield)}});
 const result=rules.tick(s,packets),states=['waiting','relayed','delivered','failed'],reasons=['expired','unavailable','interrupted','out_of_range','obstructed','dropped'];if(!Array.isArray(result)||result.length!==packets.length)throw Error('invalid native message result');
 for(let i=0;i<result.length;i++){const r=result[i],p=packets[i];if(!r||r.id!==p.id||!Number.isSafeInteger(r.hop)||r.hop<p.hop||r.hop>p.hop+1||r.hop>p.viaLength||!Number.isSafeInteger(r.dueTick)||r.dueTick<0||!(r.txRemaining===null||Number.isSafeInteger(r.txRemaining)&&r.txRemaining>=0)||typeof r.transmitted!=='boolean'||!states.includes(r.state)||(r.state==='failed'?!reasons.includes(r.reason):r.reason!==null)||r.state==='relayed'&&r.hop!==p.hop+1||['delivered','failed'].includes(r.state)&&r.hop!==p.hop)throw Error('invalid native message result')}
 const waiting=[],relayed=[];for(let i=0;i<result.length;i++){const r=result[i],p=packets[i],packet=network.queue[i],via=packet.via||[],source=p.source,destination=[packet.from,...via,packet.to][p.hop+1];packet.dueTick=r.dueTick;if(r.txRemaining===null)delete packet.txRemaining;else packet.txRemaining=r.txRemaining;if(r.hop!==p.hop)packet.hop=r.hop;
  if(r.transmitted)log(s,`消息 ${packet.id} 完成第 ${p.hop+1} 跳发送`,'info',{kind:'message_hop_transmitted',messageId:packet.id,hop:p.hop+1,from:source,to:destination,bytes:p.size});
  if(r.hop!==p.hop){const to=s.agents.find(a=>a.id===destination);log(s,`消息 ${packet.id} 经 ${to.name} 中继`,'info',{kind:'message_relayed',messageId:packet.id,relay:destination,hop:r.hop,from:packet.from,to:packet.to})}
  if(r.state==='waiting')waiting.push(packet);else if(r.state==='relayed')relayed.push(packet);else if(r.state==='delivered'){const inbox=network.inboxes[packet.to];inbox.push({...packet,receivedTick:s.tick});if(inbox.length>20)inbox.shift();log(s,`消息 ${packet.id} 已送达`,'success',{kind:'message_delivered',messageId:packet.id,from:packet.from,to:packet.to})}
  else log(s,`消息 ${packet.id} 未送达（${{expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',out_of_range:'超出范围',obstructed:'视线遮挡',dropped:'丢包'}[r.reason]}）`,'warning',{kind:'message_failed',messageId:packet.id,from:packet.from,to:packet.to,reason:r.reason,...(via.length?{hop:p.hop+1,hopFrom:source,hopTo:destination}:{})});
 }network.queue=waiting.concat(relayed);
}
function processPeerMessages(s,store){
 const owned=peerEventsContext(s),obstructions=owned?null:s.communication.queue.map(packet=>{const route=[packet.from,...(packet.via||[]),packet.to],hop=packet.hop??0,from=s.agents.find(a=>a.id===route[hop]),to=s.agents.find(a=>a.id===route[hop+1]);return {id:packet.id,obstructed:!!s.communication.config.lineOfSight&&!!from&&!!to&&!Sensors.visible(Sensors.position(from,s.heightfield),Sensors.position(to,s.heightfield),Infinity,worldObstacles(s),s.heightfield)}});
 const effects=store.advance(s,obstructions,owned);if(effects.published)return;for(const effect of effects){const {packet,hop,source,destination,transmitted,state,reason}=effect;
  if(transmitted)log(s,`消息 ${packet.id} 完成第 ${hop+1} 跳发送`,'info',{kind:'message_hop_transmitted',messageId:packet.id,hop:hop+1,from:source,to:destination,bytes:new TextEncoder().encode(packet.text).length});
  if((packet.hop??0)!==hop){const to=s.agents.find(a=>a.id===destination);log(s,`消息 ${packet.id} 经 ${to.name} 中继`,'info',{kind:'message_relayed',messageId:packet.id,relay:destination,hop:packet.hop,from:packet.from,to:packet.to})}
  if(state==='delivered')log(s,`消息 ${packet.id} 已送达`,'success',{kind:'message_delivered',messageId:packet.id,from:packet.from,to:packet.to});
  else if(state==='failed')log(s,`消息 ${packet.id} 未送达（${{expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',out_of_range:'超出范围',obstructed:'视线遮挡',dropped:'丢包'}[reason]}）`,'warning',{kind:'message_failed',messageId:packet.id,from:packet.from,to:packet.to,reason,...(packet.via?.length?{hop:hop+1,hopFrom:source,hopTo:destination}:{})});
 }
}
function processMessages(s){const store=worldPeers.get(s);if(store){processPeerMessages(s,store);return}const rules=communicationRuleProviders.get(s);if(rules){nativeMessages(s,rules);return}const network=s.communication,c=network.config,waiting=[],relayed=[],txBudget=new Map();
 for(const packet of network.queue){let reason=null;const via=packet.via||[],hop=packet.hop??0,route=[packet.from,...via,packet.to],source=route[hop],destination=route[hop+1],rate=s.agents.find(a=>a.id===source)?.communicationBytesPerTick??c.bytesPerTick;
  if(s.tick>packet.expiresTick)reason='expired';else if(rate!==undefined&&packet.txRemaining!==undefined){const remaining=txBudget.has(source)?txBudget.get(source):rate,amount=Math.min(remaining,packet.txRemaining);packet.txRemaining-=amount;txBudget.set(source,remaining-amount);if(packet.txRemaining>0){packet.dueTick=s.tick+c.delay+Math.ceil(packet.txRemaining/rate)-1;waiting.push(packet);continue}delete packet.txRemaining;packet.dueTick=s.tick+c.delay-1;log(s,`消息 ${packet.id} 完成第 ${hop+1} 跳发送`,'info',{kind:'message_hop_transmitted',messageId:packet.id,hop:hop+1,from:source,to:destination,bytes:new TextEncoder().encode(packet.text).length})}
  if(!reason&&s.tick<packet.dueTick){waiting.push(packet);continue}else if(!reason){const from=s.agents.find(a=>a.id===source),to=s.agents.find(a=>a.id===destination);if(!from||!to||from.disabled||to.disabled||hop>0&&!Relay.ready(from)||hop<via.length&&!Relay.ready(to))reason='unavailable';else if((network.outages||[]).some(o=>(o.agentId===source||o.agentId===destination)&&s.tick<=o.untilTick))reason='interrupted';else if(Math.hypot(from.x-to.x,from.y-to.y)>Math.min(from.communicationRange??c.range,to.communicationRange??c.range))reason='out_of_range';else if(c.lineOfSight&&!Sensors.visible(Sensors.position(from,s.heightfield),Sensors.position(to,s.heightfield),Infinity,worldObstacles(s),s.heightfield))reason='obstructed';else if(messageRoll(s.seed,packet.id+hop*3000000)<c.lossRate)reason='dropped';else if(hop<via.length){packet.hop=hop+1;packet.dueTick=s.tick+c.delay;const relayRate=to.communicationBytesPerTick??c.bytesPerTick;if(relayRate!==undefined){packet.txRemaining=new TextEncoder().encode(packet.text).length;packet.dueTick+=Math.ceil(packet.txRemaining/relayRate)-1;relayed.push(packet)}else waiting.push(packet);log(s,`消息 ${packet.id} 经 ${to.name} 中继`,'info',{kind:'message_relayed',messageId:packet.id,relay:destination,hop:hop+1,from:packet.from,to:packet.to})}else{const inbox=network.inboxes[packet.to];inbox.push({...packet,receivedTick:s.tick});if(inbox.length>20)inbox.shift();log(s,`消息 ${packet.id} 已送达`,'success',{kind:'message_delivered',messageId:packet.id,from:packet.from,to:packet.to})}}
  if(reason)log(s,`消息 ${packet.id} 未送达（${{expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',out_of_range:'超出范围',obstructed:'视线遮挡',dropped:'丢包'}[reason]}）`,'warning',{kind:'message_failed',messageId:packet.id,from:packet.from,to:packet.to,reason,...(via.length?{hop:hop+1,hopFrom:source,hopTo:destination}:{})});
 }network.queue=waiting.concat(relayed);
}
// Dispatcher commands use the same delay/loss/TTL parameters but an abstract central link, not the peer-to-peer range model.
function enqueueDispatches(s){
 const net=s.communication;
 for(const t of orderedReady(s)){
  if(net.dispatchQueue.some(p=>p.taskId===t.id))continue;
  const obs=dispatchCandidates(s,t),alternatives=obs.candidates.filter(a=>a.id!==net.dispatchAvoid[t.id]);
  const agentId=choose({...obs,candidates:alternatives.length?alternatives:obs.candidates},s.policy);if(!agentId)continue;
  const store=worldDispatches.get(s),context=dispatchEventsContext(s),packet=store&&context&&typeof store.enqueueEvents==='function'?store.enqueueEvents({taskId:t.id,agentId,observedTick:s.tick},s.tick,context):store?store.enqueue({taskId:t.id,agentId,observedTick:s.tick},s.tick):{id:net.nextDispatchId++,taskId:t.id,agentId,observedTick:s.tick,dueTick:s.tick+net.config.delay,expiresTick:s.tick+net.config.ttl},id=packet.id;if(!store)net.dispatchQueue.push(packet);
  if(!packet.published)log(s,`任务「${t.name}」指令发往 ${agentId}`,'info',{kind:'dispatch_sent',dispatchId:id,taskId:t.id,agentId});
 }
}
function processDispatches(s){
 const net=s.communication,store=worldDispatches.get(s),context=dispatchEventsContext(s),owned=context&&typeof store?.readyEvents==='function'&&typeof store?.settleEvents==='function',waiting=[],outcomes=owned?store.readyEvents(s,context):store?store.ready(s):centralOutcomes(s,net.dispatchQueue,1000000);let index=0;
 for(const p of net.dispatchQueue){
  const outcome=outcomes?.[index++];if(outcomes?outcome==='waiting':s.tick<p.dueTick&&s.tick<=p.expiresTick){waiting.push(p);continue}
  if(owned){const result=store.settleEvents(p.id,s.tick,context);if(result.assigned)refreshPerceptions(s);continue}
  let reason=null;const a=s.agents.find(x=>x.id===p.agentId);
  if(outcomes)reason=outcome==='delivered'?null:outcome;else if(s.tick>p.expiresTick)reason='expired';else if(!a||a.disabled)reason='unavailable';else if((net.outages||[]).some(o=>o.agentId===p.agentId&&s.tick<=o.untilTick))reason='interrupted';else if(messageRoll(s.seed,p.id+1000000)<net.config.lossRate)reason='dropped';
  if(p.actor==='external')reason=finishExternalDispatch(s,p,reason);else if(!reason){const result=submitDecision(s,{requestId:'network-'+p.id,taskId:p.taskId,agentId:p.agentId,observedTick:p.observedTick},'network');if(!result.ok||result.decision.status!=='accepted')reason=result.reason||result.decision.reason;}
  if(store&&p.actor!=='external')store.settle(p.id,reason,s.tick);
  if(reason){if(!store&&p.actor!=='external')net.dispatchAvoid[p.taskId]=p.agentId;log(s,`任务指令未送达或被拒绝（${({expired:'过期',unavailable:'设备不可用',interrupted:'通信中断',dropped:'丢包',stale_observation:'观察过时',not_available:'任务或设备不可用',decision_limit:'决策数量达到上限'}[reason]||reason)}）`,'warning',{kind:'dispatch_failed',dispatchId:p.id,taskId:p.taskId,agentId:p.agentId,reason})}
  else{if(!store&&p.actor!=='external')delete net.dispatchAvoid[p.taskId];log(s,'任务指令已送达并接受','success',{kind:'dispatch_delivered',dispatchId:p.id,taskId:p.taskId,agentId:p.agentId})}
 }
 if(!store)net.dispatchQueue=waiting;
}
function cancelDispatches(s,reason='run_ended'){const store=worldDispatches.get(s),context=dispatchEventsContext(s);if(context&&typeof store?.cancelEvents==='function'){store.cancelEvents(reason,s.tick,context);return}for(const p of s.communication.dispatchQueue||[]){if(!store&&p.actor==='external'){const d=s.decisions.find(x=>x.actor==='external'&&x.requestId===p.requestId);if(d&&d.status==='pending'){d.status='failed';d.reason=reason;d.appliedTick=s.tick}}log(s,reason==='mode_changed'?'任务指令未送达（指挥方式切换）':'任务指令未送达（实验结束）','warning',{kind:'dispatch_failed',dispatchId:p.id,taskId:p.taskId,agentId:p.agentId,reason})}if(store)store.cancel(reason,s.tick);else s.communication.dispatchQueue=[]}
function cancelMessages(s){for(const packet of s.communication.queue)log(s,`消息 ${packet.id} 未送达（实验结束）`,'warning',{kind:'message_failed',messageId:packet.id,from:packet.from,to:packet.to,reason:'run_ended'});const store=worldPeers.get(s);if(store)store.cancel(s.tick);else s.communication.queue=[]}
function hasDirectionalMove(s,a) {
 return a.status==='manual'&&s.actions.some(action=>action.agentId===a.id&&action.direction&&action.status==='accepted');
}
function directionalMotionSupported(s) {
 return !worldActions.has(s)&&!taskRuleProviders.has(s)&&s.physicsMode==='kinematic';
}
function straightDestination(s,a,end) {
 const start=[a.x,a.y],size=s.worldSize??100;
 const air=Sensors.isAir(a),position=Sensors.position(a,s.heightfield);
 const blocks=air?null:planningObstacles(s,worldObstacles(s),a);
 const clear=([x,y])=>air?Flight.clear(s,position,{x,y,z:position.z})
  :Nav.clearSegment(start,[x,y],blocks,.8,size);
 if(clear(end))return end;
 if(!clear(start))return start;
 let low=0,high=1;
 const point=t=>[start[0]+(end[0]-start[0])*t,start[1]+(end[1]-start[1])*t];
 for(let i=0;i<36;i++){const mid=(low+high)/2;if(clear(point(mid)))low=mid;else high=mid}
 const distance=Math.hypot(end[0]-start[0],end[1]-start[1]);
 return point(Math.max(0,low-.001/distance));
}
function directionalResult(a,direction) {
 const completedM=Math.min(direction.distanceM,Math.hypot(a.x-direction.start.x,a.y-direction.start.y));
 return {position:{x:a.x,y:a.y},completedM,remainingM:Math.max(0,direction.distanceM-completedM)};
}
function roverSurveySupported(s){
 return !taskRuleProviders.has(s)&&!worldActions.has(s);
}
function taskOperationsSupported(s){
 return s.executionMode==='primitive'&&roverSurveySupported(s)&&!worldTasks.has(s)&&!worldResources.has(s);
}
function sampleSlotsFull(s,t,a){
 return t.behavior==='sample'&&taskOperationsSupported(s)&&Operations.canSample(a)&&Operations.sampleFull(s,a.id);
}
function surveyPassable(s,a){
 const blocks=planningObstacles(s,worldObstacles(s),a);
 return (from,to)=>Nav.clearSegment(from,to,blocks,.8,s.worldSize??100)&&Surface.clearSegment(s.surfaceDomain,'ground',from,to);
}
function sameMove(action,input,control) {
 if(control)return !!action.flight?.control&&Object.entries(control).every(([key,value])=>action.flight.control[key]===value);
 if(input.direction!==undefined)return action.direction?.bearingDeg===input.direction.bearingDeg&&action.direction.distanceM===input.direction.distanceM;
 if(input.vertical!==undefined)return action.flight?.deltaM===input.vertical.deltaM;
 return !action.direction&&!action.flight?.control&&action.flight?.deltaM===undefined&&
  ['x','y','z'].every(axis=>action.target[axis]===input.target[axis]);
}
function submitEquipmentCommand(s,agentId,input){
 if(typeof input?.objectId!=='string'||!input.objectId)return {ok:false,reason:'invalid_equipment_command'};
 const spec=Maintenance.orderDefinitions(s.sceneId).find(order=>order.equipmentId===input.objectId);
 if(!spec)return {ok:false,reason:'equipment_not_found'};
 const {operation,params,requestId,assignmentId,targetTick,expiresTick}=input;
 const primitive=s.executionMode==='primitive', workOperation=params?.workOperation;
 if(operation!=='execute'||!params||typeof params!=='object'||Array.isArray(params)||
    Object.keys(params).some(k=>!['stage','workOperation'].includes(k))||
    (primitive?typeof workOperation!=='string'||!workOperation:workOperation!==undefined)||
    typeof params.stage!=='string'||!Object.hasOwn(spec.tasks,params.stage)||!Number.isSafeInteger(assignmentId)||assignmentId<1||
    typeof requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(requestId)||!Number.isSafeInteger(targetTick)||!Number.isSafeInteger(expiresTick))
  return {ok:false,reason:'invalid_equipment_command'};
 if(!primitive&&s.executionMode!=='agent')return {ok:false,reason:'agent_execution_required'};
 const taskId=spec.tasks[params.stage],prior=s.actions.find(action=>action.agentId===agentId&&action.requestId===requestId);
 let actionOperation=prior?.operation;
 let receipt=s.events.find(e=>e.kind==='maintenance_command_submitted'&&e.agentId===agentId&&e.requestId===requestId);
 if(prior){
  if(!receipt||receipt.objectId!==spec.equipmentId||receipt.stage!==params.stage||receipt.assignmentId!==assignmentId||receipt.workOperation!==workOperation)
   return {ok:false,reason:'request_id_conflict'};
 }else{
  if(s.done)return {ok:false,reason:'world_finished'};
  const task=s.tasks.find(t=>t.id===taskId&&t.behavior===params.stage&&t.status==='active'&&t.assignee===agentId);
  if(!task)return {ok:false,reason:'task_not_assigned'};
  if(task.assignmentId!==assignmentId)return {ok:false,reason:'assignment_changed'};
  const assignedTasks=primitive?observe(s,agentId)?.assignedTasks:undefined;
  const observed=assignedTasks?.find(t=>t.id===taskId);
  if(observed&&!observed.withinReach)return {ok:false,reason:'out_of_reach'};
  if(observed?.workOperation?.reason)return {ok:false,reason:observed.workOperation.reason};
  const offer=Maintenance.equipmentCommands(s,agentId,assignedTasks).find(c=>c.taskId===taskId);
  if(!offer)return {ok:false,reason:'task_execution_busy'};
  if(offer.workOperation!==workOperation)return {ok:false,reason:'operation_out_of_order'};
  actionOperation=observed?.workOperation?.operation;
 }
 const result=submitAction(s,agentId,{requestId,type:primitive?'work_task':'execute_task',taskId,targetTick,expiresTick,
  ...(actionOperation?{operation:actionOperation}:{})});
 if(!result.ok)return result;
 if(!result.duplicate){
  log(s,'已提交设备工单命令','info',{kind:'maintenance_command_submitted',objectId:spec.equipmentId,
   orderId:spec.id,stage:params.stage,taskId,assignmentId,agentId,requestId,...(primitive?{workOperation}:{})});
  receipt=s.events.at(-1);
 }
 return {...result,command:Maintenance.commandReceipts(s,[receipt])[0]};
}

// Actions are submitted as intentions. The world validates them again when due.
function submitAction(s,agentId,input){
 const a=s.agents.find(x=>x.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};
 if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||!['move','scan','charge','execute_task','work_task','rescue'].includes(input.type)||!Number.isSafeInteger(input.targetTick)||!Number.isSafeInteger(input.expiresTick))return {ok:false,reason:'invalid_action'};
 const operation=input.operation;
 if(operation!==undefined&&(input.type!=='work_task'||!Operations.valid(operation)))return {ok:false,reason:'invalid_action'};
 if(operation!==undefined&&!taskOperationsSupported(s))return {ok:false,reason:'task_operations_unavailable'};
 const survey=input.survey===undefined?null:Survey.input(input.survey,s,a);
 if(input.survey!==undefined&&(input.type!=='scan'||!survey||input.taskId!==undefined))return {ok:false,reason:'invalid_action'};
 if(survey&&!roverSurveySupported(s))return {ok:false,reason:'rover_survey_unavailable'};
 if(survey&&!Survey.supported(a))return {ok:false,reason:'missing_capability'};
 const relative=input.direction!==undefined,vertical=input.vertical!==undefined,spatial=input.target?.z!==undefined;
 const control=input.flightControl===undefined?null:Flight.controlInput(input.flightControl,s.worldSize??100);
 if(input.flightControl!==undefined&&(!control||input.type!=='move'||relative||vertical||input.target!==undefined||input.taskId!==undefined))return {ok:false,reason:'invalid_action'};
 if((vertical||spatial)&&(input.type!=='move'||relative||input.taskId!==undefined))return {ok:false,reason:'invalid_action'};
 if(vertical&&(input.target!==undefined||!input.vertical||Object.keys(input.vertical).length!==1||!Flight.validDelta(input.vertical.deltaM)))return {ok:false,reason:'invalid_action'};
 if(spatial&&(!Number.isFinite(input.target.z)||input.target.z< -8||input.target.z>45))return {ok:false,reason:'invalid_action'};
 if((vertical||spatial||control)&&(!Sensors.isAir(a)||!directionalMotionSupported(s)))return {ok:false,reason:'flight_motion_unavailable'};
 if(relative&&(input.type!=='move'||input.target!==undefined||input.taskId!==undefined||!Device.validDirection(a,input.direction)))return {ok:false,reason:'invalid_action'};
 if(relative&&!directionalMotionSupported(s))return {ok:false,reason:'directional_motion_unavailable'};
 if(input.type==='move'&&!relative&&!vertical&&!control&&(!input.target||!Number.isFinite(input.target.x)||!Number.isFinite(input.target.y)||input.target.x<0||input.target.x>(s.worldSize??100)||input.target.y<0||input.target.y>(s.worldSize??100))||['scan','charge'].includes(input.type)&&input.target!==undefined||['execute_task','work_task'].includes(input.type)&&(typeof input.taskId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.taskId)||input.target!==undefined))return {ok:false,reason:'invalid_action'};
 if(input.type==='rescue'&&(!/^[A-Za-z0-9_-]{1,64}$/.test(input.targetAgentId||'')||input.targetAgentId===agentId||!Number.isSafeInteger(input.faultGeneration)||input.faultGeneration<1||!Number.isSafeInteger(input.observedTick)||input.observedTick<0||input.observedTick>s.tick||input.target!==undefined||input.taskId!==undefined)||input.type!=='rescue'&&['targetAgentId','observedTick','faultSeq','faultGeneration'].some(k=>input[k]!==undefined)||input.type==='rescue'&&input.faultSeq!==undefined)return {ok:false,reason:'invalid_action'};
 const existing=s.actions.find(x=>x.agentId===agentId&&x.requestId===input.requestId);
 if(existing){const same=existing.type===input.type&&existing.targetTick===input.targetTick&&existing.expiresTick===input.expiresTick&&(input.type==='rescue'&&existing.targetAgentId===input.targetAgentId&&existing.observedTick===input.observedTick&&existing.faultGeneration===input.faultGeneration||input.type==='charge'||input.type==='scan'&&JSON.stringify(existing.survey??null)===JSON.stringify(survey)||['execute_task','work_task'].includes(input.type)&&existing.taskId===input.taskId&&existing.operation===operation||input.type==='move'&&sameMove(existing,input,control));return same?{ok:true,duplicate:true,action:clone(existing)}:{ok:false,reason:'request_id_conflict'}}
 if(s.done)return {ok:false,reason:'world_finished'};if(input.targetTick<=s.tick||input.expiresTick<input.targetTick||input.expiresTick>s.tick+100)return {ok:false,reason:'invalid_schedule'};if(s.actions.length>=1000)return {ok:false,reason:'action_limit'};
 // A second work intention must not advance the phase of a scheduled equipment command.
 if(input.type==='work_task'&&s.actions.some(a=>a.agentId===agentId&&a.taskId===input.taskId&&['pending','accepted'].includes(a.status)&&
   s.events.some(e=>e.kind==='maintenance_command_submitted'&&e.agentId===agentId&&e.requestId===a.requestId)))return {ok:false,reason:'task_execution_busy'};
 if(input.type==='rescue'&&!observe(s,agentId)?.memory.some(c=>c.kind==='agent'&&c.id===input.targetAgentId&&c.status==='fault'&&c.observedTick===input.observedTick&&c.faultGeneration===input.faultGeneration))return {ok:false,reason:'fault_not_observed'};
 const fault=input.type==='rescue'?Rescue.faultAt(s.events,input.targetAgentId,input.observedTick):null;if(input.type==='rescue'&&(!fault||!s.agents.some(a=>a.id===input.targetAgentId)))return {ok:false,reason:'fault_not_observed'};
 const assignment=operation===undefined?null:s.tasks.find(t=>t.id===input.taskId&&t.status==='active'&&t.assignee===agentId);
 if(operation!==undefined&&!assignment)return {ok:false,reason:'task_not_assigned'};
 const direction=relative?{bearingDeg:input.direction.bearingDeg,distanceM:input.direction.distanceM,start:{x:a.x,y:a.y}}:null;
 const [x,y]=direction?straightDestination(s,a,Device.directionTarget(a,direction)):[input.target?.x,input.target?.y];
 const start=vertical||spatial||control?Sensors.position(a,s.heightfield):null;
 let target={x,y};
 if(vertical)target={...start,z:start.z+input.vertical.deltaM};
 else if(spatial)target.z=input.target.z;
 else if(control)target=control.mode==='land'?{x:control.x,y:control.y,z:start.z}:start;
 const flight=start?{start,...(vertical?{deltaM:input.vertical.deltaM}:{}),...(control?{control}:{})}:null;
 const held=control?.mode==='hover'?{heldTicks:0,remainingTicks:control.durationTicks}:{};
 let action={agentId,requestId:input.requestId,type:input.type,...(survey?{survey}:{}),...(operation!==undefined?{operation,operationAssignmentId:assignment.assignmentId}:{}),...(direction?{direction,result:directionalResult(a,direction)}:{}),
  ...(flight?{flight,result:{position:start,completedM:0,remainingM:Flight.distance(start,target),...held}}:{}),...(fault?{targetAgentId:input.targetAgentId,observedTick:input.observedTick,faultGeneration:input.faultGeneration,faultSeq:fault.seq}:{}),...(input.type==='move'?{target}:['execute_task','work_task'].includes(input.type)?{taskId:input.taskId}:{}),targetTick:input.targetTick,expiresTick:input.expiresTick,submittedTick:s.tick,status:'pending'};action=appendAction(s,action);log(s,`${a.name} 提交${({scan:'扫描',charge:'补能',move:'移动',execute_task:'执行任务',work_task:'执行作业',rescue:'现场救援'})[input.type]}意图`,'info',{kind:'action_submitted',agentId,requestId:action.requestId,actionType:input.type});return {ok:true,duplicate:false,action:clone(action)};
}
function actionStatus(s,action,status,reason){setAction(s,action,{status,updatedTick:s.tick,...(reason?{reason}:{})});logActionStatus(s,action,status,reason)}
function logActionStatus(s,action,status,reason){const a=s.agents.find(x=>x.id===action.agentId);log(s,`${a.name} 的${({scan:'扫描',charge:'补能',move:'移动',execute_task:'执行任务',work_task:'执行作业',rescue:'现场救援'})[action.type]}动作${{accepted:'已接受',completed:'已完成',rejected:'被拒绝',failed:'已失败',cancelled:'已取消'}[status]}`,(status==='completed'?'success':['rejected','failed','cancelled'].includes(status)?'warning':'info'),{kind:'action_'+status,agentId:action.agentId,requestId:action.requestId,actionType:action.type,...(reason?{reason}:{})})}
function actionLifecycleComponents(s){
 const binding=worldActions.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),tasks=worldTasks.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 return typeof binding?.store.lifecycle==='function'&&execution&&environment&&resources&&tasks&&control&&ledger?{binding,args:[execution.store,environment,resources,tasks,control,ledger,s.tick]}:null;
}
function logCancelledWait(s,a,wait){log(s,`${a.name} 结束道路等待`,'info',{kind:'roadblock_wait_ended',agentId:a.id,roadblockId:wait.roadblockId,startedTick:wait.startedTick,outcome:'cancelled'})}
function ownedCancelAction(s,action,a){
 const components=actionLifecycleComponents(s);if(!components)return null;const index=components.binding.indices.get(action);if(index===undefined)throw Error('world action unavailable');
 const result=components.binding.store.lifecycle('cancel',index,...components.args);if(!result||typeof result.ok!=='boolean')throw Error('invalid native cancellation result');
 if(!result.ok)return {ok:false,reason:result.reason};if(result.duplicate)return {ok:true,duplicate:true,action:clone(action)};
 if(!result.published){if(result.clearedWait)logCancelledWait(s,a,result.clearedWait);logActionStatus(s,action,'cancelled','cancel_requested')}refreshPerceptions(s);return {ok:true,duplicate:false,action:clone(action)};
}
function ownedSettleTravel(s,action,a){
 const components=actionLifecycleComponents(s);if(!components)return false;const index=components.binding.indices.get(action);if(index===undefined)throw Error('world action unavailable');
 const effects=components.binding.store.lifecycle('travel',index,...components.args);
 if(effects.published)return true;
 for(const effect of effects){
  if(effect.kind==='action_completed')logActionStatus(s,action,'completed');
  else if(effect.kind==='action_failed')logActionStatus(s,action,'failed',effect.reason);
  else if(effect.kind==='part_dropped')log(s,'运输中断，备件留在当前位置','warning',{kind:'part_dropped',agentId:a.id,taskId:effect.taskId});
  else if(effect.kind==='energy_depleted'){if(effect.taskId)incrementWorldCounter(s,'replans');log(s,effect.returning?`${a.name} 返程时电量耗尽`:`${a.name} 电量耗尽${effect.taskId?'，任务重新分配':''}`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:effect.actionId,...(effect.taskId?{taskId:effect.taskId}:{})})}
  else throw Error('invalid native travel effect');
 }return true;
}
// Cancel one agent's intent without revoking its task or undoing completed work.
function cancelAction(s,agentId,requestId){
 const a=s.agents.find(x=>x.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};
 if(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(requestId))return {ok:false,reason:'invalid_request_id'};
 const action=s.actions.find(x=>x.agentId===agentId&&x.requestId===requestId);if(!action)return {ok:false,reason:'action_not_found'};
 const native=ownedCancelAction(s,action,a);if(native)return native;
 if(action.status==='cancelled'&&action.reason==='cancel_requested')return {ok:true,duplicate:true,action:clone(action)};
 if(!['pending','accepted'].includes(action.status))return {ok:false,reason:'action_not_cancellable'};if(s.done)return {ok:false,reason:'world_finished'};
 if(action.status==='accepted'){
  if(['execute_task','work_task'].includes(action.type)){const task=s.tasks.find(t=>t.id===action.taskId&&t.status==='active'&&t.assignee===agentId);if(!task||a.status!=='working'||a.disabled)return {ok:false,reason:'action_state_conflict'};setAgentExecution(s,a,{status:'assigned'});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{progressWaypoint:''})}
  else {if(a.status!=='manual'||a.disabled)return {ok:false,reason:'action_state_conflict'};const task=action.resumeTaskId&&s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===agentId);if(a.roadblockWait?.owner?.kind==='action'&&a.roadblockWait.owner.requestId===requestId)clearRoadblockWait(s,a,'cancelled');setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{status:task?'assigned':'idle'});if(task&&action.type==='charge'&&s.executionMode==='agent')setAgentExecution(s,a,{taskNeedsRoute:true})}
 }
 actionStatus(s,action,'cancelled','cancel_requested');refreshPerceptions(s);return {ok:true,duplicate:false,action:clone(action)};
}
function ownedActivateAction(s,action,a){
 const binding=worldActions.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),tasks=worldTasks.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 if(typeof binding?.store.activate!=='function'||!execution||!environment||!resources||!tasks||!control||!ledger)return false;
 const index=binding.indices.get(action);if(index===undefined)throw Error('world action unavailable');
 const result=binding.store.activate(index,execution.store,environment,resources,tasks,control,ledger,s.tick);
 if(!result||!['accepted','rejected'].includes(result.status)||!(result.reason===null||typeof result.reason==='string'))throw Error('invalid native action activation effects');
 if(result.published)return true;
 const cleared=result.clearedWait,started=result.startedWait;
 if(cleared)log(s,`${a.name} 结束道路等待`,'info',{kind:'roadblock_wait_ended',agentId:a.id,roadblockId:cleared.roadblockId,startedTick:cleared.startedTick,outcome:'cancelled'});
 logActionStatus(s,action,result.status,result.reason);
 if(started)log(s,`${a.name} 道路不可达，等待封闭解除`,'warning',{kind:'roadblock_wait_started',agentId:a.id,roadblockId:started.roadblockId,goal:started.goal.slice(),mode:started.mode});return true;
}
function activateActions(s){for(const action of s.actions.filter(x=>x.status==='pending')){if(s.tick<action.targetTick)continue;const a=s.agents.find(x=>x.id===action.agentId);if(ownedActivateAction(s,action,a))continue;if(action.type==='rescue'){const target=s.agents.find(t=>t.id===action.targetAgentId),reachable=target&&taskReachable(s,a,{target:[target.x,target.y]});const reason=s.tick>action.expiresTick?'expired':a.disabled||a.status!=='idle'?'agent_unavailable':a.battery<=5?'low_battery':Rescue.reason(s,a,action,reachable);if(reason){actionStatus(s,action,'rejected',reason);continue}setAgentExecution(s,a,{status:'manual',route:[]});setAction(s,action,{progress:0});actionStatus(s,action,'accepted');continue}const rules=taskRuleProviders.get(s),actionTask=s.tasks.find(t=>t.id===action.taskId),assignedTask=a.status==='assigned'?s.tasks.find(t=>t.status==='active'&&t.assignee===a.id):null;let reason=null;if(rules){const reachable=action.type==='work_task'&&!!actionTask&&taskReachable(s,a,actionTask);reason=rules.checkAction(s,action,a,actionTask,assignedTask,reachable);if(reason!==null&&!['expired','agent_execution_disabled','agent_unavailable','task_not_assigned','low_battery','out_of_reach','battery_sufficient','missing_capability'].includes(reason))throw Error('invalid native action rule result')}
 if(action.type==='execute_task'||action.type==='work_task'){const t=actionTask;if(!rules&&s.tick>action.expiresTick)reason='expired';else if(!rules&&s.executionMode!==(action.type==='work_task'?'primitive':'agent'))reason='agent_execution_disabled';else if(!rules&&a.disabled)reason='agent_unavailable';else if(!rules&&(!t||t.status!=='active'||t.assignee!==a.id||a.status!=='assigned'))reason='task_not_assigned';else if(!rules&&a.battery<=5)reason='low_battery';else if(!rules&&action.type==='work_task'&&!taskReachable(s,a,t))reason='out_of_reach';
 if(!reason&&action.type==='work_task'){
  if(action.operation)reason=action.operationAssignmentId===t.assignmentId?Operations.operationBlock(s,t,a,action.operation):'assignment_changed';
  else if(sampleSlotsFull(s,t,a))reason='sample_slots_full';
  else if(t.operationState)reason='operation_required';
 }
 let resumeRoute=null,waitGoal=null;if(!reason&&action.type==='execute_task'&&a.taskNeedsRoute){const goal=taskWaypoint(s,t);resumeRoute=goal&&routeBetween(s,a,goal,3.7);if(!resumeRoute){const baseline=goal&&!Sensors.isAir(a)&&s.roadblocks?.length?(s.surfaceDomain?surfaceRoute(s,a,[a.x,a.y],goal,3.7,s.obstacles):planNavigation(s,[a.x,a.y],goal,planningObstacles(s,s.obstacles,a),effectiveTerrain(s),s.navigation??'distance')):null;if(baseline)waitGoal=goal;else reason='unreachable_target'}}if(reason){actionStatus(s,action,'rejected',reason);continue}if(a.taskNeedsRoute&&action.type==='execute_task'){setAgentExecution(s,a,{route:resumeRoute||[]});setAgentExecution(s,a,{taskNeedsRoute:null})}if(action.operation)setAction(s,action,{progress:0});
 setAgentExecution(s,a,{status:'working'});actionStatus(s,action,'accepted');if(waitGoal)startRoadblockWait(s,a,waitGoal,s.roadblocks[0].id);continue}
 const assignedMove=action.type==='move'&&s.executionMode==='primitive'&&!!assignedTask,assignedCharge=action.type==='charge'&&['agent','primitive'].includes(s.executionMode)&&!!assignedTask;if(!rules&&s.tick>action.expiresTick)reason='expired';else if(!rules&&(a.disabled||a.status!=='idle'&&!assignedMove&&!assignedCharge))reason='agent_unavailable';else if(!rules&&a.battery<=5&&action.type!=='charge'&&(action.flight?.control?.mode!=='land'||a.battery<=0))reason='low_battery';else if(!rules&&action.type==='charge'&&a.battery>=80)reason='battery_sufficient';else if(!rules&&action.type==='scan'&&!action.survey&&!a.capabilities.some(c=>c==='inspect'||c==='confirm'))reason='missing_capability';
 if(!reason&&action.type==='move'&&!action.flight?.control&&Sensors.isAir(a)&&Flight.flightState(s,a)!=='airborne')reason='takeoff_required';
 if(!reason&&action.type==='charge'&&a.landed&&!Flight.landedAtStation(s,a))reason='takeoff_required';
 let route=null,waitGoal=null;
 if(!reason&&action.flight)reason=prepareFlight(s,a,action);
 else if(!reason&&action.direction){
  const {start}=action.direction;
  if(Math.hypot(a.x-start.x,a.y-start.y)>1e-6)reason='pose_changed';
  else{
   const [x,y]=straightDestination(s,a,Device.directionTarget(start,action.direction));
   setAction(s,action,{target:{x,y}});
   if(Math.hypot(x-a.x,y-a.y)<1e-6)reason='movement_blocked';
   else route=[[x,y]];
  }
 }else if(!reason&&['move','charge'].includes(action.type)){const goal=action.type==='charge'?s.chargingStation:[action.target.x,action.target.y];const atStation=action.type==='charge'&&Flight.landedAtStation(s,a);
 route=atStation?[]:action.type==='charge'?routeBetween(s,a,goal,2.8):routeFor(s,a,{target:goal});if(route===null){const baseline=!Sensors.isAir(a)&&s.roadblocks?.length?(s.surfaceDomain?surfaceRoute(s,a,[a.x,a.y],goal,action.type==='charge'?2.8:0,s.obstacles):planNavigation(s,[a.x,a.y],goal,planningObstacles(s,s.obstacles,a),effectiveTerrain(s),s.navigation??'distance')):null;if(baseline)waitGoal=goal;else reason='unreachable_target'}}if(reason){actionStatus(s,action,'rejected',reason);continue}if((assignedCharge||action.flight)&&a.roadblockWait)clearRoadblockWait(s,a,'cancelled');setAgentExecution(s,a,{route:route||[]});if(assignedMove||assignedCharge)setAction(s,action,{resumeTaskId:assignedTask.id});setAgentExecution(s,a,{status:'manual'});if(action.type==='scan')setAction(s,action,{progress:0});if(action.type==='charge'){setAction(s,action,{phase:'travel'});setAction(s,action,{energyAdded:0})}actionStatus(s,action,'accepted');if(waitGoal)startRoadblockWait(s,a,waitGoal,s.roadblocks[0].id)}}
// Terrain modifies only ground motion. Split each route segment at zone boundaries.
function terrainTouches(a,dx,dy,z){let lo=0,hi=1;for(const [p,d,min,max] of [[a.x,dx,z.x,z.x+z.w],[a.y,dy,z.y,z.y+z.h]]){if(d===0){if(p<min||p>max)return false}else{const t1=(min-p)/d,t2=(max-p)/d;lo=Math.max(lo,Math.min(t1,t2));hi=Math.min(hi,Math.max(t1,t2));if(lo>hi)return false}}return lo<=hi}
function terrainContact(s,a,dx,dy){const zones=effectiveTerrain(s).filter(z=>terrainTouches(a,dx,dy,z));return {inside:zones.length>0||Elevation.factor(s.heightfield,a.x+dx/2,a.y+dy/2).energyFactor>1,effects:zones.map(z=>(s.terrainEffects||[]).find(e=>e.zoneId===z.id)).filter(Boolean)}}
function terrainSegment(s,a,ux,uy,d){
 if(Sensors.isAir(a)||(!s.terrain?.length&&!s.heightfield))return {speed:1,energy:1,boundary:d,inside:false,effects:[]};
 const zones=effectiveTerrain(s),rules=taskRuleProviders.get(s),minimumStep=s.physicsMode==='rapier'?2e-5:0;let r;
 if(rules){r=rules.terrain({x:a.x,y:a.y,ux,uy,distance:d,zones:zones.map(z=>({x:z.x,y:z.y,w:z.w,h:z.h,speedFactor:z.speedFactor,energyFactor:z.energyFactor})),...(minimumStep?{minimumStep}:{})});if(!r||!Number.isFinite(r.speed)||r.speed<=0||r.speed>1||!Number.isFinite(r.energy)||r.energy<1||!Number.isFinite(r.boundary)||r.boundary<=0||r.boundary>d||!Array.isArray(r.inside)||r.inside.some((n,i)=>!Number.isSafeInteger(n)||n<0||n>=zones.length||(i>0&&n<=r.inside[i-1]))||(r.micro!==undefined&&typeof r.micro!=='boolean'))throw Error('invalid native terrain segment')}
 else{let speed=1,energy=1,boundary=d,inside=[];const px=a.x+ux*1e-7,py=a.y+uy*1e-7;
  for(const [i,z] of zones.entries()){if(px>=z.x&&px<=z.x+z.w&&py>=z.y&&py<=z.y+z.h){speed=Math.min(speed,z.speedFactor);energy=Math.max(energy,z.energyFactor);inside.push(i)}
   if(Math.abs(ux)>1e-12)for(const edge of [z.x,z.x+z.w]){const t=(edge-a.x)/ux,y=a.y+t*uy;if(t>1e-7&&t<boundary&&y>=z.y-1e-8&&y<=z.y+z.h+1e-8)boundary=t}
   if(Math.abs(uy)>1e-12)for(const edge of [z.y,z.y+z.h]){const t=(edge-a.y)/uy,x=a.x+t*ux;if(t>1e-7&&t<boundary&&x>=z.x-1e-8&&x<=z.x+z.w+1e-8)boundary=t}
  }
  const micro=minimumStep>0&&boundary<d&&boundary<minimumStep;
  if(micro){boundary=Math.min(d,minimumStep);inside=[];speed=1;energy=1;for(const [i,z] of zones.entries())if(terrainTouches(a,ux*boundary,uy*boundary,z)){inside.push(i);speed=Math.min(speed,z.speedFactor);energy=Math.max(energy,z.energyFactor)}}
  r={speed,energy,boundary,inside,micro};
 }
 const grade=Elevation.motion(s.heightfield,[a.x,a.y],[ux,uy],d,minimumStep);r.speed=Math.min(r.speed,grade.speed);r.energy=Math.max(r.energy,grade.energy);r.boundary=Math.min(r.boundary,grade.boundary);r.micro=!!r.micro||grade.micro;
 return {speed:r.speed,energy:r.energy,boundary:r.boundary,micro:!!r.micro,inside:r.inside.length>0||grade.energy>1,effects:r.inside.map(i=>(s.terrainEffects||[]).find(e=>e.zoneId===zones[i].id)).filter(Boolean)};
}
// Test the segment actually returned by the motion adapter, not the intended route.
// The closed rectangle includes its boundary; starting inside does not count as an entry.
function riskSegment(s,a,dx,dy,nativeRisks){
 if(s.riskMonitoringVersion!==2||(dx===0&&dy===0))return;
 if(nativeRisks){for(const i of nativeRisks){const z=s.riskZones[i];log(s,`${a.name} 进入风险区域「${z.name}」`,'warning',{kind:'risk_zone_entered',agentId:a.id,zoneId:z.id})}return}
 for(const z of s.riskZones){if(a.x>=z.x&&a.x<=z.x+z.w&&a.y>=z.y&&a.y<=z.y+z.h)continue;
  let lo=0,hi=1;for(const [p,d,min,max] of [[a.x,dx,z.x,z.x+z.w],[a.y,dy,z.y,z.y+z.h]]){if(d===0){if(p<min||p>max){lo=1;hi=0;break}}else{const x=(min-p)/d,y=(max-p)/d;lo=Math.max(lo,Math.min(x,y));hi=Math.min(hi,Math.max(x,y));if(lo>hi)break}}
  if(lo<=hi)log(s,`${a.name} 进入风险区域「${z.name}」`,'warning',{kind:'risk_zone_entered',agentId:a.id,zoneId:z.id});
 }
}
// A horizontal circular proxy leaves the map when its center is closer than its radius to an edge.
function footprintCrossing(from,to,radius=.8,size=100){const safe=p=>p.x>=radius&&p.x<=size-radius&&p.y>=radius&&p.y<=size-radius;if(safe(to))return false;if(safe(from))return true;let lo=0,hi=1;for(const [start,delta] of [[from.x,to.x-from.x],[from.y,to.y-from.y]]){if(Math.abs(delta)<1e-12){if(start<=radius||start>=size-radius)return false}else{const a=(radius-start)/delta,b=(size-radius-start)/delta;lo=Math.max(lo,Math.min(a,b));hi=Math.min(hi,Math.max(a,b));if(lo>=hi)return false}}const t=(lo+hi)/2,x=from.x+(to.x-from.x)*t,y=from.y+(to.y-from.y)*t;return lo<hi&&hi<1&&x>radius&&x<size-radius&&y>radius&&y<size-radius}
function footprintSegment(s,a,dx,dy){const size=s.worldSize??100;if(s.footprintMonitoringVersion!==1||(!dx&&!dy))return;const from={x:a.x,y:a.y},to={x:Math.max(0,Math.min(size,a.x+dx)),y:Math.max(0,Math.min(size,a.y+dy))};if(footprintCrossing(from,to,.8,size))log(s,`${a.name} 的二维轮廓伸出场景边界`,'warning',{kind:'footprint_boundary_exit',agentId:a.id,from,to,radius:.8})}
// Keep agent centers in the closed 2D world; log each continuous prevented exit.
function boundMovement(s,a,result,physics){const size=s.worldSize??100;
 const rules=taskRuleProviders.get(s);
 if(rules){const zones=s.riskMonitoringVersion===2?s.riskZones:[],g=rules.movementGuard({x:a.x,y:a.y,dx:result.x,dy:result.y,worldSize:size,riskZones:zones.map(z=>({x:z.x,y:z.y,w:z.w,h:z.h}))});if(!g||typeof g.outside!=='boolean'||typeof g.crossing!=='boolean'||![g.x,g.y,g.dx,g.dy].every(Number.isFinite)||g.x<0||g.x>size||g.y<0||g.y>size||!Array.isArray(g.risks)||g.risks.some((n,i)=>!Number.isSafeInteger(n)||n<0||n>=zones.length||(i>0&&n<=g.risks[i-1])))throw Error('invalid native movement guard');
  if(!g.outside){setAgentExecution(s,a,{boundaryActive:false});return {...result,x:g.dx,y:g.dy,nativeRisks:g.risks}}
  if(physics){if(typeof physics.correctPosition!=='function')throw Error('physics adapter cannot correct boundary');physics.correctPosition(a,g.x,g.y)}
  if(s.boundaryMonitoringVersion===1&&g.crossing&&(!a.boundaryActive||a.boundaryLastTick<s.tick-1))log(s,`${a.name} 的出界位移已被限制`,'warning',{kind:'boundary_exit_prevented',agentId:a.id,attempted:{x:a.x+result.x,y:a.y+result.y},position:{x:g.x,y:g.y}});
  setAgentExecution(s,a,{boundaryActive:g.crossing});if(g.crossing)setAgentExecution(s,a,{boundaryLastTick:s.tick});return {...result,x:g.dx,y:g.dy,nativeRisks:g.risks};
 }
 const ex=a.x+result.x,ey=a.y+result.y,outside=ex<0||ex>size||ey<0||ey>size,crossing=ex< -1e-7||ex>size+1e-7||ey< -1e-7||ey>size+1e-7;
 if(!outside){setAgentExecution(s,a,{boundaryActive:false});return result}
 let fraction=1;for(const [start,delta] of [[a.x,result.x],[a.y,result.y]]){if(delta>0)fraction=Math.min(fraction,(size-start)/delta);else if(delta<0)fraction=Math.min(fraction,(0-start)/delta)}fraction=Math.max(0,Math.min(1,fraction));
 const x=Math.max(0,Math.min(size,a.x+result.x*fraction)),y=Math.max(0,Math.min(size,a.y+result.y*fraction));
 if(physics){if(typeof physics.correctPosition!=='function')throw Error('physics adapter cannot correct boundary');physics.correctPosition(a,x,y)}
 if(s.boundaryMonitoringVersion===1&&crossing&&(!a.boundaryActive||a.boundaryLastTick<s.tick-1))log(s,`${a.name} 的出界位移已被限制`,'warning',{kind:'boundary_exit_prevented',agentId:a.id,attempted:{x:ex,y:ey},position:{x,y}});
 setAgentExecution(s,a,{boundaryActive:crossing});if(crossing)setAgentExecution(s,a,{boundaryLastTick:s.tick});return {...result,x:x-a.x,y:y-a.y};
}
// Kinematic mode has no Rapier character controller, so apply the same
// horizontal 0.8-radius body separation used by the physics backends here.
function kinematicBodyFraction(ox,oy,dx,dy){
 const dot=ox*dx+oy*dy;
 // A touching body must still be able to move away or along the tangent.
 if(dot>=0)return 1;
 const gap=ox*ox+oy*oy-1.6*1.6;
 if(gap<=1e-9)return 0;
 const discriminant=dot*dot-(dx*dx+dy*dy)*gap;
 if(discriminant<0)return 1;
 const enter=gap/(-dot+Math.sqrt(discriminant));
 return enter>1?1:Math.max(0,enter-1e-7);
}
function kinematicAgentMove(s,a,dx,dy){
 const distance=Math.hypot(dx,dy);if(distance<1e-12)return {x:0,y:0,contacts:0};
 if(s.agents.some(actor=>actor.flightZ!==undefined)){
  const from=Sensors.position(a,s.heightfield),to={x:a.x+dx,y:a.y+dy,z:from.z};
  const fraction=Flight.bodyFraction(s,a,from,to);
  return {x:dx*fraction,y:dy*fraction,contacts:fraction<1?1:0};
 }
 const air=Sensors.isAir(a),px=a.x,py=a.y;
 let fraction=1;
 for(const other of s.agents){
  if(other.id===a.id||Sensors.isAir(other)!==air)continue;
  fraction=Math.min(fraction,kinematicBodyFraction(px-other.x,py-other.y,dx,dy));
 }
 return {x:dx*fraction,y:dy*fraction,contacts:fraction<1?1:0};
}
// Air bodies share a flight layer. An occupied task center can be served
// from the existing work radius; standalone moves retain exact targets.
function stopAtOccupiedAirTask(s,a,physics){
 if(!physics||!Sensors.isAir(a)||a.disabled||a.battery<=0||a.roadblockWait||a.status!=='working'||!a.route.length)return false;
 const t=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);if(!t)return false;const goal=taskWaypoint(s,t);if(!goal||Math.hypot(a.x-goal[0],a.y-goal[1])>4)return false;
 const others=s.agents.filter(b=>b.id!==a.id&&Sensors.isAir(b)),occupied=others.filter(b=>Math.hypot(b.x-goal[0],b.y-goal[1])<1.6+1e-9);
 if(!occupied.length||others.some(b=>Math.hypot(b.x-a.x,b.y-a.y)<1.59)||!Sensors.visible({x:a.x,y:a.y,z:16},{x:goal[0],y:goal[1],z:16},4,worldObstacles(s),s.heightfield))return false;
 setAgentExecution(s,a,{route:[],blockedTicks:0,progressWaypoint:'',bestWaypointDistance:0,collisionActive:false});log(s,`${a.name} 已在占用目标附近就位`,'info',{kind:'task_approach_reached',agentId:a.id,taskId:t.id,assignmentId:t.assignmentId??null,phase:t.phase??null,target:goal.slice(),position:[a.x,a.y],mobility:'air',occupiedBy:occupied.map(b=>b.id)});return true;
}
function moveAlongRoute(s,a,physics,delivery=false){
 const execution=worldExecutions.get(s),environment=worldEnvironments.get(s);
 if(execution?.store.route&&environment?.route&&(!physics||typeof physics.advanceRoute==='function')){
  const resources=worldResources.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,control=worldControls.get(s),ledger=worldLedgers.get(s);
  const owned=resources&&tasks&&actions&&control&&ledger&&(!physics||typeof physics.advanceRouteEvents==='function');
  if(!owned&&stopAtOccupiedAirTask(s,a,physics))return;
  const context=owned?{tick:s.tick}:{tick:s.tick,delivery,loaded:s.part.location==='carried'&&s.part.carrierId===a.id,boundary:s.boundaryMonitoringVersion===1,footprint:s.footprintMonitoringVersion===1,risks:s.riskMonitoringVersion===2,exposures:s.events.filter(e=>e.kind==='terrain_effect_exposure'&&e.agentId===a.id&&(s.terrainEffects||[]).some(z=>z.zoneId===e.zoneId&&z.startedTick===e.startedTick)).map(e=>[e.zoneId,e.startedTick])};
  const effects=execution.store.route(execution.indices.get(a),environment,physics,context,resources,tasks,actions,control,ledger);
  if(effects.published)return;
  for(const effect of effects){const {kind,...detail}=effect;
   if(kind==='boundary_exit_prevented')log(s,`${a.name} 的出界位移已被限制`,'warning',{kind,agentId:a.id,...detail});
   else if(kind==='risk_zone_entered'){const z=s.riskZones.find(z=>z.id===effect.zoneId);log(s,`${a.name} 进入风险区域「${z.name}」`,'warning',{kind,agentId:a.id,...detail})}
   else if(kind==='footprint_boundary_exit')log(s,`${a.name} 的二维轮廓伸出场景边界`,'warning',{kind,agentId:a.id,...detail});
   else if(kind==='terrain_effect_exposure')log(s,`${a.name} 进入受扰动地表区域`,'info',{kind,agentId:a.id,...detail});
   else if(kind==='collision_contact'){incrementWorldCounter(s,'collisionContacts');log(s,`${a.name} 遇到障碍，运动已受限`,'warning',{kind,agentId:a.id})}
   else throw Error('invalid native route effect');
  }
  return;
 }
if(stopAtOccupiedAirTask(s,a,physics))return;
const waypoint=a.route[0],waypointKey=waypoint?waypoint.join(','):'';let remaining=a.thermalState?.protected?0:a.speed,contact=false,moved=0,progress=0;while(remaining>1e-9&&a.route.length){const [x,y]=a.route[0],dx=x-a.x,dy=y-a.y,d=Math.hypot(dx,dy);if(d<1e-6){setAgentExecution(s,a,{route:a.route.slice(1)});continue}const ux=dx/d,uy=dy/d,zone=terrainSegment(s,a,ux,uy,d),rate=a.moveEnergyPerUnit??.045,rules=taskRuleProviders.get(s);let desired,mx,my;
 if(rules){const budget=rules.movementBudget({distance:d,boundary:zone.boundary,remaining,speedFactor:zone.speed,battery:a.battery,energyRate:rate,energyFactor:zone.energy,ux,uy});if(!budget||!Number.isFinite(budget.distance)||budget.distance<0||budget.distance>d||!Number.isFinite(budget.dx)||!Number.isFinite(budget.dy))throw Error('invalid native movement budget');desired=budget.distance;mx=budget.dx;my=budget.dy}else{desired=Math.min(d,zone.boundary,remaining*zone.speed,a.battery/(rate*zone.energy));mx=ux*desired;my=uy*desired}
 if(a.thermal){const minimum=physics?2e-5:1e-6,limit=Thermal.moveLimit(a.thermal,a.thermalState,rate*zone.energy,minimum);if(limit<=minimum){thermalChange(s,a,Thermal.protect(a.thermal,a.thermalState));break}if(desired>limit){desired=limit;mx=ux*desired;my=uy*desired}}
 let raw;if(physics)raw=physics.move(a,mx,my);else{
 const flightBlocked=a.flightZ!==undefined&&!Flight.clear(s,Sensors.position(a,s.heightfield),{x:a.x+mx,y:a.y+my,z:a.flightZ});
 const blocked=flightBlocked||s.surfaceDomain&&!Surface.clearSegment(s.surfaceDomain,a.mobility??(a.role==='drone'?'air':'ground'),[a.x,a.y],[a.x+mx,a.y+my],.8);raw=blocked?{x:0,y:0,contacts:1}:kinematicAgentMove(s,a,mx,my)}const result=boundMovement(s,a,raw,physics),actual=Math.hypot(result.x,result.y);let accounting;if(rules){accounting=rules.movementAccounting({battery:a.battery,actualDistance:actual,energyRate:rate,energyFactor:zone.energy,remaining,desiredDistance:desired,speedFactor:zone.speed});if(!accounting||!Number.isFinite(accounting.battery)||accounting.battery<0||accounting.battery>a.battery||!Number.isFinite(accounting.remaining)||accounting.remaining>remaining)throw Error('invalid native movement accounting')}riskSegment(s,a,result.x,result.y,result.nativeRisks);footprintSegment(s,a,result.x,result.y);const contactTerrain=zone.micro?terrainContact(s,a,result.x,result.y):zone;thermalSpent(s,a,Math.min(a.battery,actual*rate*zone.energy));setAgentMotion(s,a,{x:Math.max(0,Math.min(s.worldSize??100,a.x+result.x)),y:Math.max(0,Math.min(s.worldSize??100,a.y+result.y)),distance:a.distance+actual,battery:accounting?accounting.battery:Math.max(0,a.battery-actual*rate*zone.energy)});if(contactTerrain.inside)setAgentExecution(s,a,{terrainDistance:(a.terrainDistance||0)+actual});if(actual>1e-9&&contactTerrain.effects.length){setAgentExecution(s,a,{terrainEffectDistance:(a.terrainEffectDistance||0)+actual});for(const effect of contactTerrain.effects)if(!s.events.some(e=>e.kind==='terrain_effect_exposure'&&e.agentId===a.id&&e.zoneId===effect.zoneId&&e.startedTick===effect.startedTick))log(s,`${a.name} 进入受扰动地表区域`,'info',{kind:'terrain_effect_exposure',agentId:a.id,zoneId:effect.zoneId,startedTick:effect.startedTick})}moved+=actual;progress+=(result.x*dx+result.y*dy)/d;remaining=accounting?accounting.remaining:remaining-desired/zone.speed;contact=contact||result.contacts>0;if(Math.hypot(x-a.x,y-a.y)<1e-5)setAgentExecution(s,a,{route:a.route.slice(1)});if(a.battery<=Math.max(1e-9,rate*zone.energy*(physics?2e-5:1e-6))){setAgentMotion(s,a,{battery:0});break}if(actual<1e-6)break}
 if(delivery&&a.deliveryTravel&&moved>0){const loaded=s.part.location==='carried'&&s.part.carrierId===a.id;const d=a.deliveryTravel,distKey=loaded?'loadedDistance':'emptyDistance',tickKey=loaded?'loadedTicks':'emptyTicks';setAgentExecution(s,a,{deliveryTravel:{...d,[distKey]:d[distKey]+moved,[tickKey]:d[tickKey]+1}})}
 if(contact&&!a.collisionActive){incrementWorldCounter(s,'collisionContacts');log(s,`${a.name} 遇到障碍，运动已受限`,'warning',{kind:'collision_contact',agentId:a.id})}setAgentExecution(s,a,{collisionActive:contact});const current=a.route[0],key=current?current.join(','):'';if(!contact||!current||key!==waypointKey||a.progressWaypoint!==key){setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{progressWaypoint:key});setAgentExecution(s,a,{bestWaypointDistance:current?Math.hypot(current[0]-a.x,current[1]-a.y):0})}else{const distance=Math.hypot(current[0]-a.x,current[1]-a.y);if(distance<(a.bestWaypointDistance??Infinity)-.05){setAgentExecution(s,a,{bestWaypointDistance:distance});setAgentExecution(s,a,{blockedTicks:0})}else setAgentExecution(s,a,{blockedTicks:(a.blockedTicks||0)+1})}
}
// Replan around same-layer devices after repeated contact.
// Another body can occupy the exact work point, even while healthy and
// idle after an earlier task. Keep that collider and route to a clear approach
// inside the existing work radius instead of requiring the occupied center.
function occupiedTaskTarget(s,a,goal){return !!goal&&s.agents.some(b=>b.id!==a.id&&Sensors.isAir(b)===Sensors.isAir(a)&&Math.hypot(b.x-goal[0],b.y-goal[1])<1.6+1e-9)}
function ownedCollisionReplan(s,a){const execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s)?.store,control=worldControls.get(s),ledger=worldLedgers.get(s);if(typeof execution?.store.replan!=='function'||!environment||!resources||!tasks||!actions||!control||!ledger)return null;const result=execution.store.replan(execution.indices.get(a),environment,resources,tasks,actions,control,ledger,s.tick);if(typeof result?.replanned!=='boolean')throw Error('invalid native collision replan');return result.replanned}
function replanAroundAgents(s,a,goal,reach,radius=3.7){
 const owned=ownedCollisionReplan(s,a);if(owned!==null)return owned;
 if(!goal)return false;const air=Sensors.isAir(a),start=[a.x,a.y],z=Sensors.position(a,s.heightfield).z;
 const varyingAltitude=s.agents.some(b=>b.flightZ!==undefined);
 const other=s.agents.filter(b=>b.id!==a.id&&(varyingAltitude
  ?Math.abs(z-Sensors.position(b,s.heightfield).z)<1.6:Sensors.isAir(b)===air));
 const physical=air?worldObstacles(s).filter(o=>Elevation.prism(s.heightfield,o).height>=z-.8):worldObstacles(s);
 const planning=air?physical:planningObstacles(s,physical,a),zones=air?[]:effectiveTerrain(s),metric=air?'distance':s.navigation??'distance';
 // Agent obstacles include both 0.8-radius bodies and a small safety margin.
 const obstacles=planning.concat(other.map(b=>({x:b.x-.8,y:b.y-.8,w:1.6,h:1.6,padding:.9})));
 const escapePlanning=air||s.surfaceDomain?planning.map(b=>({...b,padding:.8})):planning;
 function escapeClear(end){
  if(!Nav.clearSegment(start,end,escapePlanning,Nav.RADIUS,s.worldSize??100))return false;
  const dx=end[0]-start[0],dy=end[1]-start[1];
  // Check the first leg out of the planning margin with the same sweep as movement.
  if(s.physicsMode==='kinematic')return kinematicAgentMove(s,a,dx,dy).contacts===0;
  const length=dx*dx+dy*dy;
  return other.every(b=>{const t=length?Math.max(0,Math.min(1,((b.x-start[0])*dx+(b.y-start[1])*dy)/length)):0;return Math.hypot(start[0]+t*dx-b.x,start[1]+t*dy-b.y)>=1.59});
 }
 const entries=[];if(Nav.free(...start,obstacles,Nav.RADIUS,s.worldSize??100))entries.push({point:start,prefix:[],cost:0});else for(const length of [1,2,3,4,5,6])for(let i=0;i<24;i++){const theta=2*Math.PI*i/24,p=[start[0]+length*Math.cos(theta),start[1]+length*Math.sin(theta)];if(Nav.free(...p,obstacles,Nav.RADIUS,s.worldSize??100)&&escapeClear(p))entries.push({point:p,prefix:[p],cost:length})}
 entries.sort((u,v)=>(u.cost+Math.hypot(u.point[0]-goal[0],u.point[1]-goal[1]))-(v.cost+Math.hypot(v.point[0]-goal[0],v.point[1]-goal[1])));
 const targets=[];if(Nav.free(...goal,obstacles,Nav.RADIUS,s.worldSize??100))targets.push(goal);if(reach)for(let i=0;i<24;i++){const theta=2*Math.PI*i/24,p=[goal[0]+radius*Math.cos(theta),goal[1]+radius*Math.sin(theta)];if(Nav.free(...p,obstacles,Nav.RADIUS,s.worldSize??100)&&(air?Sensors.visible({x:p[0],y:p[1],z},{x:goal[0],y:goal[1],z},4,worldObstacles(s),s.heightfield):(Nav.clearSegment(p,goal,physical,0,s.worldSize??100)&&Elevation.traversable(s.heightfield,p,goal,0))))targets.push(p)}
 let best=null,bestCost=Infinity;for(const entry of entries.slice(0,24)){const ordered=targets.slice().sort((u,v)=>Math.hypot(entry.point[0]-u[0],entry.point[1]-u[1])-Math.hypot(entry.point[0]-v[0],entry.point[1]-v[1]));for(const target of ordered){const route=planNavigation(s,entry.point,target,obstacles,zones,metric,air?null:s.heightfield);if(!route)continue;let prev=entry.point,total=entry.prefix.length?Nav.segmentCost(start,entry.point,zones,metric,air?null:s.heightfield):0;for(const p of route){
  if(a.flightZ!==undefined&&!Flight.clear(s,{x:prev[0],y:prev[1],z},{x:p[0],y:p[1],z})){total=Infinity;break}
  total+=Nav.segmentCost(prev,p,zones,metric,air?null:s.heightfield);prev=p
 }if(total<bestCost){best=entry.prefix.concat(route);bestCost=total}}}
 if(!best)return false;setAgentExecution(s,a,{route:best});setAgentExecution(s,a,{collisionReplans:(a.collisionReplans||0)+1});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{progressWaypoint:''});log(s,`${a.name} 绕行受阻设备`,'info',{kind:'collision_replan',agentId:a.id});return true;
}
function markTaskStarted(s,t,a){if(s.recoveryEventsVersion!==1||t.startedAssignmentId===t.assignmentId)return;const store=worldTasks.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),actions=worldActions.get(s)?.store,control=worldControls.get(s),ledger=worldLedgers.get(s);if(typeof store?.start==='function'&&execution&&environment&&resources&&actions&&control&&ledger){store.start(t.id,execution.store,environment,resources,actions,control,ledger,s.tick);return}changeTask(s,t,'start');log(s,`${a.name} 开始执行「${t.name}」`,'info',{kind:'task_work_started',taskId:t.id,agentId:a.id,assignmentId:t.assignmentId})}
function finishChargeState(s,a,action){const task=action.resumeTaskId&&s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===a.id);setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{status:task?'assigned':'idle'});if(task&&s.executionMode==='agent')setAgentExecution(s,a,{taskNeedsRoute:true});else setAgentExecution(s,a,{taskNeedsRoute:null});return task}
function ownedStationaryTick(s,action,a,physics){
 const actions=worldActions.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),tasks=worldTasks.get(s),ray=s.sensorModel==='rapier-ray-v1';
 if(!actions?.store.stationary||!execution||!environment||!resources||!tasks||ray&&typeof physics?.stationaryActions!=='function')return false;
 const index=actions.indices.get(action);if(index===undefined)throw Error('native stationary action unavailable');
 const control=worldControls.get(s),ledger=worldLedgers.get(s),owned=control&&ledger&&(!ray||typeof physics?.stationaryActionEvents==='function');
 const effects=actions.store.stationary(index,execution.store,environment,resources,tasks,ray?physics:null,owned?{tick:s.tick}:{tick:s.tick,resumeAgent:s.executionMode==='agent'},control,ledger);
 if(effects.published)return true;
 for(const effect of effects){
  if(effect.kind==='action_completed')logActionStatus(s,action,'completed');
  else if(effect.kind==='action_failed')logActionStatus(s,action,'failed',effect.reason);
  else if(effect.kind==='energy_depleted')log(s,`${a.name} 扫描时电量耗尽`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:effect.actionId});
  else throw Error('invalid native stationary event');
 }
 return true;
}
function nativeStationaryTick(s,action,a,rules,chargerBusy=false){
 const r=rules.stationaryTick(s,action,a,chargerBusy);if(!r||r.agentId!==a.id||r.requestId!==action.requestId||r.type!==action.type||!Number.isFinite(r.battery)||r.battery<0||!['pending','completed','energy_depleted'].includes(r.effect))throw Error('invalid native stationary action result');
 if(action.type==='scan'){if(!Number.isSafeInteger(r.progress)||r.progress!==action.progress+1||r.battery>a.battery||(r.effect==='energy_depleted')!==(r.battery<=0)||(r.effect==='completed')!==(r.battery>0&&r.progress>=3))throw Error('invalid native scan result');thermalSpent(s,a,a.battery-r.battery);setAction(s,action,{progress:r.progress});setAgentMotion(s,a,{battery:r.battery})}
 else {if(!['waiting','charging'].includes(r.phase)||!Number.isFinite(r.energyAdded)||r.energyAdded<action.energyAdded||r.battery<a.battery||r.battery>80||r.effect==='energy_depleted'||(r.effect==='completed')!==(r.battery===80)||r.phase==='waiting'&&(!chargerBusy||r.battery!==a.battery||r.energyAdded!==action.energyAdded))throw Error('invalid native charge result');setAction(s,action,{phase:r.phase});setAction(s,action,{energyAdded:r.energyAdded});setAgentMotion(s,a,{battery:r.battery})}
 return r.effect;
}
function prepareFlight(s,a,action){
 const start=Sensors.position(a,s.heightfield),control=action.flight.control;
 let target=action.target,path;
 if(control){
  const plan=Flight.planControl(s,a,start,control);
  if(plan.reason)return plan.reason;
  ({target,path}=plan);
 }else{
  if(action.flight.deltaM!==undefined&&Flight.distance(start,action.flight.start)>1e-6)return 'pose_changed';
  if(!Flight.validHeight(s,target))return 'flight_height_limit';
  path=Flight.plan(s,start,target);
  if(!path)return 'unreachable_target';
 }
 const remainingM=path.reduce((sum,point,index)=>sum+Flight.distance(path[index-1]??start,point),0);
 setAction(s,action,{target,flight:{...action.flight,start,path},result:{...action.result,position:start,completedM:0,remainingM}});
 return null;
}
function finishFlight(s,a,action,reason){
 const task=action.resumeTaskId&&s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===a.id);
 if(!reason&&action.flight.control?.mode==='land')a.landed=true;
 setAgentExecution(s,a,{status:task?'assigned':'idle',route:[]});
 actionStatus(s,action,reason?'failed':'completed',reason);
}
function depleteFlight(s,a,action,task){
 finishFlight(s,a,action,'energy_depleted');
 setAgentMotion(s,a,{battery:0});
 setAgentExecution(s,a,{status:'fault',disabled:true});
 if(task){releaseTaskResource(s,task,a);requeueTask(s,task);setAgentExecution(s,a,{work:0});incrementWorldCounter(s,'replans')}
 log(s,`${a.name} 飞行时电量耗尽`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:action.requestId,...(task?{taskId:task.id}:{})});
}
function advanceHover(s,a,action,task){
 if(!thermalWork(s,a))return;
 if(task)markTaskStarted(s,task,a);
 const energy=Math.min(a.battery,a.workEnergyPerTick??.08);
 thermalSpent(s,a,energy);
 setAgentMotion(s,a,{battery:a.battery-energy});
 if(a.battery<=1e-9){depleteFlight(s,a,action,task);return}
 const heldTicks=action.result.heldTicks+1,remainingTicks=action.flight.control.durationTicks-heldTicks;
 setAction(s,action,{result:{...action.result,heldTicks,remainingTicks}});
 if(remainingTicks===0)finishFlight(s,a,action);
}
function advanceFlight(s,a,action){
 const task=action.resumeTaskId&&s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===a.id);
 const mode=action.flight.control?.mode;
 if(mode==='hover'){advanceHover(s,a,action,task);return}
 const from=Sensors.position(a,s.heightfield),path=action.flight.path,goal=path[0];
 const distance=Flight.distance(from,goal);
 if(distance<1e-8){
  if(path.length===1)finishFlight(s,a,action);
  else setAction(s,action,{flight:{...action.flight,path:path.slice(1)}});
  return;
 }
 const dz=Math.abs(goal.z-from.z),speed=dz>0?Math.min(a.speed,Flight.verticalSpeed*distance/dz):a.speed;
 const rate=a.moveEnergyPerUnit??.045,thermalLimit=Thermal.moveLimit(a.thermal,a.thermalState,rate,1e-6);
 if(thermalLimit<=1e-6){thermalChange(s,a,Thermal.protect(a.thermal,a.thermalState));return}
 const budget=Math.min(speed,a.battery/rate,thermalLimit,distance);
 const wanted=budget===distance?goal:Flight.pointAlong(from,goal,budget/distance);
 const landingColumn=mode==='takeoff'||mode==='land'&&path.length===1;
 const clear=landingColumn?Flight.clearLandingColumn(s,from,wanted):Flight.clear(s,from,wanted);
 if(!clear){finishFlight(s,a,action,'movement_blocked');return}
 if(task)markTaskStarted(s,task,a);
 const fraction=Flight.bodyFraction(s,a,from,wanted),to=fraction===1?wanted:Flight.pointAlong(from,wanted,fraction);
 const moved=Flight.distance(from,to),energy=Math.min(a.battery,moved*rate);
 if(moved>0){
  riskSegment(s,a,to.x-from.x,to.y-from.y);
  thermalSpent(s,a,energy);
  a.flightZ=to.z;
  if(mode==='takeoff')delete a.landed;
  setAgentMotion(s,a,{x:to.x,y:to.y,battery:Math.max(0,a.battery-energy),distance:a.distance+moved});
 }
 const reached=fraction===1&&budget===distance;
 const rest=reached?path.slice(1):path;
 const remainingM=reached&&rest.length===0?0:Math.max(0,action.result.remainingM-moved);
 setAction(s,action,{flight:{...action.flight,path:rest},result:{
  position:to,completedM:action.result.completedM+moved,remainingM,
 }});
 if(a.battery<=1e-9)depleteFlight(s,a,action,task);
 else if(fraction<1){
  incrementWorldCounter(s,'collisionContacts');
  log(s,`${a.name} 飞行遇到障碍`,'warning',{kind:'collision_contact',agentId:a.id});
  finishFlight(s,a,action,'collision_blocked');
 }else if(!rest.length)finishFlight(s,a,action);
}
function finishScan(s,a,action){
 let result,reason;
 if(action.survey){
  const traversable=surveyPassable(s,a);
  if(action.survey.mode==='terrain_scan')result=Survey.scan(s,a,action.survey,worldObstacles(s),traversable);
  else ({result,reason}=Survey.mark(s,a,action.survey,traversable));
 }else{
  const [x,y]=s.part.site,visible=sensorVisible(s,Sensors.position(a,s.heightfield),{x,y,z:1+Elevation.height(s.heightfield,x,y)},a.sensorRange??s.sensorRange);
  // A normal scan samples the fixed main worksite, even when the shared kit repaired the auxiliary unit.
  let mainFault=s.asset.condition==='fault';
  if(s.sceneId==='industrial-park-contention-v1'){
   const completed=id=>s.tasks.some(t=>t.id===id&&t.status==='done');
   mainFault=!completed('verify')&&(mainFault||!completed('deliver'));
  }
  result=visible?{kind:mainFault?'anomaly':'normal',position:[x,y],observedTick:s.tick}:{kind:'not_detected',observedTick:s.tick};
 }
 setAgentExecution(s,a,{status:'idle'});
 if(result)setAction(s,action,{result});
 actionStatus(s,action,reason?'failed':'completed',reason);
}
function updateActions(s,physics){for(const action of s.actions.filter(x=>x.status==='accepted')){const a=s.agents.find(x=>x.id===action.agentId);if(a.disabled){if(ownedSettleTravel(s,action,a))continue;setAgentExecution(s,a,{route:[]});actionStatus(s,action,'failed','agent_unavailable');continue}if(a.roadblockWait)continue;if(action.type==='execute_task'||action.type==='work_task')continue;
 if(action.flight){advanceFlight(s,a,action);continue}
 if(action.type==='charge'){
  if(action.phase==='travel'){
   if(Math.hypot(a.x-s.chargingStation[0],a.y-s.chargingStation[1])<=3&&Nav.clearSegment([a.x,a.y],s.chargingStation,worldObstacles(s),0,s.worldSize??100))setAgentExecution(s,a,{route:[]});
   if(a.route.length)moveAlongRoute(s,a,physics);
   if(a.battery>0&&a.blockedTicks===10&&(a.collisionReplans||0)<3&&a.route.length)replanAroundAgents(s,a,s.chargingStation,true,2.7);
   if(!ownedSettleTravel(s,action,a)){
   if(a.battery<=0){const task=action.resumeTaskId&&s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===a.id);if(task){releaseTaskResource(s,task,a);requeueTask(s,task);setAgentExecution(s,a,{work:0});incrementWorldCounter(s,'replans')}setAgentExecution(s,a,{taskNeedsRoute:null});setAgentExecution(s,a,{disabled:true,status:'fault',route:[]});actionStatus(s,action,'failed','energy_depleted');log(s,`${a.name} 返程时电量耗尽`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:action.requestId,...(task?{taskId:task.id}:{})});continue}
   if(a.blockedTicks>=60){finishChargeState(s,a,action);actionStatus(s,action,'failed','collision_blocked');continue}
   if(!a.route.length)setAction(s,action,{phase:'waiting'});
   }if(action.status!=='accepted')continue;
  }
  if(['waiting','charging'].includes(action.phase)&&ownedStationaryTick(s,action,a,physics))continue;
  const rules=taskRuleProviders.get(s),busy=s.actions.some(other=>other!==action&&other.type==='charge'&&other.status==='accepted'&&other.phase==='charging');if(rules&&['waiting','charging'].includes(action.phase)){if(nativeStationaryTick(s,action,a,rules,busy)==='completed'){finishChargeState(s,a,action);actionStatus(s,action,'completed')}}else if(!rules){if(action.phase==='waiting'&&!busy)setAction(s,action,{phase:'charging'});if(action.phase==='charging'){const added=Math.min(2,80-a.battery);setAgentMotion(s,a,{battery:a.battery+added});setAction(s,action,{energyAdded:action.energyAdded+added});if(a.battery>=80-1e-9){setAgentMotion(s,a,{battery:80});finishChargeState(s,a,action);actionStatus(s,action,'completed')}}}
  continue;
 }
 if(action.type==='rescue'){if(ownedStationaryTick(s,action,a,physics))continue;const target=s.agents.find(t=>t.id===action.targetAgentId),reason=Rescue.reason(s,a,action,target&&taskReachable(s,a,{target:[target.x,target.y]}));if(reason){setAgentExecution(s,a,{status:'idle',route:[]});actionStatus(s,action,'failed',reason);continue}if(!thermalWork(s,a))continue;const energy=Math.min(a.battery,a.workEnergyPerTick??.08);thermalSpent(s,a,energy);setAgentMotion(s,a,{battery:Math.max(0,a.battery-energy)});setAction(s,action,{progress:action.progress+1});if(a.battery<=0){setAgentExecution(s,a,{disabled:true,status:'fault',route:[]});actionStatus(s,action,'failed','energy_depleted');log(s,`${a.name} 救援时电量耗尽`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:action.requestId})}else if(action.progress>=a.rescue.workTicks){setAgentExecution(s,target,{disabled:false,status:target.relayState?.deployed?'deployed':'idle',route:[],work:0});setAgentExecution(s,a,{status:'idle'});log(s,`${a.name} 完成对 ${target.name} 的现场救援`,'success',{kind:'rescue_completed',agentId:a.id,requestId:action.requestId,targetAgentId:target.id,faultSeq:action.faultSeq,faultGeneration:action.faultGeneration,workTicks:a.rescue.workTicks,position:[target.x,target.y],battery:target.battery});actionStatus(s,action,'completed')}continue}
 if(action.type==='scan'){if(ownedStationaryTick(s,action,a,physics))continue;if(!thermalWork(s,a))continue;const rules=taskRuleProviders.get(s),effect=rules?nativeStationaryTick(s,action,a,rules):null;if(!rules){thermalSpent(s,a,Math.min(a.battery,a.workEnergyPerTick??.08));setAgentMotion(s,a,{battery:Math.max(0,a.battery-(a.workEnergyPerTick??.08))});setAction(s,action,{progress:action.progress+1})}if(rules?effect==='energy_depleted':a.battery<=0){setAgentExecution(s,a,{disabled:true,status:'fault'});actionStatus(s,action,'failed','energy_depleted');log(s,`${a.name} 扫描时电量耗尽`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:action.requestId})}else if(rules?effect==='completed':action.progress>=3){finishScan(s,a,action)}continue}
 const task=action.resumeTaskId?s.tasks.find(t=>t.id===action.resumeTaskId&&t.status==='active'&&t.assignee===a.id):null,goal=task?taskWaypoint(s,task):null;
 if(action.direction&&a.route.length){
  const [x,y]=straightDestination(s,a,[action.target.x,action.target.y]);
  setAgentExecution(s,a,{route:[[x,y]]});
 }
 if(physics&&goal&&action.target.x===goal[0]&&action.target.y===goal[1]&&taskReachable(s,a,task))setAgentExecution(s,a,{route:[]});
 if(task)markTaskStarted(s,task,a);moveAlongRoute(s,a,physics,task?.behavior==='deliver');
 if(action.direction)setAction(s,action,{result:directionalResult(a,action.direction)});
 if(!action.direction&&a.blockedTicks===10&&(a.collisionReplans||0)<3&&a.route.length)replanAroundAgents(s,a,[action.target.x,action.target.y],!!goal&&action.target.x===goal[0]&&action.target.y===goal[1]);
 if(ownedSettleTravel(s,action,a))continue;
 if(a.battery<=0){setAgentExecution(s,a,{disabled:true,status:'fault',route:[]});actionStatus(s,action,'failed','energy_depleted');if(task){releaseTaskResource(s,task,a);requeueTask(s,task);setAgentExecution(s,a,{work:0});incrementWorldCounter(s,'replans');}log(s,`${a.name} 电量耗尽${task?'，任务重新分配':''}`,'warning',{kind:'energy_depleted',agentId:a.id,actionId:action.requestId,...(task?{taskId:task.id}:{})})}
 else if(a.blockedTicks>=60||action.direction&&a.collisionActive){setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{status:task?'assigned':'idle'});actionStatus(s,action,'failed','collision_blocked')}
 else if(!a.route.length){
  setAgentExecution(s,a,{status:task?'assigned':'idle'});
  if(action.direction&&action.result.remainingM>1e-5)actionStatus(s,action,'failed','movement_blocked');
  else actionStatus(s,action,'completed');
 }
}}
function cancelActions(s){const components=actionLifecycleComponents(s);if(components){const effects=components.binding.store.lifecycle('run',null,...components.args);if(effects.published)return;for(const effect of effects){if(effect.kind==='action_cancelled')logActionStatus(s,s.actions[effect.index],'cancelled','run_ended');else if(effect.kind==='wait_cancelled'){const a=s.agents.find(a=>a.id===effect.agentId);logCancelledWait(s,a,effect.wait)}else throw Error('invalid native run cancellation effect')}return}for(const action of s.actions.filter(x=>x.status==='pending'||x.status==='accepted')){const a=s.agents.find(x=>x.id===action.agentId);if(action.status==='accepted'&&a.status==='manual'){setAgentExecution(s,a,{status:'idle'});setAgentExecution(s,a,{route:[]})}actionStatus(s,action,'cancelled','run_ended')}}
function applyTaskResource(s,t,a,kind){const store=worldResources.get(s);if(store){store.command(kind,t,a,s.tick);return}if(kind==='load'){s.part.location='carried';s.part.position=null;s.part.carrierId=a.id}else if(kind==='deliver'){s.part.location='site';s.part.position=t.target.slice();s.part.carrierId=null;s.part.reservedBy=null}else if(t.behavior==='detect')s.asset.diagnosis='suspected';else if(t.behavior==='confirm')s.asset.diagnosis='confirmed';else if(t.behavior==='repair'){s.part.location='consumed';s.part.position=null;s.part.reservedBy=null;s.asset.condition='repaired'}else if(t.behavior==='verify')s.asset.condition='operational'}
function releaseTaskResource(s,t,a){const store=worldResources.get(s);if(store){const result=store.command('abort',t,a,s.tick);if(result.dropped)log(s,'运输中断，备件留在当前位置','warning',{kind:'part_dropped',agentId:a.id,taskId:t.id});if(result.released)setTaskPhase(s,t,null);return}if(t.materialCost)s.materials=Materials.settle(s.materials,t,a.id,t.assignmentId,false);if(s.part.reservedBy!==t.id)return;if(s.part.location==='carried'&&s.part.carrierId===a.id){s.part.location='ground';s.part.position=[a.x,a.y];s.part.carrierId=null;log(s,'运输中断，备件留在当前位置','warning',{kind:'part_dropped',agentId:a.id,taskId:t.id})}s.part.reservedBy=null;setTaskPhase(s,t,null);
 if(t.behavior==='deliver'&&t.operationState&&!Operations.unloaded(t))t.operationState={last:'restart'};
}
function settleTaskAction(s,t,a,status,reason){const action=s.actions.find(x=>['execute_task','work_task'].includes(x.type)&&x.taskId===t.id&&x.agentId===a.id&&x.status==='accepted');if(action)actionStatus(s,action,status,reason)}
function completeTask(s,t,a,completion=null){settleTaskAction(s,t,a,'completed');const resources=worldResources.get(s);if(resources)resources.command('finish',t,a,s.tick);else{const built=t.behavior==='build'?Construction.finish(s.construction,t,a,s.tick):null,materials=t.materialCost?Materials.settle(s.materials,t,a.id,t.assignmentId,true):null;if(built)s.construction=built;if(materials)s.materials=materials}changeTask(s,t,'complete');setAgentExecution(s,a,t.behavior==='deploy'?{relayState:Relay.deploy(a,{...t,status:'active'},s.tick),status:'deployed',work:0}:{status:completion?completion.agentStatus:'idle',work:completion?completion.work:0});log(s,`「${t.name}」完成`,'success',{kind:'task_completed',taskId:t.id,agentId:a.id})}
// Aggregate repair installs the kit and tests the resulting equipment state in the same tick.
function logRepairCompletion(s,t,a){
 const receipt=(s.sceneId==='industrial-park-v2'&&t.id==='repair')||
  (s.sceneId==='industrial-park-contention-v1'&&['repair','repair-aux'].includes(t.id))
  ?{selfTestPassed:s.asset.diagnosis==='confirmed'&&s.asset.condition==='repaired'&&s.part.location==='consumed'}:{};
 log(s,'备件已使用，设备完成维修','success',{kind:'asset_repaired',agentId:a.id,taskId:t.id,...receipt});
}
function nativeWorkTask(s,t,a,rules){
 const result=rules.workTick(s,t,a),effects=['none','route_to_site','delivered','sample','detect','confirm','repair','verify','complete','deploy','build'];
 if(!result||result.taskId!==t.id||result.agentId!==a.id||typeof result.setPhase!=='boolean'||!(result.phase===null||['to_pickup','loading','to_site','unloading','repairing'].includes(result.phase))||!Number.isSafeInteger(result.work)||result.work!==a.work+1||!Number.isFinite(result.battery)||result.battery<0||result.battery>a.battery||!effects.includes(result.effect))throw Error('invalid native work result');
 const completed=['delivered','sample','detect','confirm','repair','verify','complete','deploy','build'].includes(result.effect),c=result.completion;
 if(completed?(!c||c.taskStatus!=='done'||c.agentStatus!==(t.behavior==='deploy'?'deployed':'idle')||c.work!==0||c.phase!==null):c!==null)throw Error('invalid native completion result');
 if(result.setPhase)setTaskPhase(s,t,result.phase);setAgentExecution(s,a,{work:result.work});setAgentMotion(s,a,{battery:result.battery});
 if(result.effect==='none')return;
 if(result.effect==='route_to_site'){const route=routeBetween(s,a,t.target,3.7);if(!route){if(s.roadblocks?.length){startRoadblockWait(s,a,t.target,s.roadblocks[0].id,'loading');return}settleTaskAction(s,t,a,'failed','unreachable_target');releaseTaskResource(s,t,a);setAgentExecution(s,a,{status:'idle'});setAgentExecution(s,a,{work:0});requeueTask(s,t);finishWorld(s,true);log(s,'备件到维修点的路径不可达','warning',{kind:'run_failed',reason:'unreachable_target',agentId:a.id,taskId:t.id});return}applyTaskResource(s,t,a,'load');setAgentExecution(s,a,{work:0});setTaskPhase(s,t,'to_site');setAgentExecution(s,a,{route:route});log(s,`${a.name} 已装载备件`,'info',{kind:'part_loaded',agentId:a.id,taskId:t.id});return}
 if(result.effect==='delivered'){applyTaskResource(s,t,a,'deliver');log(s,'备件已送至维修点','success',{kind:'part_delivered',agentId:a.id,taskId:t.id})}
 else if(result.effect==='build'){const site=s.construction.sites.find(v=>v.id===t.buildSite);log(s,`设施「${site.name}」建设完成`,'success',{kind:'construction_completed',siteId:site.id,obstacleId:site.obstacleId,agentId:a.id,taskId:t.id,assignmentId:t.assignmentId})}
 else if(result.effect==='deploy')log(s,`${a.name} 已部署通信中继`,'success',{kind:'relay_deployed',agentId:a.id,taskId:t.id,assignmentId:t.assignmentId,position:[a.x,a.y]});
 else if(result.effect==='sample')log(s,`${a.name} 已完成采样`,'success',{kind:'sample_collected',agentId:a.id,taskId:t.id,position:t.target.slice()});
 else if(result.effect==='detect')applyTaskResource(s,t,a,'effect');else if(result.effect==='confirm')applyTaskResource(s,t,a,'effect');else if(result.effect==='repair'){applyTaskResource(s,t,a,'effect');logRepairCompletion(s,t,a)}else if(result.effect==='verify'){applyTaskResource(s,t,a,'effect');log(s,'复核通过，设备恢复运行','success',{kind:'asset_verified',agentId:a.id,taskId:t.id})}
 completeTask(s,t,a,c);
}
function ownedWorkTask(s,t,a){
 const tasks=worldTasks.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),actions=worldActions.get(s)?.store;
 if(typeof tasks?.work!=='function'||!execution||!environment||!resources||typeof actions?.stationary!=='function')return false;
 const context={tick:s.tick},result=tasks.work(t.id,execution.store,environment,resources,actions,context,undefined,worldControls.get(s),worldLedgers.get(s));
 if(!result||!['none','route_to_site','energy_depleted','delivered','sample','detect','confirm','repair','verify','complete','deploy','build'].includes(result.effect)||typeof result.dropped!=='boolean'||!(result.actionIndex===null||Number.isSafeInteger(result.actionIndex)&&result.actionIndex>=0&&result.actionIndex<s.actions.length))throw Error('invalid native task work effects');
 if(result.published)return true;
 const terminalAction=result.actionIndex===null?null:s.actions[result.actionIndex];
 if(result.effect==='none')return true;
 if(result.effect==='route_to_site'){
  const route=routeBetween(s,a,t.target,3.7);
  if(!route){if(s.roadblocks?.length){startRoadblockWait(s,a,t.target,s.roadblocks[0].id,'loading');return true}settleTaskAction(s,t,a,'failed','unreachable_target');releaseTaskResource(s,t,a);setAgentExecution(s,a,{status:'idle'});setAgentExecution(s,a,{work:0});requeueTask(s,t);finishWorld(s,true);log(s,'备件到维修点的路径不可达','warning',{kind:'run_failed',reason:'unreachable_target',agentId:a.id,taskId:t.id});return true}
  tasks.work(t.id,execution.store,environment,resources,actions,context,route);log(s,`${a.name} 已装载备件`,'info',{kind:'part_loaded',agentId:a.id,taskId:t.id});return true;
 }
 if(result.effect==='energy_depleted'){
  if(terminalAction)logActionStatus(s,terminalAction,'failed','energy_depleted');
  if(result.dropped)log(s,'运输中断，备件留在当前位置','warning',{kind:'part_dropped',agentId:a.id,taskId:t.id});
  incrementWorldCounter(s,'replans');log(s,`${a.name} 电量耗尽，任务重新分配`,'warning',{kind:'energy_depleted',agentId:a.id,taskId:t.id});return true;
 }
 if(result.effect==='delivered')log(s,'备件已送至维修点','success',{kind:'part_delivered',agentId:a.id,taskId:t.id});
 else if(result.effect==='build'){const site=s.construction.sites.find(v=>v.id===t.buildSite);log(s,`设施「${site.name}」建设完成`,'success',{kind:'construction_completed',siteId:site.id,obstacleId:site.obstacleId,agentId:a.id,taskId:t.id,assignmentId:t.assignmentId})}
 else if(result.effect==='deploy')log(s,`${a.name} 已部署通信中继`,'success',{kind:'relay_deployed',agentId:a.id,taskId:t.id,assignmentId:t.assignmentId,position:[a.x,a.y]});
 else if(result.effect==='sample')log(s,`${a.name} 已完成采样`,'success',{kind:'sample_collected',agentId:a.id,taskId:t.id,position:t.target.slice()});
 else if(result.effect==='repair')logRepairCompletion(s,t,a);
 else if(result.effect==='verify')log(s,'复核通过，设备恢复运行','success',{kind:'asset_verified',agentId:a.id,taskId:t.id});
 if(terminalAction)logActionStatus(s,terminalAction,'completed');log(s,`「${t.name}」完成`,'success',{kind:'task_completed',taskId:t.id,agentId:a.id});return true;
}
function finishOperation(s,t,a,action){
 const operation=action.operation,position=operation==='collect_sample'?t.target.slice():[a.x,a.y],assignmentId=t.assignmentId;
 t.operationState={last:operation,...(operation.startsWith('dock_')?{position,assignmentId,distance:a.distance}:{})};
 const part=s.part;
 if(operation==='collect_sample'){
  log(s,`${a.name} 已完成采样`,'success',{kind:'sample_collected',agentId:a.id,taskId:t.id,position});
 }else if(operation==='load'){
  applyTaskResource(s,t,a,'load');
  setTaskPhase(s,t,'to_site');
  log(s,`${a.name} 已装载备件`,'info',{kind:'part_loaded',agentId:a.id,taskId:t.id});
 }else if(operation==='unload'){
  part.location='ground';part.position=t.target.slice();part.carrierId=null;
 }else if(operation==='handoff'){
  applyTaskResource(s,t,a,'deliver');
  log(s,'备件已送至维修点','success',{kind:'part_delivered',agentId:a.id,taskId:t.id});
 }else if(operation==='install'){
  part.location='consumed';part.position=null;
 }else if(operation==='self_test'){
  part.reservedBy=null;s.asset.condition='repaired';
  log(s,'备件已使用，设备完成维修','success',{kind:'asset_repaired',agentId:a.id,taskId:t.id});
 }
 const componentState={diagnose:'diagnosed',remove:'removed',install:'installed',self_test:'tested'};
 const result={operation,assignmentId,position,observedTick:s.tick,
  ...(operation==='collect_sample'?{sampleId:t.id}:{partId:'spare_part',
  ...(t.behavior==='deliver'?{partLocation:part.location,partPosition:part.position,quantity:1}:{componentState:componentState[operation]}),
  ...(operation==='diagnose'?{condition:s.asset.condition,diagnosis:s.asset.diagnosis}:{}),
  ...(operation==='install'?{consumed:1}:{}),
  ...(operation==='self_test'?{passed:true}:{})})};
 setAction(s,action,{result});
 log(s,`「${t.name}」完成${Operations.labels[operation]}`,'success',{
  kind:'task_operation_completed',requestId:action.requestId,taskId:t.id,agentId:a.id,assignmentId,operation,
 });
 if(operation==='handoff'||operation==='self_test'||operation==='collect_sample')completeTask(s,t,a);
 else{
  setAgentExecution(s,a,{status:'assigned',route:[],work:0});
  actionStatus(s,action,'completed');
 }
}
function advanceTaskOperation(s,t,a,action){
 const reason=Operations.operationBlock(s,t,a,action.operation);
 if(reason||!taskReachable(s,a,t)){
  setAgentExecution(s,a,{status:'assigned',route:[],work:0});
  actionStatus(s,action,'failed',reason||'out_of_reach');
  return;
 }
 const cost=Math.min(a.battery,a.workEnergyPerTick??.08);
 thermalSpent(s,a,cost);
 setAgentMotion(s,a,{battery:a.battery-cost});
 if(a.battery<=0)return;
 const progress=action.progress+1;
 setAction(s,action,{progress});
 if(progress>=Operations.duration(t,action.operation))finishOperation(s,t,a,action);
}
const sampleReportWindowTicks=120;
function waitingForSampleReports(s){
 return s.actions.some(action=>{
  if(action.operation!=='collect_sample'||action.status!=='completed')return false;
  const reports=(s.sampleReports||[]).filter(r=>r.agentId===action.agentId&&r.taskId===action.taskId);
  return reports.some(r=>r.status==='pending')||
   (s.tick-action.updatedTick<sampleReportWindowTicks&&!reports.some(r=>r.status==='delivered'));
 });
}
function workTask(s,t,a){
 if(ownedWorkTask(s,t,a))return;
 if(!thermalWork(s,a))return;
 const rules=taskRuleProviders.get(s);if(rules){const before=a.battery;nativeWorkTask(s,t,a,rules);thermalSpent(s,a,before-a.battery);return}
 const action=s.executionMode==='primitive'&&s.actions.find(row=>row.operation&&row.status==='accepted'&&row.taskId===t.id&&row.agentId===a.id);
 if(action){advanceTaskOperation(s,t,a,action);return}
 if(t.behavior==='deliver'){
  if(t.phase==='to_pickup')setTaskPhase(s,t,'loading');
  if(t.phase==='loading'){setAgentExecution(s,a,{work:a.work+1});thermalSpent(s,a,Math.min(a.battery,a.workEnergyPerTick??.08));setAgentMotion(s,a,{battery:Math.max(0,a.battery-(a.workEnergyPerTick??.08))});if(a.battery<=0)return;if(a.work>=4){const route=routeBetween(s,a,t.target,3.7);if(!route){if(s.roadblocks?.length){startRoadblockWait(s,a,t.target,s.roadblocks[0].id,'loading');return}settleTaskAction(s,t,a,'failed','unreachable_target');releaseTaskResource(s,t,a);setAgentExecution(s,a,{status:'idle'});setAgentExecution(s,a,{work:0});requeueTask(s,t);finishWorld(s,true);log(s,'备件到维修点的路径不可达','warning',{kind:'run_failed',reason:'unreachable_target',agentId:a.id,taskId:t.id});return}applyTaskResource(s,t,a,'load');setAgentExecution(s,a,{work:0});setTaskPhase(s,t,'to_site');setAgentExecution(s,a,{route:route});log(s,`${a.name} 已装载备件`,'info',{kind:'part_loaded',agentId:a.id,taskId:t.id})}return}
  if(t.phase==='to_site')setTaskPhase(s,t,'unloading');
  if(t.phase==='unloading'){setAgentExecution(s,a,{work:a.work+1});thermalSpent(s,a,Math.min(a.battery,a.workEnergyPerTick??.08));setAgentMotion(s,a,{battery:Math.max(0,a.battery-(a.workEnergyPerTick??.08))});if(a.battery<=0)return;if(a.work>=5){applyTaskResource(s,t,a,'deliver');log(s,'备件已送至维修点','success',{kind:'part_delivered',agentId:a.id,taskId:t.id});completeTask(s,t,a)}return}
 }
 setAgentExecution(s,a,{work:a.work+1});thermalSpent(s,a,Math.min(a.battery,a.workEnergyPerTick??.08));setAgentMotion(s,a,{battery:Math.max(0,a.battery-(a.workEnergyPerTick??.08))});if(a.battery<=0)return;if(a.work<t.duration)return;
 if(t.behavior==='build'){const site=s.construction.sites.find(v=>v.id===t.buildSite);log(s,`设施「${site.name}」建设完成`,'success',{kind:'construction_completed',siteId:site.id,obstacleId:site.obstacleId,agentId:a.id,taskId:t.id,assignmentId:t.assignmentId})}else if(t.behavior==='deploy')log(s,`${a.name} 已部署通信中继`,'success',{kind:'relay_deployed',agentId:a.id,taskId:t.id,assignmentId:t.assignmentId,position:[a.x,a.y]});else if(t.behavior==='sample')log(s,`${a.name} 已完成采样`,'success',{kind:'sample_collected',agentId:a.id,taskId:t.id,position:t.target.slice()});else if(t.behavior==='detect')applyTaskResource(s,t,a,'effect');else if(t.behavior==='confirm')applyTaskResource(s,t,a,'effect');else if(t.behavior==='repair'){applyTaskResource(s,t,a,'effect');logRepairCompletion(s,t,a)}else if(t.behavior==='verify'){applyTaskResource(s,t,a,'effect');log(s,'复核通过，设备恢复运行','success',{kind:'asset_verified',agentId:a.id,taskId:t.id})}completeTask(s,t,a);
}
function ownedEnding(s){const control=worldControls.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s),resources=worldResources.get(s);if(typeof control?.settleTick!=='function'||!execution||!environment||!tasks||!actions||!resources)return false;const peer=worldPeers.get(s),reports=worldReports.get(s),dispatch=worldDispatches.get(s),finalized=control.finalizationVersion===1&&peer&&reports&&dispatch;const outcome=control.settleTick(execution.store,environment,tasks,actions.store,resources,s.tick,...(finalized?[peer,reports,dispatch]:[]));if(!['already_done','completed','continue','wait_charge','wait_roadblock','failed'].includes(outcome))throw Error('invalid native ending result');return finalized?'finalized':true}
function step(s,physics=null){
 if(s.done)return s;if(s.sensorModel==='rapier-ray-v1'&&!sensorProviders.has(s))throw Error('ray sensor backend required');if(s.physicsMode==='rapier'&&!physics)throw Error('rapier physics adapter required');if(ownedWorldAdvance(s,physics))return s;const riskStart=s.riskMonitoringVersion===1?s.agents.map(a=>({x:a.x,y:a.y})):null;if(!ownedTimeTransitions(s,physics)){const ledger=worldLedgers.get(s);if(ledger)ledger.advance();else s.tick++;const timed=timeTransitions(s);restoreRoadblocks(s,timed.roadblocks);if(physics)physics.syncRoadblocks(s.roadblocks||[]);restoreTerrainEffects(s,timed.terrain);for(const t of timed.deadlines)log(s,`「${t.name}」超过截止时间`,'warning',{kind:'deadline_missed',taskId:t.id,deadline:t.deadline});restoreCommunication(s,timed.outages)}operatingEnergy(s);updateFixedSensors(s);processEvidenceReports(s);processSampleReports(s);processMessages(s);if(s.dispatchMode==='networked_reported')processCoordinatorReports(s);if(['networked','networked_external','networked_reported'].includes(s.dispatchMode))processDispatches(s);activateActions(s);
 // Independent ready branches may run concurrently; dispatch in declaration order.
 if(['rule','networked'].includes(s.dispatchMode)&&!ownedAutomaticDispatch(s)){
  if(s.dispatchMode==='networked')enqueueDispatches(s);
  else for(const [index,t] of orderedReady(s).entries()){const obs=dispatchObservation(s,t),id=choose(obs,s.policy);if(id)submitDecision(s,{requestId:`rule-${s.tick}-${index}`,taskId:t.id,agentId:id,observedTick:s.tick},'rule')}
 }
 if(!ownedTaskAdvance(s,physics)){
 // Sample one mutually exclusive state per device after dispatch and action activation.
 for(const a of s.agents){if(a.roadblockWait&&Number.isSafeInteger(a.roadblockWaitTicks))setAgentExecution(s,a,{roadblockWaitTicks:a.roadblockWaitTicks+1});if(!a.activity)continue;const waitingCharge=a.status==='manual'&&s.actions.some(x=>x.agentId===a.id&&x.type==='charge'&&x.status==='accepted'&&x.phase==='waiting');const kind=a.disabled?'unavailable':a.roadblockWait?'taskWaiting':a.status==='assigned'?'taskWaiting':a.status==='working'?'task':waitingCharge?'chargeWaiting':a.status==='manual'?'manual':'idle';setAgentExecution(s,a,{activity:{...a.activity,[kind]:a.activity[kind]+1}})}
 for(const t of s.tasks.filter(t=>t.status==='active')){
  const a=s.agents.find(x=>x.id===t.assignee);if(a.status!=='working'||a.roadblockWait)continue;markTaskStarted(s,t,a);
  if(s.physicsMode==='rapier'){const reach=t.behavior==='repair'?t.target:t.behavior==='deliver'&&t.phase==='to_pickup'&&s.part.location==='ground'?s.part.position:t.behavior==='deliver'&&t.phase==='to_site'?t.target:null;if(reach&&Math.hypot(a.x-reach[0],a.y-reach[1])<=4&&Nav.clearSegment([a.x,a.y],reach,worldObstacles(s),0,s.worldSize??100))setAgentExecution(s,a,{route:[]});}
  const previousPhase=t.phase;if(a.route.length){moveAlongRoute(s,a,physics,t.behavior==='deliver')}
  else {workTask(s,t,a)}
  if(s.executionMode==='primitive'&&a.status!=='assigned'&&t.behavior==='deliver'&&['to_pickup','loading'].includes(previousPhase)&&t.phase==='to_site'){setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{status:'assigned'});settleTaskAction(s,t,a,'completed')}
  if(a.blockedTicks===10&&(a.collisionReplans||0)<3&&a.route.length){const goal=t.behavior==='deliver'&&t.phase==='to_pickup'?s.part.position:t.target;replanAroundAgents(s,a,goal,t.behavior==='repair'||(t.behavior==='deliver'&&(t.phase==='to_site'||(t.phase==='to_pickup'&&s.part.location==='ground')))||occupiedTaskTarget(s,a,goal))};
  if(a.blockedTicks>=60&&t.status==='active'){settleTaskAction(s,t,a,'failed','collision_blocked');releaseTaskResource(s,t,a);setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{status:'idle'});requeueTask(s,t);finishWorld(s,true);log(s,'设备持续受阻，实验终止','warning',{kind:'run_failed',reason:'collision_blocked',agentId:a.id,taskId:t.id});break}
  if(s.done)break;
  if(a.battery<=0&&t.status==='active'){settleTaskAction(s,t,a,'failed','energy_depleted');releaseTaskResource(s,t,a);setAgentExecution(s,a,{disabled:true,status:'fault',route:[]});requeueTask(s,t);setAgentExecution(s,a,{work:0});incrementWorldCounter(s,'replans');log(s,`${a.name} 电量耗尽，任务重新分配`,'warning',{kind:'energy_depleted',agentId:a.id,taskId:t.id})}
 }
 }
 if(!s.done&&!ownedActionAdvance(s,physics))updateActions(s,physics);
 if(riskStart){const inside=(p,z)=>p.x>=z.x&&p.x<=z.x+z.w&&p.y>=z.y&&p.y<=z.y+z.h;for(let i=0;i<s.agents.length;i++){const a=s.agents[i];for(const z of s.riskZones)if(!inside(riskStart[i],z)&&inside(a,z))log(s,`${a.name} 进入风险区域「${z.name}」`,'warning',{kind:'risk_zone_entered',agentId:a.id,zoneId:z.id})}}
 // End-of-tick classification is delegated to the selected task-rule backend;
 // route and charge feasibility remain host-side navigation queries.
 finishThermals(s);
 const ending=ownedEnding(s);if(!ending){let outcome='already_done',readyTasks=[],recoverable=[];
 if(!s.done){
  const allDone=s.tasks.every(t=>t.status==='done'),busy=s.tasks.some(t=>t.status==='active')||s.actions.some(a=>a.status==='pending'||a.status==='accepted');
  let candidateIds=new Set();if(!allDone&&!busy){readyTasks=s.tasks.filter(t=>ready(s,t));for(const t of readyTasks)if(dispatchObservation(s,t).candidates.length){candidateIds.add(t.id);break}if(!candidateIds.size)recoverable=chargeRecoveryCandidates(s,readyTasks)}
  const rules=taskRuleProviders.get(s);
  if(rules){const readyIds=new Set(readyTasks.map(t=>t.id)),input={tasks:s.tasks.map(t=>({status:t.status,ready:readyIds.has(t.id),hasCandidate:candidateIds.has(t.id)})),actionStatuses:s.actions.map(a=>a.status),hasRecoverableAgent:recoverable.length>0,hasRoadblock:!!s.roadblocks?.length};outcome=rules.termination(input);if(!['completed','continue','wait_charge','wait_roadblock','failed'].includes(outcome))throw Error('invalid native termination result')}
  else outcome=allDone?(waitingForSampleReports(s)?'continue':'completed'):busy||candidateIds.size?'continue':recoverable.length?'wait_charge':s.roadblocks?.length?'wait_roadblock':'failed';
 }
 if(outcome==='failed'&&(rescueRecoveryPossible(s,readyTasks)||flightRecoveryPossible(s,readyTasks)))outcome='continue';
 if(outcome==='completed'){finishWorld(s);log(s,'任务链完成，实验结束','success',{kind:'run_completed'})}
 else if(outcome==='wait_charge'){const agentIds=recoverable.map(a=>a.id),control=worldControls.get(s);if(control){if(control.recover(agentIds,s))log(s,'等待低电量设备提交补能动作','warning',{kind:'charge_recovery_wait_started',agentIds})}else if(!s.chargeRecovery){s.chargeRecovery={startedTick:s.tick,agentIds};log(s,'等待低电量设备提交补能动作','warning',{kind:'charge_recovery_wait_started',agentIds})}else s.chargeRecovery.agentIds=agentIds}
 else if(outcome==='failed'){finishWorld(s,true);const blocked=readyTasks[0];const reason=blocked?taskPrecondition(s,blocked):null;log(s,'没有可执行的任务或可用设备，任务链无法继续','warning',{kind:'run_failed',...(reason?{reason}:{}),...(blocked?{taskId:blocked.id}:{})})}
 if(outcome!=='wait_charge'&&s.chargeRecovery){log(s,'退出补能等待','info',{kind:'charge_recovery_wait_ended',startedTick:s.chargeRecovery.startedTick});if(!worldControls.has(s))delete s.chargeRecovery}}
 if(s.done){if(ending!=='finalized'){cancelFixedSensorReports(s);cancelEvidenceReports(s);cancelSampleReports(s);cancelMessages(s);cancelDispatches(s);cancelActions(s);for(const a of s.agents)clearRoadblockWait(s,a,'cancelled');if(s.communication.reporting){const store=worldReports.get(s);if(store)store.cancel('status',s);else{s.communication.reporting.failed+=s.communication.reporting.queue.length;s.communication.reporting.queue=[]}}}}else if(s.dispatchMode==='networked_reported'&&s.tick%s.communication.reporting.interval===0)scheduleCoordinatorReports(s);refreshPerceptions(s);return s;
}
// Administrative handover cancels queued dispatches, while already assigned tasks continue.
function setDispatchMode(s,mode){
 if(s.done)return {ok:false,reason:'world_finished'};if(!['rule','networked','external','networked_external','networked_reported'].includes(mode))return {ok:false,reason:'invalid_dispatch_mode'};if(mode===s.dispatchMode)return {ok:true,changed:false};
 const previous=s.dispatchMode,net=s.communication;cancelDispatches(s,'mode_changed');if(!worldDispatches.has(s))net.dispatchAvoid={};if(previous==='networked_reported'&&net.reporting){const r=net.reporting,store=worldReports.get(s),cancelled=store?store.cancel('status',s,true):r.queue.length;if(!store){r.failed+=cancelled;r.queue=[];r.reports={}}if(cancelled)log(s,'指挥方式切换，未送达的状态报告已取消','warning',{kind:'reports_cancelled',count:cancelled})}
 const control=worldControls.get(s);if(control)control.mode(mode);else s.dispatchMode=mode;log(s,'指挥方式已切换','info',{kind:'dispatch_mode_changed',previous,mode});if(mode==='networked_reported'){if(!worldReports.has(s)&&!net.reporting)net.reporting={interval:net.config.statusInterval??5,maxAge:net.config.statusMaxAge??20,nextId:1,queue:[],reports:{},sent:0,delivered:0,failed:0};scheduleCoordinatorReports(s)}return {ok:true,changed:true};
}
// The assignment generation and observation tick prevent stale revocations affecting new work.
function ownedRevoke(s,input){
 const requests=worldRequests.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),tasks=worldTasks.get(s),actions=worldActions.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 if(typeof requests?.revoke!=='function'||!execution||!environment||!resources||!tasks||!actions||!control||!ledger)return null;
 const request=attributed(s,{requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,assignmentId:input.assignmentId,observedTick:input.observedTick,...(input.requireBlockedSince!==undefined?{requireBlockedSince:input.requireBlockedSince}:{})});
 const result=requests.revoke(request,execution.store,environment,resources,tasks,actions.store,control,ledger,s.tick);if(!result||typeof result.ok!=='boolean')throw Error('invalid native revocation result');if(result.ok&&!result.duplicate&&result.revocation.status==='accepted')refreshPerceptions(s);return result;
}
function revokeTask(s,input){
 return requestMutation(s,()=>revokeTaskImpl(s,input));
}
function revokeTaskImpl(s,input){
 if(!input||typeof input.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.requestId)||typeof input.taskId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.taskId)||typeof input.agentId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.agentId)||!Number.isSafeInteger(input.assignmentId)||input.assignmentId<1||!Number.isSafeInteger(input.observedTick)||input.observedTick<0||(input.requireBlockedSince!==undefined&&(!Number.isSafeInteger(input.requireBlockedSince)||input.requireBlockedSince<0||input.requireBlockedSince>input.observedTick)))return {ok:false,reason:'invalid_revocation'};
 const native=ownedRevoke(s,input);if(native)return native;
 const store=worldRequests.get(s),history=s.revocations||[];if(!store){const prior=history.find(x=>x.requestId===input.requestId);if(prior){const same=['taskId','agentId','assignmentId','observedTick','requireBlockedSince'].every(k=>prior[k]===input[k]);return same?{ok:true,duplicate:true,revocation:clone(prior)}:{ok:false,reason:'request_id_conflict'}}
 if(s.done)return {ok:false,reason:'world_finished'};if(!['external','networked_external','networked_reported'].includes(s.dispatchMode))return {ok:false,reason:'external_mode_required'};if(history.length>=1000)return {ok:false,reason:'revocation_limit'}}
 const t=s.tasks.find(x=>x.id===input.taskId),a=s.agents.find(x=>x.id===input.agentId),rules=taskRuleProviders.get(s);let reason=null,transition=null;
 const prepared=store?.prepareRevocation(attributed(s,{requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,assignmentId:input.assignmentId,observedTick:input.observedTick,...(input.requireBlockedSince!==undefined?{requireBlockedSince:input.requireBlockedSince}:{})}),s,taskBlockedSince(s,a,t));if(prepared&&(!prepared.ok||prepared.duplicate))return prepared;
 if(rules){reason=rules.checkRevocation(s,input);if(reason!==null&&!['stale_observation','assignment_changed','route_condition_changed'].includes(reason))throw Error('invalid native revocation result');if(!reason){if(!t||!a)throw Error('invalid native revocation acceptance');transition=rules.revokeTransition(s,t,a,input);if(!transition||transition.taskId!==t.id||transition.agentId!==a.id||transition.assignmentId!==input.assignmentId||transition.taskStatus!=='pending'||transition.agentStatus!=='idle'||transition.replans!==s.replans+1||typeof transition.releasePart!=='boolean'||typeof transition.dropPart!=='boolean'||transition.dropPart&&!transition.releasePart||(transition.dropPart?(!Array.isArray(transition.dropPosition)||transition.dropPosition.length!==2||!transition.dropPosition.every(Number.isFinite)):transition.dropPosition!==null))throw Error('invalid native revocation transition')}}
 else if(input.observedTick>s.tick||s.tick-input.observedTick>(s.communication.config.decisionMaxAge??5))reason='stale_observation';else if(!t||!a||t.status!=='active'||t.assignee!==a.id||t.assignmentId!==input.assignmentId)reason='assignment_changed';else if(input.requireBlockedSince!==undefined&&taskBlockedSince(s,a,t)!==input.requireBlockedSince)reason='route_condition_changed';
 if(prepared&&(prepared.revocation.reason??null)!==reason)throw Error('native revocation admission diverged');
 if(!reason){for(const action of s.actions.filter(x=>x.agentId===a.id&&['pending','accepted'].includes(x.status)))actionStatus(s,action,'cancelled','task_revoked');if(worldResources.has(s))releaseTaskResource(s,t,a);else if(transition){if(transition.dropPart){s.part.location='ground';s.part.position=transition.dropPosition;s.part.carrierId=null;log(s,'运输中断，备件留在当前位置','warning',{kind:'part_dropped',agentId:a.id,taskId:t.id})}if(transition.releasePart){s.part.reservedBy=null;setTaskPhase(s,t,null)}}else releaseTaskResource(s,t,a);clearRoadblockWait(s,a,'cancelled');requeueTask(s,t,true);setAgentExecution(s,a,{status:transition?transition.agentStatus:'idle'});setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{work:0});setAgentExecution(s,a,{blockedTicks:0});setAgentExecution(s,a,{taskNeedsRoute:null});if(!worldControls.has(s))s.replans=transition?transition.replans:s.replans+1;log(s,`「${t.name}」已撤回，等待重新分配`,'warning',{kind:'task_revoked',requestId:input.requestId,taskId:t.id,agentId:a.id,assignmentId:input.assignmentId});refreshPerceptions(s)}
 const revocation=store?store.commitRevocation(prepared.ticket,s,prepared.revocation):attributed(s,{requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,assignmentId:input.assignmentId,observedTick:input.observedTick,...(input.requireBlockedSince!==undefined?{requireBlockedSince:input.requireBlockedSince}:{}),appliedTick:s.tick,status:reason?'rejected':'accepted',...(reason?{reason}:{})});if(!store){if(!s.revocations)s.revocations=history;history.push(revocation)}if(reason)log(s,'任务撤回被拒绝','warning',{kind:'revocation_rejected',requestId:input.requestId,taskId:input.taskId,agentId:input.agentId,reason});return {ok:true,duplicate:false,revocation:clone(revocation)};
}
function ownedInterrupt(s,input){
 const tasks=worldTasks.get(s),execution=worldExecutions.get(s),environment=worldEnvironments.get(s),resources=worldResources.get(s),actions=worldActions.get(s),control=worldControls.get(s),ledger=worldLedgers.get(s);
 if(typeof tasks?.interrupt!=='function'||!execution||!environment||!resources||!actions||!control||!ledger)return null;
 const result=tasks.interrupt(input,execution.store,environment,resources,actions.store,control,ledger,s.tick);if(!result||typeof result.ok!=='boolean')throw Error('invalid native interruption result');
 if(!result.ok)return result;
 for(const effect of result.effects){const a=s.agents.find(x=>x.id===effect.agentId);
  if(effect.kind==='action_status'){const action=s.actions[effect.index];if(!action||action.status!==effect.status||action.reason!==effect.reason)throw Error('invalid native interruption action');logActionStatus(s,action,effect.status,effect.reason)}
  else if(effect.kind==='low_energy_injected')log(s,`${a.name} 电量降至 ${effect.level}，退出当前工作`,'warning',{kind:effect.kind,agentId:a.id,before:effect.before,level:effect.level,amount:effect.amount});
  else if(effect.kind==='part_dropped')log(s,'运输中断，备件留在当前位置','warning',{kind:effect.kind,agentId:a.id,taskId:effect.taskId});
  else if(effect.kind==='low_energy_replan'){incrementWorldCounter(s,'replans');log(s,`${a.name} 电量不足，任务等待重新分配`,'warning',{kind:effect.kind,agentId:a.id,taskId:effect.taskId})}
  else if(effect.kind==='wait_cancelled')logCancelledWait(s,a,effect.wait);
  else if(effect.kind==='device_fault'){incrementWorldCounter(s,'faults');if(effect.taskId)incrementWorldCounter(s,'replans');log(s,effect.taskId?`${a.name} 设备退出，任务等待重新分配`:`${a.name} 设备故障，等待现场恢复`,'warning',{kind:effect.kind,agentId:a.id,...(effect.taskId?{taskId:effect.taskId}:{}),...(effect.targeted?{targeted:true,...(effect.expectedFaultGeneration!==undefined?{expectedFaultGeneration:effect.expectedFaultGeneration}:{})}:{})})}
  else throw Error('invalid native interruption effect');
 }refreshPerceptions(s);return {ok:true};
}
function fault(s){const native=ownedInterrupt(s,{kind:'fault'});if(native)return native.ok;if(s.done)return false;let t=s.tasks.find(x=>x.status==='active');if(!t)return false;let a=s.agents.find(x=>x.id===t.assignee);settleTaskAction(s,t,a,'failed','agent_unavailable');for(const action of s.actions.filter(x=>x.agentId===a.id&&['move','charge'].includes(x.type)&&x.status==='accepted'))actionStatus(s,action,'failed','agent_unavailable');releaseTaskResource(s,t,a);clearRoadblockWait(s,a,'cancelled');if(a.recoverableFault)setAgentExecution(s,a,{faultGeneration:a.faultGeneration+1});setAgentExecution(s,a,{disabled:true,status:'fault',route:[]});setAgentExecution(s,a,{work:0});setAgentExecution(s,a,{taskNeedsRoute:null});requeueTask(s,t);incrementWorldCounter(s,'faults');incrementWorldCounter(s,'replans');log(s,`${a.name} 设备退出，任务等待重新分配`,'warning',{kind:'device_fault',taskId:t.id,agentId:a.id});refreshPerceptions(s);return true}
// Targeted administrative faults also cover idle, manual and resident devices.
// Recoverable actors require the displayed generation; an old condition cannot
// create another incident after a successful reset.
function injectFault(s,input){
 if(!input||typeof input!=='object'||Array.isArray(input)||!Object.hasOwn(input,'agentId')||typeof input.agentId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(input.agentId)||Object.keys(input).some(k=>!['agentId','expectedFaultGeneration'].includes(k)))return {ok:false,reason:'invalid_fault'};
 const a=s.agents.find(a=>a.id===input.agentId);if(!a)return {ok:false,reason:'unknown_agent'};
 if(a.recoverableFault){if(!Number.isSafeInteger(input.expectedFaultGeneration)||input.expectedFaultGeneration<0||input.expectedFaultGeneration>10_000_000)return {ok:false,reason:'invalid_fault'}}else if(Object.hasOwn(input,'expectedFaultGeneration'))return {ok:false,reason:'invalid_fault'};
 if(s.done)return {ok:false,reason:'world_finished'};if(a.recoverableFault&&a.faultGeneration!==input.expectedFaultGeneration)return {ok:false,reason:'fault_changed'};if(a.disabled)return {ok:false,reason:'agent_unavailable'};
 const native=ownedInterrupt(s,{kind:'device_fault',agentId:a.id,...(a.recoverableFault?{expectedFaultGeneration:input.expectedFaultGeneration}:{})});if(native)return native;
 const task=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);
 for(const action of s.actions.filter(x=>x.agentId===a.id&&['pending','accepted'].includes(x.status)))actionStatus(s,action,action.status==='pending'?'rejected':'failed','agent_unavailable');
 if(task){releaseTaskResource(s,task,a);requeueTask(s,task);incrementWorldCounter(s,'replans')}clearRoadblockWait(s,a,'cancelled');
 if(a.recoverableFault)setAgentExecution(s,a,{faultGeneration:a.faultGeneration+1});setAgentExecution(s,a,{disabled:true,status:'fault',route:[],work:0,taskNeedsRoute:null});incrementWorldCounter(s,'faults');
 log(s,task?`${a.name} 设备退出，任务等待重新分配`:`${a.name} 设备故障，等待现场恢复`,'warning',{kind:'device_fault',agentId:a.id,...(task?{taskId:task.id}:{}),targeted:true,...(a.recoverableFault?{expectedFaultGeneration:input.expectedFaultGeneration}:{})});refreshPerceptions(s);return {ok:true};
}
// A forced low-energy perturbation retires current work without disabling the device.
function injectLowEnergy(s,agentId,level){
 const native=ownedInterrupt(s,{kind:'low_energy',agentId:agentId??null,level:Number.isFinite(level)?level:null});if(native)return native;
 if(s.done)return {ok:false,reason:'world_finished'};const a=s.agents.find(x=>x.id===agentId);if(!a)return {ok:false,reason:'unknown_agent'};if(a.disabled)return {ok:false,reason:'agent_unavailable'};if(!Number.isFinite(level)||level<1||level>5||level>=a.battery)return {ok:false,reason:'invalid_energy_level'};
 const before=a.battery;setAgentMotion(s,a,{battery:level});log(s,`${a.name} 电量降至 ${level}，退出当前工作`,'warning',{kind:'low_energy_injected',agentId:a.id,before,level,amount:before-level});
 for(const action of s.actions.filter(x=>x.agentId===a.id&&['pending','accepted'].includes(x.status)))actionStatus(s,action,action.status==='pending'?'rejected':'failed','low_battery');
 const task=s.tasks.find(t=>t.status==='active'&&t.assignee===a.id);if(task){releaseTaskResource(s,task,a);requeueTask(s,task);incrementWorldCounter(s,'replans');log(s,`${a.name} 电量不足，任务等待重新分配`,'warning',{kind:'low_energy_replan',agentId:a.id,taskId:task.id})}clearRoadblockWait(s,a,'cancelled');setAgentExecution(s,a,{route:[]});setAgentExecution(s,a,{work:0});setAgentExecution(s,a,{taskNeedsRoute:null});setAgentExecution(s,a,{status:a.relayState?.deployed?'deployed':'idle'});refreshPerceptions(s);return {ok:true};
}
function snapshot(s){return clone(s)}
function deliveryTravelMetrics(s){if(s.agents.some(a=>!a.deliveryTravel))return null;const sum=key=>s.agents.reduce((n,a)=>n+a.deliveryTravel[key],0),round=n=>Math.round(n*100)/100;return {emptyDistance:round(sum('emptyDistance')),loadedDistance:round(sum('loadedDistance')),emptyTicks:sum('emptyTicks'),loadedTicks:sum('loadedTicks')}}
function activityMetrics(s){const kinds=['task','taskWaiting','manual','chargeWaiting','idle','unavailable'];if(s.agents.some(a=>!a.activity||kinds.some(k=>!Number.isSafeInteger(a.activity[k])||a.activity[k]<0)||kinds.reduce((n,k)=>n+a.activity[k],0)!==s.tick))return null;const totals=Object.fromEntries(kinds.map(k=>[k,s.agents.reduce((n,a)=>n+a.activity[k],0)])),available=s.tick*s.agents.length-totals.unavailable,byRole=[];for(const role of new Set(s.agents.map(a=>a.role))){const agents=s.agents.filter(a=>a.role===role),load=agents.map(a=>a.activity.task+a.activity.manual);byRole.push({role,agents:agents.length,activeTicks:load.reduce((a,b)=>a+b,0),minActiveTicks:Math.min(...load),maxActiveTicks:Math.max(...load)})}return {...totals,available,availabilityRatio:s.tick*s.agents.length?available/(s.tick*s.agents.length):null,activeRatio:available?(totals.task+totals.manual)/available:null,byRole}}
function faultRecovery(s){
 if(s.recoveryEventsVersion!==1)return null;
 const events=s.events,records=[];
 for(let i=0;i<events.length;i++){const fault=events[i];if(fault.kind!=='device_fault'||!fault.taskId)continue;let assigned=null,started=null,completed=null,interrupted=null;
  for(let j=i+1;j<events.length;j++){const e=events[j];if(e.taskId!==fault.taskId)continue;if(['device_fault','energy_depleted','low_energy_replan','task_revoked'].includes(e.kind)){interrupted=e.kind;break;}if(!assigned&&e.kind==='task_assigned')assigned=e;else if(assigned&&!started&&e.kind==='task_work_started'&&e.assignmentId===assigned.assignmentId)started=e;else if(assigned&&e.kind==='task_completed'){completed=e;break}}
  records.push({taskId:fault.taskId,failedAgentId:fault.agentId,faultTick:fault.tick,interrupted,replacementAgentId:assigned?.agentId??null,assignedTick:assigned?.tick??null,startedTick:started?.tick??null,completedTick:completed?.tick??null,assignmentDelay:assigned?assigned.tick-fault.tick:null,startDelay:started?started.tick-fault.tick:null,completionDelay:completed?completed.tick-fault.tick:null});
 }
 const deviceOnly=events.filter(e=>e.kind==='device_fault'&&!e.taskId).map(e=>{const reset=events.find(r=>r.kind==='rescue_completed'&&r.faultSeq===e.seq&&r.targetAgentId===e.agentId);return {agentId:e.agentId,faultSeq:e.seq,faultTick:e.tick,restoredTick:reset?.tick??null,restoredBy:reset?.agentId??null}});
 return {...(deviceOnly.length?{deviceOnly:{faults:deviceOnly.length,restored:deviceOnly.filter(e=>e.restoredTick!==null).length,records:deviceOnly}}:{}),faults:records.length,reassigned:records.filter(r=>r.assignedTick!==null).length,started:records.filter(r=>r.startedTick!==null).length,completed:records.filter(r=>r.completedTick!==null).length,records};
}
// Aggregate the retained world's event log; only successful deliveries enter latency averages.
function peerMessageMetrics(s){
 if(s.peerMessageMetricsVersion!==1)return null;const sent=new Map(),delivered=[],failed=[],transmitted=[];
 for(const e of s.events){if(e.kind==='message_sent')sent.set(e.messageId,e);else if(e.kind==='message_delivered')delivered.push(e);else if(e.kind==='message_failed')failed.push(e);else if(e.kind==='message_hop_transmitted')transmitted.push(e)}
 const latency=delivered.map(e=>sent.has(e.messageId)?e.tick-sent.get(e.messageId).tick:null).filter(x=>Number.isSafeInteger(x)&&x>=0),reasons=['expired','unavailable','interrupted','out_of_range','dropped','run_ended',...(s.communication.config.lineOfSight?['obstructed']:[])];
 return {submitted:sent.size,delivered:delivered.length,failed:failed.length,pending:s.communication.queue.length,submittedBytes:[...sent.values()].reduce((n,e)=>n+e.bytes,0),limitedCompletedHops:transmitted.length,limitedCompletedBytes:transmitted.reduce((n,e)=>n+e.bytes,0),deliveryTicks:{n:latency.length,mean:latency.length?latency.reduce((a,b)=>a+b,0)/latency.length:null,max:latency.length?latency.reduce((a,b)=>Math.max(a,b),0):null},failureReasons:Object.fromEntries(reasons.map(reason=>[reason,failed.filter(e=>e.reason===reason).length]))};
}
function taskMilestones(s){
 if(s.recoveryEventsVersion!==1)return null;
 const records=new Map(s.tasks.map(t=>[t.id,{taskId:t.id,firstAssignedTick:null,firstStartedTick:null,completedTick:null,assignments:0,assignmentToCompletionTicks:null}]));
 for(const e of s.events){const r=records.get(e.taskId);if(!r)continue;if(e.kind==='task_assigned'){r.assignments++;if(r.firstAssignedTick===null)r.firstAssignedTick=e.tick}else if(e.kind==='task_work_started'&&r.firstStartedTick===null)r.firstStartedTick=e.tick;else if(e.kind==='task_completed'&&r.completedTick===null)r.completedTick=e.tick}
 for(const r of records.values())if(r.firstAssignedTick!==null&&r.completedTick!==null)r.assignmentToCompletionTicks=r.completedTick-r.firstAssignedTick;
 return [...records.values()];
}
function metrics(s){const operating=Power.metrics(s),enabled=s.agents.filter(a=>a.thermal);return {...(operating?{operatingEnergy:operating}:{}),...(s.agents.some(a=>a.rescue)?{rescue:{configuredDevices:s.agents.filter(a=>a.rescue).length,attempts:s.actions.filter(a=>a.type==='rescue').length,active:s.actions.filter(a=>a.type==='rescue'&&['pending','accepted'].includes(a.status)).length,completed:s.events.filter(e=>e.kind==='rescue_completed').length,failures:s.actions.filter(a=>a.type==='rescue'&&['failed','rejected'].includes(a.status)).length,cancelled:s.actions.filter(a=>a.type==='rescue'&&a.status==='cancelled').length,workTicks:s.actions.filter(a=>a.type==='rescue').reduce((n,a)=>n+(a.progress||0),0)}}:{}),...(s.construction?{construction:{sites:s.construction.sites.length,built:s.construction.sites.filter(v=>v.status==='built').length,pending:s.construction.sites.filter(v=>v.status==='planned').length}}:{}),...(s.materials?{materials:Materials.metrics(s.materials)}:{}),...(enabled.length?{thermal:{devices:enabled.length,protected:enabled.filter(a=>a.thermalState.protected).length,trips:enabled.reduce((n,a)=>n+a.thermalState.trips,0),protectionTicks:enabled.reduce((n,a)=>n+a.thermalState.protectionTicks,0),peakC:Math.max(...enabled.map(a=>a.thermalState.peakC)),limitViolations:enabled.filter(a=>a.thermalState.peakC>a.thermal.limitC+1e-7).length}}:{}),taskMilestones:taskMilestones(s),samplesCollected:s.events.filter(e=>e.kind==='sample_collected').length,peerMessages:peerMessageMetrics(s),boundaryInterventions:s.boundaryMonitoringVersion===1?s.events.filter(e=>e.kind==='boundary_exit_prevented').length:null,footprintBoundaryExits:s.footprintMonitoringVersion===1?s.events.filter(e=>e.kind==='footprint_boundary_exit').length:null,riskZoneEntries:[1,2].includes(s.riskMonitoringVersion)?s.events.filter(e=>e.kind==='risk_zone_entered').length:null,roadblockWaitTicks:s.agents.every(a=>Number.isSafeInteger(a.roadblockWaitTicks))?s.agents.reduce((n,a)=>n+a.roadblockWaitTicks,0):null,faultRecovery:faultRecovery(s),activity:activityMetrics(s),deliveryTravel:deliveryTravelMetrics(s),completed:s.tasks.filter(t=>t.status==='done').length,total:s.tasks.length,deadlineTasks:s.tasks.filter(t=>t.deadline!==undefined).length,deadlineMissed:s.events.filter(e=>e.kind==='deadline_missed').length,ticks:s.tick,replans:s.replans,revokedTasks:(s.revocations||[]).filter(v=>v.status==='accepted').length,proposedTasks:(s.proposals||[]).filter(v=>v.status==='accepted').length,evidenceDelivered:(s.evidenceReports||[]).filter(v=>v.status==='delivered').length,evidenceFailed:(s.evidenceReports||[]).filter(v=>v.status==='failed').length,faults:s.faults,energyDepletions:s.events.filter(e=>e.kind==='energy_depleted').length,relayHops:s.events.filter(e=>e.kind==='message_relayed').length,dispatchSent:s.events.filter(e=>e.kind==='dispatch_sent').length,dispatchFailed:s.events.filter(e=>e.kind==='dispatch_failed').length,dispatchDelivered:s.events.filter(e=>e.kind==='dispatch_delivered').length,reportSent:s.communication.reporting?.sent||0,reportDelivered:s.communication.reporting?.delivered||0,reportFailed:s.communication.reporting?.failed||0,distance:Math.round(s.agents.reduce((n,a)=>n+a.distance,0)),terrainDistance:Math.round(s.agents.reduce((n,a)=>n+(a.terrainDistance||0),0)*100)/100,terrainReplans:s.events.filter(e=>e.kind==='terrain_route_replanned').length,terrainEffectDistance:Math.round(s.agents.reduce((n,a)=>n+(a.terrainEffectDistance||0),0)*100)/100,terrainEffectAgents:new Set(s.events.filter(e=>e.kind==='terrain_effect_exposure').map(e=>e.agentId)).size,energyUsed:Math.round((s.agents.reduce((n,a)=>n+a.initialBattery-a.battery,0)-s.events.filter(e=>e.kind==='low_energy_injected').reduce((n,e)=>n+e.amount,0)+s.actions.filter(a=>a.type==='charge').reduce((n,a)=>n+(a.energyAdded||0),0))*100)/100,energyCharged:Math.round(s.actions.filter(a=>a.type==='charge').reduce((n,a)=>n+(a.energyAdded||0),0)*100)/100,energyInjected:Math.round(s.events.filter(e=>e.kind==='low_energy_injected').reduce((n,e)=>n+e.amount,0)*100)/100,collisionContacts:s.collisionContacts}}
const api={previewSceneGeometry,withWorldTransaction,sceneEditingSupported,editSceneGeometry,submitEquipmentCommand,roverSurveySupported,taskOperationsSupported,describeTaskOperation,directionalMotionSupported,bindWorldAdvance,bindWorldActionAdvance,bindWorldTaskAdvance,bindWorldCoordinatorObservations,bindWorldAgentObservations,bindWorldTransaction,restoreHostState,bindWorldControl,bindWorldRequests,bindWorldEnvironment,bindWorldPerceptions,bindWorldResources,bindWorldDispatch,withCoordinator,bindWorldReports,bindWorldPeer,bindWorldActions,bindWorldExecution,bindWorldTasks,bindWorldMotion,bindWorldLedger,disposeWorld,bindNavigation,bindRaySensors,bindTaskRules,bindCommunicationRules,footprintCrossing,cancelAction,peerMessageMetrics,injectRoadblock,faultRecovery,scene:SCENE,getScene,validateScene,normalizeScene,withLinkProfile,create,step,setDispatchMode,revokeTask,normalizeSurveyTask,proposeSurvey,fault,injectFault,injectLowEnergy,snapshot,metrics,observe,assign,dispatchObservation,choose,refreshPerceptions,sendMessage,submitEvidence,submitSampleReport,interruptCommunication,injectTerrainEffect,submitAction,coordinatorObservation,submitDecision,submitExternalDecision};
for(const key of ['step','submitEquipmentCommand','setDispatchMode','revokeTask','proposeSurvey','fault','injectFault','injectLowEnergy','refreshPerceptions','assign','sendMessage','submitEvidence','submitSampleReport','interruptCommunication','injectRoadblock','injectTerrainEffect','submitAction','cancelAction','submitDecision','submitExternalDecision']){const operation=api[key];api[key]=(s,...args)=>{const driver=worldTransactions.get(s);return driver?driver.run(()=>operation(s,...args)):operation(s,...args)}}
if(typeof module!=='undefined')module.exports=api;else{root.SandboxWorldCore=api;root.SandboxEngine=api;}
})(typeof globalThis!=='undefined'?globalThis:this);
