'use strict';

const C=require('./index'),M=require('./scene-math');
const FORMAT='3dbox-object-template-v1';
const config=e=>{const value=C.clone(e.config??{});delete value.count;delete value.spawns;return C.canonical(value)};
function documentFor(template){return {...C.createDocument('template-check','模板',true),format:C.HIERARCHY_FORMAT,assets:template.assets,entities:template.entities,tasks:template.tasks}}
function validateTemplate(input){
 C.validateData(input);
 if(new TextEncoder().encode(JSON.stringify(input)).length>2*1024*1024)throw Error('对象模板文本超过 2 MiB');
 if(!input||input.format!==FORMAT||typeof input.name!=='string'||!input.name.trim()||input.name.length>100||!Array.isArray(input.entities)||!input.entities.length||!Array.isArray(input.tasks)||!input.assets)throw Error('对象模板格式或名称无效');
 const t=C.clone(input),d=C.validateDocument(documentFor(t)),ids=new Set(d.entities.map(e=>e.id)),tasks=new Map(),roles=new Map(),used=new Set();
 for(const e of d.entities){if(e.importSource||e.templateSource||e.randomSpawn===true)throw Error('模板不能携带活动导入来源或随机出生');if(e.assetId)used.add(e.assetId);if(e.kind==='agent'){const role=e.config?.role;if(!C.token(role))throw Error('模板设备缺少合法类型');const spec=JSON.stringify(config(e));if(roles.has(role)&&roles.get(role)!==spec)throw Error('模板中同一设备类型的参数必须一致');roles.set(role,spec)}}
 if(Object.keys(d.assets).some(hash=>!used.has(hash)))throw Error('模板包含未使用的模型资源');
 for(const task of t.tasks){if(tasks.has(task.id)||!ids.has(task.targetEntityId)||!Array.isArray(task.dependsOn))throw Error('模板任务必须绑定内部对象且 ID 唯一');tasks.set(task.id,task)}
 const done=new Set(),visiting=new Set();function visit(id){if(done.has(id))return;if(visiting.has(id))throw Error('模板任务依赖存在循环');const task=tasks.get(id);if(!task)throw Error('模板任务依赖模板以外的任务');visiting.add(id);for(const dependency of task.dependsOn){if(!tasks.has(dependency))throw Error('任务“'+task.name+'”依赖模板以外的任务。请一并选择依赖任务的目标对象，或取消“包含关联任务”。');visit(dependency)}visiting.delete(id);done.add(id)}for(const id of tasks.keys())visit(id);
 return t;
}
function extent(entities){const physical=entities.filter(e=>e.kind!=='group'),items=physical.length?physical:entities;const bounds=M.emptyBounds();for(const e of items){const b=C.bounds(e);M.include(bounds,[b.x,e.position[1],b.y]);M.include(bounds,[b.x+b.w,e.position[1]+e.size[1],b.y+b.h])}return bounds}
/** @param {any} document @param {string[]} selected @param {{name?:string,includeTasks?:boolean}} options */
async function createTemplate(document,selected,{name,includeTasks=false}={}){
 C.validateDocument(document);const index=C.buildHierarchyIndex(document),all=new Set();for(const id of selected){if(!index.byId.has(id))throw Error('所选对象已不存在');all.add(id);for(const child of index.descendants(id))all.add(child)}if(!all.size)throw Error('请先选择要保存的对象或对象组');
 if(document.world.constructionSites?.some(site=>all.has(site.obstacleId)))throw Error('所选对象被建设配置引用，当前对象模板不包含世界建设配置');
 const entities=document.entities.filter(e=>all.has(e.id)).map(e=>{const next=C.clone(e);delete next.importSource;delete next.templateSource;next.randomSpawn=false;if(!all.has(next.parentId)){delete next.parentId;if(index.isHidden(e.id))next.hidden=true;if(index.isLocked(e.id))next.locked=true}return next}),bounds=extent(entities),pivot=[(bounds.min[0]+bounds.max[0])/2,bounds.min[1],(bounds.min[2]+bounds.max[2])/2];
 for(const e of entities)e.position=e.position.map((v,i)=>v-pivot[i]);
 const assets={};for(const e of entities)if(e.assetId)assets[e.assetId]=C.clone(document.assets[e.assetId]);
 const tasks=includeTasks?document.tasks.filter(t=>all.has(t.targetEntityId)).map(t=>{const next=C.clone(t);delete next.target;return next}):[];
 if(document.world.taskFlow?.links.some(l=>tasks.some(t=>l.from===t.id||l.to===t.id)))throw Error('所选任务关联了流程控制节点，请导出完整场景工程以保留编排，或取消包含任务。');
 const template=validateTemplate({format:FORMAT,name:(name??entities[0].name).trim(),assets,entities,tasks});return {id:await C.digest(template),template};
}
async function templateRecord(template){const value=validateTemplate(template);return {id:await C.digest(value),template:value}}
async function instantiateTemplate(document,input,{position=[50,0,50],rotation=0,scale=1,newId}={}){
 C.validateDocument(document);const {id:version,template}=await templateRecord(input);
 if(!Array.isArray(position)||position.length!==3||!position.every(Number.isFinite)||!Number.isFinite(rotation)||!Number.isFinite(scale)||scale<=0||scale>1000||typeof newId!=='function')throw Error('模板放置参数无效');
 const next=C.clone(document),occupied=new Set([...next.entities,...next.tasks].map(e=>e.id)),fresh=()=>{const id=newId();if(!C.token(id)||occupied.has(id))throw Error('模板实例 ID 无效或已占用');occupied.add(id);return id},instanceId=fresh(),entityMap=new Map(template.entities.map(e=>[e.id,fresh()])),taskMap=new Map(template.tasks.map(t=>[t.id,fresh()])),roleMap=new Map(),takenRoles=new Set(next.entities.filter(e=>e.kind==='agent').map(e=>e.config?.role));
 for(const entity of template.entities.filter(e=>e.kind==='agent')){const role=entity.config.role;if(roleMap.has(role))continue;const collision=next.entities.some(e=>e.kind==='agent'&&e.config?.role===role&&JSON.stringify(config(e))!==JSON.stringify(config(entity)));let resolved=role;if(collision){let n=1;do{resolved=role.slice(0,48)+'-i-'+n++}while(takenRoles.has(resolved)||template.entities.some(e=>e.config?.role===resolved))}takenRoles.add(resolved);roleMap.set(role,resolved)}
 const matrix=M.rotation(rotation),bounds=extent(template.entities),size=bounds.max.map((v,i)=>Math.max(.1,(v-bounds.min[i])*scale));
 next.entities.push({...C.entity(instanceId,'group',template.name,position.slice(),size),rotation:M.angle(rotation),templateSource:{digest:version}});
 for(const source of template.entities){const entity=C.clone(source),point=M.transform(matrix,entity.position.map(v=>v*scale));entity.id=entityMap.get(source.id);entity.parentId=source.parentId?entityMap.get(source.parentId):instanceId;entity.position=point.map((v,i)=>v+position[i]);entity.rotation=M.angle(source.rotation+rotation);entity.size=source.size.map(v=>v*scale);entity.randomSpawn=false;if(entity.kind==='agent')entity.config.role=roleMap.get(source.config.role);next.entities.push(entity)}
 for(const source of template.tasks){const task=C.clone(source);task.id=taskMap.get(source.id);task.targetEntityId=entityMap.get(source.targetEntityId);task.dependsOn=source.dependsOn.map(id=>taskMap.get(id));if(roleMap.has(task.role))task.role=roleMap.get(task.role);next.tasks.push(task)}
 for(const [hash,asset]of Object.entries(template.assets))next.assets[hash]??=C.clone(asset);next.format=C.HIERARCHY_FORMAT;C.validateDocument(next);return {document:next,instanceId,entityIds:[...entityMap.values()],taskIds:[...taskMap.values()],version};
}
module.exports={FORMAT,validateTemplate,createTemplate,templateRecord,instantiateTemplate,extent};
