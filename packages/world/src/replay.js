/* Structural validation for read-only snapshot archives; this is not an authenticity check. */
(function(root){
'use strict';
const E=typeof module!=='undefined'?require('./world-core'):root.SandboxEngine;
const Edits=typeof module!=='undefined'?require('./scene-edits'):root.SandboxSceneEdits;
const Surface=typeof module!=='undefined'?require('./surface-domain'):root.SandboxSurfaceDomain;
const Recording=typeof module!=='undefined'?require('./recording-context'):root.SandboxRecordingContext;
const Thermal=typeof module!=='undefined'?require('./thermal'):root.SandboxThermal;
const Relay=typeof module!=='undefined'?require('./relay'):root.SandboxRelay;
const Materials=typeof module!=='undefined'?require('./materials'):root.SandboxMaterials;
const Construction=typeof module!=='undefined'?require('./construction'):root.SandboxConstruction;
const Rescue=typeof module!=='undefined'?require('./rescue'):root.SandboxRescue;
const Power=typeof module!=='undefined'?require('./operating-power'):root.SandboxOperatingPower;
const Device=typeof module!=='undefined'?require('./device-capabilities'):root.SandboxDeviceCapabilities;
const Flight=typeof module!=='undefined'?require('./flight'):root.SandboxFlight;
const Maintenance=typeof module!=='undefined'?require('./maintenance-order'):root.SandboxMaintenanceOrder;
const TaskFlow=typeof module!=='undefined'?require('./task-flow'):root.SandboxTaskFlow;
const Operations=typeof module!=='undefined'?require('./task-operations'):root.SandboxTaskOperations;
const Survey=typeof module!=='undefined'?require('./rover-survey'):root.SandboxRoverSurvey;
const MAX_BYTES=50*1024*1024,MAX_FRAMES=5000,GARDEN_FRAMES=5402,GARDEN_ACTIONS=1800;
function fail(){throw Error('记录格式不兼容或内容不完整')}
function frameLimit(config){
 return config?.sceneId==='garden-maze-v1'&&config.maze_mode==='explore'?GARDEN_FRAMES:MAX_FRAMES;
}
function list(x,max){return Array.isArray(x)&&x.length<=max}
function num(n,min,max){return Number.isFinite(n)&&n>=min&&n<=max}
function validDirectionalMove(action,agent,size){
 const {bearingDeg,distanceM,start}=action.direction??{};
 const validPoint=p=>p&&num(p.x,0,size)&&num(p.y,0,size);
 if(action.type!=='move'||!Device.validDirection(agent,{bearingDeg,distanceM})||!validPoint(start)||!validPoint(action.target))return false;
 const result=action.result;
 if(!result||!validPoint(result.position)||!num(result.completedM,0,distanceM)||!num(result.remainingM,0,distanceM))return false;
 const projected=Device.directionTarget(start,{bearingDeg,distanceM:result.completedM});
 return Math.abs(result.completedM+result.remainingM-distanceM)<1e-6&&
  Math.hypot(projected[0]-result.position.x,projected[1]-result.position.y)<1e-5&&
  (action.status!=='completed'||result.remainingM<=1e-5);
}
function validFlightMove(action,world,agent,size){
 const data=action.flight;
 const point=p=>p&&num(p.x,0,size)&&num(p.y,0,size)&&Number.isFinite(p.z);
 const position=p=>point(p)&&Flight.validPose(world,p);
 if(action.type!=='move'||action.direction!==undefined||Device.mobility(agent)!=='air'||!data||
    !position(data.start)||!point(action.target))return false;
 const control=data.control===undefined?null:Flight.controlInput(data.control,size);
 if(data.control!==undefined){
  if(!control||data.deltaM!==undefined||JSON.stringify(canonical(control))!==JSON.stringify(canonical(data.control)))return false;
  if(control.mode==='land'){
   if(action.target.x!==control.x||action.target.y!==control.y)return false;
   if(data.path!==undefined&&Math.abs(action.target.z-(Flight.landingPoint(world,control.x,control.y)?.z??Infinity))>1e-8)return false;
  }else{
   if(action.target.x!==data.start.x||action.target.y!==data.start.y)return false;
   if(control.mode==='takeoff'&&data.path!==undefined){
    const ground=Flight.heightRange(world,data.start.x,data.start.y).minimum-Flight.clearance.minimum;
    if(Math.abs(action.target.z-ground-control.heightM)>1e-8)return false;
   }
  }
 }else if(data.deltaM!==undefined){
  if(!Flight.validDelta(data.deltaM)||action.target.x!==data.start.x||action.target.y!==data.start.y||
     Math.abs(action.target.z-data.start.z-data.deltaM)>1e-8)return false;
 }else if(!num(action.target.z,-8,45))return false;
 if(data.path!==undefined&&(!list(data.path,17000)||!data.path.every(position)))return false;
 if(action.status==='accepted'&&(control?.mode==='hover'?!Array.isArray(data.path)||data.path.length!==0:!data.path?.length))return false;
 const result=action.result;
 if(control?.mode==='hover'){
  if(!result||!Number.isInteger(result.heldTicks)||!Number.isInteger(result.remainingTicks)||
     result.heldTicks<0||result.remainingTicks<0||result.heldTicks+result.remainingTicks!==control.durationTicks||
     result.completedM!==0||result.remainingM!==0||!point(result.position)||
     Flight.distance(result.position,data.start)>1e-8||Flight.distance(action.target,data.start)>1e-8||
     (action.status==='completed'&&result.remainingTicks!==0))return false;
 }
 return result&&position(result.position)&&num(result.completedM,0,100000)&&num(result.remainingM,0,100000)&&
  (action.status!=='completed'||(result.remainingM<=1e-6&&Flight.distance(result.position,action.target)<=1e-6));
}
function validOperationState(task,world,point){
 const state=task.operationState;
 if(!state||!Object.hasOwn(Operations.flows,task.behavior))return false;
 if(state.last==='restart')return task.behavior==='deliver'&&Object.keys(state).length===1;
 if(!Operations.flows[task.behavior].includes(state.last))return false;
 if(state.last.startsWith('dock_')){
  return task.status==='active'&&state.assignmentId===task.assignmentId&&point(state.position)&&num(state.distance,0,10000000);
 }
 if(state.last==='unload'){
  const part=world.part;
  return task.status!=='done'&&part?.location==='ground'&&point(part.position)&&
    part.position.every((coordinate,index)=>coordinate===task.target[index]);
 }
 if(state.last==='install')return task.status!=='done'&&world.part?.location==='consumed';
 return ['handoff','self_test','collect_sample'].includes(state.last)===(task.status==='done');
}
function validOperationAction(action,world,tasks,point){
 const operation=action.operation,task=tasks.get(action.taskId);
 if(world.executionMode!=='primitive'||action.type!=='work_task'||!Operations.valid(operation)||!task||
   !Number.isSafeInteger(action.operationAssignmentId)||action.operationAssignmentId<1)return false;
 const duration=Operations.duration(task,operation);
 if(action.progress!==undefined&&(!Number.isInteger(action.progress)||!num(action.progress,0,duration)))return false;
 if(action.status==='accepted'&&(action.progress===undefined||action.progress>=duration||
     action.operationAssignmentId!==world.tasks.find(t=>t.id===task.id)?.assignmentId))return false;
 if(action.status!=='completed')return action.result===undefined;
 const result=action.result;
 if(operation==='collect_sample'&&(!Operations.canSample(world.agents.find(a=>a.id===action.agentId))||
    result?.sampleId!==task.id||!world.events.some(e=>e.kind==='sample_collected'&&e.taskId===task.id&&
      e.agentId===action.agentId&&e.tick===result.observedTick&&e.position.every((n,i)=>n===result.position?.[i]))))return false;
 return Operations.flows[task.behavior]?.includes(operation)&&action.progress===duration&&result?.operation===operation&&
    result.assignmentId===action.operationAssignmentId&&point(result.position)&&result.observedTick===action.updatedTick&&
    world.events.some(e=>e.kind==='task_operation_completed'&&e.requestId===action.requestId&&e.taskId===task.id&&
      e.agentId===action.agentId&&e.assignmentId===result.assignmentId&&e.operation===operation&&e.tick===result.observedTick);
}
function validSurveyAction(action,world,agent,point){
 const survey=Survey.input(action.survey,world,agent);
 if(action.type!=='scan'||action.target!==undefined||action.taskId!==undefined||!Survey.supported(agent)||!survey)return false;
 if(action.status!=='completed')return action.result===undefined;
 const result=action.result;
 if(action.progress!==3||!result||!Number.isSafeInteger(result.observedTick)||result.observedTick<action.targetTick||
    result.observedTick!==action.updatedTick||result.observedTick>world.tick)return false;
 if(survey.mode==='terrain_scan')return result.kind==='terrain_scan'&&point(result.origin)&&
   list(result.points,5*Math.ceil(survey.radiusM/2))&&result.points.every(p=>p&&point(p.position)&&
     Math.hypot(p.position[0]-result.origin[0],p.position[1]-result.origin[1])<=survey.radiusM+1e-8&&
     num(p.elevationM,-10,10)&&num(p.slopeDeg,0,90)&&typeof p.traversable==='boolean');
 const source=Survey.markSource(world.actions,action.agentId,survey);
 return result.kind==='access_point'&&source.point?.traversable===true&&point(result.position)&&
   source.scan.result.observedTick<result.observedTick&&
   result.elevationM===source.point.elevationM&&result.position.every((n,i)=>n===source.point.position?.[i]);
}
function archiveScene(config,first){
 const scene=config.scene===undefined?E.getScene(first.sceneId):E.normalizeScene(config.scene);
 if(scene.id!==first.sceneId)fail();
 // Older built-in park recordings used confirm for both confirmation and verification.
 if(config.scene===undefined&&scene.id==='industrial-park-v2'&&Array.isArray(first.tasks)&&
    first.tasks.some(task=>task?.id==='verify'&&task.capability==='confirm')){
  scene.tasks.find(task=>task.id==='verify').capability='confirm';
  const drone=scene.agents.find(agent=>agent.role==='drone');
  drone.capabilities=drone.capabilities.filter(capability=>capability!=='verify');
 }
 return scene;
}
// A task intention may precede the task itself. Such a record cannot describe
// execution, and must agree with its retained submission/terminal events.
function unresolvedTaskIntent(action,world){
 if(typeof action.taskId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(action.taskId)||typeof action.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(action.requestId)||!Number.isSafeInteger(action.submittedTick)||action.submittedTick<0||action.submittedTick>world.tick||!Number.isSafeInteger(action.targetTick)||action.targetTick<=action.submittedTick||!Number.isSafeInteger(action.expiresTick)||action.expiresTick<action.targetTick||action.expiresTick>action.submittedTick+100)return false;
 if(['resumeTaskId','progress','phase','energyAdded','result'].some(key=>action[key]!==undefined)||world.actions.filter(a=>a.agentId===action.agentId&&a.requestId===action.requestId).length!==1)return false;
 const event=(kind,tick)=>world.events.some(e=>e.kind===kind&&e.agentId===action.agentId&&e.requestId===action.requestId&&e.actionType===action.type&&e.tick===tick&&(kind==='action_submitted'||e.reason===action.reason));
 if(!event('action_submitted',action.submittedTick))return false;
 if(action.status==='pending')return !world.done&&world.tick<action.targetTick&&action.updatedTick===undefined&&action.reason===undefined;
 if(!Number.isSafeInteger(action.updatedTick)||action.updatedTick<action.submittedTick||action.updatedTick>world.tick)return false;
 if(action.status==='rejected')return ['expired','agent_execution_disabled','agent_unavailable','task_not_assigned','low_battery'].includes(action.reason)&&(action.reason!=='expired'||action.updatedTick>action.expiresTick)&&event('action_rejected',action.updatedTick);
 if(action.status==='cancelled')return ['cancel_requested','task_revoked','run_ended'].includes(action.reason)&&
  (action.reason!=='run_ended'||world.done||world.events.some(e=>e.kind==='maintenance_restocked'&&e.tick===action.updatedTick))&&event('action_cancelled',action.updatedTick);
 return false;
}
// A long garden tour may store the unchanged event log and settled actions
// once. Borrow only immutable rows from the previous frame, never the future.
function expandGardenLogs(archive){
 const {frames}=archive;
 if(!frames.some(f=>f?.logPrefix!==undefined))return archive;
 if(archive.config.sceneId!=='garden-maze-v1'||frames[0]?.logPrefix!==undefined||frames.at(-1)?.logPrefix!==undefined)fail();
 let prev,entries=0;
 const expanded=frames.map(frame=>{
  if(frame?.sceneId!=='garden-maze-v1'||!list(frame.events,10000)||!list(frame.actions,GARDEN_ACTIONS))fail();
  const {logPrefix:prefix,...rest}=frame;
  if(prefix===undefined){prev=frame;return frame}
  const e=prefix?.events,a=prefix?.actions;
  if(e!==prev.events.length||!Number.isSafeInteger(a)||a<0||a>prev.actions.length||
    e+frame.events.length>10000||a+frame.actions.length>GARDEN_ACTIONS)fail();
  entries+=e+a;
  // Bound expanded references as well as wire bytes. Only the larger
  // exploration budget permits a longer compact history.
  if(entries>(archive.config.maze_mode==='explore'?20000000:8000000))fail();
  const actions=prev.actions.slice(0,a);
  if(actions.some(action=>!['completed','failed','rejected','cancelled'].includes(action?.status)))fail();
  prev={...rest,events:prev.events.concat(frame.events),actions:actions.concat(frame.actions)};
  return prev;
 });
 return {...archive,frames:expanded};
}
function validateArchive(archive,{createWorld=typeof module!=='undefined'?E.create:null}={}){
 // Browser validation checks the supplied record, never reconstructs a world.
 // Node/service callers retain the stronger engine-derived reference check.
 if(createWorld!==null&&typeof createWorld!=='function')fail();
 if(!archive||!['3dbox-prototype-v1','3dbox-prototype-v2'].includes(archive.format)||!archive.config||!list(archive.frames,frameLimit(archive.config))||!archive.frames.length)fail();
 const sourceFrames=archive.frames;
 archive=expandGardenLogs(archive);
 if(archive.recordingContext!==undefined){Recording.validate(archive.recordingContext);if(archive.source!=='server')fail()}
 const config=archive.config;if(!Number.isSafeInteger(config.seed)||config.seed<0||config.seed>0xffffffff||!['nearest','battery'].includes(config.policy))fail();
 const first=archive.frames[0];if(!first||!['rule','networked','external','networked_external','networked_reported'].includes(first.dispatchMode))fail();if(config.sceneId!==undefined&&config.sceneId!==first.sceneId)fail();let scene;try{scene=archiveScene(config,first)}catch{fail()}
 if(!Array.isArray(first.agents)||!Array.isArray(first.tasks)||!first.communication?.config)fail();
 if(createWorld===null){
  const ids=scene.agents.flatMap(a=>Array.from({length:a.count},(_,i)=>a.spawns?.[i]?.id??a.role+'-'+(i+1)));
  if(first.sceneId!==scene.id||ids.length!==first.agents.length||ids.some(id=>!first.agents.some(a=>a.id===id)))fail();
 }
 const expected=createWorld?createWorld(config.seed,config.policy,scene,{dispatchMode:first.dispatchMode,physicsMode:first.physicsMode,executionMode:first.executionMode??'auto'}):first;
 const size=expected.worldSize??100,point=p=>Array.isArray(p)&&p.length===2&&p.every(n=>num(n,0,size));
 let previousFlow;const expectedFlow=JSON.stringify(canonical(scene.taskFlow));
 const agents=new Map(expected.agents.map(a=>[a.id,a])),baseTasks=new Map(expected.tasks.map(t=>[t.id,t]));let lastTick=-1,previousPowerFrame=null,previousGeometry=[];
 const shapeKey=value=>JSON.stringify(canonical(value));
 // Compare static geometry against one reference per archive. Edited scenes
 // still use the reconstructed geometry for the current frame.
 const reference={
  domain:shapeKey(expected.surfaceDomain),heightfield:shapeKey(expected.heightfield),
  obstacles:shapeKey(expected.obstacles),terrain:shapeKey(expected.terrain??[]),
  sensors:shapeKey(expected.fixedSensors??[])
 };
 const priorEventKeys=[];
 let onlyMoves=sourceFrames!==archive.frames;
 for(const [index,s] of archive.frames.entries()){
  // expandGardenLogs proved that a borrowed prefix contains exactly the
  // preceding events and only settled actions. A plain move depends on
  // fixed agent capabilities and geometry, so check each such row once.
  // Keep the complete frame for cross-frame, task and live state checks.
  // Fall back to full histories as soon as any other command/event appears.
  const raw=sourceFrames[index];
  onlyMoves=onlyMoves&&raw.actions.every(a=>a?.type==='move'&&a.resumeTaskId===undefined&&
   a.survey===undefined&&a.operation===undefined&&a.flight===undefined)&&
   raw.events.every(e=>e?.actionType==='move'&&['action_submitted','action_accepted','action_completed'].includes(e.kind));
  const history=onlyMoves?raw:s;
  if(!s||s.version!==expected.version||s.sceneId!==expected.sceneId||s.worldSize!==expected.worldSize||s.seed!==config.seed||s.policy!==config.policy||!['rule','networked','external','networked_external','networked_reported'].includes(s.dispatchMode)||s.physicsMode!==first.physicsMode||(s.executionMode??'auto')!==(first.executionMode??'auto')||!Number.isSafeInteger(s.tick)||s.tick<lastTick||!num(s.tick,0,10000000)||typeof s.done!=='boolean'||typeof s.failed!=='boolean'||!num(s.sensorRange,Number.MIN_VALUE,10000)||s.sensorRange!==expected.sensorRange||!num(s.replans,0,10000000)||!num(s.faults,0,10000000)||!num(s.collisionContacts,0,10000000))fail();lastTick=s.tick;
  const tasks=new Map(baseTasks),proposals=s.proposals??[];if(!list(proposals,1000)||!list(s.events,10000))fail();const proposalIds=new Set();let lastProposalTick=-1;for(const p of proposals){if(!p||typeof p.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.requestId)||proposalIds.has(p.requestId)||!Number.isSafeInteger(p.observedTick)||p.observedTick<0||!Number.isSafeInteger(p.appliedTick)||p.appliedTick<lastProposalTick||p.appliedTick>s.tick||!['accepted','rejected'].includes(p.status))fail();proposalIds.add(p.requestId);lastProposalTick=p.appliedTick;let task;try{task=E.normalizeSurveyTask(p.task,size)}catch{fail()}if(p.task.behavior!=='survey'||p.task.capability!=='inspect'||(p.evidenceId!==undefined&&(!Number.isSafeInteger(p.evidenceId)||p.evidenceId<1)))fail();if((p.sensorEvidenceId!==undefined&&(!Number.isSafeInteger(p.sensorEvidenceId)||p.sensorEvidenceId<1))||(p.sampleReportId!==undefined&&(!Number.isSafeInteger(p.sampleReportId)||p.sampleReportId<1))||[p.evidenceId,p.sensorEvidenceId,p.sampleReportId].filter(x=>x!==undefined).length>1)fail();if(p.status==='accepted'&&p.sampleReportId!==undefined){const r=(s.sampleReports||[]).find(x=>x.id===p.sampleReportId);if(!r||r.status!=='delivered'||r.appliedTick>p.observedTick||p.observedTick>p.appliedTick||p.appliedTick-p.observedTick>expected.communication.config.decisionMaxAge||p.appliedTick<r.collectedTick||p.appliedTick-r.collectedTick>60||JSON.stringify(r.position)!==JSON.stringify(task.target))fail()}if(p.status==='accepted'&&p.sensorEvidenceId!==undefined){const r=s.events.find(e=>e.kind==='fixed_sensor_delivered'&&e.reportId===p.sensorEvidenceId&&Number.isSafeInteger(e.observedTick));if(!r||!expected.fixedSensors?.some(f=>f.id===r.sensorId)||r.tick>p.observedTick||r.tick!==r.observedTick+expected.communication.config.delay||r.tick>r.observedTick+expected.communication.config.ttl||!s.events.some(e=>e.kind==='fixed_sensor_sent'&&e.reportId===r.reportId&&e.sensorId===r.sensorId&&e.tick===r.observedTick)||p.appliedTick-r.observedTick>60||r.result!=='anomaly'||JSON.stringify(r.position)!==JSON.stringify(scene.resource.site)||JSON.stringify(r.position)!==JSON.stringify(task.target))fail()}if(p.status==='accepted'&&p.evidenceId!==undefined){const r=(s.evidenceReports||[]).find(x=>x.id===p.evidenceId);if(!r||r.status!=='delivered'||r.appliedTick>p.observedTick||p.appliedTick-r.result?.observedTick>60||p.appliedTick<r.result?.observedTick||r.result?.kind!=='anomaly'||!r.canSurvey||r.role!==task.role||JSON.stringify(r.result?.position)!==JSON.stringify(task.target))fail()}if(p.status==='accepted'){if(p.reason!==undefined||tasks.size>=100||tasks.has(task.id)||task.dependsOn.some(id=>!tasks.has(id))||![...agents.values()].some(a=>a.role===task.role&&a.capabilities.includes('inspect'))||!s.events.some(e=>e.kind==='task_proposed'&&e.requestId===p.requestId&&e.taskId===task.id&&e.tick===p.appliedTick&&(p.sampleReportId===undefined||e.sampleReportId===p.sampleReportId)))fail();tasks.set(task.id,task)}else if(!['stale_observation','task_limit','duplicate_task','unknown_dependency','unsupported_role','evidence_unavailable','evidence_stale','evidence_mismatch'].includes(p.reason))fail()}
  let obstacles=expected.obstacles;
  if(s.geometryEdits!==undefined){
   if(archive.format!=='3dbox-prototype-v2'||expected.heightfield||expected.surfaceDomain||expected.construction||['industrial-park-v2','industrial-park-contention-v1'].includes(expected.sceneId))fail();
   try{obstacles=Edits.validateHistory(s.geometryEdits,expected.obstacles,s.events,s.tick,size)}catch{fail()}
  }
  const edits=s.geometryEdits?.edits??[];if(edits.length<previousGeometry.length||previousGeometry.some((e,i)=>!Edits.same(e,edits[i]))||history.events.filter(e=>e.kind==='scene_geometry_edited').length!==edits.length)fail();previousGeometry=edits;
  if(shapeKey(s.surfaceDomain)!==reference.domain||shapeKey(s.heightfield)!==reference.heightfield||
    shapeKey(s.obstacles)!==(s.geometryEdits===undefined?reference.obstacles:shapeKey(obstacles))||
    shapeKey(s.terrain??[])!==reference.terrain||(s.navigation??'distance')!==(expected.navigation??'distance')||(s.riskNavigation??'monitor')!==(expected.riskNavigation??'monitor')||!list(s.agents,agents.size)||s.agents.length!==agents.size||!list(s.tasks,tasks.size)||s.tasks.length!==tasks.size)fail();
  if(shapeKey(s.fixedSensors??[])!==reference.sensors)fail();
  if(expected.fixedSensors){const f=s.fixedSensorState,ids=new Set(expected.fixedSensors.map(x=>x.id)),c=expected.communication.config;if(!f||!Number.isSafeInteger(f.nextId)||f.nextId<1||!list(f.queue,ids.size)||!f.reports||typeof f.reports!=='object'||Array.isArray(f.reports)||Object.keys(f.reports).some(id=>!ids.has(id))||![f.sent,f.delivered,f.failed].every(n=>Number.isSafeInteger(n)&&n>=0)||f.nextId!==f.sent+1||f.sent!==f.delivered+f.failed+f.queue.length)fail();const queued=new Set();for(const p of f.queue){if(!p||!ids.has(p.sensorId)||queued.has(p.sensorId)||!Number.isSafeInteger(p.id)||p.id<1||p.id>=f.nextId||!['anomaly','normal'].includes(p.result)||JSON.stringify(p.position)!==JSON.stringify(scene.resource.site)||!Number.isSafeInteger(p.observedTick)||p.observedTick<1||p.observedTick>s.tick||p.dueTick!==p.observedTick+c.delay||p.expiresTick!==p.observedTick+c.ttl||p.dueTick<=s.tick||p.expiresTick<s.tick)fail();queued.add(p.sensorId)}for(const [id,r] of Object.entries(f.reports)){if(r?.reportId!==undefined&&(!Number.isSafeInteger(r.reportId)||r.reportId<1||!s.events.some(e=>e.kind==='fixed_sensor_delivered'&&e.reportId===r.reportId&&e.sensorId===id&&e.observedTick===r.observedTick&&e.tick===r.receivedTick&&e.result===r.result&&JSON.stringify(e.position)===JSON.stringify(r.position))))fail();if(!r||r.sensorId!==id||!['anomaly','normal'].includes(r.result)||JSON.stringify(r.position)!==JSON.stringify(scene.resource.site)||!Number.isSafeInteger(r.observedTick)||r.observedTick<1||!Number.isSafeInteger(r.receivedTick)||r.receivedTick<r.observedTick+c.delay||r.receivedTick>r.observedTick+c.ttl||r.receivedTick>s.tick)fail()}}else if(s.fixedSensorState!==undefined)fail();
  if(s.sensorModel==='rapier-ray-v1'&&archive.recordingContext?.runtime?.physicsBackend!==undefined&&archive.recordingContext.runtime.physicsBackend!=='rust')fail();
  if(s.sensorModel!==first.sensorModel||(s.sensorModel!==undefined&&(s.sensorModel!=='rapier-ray-v1'||s.physicsMode!=='rapier')))fail();
  if(s.boundaryMonitoringVersion!==first.boundaryMonitoringVersion||(s.boundaryMonitoringVersion!==undefined&&s.boundaryMonitoringVersion!==1))fail();
  if(history.events.some(e=>e.kind==='boundary_exit_prevented'&&(s.boundaryMonitoringVersion!==1||!agents.has(e.agentId)||e.tick<1||!e.attempted||!Number.isFinite(e.attempted.x)||!Number.isFinite(e.attempted.y)||(e.attempted.x>=0&&e.attempted.x<=size&&e.attempted.y>=0&&e.attempted.y<=size)||!e.position||!num(e.position.x,0,size)||!num(e.position.y,0,size)||(Math.min(e.position.x,size-e.position.x,e.position.y,size-e.position.y)>1e-7))))fail();
  if(s.footprintMonitoringVersion!==first.footprintMonitoringVersion||(s.footprintMonitoringVersion!==undefined&&s.footprintMonitoringVersion!==1))fail();if(history.events.some(e=>e.kind==='footprint_boundary_exit'&&(s.footprintMonitoringVersion!==1||!agents.has(e.agentId)||e.tick<1||e.radius!==.8||!e.from||!e.to||![e.from.x,e.from.y,e.to.x,e.to.y].every(n=>num(n,0,size))||!E.footprintCrossing(e.from,e.to,e.radius,size))))fail();
  if(s.riskMonitoringVersion!==undefined&&(![1,2].includes(s.riskMonitoringVersion)||JSON.stringify(canonical(s.riskZones))!==JSON.stringify(canonical(expected.riskZones))))fail();if(s.riskMonitoringVersion===undefined&&s.riskZones!==undefined)fail();
  if(history.events.some(e=>e.kind==='risk_zone_entered'&&(![1,2].includes(s.riskMonitoringVersion)||!agents.has(e.agentId)||!s.riskZones.some(z=>z.id===e.zoneId)||e.tick<1)))fail();
  try{Rescue.validateWorld(history,expected);Power.validateWorld(s,expected);if(previousPowerFrame)Power.validateTransition(previousPowerFrame,s);previousPowerFrame=s}catch{fail()}
  const seenAgents=new Set();for(const a of s.agents){const template=agents.get(a.id);if(!template||seenAgents.has(a.id)||a.name!==template.name||a.initialHeading!==template.initialHeading||a.role!==template.role||a.mobility!==template.mobility||a.deployableRelay!==template.deployableRelay||a.sensorRange!==template.sensorRange||a.communicationRange!==template.communicationRange||a.communicationBytesPerTick!==template.communicationBytesPerTick||a.moveEnergyPerUnit!==template.moveEnergyPerUnit||a.workEnergyPerTick!==template.workEnergyPerTick||(a.taskNeedsRoute!==undefined&&typeof a.taskNeedsRoute!=='boolean')||(a.boundaryActive!==undefined&&typeof a.boundaryActive!=='boolean')||(a.boundaryLastTick!==undefined&&(!Number.isSafeInteger(a.boundaryLastTick)||a.boundaryLastTick<1||a.boundaryLastTick>s.tick))||JSON.stringify(a.capabilities)!==JSON.stringify(template.capabilities)||!num(a.x,0,size)||!num(a.y,0,size)||!num(a.battery,0,100)||!num(a.initialBattery,0,100)||!num(a.distance,0,10000000)||(a.activity!==undefined&&(!a.activity||['task','taskWaiting','manual','chargeWaiting','idle','unavailable'].some(k=>!Number.isSafeInteger(a.activity[k])||a.activity[k]<0)||['task','taskWaiting','manual','chargeWaiting','idle','unavailable'].reduce((n,k)=>n+a.activity[k],0)>s.tick))||(a.terrainDistance!==undefined&&(!num(a.terrainDistance,0,a.distance+1e-6)))||(a.terrainEffectDistance!==undefined&&(!num(a.terrainEffectDistance,0,(a.terrainDistance??0)+1e-6)))||!['idle','assigned','working','manual','fault','deployed'].includes(a.status)||typeof a.disabled!=='boolean'||!list(a.route,500)||a.route.some(p=>!point(p)))fail();if(JSON.stringify(canonical(a.thermal))!==JSON.stringify(canonical(template.thermal)))fail();if(template.thermal){try{Thermal.validateState(template.thermal,a.thermalState,s.tick)}catch{fail()}}else if(a.thermalState!==undefined)fail();if(s.surfaceDomain){const m=a.mobility??(a.role==='drone'?'air':'ground');if(!Surface.bodyFree(s.surfaceDomain,m,[a.x,a.y]))fail();let p=[a.x,a.y];for(const q of a.route){if(!Surface.clearSegment(s.surfaceDomain,m,p,q,0))fail();p=q}}seenAgents.add(a.id)}
  if(s.agents.some(a=>a.deliveryTravel!==undefined)&&s.agents.some(a=>a.deliveryTravel===undefined))fail();for(const a of s.agents){const d=a.deliveryTravel;if(d!==undefined&&(!d||!['emptyDistance','loadedDistance'].every(k=>Number.isFinite(d[k])&&d[k]>=0)||!['emptyTicks','loadedTicks'].every(k=>Number.isSafeInteger(d[k])&&d[k]>=0)||d.emptyTicks+d.loadedTicks>s.tick||d.emptyDistance+d.loadedDistance>a.distance+1e-9*Math.max(1,a.distance)))fail()}
  for(const a of s.agents){if(a.roadblockWaitTicks!==undefined&&(!Number.isSafeInteger(a.roadblockWaitTicks)||a.roadblockWaitTicks<0||a.roadblockWaitTicks>s.tick))fail();const w=a.roadblockWait;if(!w)continue;if(a.disabled||s.done||a.route.length||!point(w.goal)||!['route','loading'].includes(w.mode)||!Number.isSafeInteger(w.startedTick)||w.startedTick<0||w.startedTick>s.tick||typeof w.roadblockId!=='string'||!w.owner||!s.events.some(e=>e.kind==='roadblock_wait_started'&&e.agentId===a.id&&e.roadblockId===w.roadblockId&&e.tick===w.startedTick&&e.mode===w.mode&&JSON.stringify(e.goal)===JSON.stringify(w.goal)))fail();if(w.owner.kind==='action'){if(w.mode!=='route'||a.status!=='manual'||!(s.actions||[]).some(x=>x.agentId===a.id&&x.requestId===w.owner.requestId&&x.status==='accepted'&&['move','charge'].includes(x.type)))fail()}else if(w.owner.kind==='task'){if(!['assigned','working'].includes(a.status)||!s.tasks.some(t=>t.id===w.owner.taskId&&t.status==='active'&&t.assignee===a.id&&t.assignmentId===w.owner.assignmentId))fail()}else fail()}
  if(JSON.stringify(canonical(s.taskFlow))!==expectedFlow||!TaskFlow.validState(s,previousFlow))fail();
  previousFlow=s.taskFlowState;
  const seenTasks=new Set();for(const t of s.tasks){const template=tasks.get(t.id);if(t.buildSite!==template?.buildSite)fail();if(JSON.stringify(canonical(t.materialCost))!==JSON.stringify(canonical(template?.materialCost)))fail();if(!template||seenTasks.has(t.id)||t.name!==template.name||t.role!==template.role||t.capability!==template.capability||t.duration!==template.duration||(t.behavior!==undefined&&t.behavior!==template.behavior)||t.priority!==template.priority||t.deadline!==template.deadline||(t.assignmentId!==undefined&&(!Number.isSafeInteger(t.assignmentId)||t.assignmentId<1))||JSON.stringify(t.target)!==JSON.stringify(template.target)||JSON.stringify(t.dependsOn)!==JSON.stringify(template.dependsOn)||!['pending','active','done'].includes(t.status)||(t.assignee!==null&&!agents.has(t.assignee))||(t.status==='active'&&!agents.has(t.assignee))||(t.phase!=null&&!['to_pickup','loading','to_site','unloading','repairing'].includes(t.phase)))fail();seenTasks.add(t.id)}
  if(s.tasks.some(t=>t.operationState!==undefined&&(s.executionMode!=='primitive'||!validOperationState(t,s,point))))fail();
  try{Relay.validateWorld(history);Construction.validateWorld(history,scene.constructionSites)}catch{fail()}
  if(scene.materials!==undefined){try{Materials.validateState(s.materials,s.tasks,scene.materials)}catch{fail()}}else if(s.materials!==undefined)fail();
  if(s.chargingStation!==undefined&&JSON.stringify(s.chargingStation)!==JSON.stringify(scene.resource.warehouse))fail();
  if(!s.asset||!['fault','repaired','operational'].includes(s.asset.condition)||!['unknown','suspected','confirmed'].includes(s.asset.diagnosis)||!s.part||!['warehouse','ground','carried','site','consumed'].includes(s.part.location)||(s.part.position!==null&&!point(s.part.position))||(s.part.carrierId!==null&&!agents.has(s.part.carrierId)))fail();
  if(!list(s.events,10000)||s.events.length<priorEventKeys.length)fail();
  // Revalidate every copied event, including the complete last frame.
  // The borrowed rows are the exact objects already validated above.
  for(let i=raw.logPrefix?.events??0;i<s.events.length;i++){
   const e=s.events[i];
   if(!e||!Number.isSafeInteger(e.tick)||e.tick<0||e.tick>s.tick||typeof e.message!=='string'||
     e.message.length>500||!['info','warning','success'].includes(e.type))fail();
   const key=shapeKey(e);
   if(i<priorEventKeys.length&&key!==priorEventKeys[i])fail();
   priorEventKeys[i]=key;
  }
  const sampled=new Set();for(const [index,e] of history.events.entries())if(e.kind==='sample_collected'){const t=s.tasks.find(t=>t.id===e.taskId),a=s.agents.find(a=>a.id===e.agentId);if(!t||t.behavior!=='sample'||t.status!=='done'||t.assignee!==e.agentId||!a||!a.capabilities.includes('sample')||JSON.stringify(e.position)!==JSON.stringify(t.target)||e.tick<1||sampled.has(e.taskId)||!history.events.slice(index+1).some(x=>x.kind==='task_completed'&&x.taskId===e.taskId&&x.agentId===e.agentId&&x.tick===e.tick))fail();sampled.add(e.taskId)}for(const t of s.tasks)if(t.behavior==='sample'&&(t.status==='done')!==sampled.has(t.id))fail();
  if(!Maintenance.validCommandHistory(history)||!Maintenance.validRestockHistory(history))fail();
  if(s.chargeRecovery!==undefined){const c=s.chargeRecovery;if(!c||s.done||!Number.isSafeInteger(c.startedTick)||c.startedTick<0||c.startedTick>s.tick||!list(c.agentIds,agents.size)||!c.agentIds.length||new Set(c.agentIds).size!==c.agentIds.length||c.agentIds.some(id=>!agents.has(id))||!s.events.some(e=>e.kind==='charge_recovery_wait_started'&&e.tick===c.startedTick))fail()}
  if(s.roadblocks!==undefined){if(!list(s.roadblocks,8))fail();const ids=new Set();for(const b of s.roadblocks){if(!b||typeof b.id!=='string'||!/^roadblock-[1-9][0-9]*$/.test(b.id)||ids.has(b.id)||!num(b.x,0,size)||!num(b.y,0,size)||!num(b.w,2,size)||!num(b.h,2,size)||b.x+b.w>size||b.y+b.h>size||b.height!==4||!Number.isSafeInteger(b.startedTick)||b.startedTick<0||b.startedTick>s.tick||!Number.isSafeInteger(b.untilTick)||b.untilTick<s.tick||b.untilTick-b.startedTick<1||b.untilTick-b.startedTick>1000||!s.events.some(e=>e.kind==='roadblock_started'&&['id','x','y','w','h','height','startedTick','untilTick'].every(k=>e[k]===b[k])))fail();ids.add(b.id)}}
  if(s.terrainEffects!==undefined){if(!list(s.terrainEffects,32))fail();const affected=new Set();for(const e of s.terrainEffects){if(!e||affected.has(e.zoneId)||!(s.terrain||[]).some(z=>z.id===e.zoneId)||!Number.isSafeInteger(e.startedTick)||e.startedTick<0||e.startedTick>s.tick||!Number.isSafeInteger(e.untilTick)||e.untilTick<s.tick||e.untilTick-e.startedTick<1||e.untilTick-e.startedTick>1000||!num(e.speedFactor,.2,1)||!num(e.energyFactor,1,5)||!s.events.some(x=>x.kind==='terrain_effect_started'&&x.zoneId===e.zoneId&&x.startedTick===e.startedTick&&x.untilTick===e.untilTick&&x.speedFactor===e.speedFactor&&x.energyFactor===e.energyFactor))fail();affected.add(e.zoneId)}}
  if(history.events.some(e=>e.kind==='terrain_effect_exposure'&&(!agents.has(e.agentId)||(agents.get(e.agentId).mobility??(agents.get(e.agentId).role==='drone'?'air':'ground'))==='air'||!history.events.some(start=>start.kind==='terrain_effect_started'&&start.zoneId===e.zoneId&&start.startedTick===e.startedTick&&e.tick>start.startedTick&&e.tick<=start.untilTick))))fail();
  if(history.events.some(e=>e.kind==='terrain_route_replanned'&&(!agents.has(e.agentId)||!['started','ended'].includes(e.transition)||!['time','energy'].includes(e.policy)||!num(e.previousCost,0,1e9)||!num(e.newCost,0,1e9)||e.newCost>=e.previousCost)))fail();
  if(history.events.some(e=>e.kind==='low_energy_injected'&&(!agents.has(e.agentId)||!num(e.before,1,100)||!num(e.level,1,5)||!num(e.amount,0,100)||e.amount<=0||Math.abs(e.before-e.level-e.amount)>1e-8)))fail();
  if(!list(s.actions,s.sceneId==='garden-maze-v1'?GARDEN_ACTIONS:1000)||history.actions.some(a=>!a||!agents.has(a.agentId)||!['pending','accepted','completed','rejected','failed','cancelled'].includes(a.status)||(a.reason!==undefined&&(typeof a.reason!=='string'||a.reason.length>100))))fail();
  if(history.actions.some(a=>a.direction!==undefined&&((s.physicsMode!=='kinematic'&&s.sceneId!=='garden-maze-v1')||!validDirectionalMove(a,agents.get(a.agentId),size))))fail();
  if(history.actions.some(a=>a.operation!==undefined?!validOperationAction(a,s,tasks,point):a.operationAssignmentId!==undefined))fail();
  if(s.agents.some(a=>a.flightZ!==undefined&&(s.physicsMode!=='kinematic'||Device.mobility(a)!=='air'||!Flight.validPose(s,{x:a.x,y:a.y,z:a.flightZ}))))fail();
  if(s.agents.some(a=>a.landed!==undefined&&(a.landed!==true||a.flightZ===undefined||
    Math.abs(a.flightZ-(Flight.landingPoint(s,a.x,a.y)?.z??Infinity))>1e-8)))fail();
  if(history.actions.some(a=>a.flight!==undefined?(s.physicsMode!=='kinematic'||!validFlightMove(a,s,agents.get(a.agentId),size)):a.target?.z!==undefined))fail();
  if(history.actions.some(a=>a.survey!==undefined&&!validSurveyAction(a,s,agents.get(a.agentId),point)))fail();
  for(const a of history.actions){if(a.resumeTaskId!==undefined&&(!['move','charge'].includes(a.type)||typeof a.resumeTaskId!=='string'||!tasks.has(a.resumeTaskId)))fail();if(!['move','scan','charge','execute_task','work_task','rescue'].includes(a.type)||['execute_task','work_task'].includes(a.type)&&(a.target!==undefined||!tasks.has(a.taskId)&&!unresolvedTaskIntent(a,s)))fail();if(a.type==='charge'&&(s.chargingStation===undefined||a.target!==undefined||a.taskId!==undefined||(a.energyAdded!==undefined&&!num(a.energyAdded,0,80))||(a.phase!==undefined&&!['travel','waiting','charging'].includes(a.phase))))fail();if(a.type==='scan'){if(a.progress!==undefined&&(!Number.isInteger(a.progress)||a.progress<0||a.progress>3))fail();if(a.result!==undefined&&a.survey===undefined){const r=a.result;if(a.status!=='completed'||!r||!['anomaly','normal','not_detected'].includes(r.kind)||!Number.isSafeInteger(r.observedTick)||r.observedTick<0||r.observedTick>s.tick||(r.kind==='not_detected'?r.position!==undefined:!point(r.position)))fail()}}}
  if(s.sampleReports!==undefined){if(!list(s.sampleReports,1000))fail();const keys=new Set(),activeSamples=new Set();for(let i=0;i<s.sampleReports.length;i++){const r=s.sampleReports[i],key=r?.agentId+':'+r?.requestId,sample=s.events.find(e=>e.kind==='sample_collected'&&e.agentId===r?.agentId&&e.taskId===r?.taskId);if(!r||r.id!==i+1||!agents.has(r.agentId)||typeof r.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(r.requestId)||keys.has(key)||!sample||JSON.stringify(r.position)!==JSON.stringify(sample.position)||r.collectedTick!==sample.tick||!Number.isSafeInteger(r.submittedTick)||r.submittedTick<r.collectedTick||r.submittedTick>s.tick||r.dueTick!==r.submittedTick+expected.communication.config.delay||r.expiresTick!==r.submittedTick+expected.communication.config.ttl||!['pending','delivered','failed'].includes(r.status)||!s.events.some(e=>e.kind==='sample_report_sent'&&e.reportId===r.id&&e.agentId===r.agentId&&e.taskId===r.taskId&&e.tick===r.submittedTick))fail();keys.add(key);if(r.status!=='failed'){const sampleKey=r.agentId+':'+r.taskId;if(activeSamples.has(sampleKey))fail();activeSamples.add(sampleKey)}if(r.status==='pending'){if(s.done||r.dueTick<=s.tick||r.expiresTick<s.tick||r.appliedTick!==undefined||r.reason!==undefined)fail()}else{if(!Number.isSafeInteger(r.appliedTick)||r.appliedTick<r.submittedTick||r.appliedTick>s.tick||r.status==='delivered'&&(r.appliedTick!==r.dueTick||r.reason!==undefined)||r.status==='failed'&&!['expired','unavailable','interrupted','dropped','run_ended'].includes(r.reason)||!s.events.some(e=>e.kind===(r.status==='delivered'?'sample_report_delivered':'sample_report_failed')&&e.reportId===r.id&&e.agentId===r.agentId&&e.taskId===r.taskId&&e.tick===r.appliedTick&&(r.status!=='failed'||e.reason===r.reason)))fail()}}}
  for(const [kind,status] of [['sample_report_sent',null],['sample_report_delivered','delivered'],['sample_report_failed','failed']]){const events=history.events.filter(e=>e.kind===kind),reports=(s.sampleReports||[]).filter(r=>status===null||r.status===status);if(events.length!==reports.length||events.some(e=>!reports.some(r=>r.id===e.reportId&&r.agentId===e.agentId&&r.taskId===e.taskId)))fail()}
  if(s.evidenceReports!==undefined){if(!list(s.evidenceReports,1000))fail();const ids=new Set();for(let i=0;i<s.evidenceReports.length;i++){const r=s.evidenceReports[i],a=agents.get(r?.agentId),key=r?.agentId+':'+r?.requestId,scan=s.actions.find(x=>x.agentId===r?.agentId&&x.requestId===r?.scanRequestId&&x.type==='scan'&&!x.survey&&x.status==='completed');if(!r||r.id!==i+1||!a||r.role!==a.role||r.canSurvey!==a.capabilities.includes('inspect')||typeof r.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(r.requestId)||ids.has(key)||!scan||!r.result||r.result.kind!==scan.result?.kind||r.result.observedTick!==scan.result?.observedTick||JSON.stringify(r.result.position??null)!==JSON.stringify(scan.result?.position??null)||!Number.isSafeInteger(r.submittedTick)||r.submittedTick<r.result.observedTick||r.submittedTick>s.tick||r.dueTick!==r.submittedTick+expected.communication.config.delay||r.expiresTick!==r.submittedTick+expected.communication.config.ttl||!['pending','delivered','failed'].includes(r.status)||!s.events.some(e=>e.kind==='evidence_sent'&&e.reportId===r.id&&e.agentId===r.agentId))fail();ids.add(key);if(r.status==='pending'){if(r.dueTick<=s.tick||r.expiresTick<s.tick||r.appliedTick!==undefined||r.reason!==undefined)fail()}else if(!Number.isSafeInteger(r.appliedTick)||r.appliedTick<r.submittedTick||r.appliedTick>s.tick||r.status==='delivered'&&(r.appliedTick!==r.dueTick||r.reason!==undefined)||r.status==='failed'&&!['expired','unavailable','interrupted','dropped','run_ended'].includes(r.reason))fail()}}
  if(s.revocations!==undefined&&(!list(s.revocations,1000)||s.revocations.some(v=>!v||typeof v.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(v.requestId)||typeof v.taskId!=='string'||typeof v.agentId!=='string'||!Number.isSafeInteger(v.assignmentId)||v.assignmentId<1||!Number.isSafeInteger(v.observedTick)||v.observedTick<0||(v.requireBlockedSince!==undefined&&(!Number.isSafeInteger(v.requireBlockedSince)||v.requireBlockedSince<0||v.requireBlockedSince>v.observedTick))||!Number.isSafeInteger(v.appliedTick)||v.appliedTick<0||v.appliedTick>s.tick||!['accepted','rejected'].includes(v.status)||(v.status==='rejected'&&!['stale_observation','assignment_changed','route_condition_changed'].includes(v.reason)))))fail();
  if(!list(s.decisions,1000))fail();for(const collection of [s.decisions,s.proposals??[],s.revocations??[],history.events])if(collection.some(x=>x?.coordinatorId!==undefined&&(typeof x.coordinatorId!=='string'||!/^[A-Za-z0-9_-]{1,40}$/.test(x.coordinatorId))))fail();if(s.decisions.some(d=>d.coordinatorId!==undefined&&d.actor!=='external'))fail();
  if(!list(s.decisions,1000)||!s.perceptions||typeof s.perceptions!=='object'||!s.communication||!s.communication.inboxes||s.communication.config?.bytesPerTick!==expected.communication.config.bytesPerTick||s.communication.config?.lineOfSight!==expected.communication.config.lineOfSight)fail();
  if(s.dispatchMode==='networked'||s.communication.dispatchQueue!==undefined){const q=s.communication.dispatchQueue;if(!list(q,tasks.size))fail();const seen=new Set();for(const p of q){if(!p||!Number.isSafeInteger(p.id)||p.id<1||!tasks.has(p.taskId)||seen.has(p.taskId)||!agents.has(p.agentId)||!Number.isSafeInteger(p.observedTick)||p.observedTick<0||p.observedTick>s.tick||!Number.isSafeInteger(p.dueTick)||p.dueTick<=s.tick||!Number.isSafeInteger(p.expiresTick)||p.expiresTick<s.tick||(p.actor!==undefined&&p.actor!=='external'))fail();if(p.actor==='external'&&(typeof p.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(p.requestId)||!s.decisions.some(d=>d.actor==='external'&&d.status==='pending'&&d.requestId===p.requestId&&d.taskId===p.taskId&&d.agentId===p.agentId&&d.observedTick===p.observedTick)))fail();seen.add(p.taskId)}}
  if(s.dispatchMode==='networked_reported'||s.communication.reporting!==undefined){const r=s.communication.reporting;if(!r||r.interval!==expected.communication.config.statusInterval||r.maxAge!==expected.communication.config.statusMaxAge||!Number.isSafeInteger(r.nextId)||r.nextId<1||!list(r.queue,agents.size)||!r.reports||typeof r.reports!=='object'||Array.isArray(r.reports)||Object.keys(r.reports).length>agents.size||![r.sent,r.delivered,r.failed].every(x=>Number.isSafeInteger(x)&&x>=0)||r.sent!==r.delivered+r.failed+r.queue.length||(s.dispatchMode!=='networked_reported'&&(r.queue.length||Object.keys(r.reports).length)))fail();const valid=(v,id,captured)=>{const a=agents.get(id);if(!a||!v||v.id!==id||!num(v.x,0,size)||!num(v.y,0,size)||!num(v.battery,0,100)||!['idle','assigned','working','manual','fault','deployed'].includes(v.status)||JSON.stringify(v.capabilities)!==JSON.stringify(a.capabilities))return false;if(v.activeAssignment===undefined&&v.routeBlockedSince===undefined)return true;const as=v.activeAssignment,blocked=v.routeBlockedSince;if(as===null)return blocked===null;if(!as||typeof as.taskId!=='string'||!tasks.has(as.taskId)||!Number.isSafeInteger(as.assignmentId)||as.assignmentId<1||!s.events.some(e=>e.kind==='task_assigned'&&e.taskId===as.taskId&&e.agentId===id&&e.assignmentId===as.assignmentId&&e.tick<=captured))return false;if(blocked===null)return true;return Number.isSafeInteger(blocked)&&blocked>=0&&blocked<=captured&&s.events.some(e=>e.kind==='roadblock_wait_started'&&e.agentId===id&&e.tick===blocked)};const seen=new Set();for(const p of r.queue){if(!p||!Number.isSafeInteger(p.id)||p.id<1||!agents.has(p.agentId)||seen.has(p.agentId)||!Number.isSafeInteger(p.capturedTick)||p.capturedTick<0||p.capturedTick>s.tick||!Number.isSafeInteger(p.dueTick)||p.dueTick<=s.tick||!Number.isSafeInteger(p.expiresTick)||p.expiresTick<s.tick||!valid(p.payload,p.agentId,p.capturedTick))fail();seen.add(p.agentId)}for(const [id,v] of Object.entries(r.reports))if(!valid(v,id,v.capturedTick)||!Number.isSafeInteger(v.capturedTick)||v.capturedTick<0||!Number.isSafeInteger(v.receivedTick)||v.receivedTick<v.capturedTick||v.receivedTick>s.tick)fail()}
  if(s.communication.outages!==undefined){if(!list(s.communication.outages,agents.size))fail();const seen=new Set();for(const o of s.communication.outages){if(!o||!agents.has(o.agentId)||seen.has(o.agentId)||!Number.isSafeInteger(o.startedTick)||o.startedTick<0||o.startedTick>s.tick||!Number.isSafeInteger(o.untilTick)||o.untilTick<s.tick||o.untilTick-o.startedTick<1||o.untilTick-o.startedTick>1000)fail();seen.add(o.agentId)}}
  function validMessageRoute(m,delivered){if(m.via===undefined)return m.hop===undefined;if(!list(m.via,3)||!m.via.length||m.via.some(id=>!agents.has(id))||new Set([m.from,...m.via,m.to]).size!==m.via.length+2||!Number.isInteger(m.hop)||m.hop<0||m.hop>m.via.length)return false;return !delivered||m.hop===m.via.length}
  if(!list(s.communication.queue,256)||s.communication.queue.some(m=>!m||!agents.has(m.from)||!agents.has(m.to)||m.from===m.to||typeof m.text!=='string'||!m.text.length||new TextEncoder().encode(m.text).length>expected.communication.config.maxBytes||!Number.isSafeInteger(m.id)||m.id<1||!Number.isSafeInteger(m.sentTick)||m.sentTick<0||m.sentTick>s.tick||!Number.isSafeInteger(m.dueTick)||m.dueTick<=s.tick||!Number.isSafeInteger(m.expiresTick)||m.expiresTick<s.tick||!validMessageRoute(m,false)||(m.txRemaining!==undefined&&((agents.get([m.from,...(m.via||[]),m.to][m.hop??0])?.communicationBytesPerTick??expected.communication.config.bytesPerTick)===undefined||!Number.isSafeInteger(m.txRemaining)||m.txRemaining<1||m.txRemaining>new TextEncoder().encode(m.text).length))))fail();
  if(s.peerMessageMetricsVersion!==first.peerMessageMetricsVersion||(s.peerMessageMetricsVersion!==undefined&&s.peerMessageMetricsVersion!==1))fail();
  if(s.peerMessageMetricsVersion===1){const sent=new Map(),terminal=new Set(),hops=new Set();for(const e of history.events){if(e.kind==='message_sent'){if(!Number.isSafeInteger(e.messageId)||e.messageId!==sent.size+1||!agents.has(e.from)||!agents.has(e.to)||e.from===e.to||!Number.isSafeInteger(e.bytes)||e.bytes<1||e.bytes>expected.communication.config.maxBytes)fail();sent.set(e.messageId,e)}else if(['message_delivered','message_failed','message_hop_transmitted'].includes(e.kind)){const prior=sent.get(e.messageId);if(!prior||e.tick<prior.tick||terminal.has(e.messageId))fail();if(e.kind==='message_hop_transmitted'){const key=e.messageId+':'+e.hop;if(!Number.isInteger(e.hop)||e.hop<1||e.hop>4||hops.has(key)||!agents.has(e.from)||!agents.has(e.to)||e.from===e.to||e.bytes!==prior.bytes)fail();hops.add(key)}else{if(e.from!==prior.from||e.to!==prior.to||(e.kind==='message_failed'&&(!['expired','unavailable','interrupted','out_of_range','dropped','run_ended','obstructed'].includes(e.reason)||(e.reason==='obstructed'&&!expected.communication.config.lineOfSight))))fail();terminal.add(e.messageId)}}}const pending=new Set();for(const p of s.communication.queue){const origin=sent.get(p.id);if(!origin||terminal.has(p.id)||pending.has(p.id)||origin.from!==p.from||origin.to!==p.to||origin.tick!==p.sentTick||origin.bytes!==new TextEncoder().encode(p.text).length)fail();pending.add(p.id)}if(sent.size!==pending.size+terminal.size||s.communication.nextId!==sent.size+1)fail()}
  {const requests=s.communication.messageRequests??[];if(!list(requests,1000))fail();const keys=new Set(),ids=new Set(),sentEvents=new Map(history.events.filter(e=>e.kind==='message_sent').map(e=>[e.messageId,e]));let lastId=0;for(const r of requests){const event=sentEvents.get(r?.messageId),key=r?.from+':'+r?.requestId;if(!r||typeof r.requestId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(r.requestId)||!agents.has(r.from)||!agents.has(r.to)||r.from===r.to||typeof r.text!=='string'||!r.text.trim()||new TextEncoder().encode(r.text).length>expected.communication.config.maxBytes||!list(r.via,3)||r.via.some(id=>!agents.has(id))||new Set([r.from,...r.via,r.to]).size!==r.via.length+2||keys.has(key)||!Number.isSafeInteger(r.messageId)||r.messageId<=lastId||ids.has(r.messageId)||!event||event.requestId!==r.requestId||event.from!==r.from||event.to!==r.to||event.bytes!==new TextEncoder().encode(r.text).length)fail();keys.add(key);ids.add(r.messageId);lastId=r.messageId;const packet=s.communication.queue.find(m=>m.id===r.messageId);if(packet&&(packet.text!==r.text||JSON.stringify(packet.via||[])!==JSON.stringify(r.via)))fail()}if(history.events.some(e=>e.kind==='message_sent'&&e.requestId!==undefined&&!ids.has(e.messageId)))fail()}
  for(const [id] of agents){const p=s.perceptions[id];if(!p||!list(p.current,200)||!list(p.memory,200))fail();for(const item of [...p.current,...p.memory]){if(!item||!['agent','target'].includes(item.kind)||!(item.kind==='agent'?agents.has(item.id):tasks.has(item.id))||!num(item.x,0,size)||!num(item.y,0,size)||!Number.isSafeInteger(item.observedTick)||item.observedTick<0||item.observedTick>s.tick||(item.kind==='agent'&&item.role!==agents.get(item.id).role))fail()}const inbox=s.communication.inboxes[id];if(!list(inbox,20)||inbox.some(m=>!m||!agents.has(m.from)||m.to!==id||typeof m.text!=='string'||new TextEncoder().encode(m.text).length>expected.communication.config.maxBytes||!validMessageRoute(m,true)||!Number.isSafeInteger(m.receivedTick)||m.receivedTick<0||m.receivedTick>s.tick))fail()}
 }
 if(archive.maintenance_order!==undefined){
  const order=Maintenance.maintenanceOrder(archive.frames.at(-1));
  if(!order||JSON.stringify(canonical(order))!==JSON.stringify(canonical(archive.maintenance_order)))fail();
 }
 if(archive.maintenance_contention!==undefined){
  const contention=Maintenance.maintenanceContention(archive.frames.at(-1));
  if(!contention||JSON.stringify(canonical(contention))!==JSON.stringify(canonical(archive.maintenance_contention)))fail();
 }
 validateCoverage(archive);return archive;
}
function validateCoverage(archive){const c=archive.coverage;if(c===undefined)return;if(!c||!['complete','partial','unknown'].includes(c.start)||!['finished','unfinished'].includes(c.end)||c.end!==(archive.frames.at(-1).done?'finished':'unfinished')||(c.start==='complete'&&(archive.frames[0].tick!==0||archive.recordingContext?.forkedFrom)))fail();if(c.revisionRange!==null){if(!Array.isArray(c.revisionRange)||c.revisionRange.length!==2||!c.revisionRange.every(Number.isSafeInteger)||c.revisionRange[0]<0||c.revisionRange[1]-c.revisionRange[0]+1!==archive.frames.length||c.start==='unknown'||(c.start==='complete'&&(c.revisionRange[0]!==0||archive.frames[0].tick!==0)))fail()}}
function describeCoverage(archive,historyTruncated){if(archive.coverage)return archive.coverage;const start=archive.recordingContext?.forkedFrom?'partial':historyTruncated===true?'partial':historyTruncated===false?'complete':archive.frames[0].tick>0?'partial':'unknown';const coverage={start,end:archive.frames.at(-1).done?'finished':'unfinished',revisionRange:null};validateCoverage({...archive,coverage});return coverage}
function liveCoverage(frames,revision,branch=false){if(!frames.length)fail();const first=revision===null?null:revision-frames.length+1;if(first!==null&&(!Number.isSafeInteger(revision)||first<0))fail();return {start:!branch&&(first===null||first===0)&&frames[0].tick===0?'complete':'partial',end:frames.at(-1).done?'finished':'unfinished',revisionRange:first===null?null:[first,revision]}}
function unwrapArchive(input){if(input?.format==='3dbox-scene-run-report-v1'){if(!input.sceneRuntime||input.sceneRuntime.format!=='3dbox-scene-runtime-v1'||input.sceneRelease?.releaseId!==input.sceneRuntime.releaseId||input.sceneRelease?.worldDigest!==input.sceneRuntime.worldDigest||!input.report||input.report.format==='3dbox-scene-run-report-v1')fail();const loaded=unwrapArchive(input.report);if(loaded.archive.config.sceneId!==input.sceneRuntime.sceneId)fail();return {...loaded,sceneRelease:input.sceneRelease,sceneRuntime:input.sceneRuntime}}const scheduled=input?.format==='3dbox-scheduled-run-v1',multi=input?.format==='3dbox-multiprocess-v1',wrapped=multi||scheduled;if(scheduled&&(typeof input.planSha256!=='string'||!/^[a-f0-9]{64}$/.test(input.planSha256)))fail();if(wrapped&&input.config?.sceneFileSha256!=null&&(typeof input.config.sceneFileSha256!=='string'||!/^[a-f0-9]{64}$/.test(input.config.sceneFileSha256)))fail();if(wrapped&&(typeof input.historyTruncated!=='boolean'||!input.archive))fail();const archive=validateArchive(wrapped?input.archive:input);if(wrapped&&input.recordingContext!==undefined){const context=Recording.fromSession({sessionId:input.sourceSessionId,recordingContext:input.recordingContext});if(!archive.recordingContext||JSON.stringify(canonical(context))!==JSON.stringify(canonical(Recording.validate(archive.recordingContext))))fail()}if(wrapped&&input.finalRevision!==undefined&&(!Number.isSafeInteger(input.finalRevision)||input.finalRevision<0||(archive.coverage?.revisionRange&&archive.coverage.revisionRange[1]!==input.finalRevision)))fail();let coverage=describeCoverage(archive,wrapped?input.historyTruncated:undefined);if(wrapped&&archive.coverage&&((input.historyTruncated&&coverage.start==='complete')||(!input.historyTruncated&&coverage.start==='partial'&&!archive.recordingContext?.forkedFrom)))fail();if(wrapped&&coverage.start==='unknown'){coverage={...coverage,start:input.historyTruncated?'partial':'complete'};validateCoverage({...archive,coverage})}return {archive,multiprocess:multi,scheduled,truncated:coverage.start==='partial',coverage}}

function canonical(value){if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));return value}
// Locate the earliest retained snapshot containing the selected final-log event, without claiming missing history.
function locateEvent(frames,eventIndex){if(!Array.isArray(frames)||!frames.length||!Number.isSafeInteger(eventIndex)||eventIndex<0||!Array.isArray(frames.at(-1)?.events)||eventIndex>=frames.at(-1).events.length)throw Error('invalid replay event');const event=frames.at(-1).events[eventIndex],key=JSON.stringify(canonical(event));for(let i=0;i<frames.length;i++){const entries=frames[i]?.events;if(Array.isArray(entries)&&eventIndex<entries.length&&JSON.stringify(canonical(entries[eventIndex]))===key)return {index:i,earliestRetained:i===0}}throw Error('event is not retained')}
// A tick can contain several authoritative revisions; tick navigation selects the last retained revision of each tick.
function step(frames,index,direction,mode){if(!Array.isArray(frames)||!frames.length||!Number.isInteger(index)||index<0||index>=frames.length||![1,-1].includes(direction)||!['frame','tick'].includes(mode)||frames.some(f=>!f||!Number.isSafeInteger(f.tick)||f.tick<0))throw Error('invalid replay position');if(mode==='frame')return Math.max(0,Math.min(frames.length-1,index+direction));const current=frames[index].tick;let i=index;if(direction>0){while(i<frames.length-1&&frames[i].tick===current)i++;if(frames[i].tick===current)return frames.length-1;const target=frames[i].tick;while(i<frames.length-1&&frames[i+1].tick===target)i++;return i}while(i>0&&frames[i].tick===current)i--;return frames[i].tick===current?0:i}
function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
// History extent and outcome completion are independent. A finished window is not a complete result.
function archiveIntegrity(coverage){
 const extent=coverage?.start==='partial'?'window':coverage?.start==='complete'&&Array.isArray(coverage.revisionRange)&&coverage.revisionRange[0]===0?'full':'unknown';
 const finished=coverage?.end==='finished';
 return {extent,finished,completeResult:extent==='full'&&finished,revisionRange:coverage?.revisionRange??null};
}
function loadArchive(input){const loaded=unwrapArchive(input);return {...loaded,integrity:archiveIntegrity(loaded.coverage)}}
function requireCompleteArchive(input){const loaded=loadArchive(input);if(!loaded.integrity.completeResult)throw Error('完整结果需要从修订 0 到结束的连续归档；窗口、未结束或完整性未知的记录仅可局部回放');return loaded}
function integrityMessage(integrity){
 const range=integrity.revisionRange?`（修订 ${integrity.revisionRange[0]}–${integrity.revisionRange[1]}）`:'';
 if(integrity.extent==='window')return `窗口归档${range}：仅供局部回放，不可作为完整结果；实验结束不代表快照完整。`;
 if(integrity.extent==='unknown')return '归档完整性未知：缺少可验证的完整修订范围，不可作为完整结果。';
 return integrity.finished?`完整结果归档${range}：包含起始至结束的连续快照；完整性声明不证明来源。`:`完整历史归档${range}：实验尚未结束，不可作为完整结果。`;
}
const api={MAX_BYTES,MAX_FRAMES,frameLimit,validateArchive,unwrapArchive:loadArchive,archiveIntegrity,requireCompleteArchive,integrityMessage,liveCoverage,escapeHtml,step,locateEvent};if(typeof module!=='undefined')module.exports=api;else root.SandboxReplay=api;
})(typeof globalThis!=='undefined'?globalThis:this);
