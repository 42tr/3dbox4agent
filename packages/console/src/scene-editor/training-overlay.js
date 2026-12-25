import * as THREE from 'three';
import {buildGateObject} from '../drone-equipment.mjs';
import {validShape,frameExtent} from '../../../scene-core/src/training-gates';
import {stroke,segment,heightGuide,compareRoutes} from './training-guides';
import {placement,rowTurn} from './training-route';
import {gatePose} from '../../../world/src/drone-training/scene-course';

function badge(text,active,warning){
 const canvas=document.createElement('canvas');
 canvas.width=canvas.height=96;
 const ctx=canvas.getContext('2d');
 ctx.fillStyle=warning?'#f4a55b':active?'#ffe39c':'#183343';
 ctx.strokeStyle=warning?'#fff0ba':active?'#fff6dd':'#8ae5df';
 ctx.lineWidth=5;
 ctx.beginPath();ctx.arc(48,48,42,0,2*Math.PI);ctx.fill();ctx.stroke();
 ctx.font='bold 44px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
 ctx.fillStyle=active||warning?'#14212e':'white';ctx.fillText(text,48,50);
 const map=new THREE.CanvasTexture(canvas);map.colorSpace=THREE.SRGBColorSpace;
 const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map,depthTest:false,depthWrite:false,toneMapped:false}));
 sprite.renderOrder=12;
 return sprite;
}

export function createTrainingOverlay(scene,camera,canvas,objects,disposeTree){
 const root=new THREE.Group();scene.add(root);
 const marks=[],lines=[];
 let ghost=null,doc,origin;
 function clear(){
  for(const obj of [...root.children]){
   root.remove(obj);
   if(obj.isSprite){obj.material.map.dispose();obj.material.dispose()}
   else disposeTree(obj);
  }
  marks.length=lines.length=0;
  preview(null);
 }
 function update(next,selected,issues,options={}){
  clear();doc=next;
  const t=doc?.droneTraining;
  canvas.dataset.routeGates='0';
  if(!t)return;
  origin=doc.world.worldSize/2;
  compareRoutes(root,doc,options.compare??[],origin);
  for(const issue of issues){
   if(!issue.contact)continue;
   const [x,y,z]=issue.contact;
   const hit=new THREE.Mesh(new THREE.SphereGeometry(.32,16,12),new THREE.MeshBasicMaterial({
    color:0xff514d,transparent:true,depthTest:false,toneMapped:false
   }));
   hit.position.set(x-origin,y,z-origin);hit.renderOrder=10;root.add(hit);
  }
  const stops=[t.startEntityId,...t.gates.map(g=>g.entityId),t.finishEntityId];
  stops.forEach((id,index)=>{
   const item=objects.get(id);
   if(!item?.trainingVisual||!item.root.visible)return;
   const gate=index>0&&index<stops.length-1?t.gates[index-1]:null;
   const warning=issues.some(issue=>issue.entityId===id);
   const label=badge(gate?String(index):index?'终':'起',selected===id,warning);
   label.userData.entityId=id;label.userData.selected=selected===id;
   const pos=new THREE.Vector3();
   root.add(label);
   let arrow,entry;
   const color=warning?0xff605e:selected===id?0xffdb69:gate?0x4effea:index?0xffcf50:0x54ff9e;
   item.trainingVisual.material.color.setHex(color);
   item.trainingVisual.material.emissive?.setHex(color).multiplyScalar(.54);
   const guide=options.showHeight!==false?heightGuide(root,color):null;
   if(gate||index===0){
    arrow=new THREE.ArrowHelper(new THREE.Vector3(0,0,-1),pos,2.4,color,.75,.48);
    for(const part of arrow.children){
     // ArrowHelper uses shared geometry. Dispose only our copies.
     part.geometry=part.geometry.clone();part.material.depthTest=false;
     part.material.toneMapped=false;part.material.transparent=true;part.renderOrder=10;
    }
    root.add(arrow);
   }
   const previous=marks.at(-1);
   const pose=gate?gatePose(item.root.userData.sceneEntity,gate):null;
   if(previous?.index===index-1){
    const warn=issues.some(i=>i.segment===index);
    const turn=rowTurn(previous.pose,pose,t.navigation);
    const vertices=[previous.pos];
    if(turn){
     [previous.exit,entry]=turn.map(offset=>({point:new THREE.Vector3(),offset:new THREE.Vector3(...offset)}));
     vertices.push(previous.exit.point,entry.point);
    }
    vertices.push(pos);
    for(let i=1;i<vertices.length;i++){
     const a=vertices[i-1],b=vertices[i];
     const line=stroke(root,[a,b],warn?0xff6158:0x52ffea,2.8);
     // Keep each dash legible on pale concrete as well as dark grass. Share
     // geometry so the outline follows the same endpoints during a drag.
     const edge=line.clone();
     edge.material=line.material.clone();
     edge.material.color.setHex(0x103641);edge.material.linewidth=4.8;edge.material.opacity=.76;
     root.add(edge);
     line.renderOrder=9;lines.push({line,a,b});
    }
   }
   marks.push({item,label,arrow,pos,index,guide,gate,pose,entry,height:gate?frameExtent({shape:gate.shape,inner:gate.clearance.map(v=>v/2),band:.12,thickness:.12})[1]+.13:index?t.finishRadius:.3});
  });
  canvas.dataset.routeGates=String(marks.filter(m=>m.gate).length);
  refresh();
 }
 function refresh(){
  for(const {pos,item,arrow,guide,index,entry,exit} of marks){
   item.trainingVisual.getWorldPosition(pos);
   if(index===0)pos.y=doc.droneTraining.takeoffHeight;
   if(entry)entry.point.copy(pos).add(entry.offset);
   if(exit)exit.point.copy(pos).add(exit.offset);
   guide?.update(pos);
   if(arrow){
    arrow.position.copy(pos);
    arrow.setDirection(new THREE.Vector3(0,0,-1).applyQuaternion(item.root.quaternion));
   }
  }
  for(const {line,a,b} of lines){
   segment(line,a,b);
  }
 }
 function resizeLabels(){
  if(!marks.length)return;
  const up=new THREE.Vector3(0,1,0).applyQuaternion(camera.quaternion);
  const right=new THREE.Vector3(1,0,0).applyQuaternion(camera.quaternion);
  // Reserve the gate numbers and transform handles before placing height text.
  camera.updateMatrixWorld();
  const width=canvas.clientWidth,heightPx=canvas.clientHeight,occupied=[];
  const project=v=>{
   const ndc=v.clone().project(camera);
   return {x:(ndc.x+1)*width/2,y:(1-ndc.y)*heightPx/2};
  };
  for(const {pos,label,height} of marks){
   const pixels=marks.length>=10?THREE.MathUtils.clamp(Math.max(width,heightPx)*.047,19,27):27;
   const scale=camera.position.distanceTo(pos)*2*Math.tan(camera.fov*Math.PI/360)*pixels/Math.max(1,heightPx);
   label.position.copy(pos).addScaledVector(up,height+scale*.55);
   label.scale.setScalar(scale);
   occupied.push({...project(label.position),w:15,h:15});
   const radius=label.userData.selected?43:10;
   occupied.push({...project(pos),w:radius,h:radius});
  }
  for(const {pos,label,guide} of marks){
   if(!guide)continue;
   const text=guide.text,scale=label.scale.x;
   text.visible=false;
   if(marks.length>=10&&!label.userData.selected)continue;
   text.scale.set(scale*2.1,scale*.65,1);
   const dx=label.userData.selected?2.9:1.65;
   for(const [x,y] of [[dx,-.65],[-dx,-.65],[dx,.65],[-dx,.65],[0,-2.1]]){
    text.position.copy(pos).addScaledVector(right,scale*x).addScaledVector(up,scale*y);
    const p=project(text.position);
    if(p.x<30||p.x>width-30||p.y<11||p.y>heightPx-11)continue;
    if(occupied.some(b=>Math.abs(b.x-p.x)<b.w+30&&Math.abs(b.y-p.y)<b.h+11))continue;
    occupied.push({...p,w:30,h:11});text.visible=true;break;
   }
  }
 }
 function preview(shape,point){
  if(!shape||!point||!doc?.droneTraining){
   if(ghost){scene.remove(ghost);disposeTree(ghost);ghost=null}
   return;
  }
  const spec=placement(doc,shape,point);
  if(!ghost||ghost.name!==shape){
   preview(null);
   if(validShape(shape)){
    ghost=buildGateObject({id:shape,shape,inner:spec.clearance.map(v=>v/2),center:spec.center,normal:[0,0,-1],band:.12,thickness:.12},false).object;
   }else{
    const t=doc.droneTraining;
    const geometry=shape==='start'?new THREE.CylinderGeometry(.6,.6,.04,24):shape==='finish'?new THREE.SphereGeometry(t.finishRadius,20,12):new THREE.BoxGeometry(3,4,1);
    ghost=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({wireframe:shape==='finish'}));
   }
   ghost.name=shape;ghost.material.color.setHex(0x89ffed);ghost.material.transparent=true;ghost.material.opacity=.7;
   ghost.material.depthTest=false;ghost.renderOrder=11;scene.add(ghost);
  }
  const target=objects.get(doc.droneTraining[shape+'EntityId']);
  ghost.position.set(point[0]-origin,target?target.root.position.y+(target.trainingVisual?.position.y||0):shape==='obstacle'?2:spec.center[1],point[2]-origin);
  ghost.rotation.y=shape==='obstacle'?0:spec.rotation;
 }
 function overview(orbit){
  if(!marks.length)return;
  const bounds=new THREE.Box3().setFromPoints(marks.map(m=>m.pos));
  const p=bounds.getCenter(new THREE.Vector3()),radius=Math.max(6,bounds.getSize(new THREE.Vector3()).length()/2+3);
  const field=doc.entities.find(e=>e.id===doc.droneTraining.startEntityId)?.config?.trainingField;
  let distance=radius*(field?2.32:2.5)/Math.min(1,camera.aspect);
  let direction=field?new THREE.Vector3(.86,.46,.58):new THREE.Vector3(.64,.7,.54);
  if(marks.some(m=>m.exit)){
   // Look down on adjacent rows so the front row cannot obscure the back.
   const size=bounds.getSize(new THREE.Vector3());
   const across=(size.z>size.x)===(camera.aspect>1);
   direction=across?new THREE.Vector3(.3,1,0):new THREE.Vector3(0,1,.3);
   distance=Math.max((across?size.z:size.x)/camera.aspect,across?size.x:size.z)*1.48+size.y+6;
  }
  orbit.target.copy(p);camera.position.copy(p).addScaledVector(direction.normalize(),distance);orbit.update();
 }
 return {update,refresh,resizeLabels,preview,overview,clear,pick(ray){return ray.intersectObjects(marks.map(m=>m.label))[0]?.object.userData.entityId}};
}
