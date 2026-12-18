import * as THREE from 'three';
import {gatePose} from '../../world/src/drone-training/scene-course';

// The markings are paint on the existing floor, with no extra collision bodies.
export function fieldLayout(doc){
 const route=doc?.droneTraining;
 if(!route)return null;
 const byId=new Map(doc.entities.map(e=>[e.id,e]));
 const start=byId.get(route.startEntityId),finish=byId.get(route.finishEntityId);
 if(!start?.config?.trainingField||!finish)return null;
 const points=[start.position];
 for(const gate of route.gates){
  const entity=byId.get(gate.entityId);
  if(!entity)return null;
  points.push(gatePose(entity,gate).center);
 }
 points.push(finish.position);
 const style=start.config.trainingField;
 return {size:doc.world.worldSize,outdoors:style==='valley'||style==='airfield',lights:style==='airfield',points:points.map(([x,,z])=>[x,z])};
}

export function fieldMaterial({size,points,outdoors}){
 const canvas=document.createElement('canvas');
 canvas.width=canvas.height=1536;
 const ctx=canvas.getContext('2d');
 ctx.scale(canvas.width/size,canvas.height/size);
 ctx.fillStyle=outdoors?'#89aa70':'#28434b';ctx.fillRect(0,0,size,size);
 if(outdoors){
  for(let i=0;i<32;i+=2){
   ctx.fillStyle='#d9e5921c';ctx.fillRect(0,i*size/32,size,size/32);
  }
  for(let i=0;i<5000;i++){
   ctx.fillStyle=i%2?'#355d3425':'#d8e68e38';
   ctx.fillRect((i*.618034%1)*size,(i*.754878%1)*size,.16,.08);
  }
 }
 function stroke(color,width,dash=[]){
  ctx.strokeStyle=color;ctx.lineWidth=width;ctx.setLineDash(dash);ctx.stroke();
 }
 ctx.beginPath();
 for(let i=0;i<=size;i+=Math.max(5,size/100)){
  ctx.moveTo(0,i);ctx.lineTo(size,i);ctx.moveTo(i,0);ctx.lineTo(i,size);
 }
 if(!outdoors)stroke('#38565e',.06);
 ctx.lineJoin=ctx.lineCap='round';
 ctx.beginPath();
 for(const point of points)ctx.lineTo(...point);
 stroke('#20353e',8.6);
 stroke('#75a9a5',7.65);
 stroke('#364f5b',7.4);
 stroke('#283f4d',6.3);
 stroke('#6f959c',.09,[.65,.7]);
 points.forEach(([x,z],i)=>{
  const end=i===points.length-1;
  const color=end?'#ffcd70':i?'#71d9d1':'#7bedaf';
  const [tx,tz]=end?points[i-1]:points[i+1];
  const distance=Math.hypot(tx-x,tz-z);
  ctx.save();ctx.translate(x,z);ctx.rotate(Math.atan2(tx-x,z-tz)+(end?Math.PI:0));
  ctx.fillStyle=color;
  if(!end&&distance>4){
   for(const offset of [-.23,.23]){
    const y=-distance/2+offset;
    ctx.beginPath();ctx.moveTo(-.58,y+.24);ctx.lineTo(0,y-.1);ctx.lineTo(.58,y+.24);stroke(color,.15);
   }
  }
  if(i&&!end){
   for(const side of [-1,1]){
    ctx.fillRect(side*2.75-.18,-.85,.36,1.7);
    ctx.font='bold 1.12px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
    ctx.fillText(String(i).padStart(2,'0'),side*1.8,0);
   }
  }else{
   ctx.beginPath();ctx.arc(0,0,1.52,0,Math.PI*2);
   ctx.fillStyle='#1a343f';ctx.fill();stroke(color,.14);
   ctx.beginPath();ctx.arc(0,0,1.18,0,Math.PI*2);stroke(color,.09,[.36,.26]);
  }
  ctx.restore();
 });
 const map=new THREE.CanvasTexture(canvas);
 map.colorSpace=THREE.SRGBColorSpace;map.anisotropy=4;
 return new THREE.MeshBasicMaterial({map,toneMapped:false});
}

export function finishBeacon(radius){
 const material=new THREE.MeshBasicMaterial({color:0xffcb64,transparent:true,opacity:.18,depthWrite:false,toneMapped:false});
 const sphere=new THREE.Mesh(new THREE.SphereGeometry(radius,32,20),material);
 const rim=new THREE.MeshBasicMaterial({color:material.color,toneMapped:false});
 rim.color=material.color;
 const geometry=new THREE.TorusGeometry(radius,.017*radius,6,64);
 for(const axis of ['x','y','z']){
  const ring=new THREE.Mesh(geometry,rim);
  ring.rotation[axis]=Math.PI/2;sphere.add(ring);
 }
 return sphere;
}
