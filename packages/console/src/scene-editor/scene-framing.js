import * as THREE from 'three';
import core from '../../../scene-core/src/index.js';

// Use authored, rotated dimensions even before an imported asset has loaded.
// Callers may add runtime positions, task markers or an exclusion zone.
export function sceneBounds(doc,hierarchy=core.buildHierarchyIndex(doc)){
  const bounds=new THREE.Box3(),corners=[];
  const center=doc.world.worldSize/2;
  function corner(x,y,z){
   const p=new THREE.Vector3(x-center,y,z-center);
   bounds.expandByPoint(p);corners.push(p);
  }
  for(const e of doc.entities){
   if(hierarchy.isHidden(e.id)||e.kind==='group')continue;
   const b=core.bounds(e);
   for(const x of [b.x,b.x+b.w])for(const z of [b.y,b.y+b.h]){
    corner(x,e.position[1],z);
    corner(x,e.position[1]+b.height,z);
   }
  }
  return {bounds,corners,center,corner};
}

// Fit projected corners independently on each axis, including asymmetric
// margins for the preview toolbar and floating labels.
export function frameCorners(camera,orbit,{corners,bounds},direction,side,top,bottom){
  const origin=bounds.getCenter(new THREE.Vector3());
  const right=new THREE.Vector3().crossVectors(camera.up,direction).normalize();
  const up=new THREE.Vector3().crossVectors(direction,right);
  let leftEdge=-Infinity,rightEdge=-Infinity,topEdge=-Infinity,bottomEdge=-Infinity;
  const p=new THREE.Vector3();
  for(const point of corners){
   p.subVectors(point,origin);
   const x=p.dot(right),y=p.dot(up),depth=p.dot(direction);
   leftEdge=Math.max(leftEdge,depth*side-x);
   rightEdge=Math.max(rightEdge,depth*side+x);
   topEdge=Math.max(topEdge,depth*top+y);
   bottomEdge=Math.max(bottomEdge,depth*bottom-y);
  }
  const distance=Math.max(1,(leftEdge+rightEdge)/(2*side),(topEdge+bottomEdge)/(top+bottom));
  orbit.target.copy(origin)
   .addScaledVector(right,(rightEdge-leftEdge)/2)
   .addScaledVector(up,(topEdge-bottomEdge+distance*(bottom-top))/2);
  camera.position.copy(orbit.target).addScaledVector(direction,distance);
 }

export function frameOverview(camera,orbit,layout,width,height,top=false){
  const {bounds,center,corner}=layout;
  const aspect=width&&height?width/height:camera.aspect;
  const size=bounds.getSize(new THREE.Vector3());
  if(Math.max(size.x,size.z)<center*.26){
   // In a blank project leave the entire floor available for point picking.
   for(const x of [0,center*2])for(const z of [0,center*2])corner(x,0,z);
  }
  const direction=top?new THREE.Vector3(0,1,.0001):new THREE.Vector3(.22,1,1.12);
  const tan=Math.tan(THREE.MathUtils.degToRad(camera.fov/2));
  const compact=height<350;
  frameCorners(camera,orbit,layout,direction.normalize(),
   tan*aspect*.77,tan*(compact?.45:.65),tan*(compact?.60:.73));
}
