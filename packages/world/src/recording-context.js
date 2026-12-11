/* Session-bound diagnostic metadata. Validation does not authenticate its source. */
(function(root){
'use strict';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SOURCE_HASHES=256;
const BACKENDS = {
 physicsBackend: '物理',
 taskBackend: '任务',
 communicationBackend: '通信',
 navigationBackend: '导航',
 worldLedgerBackend: '时钟与事件账本',
 worldMotionBackend: '位置与能量',
 worldTasksBackend: '任务状态',
 worldExecutionBackend: '设备执行',
 worldActionsBackend: '动作状态',
 worldPeerBackend: '设备通信',
 worldReportsBackend: '中央报告',
 worldDispatchBackend: '指令与决策',
 worldResourcesBackend: '备件与设施',
 worldPerceptionsBackend: '局部感知与记忆',
 worldEnvironmentBackend: '环境与扰动',
 worldRequestsBackend: '提案与撤回',
 worldControlBackend: '世界控制与计数',
};
const VERSION_FIELDS = [
 'worldAssignmentPlanningVersion', 'worldAgentObservationVersion', 'worldCoordinatorObservationVersion',
 'worldTaskAdvanceVersion', 'worldActionAdvanceVersion', 'worldInitializationVersion',
 'worldAdvanceVersion', 'worldEnvironmentPlanningVersion', 'worldActivationPlanningVersion',
 'worldCollisionReplanVersion', 'worldAutomaticDispatchVersion', 'worldDispatchEventsVersion',
 'worldReportEventsVersion', 'worldPeerEventsVersion', 'worldActivationEventsVersion',
 'worldLifecycleEventsVersion', 'worldStationaryEventsVersion', 'worldRouteEventsVersion',
 'worldTaskEventsVersion', 'worldFinalizationVersion', 'worldEndingVersion',
 'worldTimeVersion', 'worldProposalVersion', 'worldRevocationVersion',
 'worldInterruptionVersion', 'worldAssignmentVersion', 'worldLifecycleVersion',
 'worldActivationVersion', 'worldWorkVersion', 'worldStationaryVersion',
 'worldRouteVersion', 'worldRollbackVersion',
];
function fail(){throw Error('录制环境信息格式无效')}
function object(v){return !!v&&typeof v==='object'&&!Array.isArray(v)}
function runtime(value){
 if(!object(value)||typeof value.instanceId!=='string'||!UUID.test(value.instanceId)||!object(value.sourceSha256))fail();
 const entries=Object.entries(value.sourceSha256);if(!entries.length||entries.length>MAX_SOURCE_HASHES)fail();
 for(const [name,hash] of entries)if(name.length>240||!/^[A-Za-z0-9_.\/-]+$/.test(name)||name.split('/').some(p=>!p||p==='.'||p==='..')||['__proto__','constructor','prototype'].includes(name)||typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))fail();
 const out={instanceId:value.instanceId,sourceSha256:Object.fromEntries(entries)};
 for(const name of Object.keys(BACKENDS))if(value[name]!==undefined){
  if(value[name]!=='rust'&&value[name]!== (name==='physicsBackend'?'wasm':'js'))fail();
  out[name]=value[name];
 }
 for(const key of VERSION_FIELDS)if(value[key]!==undefined){
  if(value[key]!==1)fail();
  out[key]=1;
 }
 for(const name of ['node','platform','arch','rapierPackage','rapierNativeVersion'])if(value[name]!==undefined){if(typeof value[name]!=='string'||!value[name]||value[name].length>80||/[^A-Za-z0-9_.+\/-]/.test(value[name]))fail();out[name]=value[name]}
 for(const name of ['eventJournalEnabled','replayJournalEnabled'])if(value[name]!==undefined){if(typeof value[name]!=='boolean')fail();out[name]=value[name]}
 return out;
}
const compatibilityFields = [...Object.keys(BACKENDS), ...VERSION_FIELDS, 'node', 'platform', 'arch', 'rapierPackage'];
function matchesRuntime(source, current) {
 return !!source && compatibilityFields.every(key => source[key]===current[key])
  && JSON.stringify(source.sourceSha256)===JSON.stringify(current.sourceSha256);
}
function parent(value){
 if(!object(value)||typeof value.sessionId!=='string'||!UUID.test(value.sessionId)||!Number.isSafeInteger(value.revision)||value.revision<0)fail();
 const out={sessionId:value.sessionId,revision:value.revision};
 for(const name of ['sourceClosed','sourcePartialTail'])if(value[name]!==undefined){if(typeof value[name]!=='boolean')fail();out[name]=value[name]}
 return out;
}
function capture(sessionId,info,forkedFrom=null){
 if(typeof sessionId!=='string'||!UUID.test(sessionId))fail();
 const out={version:1,sessionId,runtime:runtime(info)};
 if(forkedFrom!==null&&forkedFrom!==undefined){out.forkedFrom=parent(forkedFrom);if(out.forkedFrom.sessionId===sessionId)fail()}
 return out;
}
function validate(value){if(!object(value)||value.version!==1)fail();return capture(value.sessionId,value.runtime,value.forkedFrom)}
function fromSession(value){
 if(value?.recordingContext===undefined)return null;
 const context=validate(value.recordingContext);if(value.sessionId!==context.sessionId)fail();return context;
}
function fromJournal(sessionId,metadata){
 if(metadata?.runtime===undefined)return null;
 const out=capture(sessionId,metadata.runtime,metadata.forkedFrom);
 if(metadata.runtimeInstanceId!==undefined&&metadata.runtimeInstanceId!==out.runtime.instanceId)fail();
 return out;
}
function extract(input){
 const archive=input?.archive||input;
 if(archive?.recordingContext!==undefined){const context=validate(archive.recordingContext);return {kind:'session',context,runtime:context.runtime}}
 const reported=input?.worldRuntime??input?.serverRuntime??archive?.worldRuntime;
 if(reported===undefined)return {kind:'missing',context:null,runtime:null};
 try{return {kind:'report',context:null,runtime:runtime(reported)}}catch{return {kind:'unrecognized',context:null,runtime:null}}
}
const PHASE_DESCRIPTIONS = [
 ['worldRollbackVersion', '提交失败恢复', '原生检查点 v1'],
 ['worldRouteVersion', '路线推进能力'],
 ['worldStationaryVersion', '扫描／补能推进能力'],
 ['worldWorkVersion', '任务作业推进能力'],
 ['worldActivationVersion', '动作启动能力'],
 ['worldLifecycleVersion', '动作结束／取消能力'],
 ['worldAssignmentVersion', '任务分配能力'],
 ['worldInterruptionVersion', '故障／低电量中断能力'],
 ['worldRevocationVersion', '任务撤回能力'],
 ['worldProposalVersion', '复勘提案能力'],
 ['worldTimeVersion', '时钟与定时恢复能力'],
 ['worldEndingVersion', '步末结果与恢复判定'],
 ['worldFinalizationVersion', '结束清理与关联事件'],
 ['worldTaskEventsVersion', '任务状态与事件'],
 ['worldRouteEventsVersion', '移动状态与事件'],
 ['worldStationaryEventsVersion', '扫描／补能状态与事件'],
 ['worldLifecycleEventsVersion', '动作取消／移动结束状态与事件'],
 ['worldActivationEventsVersion', '动作启动状态与事件'],
 ['worldPeerEventsVersion', '设备消息状态与事件'],
 ['worldReportEventsVersion', '中央报告状态与事件'],
 ['worldDispatchEventsVersion', '任务指令与决策状态及事件', '原生阶段 v1（接令路线由原生地图计算）'],
 ['worldAutomaticDispatchVersion', '自动任务排序与候选分配', '原生批量阶段 v1'],
 ['worldCollisionReplanVersion', '碰撞绕行与事件', '原生地图与设备位置 v1'],
 ['worldActivationPlanningVersion', '动作启动路线', '原生地图与意图 v1'],
 ['worldAssignmentPlanningVersion', '直接任务分配路线', '原生地图与资源 v1'],
 ['worldEnvironmentPlanningVersion', '道路／地表扰动路线', '原生地图与路线事务 v1'],
 ['worldAgentObservationVersion', '设备局部观察', '原生参与者读取 v1'],
 ['worldCoordinatorObservationVersion', '指挥观察', '原生参与者读取 v1'],
 ['worldTaskAdvanceVersion', '任务帧推进', '原生批量阶段 v1'],
 ['worldActionAdvanceVersion', '已接受动作推进', '原生批量阶段 v1'],
 ['worldAdvanceVersion', '完整世界步', '原生循环 v1'],
 ['worldInitializationVersion', '世界初始化', '原生场景与种子 v1'],
];
function describe(input){
 const info=extract(input),r=info.runtime,c=info.context;
 if(!r)return {summary:info.kind==='unrecognized'?'记录的运行时信息无法识别；来源未认证。':'此记录未保存服务运行时，无法确定实际后端。',details:''};
 const names={wasm:'WASM',rust:'Rust',js:'JS'},backend=name=>r[name]===undefined?'未记录':names[r[name]];
 const descriptions = Object.entries(BACKENDS).map(([key,label]) => `${label} ${backend(key)}`);
 for(const [key,label,enabled='原生阶段 v1'] of PHASE_DESCRIPTIONS)
  descriptions.push(`${label} ${r[key]===1?enabled:'未记录'}`);
 const summary=`记录环境：${descriptions.join(' · ')}；来源未认证。`;
 const lines=[`服务实例：${r.instanceId}`,`源会话：${c?c.sessionId:'报告未记录源会话'}`];
 if(c?.forkedFrom)lines.push(`分支起点：${c.forkedFrom.sessionId} · 版本 ${c.forkedFrom.revision}`);
 const archive=input?.archive||input,frame=archive?.frames?.[0];
 if(frame)lines.push(`会话模式：${frame.physicsMode==='rapier'?'Rapier 碰撞':'运动学'} · 感知：${frame.sensorModel??'geometry-v1'} · 寻路目标：${frame.navigation??'distance'}`);
 lines.push(`Node：${r.node??'未记录'} · 平台：${r.platform??'未记录'} / ${r.arch??'未记录'}`);
 if(r.rapierPackage!==undefined)lines.push(`已安装 Rapier JS 包：${r.rapierPackage}`);
 if(r.rapierNativeVersion!==undefined)lines.push(`原生 Rapier：${r.rapierNativeVersion}`);
 lines.push('源码与模块 SHA-256（诊断信息，不证明来源）：');
 for(const [file,digest] of Object.entries(r.sourceSha256).sort(([a],[b])=>a.localeCompare(b,'en')))lines.push(`${file}  ${digest}`);
 return {summary,details:lines.join('\n')};
}
const api={capture,validate,fromSession,fromJournal,extract,describe,matchesRuntime};
if(typeof module!=='undefined')module.exports=api;else root.SandboxRecordingContext=api;
})(typeof globalThis!=='undefined'?globalThis:this);
