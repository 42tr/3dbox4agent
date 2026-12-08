import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import hallUrl from '../assets/drone-training/hall.glb';
import {buildGateObject} from './drone-equipment.mjs';

// Render only; pose, contacts, course progress and time always come from World.
export function createTrainingView(host,course,onReady,onError){
 const renderer=new THREE.WebGLRenderer({antialias:true,alpha:false});
 renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));renderer.setClearColor(0x111b29);
 renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;
 renderer.domElement.setAttribute('aria-label','无人机训练场三维视图');host.appendChild(renderer.domElement);
 const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(58,1,.08,250);
 scene.add(new THREE.HemisphereLight(0xf2f6ff,0x6f7774,2.6));
 const sun=new THREE.DirectionalLight(0xfff7e9,3.2);sun.position.set(30,45,70);scene.add(sun);
 const controls=new OrbitControls(camera,renderer.domElement);controls.enableDamping=true;controls.minDistance=2;controls.maxDistance=105;controls.maxPolarAngle=Math.PI*.49;
 const body=new THREE.Group(),dark=new THREE.MeshStandardMaterial({color:0x252f40,roughness:.6}),accent=new THREE.MeshStandardMaterial({color:0xa6b1ff,roughness:.4});
 const center=new THREE.Mesh(new THREE.CylinderGeometry(.085,.085,.1,12),accent);body.add(center);
 for(const x of [-.13,.13])for(const z of [-.13,.13]){
  const arm=new THREE.Mesh(new THREE.BoxGeometry(.025,.02,Math.hypot(x,z)),dark);arm.position.set(x/2,0,z/2);arm.rotation.y=Math.atan2(x,z);body.add(arm);
  const rotor=new THREE.Mesh(new THREE.CylinderGeometry(.06,.06,.014,16),dark);rotor.position.set(x,.025,z);body.add(rotor);
 }
 const nose=new THREE.Mesh(new THREE.BoxGeometry(.04,.04,.09),new THREE.MeshStandardMaterial({color:0xf6c85f}));nose.position.set(0,0,-.1);body.add(nose);
 // The furthest propeller point is inside the authoritative sphere.
 body.scale.setScalar(course.drone.radius/.245);scene.add(body);
 const envelope=new THREE.Mesh(new THREE.SphereGeometry(course.drone.radius,18,12),new THREE.MeshBasicMaterial({color:0xc5cdff,wireframe:true,transparent:true,opacity:.45}));body.add(envelope);envelope.scale.setScalar(.245/course.drone.radius);envelope.visible=false;
 const nextGroup=new THREE.Group(),equipment=new THREE.Group();scene.add(nextGroup,equipment);
 const pathMaterial=new THREE.LineBasicMaterial({color:0xa7b4ff,transparent:true,opacity:.65});
 let path=new THREE.Line(new THREE.BufferGeometry(),pathMaterial);scene.add(path);
 let recordedFrames=null;
 let disposed=false,raf,selectedGate=null,mode='follow',showRoof=true,latest=null,previous=null,receivedAt=0,previousNext=-1,models=[],gateMaterials=new Map(),pathTick=-1,trail=[];
 function roofVisible(){for(const model of models)model.visible=showRoof&&mode!=='top'&&mode!=='orbit'}
 new GLTFLoader().load(hallUrl,gltf=>{
  if(disposed){disposeObject(gltf.scene);return}
  gltf.scene.position.set(50,0,50);scene.add(gltf.scene);
  gltf.scene.traverse(node=>{
   const id=node.userData?.threebox?.entityId;
   if(id&&(id.startsWith('roof-')||id.startsWith('truss-')||id.startsWith('light-housing-')||id.startsWith('light-diffuser-')))models.push(node);
   if(id&&/^(circle|square)-gate-\d+$/.test(id))node.visible=false;
  });previousNext=-1;roofVisible();onReady();
 },undefined,()=>onError('训练场模型加载失败，请关闭训练后重试。'));
 function markers(){
  if(!latest||previousNext===latest.next)return;previousNext=latest.next;
  while(nextGroup.children.length){const o=nextGroup.children[0];nextGroup.remove(o);disposeObject(o)}
  for(const [id,mats] of gateMaterials){const i=course.sequence.indexOf(id);for(const m of mats)m.color.set((selectedGate?selectedGate===id:i===latest.next)?0xf4c96b:i>=0&&i<latest.next?0x8b9ef4:0x81b64d)}
  const gate=course.gates.find(g=>g.id===(selectedGate||course.sequence[latest.next]));if(!gate)return;
  const end=new THREE.Vector3(...gate.center),start=end.clone().addScaledVector(new THREE.Vector3(...gate.normal),-2);
  nextGroup.add(new THREE.ArrowHelper(new THREE.Vector3(...gate.normal),start,2.5,0xf4c96b,.45,.24));
 }
 function size(){const w=Math.max(1,host.clientWidth),h=Math.max(1,host.clientHeight);renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix()}
 const observer=new ResizeObserver(size);observer.observe(host);size();
 function resetCamera(){camera.position.set(78,44,100);controls.target.set(50,4,48);controls.update()}
 /** @param {*} next @param {string|null} [selected] */
 function configure(next,selected=null){
  course=next;selectedGate=selected;previousNext=-1;
  while(equipment.children.length){const object=equipment.children[0];equipment.remove(object);disposeObject(object)}gateMaterials.clear();
  for(const gate of course.gates){const visual=buildGateObject(gate);equipment.add(visual.object);gateMaterials.set(gate.id,[visual.material])}
  body.scale.setScalar(course.drone.radius/.245);envelope.geometry.dispose();envelope.geometry=new THREE.SphereGeometry(course.drone.radius,18,12);envelope.scale.setScalar(.245/course.drone.radius);
 }
 configure(course);resetCamera();
 function draw(){
  raf=requestAnimationFrame(draw);
  if(latest){
   const alpha=Math.min(1,(performance.now()-receivedAt)/100),p=latest.position.map((v,i)=>previous?previous.position[i]+(v-previous.position[i])*alpha:v);
   body.position.set(...p);body.rotation.y=-latest.yaw;body.visible=mode!=='first';
   markers();
   const direction=new THREE.Vector3(Math.sin(latest.yaw),0,-Math.cos(latest.yaw)),at=new THREE.Vector3(...p);
   if(mode==='first'){camera.position.copy(at).add(new THREE.Vector3(0,.08,0));camera.lookAt(at.clone().addScaledVector(direction,10))}
   else if(mode==='follow'){camera.position.copy(at).addScaledVector(direction,-4).add(new THREE.Vector3(0,1.8,0));camera.lookAt(at.clone().addScaledVector(direction,3))}
   else if(mode==='top'){camera.position.set(p[0],65,p[2]+.01);camera.lookAt(p[0],0,p[2])}
   else controls.update();
  }else controls.update();
  renderer.render(scene,camera);
 }
 draw();
 return {
  configure,
  trajectory(frames,index){
   if(recordedFrames!==frames){recordedFrames=frames;path.geometry.dispose();path.geometry=new THREE.BufferGeometry().setFromPoints(frames?frames.map(frame=>new THREE.Vector3(...frame.position)):[]);trail=[];pathTick=-1}
   if(frames)path.geometry.setDrawRange(0,index+1);
  },
  update(state){
   if(!latest||state.episode!==latest.episode||state.tick<latest.tick||(recordedFrames&&Math.abs(state.tick-latest.tick)>1)){trail=[];pathTick=-1;previousNext=-1;previous=null}else previous=latest;
   latest=state;receivedAt=performance.now();
   if(!recordedFrames&&state.tick!==pathTick){pathTick=state.tick;trail.push(new THREE.Vector3(...state.position));if(trail.length>6000)trail.shift();path.geometry.dispose();path.geometry=new THREE.BufferGeometry().setFromPoints(trail)}
  },
  view(value){mode=value;controls.enabled=value==='orbit';roofVisible();if(value==='orbit')resetCamera()},
  roof(value){showRoof=value;roofVisible()},
  envelope(value){envelope.visible=value},
  resetCamera,
  dispose(){disposed=true;cancelAnimationFrame(raf);observer.disconnect();controls.dispose();disposeObject(scene);renderer.dispose();renderer.domElement.remove()}
 };
}
function disposeObject(object){object.traverse(node=>{node.geometry?.dispose();const mats=Array.isArray(node.material)?node.material:[node.material];for(const material of mats)if(material){for(const value of Object.values(material))if(value?.isTexture)value.dispose();material.dispose()}})}
