'use strict';
// Reconstruct an older exported hall project to test import and editing.
const Core=require('../../packages/scene-core/src/index');
const SceneGLB=require('../../packages/scene-core/src/glb-scene');
const SceneImport=require('../../packages/scene-core/src/scene-import');
const {randomUUID}=require('node:crypto');
const {activeDraft}=require('../../packages/world/src/drone-training/scene-course');
const {compileDraft}=require('../../packages/world/src/drone-training/course');
const hall=require('../../packages/world/src/drone-training/hall.json');
const {initialize}=require('../../packages/console/src/scene-editor/training-route');
async function threeRings(bytes){
 if(await Core.digest(bytes)!==hall.source.assetSha256)throw Error('场馆模型与课程版本不匹配');
 const empty=Core.createDocument('scene-'+randomUUID(),'室内三环 · 副本',true);
 const analysis=await SceneGLB.analyzeGLBScene(bytes,'hall.glb');
 const plan=await SceneImport.prepareSceneImport(empty,analysis,{sourceId:'training-'+randomUUID()});
 const {document:d,issues}=SceneImport.previewSceneImport(empty,plan,{},plan.layout);
 if(issues.length)throw Error(issues[0].message);
 const nodes=new Map(d.entities.map(e=>[e.importSource.key,e]));
 for(const [key,e] of nodes){
  if(key.startsWith('roof-')||hall.gates.some(g=>g.id===key&&!hall.sequence.includes(key)))e.hidden=true;
  if(/^(floor|truss-\d+|(net|wall)-(left|right|back))$/.test(key))e.kind='obstacle';
  if(key.startsWith('truss-')||key.startsWith('light-'))e.config.trainingRoof=true;
 }
 initialize(d,true);
 const t=d.droneTraining;
 Core.transformEntity(d,t.startEntityId,{position:[50,.11,75]});
 Core.transformEntity(d,t.finishEntityId,{position:[54.6,6.95,40]});
 t.gates=hall.sequence.map(id=>{
  const g=hall.gates.find(row=>row.id===id),e=nodes.get(id);
  if(!e)throw Error('场馆缺少器材 '+id);
  // The hanging support is part of the GLB node, but not the aperture.
  const dy=g.center[1]-e.position[1]-e.size[1]/2;
  return {entityId:e.id,shape:g.shape,clearance:g.inner.map(n=>Number((2*n).toFixed(2))),centerOffset:[0,Number(dy.toFixed(5)),0]};
 });
 compileDraft(activeDraft(d));
 return d;
}

module.exports={threeRings};
