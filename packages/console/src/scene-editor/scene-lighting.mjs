import * as THREE from 'three';

export const sceneColors={sky:0x101a29,ground:0x223b47};

// Anchor the key light to the world, never to the preview camera or selection.
export function createSceneLighting(){
 const root=new THREE.Group();
 const sky=new THREE.HemisphereLight(0xc5d8f1,0x68746a,2.5);
 const light=new THREE.DirectionalLight(0xfff2dc,3);
 light.castShadow=true;
 light.shadow.mapSize.set(1536,1536);
 light.shadow.bias=-.00025;
 root.add(sky,light,light.target);
 function fit(center){
  light.target.position.set(0,0,0);
  light.position.set(-center,center*2,center*.75);
  const bound=center*1.5;
  Object.assign(light.shadow.camera,{left:-bound,right:bound,top:bound,bottom:-bound,far:8*center});
  light.shadow.normalBias=center*.0008;
  light.shadow.camera.updateProjectionMatrix();
 }
 return {root,light,fit};
}
