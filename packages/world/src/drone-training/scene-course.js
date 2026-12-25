'use strict';
const Core=require('../../../scene-core/src/index');
const {sha256HexSync}=require('../../../scene-core/src/browser-crypto');
const G=require('./geometry');
const Frames=require('../../../scene-core/src/training-gates');
const {validateOptions}=require('../../../scene-core/src/training-options');
const hash=value=>sha256HexSync(new TextEncoder().encode(JSON.stringify(Core.canonical(value))));
const center=e=>[e.position[0],e.position[1]+e.size[1]/2,e.position[2]];
const refs=d=>[d.droneTraining?.startEntityId,d.droneTraining?.finishEntityId,...(d.droneTraining?.gates||[]).map(g=>g.entityId)].filter(Boolean);
function draftFromScene(document,id){
 const route=document.droneTraining?.routeName;
 const name=route?document.name.slice(0,77-route.length)+' · '+route:document.name.slice(0,80);
 return {format:'3dbox-drone-course-draft-v2',id:id||document.droneTraining?.courseId,name,scene:Core.clone(document)};
}
// Keep alternate routes in the project bundle only. A published course is one fixed route.
function activeDraft(document){
 const draft=draftFromScene(document);
 delete draft.scene.trainingRoutes;
 return draft;
}
// Shared by the course compiler and the editor, including off-centre GLB anchors.
function gatePose(e,row){
 const a=e.rotation,offset=row.centerOffset||[0,0,0],origin=center(e);
 return {center:[origin[0]+offset[0]*Math.cos(a)+offset[2]*Math.sin(a),origin[1]+offset[1],origin[2]-offset[0]*Math.sin(a)+offset[2]*Math.cos(a)],normal:[-Math.sin(a),0,-Math.cos(a)]};
}
function compileSceneDraft(draft,version,validateCourse){
 const fail=(message,entityId)=>{throw Object.assign(Error(message),{entityId})};
 if(!draft||draft.format!=='3dbox-drone-course-draft-v2'||Object.keys(draft).some(k=>!['format','id','name','scene'].includes(k))||!/^custom-[a-f0-9-]{32,40}$/.test(draft.id||'')||typeof draft.name!=='string'||!draft.name.trim()||draft.name.length>80)fail('场景训练课程格式或名称无效');
 if(new TextEncoder().encode(JSON.stringify(draft)).length>512*1024)fail('训练工程配置超过 512 KiB，请精简对象或导入来源映射');
 const scene=Core.validateDocument(draft.scene),t=scene.droneTraining,h=Core.buildHierarchyIndex(scene);
 const num=(n,a,b)=>typeof n==='number'&&Number.isFinite(n)&&n>=a&&n<=b;
 if(!t||t.format!=='3dbox-scene-training-v1'||!num(t.ceiling,2,100)||!num(t.timeLimitSeconds,10,240)||!num(t.countdownSeconds,0,10)||!num(t.takeoffHeight,.5,10))fail('请配置训练边界高度、起飞高度与时限');
 if(!t.drone||!num(t.drone.radius,.1,.6)||!num(t.drone.maxSpeed,.5,10)||!num(t.drone.maxAcceleration,1,20)||!num(t.drone.maxYawRate,.2,4))fail('飞行参数超出支持范围');
 if(!Array.isArray(t.gates)||!t.gates.length||t.gates.length>64||new Set(refs(scene)).size!==t.gates.length+2)fail('请选择不同的起点、终点与 1–64 个路线器材');
 const get=id=>{const e=h.byId.get(id);if(!e||h.isHidden(id)||h.drivingAgent(id))fail('训练引用须为可见的静态对象：'+(e?.name||id||'未选择'),id);return e};
 const start=get(t.startEntityId),finishEntity=get(t.finishEntityId),radius=t.drone.radius;
 if(!num(t.finishRadius,.5,5)||t.finishRadius<=radius+.1)fail('终点半径须大于机体半径至少 0.1 m',finishEntity.id);
 const gates=t.gates.map(row=>{
  const e=get(row.entityId);
  if(!Frames.validShape(row.shape)||!Array.isArray(row.clearance)||row.clearance.length!==2||row.clearance.some(x=>!num(x,.8,6))||row.shape!=='square'&&row.clearance[0]!==row.clearance[1]||Math.min(...row.clearance)<=2*(radius+.1))fail(e.name+'：开口须为 0.8–6 m，且比机体直径至少大 0.2 m',e.id);
  const id='gate-'+hash(e.id).slice(0,24);
  const gate={id,entityId:id,sourceEntityId:e.id,name:e.name.slice(0,80),shape:row.shape,...gatePose(e,row),inner:row.clearance.map(x=>x/2),band:.12,thickness:.12};
  if(row.suspensionHeight!==undefined){
   const top=gate.center[1]+Frames.frameExtent(gate)[1];
   if(!num(row.suspensionHeight,top+.01,t.ceiling-.09))fail(e.name+'：吊点须高于边框并在限高下方预留 0.09 m',e.id);
   gate.suspensionHeight=row.suspensionHeight;
  }
  return gate;
 });
 // Anchors use editor world poses. Parent edits already propagate to descendants.
 // The rectangular proxy encloses the node, including baked tilt/shear in its visual matrix.
 const replaced=new Set(t.gates.flatMap(g=>[g.entityId,...h.descendants(g.entityId)]));
 const boxes=scene.entities.filter(e=>e.kind==='obstacle'&&!replaced.has(e.id)&&!h.isHidden(e.id)).map((e,i)=>{
  if(h.drivingAgent(e.id))fail('训练障碍不能属于移动设备：'+e.name);
  const a=e.rotation;return {id:'scene-box-'+i,sourceEntityId:e.id,center:center(e),half:e.size.map(n=>n/2),axes:[[Math.cos(a),0,-Math.sin(a)],[0,1,0],[Math.sin(a),0,Math.cos(a)]],layer:'structure'};
 });
 if(boxes.length>600)fail('训练障碍最多 600 个');
 const hall={min:[0,0,0],max:[scene.world.worldSize,t.ceiling,scene.world.worldSize]};
 const finish={entityId:finishEntity.id,center:center(finishEntity),radius:t.finishRadius};
 for(const g of gates){const [w,h]=Frames.frameExtent(g),a=Math.atan2(g.normal[0],-g.normal[2]),extent=[Math.abs(Math.cos(a))*w+Math.abs(Math.sin(a))*g.thickness/2,h,Math.abs(Math.sin(a))*w+Math.abs(Math.cos(a))*g.thickness/2];if(g.center.some((n,i)=>n-extent[i]<=hall.min[i]||n+extent[i]>=hall.max[i]))fail(g.name+'：边框须位于训练边界内',g.sourceEntityId)}
 if(finish.center.some((n,i)=>n-finish.radius<=hall.min[i]||n+finish.radius>=hall.max[i]))fail('终点球须完全位于训练边界内',finishEntity.id);
 if(gates.some(g=>G.length(G.sub(g.center,finish.center))<finish.radius+radius+1))fail('终点须与器材中心留出足够距离',finishEntity.id);
 const course={format:'3dbox-drone-course-v1',id:draft.id,name:draft.name.trim(),version,source:{asset:'scene-document-v1',assetSha256:hash(scene),coordinates:'east-up-south',sceneId:scene.id},hall,drone:Core.clone(t.drone),spawn:[start.position[0],start.position[1]+radius+.02,start.position[2]],spawnYaw:-Math.atan2(Math.sin(start.rotation),Math.cos(start.rotation)),takeoffHeight:t.takeoffHeight,timeLimitSeconds:t.timeLimitSeconds,countdownSeconds:t.countdownSeconds,boxes,gates,sequence:gates.map(g=>g.id),finish,layout:'scene-project-v1',baselinePolicy:'waypoints-v2',sceneDocument:scene,...validateOptions(t),editableDraft:Core.clone(draft)};
 for(let i=0;i<gates.length;i++)for(let j=0;j<i;j++)if(G.length(G.sub(gates[i].center,gates[j].center))<1)fail('器材中心之间至少需要间隔 1 m',gates[i].sourceEntityId);
 let result;try{result=validateCourse(course)}catch(e){if(/spawn|takeoff/.test(e.message))fail('起点或起飞通道被遮挡，请调整起点或起飞高度',start.id);throw e}
 const geometry=G.compileGeometry(result);
 if(G.sweep(finish.center,finish.center,finish.radius,geometry))fail('终点球与障碍重叠，请调整位置或半径',finishEntity.id);
 for(const g of gates){if(G.sweep(G.add(g.center,G.mul(g.normal,-1.2)),G.add(g.center,G.mul(g.normal,1.2)),radius+.02,geometry))fail(g.name+'：开口或前后通道被遮挡，请调整器材或障碍',g.sourceEntityId)}
 return result;
}
module.exports={activeDraft,draftFromScene,compileSceneDraft,gatePose,refs};
