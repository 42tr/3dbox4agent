import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import geometry from '../../world/src/drone-training/geometry.js';
import frames from '../../scene-core/src/training-gates.js';
const {gateSupports}=geometry;

// Editable equipment uses the same dimensions, basis and support descriptions as
// the collider compiler. The static GLB's gate nodes are hidden by stable ID.
export function buildGateObject(gate,supports=true){
 const material=new THREE.MeshStandardMaterial({color:0x81b64d,roughness:.65,side:THREE.DoubleSide});
 const parts=[];
 const add=(geometry,position)=>{
  if(position)geometry.translate(...position);
  parts.push(geometry.index?geometry.toNonIndexed():geometry);
 };
 if(gate.shape==='circle'){
  const shape=new THREE.Shape(),hole=new THREE.Path();shape.absarc(0,0,gate.inner[0]+gate.band,0,Math.PI*2,false);hole.absarc(0,0,gate.inner[0],0,Math.PI*2,true);shape.holes.push(hole);
  const geometry=new THREE.ExtrudeGeometry(shape,{depth:gate.thickness,bevelEnabled:false,curveSegments:32});geometry.translate(0,0,-gate.thickness/2);add(geometry);
 }else if(frames.polygonSides(gate.shape)){
  for(const bar of frames.polygonBars(gate)){
   const box=new THREE.BoxGeometry(...bar.half.map(v=>2*v));
   box.rotateZ(bar.angle);
   add(box,[...bar.center,0]);
  }
 }else for(let axis=0;axis<2;axis++)for(const sign of [-1,1]){
  const size=[(gate.inner[0]+gate.band)*2,(gate.inner[1]+gate.band)*2,gate.thickness],position=[0,0,0];size[axis]=gate.band;if(axis===1)size[0]=gate.inner[0]*2;position[axis]=sign*(gate.inner[axis]+gate.band/2);add(new THREE.BoxGeometry(...size),position);
 }
 for(const support of supports?gateSupports(gate):[]){
  const localY=support.center[1]-gate.center[1];add(new THREE.BoxGeometry(...support.half.map(x=>x*2)),[0,localY,0]);
 }
 const object=new THREE.Mesh(parts.length===1?parts[0]:mergeGeometries(parts),material);
 object.name=gate.id;object.position.set(...gate.center);object.rotation.y=-Math.atan2(gate.normal[0],-gate.normal[2]);
 return {object,material};
}
