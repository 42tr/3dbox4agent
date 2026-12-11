/* Headless, paired-seed experiments over the same world model used by the UI. */
(function(root){
'use strict';
const E=typeof module!=='undefined'?require('./world-core'):root.SandboxEngine;
const ENGINE_VERSION='world-v14-named-coordinators';
function sceneFor(c){if(c.scene!==undefined){const scene=E.normalizeScene(c.scene);if(c.sceneId!==undefined&&c.sceneId!==scene.id)throw Error('scene ID mismatch');return scene}return E.getScene(c.sceneId??E.scene.id)}
function validate(c){
 if(!c||!Number.isSafeInteger(c.startSeed)||c.startSeed<0||c.startSeed>0xffffffff)throw Error('invalid start seed');
 if(!Number.isInteger(c.count)||c.count<1||c.count>50||c.startSeed+c.count-1>0xffffffff)throw Error('count must be 1–50 within seed range');
 if(!Number.isInteger(c.maxTicks)||c.maxTicks<1||c.maxTicks>10000)throw Error('maxTicks must be 1–10000');
 if(c.faultTick!==null&&(!Number.isInteger(c.faultTick)||c.faultTick<1||c.faultTick>c.maxTicks))throw Error('invalid fault tick');
 sceneFor(c);
 if(!Array.isArray(c.policies)||!c.policies.length||new Set(c.policies).size!==c.policies.length||c.policies.some(x=>!['nearest','battery'].includes(x)))throw Error('invalid policies');return true;
}
function runOne(seed,policy,config){
 const s=E.create(seed,policy,sceneFor(config),{dispatchMode:config.dispatchMode||'rule'});let injected=false,attempted=false,outageAttempted=false,outageInjected=false,outageAgent=null,outageReason=null,energyAttempted=false,energyInjected=false,energyAgent=null,energyReason=null,energyActiveTask=null,terrainAttempted=false,terrainInjected=false,terrainReason=null;
 while(!s.done&&s.tick<config.maxTicks){E.step(s);if(config.faultTick!==null&&s.tick===config.faultTick){attempted=true;injected=E.fault(s)}if(config.outage&&s.tick===config.outage.tick){outageAttempted=true;outageAgent=config.outage.target==='first_dispatch'?(s.communication.dispatchQueue[0]?.agentId||null):config.outage.target;const result=outageAgent?E.interruptCommunication(s,outageAgent,config.outage.duration):{ok:false,reason:'no_dispatch'};outageInjected=result.ok;outageReason=result.ok?null:result.reason}if(config.energy&&s.tick===config.energy.tick){energyAttempted=true;energyAgent=config.energy.target==='first_active'?(s.tasks.find(t=>t.status==='active')?.assignee||null):config.energy.target;energyActiveTask=s.tasks.find(t=>t.status==='active'&&t.assignee===energyAgent)?.id||null;const result=energyAgent?E.injectLowEnergy(s,energyAgent,config.energy.level):{ok:false,reason:'no_active_task'};energyInjected=result.ok;energyReason=result.ok?null:result.reason}if(config.terrainEffect&&s.tick===config.terrainEffect.tick){terrainAttempted=true;const t=config.terrainEffect,result=E.injectTerrainEffect(s,t.zoneId,t.duration,t.speedFactor,t.energyFactor);terrainInjected=result.ok;terrainReason=result.ok?null:result.reason}}
 return {seed,policy,status:s.done?(s.failed?'failed':'completed'):'timeout',faultAttempted:attempted,faultInjected:injected,outageAttempted,outageInjected,outageAgent,outageReason,energyAttempted,energyInjected,energyAgent,energyReason,energyActiveTask,terrainAttempted,terrainInjected,terrainReason,metrics:E.metrics(s),events:s.events,...(config.captureDecisions?{decisions:s.decisions}:{})};
}
function runComparison(config,validateConfig,runPair,makeReport){
 validateConfig(config);
 const pairs=[];
 for(let i=0;i<config.count;i++)pairs.push(runPair(config.startSeed+i,config));
 return makeReport(config,pairs);
}
function completedPairs(pairs,base,condition){
 return pairs.filter(p=>p[base].status==='completed'&&p[condition].status==='completed');
}
function statusCounts(runs,completed){
 return {runs:runs.length,completed:completed.length,failed:runs.filter(r=>r.status==='failed').length,timedOut:runs.filter(r=>r.status==='timeout').length};
}
function metricStats(runs,key){return stats(runs.map(r=>r.metrics[key]))}
function optionalMetric(runs,group,key){return stats(runs.map(r=>r.metrics[group]?.[key]).filter(v=>v!=null))}
function countMetric(runs,key){return stats(runs.map(r=>r.metrics[key]).filter(v=>Number.isSafeInteger(v)&&v>=0))}
function metricDifference(pairs,base,condition,key){
 return stats(pairs.map(p=>p[condition].metrics[key]-p[base].metrics[key]));
}
function validateResilience(c){
 validate({...c,faultTick:null,policies:[c.policy]});if(!Number.isInteger(c.outageTick)||c.outageTick<1||c.outageTick>c.maxTicks)throw Error('invalid outage tick');if(!Number.isInteger(c.outageDuration)||c.outageDuration<1||c.outageDuration>1000)throw Error('invalid outage duration');if(c.target!=='first_dispatch'&&!E.create(0,'nearest',sceneFor(c)).agents.some(a=>a.id===c.target))throw Error('invalid outage target');return true;
}
function resilienceReport(config,pairs){
 validateResilience(config);
 const groups=['control','outage'].map(condition=>{
  const all=pairs.map(p=>p[condition]),success=all.filter(r=>r.status==='completed');
  return {condition,
   ...statusCounts(all,success),
   completionTicks:metricStats(success,'ticks'),
   dispatchSent:metricStats(all,'dispatchSent'),
   dispatchFailed:metricStats(all,'dispatchFailed'),
   outagesInjected:all.filter(r=>r.outageInjected).length};
 });
 const completed=completedPairs(pairs,'control','outage');return {format:'3dbox-resilience-v1',engineVersion:ENGINE_VERSION,scene:config.sceneId??E.scene.id,config:JSON.parse(JSON.stringify(config)),summary:groups,paired:{bothCompleted:completed.length,completionTickDifference:metricDifference(completed,'control','outage','ticks'),dispatchFailureDifference:metricDifference(pairs,'control','outage','dispatchFailed')},pairs};
}
function runResiliencePair(seed,config){const common={maxTicks:config.maxTicks,faultTick:null,dispatchMode:'networked',sceneId:config.sceneId??E.scene.id,...(config.scene?{scene:config.scene}:{})};return {seed,control:runOne(seed,config.policy,common),outage:runOne(seed,config.policy,{...common,outage:{tick:config.outageTick,duration:config.outageDuration,target:config.target}})}}
function runResilienceBatch(config){return runComparison(config,validateResilience,runResiliencePair,resilienceReport)}
function validateLinkComparison(c){
 validate({...c,faultTick:null,policies:[c.policy]});if(!Number.isInteger(c.delay)||c.delay<1||c.delay>10000)throw Error('delay must be 1–10000');if(!Number.isFinite(c.lossRate)||c.lossRate<0||c.lossRate>1)throw Error('loss rate must be 0–1');return true;
}
function runLinkTriple(seed,config){
 const base=sceneFor(config),delayed=E.normalizeScene(base),lossy=E.normalizeScene(base);delayed.communication.delay=config.delay;lossy.communication.lossRate=config.lossRate;
 const run=scene=>runOne(seed,config.policy,{maxTicks:config.maxTicks,faultTick:null,dispatchMode:'networked',sceneId:scene.id,scene});return {seed,base:run(base),delay:run(delayed),loss:run(lossy)};
}
function linkComparisonReport(config,pairs){
 validateLinkComparison(config);
 const groups=['base','delay','loss'].map(condition=>{
  const runs=pairs.map(p=>p[condition]),done=runs.filter(r=>r.status==='completed');
  return {condition,
   ...statusCounts(runs,done),
   completionTicks:metricStats(done,'ticks'),
   dispatchSent:metricStats(runs,'dispatchSent'),
   dispatchFailed:metricStats(runs,'dispatchFailed'),
   dropped:stats(runs.map(r=>r.events.filter(e=>e.kind==='dispatch_failed'&&e.reason==='dropped').length)),
   expired:stats(runs.map(r=>r.events.filter(e=>e.kind==='dispatch_failed'&&e.reason==='expired').length)),
   stale:stats(runs.map(r=>r.events.filter(e=>e.kind==='dispatch_failed'&&e.reason==='stale_observation').length))};
 });
 const paired=Object.fromEntries(['delay','loss'].map(condition=>{const both=completedPairs(pairs,'base',condition);return [condition,{bothCompleted:both.length,completionTickDifference:metricDifference(both,'base',condition,'ticks'),dispatchFailureDifference:metricDifference(pairs,'base',condition,'dispatchFailed')}]}));
 return {format:'3dbox-link-comparison-v1',engineVersion:ENGINE_VERSION,config:{...JSON.parse(JSON.stringify(config)),scene:sceneFor(config)},summary:groups,paired,pairs};
}
function runLinkComparison(config){return runComparison(config,validateLinkComparison,runLinkTriple,linkComparisonReport)}
function validateEnergy(c){
 validate({...c,faultTick:null,policies:[c.policy]});if(!Number.isInteger(c.energyTick)||c.energyTick<1||c.energyTick>c.maxTicks)throw Error('invalid energy tick');if(!Number.isFinite(c.energyLevel)||c.energyLevel<1||c.energyLevel>5)throw Error('invalid energy level');if(c.target!=='first_active'&&!E.create(0,'nearest',sceneFor(c)).agents.some(a=>a.id===c.target))throw Error('invalid energy target');return true;
}
function runEnergyPair(seed,config){const common={maxTicks:config.maxTicks,faultTick:null,dispatchMode:'rule',sceneId:config.sceneId??E.scene.id,...(config.scene?{scene:config.scene}:{})};return {seed,control:runOne(seed,config.policy,common),energy:runOne(seed,config.policy,{...common,energy:{tick:config.energyTick,level:config.energyLevel,target:config.target}})}}
function energyReport(config,pairs){
 validateEnergy(config);
 const groups=['control','energy'].map(condition=>{
  const all=pairs.map(p=>p[condition]),success=all.filter(r=>r.status==='completed');
  return {condition,
   ...statusCounts(all,success),
   completionTicks:metricStats(success,'ticks'),
   energyUsed:metricStats(all,'energyUsed'),
   replans:metricStats(all,'replans'),
   injections:all.filter(r=>r.energyInjected).length,
   activeInjections:all.filter(r=>r.energyInjected&&r.energyActiveTask).length};
 });
 const injected=pairs.filter(p=>p.energy.energyInjected),completed=completedPairs(injected,'control','energy');return {format:'3dbox-energy-comparison-v1',engineVersion:ENGINE_VERSION,scene:config.sceneId??E.scene.id,config:JSON.parse(JSON.stringify(config)),summary:groups,paired:{injected:injected.length,bothCompleted:completed.length,completionTickDifference:metricDifference(completed,'control','energy','ticks'),energyUsedDifference:metricDifference(injected,'control','energy','energyUsed'),replanDifference:metricDifference(injected,'control','energy','replans')},pairs};
}
function runEnergyBatch(config){return runComparison(config,validateEnergy,runEnergyPair,energyReport)}
function validateTerrainComparison(c){
 validate({...c,faultTick:null,policies:[c.policy]});const scene=sceneFor(c);
 if(!scene.terrain?.some(z=>z.id===c.zoneId))throw Error('invalid terrain zone');
 if(!Number.isInteger(c.effectTick)||c.effectTick<1||c.effectTick>c.maxTicks||!Number.isInteger(c.effectDuration)||c.effectDuration<1||c.effectDuration>1000||!Number.isFinite(c.speedFactor)||c.speedFactor<.2||c.speedFactor>1||!Number.isFinite(c.energyFactor)||c.energyFactor<1||c.energyFactor>5)throw Error('invalid terrain effect');return true;
}
function runTerrainPair(seed,config){const scene=sceneFor(config),common={maxTicks:config.maxTicks,faultTick:null,dispatchMode:'rule',sceneId:scene.id,scene};return {seed,control:runOne(seed,config.policy,common),effect:runOne(seed,config.policy,{...common,terrainEffect:{tick:config.effectTick,zoneId:config.zoneId,duration:config.effectDuration,speedFactor:config.speedFactor,energyFactor:config.energyFactor}})}}
function terrainComparisonReport(config,pairs){
 validateTerrainComparison(config);
 const summary=['control','effect'].map(condition=>{
  const all=pairs.map(p=>p[condition]),success=all.filter(r=>r.status==='completed');
  return {condition,
   ...statusCounts(all,success),
   injections:all.filter(r=>r.terrainInjected).length,
   completionTicks:metricStats(success,'ticks'),
   energyUsed:metricStats(all,'energyUsed'),
   terrainReplans:metricStats(all,'terrainReplans')};
 });
 const injected=pairs.filter(p=>p.effect.terrainInjected),assessed=injected.map(p=>p.effect.events.filter(e=>e.kind==='terrain_route_assessed'&&e.transition==='started'&&e.zoneIds.includes(config.zoneId))),assessments=assessed.flat(),assessedRuns=assessed.filter(events=>events.length).length,exposed=injected.filter(p=>p.effect.events.some(e=>e.kind==='terrain_effect_exposure'&&e.zoneId===config.zoneId)),completed=completedPairs(injected,'control','effect');return {format:'3dbox-terrain-comparison-v1',engineVersion:ENGINE_VERSION,scene:sceneFor(config).id,config:{...JSON.parse(JSON.stringify(config)),scene:sceneFor(config)},summary,paired:{injected:injected.length,exposed:exposed.length,routeAssessment:{runs:assessedRuns,attempts:assessments.length,changed:assessments.filter(e=>e.result==='changed').length,retained:assessments.filter(e=>e.result==='retained').length,unreachable:assessments.filter(e=>e.result==='unreachable').length},bothCompleted:completed.length,completionTickDifference:metricDifference(completed,'control','effect','ticks'),energyUsedDifference:metricDifference(injected,'control','effect','energyUsed'),terrainReplanDifference:metricDifference(injected,'control','effect','terrainReplans')},pairs};
}
function runTerrainBatch(config){return runComparison(config,validateTerrainComparison,runTerrainPair,terrainComparisonReport)}
const ROUTE_POLICIES=['distance','time','energy'];
function validateRouteComparison(c){validate({...c,policies:[c.policy]});return true}
function runRouteTriple(seed,config){const base=sceneFor(config),runs={};for(const navigation of ROUTE_POLICIES){const scene=E.normalizeScene({...base,navigation});runs[navigation]=runOne(seed,config.policy,{maxTicks:config.maxTicks,faultTick:config.faultTick,sceneId:scene.id,scene,dispatchMode:'rule'})}return {seed,...runs}}
function routeComparisonReport(config,triples){
 validateRouteComparison(config);
 const summary=ROUTE_POLICIES.map(navigation=>{
  const all=triples.map(p=>p[navigation]),success=all.filter(r=>r.status==='completed');
  return {navigation,
   ...statusCounts(all,success),
   faultsInjected:all.filter(r=>r.faultInjected).length,
   completionTicks:metricStats(success,'ticks'),
   distance:metricStats(all,'distance'),
   energyUsed:metricStats(all,'energyUsed'),
   terrainDistance:metricStats(all,'terrainDistance')};
 });
 const paired=['time','energy'].map(navigation=>{const completed=completedPairs(triples,'distance',navigation);return {navigation,bothCompleted:completed.length,tickDifference:metricDifference(completed,'distance',navigation,'ticks'),energyDifference:metricDifference(completed,'distance',navigation,'energyUsed'),distanceDifference:metricDifference(completed,'distance',navigation,'distance')}});
 const scene=E.normalizeScene(sceneFor(config));return {format:'3dbox-route-comparison-v1',engineVersion:ENGINE_VERSION,scene:scene.id,config:{...JSON.parse(JSON.stringify(config)),scene},summary,paired,triples};
}
function runRouteComparison(config){return runComparison(config,validateRouteComparison,runRouteTriple,routeComparisonReport)}
// Paired risk-policy runs share a scene and seed; only the ground routing rule differs.
function validateRiskComparison(c){validate({...c,policies:[c.policy]});if(!sceneFor(c).riskZones?.length)throw Error('请选择包含风险区域的场景');return true}
function runRiskPair(seed,config){const base=sceneFor(config),runs={};for(const condition of ['monitor','avoid']){const scene=E.normalizeScene({...base,riskNavigation:condition});runs[condition]=runOne(seed,config.policy,{maxTicks:config.maxTicks,faultTick:config.faultTick,sceneId:scene.id,scene,dispatchMode:'rule',captureDecisions:true})}return {seed,...runs}}
function riskComparisonReport(config,pairs){
 validateRiskComparison(config);const scene=sceneFor(config),ground=new Set(),air=new Set();for(const spec of scene.agents){const target=(spec.mobility??(spec.role==='drone'?'air':'ground'))==='air'?air:ground;for(let i=1;i<=spec.count;i++)target.add(spec.role+'-'+i)}
 function entries(run,ids){return run.events.filter(e=>e.kind==='risk_zone_entered'&&ids.has(e.agentId)).length}
 const summary=['monitor','avoid'].map(condition=>{
  const all=pairs.map(p=>p[condition]),done=all.filter(r=>r.status==='completed');
  return {condition,
   ...statusCounts(all,done),
   faultsInjected:all.filter(r=>r.faultInjected).length,
   groundEntries:stats(all.map(r=>entries(r,ground))),
   airEntries:stats(all.map(r=>entries(r,air))),
   completionTicks:metricStats(done,'ticks'),
   distance:metricStats(all,'distance'),
   energyUsed:metricStats(all,'energyUsed')};
 });
 const completed=completedPairs(pairs,'monitor','avoid');return {format:'3dbox-risk-navigation-comparison-v1',engineVersion:ENGINE_VERSION,scene:scene.id,config:{...JSON.parse(JSON.stringify(config)),scene},summary,paired:{bothCompleted:completed.length,tickDifference:metricDifference(completed,'monitor','avoid','ticks'),groundEntryDifference:stats(pairs.map(p=>entries(p.avoid,ground)-entries(p.monitor,ground))),airEntryDifference:stats(pairs.map(p=>entries(p.avoid,air)-entries(p.monitor,air))),distanceDifference:metricDifference(pairs,'monitor','avoid','distance'),energyDifference:metricDifference(pairs,'monitor','avoid','energyUsed')},pairs};
}
function runRiskComparison(config){return runComparison(config,validateRiskComparison,runRiskPair,riskComparisonReport)}
function stats(values){if(!values.length)return {n:0,mean:null,sd:null};const mean=values.reduce((a,b)=>a+b,0)/values.length;const sd=values.length===1?0:Math.sqrt(values.reduce((a,b)=>a+(b-mean)**2,0)/(values.length-1));return {n:values.length,mean,sd}}
function summarizeTaskMilestones(runs){
 const tasks=new Map();for(const run of runs)for(const m of run.metrics.taskMilestones||[]){let group=tasks.get(m.taskId);if(!group){group={taskId:m.taskId,observedRuns:0,completedRuns:0,completionTicks:[],assignmentToCompletionTicks:[]};tasks.set(m.taskId,group)}group.observedRuns++;if(m.completedTick!==null){group.completedRuns++;group.completionTicks.push(m.completedTick)}if(m.assignmentToCompletionTicks!==null)group.assignmentToCompletionTicks.push(m.assignmentToCompletionTicks)}
 return [...tasks.values()].map(g=>({...g,completionTicks:stats(g.completionTicks),assignmentToCompletionTicks:stats(g.assignmentToCompletionTicks)}));
}
function summarize(records,policies){
 return policies.map(policy=>{
  const all=records.filter(r=>r.policy===policy),success=all.filter(r=>r.status==='completed'),peer=all.map(r=>r.metrics.peerMessages).filter(Boolean);
  return {policy,
   taskMilestones:summarizeTaskMilestones(all),peerMessages:{measuredRuns:peer.length,
   submitted:stats(peer.map(m=>m.submitted)),
   delivered:stats(peer.map(m=>m.delivered)),
   failed:stats(peer.map(m=>m.failed)),
   submittedBytes:stats(peer.map(m=>m.submittedBytes)),
   limitedCompletedBytes:stats(peer.map(m=>m.limitedCompletedBytes))},
   ...statusCounts(all,success),
   successRate:all.length?success.length/all.length:null,
   riskZoneEntries:countMetric(all,'riskZoneEntries'),
   boundaryInterventions:countMetric(all,'boundaryInterventions'),
   boundaryInterventionRuns:all.filter(r=>Number.isSafeInteger(r.metrics.boundaryInterventions)&&r.metrics.boundaryInterventions>0).length,
   footprintBoundaryExits:countMetric(all,'footprintBoundaryExits'),
   footprintBoundaryExitRuns:all.filter(r=>Number.isSafeInteger(r.metrics.footprintBoundaryExits)&&r.metrics.footprintBoundaryExits>0).length,
   energyDepletionRuns:all.filter(r=>r.metrics.energyDepletions>0).length,
   energyDepletions:metricStats(all,'energyDepletions'),
   availabilityRatio:optionalMetric(all,'activity','availabilityRatio'),
   activeRatio:optionalMetric(all,'activity','activeRatio'),
   taskWaitingTicks:optionalMetric(all,'activity','taskWaiting'),
   deliveryEmptyDistance:optionalMetric(all,'deliveryTravel','emptyDistance'),
   deliveryLoadedDistance:optionalMetric(all,'deliveryTravel','loadedDistance'),
   deliveryEmptyTicks:optionalMetric(all,'deliveryTravel','emptyTicks'),
   deliveryLoadedTicks:optionalMetric(all,'deliveryTravel','loadedTicks'),collisionDetection:'not_simulated',
   completionTicks:metricStats(success,'ticks'),
   distance:metricStats(all,'distance'),
   energy:metricStats(all,'energyUsed'),
   replans:metricStats(all,'replans'),
   deadlineMissed:metricStats(all,'deadlineMissed'),
   faultsInjected:all.filter(r=>r.faultInjected).length};
 });
}
function report(config,records){validate(config);return {format:'3dbox-batch-v1',engineVersion:ENGINE_VERSION,scene:config.sceneId??E.scene.id,config:JSON.parse(JSON.stringify(config)),summary:summarize(records,config.policies),runs:records}}
function runBatch(config){validate(config);const records=[];for(let i=0;i<config.count;i++)for(const policy of config.policies)records.push(runOne(config.startSeed+i,policy,config));return report(config,records)}
const api={validateRiskComparison,runRiskPair,riskComparisonReport,runRiskComparison,ENGINE_VERSION,validate,runOne,stats,summarize,report,runBatch,validateResilience,runResiliencePair,resilienceReport,runResilienceBatch,validateLinkComparison,runLinkTriple,linkComparisonReport,runLinkComparison,validateEnergy,runEnergyPair,energyReport,runEnergyBatch,validateTerrainComparison,runTerrainPair,terrainComparisonReport,runTerrainBatch,validateRouteComparison,runRouteTriple,routeComparisonReport,runRouteComparison};if(typeof module!=='undefined')module.exports=api;else {
 const unavailable=()=>{throw Error('世界服务暂未提供此实验任务，请导入已有实验报告')};
 root.SandboxExperiments=Object.freeze(Object.fromEntries(Object.entries(api).map(([key,value])=>[key,key.startsWith('run')?unavailable:value])));
}
})(typeof globalThis!=='undefined'?globalThis:this);
