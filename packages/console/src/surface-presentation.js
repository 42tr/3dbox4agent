import * as THREE from 'three';
import {createBoatModels} from './boat-models.js';
import domain from '@42tr/3dbox4agent-world/surface-domain';

// Snapshot geometry only. This layer adds no motion, buoyancy or physics state.
export function createSurfacePresentation(scene){
 const water=new THREE.Group();water.name='configured-water-domain';scene.add(water);
 const material=new THREE.MeshStandardMaterial({color:0x488f9f,roughness:.6,metalness:.08});
 const conditions=new THREE.Group();conditions.name='configured-water-conditions';scene.add(conditions);
 const calm=new THREE.MeshStandardMaterial({color:0x65b5c4,transparent:true,opacity:.16,roughness:1,depthWrite:false}),rough=new THREE.MeshStandardMaterial({color:0xd79436,transparent:true,opacity:.48,roughness:1,depthWrite:false});
 let key='',conditionKey='',settled;
 const boats=createBoatModels();
 const ready=new Promise(resolve=>{settled=resolve});
 function update(profile,zones=[],effects=[]){
  const next=JSON.stringify(profile??null);if(next!==key){key=next;
  for(const mesh of [...water.children]){water.remove(mesh);mesh.geometry.dispose()}
  if(profile)for(const r of domain.partition(profile,true)){
   const mesh=new THREE.Mesh(new THREE.BoxGeometry(r.w,.04,r.h),material);
   mesh.position.set(r.x+r.w/2-50,.02,r.y+r.h/2-50);mesh.receiveShadow=true;water.add(mesh);
  }}
  const visible=profile?zones.filter(z=>domain.regionKind(profile,z)==='water'):[],nextConditions=JSON.stringify([visible,effects]);if(conditionKey===nextConditions)return;conditionKey=nextConditions;
  for(const mesh of [...conditions.children]){conditions.remove(mesh);mesh.geometry.dispose()}
  for(const z of visible){const effect=effects.find(e=>e.zoneId===z.id),mesh=new THREE.Mesh(new THREE.BoxGeometry(z.w,.02,z.h),effect?rough:calm);mesh.position.set(z.x+z.w/2-50,.075,z.y+z.h/2-50);mesh.userData={zoneId:z.id,active:!!effect,speedFactor:z.speedFactor*(effect?.speedFactor??1),energyFactor:z.energyFactor*(effect?.energyFactor??1)};conditions.add(mesh)}
 }
 function boat(group,color){
  let released=false;
  function mount(hull){if(!released)group.add(hull);settled(true)}
  const model=boats.instantiate(color);
  if(model.then)model.then(mount,error=>{
   console.error('3DBox boat asset could not be loaded',error);settled(false);
  });
  else mount(model);
  return ()=>{released=true};
 }
 return {water,conditions,ready,update,boat};
}
