'use strict';
const {rotation,transform,angle}=require('./scene-math');
// Reuse an index while reading one immutable editor/release snapshot.
function buildHierarchyIndex(document){
 const byId=new Map(document.entities.map(e=>[e.id,e])),children=new Map(),ancestorCache=new Map(),descendantCache=new Map();
 for(const e of document.entities)if(e.parentId){if(!children.has(e.parentId))children.set(e.parentId,[]);children.get(e.parentId).push(e.id)}
 function ancestors(id){if(ancestorCache.has(id))return ancestorCache.get(id);const out=[],seen=new Set([id]);let e=byId.get(id);while(e?.parentId){if(seen.has(e.parentId)||out.length>=128)throw Error('对象层级存在循环或过深');seen.add(e.parentId);e=byId.get(e.parentId);if(!e)throw Error('对象父级不存在');out.push(e)}ancestorCache.set(id,out);return out}
 function descendants(id){if(descendantCache.has(id))return descendantCache.get(id);const out=[],pending=[...(children.get(id)||[])],seen=new Set([id]);while(pending.length){const next=pending.pop();if(seen.has(next))throw Error('对象层级存在循环');seen.add(next);out.push(next);pending.push(...(children.get(next)||[]))}descendantCache.set(id,out);return out}
 function order(){const out=[],stack=document.entities.filter(e=>!e.parentId).reverse();while(stack.length){const entity=stack.pop();out.push(entity);for(const id of [...(children.get(entity.id)||[])].reverse())stack.push(byId.get(id))}return out}
 return {byId,ancestors,descendants,order,isHidden(id){return !!byId.get(id)?.hidden||ancestors(id).some(e=>e.hidden)},isLocked(id){return !!byId.get(id)?.locked||ancestors(id).some(e=>e.locked)},drivingAgent(id){const e=byId.get(id);return e?.kind==='agent'?e:ancestors(id).find(e=>e.kind==='agent')}};
}
const ancestors=(d,id)=>buildHierarchyIndex(d).ancestors(id);
const descendants=(d,id)=>buildHierarchyIndex(d).descendants(id);
const isHidden=(d,id)=>buildHierarchyIndex(d).isHidden(id);
const isLocked=(d,id)=>buildHierarchyIndex(d).isLocked(id);
const drivingAgent=(d,id)=>buildHierarchyIndex(d).drivingAgent(id);
function transformEntity(document,id,patch){
 const entity=document.entities.find(e=>e.id===id);if(!entity)throw Error('对象不存在');if(isLocked(document,id))throw Error('对象或父级已锁定');
 const next={position:patch.position??entity.position,rotation:patch.rotation??entity.rotation,size:patch.size??entity.size};
 if(next.position.length!==3||!next.position.every(Number.isFinite)||!next.size.every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(next.rotation))throw Error('对象变换无效');
 const childIds=descendants(document,id),ratios=next.size.map((n,i)=>n/entity.size[i]);if(childIds.length&&ratios.some(n=>Math.abs(n-ratios[0])>1e-6))throw Error('有子对象的组仅支持等比缩放，请使用整体缩放或先解除父级');
 if(childIds.some(child=>isLocked(document,child)))throw Error('组内有锁定对象，请先解锁后变换整组');
 const factor=ratios[0],delta=angle(next.rotation-entity.rotation),matrix=rotation(delta),updates=[];
 for(const child of document.entities.filter(e=>childIds.includes(e.id))){const p=transform(matrix,child.position.map((n,i)=>(n-entity.position[i])*factor));updates.push([child,{position:p.map((n,i)=>n+next.position[i]),rotation:angle(child.rotation+delta),size:child.size.map(n=>n*factor),randomSpawn:false}])}
 Object.assign(entity,next,{rotation:angle(next.rotation),randomSpawn:false});for(const [child,update]of updates)Object.assign(child,update);
 return document;
}
function duplicateEntities(document,ids,newId){
 const selected=new Set(ids),all=new Set(ids.flatMap(id=>[id,...descendants(document,id)])),mapping=new Map([...all].map(id=>[id,newId()]));
 const copies=document.entities.filter(e=>all.has(e.id)).map(e=>{const next=JSON.parse(JSON.stringify(e));next.id=mapping.get(e.id);next.name=(e.name+' 副本').slice(0,100);next.position[0]+=3;next.position[2]+=3;next.randomSpawn=false;delete next.importSource;if(next.parentId&&mapping.has(next.parentId))next.parentId=mapping.get(next.parentId);return next});
 document.entities.push(...copies);return [...selected].map(id=>mapping.get(id));
}
function deleteEntities(document,ids){
 require('./training-references').protectTrainingReferences(document,new Set(ids.flatMap(id=>[id,...descendants(document,id)])));
 const removed=new Set(ids.flatMap(id=>[id,...descendants(document,id)]));if([...removed].some(id=>isLocked(document,id)))throw Error('对象或父级已锁定，请先解锁后删除');const controls=document.world.taskFlow?.nodes.filter(n=>Array.isArray(n.conditions)&&n.conditions.some(c=>removed.has(c?.agentId)||removed.has(c?.targetEntityId)));
 if(controls?.length)throw Error('任务编排中的「'+controls.map(n=>n.name).join('、')+'」引用了该对象。请先修改触发条件。');
 const referenced=document.tasks.filter(t=>removed.has(t.targetEntityId));if(referenced.length)throw Error('对象被任务引用：'+referenced.map(t=>t.name).join('、')+'。请先调整任务目标。');
 if(document.world.constructionSites?.some(s=>removed.has(s.obstacleId)))throw Error('对象被建设配置引用，请先调整建设配置');
 document.entities=document.entities.filter(e=>!removed.has(e.id));return document;
}
module.exports={buildHierarchyIndex,ancestors,descendants,isHidden,isLocked,drivingAgent,transformEntity,duplicateEntities,deleteEntities};
