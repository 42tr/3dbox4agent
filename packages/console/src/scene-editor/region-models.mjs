import * as THREE from 'three';

// Risk and terrain are surface overlays. World owns the live bounds and
// heightfield. The editor uses the same flat patch in the entity's local frame.
export function createRegionModels(){
 const terrain=new THREE.MeshStandardMaterial({color:0xbd9666,transparent:true,opacity:.54,roughness:1,depthWrite:false});
 const hazard=new THREE.MeshStandardMaterial({color:0xc75b3a,transparent:true,opacity:.66,roughness:1,depthWrite:false});
 const risk=new THREE.MeshBasicMaterial({color:0xb54555,transparent:true,opacity:.28,depthWrite:false,side:THREE.DoubleSide});
 const flat=new THREE.BoxGeometry(1,.06,1);
 flat.userData.sharedSceneAsset=true;
 function material(kind,active=false){
  return kind==='risk'?risk:active?hazard:terrain;
 }
 function instantiate(kind,width,depth,active=false,project){
  const offset=kind==='risk'?.17:.07;
  const mesh=new THREE.Mesh(project?project(offset):flat,material(kind,active));
  if(!project){
   mesh.position.y=offset;
   mesh.scale.set(width,1,depth);
   mesh.castShadow=mesh.receiveShadow=true;
   mesh.userData.sharedSceneAsset=true;
  }
  return mesh;
 }
 function remove(mesh){
  mesh.removeFromParent();
  if(mesh.geometry!==flat)mesh.geometry.dispose();
 }
 function dispose(){flat.dispose();terrain.dispose();hazard.dispose();risk.dispose()}
 return {instantiate,material,remove,dispose};
}
