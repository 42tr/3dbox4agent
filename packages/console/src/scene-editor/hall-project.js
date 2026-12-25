'use strict';
// The authored GLB and its surveyed openings form one versioned kit. An
// arbitrary GLB can still be imported through the normal scene importer.
const Core=require('../../../scene-core/src/index');
const {randomUUID}=require('../../../scene-core/src/browser-crypto');
const GLB=require('../../../scene-core/src/glb-scene');
const Import=require('../../../scene-core/src/scene-import');
const Routes=require('../../../scene-core/src/training-routes');
const {activeDraft}=require('../../../world/src/drone-training/scene-course');
const {compileDraft,preset}=require('../../../world/src/drone-training/course');
const hall=require('../../../world/src/drone-training/hall.json');
const Route=require('./training-route');

const fileName='drone-training-hall.glb';
const title='室内无人机训练场';
const sourcePrefix='hall-lesson-';
// The original presets finish at the last frame. Editable routes also need
// a finish sphere. The two square routes end at the same frame and share it.
const destinations={
 'circle-gate-03':[54.6,6.95,44],
 'circle-gate-05':[54,7.65,32],
 'square-gate-08':[62,7.15,21.9],
};
const presetIds=['hall-basic-v1','hall-rings-v1','hall-squares-v1','hall-complete-v1'];
const isRoof=key=>/^(roof-|truss-|light-)/.test(key);
const isObstacle=key=>/^(floor|truss-\d+|(net|wall)-(left|right|back))$/.test(key);
function newScene(){return Core.createDocument('scene-'+randomUUID(),title,true)}
function findSource(doc){
 return Object.keys(doc.importSources??{}).find(id=>id.startsWith(sourcePrefix)&&doc.importSources[id].assetDigest===hall.source.assetSha256);
}

async function prepareKit(bytes,sourceId=sourcePrefix+randomUUID()){
 if(await Core.digest(bytes)!==hall.source.assetSha256)throw Error('模型与本教程的场馆不匹配。请重新下载场馆 GLB，或使用内置模型。');
 const empty=newScene(),analysis=await GLB.analyzeGLBScene(bytes,fileName);
 const plan=await Import.prepareSceneImport(empty,analysis,{sourceId,label:title});
 const {document:scene,issues}=Import.previewSceneImport(empty,plan);
 if(issues.length)throw Error(issues[0].message);
 const source=scene.importSources[sourceId],asset=scene.assets[analysis.hash];
 const sections=[[],[],[],[]],gates=new Map();
 for(const e of scene.entities){
  const key=e.importSource.key,gate=hall.gates.find(g=>g.id===key);
  if(gate){
   // The GLB bounds include the suspension rods. Calibrate once against the
   // unedited mesh, so moving a frame also moves its traversable opening.
   const offset=gate.center[1]-e.position[1]-e.size[1]/2;
   gates.set(key,{entityId:e.id,shape:gate.shape,clearance:gate.inner.map(n=>Number((n*2).toFixed(2))),centerOffset:[0,Number(offset.toFixed(5)),0],suspensionHeight:14.7});
   sections[gate.shape==='circle'?2:3].push(e);
  }else if(isRoof(key)){
   e.config.trainingRoof=true;
   sections[1].push(e);
  }else sections[0].push(e);
 }
 const courses=presetIds.map(id=>{
  const {name,sequence}=preset(id),last=sequence.at(-1);
  if(!destinations[last])throw Error('场馆路线缺少终点 '+last);
  const rows=sequence.map(key=>{
   if(!gates.has(key))throw Error('场馆模型缺少器材 '+key);
   return gates.get(key);
  });
  return {name,last,rows};
 });
 return {source,asset,sections,courses};
}

// Use live entities and references, including after undo, project reload or
// a route rename. A renamed route must not create a duplicate.
function progress(doc,kit){
 const ids=new Set(doc.entities.map(e=>e.id));
 const missing=kit.sections.findIndex(parts=>parts.some(e=>!ids.has(e.id)));
 const routes=kit.courses.map(({rows})=>Routes.routes(doc).find(t=>t.gates.length===rows.length&&
  rows.every(row=>t.gates.some(g=>g.entityId===row.entityId))));
 const step=missing!==-1?missing:!routes[0]?4:routes.every(Boolean)?6:5;
 return {step,routes};
}
function placeParts(doc,kit,step){
 const {source,asset}=kit;
 doc.importSources??={};
 const existing=doc.importSources[source.id];
 if(existing&&existing.assetDigest!==asset.digest)throw Error('场馆模型已更新。请撤销模型更新或退出教程。');
 doc.format=Core.HIERARCHY_FORMAT;
 doc.assets[asset.digest]??=Core.clone(asset);
 // Keep a single re-importable source. Only register nodes that the user
 // has actually installed. Never replace an already edited object.
 const record=doc.importSources[source.id]??={...source,nodes:{},layout:Core.clone(source.layout)};
 for(const part of kit.sections[step]){
  if(doc.entities.some(e=>e.id===part.id))continue;
  const key=part.importSource.key;
  const copy=Core.clone(part);
  if(doc.droneTraining&&isObstacle(key))copy.kind='obstacle';
  doc.entities.push(copy);
  record.nodes[key]=Core.clone(source.nodes[key]);
 }
}
function addCourse(doc,kit,index,installed){
 const {name:label,last,rows}=kit.courses[index];
 const names=Routes.routes(doc).map(Routes.routeName);
 let name=label,n=2;
 while(names.includes(name))name=label+' '+n++;
 const destination=destinations[last];
 if(!doc.droneTraining){
  Route.initialize(doc,true);
  Core.transformEntity(doc,doc.droneTraining.startEntityId,{position:[hall.spawn[0],.11,hall.spawn[2]]});
  Core.transformEntity(doc,doc.droneTraining.finishEntityId,{position:destination});
 }else{
  const shared=installed.find((t,i)=>t&&kit.courses[i].last===last);
  Routes.add(doc,false);
  doc.droneTraining.finishEntityId=shared?.finishEntityId??Route.anchor(doc,'训练终点 · '+name,destination);
 }
 Routes.rename(doc,name);
 doc.droneTraining.gates=Core.clone(rows);
 compileDraft(activeDraft(doc));
 return doc.droneTraining;
}
function advance(doc,kit){
 const {step,routes}=progress(doc,kit);
 if(step<4)placeParts(doc,kit,step);
 else if(step<6){
  for(const e of doc.entities){
   if(e.importSource?.sourceId===kit.source.id&&isObstacle(e.importSource.key)&&e.kind==='decoration')e.kind='obstacle';
  }
  const count=step===4?1:kit.courses.length;
  for(let i=0;i<count;i++)routes[i]??=addCourse(doc,kit,i,routes);
  Routes.activate(doc,routes[count-1].courseId);
 }
 Core.validateDocument(doc);
}
module.exports={fileName,title,newScene,findSource,prepareKit,progress,advance};
