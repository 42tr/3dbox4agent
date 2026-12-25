'use strict';

const Hierarchy=require('./hierarchy');
const {sha256Hex}=require('./browser-crypto');
const {affine}=require('./scene-math');
const FORMAT='3dbox-scene-document-v1';
const HIERARCHY_FORMAT='3dbox-scene-document-v2';
const DOCUMENT_FORMATS=[FORMAT,HIERARCHY_FORMAT];
const COMPILER='scene-compiler-v2';
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(v)&&!['__proto__','constructor','prototype'].includes(v);
const clone=v=>JSON.parse(JSON.stringify(v));
const bytes=v=>new TextEncoder().encode(typeof v==='string'?v:JSON.stringify(v)).length;
const kinds=['decoration','obstacle','agent','warehouse','site','sensor','risk','terrain','waypoint','group'];
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
function canonical(v){
 if(Array.isArray(v))return v.map(canonical);
 if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));
 return v;
}
async function digest(v){const data=v instanceof Uint8Array?v:new TextEncoder().encode(JSON.stringify(canonical(v)));return sha256Hex(data)}
function safeData(v,depth=0){
 if(depth>40)throw Error('工程嵌套过深');
 if(v===null||typeof v==='boolean'||typeof v==='string')return;
 if(typeof v==='number'){if(!Number.isFinite(v))throw Error('工程数字必须有限');return}
 if(Array.isArray(v)){for(const x of v)safeData(x,depth+1);return}
 if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype){for(const [k,x]of Object.entries(v)){if(['__proto__','prototype','constructor'].includes(k))throw Error('工程含无效字段');safeData(x,depth+1)}return}
 throw Error('工程包含不支持的数据');
}
function validateDocument(input){
 if(bytes(input)>2*1024*1024)throw Error('工程文本超过 2 MiB');safeData(input);
 if(!input||!DOCUMENT_FORMATS.includes(input.format)||!token(input.id)||typeof input.name!=='string'||!input.name.trim()||input.name.length>100)throw Error('工程格式、名称或 ID 无效');
 const d=input;if(!d.world||!Number.isInteger(d.world.worldSize)||d.world.worldSize<100||d.world.worldSize>256)throw Error('世界边长应为 100–256 米的整数');
 if(!d.assets||Array.isArray(d.assets)||!Array.isArray(d.entities)||d.entities.length>1000||!Array.isArray(d.tasks)||d.tasks.length>100)throw Error('工程对象列表无效');
 for(const [id,a]of Object.entries(d.assets))if(!/^[a-f0-9]{64}$/.test(id)||(!a||typeof a!=='object'||a.digest!==id)||typeof a.name!=='string'||a.name.length>200)throw Error('资产引用无效');
 for(const t of d.tasks)if(!t||typeof t!=='object'||Array.isArray(t)||!token(t.id))throw Error('任务对象或 ID 无效');
 if(d.format===FORMAT&&(d.importSources!==undefined||d.entities.some(e=>e?.visual!==undefined||e?.parentId!==undefined||e?.kind==='group')))throw Error('节点模型与层级需要 3dbox-scene-document-v2 格式');
 if(d.importSources!==undefined&&(!d.importSources||typeof d.importSources!=='object'||Array.isArray(d.importSources)||Object.keys(d.importSources).length>100))throw Error('导入来源列表无效');
 for(const [id,source]of Object.entries(d.importSources??{})){if(!token(id)||!source||source.format!=='3dbox-glb-source-v1'||source.id!==id||typeof source.label!=='string'||source.label.length>200||!own(d.assets,source.assetDigest)||!source.nodes||Array.isArray(source.nodes)||typeof source.nodes!=='object'||Object.keys(source.nodes).length>1000)throw Error('导入来源记录无效');for(const [key,row]of Object.entries(source.nodes))if(!token(key)||!row||!token(row.entityId)||!Number.isInteger(row.nodeIndex)||row.nodeIndex<0||row.nodeIndex>=10000||!Array.isArray(row.path)||row.path.length>128||row.path.some(p=>typeof p!=='string'||p.length>200)||!row.baseline||typeof row.baseline!=='object')throw Error('导入节点映射无效')}
 const ids=new Set();for(const e of d.entities){
  if(!e||!token(e.id)||ids.has(e.id)||typeof e.name!=='string'||e.name.length>100||!kinds.includes(e.kind))throw Error('对象类型、名称或 ID 无效');ids.add(e.id);
  if(!Array.isArray(e.position)||e.position.length!==3||!e.position.every(Number.isFinite)||!Array.isArray(e.size)||e.size.length!==3||e.size.some(n=>!Number.isFinite(n)||n<=0||n>1000)||!Number.isFinite(e.rotation)||Math.abs(e.rotation)>Math.PI*2)throw Error('对象位置、尺寸或朝向无效：'+e.name);
  if(e.assetId!==undefined&&!own(d.assets,e.assetId))throw Error('对象引用的资产不存在：'+e.name);
  if(e.parentId!==undefined&&!token(e.parentId))throw Error('对象父级 ID 无效');
  if(e.visual!==undefined&&(!e.assetId||!e.visual||!Number.isInteger(e.visual.nodeIndex)||e.visual.nodeIndex<0||e.visual.nodeIndex>=10000||!affine(e.visual.matrix)))throw Error('节点模型引用或变换无效：'+e.name);
  if(e.importSource!==undefined&&(!e.importSource||!token(e.importSource.sourceId)||!token(e.importSource.key)))throw Error('对象导入来源无效');
  if(e.templateSource!==undefined&&(!e.templateSource||!/^[a-f0-9]{64}$/.test(e.templateSource.digest)))throw Error('对象模板版本引用无效');
  if(e.importSource&&d.importSources?.[e.importSource.sourceId]?.nodes?.[e.importSource.key]?.entityId!==e.id)throw Error('对象导入来源未登记');
  if(e.config!==undefined&&(!e.config||Array.isArray(e.config)||typeof e.config!=='object'))throw Error('对象参数无效');
 }
 // Keep disconnected control nodes in drafts. Runtime validation checks the
 // wiring only after entity references have been compiled to the world.
 const flow=d.world.taskFlow;
 if(flow!==undefined){
  if(!flow||flow.version!==1||!Array.isArray(flow.nodes)||flow.nodes.length>100||!Array.isArray(flow.links)||flow.links.length>500)throw Error('任务编排格式无效');
  const used=new Set(d.tasks.map(t=>t.id));
  for(const n of flow.nodes){
   if(!n||!token(n.id)||used.has(n.id)||typeof n.name!=='string'||!['delay','wait','branch','join'].includes(n.type))throw Error('任务编排节点无效或 ID 重复');
   if(['wait','branch'].includes(n.type)&&(!Array.isArray(n.conditions)||!n.conditions.length||n.conditions.length>16||n.conditions.some(c=>!c||typeof c.kind!=='string'||!['tick','completed','available','disabled','device','battery','near'].includes(c.kind))))throw Error('任务编排条件格式无效');
   used.add(n.id);
  }
  if(flow.links.some(l=>!l||!token(l.from)||!token(l.to)||!['yes','no','out'].includes(l.port)))throw Error('任务编排连线格式无效');
 }
 if(d.taskLayout!==undefined&&(!d.taskLayout||typeof d.taskLayout!=='object'||Array.isArray(d.taskLayout)||Object.entries(d.taskLayout).some(([id,p])=>!token(id)||!p||![p.x,p.y].every(v=>Number.isFinite(v)&&Math.abs(v)<=100000))))throw Error('任务编排画布坐标无效');
 const training=require('./training-routes');
 if(d.droneTraining!==undefined&&!d.droneTraining)throw Error('场景训练配置格式无效');
 training.validateRoutes(d);
 for(const t of training.routes(d)){
  const numeric=v=>typeof v==='number'&&Number.isFinite(v);
  if(!t||t.format!=='3dbox-scene-training-v1'||!/^custom-[a-f0-9-]{32,40}$/.test(t.courseId||'')||typeof t.startEntityId!=='string'||typeof t.finishEntityId!=='string'||!Array.isArray(t.gates)||t.gates.length>64||t.gates.some(g=>!g||!token(g.entityId)||!require('./training-gates').validShape(g.shape)||!Array.isArray(g.clearance)||g.clearance.length!==2||!g.clearance.every(numeric)||g.centerOffset!==undefined&&(!Array.isArray(g.centerOffset)||g.centerOffset.length!==3||!g.centerOffset.every(numeric)||g.centerOffset.some(n=>Math.abs(n)>1000)))||!['ceiling','finishRadius','takeoffHeight','timeLimitSeconds','countdownSeconds'].every(k=>numeric(t[k]))||!t.drone||!['radius','maxSpeed','maxAcceleration','maxYawRate'].every(k=>numeric(t.drone[k])))throw Error('场景训练配置格式无效');
  if(t.gates.some(g=>g.suspensionHeight!==undefined&&!numeric(g.suspensionHeight)))throw Error('场景训练配置格式无效');
  require('./training-options').validateOptions(t);
 }
 if(require('./training-references').trainingReferences(d).some(id=>!ids.has(id)))throw Error('场景训练引用的对象不存在，请先解除课程引用');
 const hierarchy=Hierarchy.buildHierarchyIndex(d);for(const e of d.entities)hierarchy.ancestors(e.id);
 return clone(d);
}
function defaults(size=100){return {worldSize:size,sensorRange:30,communication:{range:100,delay:1,lossRate:0,ttl:30,maxPerTick:8,maxBytes:256,statusInterval:5,statusMaxAge:20,decisionMaxAge:5},resource:{warehouse:[15,50],site:[75,75]}}}
function entity(id,kind,name,position,size,config={}){return {id,kind,name,position,size,rotation:0,config}}
function createDocument(id='scene-custom',name='我的场景',empty=false){
 const entities=empty?[]:[entity('agent-rover','agent','巡检车',[20,0,30],[2,1.5,2],{role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'}),entity('warehouse','warehouse','仓储点',[15,0,50],[2,1,2]),entity('site','site','作业点',[75,0,75],[2,1,2])];
 return {format:FORMAT,id,name,world:defaults(),assets:{},entities,tasks:empty?[]:[{id:'task-survey',name:'巡检作业点',behavior:'survey',role:'rover',capability:'survey',targetEntityId:'site',duration:10,dependsOn:[]}],runtimeDefaults:{seed:42,policy:'nearest'}};
}
function fromScene(scene,engine,seed=42,{staticOnly=false}={}){
 const s=engine.normalizeScene(scene),snapshot=staticOnly?null:engine.snapshot(engine.create(seed,'nearest',s));const d=createDocument('edit-'+s.id.slice(0,55),s.name+' 副本',true);d.name=d.name.slice(0,100);d.world=clone(s);delete d.world.id;delete d.world.name;delete d.world.agents;delete d.world.tasks;delete d.world.obstacles;d.world.worldSize=s.worldSize??100;
 for(const o of s.obstacles)d.entities.push(entity(o.id,'obstacle',o.id,[o.x+o.w/2,0,o.y+o.h/2],[o.w,o.height,o.h]));
 // Random spawn markers are illustrative in the editor, not a generated initial world.
 for(const spec of s.agents)for(const a of snapshot?snapshot.agents.filter(a=>a.role===spec.role):Array.from({length:spec.count},(_,i)=>{
  const p=spec.spawns?.[i],size=s.worldSize??100,area=spec.spawnArea??{x:.12*size,y:.2*size,w:.2*size,h:.6*size};
  return {id:p?.id??spec.role+'-'+(i+1),name:spec.label+' '+(i+1),x:p?.x??area.x+area.w*(i+1)/(spec.count+1),y:p?.y??area.y+area.h/2,initialHeading:p?.heading??0};
 })){const config=clone(spec);delete config.count;delete config.spawns;d.entities.push({...entity(a.id,'agent',a.name,[a.x,0,a.y],[2,1.5,2],config),rotation:a.initialHeading??0,randomSpawn:spec.spawns===undefined})}
 for(const [kind,point]of Object.entries(s.resource))d.entities.push(entity('resource-'+kind,kind,kind==='warehouse'?'仓储点':'作业点',[point[0],0,point[1]],[2,1,2]));
 for(const f of s.fixedSensors||[])d.entities.push(entity(f.id,'sensor',f.name,[f.x,0,f.y],[1,Math.max(.1,f.height),1],{range:f.range,interval:f.interval}));delete d.world.fixedSensors;
 for(const [key,kind]of [['riskZones','risk'],['terrain','terrain']]){for(const z of s[key]||[])d.entities.push(entity(z.id,kind,z.name,[z.x+z.w/2,0,z.y+z.h/2],[z.w,.1,z.h],kind==='terrain'?{speedFactor:z.speedFactor,energyFactor:z.energyFactor}:{}));delete d.world[key]}
 d.tasks=clone(s.tasks);return validateDocument(d);
}
function bounds(e){const [w,h,depth]=e.size,c=Math.abs(Math.cos(e.rotation)),s=Math.abs(Math.sin(e.rotation));return {x:e.position[0]-(w*c+depth*s)/2,y:e.position[2]-(w*s+depth*c)/2,w:w*c+depth*s,h:w*s+depth*c,height:h}}
function compileDocument(input,engine,{staticOnly=false}={}){
 const d=validateDocument(input),world={...clone(d.world),id:d.id,name:d.name,obstacles:[],agents:[],tasks:[]},mapping={},issues=[];
 const add=(severity,code,message,entityId)=>issues.push({severity,code,message,...(entityId?{entityId}:{})});
 const groups=new Map(),byId=new Map(d.entities.map(e=>[e.id,e])),hierarchy=Hierarchy.buildHierarchyIndex(d);
 for(const e of d.entities){
  mapping[e.id]={kind:e.kind,runtimeIds:[]};const map=mapping[e.id];
  if(e.kind!=='agent'&&['obstacle','warehouse','site','sensor','risk','terrain'].includes(e.kind)&&hierarchy.drivingAgent(e.id))add('error','moving_semantic_child','移动设备下仅支持装饰、组和作业锚点，请将该仿真对象移到独立父级：'+e.name,e.id);
  if(e.kind==='obstacle'){
   if(e.position[1]!==0)add('error','floating_obstacle','障碍设施需要贴地：'+e.name,e.id);
   world.obstacles.push({id:e.id,...bounds(e)});map.runtimeIds.push(e.id);
   if(Math.abs(Math.sin(e.rotation*2))>.00001)add('warning','conservative_bounds','旋转后的障碍使用外接矩形：'+e.name,e.id);
  }else if(e.kind==='agent'){
   const config={...clone(e.config)};delete config.count;delete config.spawns;
   const role=config.role;if(!token(role)){add('error','missing_role','设备缺少合法类型：'+e.name,e.id);continue}
   const group=groups.get(role);if(group&&JSON.stringify(canonical(group.config))!==JSON.stringify(canonical(config)))add('error','role_config_mismatch','同一类型设备参数应一致，或更换类型名称：'+e.name,e.id);
   if(!group)groups.set(role,{config,entities:[]});groups.get(role).entities.push(e);map.runtimeIds.push(e.id);
  }else if(e.kind==='warehouse'||e.kind==='site'){
   if(d.entities.filter(x=>x.kind===e.kind).length>1)add('error','duplicate_resource','当前运行配置仅支持一个'+(e.kind==='warehouse'?'仓储点':'作业点'),e.id);
   world.resource??={};world.resource[e.kind]=[e.position[0],e.position[2]];
  }else if(e.kind==='sensor'){
   world.fixedSensors??=[];world.fixedSensors.push({id:e.id,name:e.name,x:e.position[0],y:e.position[2],height:e.size[1],range:e.config?.range??30,interval:e.config?.interval??10});map.runtimeIds.push(e.id);
  }else if(e.kind==='risk'||e.kind==='terrain'){
   const key=e.kind==='risk'?'riskZones':'terrain',b=bounds(e);world[key]??=[];world[key].push({id:e.id,name:e.name,x:b.x,y:b.y,w:b.w,h:b.h,...(e.kind==='terrain'?{speedFactor:e.config?.speedFactor??.7,energyFactor:e.config?.energyFactor??1.2}:{})});map.runtimeIds.push(e.id);
  }
  if(e.position[0]<0||e.position[2]<0||e.position[0]>world.worldSize||e.position[2]>world.worldSize)add('warning','outside_world','对象位于世界边界外：'+e.name,e.id);
 }
 for(const {config,entities}of groups.values()){
  const random=entities.every(e=>e.randomSpawn===true);const spec={...config,count:entities.length};
  if(!random)spec.spawns=entities.map(e=>({id:e.id,x:e.position[0],y:e.position[2],heading:e.rotation}));
  else entities.forEach((e,i)=>{mapping[e.id].runtimeIds=[config.role+'-'+(i+1)]});world.agents.push(spec);
 }
 for(const node of world.taskFlow?.nodes||[])if(Array.isArray(node.conditions))for(const c of node.conditions){
  if(!c||typeof c!=='object')continue;
  if(c.agentId!==undefined){
   const agent=byId.get(c.agentId);
   if(agent?.kind==='agent')c.agentId=mapping[agent.id].runtimeIds[0];
   else add('error','missing_flow_agent','请为「'+node.name+'」选择场景中的设备');
  }
  if(c.kind==='near'&&c.targetEntityId!==undefined){
   const target=byId.get(c.targetEntityId);
   if(!target||hierarchy.drivingAgent(target.id))add('error','missing_flow_anchor','请为「'+node.name+'」选择静态区域中心');
   else{c.x=target.position[0];c.z=target.position[2]}
   delete c.targetEntityId;
  }
 }
 const taskIds=new Set();for(const source of d.tasks){
  if(!token(source.id)||taskIds.has(source.id))add('error','task_identity','任务 ID 无效或重复');taskIds.add(source.id);
  const t=clone(source);delete t.targetEntityId;
  if(source.targetEntityId!==undefined){const target=byId.get(source.targetEntityId);if(target&&hierarchy.drivingAgent(target.id))add('error','moving_task_target','任务目标需要静态作业锚点，不能绑定移动设备或其子节点：'+source.name,target.id);if(!target){add('error','missing_task_target','任务引用的目标不存在：'+source.name,source.targetEntityId);continue}t.target=[target.position[0],target.position[2]]}
  world.tasks.push(t);
 }
 let normalized;try{normalized=engine.normalizeScene(world);if(!staticOnly)engine.create(d.runtimeDefaults?.seed??42,d.runtimeDefaults?.policy??'nearest',normalized)}catch(error){add('error','world_invalid',error.message)}
 if(normalized&&bytes(normalized)>60000)add('error','world_too_large','编译后的仿真配置超过 60,000 字节');
 return {compiler:COMPILER,document:d,world:normalized??world,presentation:{mode:'generic',worldSize:world.worldSize,assets:clone(d.assets),entities:clone(d.entities)},mapping,issues};
}
async function createRelease(input,engine,options){
 const result=compileDocument(input,engine,options);if(result.issues.some(x=>x.severity==='error'))throw Object.assign(Error(result.issues.filter(x=>x.severity==='error').map(x=>x.message).join('；')),{issues:result.issues});
 const worldDigest=await digest(result.world),releaseDigest=await digest({compiler:COMPILER,document:result.document,world:result.world,presentation:result.presentation,mapping:result.mapping});
 return {...result,id:releaseDigest,manifest:{format:'3dbox-scene-release-v1',compiler:COMPILER,worldDigest,releaseDigest,requiredFeatures:[...(result.world.agents.some(a=>a.spawns)?['explicit-agent-spawns']:[]),...(result.world.taskFlow?['task-flow-v1']:[])],viewerFeatures:result.document.format===HIERARCHY_FORMAT?['gltf-node-visuals-v1','scene-hierarchy-v1']:[],assetDigests:Object.keys(result.document.assets).sort()}};
}
module.exports={...Hierarchy,FORMAT,HIERARCHY_FORMAT,DOCUMENT_FORMATS,COMPILER,validateData:safeData,token,clone,canonical,digest,validateDocument,createDocument,fromScene,entity,bounds,compileDocument,createRelease};
