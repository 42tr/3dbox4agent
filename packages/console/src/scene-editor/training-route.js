'use strict';
const {shapes,validShape}=require('../../../scene-core/src/training-gates');
const Core=require('../../../scene-core/src/index');
const {randomUUID}=require('../../../scene-core/src/browser-crypto');
const {gatePose,activeDraft}=require('../../../world/src/drone-training/scene-course');
const {compileDraft}=require('../../../world/src/drone-training/course');
const G=require('../../../world/src/drone-training/geometry');
const hall=require('../../../world/src/drone-training/hall.json');
const uid=()=>'training-'+randomUUID();

function anchor(d,name,position){
 const id=uid();
 d.entities.push(Core.entity(id,'waypoint',name,position,[.1,.1,.1]));
 return id;
}
function initialize(d,blank=false){
 if(d.droneTraining)return;
 const c=d.world.worldSize/2;
 d.droneTraining={
  format:'3dbox-scene-training-v1',courseId:'custom-'+randomUUID(),
  startEntityId:anchor(d,'训练起点',[c,0,c+20]),
  finishEntityId:anchor(d,'训练终点',[c,2.45,blank?c-12:c-3]),
  gates:[],ceiling:15,finishRadius:1,drone:Core.clone(hall.drone),
  takeoffHeight:2.5,timeLimitSeconds:180,countdownSeconds:3
 };
 if(!blank)place(d,'circle',[c,2.5,c+5]);
}
function blankScene(){
 const d=Core.createDocument('scene-'+randomUUID(),'我的飞行场景',true);
 initialize(d,true);
 return d;
}
function placement(d,shape,point){
 const t=d.droneTraining,last=t.gates.at(-1);
 const source=d.entities.find(e=>e.id===(last?.entityId||t.startEntityId));
 const prev=source&&last?gatePose(source,last).center:source?.position;
 const y=last&&prev?prev[1]:t.takeoffHeight;
 const [x,,z]=point,dx=prev?prev[0]-x:0,dz=prev?prev[2]-z:0;
 const rotation=Math.hypot(dx,dz)<.001?(source?.rotation||0):Math.atan2(dx,dz);
 const [w,h]=last?.clearance||[2.4,2.4];
 return {shape,center:[x,y,z],rotation,clearance:[w,shape==='square'?h:w]};
}
function place(d,shape,point){
 const t=d.droneTraining;
 if(!t||(!validShape(shape)&&!['obstacle','start','finish'].includes(shape)))throw Error('请选择训练器材');
 const [x,,z]=point;
 if(![x,z].every(n=>Number.isFinite(n)&&n>=0&&n<=d.world.worldSize))throw Error('请在场景范围内放置');
 if(shape==='start'||shape==='finish'){
  const id=t[shape+'EntityId'],e=d.entities.find(v=>v.id===id);
  if(!e)throw Error('请先选择起点与终点对象');
  Core.transformEntity(d,id,{position:[x,e.position[1],z]});
  return id;
 }
 if(shape==='obstacle'){
  const id=uid();
  d.entities.push(Core.entity(id,'obstacle','训练障碍',[x,0,z],[3,4,1]));
  return id;
 }
 if(t.gates.length>=64)throw Error('最多可放置 64 件器材');
 const {center,rotation,clearance}=placement(d,shape,point);
 const id=anchor(d,'训练'+shapes[shape],[x,center[1]-.05,z]);
 Core.transformEntity(d,id,{rotation});
 t.gates.push({entityId:id,shape,clearance});
 return id;
}
function flipGate(d,id){
 const row=d.droneTraining.gates.find(g=>g.entityId===id);
 const entity=d.entities.find(e=>e.id===id);
 const before=gatePose(entity,row).center;
 const rotation=entity.rotation+Math.PI;
 const after=gatePose({...entity,rotation},row).center;
 // Rotate around the aperture, even for a model with a lateral offset.
 Core.transformEntity(d,id,{rotation,position:G.add(entity.position,G.sub(before,after))});
}
function copyGate(d,id){
 const t=d.droneTraining,i=t.gates.findIndex(g=>g.entityId===id);
 if(i<0||t.gates.length>=64)throw Error('请选择器材，最多可放置 64 件');
 const [copy]=Core.duplicateEntities(d,[id],uid);
 t.gates.splice(i+1,0,{...Core.clone(t.gates[i]),entityId:copy});
 return copy;
}
function deleteGate(d,id){
 const t=d.droneTraining;
 if(!t.gates.some(g=>g.entityId===id))throw Error('请选择路线器材');
 const gates=t.gates.filter(g=>g.entityId!==id);
 // Validate removal of the entire subtree before changing either collection.
 const next={...d,droneTraining:{...t,gates}};
 Core.deleteEntities(next,[id]);
 d.entities=next.entities;
 t.gates=gates;
}
function reorder(d,from,to){
 const gates=d.droneTraining.gates;
 if(![from,to].every(i=>Number.isInteger(i)&&i>=0&&i<gates.length))return;
 gates.splice(to,0,...gates.splice(from,1));
}
// The waypoint controller first clears the current frame and then returns
// to the front of the next one. A centre-to-centre line along a row would
// instead run through both rims. Share that bend with the route overlay.
function rowTurn(prev,next,navigation){
 if(!prev||!next||G.dot(prev.normal,next.normal)<.999999||
    Math.abs(G.dot(G.sub(next.center,prev.center),prev.normal))>1e-5)return null;
 return [G.mul(prev.normal,1.5),G.mul(next.normal,navigation?-1.5:-2)];
}
function inspectRoute(d){
 if(d.droneTraining?.gates.length===0)return [{severity:'error',message:'请添加至少一个圆环或方框。'}];
 if(!d.droneTraining)return [{severity:'warning',message:'请先初始化训练路线，再配置起点、器材和终点。'}];
 let course;
 try{course=compileDraft(activeDraft(d))}
 catch(e){return [{severity:'error',message:e.message,entityId:e.entityId}]}
 const issues=[],{gates,finish,boxes,drone}=course;
 let geometry;
 const points=[[course.spawn[0],course.takeoffHeight,course.spawn[2]],...gates.map(g=>g.center),finish.center];
 for(let i=1;i<points.length;i++){
  const a=points[i-1],b=points[i],direction=G.sub(b,a),prev=gates[i-2],next=gates[i-1];
  const label=(prev?'第 '+(i-1)+' 环':'起飞点')+' → '+(next?'第 '+i+' 环':'终点');
  const warn=(message,entityId)=>issues.push({severity:'warning',message:label+' · '+message,entityId,segment:i});
  const turn=rowTurn(prev,next,course.navigation);
  if(turn){
   geometry??=G.compileGeometry(course);
   const path=[a,G.add(a,turn[0]),G.add(b,turn[1]),b];
   for(let j=1;j<path.length;j++){
    const hit=G.sweep(path[j-1],path[j],drone.radius,geometry);
    if(!hit)continue;
    const target=boxes.find(v=>v.id===hit.id)??gates.find(v=>v.id===hit.id);
    warn('转弯通道受阻，请调整位置',target?.sourceEntityId??next.sourceEntityId);
    issues[issues.length-1].contact=G.lerp(path[j-1],path[j],hit.t);
    break;
   }
   continue;
  }
  const obstacle=boxes.find(box=>G.boxHit(a,b,box,drone.radius)!==null);
  if(obstacle){
   warn('直线经过障碍，请绕行或调整位置',obstacle.sourceEntityId);
   const hit=G.boxHit(a,b,obstacle,drone.radius);
   issues[issues.length-1].contact=a.map((v,j)=>v+direction[j]*hit);
  }
  if(next&&G.dot(direction,next.normal)<=0)warn('入环方向可能相反',next.sourceEntityId);
  else if(prev&&G.dot(direction,prev.normal)<=0)warn('离环后需要转向',prev.sourceEntityId);
 }
 return issues;
}
module.exports={anchor,initialize,blankScene,placement,place,flipGate,copyGate,deleteGate,reorder,rowTurn,inspectRoute};
