import * as THREE from 'three';
import Core from '../../../scene-core/src/index.js';
import heading from '../vehicle-heading.js';
import {assetBytes} from './storage';
import {createAssetLibrary} from './asset-visual.mjs';
import {createEntityModels} from './entity-models.js';

// Imported hierarchy is flattened in the document. A driver's visual assembly
// follows its World-owned group, including interpolation and observation scope.
export function createAuthoredPresentation(scene,renderer,onReady,readBytes=assetBytes){
 const root=new THREE.Group();root.name='User authored assets';scene.add(root);
 let release=null,hierarchy=null,generation=0,last=null,library=createAssetLibrary(readBytes),models=createEntityModels();
 const ready=new Map(),drivers=new Map(),driverByEntity=new Map(),sourceByRuntime=new Map(),visualsByEntity=new Map();
 const matches=world=>!!release&&world?.sceneId===release.world.id;
 function clear(){
  generation++;
  for(const item of ready.values())item.holder.removeFromParent();
  for(const item of drivers.values())item.root.removeFromParent();
  ready.clear();drivers.clear();driverByEntity.clear();sourceByRuntime.clear();visualsByEntity.clear();
  root.clear();root.visible=false;
  library.dispose();library=createAssetLibrary(readBytes);
  models.dispose();models=createEntityModels();
 }
 function setRelease(next){
  clear();release=next;hierarchy=next?Core.buildHierarchyIndex(next.document):null;const current=generation;
  renderer.domElement.dataset.sceneAssets=next?'loading':'none';
  if(!next)return;
  for(const e of next.document.entities){driverByEntity.set(e.id,hierarchy.drivingAgent(e.id));if(e.kind==='agent')for(const id of next.mapping[e.id]?.runtimeIds??[])sourceByRuntime.set(id,e)}
  for(const e of next.document.entities.filter(e=>e.assetId))for(const parent of [e,...hierarchy.ancestors(e.id)]){if(!visualsByEntity.has(parent.id))visualsByEntity.set(parent.id,[]);visualsByEntity.get(parent.id).push(e)}
  // A GLB assembly owns its entire visual, including a meshless driver.
  // Built-in child markers must never replace the model of their parent.
  const jobs=[];
  for(const entity of next.document.entities){
   if(!entity.assetId&&(next.document.droneTraining||visualsByEntity.has(entity.id)))continue;
   const model=entity.assetId?library.instantiate(entity):models.instantiate(entity);
   if(!model)continue;
   if(!entity.assetId)visualsByEntity.set(entity.id,[entity]);
   function attach(holder){
    if(current!==generation)return;
    root.add(holder);
    ready.set(entity.id,{holder,entity});
   }
   if(model.then)jobs.push(model.then(attach));
   else attach(model);
  }
  Promise.allSettled(jobs).then(results=>{if(current!==generation)return;renderer.domElement.dataset.sceneAssets=results.some(r=>r.status==='rejected')?'failed':'ready';if(last)update(...last);onReady()});
 }
 function visualsFor(entity){return visualsByEntity.get(entity.id)??[]}
 function completeVisual(entity){const parts=visualsFor(entity);return parts.length>0&&parts.every(e=>ready.has(e.id))}
 function update(world,agents,buildings,sensors=[],showSensors=true){
  last=[world,agents,buildings,sensors,showSensors];const active=matches(world);root.visible=active;const center=(world.worldSize??100)/2;
  for(const [id,item]of agents){const source=active&&sourceByRuntime.get(id);item.visual.visible=!(source&&completeVisual(source))}
  for(const sensor of sensors){
   const entity=active&&hierarchy.byId.get(sensor.userData.sensorId);
   sensor.visible=showSensors&&!(entity&&completeVisual(entity));
  }
  const liveObstacles=new Map(world.obstacles.map(o=>[o.id,o]));
  function geometry(entity){
   const source=[entity,...hierarchy.ancestors(entity.id)].find(e=>e.kind==='obstacle');if(!source)return {visible:true,dx:0,dy:0};
   const baseline=release.world.obstacles.find(o=>o.id===source.id),live=liveObstacles.get(source.id);
   if(!baseline||!live||['w','h','height'].some(k=>Math.abs(baseline[k]-live[k])>1e-7))return {visible:false,dx:0,dy:0};
   return {visible:true,dx:live.x-baseline.x,dy:live.y-baseline.y};
  }
  for(const building of buildings){const source=active&&release.document.entities.find(e=>e.id===building.userData.obstacleId);if(source&&completeVisual(source)&&geometry(source).visible)building.visible=false}
  const construction=new Map(world.construction?.sites?.map(site=>[site.obstacleId,site.state])??[]);
  for(const {holder,entity}of ready.values()){
   holder.visible=active&&!hierarchy.isHidden(entity.id)&&(showSensors||entity.kind!=='sensor');if(!active)continue;
   const pose=geometry(entity);if(!pose.visible)holder.visible=false;
   if([entity,...hierarchy.ancestors(entity.id)].some(e=>construction.has(e.id)&&construction.get(e.id)!=='built'))holder.visible=false;
   const driver=driverByEntity.get(entity.id);
   if(driver){
    const runtimeId=release.mapping[driver.id]?.runtimeIds[0],item=agents.get(runtimeId),agent=world.agents.find(a=>a.id===runtimeId);
    if(!item||!agent){holder.visible=false;continue}
    let assembly=drivers.get(driver.id);if(!assembly){assembly={root:new THREE.Group(),previous:null,tick:-1,yaw:driver.rotation};drivers.set(driver.id,assembly)}
    if(assembly.root.parent!==item.group)item.group.add(assembly.root);
    const yaw=heading.yaw(agent,world.tick===assembly.tick+1?assembly.previous:null,world.tick===0?(agent.initialHeading??driver.rotation):assembly.yaw);assembly.yaw=yaw;assembly.tick=world.tick;assembly.previous={id:agent.id,x:agent.x,y:agent.y};
    assembly.root.position.set(0,driver.position[1],0);assembly.root.rotation.y=yaw-item.group.rotation.y;
    if(holder.parent!==assembly.root)assembly.root.add(holder);
    const dx=entity.position[0]-driver.position[0],dz=entity.position[2]-driver.position[2],c=Math.cos(driver.rotation),s=Math.sin(driver.rotation);
    holder.position.set(dx*c-dz*s,entity.position[1]-driver.position[1],dx*s+dz*c);holder.rotation.y=entity.rotation-driver.rotation;
   }else{
    if(holder.parent!==root)root.add(holder);holder.position.set(entity.position[0]+pose.dx-center,entity.position[1],entity.position[2]+pose.dy-center);holder.rotation.y=entity.rotation;
   }
  }
  for(const assembly of drivers.values())assembly.root.visible=active;
 }
 return {setRelease,update,matches,documentFor:world=>matches(world)?release.document:null};
}
