import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {clone as cloneSkeleton} from 'three/addons/utils/SkeletonUtils.js';

export function disposeGLTF(gltf){
 const geometries=new Set(),materials=new Set(),textures=new Set();
 for(const root of gltf.scenes??[gltf.scene])root.traverse(object=>{if(object.geometry)geometries.add(object.geometry);for(const material of Array.isArray(object.material)?object.material:[object.material])if(material)materials.add(material)});
 for(const material of materials)for(const value of Object.values(material))if(value?.isTexture)textures.add(value);
 for(const geometry of geometries)geometry.dispose();for(const material of materials)material.dispose();for(const texture of textures){texture.dispose();texture.source?.data?.close?.()}
}
function cloneOwnNode(source,associations){
 const copy=cloneSkeleton(source);
 function filter(original,cloned){for(let i=0;i<original.children.length;i++){const child=original.children[i],target=cloned.children.find(object=>object.uuid===mapping.get(child));if(!target)continue;if(associations.get(child)?.nodes!==undefined)cloned.remove(target);else filter(child,target)}}
 const mapping=new Map();function parallel(original,cloned){mapping.set(original,cloned.uuid);original.children.forEach((child,i)=>parallel(child,cloned.children[i]))}parallel(source,copy);filter(source,copy);return copy;
}
export function instantiateGLTF(gltf,entity){
 const frame=new THREE.Group();
 if(entity.visual){
  const source=[...gltf.parser.associations].find(([object,reference])=>reference.nodes===entity.visual.nodeIndex&&object.isObject3D)?.[0];
  if(!source)throw Error('模型节点不存在：'+entity.visual.nodeIndex);
  const object=cloneOwnNode(source,gltf.parser.associations);object.matrixAutoUpdate=false;object.matrix.fromArray(entity.visual.matrix);object.matrixWorldNeedsUpdate=true;frame.add(object);frame.scale.set(...entity.size);
 }else{
  const object=cloneSkeleton(gltf.scene),bounds=new THREE.Box3().setFromObject(object),size=bounds.getSize(new THREE.Vector3()),center=bounds.getCenter(new THREE.Vector3());
  object.position.set(-center.x,-bounds.min.y,-center.z);frame.add(object);frame.scale.set(entity.size[0]/Math.max(.001,size.x),entity.size[1]/Math.max(.001,size.y),entity.size[2]/Math.max(.001,size.z));
 }
 frame.traverse(object=>{object.userData.sharedSceneAsset=true;if(object.geometry)object.geometry.userData.sharedSceneAsset=true;if(object.isMesh){object.castShadow=true;object.receiveShadow=true}});
 return frame;
}
export function createAssetLibrary(readBytes,prepare){
 const assets=new Map(),retired=new WeakSet();let closed=false;
 function retire(gltf){if(!retired.has(gltf)){retired.add(gltf);disposeGLTF(gltf)}}
 function get(hash){
  if(!assets.has(hash))assets.set(hash,Promise.resolve(readBytes(hash))
   .then(bytes=>new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),''))
   .then(gltf=>{
    try{
     if(closed)throw Error('资产视图已关闭');
     prepare?.(hash,gltf.scene);
     return gltf;
    }catch(error){retire(gltf);throw error}
   }));
  return assets.get(hash);
 }
 return {async instantiate(entity){return instantiateGLTF(await get(entity.assetId),entity)},retain(hashes){for(const [hash,promise]of assets)if(!hashes.has(hash)){assets.delete(hash);promise.then(retire).catch(()=>{})}},dispose(){closed=true;for(const promise of assets.values())promise.then(retire).catch(()=>{});assets.clear()}};
}
