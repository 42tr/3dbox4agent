import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import boatUrl from '../assets/mission-control/kenney-pirate-kit/boat-row-large.glb';
import {disposeGLTF} from './scene-editor/asset-visual.mjs';

// The park and editor use the same hull, orientation and tint. Load on demand
// and share the parsed geometry and textures for the lifetime of this view.
export function createBoatModels(){
 let loading,source,model,disposed=false;
 const tints=new Map();
 function tint(original,color){
  const key=original.uuid+'|'+color;
  if(!tints.has(key)){
   const copy=original.clone();
   copy.color.set(color);
   tints.set(key,copy);
  }
  return tints.get(key);
 }
 async function load(){
  const gltf=await new GLTFLoader().loadAsync(boatUrl);
  if(disposed){disposeGLTF(gltf);return}
  source=gltf;
  const object=gltf.scene;
  const paddles=object.getObjectByName('paddles');
  if(paddles){
   paddles.removeFromParent();
   paddles.traverse(o=>{if(o.isMesh)o.geometry.dispose()});
  }
  const bounds=new THREE.Box3().setFromObject(object);
  const size=bounds.getSize(new THREE.Vector3()),center=bounds.getCenter(new THREE.Vector3());
  object.position.set(-center.x,-bounds.min.y,-center.z);
  model=new THREE.Group();
  model.add(object);
  model.scale.setScalar(1.56/Math.hypot(size.x,size.z));
  if(size.z>size.x)model.rotation.y=Math.PI/2;
  model.position.y=.04;
  model.traverse(o=>{
   if(!o.isMesh)return;
   o.geometry.userData.sharedSurfaceAsset=true;
   o.castShadow=o.receiveShadow=true;
  });
 }
 function instantiate(color='#267e9a'){
  function clone(){
   if(disposed)throw Error('船模型视图已关闭');
   const copy=model.clone(true);
   copy.traverse(o=>{
    if(o.isMesh)o.material=Array.isArray(o.material)?o.material.map(m=>tint(m,color)):tint(o.material,color);
   });
   return copy;
  }
  if(model)return clone();
  loading??=load();
  return loading.then(clone);
 }
 function dispose(){
  disposed=true;
  for(const material of tints.values())material.dispose();
  tints.clear();
  if(source)disposeGLTF(source);
 }
 return {instantiate,dispose};
}
