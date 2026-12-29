import * as THREE from 'three';
import agentVisual from '../agent-visual.js';
import {createDeviceModels} from '../device-models.mjs';
import {createBoatModels} from '../boat-models.js';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';

// A model is visual only. Its origin is the bottom centre of the authored
// entity, and its local +X is the vehicle's forward direction.
export function modelKind(entity){
 if(entity.assetId)return;
 const {kind,size:[w,h,d]}=entity;
 if(kind==='agent'){
  const config=entity.config??{};
  const air=config.mobility==='air'||config.mobility===undefined&&config.role==='drone';
  const model=agentVisual.model(config,air);
  // The survey rover is the default ground device in authored scenes.
  return model==='wheeled'&&config.role!=='vehicle'?'agent':model;
 }
 if(kind==='sensor'||kind==='decoration')return kind;
 if(kind==='obstacle')return w>=6&&h>=3&&d>=4?'building':'obstacle';
 if(kind==='site'||kind==='warehouse'||kind==='waypoint')return kind;
}

// Bake the runtime parts into one indexed draw per instance. Keep positions
// normalized so transforms, collision bounds and simulation data stay separate.
function modelGeometry(kind){
 const parts=[];
 function mesh(geometry,hex,x,y,z){
  const color=new THREE.Color(hex);
  const colors=new Float32Array(geometry.attributes.position.count*3);
  for(let i=0;i<colors.length;i+=3)color.toArray(colors,i);
  geometry.setAttribute('color',new THREE.BufferAttribute(colors,3));
  parts.push(geometry.translate(x,y,z));
 }
 function box(color,x,y,z,sx,sy,sz){mesh(new THREE.BoxGeometry(sx,sy,sz),color,x,y,z)}
 if(kind==='agent'){
  box(0x213748,0,.36,0,.88,.29,.76);
  box(0xdde7ed,0,.6,0,.96,.25,.72);
  box(0x25bfa9,-.06,.77,0,.55,.1,.65);
  box(0x182c36,.17,.88,0,.14,.22,.42);
  box(0x73fff2,.25,.89,0,.045,.09,.23);
  for(const x of [-.3,.3])for(const z of [-.395,.395]){
   mesh(new THREE.CylinderGeometry(.19,.19,.17,12).rotateX(Math.PI/2),0x172835,x,.2,z);
   mesh(new THREE.CylinderGeometry(.09,.09,.18,12).rotateX(Math.PI/2),0x8faeb3,x,.2,z);
  }
 }else if(kind==='decoration'){
  box(0x839993,0,.5,0,1,1,1);
 }else if(kind==='obstacle'||kind==='building'){
  box(0x506779,0,.47,0,1,.94,1);
  box(0x92a7b5,0,.967,0,1.02,.066,1.02);
  box(0x456070,0,.75,0,1.008,.09,1.008);
  box(0x243d50,0,.29,.501,.46,.58,.004);
  box(0x86a1b5,0,.592,.504,.56,.027,.01);
  if(kind==='building'){
   for(const offset of [-.29,0,.29]){
    box(0x688497,offset,1,0,.21,.01,.82);
    box(0x87b4c7,offset,1.005,.13,.17,.012,.18);
   }
   for(const offset of [-.25,.25])box(0xf1c36c,offset,.18,.513,.02,.36,.021);
   for(const offset of [-.28,0,.28])box(0x8dafbe,.503,.6,offset,.008,.13,.21);
  }
 }else{
  const tint=kind==='site'?0xe1ae7c:kind==='warehouse'?0x8daaf8:0x9acfc6;
  box(0x354f66,0,.42,0,1,.84,1);
  box(tint,0,.92,0,1,.16,1);
  box(0x43556b,0,1,0,.91,.05,.91);
  for(const s of [-1,1])box(tint,0,1.025,s*.34,.7,.05,.035);
 }
 const geometry=mergeGeometries(parts);
 geometry.name=kind;
 geometry.userData.sharedSceneAsset=true;
 return geometry;
}

function shared(model){
 model.traverse(o=>{
  if(!o.isMesh)return;
  o.userData.sharedSceneAsset=true;
  o.geometry.userData.sharedSceneAsset=true;
 });
 return model;
}

function fitDevice(visual,size){
 const bounds=new THREE.Box3().setFromObject(visual,true);
 const extent=bounds.getSize(new THREE.Vector3()),center=bounds.getCenter(new THREE.Vector3());
 visual.position.sub(new THREE.Vector3(center.x,bounds.min.y,center.z));
 const holder=new THREE.Group();
 holder.add(visual);
 holder.scale.fromArray(size).divide(extent);
 return shared(holder);
}

export function createEntityModels(){
 let devices,boats;
 const geometries=new Map();
 const material=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.78});
 function instantiate(entity){
  const kind=modelKind(entity);
  if(!kind)return;
  if(kind==='water'){
   boats??=createBoatModels();
   const hull=boats.instantiate(agentVisual.color(entity.config.role));
   return Promise.resolve(hull).then(visual=>fitDevice(visual,entity.size));
  }
  if(kind==='sensor'){
   devices??=createDeviceModels();
   const sensor=devices.sensor(entity.size[1]);
   sensor.scale.set(entity.size[0],1,entity.size[2]);
   return shared(sensor);
  }
  if(kind==='air'||kind==='robot'||kind==='wheeled'){
   devices??=createDeviceModels();
   const visual=new THREE.Group();
   devices.populate(visual,kind,agentVisual.color(entity.config?.role));
   return fitDevice(visual,entity.size);
  }
  if(!geometries.has(kind))geometries.set(kind,modelGeometry(kind));
  const model=new THREE.Mesh(geometries.get(kind),material);
  model.userData.sharedSceneAsset=true;
  model.castShadow=model.receiveShadow=true;
  model.scale.set(...entity.size);
  return model;
 }
 function dispose(){
  for(const geometry of geometries.values())geometry.dispose();
  geometries.clear();
  material.dispose();
  devices?.dispose();boats?.dispose();
 }
 return {instantiate,dispose};
}
