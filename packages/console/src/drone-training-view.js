import * as THREE from 'three';
import {cameraPose} from '../../world/src/drone-training/camera-pose';
import {planRoute} from '../../world/src/drone-training/navigation';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import hallUrl from '../assets/drone-training/hall.glb';
import Core from '../../scene-core/src/index.js';
import {createAssetLibrary} from './scene-editor/asset-visual.mjs';
import {assetBytes} from './scene-editor/storage';
import {sampleBaseline} from './drone-replay.mjs';
import {buildGateObject} from './drone-equipment.mjs';

// Render only; pose, contacts, course progress and time always come from World.
export function createTrainingView(host,course,onReady,onError){
 const renderer=new THREE.WebGLRenderer({antialias:true,alpha:false});
 renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));renderer.setClearColor(0x111b29);
 renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;
 renderer.domElement.setAttribute('aria-label','无人机训练场三维视图');host.appendChild(renderer.domElement);
 const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(58,1,.08,2000);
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
 const nextGroup=new THREE.Group(),equipment=new THREE.Group(),environment=new THREE.Group();scene.add(nextGroup,equipment,environment);const library=createAssetLibrary(assetBytes);let environmentKey='',environmentGeneration=0,environmentReady=false,hallModel=null,hallLoading=false,hallRoofs=[],sceneRoofs=[];
 const pathMaterial=new THREE.LineBasicMaterial({color:0xa7b4ff,transparent:true,opacity:.65});
 let path=new THREE.Line(new THREE.BufferGeometry(),pathMaterial);scene.add(path);
 const referencePath=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineDashedMaterial({color:0x67d8b7,dashSize:.45,gapSize:.3,transparent:true,opacity:.9}));
 const ghost=new THREE.Mesh(new THREE.SphereGeometry(course.drone.radius,16,10),new THREE.MeshBasicMaterial({color:0x67d8b7,wireframe:true,transparent:true,opacity:.85}));
 const impact=new THREE.Mesh(new THREE.SphereGeometry(course.drone.radius+.08,16,10),new THREE.MeshBasicMaterial({color:0xff897a,wireframe:true}));
 scene.add(referencePath,ghost,impact);referencePath.visible=false;ghost.visible=false;impact.visible=false;let referenceFrames=null;
 const plannedPath=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineDashedMaterial({color:0x79b9e6,dashSize:.3,gapSize:.2}));scene.add(plannedPath);let plannedCourse=null;
 let recordedFrames=null;
 let disposed=false,raf,selectedGate=null,mode='follow',showRoof=true,latest=null,previous=null,receivedAt=0,previousNext=-1,models=[],gateMaterials=new Map(),pathTick=-1,trail=[],interpolationMs=100;
 function roofVisible(){for(const model of models)model.visible=showRoof&&mode!=='top'&&mode!=='orbit'}
 function loadHall(){
  environment.visible=false;models=hallRoofs;
  if(hallModel){hallModel.visible=true;host.dataset.hallVisible='true';roofVisible();onReady();return}
  if(hallLoading)return;hallLoading=true;
  new GLTFLoader().load(hallUrl,gltf=>{
   if(disposed){disposeObject(gltf.scene);return}
   hallLoading=false;hallModel=gltf.scene;hallModel.position.set(50,0,50);hallModel.visible=!course.sceneDocument;scene.add(hallModel);host.dataset.hallVisible=String(hallModel.visible);
   hallModel.traverse(node=>{const id=node.userData?.threebox?.entityId;if(id&&(id.startsWith('roof-')||id.startsWith('truss-')||id.startsWith('light-housing-')||id.startsWith('light-diffuser-')))hallRoofs.push(node);if(id&&/^(circle|square)-gate-\d+$/.test(id))node.visible=false});
   if(!course.sceneDocument){models=hallRoofs;previousNext=-1;roofVisible();onReady()}
  },undefined,()=>{hallLoading=false;if(!disposed&&!course.sceneDocument)onError('训练场模型加载失败，请关闭训练后重试。')});
 }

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
 function resetCamera(){const points=[course.spawn,...course.gates.map(g=>g.center),...(course.finish?[course.finish.center]:[]),...(recordedFrames?recordedFrames.map(f=>f.position):[])],box=new THREE.Box3().setFromPoints(points.map(p=>new THREE.Vector3(...p))),at=box.getCenter(new THREE.Vector3()),span=Math.max(15,box.getSize(new THREE.Vector3()).length());camera.position.copy(at).add(new THREE.Vector3(span*.7,span*.8,span));controls.target.copy(at);controls.maxDistance=Math.max(105,span*4);controls.update()}
 /** @param {*} next @param {string|null} [selected] */
 function configure(next,selected=null){
  course=next;selectedGate=selected;previousNext=-1;
  while(equipment.children.length){const object=equipment.children[0];equipment.remove(object);disposeObject(object)}gateMaterials.clear();
  for(const gate of course.gates){const visual=buildGateObject(gate,!course.sceneDocument);equipment.add(visual.object);gateMaterials.set(gate.id,[visual.material])}
  if(course.finish){const finish=new THREE.Mesh(new THREE.SphereGeometry(course.finish.radius,24,16),new THREE.MeshBasicMaterial({color:0xf4c96b,wireframe:true,transparent:true,opacity:.65}));finish.position.set(...course.finish.center);equipment.add(finish)}
  if(course.sceneDocument){if(hallModel)hallModel.visible=false;host.dataset.hallVisible='false';environment.visible=true;models=sceneRoofs;loadEnvironment(course.sceneDocument)}else loadHall();
  body.scale.setScalar(course.drone.radius/.245);envelope.geometry.dispose();envelope.geometry=new THREE.SphereGeometry(course.drone.radius,18,12);envelope.scale.setScalar(.245/course.drone.radius);
 }
 configure(course);resetCamera();

 function loadEnvironment(document){
  const key=JSON.stringify(document);if(key===environmentKey){if(environmentReady)onReady();roofVisible();return}environmentKey=key;environmentReady=false;const epoch=++environmentGeneration;
  for(const child of [...environment.children]){environment.remove(child);if(!child.userData.sharedEnvironment)disposeObject(child)}sceneRoofs=[];models=sceneRoofs;
  const hierarchy=Core.buildHierarchyIndex(document),replaced=new Set(document.droneTraining.gates.flatMap(g=>[g.entityId,...hierarchy.descendants(g.entityId)]));
  const floor=new THREE.Mesh(new THREE.PlaneGeometry(document.world.worldSize,document.world.worldSize),new THREE.MeshStandardMaterial({color:0x646d70,roughness:.95}));floor.rotation.x=-Math.PI/2;floor.position.set(document.world.worldSize/2,-.015,document.world.worldSize/2);environment.add(floor);
  library.retain(new Set(Object.keys(document.assets)));
  const pending=[];
  for(const entity of document.entities){
   if(hierarchy.isHidden(entity.id)||replaced.has(entity.id))continue;
   const frame=new THREE.Group();frame.position.set(...entity.position);frame.rotation.y=entity.rotation;frame.userData.sharedEnvironment=!!entity.assetId;environment.add(frame);
   if(entity.config?.trainingRoof){models.push(frame);roofVisible()}
   if(entity.assetId)pending.push(library.instantiate(entity).then(object=>{if(!disposed&&epoch===environmentGeneration)frame.add(object)}));
   else if(!['group','waypoint'].includes(entity.kind)){const mesh=new THREE.Mesh(new THREE.BoxGeometry(...entity.size),new THREE.MeshStandardMaterial({color:entity.kind==='obstacle'?0x647e91:0x788572,roughness:.8}));mesh.position.y=entity.size[1]/2;frame.add(mesh)}
  }
  Promise.all(pending).then(()=>{if(!disposed&&epoch===environmentGeneration){environmentReady=true;if(course.sceneDocument)onReady()}}).catch(error=>{if(!disposed&&epoch===environmentGeneration&&course.sceneDocument)onError('场景模型加载失败，请导入训练工程包，或登录后重试：'+error.message)});
 }
 function draw(){
  raf=requestAnimationFrame(draw);
  if(latest){
   const alpha=Math.min(1,(performance.now()-receivedAt)/interpolationMs),p=latest.position.map((v,i)=>previous?previous.position[i]+(v-previous.position[i])*alpha:v);
   body.position.set(...p);if(ghost.visible&&referenceFrames){const elapsed=previous?previous.elapsed+(latest.elapsed-previous.elapsed)*alpha:latest.elapsed;ghost.position.set(...sampleBaseline(referenceFrames,elapsed).position)}const pose=cameraPose({...latest,position:p},{mount:[0,0,0],yaw:0,pitch:0});const frameMatrix=new THREE.Matrix4().makeBasis(new THREE.Vector3(...pose.right),new THREE.Vector3(...pose.up),new THREE.Vector3(...pose.forward).negate());body.quaternion.setFromRotationMatrix(frameMatrix);body.visible=mode!=='first';
   if(course.navigation&&!recordedFrames){if(course!==plannedCourse){plannedCourse=course;const route=planRoute(course);plannedPath.geometry.dispose();plannedPath.geometry=new THREE.BufferGeometry().setFromPoints(route.available?[[course.spawn[0],course.takeoffHeight,course.spawn[2]],...route.points].map(p=>new THREE.Vector3(...p)):[]);plannedPath.computeLineDistances();host.dataset.plannedRoute=String(route.available)}plannedPath.visible=true}else plannedPath.visible=false;
   markers();
   const direction=new THREE.Vector3(...pose.forward),at=new THREE.Vector3(...p);
   camera.up.set(...(mode==='first'?pose.up:[0,1,0]));
   if(mode==='first'){camera.position.copy(at).add(new THREE.Vector3(0,.08,0));camera.lookAt(at.clone().addScaledVector(direction,10))}
   else if(mode==='follow'){camera.position.copy(at).addScaledVector(direction,-4).add(new THREE.Vector3(0,1.8,0));camera.lookAt(at.clone().addScaledVector(direction,3))}
   else if(mode==='top'){camera.position.set(p[0],Math.max(65,course.hall.max[1]+10,p[1]+25),p[2]+.01);camera.lookAt(p[0],0,p[2])}
   else controls.update();
  }else controls.update();
  renderer.render(scene,camera);
 }
 draw();
 return {
  configure,
  reference(frames,position){
   if(referenceFrames!==frames){referenceFrames=frames;referencePath.geometry.dispose();referencePath.geometry=new THREE.BufferGeometry().setFromPoints(frames?frames.map(f=>new THREE.Vector3(...f.position)):[]);referencePath.computeLineDistances()}
   referencePath.visible=!!frames;ghost.visible=!!position;if(position)ghost.position.set(...position);host.dataset.baselineShown=String(!!frames);
  },
  collision(position){impact.visible=!!position;if(position)impact.position.set(...position);host.dataset.collisionShown=String(!!position)},
  trajectory(frames,index){
   if(recordedFrames!==frames){recordedFrames=frames;path.geometry.dispose();path.geometry=new THREE.BufferGeometry().setFromPoints(frames?frames.map(frame=>new THREE.Vector3(...frame.position)):[]);trail=[];pathTick=-1}
   if(frames)path.geometry.setDrawRange(0,index+1);
  },
  update(state,options={}){
   interpolationMs=options.intervalMs||100;
   if(options.instant||!latest||state.episode!==latest.episode||state.tick<latest.tick||(recordedFrames&&Math.abs(state.tick-latest.tick)>1)){trail=[];pathTick=-1;previousNext=-1;previous=null}else previous=latest;
   latest=state;receivedAt=performance.now();
   if(!recordedFrames&&state.tick!==pathTick){pathTick=state.tick;trail.push(new THREE.Vector3(...state.position));if(trail.length>6000)trail.shift();path.geometry.dispose();path.geometry=new THREE.BufferGeometry().setFromPoints(trail)}
  },
  view(value){mode=value;controls.enabled=value==='orbit';roofVisible();if(value==='orbit')resetCamera()},
  roof(value){showRoof=value;roofVisible()},
  envelope(value){envelope.visible=value},
  resetCamera,
  dispose(){disposed=true;cancelAnimationFrame(raf);observer.disconnect();controls.dispose();environmentGeneration++;scene.remove(environment);for(const child of [...environment.children])if(!child.userData.sharedEnvironment)disposeObject(child);library.dispose();disposeObject(scene);renderer.dispose();renderer.domElement.remove()}
 };
}
function disposeObject(object){object.traverse(node=>{node.geometry?.dispose();const mats=Array.isArray(node.material)?node.material:[node.material];for(const material of mats)if(material){for(const value of Object.values(material))if(value?.isTexture)value.dispose();material.dispose()}})}
