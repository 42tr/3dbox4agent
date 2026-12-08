'use strict';

const C=require('./index');
const KINDS=['group','decoration','obstacle','agent','warehouse','site','sensor','risk','terrain','waypoint'];
const FIELDS=['name','position','rotation','size','parentId','appearance'];
const FIELD_NAMES={name:'名称',position:'位置',rotation:'朝向',size:'尺寸',parentId:'父级',appearance:'模型'};
function same(a,b){
 if(typeof a==='number'&&typeof b==='number')return Math.abs(a-b)<=1e-7*Math.max(1,Math.abs(a),Math.abs(b));
 if(Array.isArray(a)&&Array.isArray(b))return a.length===b.length&&a.every((v,i)=>same(v,b[i]));
 return JSON.stringify(C.canonical(a))===JSON.stringify(C.canonical(b));
}
function fields(entity){return {name:entity.name,position:entity.position,rotation:entity.rotation,size:entity.size,...(entity.parentId?{parentId:entity.parentId}:{}),...(entity.assetId?{appearance:{assetId:entity.assetId,...(entity.visual?{visual:entity.visual}:{})}}:{})}}
function assignField(entity,key,value){if(key==='appearance'){delete entity.assetId;delete entity.visual;if(value)Object.assign(entity,C.clone(value))}else if(value===undefined)delete entity[key];else entity[key]=C.clone(value)}
function defaultConfig(kind){
 if(kind==='agent')return {role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'};
 if(kind==='sensor')return {range:30,interval:10};if(kind==='terrain')return {speedFactor:.7,energyFactor:1.2};return {};
}
function centeredLayout(analysis,worldSize){return {scale:1,offset:[worldSize/2-(analysis.bounds.min[0]+analysis.bounds.max[0])/2,-analysis.bounds.min[1],worldSize/2-(analysis.bounds.min[2]+analysis.bounds.max[2])/2]}}
async function prepareSceneImport(document,analysis,{sourceId,label}={}){
 C.validateDocument(document);if(!C.token(sourceId))throw Error('导入来源标识无效');const source=document.importSources?.[sourceId];if(source&&source.format!=='3dbox-glb-source-v1')throw Error('不支持的导入来源记录');
 const rows=await Promise.all(analysis.nodes.map(async node=>{const baseline=source?.nodes?.[node.key];return {...node,entityId:baseline?.entityId??'imp-'+(await C.digest(sourceId+':'+node.key)).slice(0,40),baseline:baseline??null}}));
 return {format:'3dbox-scene-import-plan-v1',sourceId,label:label??source?.label??analysis.name,analysis,rows,source:C.clone(source??null),baseDocumentJSON:JSON.stringify(C.canonical(document)),layout:source?.layout??centeredLayout(analysis,document.world.worldSize)};
}
function previewSceneImport(document,plan,choices={},layout=plan.layout){
 const issues=[],changes=[];const fail=message=>issues.push({severity:'error',message});
 if(JSON.stringify(C.canonical(document))!==plan.baseDocumentJSON){fail('预览期间工程已变化，请取消后重新生成导入预览');return {document,issues,changes}}
 if(!layout||!Number.isFinite(layout.scale)||layout.scale<=0||layout.scale>1000||!Array.isArray(layout.offset)||layout.offset.length!==3||!layout.offset.every(Number.isFinite)){fail('导入缩放和放置坐标无效');return {document,issues,changes}}
 const next=C.clone(document);next.format=C.HIERARCHY_FORMAT;const byId=new Map(next.entities.map(e=>[e.id,e])),sourceNodes=C.clone(plan.source?.nodes??{}),rowsByIndex=new Map(plan.rows.map(row=>[row.nodeIndex,row]));
 const included=row=>choices[row.key]?.include??!(row.baseline&&!byId.has(row.entityId));
 const parentFor=row=>{let parent=rowsByIndex.get(row.parentIndex);while(parent&&!included(parent))parent=rowsByIndex.get(parent.parentIndex);return parent?.entityId};
 const asset={digest:plan.analysis.hash,name:plan.analysis.name,metadata:plan.analysis.metadata};next.assets[asset.digest]=asset;
 for(const row of plan.rows){
  const choice=choices[row.key]??{},existing=byId.get(row.entityId),includedRow=included(row),baseline=row.baseline?.baseline;
  if(!includedRow){if(sourceNodes[row.key]){sourceNodes[row.key].path=row.path;sourceNodes[row.key].nodeIndex=row.nodeIndex;delete sourceNodes[row.key].missing}changes.push({key:row.key,entityId:row.entityId,name:row.name,depth:row.depth,status:row.baseline&&!existing?'本地已删除':'跳过',conflicts:[],fields:[],included:false,hasGeometry:row.hasGeometry,kind:choice.kind??existing?.kind??row.meta.kind??(row.hasGeometry?'decoration':'group'),identity:row.identity});continue}
  const kind=choice.kind??existing?.kind??row.meta.kind??(row.hasGeometry?'decoration':'group');if(!KINDS.includes(kind)){fail('不支持的节点类型：'+row.name);continue}
  const pose=row.hasGeometry?row.ownPose:row.boundsPose,position=kind==='group'&&!row.hasGeometry?row.origin:pose.position;
  const candidate={id:row.entityId,name:row.name.slice(0,100),kind,position:position.map((n,i)=>n*layout.scale+layout.offset[i]),rotation:pose.rotation,size:pose.size.map(n=>n*layout.scale),config:{...defaultConfig(kind),...C.clone(row.meta.config??{})},randomSpawn:false,importSource:{sourceId:plan.sourceId,key:row.key}};
  const parentId=parentFor(row);if(parentId)candidate.parentId=parentId;
  if(row.hasGeometry){candidate.assetId=asset.digest;candidate.visual={nodeIndex:row.nodeIndex,matrix:row.ownPose.normal}}
  const incoming=fields(candidate),conflicts=[],changed=[];let result;
  if(existing){
   if(existing.importSource?.sourceId!==plan.sourceId||existing.importSource?.key!==row.key){fail('节点 ID 与已有对象冲突：'+row.name);continue}
   result=C.clone(existing);
   const poseKeys=['position','rotation','size'],pickPose=record=>record?Object.fromEntries(poseKeys.map(key=>[key,record[key]])):undefined,localFields=fields(existing),freshPose=pickPose(incoming),basePose=pickPose(baseline),localPose=pickPose(localFields);
   if(!same(freshPose,basePose)){
    const poseConflict=!same(localPose,basePose)&&!same(localPose,freshPose);
    if(poseConflict)conflicts.push(...poseKeys.filter(key=>!same(localFields[key],incoming[key])));
    if(!poseConflict||choice.resolve==='source')for(const key of poseKeys)if(!same(localFields[key],incoming[key])){assignField(result,key,incoming[key]);changed.push(key)}
   }
   for(const key of FIELDS.filter(key=>!poseKeys.includes(key))){const fresh=incoming[key],before=baseline?.[key],local=fields(existing)[key];if(same(fresh,before))continue;if(!same(local,before)&&!same(local,fresh)){conflicts.push(key);if(choice.resolve!=='source')continue}if(!same(local,fresh)){assignField(result,key,fresh);changed.push(key)}}
   if(choice.kind!==undefined&&choice.kind!==existing.kind){result.kind=kind;if(kind==='agent'&&!result.config?.role)result.config={...defaultConfig(kind),...result.config};changed.push('kind')}
   if(choice.sourceConfig){result.kind=kind;result.config=C.clone(candidate.config);changed.push('config')}
   if(changed.some(key=>['position','rotation','size'].includes(key)))result.randomSpawn=false;
   Object.assign(existing,result);
  }else{result=candidate;next.entities.push(result);byId.set(result.id,result);changed.push(...FIELDS)}
  sourceNodes[row.key]={entityId:row.entityId,identity:row.identity,nodeIndex:row.nodeIndex,path:row.path,baseline:incoming};
  changes.push({key:row.key,entityId:row.entityId,name:row.name,depth:row.depth,status:!existing?'新增':conflicts.length?'存在冲突':changed.length?'更新':'无变化',conflicts:conflicts.map(k=>FIELD_NAMES[k]),fields:changed.map(k=>FIELD_NAMES[k]??k),included:true,kind,hasGeometry:row.hasGeometry,identity:row.identity});
 }
 const present=new Set(plan.rows.map(row=>row.key)),deletions=new Set();
 for(const [key,entry]of Object.entries(plan.source?.nodes??{})){
  if(present.has(key))continue;const existing=byId.get(entry.entityId);if(!existing){delete sourceNodes[key];continue}
  if(sourceNodes[key])sourceNodes[key].missing=true;const remove=choices[key]?.remove===true;if(remove)deletions.add(existing.id);
  changes.push({key,entityId:existing.id,name:existing.name,depth:0,status:'源已移除',conflicts:[],fields:[],included:!remove,removed:true,kind:existing.kind,identity:entry.identity});
 }
 if(deletions.size){
  try{require('./training-references').protectTrainingReferences(next,deletions)}catch(e){fail(e.message)}
  for(const t of next.tasks)if(deletions.has(t.targetEntityId))fail('不能删除“'+(byId.get(t.targetEntityId)?.name??'对象')+'”：任务“'+t.name+'”仍在引用它');
  for(const e of next.entities)if(!deletions.has(e.id)&&deletions.has(e.parentId))fail('不能删除父级：对象“'+e.name+'”仍属于该组');
  if(next.world.constructionSites?.some(site=>deletions.has(site.obstacleId)))fail('待删除对象仍被建设配置引用');
  if(!issues.length){next.entities=next.entities.filter(e=>!deletions.has(e.id));for(const [key,entry]of Object.entries(sourceNodes))if(deletions.has(entry.entityId))delete sourceNodes[key]}
 }
 next.importSources??={};next.importSources[plan.sourceId]={format:'3dbox-glb-source-v1',id:plan.sourceId,label:plan.label,assetDigest:asset.digest,version:(plan.source?.version??0)+1,layout:C.clone(layout),nodes:sourceNodes};
 try{C.validateDocument(next)}catch(e){fail(e.message)}
 return {document:next,issues,changes,sourceId:plan.sourceId};
}
function exportSceneMap(document,sourceId){
 const source=document.importSources?.[sourceId];if(!source)throw Error('导入来源不存在');const ids=new Map(document.entities.map(e=>[e.id,e]));const paths=new Set();
 const nodes=Object.entries(source.nodes).filter(([,entry])=>!entry.missing&&ids.has(entry.entityId)).map(([key,entry])=>{const path=JSON.stringify(entry.path);if(paths.has(path))throw Error('节点路径重名，请先在 Blender 中设置唯一节点名称或 threebox.entityId');paths.add(path);const entity=ids.get(entry.entityId);return {path:entry.path,entityId:key,kind:entity.kind,config:C.clone(entity.config??{})}});
 return {format:'3dbox-scene-map-v1',sourceId,label:source.label,nodes};
}
module.exports={prepareSceneImport,previewSceneImport,exportSceneMap,centeredLayout,defaultConfig};
