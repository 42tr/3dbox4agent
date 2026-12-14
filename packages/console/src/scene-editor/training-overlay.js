import * as THREE from 'three';
import {buildGateObject} from '../drone-equipment.mjs';
import {validShape,frameExtent} from '../../../scene-core/src/training-gates';
import {placement} from './training-route';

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
 function update(next,selected,issues){
  clear();doc=next;
  const t=doc?.droneTraining;
  canvas.dataset.routeGates='0';
  if(!t)return;
  origin=doc.world.worldSize/2;
  const stops=[t.startEntityId,...t.gates.map(g=>g.entityId),t.finishEntityId];
  stops.forEach((id,index)=>{
   const item=objects.get(id);
   if(!item?.trainingVisual||!item.root.visible)return;
   const gate=index>0&&index<stops.length-1?t.gates[index-1]:null;
   const warning=issues.some(issue=>issue.entityId===id);
   const label=badge(gate?String(index):index?'终':'起',selected===id,warning);
   label.userData.entityId=id;
   const pos=new THREE.Vector3();
   root.add(label);
   let arrow;
   if(gate){
    const color=warning?0xf97519:0x12b9bb;
    arrow=new THREE.ArrowHelper(new THREE.Vector3(0,0,-1),pos,2.4,color,.75,.48);
    for(const part of arrow.children){
     // ArrowHelper uses shared geometry. Dispose only our copies.
     part.geometry=part.geometry.clone();part.material.depthTest=false;
     part.material.toneMapped=false;part.material.transparent=true;part.renderOrder=10;
    }
    root.add(arrow);
    if(id===selected)item.trainingVisual.material.color.setHex(0xffc354);
   }
   const previous=marks.at(-1);
   if(previous?.index===index-1){
    const warn=issues.some(i=>i.segment===index);
    const line=new THREE.Line(new THREE.BufferGeometry().setFromPoints([previous.pos,pos]),new THREE.LineDashedMaterial({
     color:warn?0xf97519:0x16b9bf,toneMapped:false,dashSize:.6,gapSize:.32,transparent:true,opacity:.95,depthTest:false,depthWrite:false
    }));
    line.renderOrder=9;root.add(line);lines.push({line,a:previous.pos,b:pos});
   }
   marks.push({item,label,arrow,pos,index,height:gate?frameExtent({shape:gate.shape,inner:gate.clearance.map(v=>v/2),band:.12,thickness:.12})[1]+.13:index?t.finishRadius:.3});
  });
  canvas.dataset.routeGates=String(marks.filter(m=>m.arrow).length);
  refresh();
 }
 function refresh(){
  for(const {pos,item,arrow} of marks){
   item.trainingVisual.getWorldPosition(pos);
   if(arrow){
    arrow.position.copy(pos);
    arrow.setDirection(new THREE.Vector3(0,0,-1).applyQuaternion(item.root.quaternion));
   }
  }
  for(const {line,a,b} of lines){
   const attr=line.geometry.attributes.position;
   attr.setXYZ(0,...a.toArray());attr.setXYZ(1,...b.toArray());attr.needsUpdate=true;
   line.geometry.computeBoundingSphere();
   if(!line.geometry.attributes.lineDistance)line.computeLineDistances();
   else{
    const distance=line.geometry.attributes.lineDistance;
    distance.setX(1,a.distanceTo(b));distance.needsUpdate=true;
   }
  }
 }
 function resizeLabels(){
  if(!marks.length)return;
  const up=new THREE.Vector3(0,1,0).applyQuaternion(camera.quaternion);
  for(const {pos,label,height} of marks){
   const scale=camera.position.distanceTo(pos)*2*Math.tan(camera.fov*Math.PI/360)*27/Math.max(1,canvas.clientHeight);
   label.position.copy(pos).addScaledVector(up,height+scale*.55);
   label.scale.setScalar(scale);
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
  const distance=radius*2.5/Math.min(1,camera.aspect);
  orbit.target.copy(p);camera.position.copy(p).addScaledVector(new THREE.Vector3(.64,.7,.54).normalize(),distance);orbit.update();
 }
 return {update,refresh,resizeLabels,preview,overview,clear,pick(ray){return ray.intersectObjects(marks.map(m=>m.label))[0]?.object.userData.entityId}};
}
