import * as THREE from 'three';
import geometry from '../../world/src/drone-training/geometry.js';
const {gateSupports}=geometry;

// Editable equipment uses the same dimensions, basis and support descriptions as
// the collider compiler. The static GLB's gate nodes are hidden by stable ID.
export function buildGateObject(gate,supports=true){
 const group=new THREE.Group(),material=new THREE.MeshStandardMaterial({color:0x81b64d,roughness:.65,side:THREE.DoubleSide});
 group.name=gate.id;group.position.set(...gate.center);group.rotation.y=-Math.atan2(gate.normal[0],-gate.normal[2]);
 const add=(geometry,position)=>{const mesh=new THREE.Mesh(geometry,material);if(position)mesh.position.set(...position);group.add(mesh)};
 if(gate.shape==='circle'){
  const shape=new THREE.Shape(),hole=new THREE.Path();shape.absarc(0,0,gate.inner[0]+gate.band,0,Math.PI*2,false);hole.absarc(0,0,gate.inner[0],0,Math.PI*2,true);shape.holes.push(hole);
  const geometry=new THREE.ExtrudeGeometry(shape,{depth:gate.thickness,bevelEnabled:false,curveSegments:32});geometry.translate(0,0,-gate.thickness/2);add(geometry);
 }else for(let axis=0;axis<2;axis++)for(const sign of [-1,1]){
  const size=[(gate.inner[0]+gate.band)*2,(gate.inner[1]+gate.band)*2,gate.thickness],position=[0,0,0];size[axis]=gate.band;if(axis===1)size[0]=gate.inner[0]*2;position[axis]=sign*(gate.inner[axis]+gate.band/2);add(new THREE.BoxGeometry(...size),position);
 }
 for(const support of supports?gateSupports(gate):[]){
  const localY=support.center[1]-gate.center[1];add(new THREE.BoxGeometry(...support.half.map(x=>x*2)),[0,localY,0]);
 }
 return {object:group,material};
}
