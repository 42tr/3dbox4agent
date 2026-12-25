import * as THREE from 'three';
import {Line2} from 'three/addons/lines/Line2.js';
import {LineGeometry} from 'three/addons/lines/LineGeometry.js';
import {LineMaterial} from 'three/addons/lines/LineMaterial.js';
import {gatePose} from '../../../world/src/drone-training/scene-course';
import {rowTurn} from './training-route';

export function stroke(root,points,color,width=2,dashed=true){
 const geometry=new LineGeometry().setPositions(points.flatMap(p=>p.toArray()));
 const material=new LineMaterial({color,linewidth:width,dashed,dashSize:.62,gapSize:.3,
  depthWrite:false,depthTest:false,transparent:true,opacity:.94,toneMapped:false});
 const line=new Line2(geometry,material);
 line.computeLineDistances();line.renderOrder=8;root.add(line);
 return line;
}

export function segment(line,a,b){
 const attrs=line.geometry.attributes;
 attrs.instanceStart.setXYZ(0,a.x,a.y,a.z);
 attrs.instanceEnd.setXYZ(0,b.x,b.y,b.z);
 attrs.instanceStart.needsUpdate=true;
 attrs.instanceDistanceEnd.setX(0,a.distanceTo(b));attrs.instanceDistanceEnd.needsUpdate=true;
 line.geometry.computeBoundingSphere();
}

export function heightGuide(root,color){
 const position=new THREE.Vector3();
 const line=stroke(root,[position,position],color,1.5,false);
 const foot=new THREE.Mesh(new THREE.RingGeometry(.32,.43,32),new THREE.MeshBasicMaterial({color,side:THREE.DoubleSide,depthTest:false,transparent:true,toneMapped:false}));
 foot.rotation.x=-Math.PI/2;foot.renderOrder=7;root.add(foot);
 const canvas=document.createElement('canvas');canvas.width=156;canvas.height=48;
 const ctx=canvas.getContext('2d'),map=new THREE.CanvasTexture(canvas);
 map.colorSpace=THREE.SRGBColorSpace;
 const text=new THREE.Sprite(new THREE.SpriteMaterial({map,depthTest:false,depthWrite:false,toneMapped:false}));
 text.renderOrder=11;root.add(text);
 let last='';
 return {text,update(pos){
  foot.position.set(pos.x,.04,pos.z);segment(line,foot.position,pos);
  const value=pos.y.toFixed(2)+' m';
  if(value===last)return;
  last=value;ctx.clearRect(0,0,156,48);ctx.fillStyle='#10212fe6';
  ctx.beginPath();ctx.roundRect(0,0,156,48,10);ctx.fill();
  ctx.fillStyle='#e4fbff';ctx.font='bold 28px sans-serif';ctx.textAlign='center';
  ctx.fillText(value,78,34);map.needsUpdate=true;
 }};
}

export function compareRoutes(root,doc,ids,origin){
 const byId=new Map(doc.entities.map(e=>[e.id,e]));
 for(const [i,t] of (doc.trainingRoutes??[]).entries()){
  if(!ids.includes(t.courseId))continue;
  const start=byId.get(t.startEntityId),finish=byId.get(t.finishEntityId);
  if(!start||!finish||t.gates.some(g=>!byId.has(g.entityId)))continue;
  const points=[[start.position[0],t.takeoffHeight,start.position[2]]];
  let prev;
  for(const row of t.gates){
   const gate=gatePose(byId.get(row.entityId),row);
   const turn=rowTurn(prev,gate,t.navigation);
   if(turn)points.push(prev.center.map((x,j)=>x+turn[0][j]),gate.center.map((x,j)=>x+turn[1][j]));
   points.push(gate.center);
   prev=gate;
  }
  points.push([finish.position[0],finish.position[1]+finish.size[1]/2,finish.position[2]]);
  const color=new THREE.Color('hsl('+((i*137+270)%360)+',88%,76%)');
  const line=stroke(root,points.map(([x,y,z])=>new THREE.Vector3(x-origin,y,z-origin)),color,4,false);
  line.material.opacity=.68;line.renderOrder=6;
 }
}
