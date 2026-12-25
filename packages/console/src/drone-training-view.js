import {landscape} from './training-landscape';
import {fieldLayout,fieldMaterial,finishBeacon} from './training-field';
import * as THREE from 'three';
import {cameraPose} from '../../world/src/drone-training/camera-pose';
import {planRoute} from '../../world/src/drone-training/navigation';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import hallUrl from '../assets/drone-training/hall.glb';
import Core from '../../scene-core/src/index.js';
import {createTrainingAssetLibrary} from './scene-editor/hall-view';
import {assetBytes} from './scene-editor/storage';
import {sampleBaseline} from './drone-replay.mjs';
import {simplifyHallNets} from './drone-hall-net.mjs';
import {buildGateObject} from './drone-equipment.mjs';

// Render only; pose, contacts, course progress and time always come from World.
export function createTrainingView(host,initialCourse,onReady,onError){
 let course=null,outdoors=false;
 const renderer=new THREE.WebGLRenderer({antialias:true,alpha:false});
 renderer.setClearColor(0x111b29);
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
 body.scale.setScalar(initialCourse.drone.radius/.245);scene.add(body);
 const envelope=new THREE.Mesh(new THREE.SphereGeometry(initialCourse.drone.radius,18,12),new THREE.MeshBasicMaterial({color:0xc5cdff,wireframe:true,transparent:true,opacity:.45}));body.add(envelope);envelope.scale.setScalar(.245/initialCourse.drone.radius);envelope.visible=false;
 const nextGroup=new THREE.Group(),equipment=new THREE.Group(),environment=new THREE.Group();scene.add(nextGroup,equipment,environment);const library=createTrainingAssetLibrary(assetBytes);let environmentKey='',environmentGeneration=0,environmentReady=false,hallModel=null,hallLoading=false,hallRoofs=[],sceneRoofs=[];
 const pathMaterial=new THREE.LineBasicMaterial({color:0xa7b4ff,transparent:true,opacity:.65});
 // Mirror the ring so even a wrapped trail can be drawn as one line strip.
 const trailCapacity=6000,trailGeometry=new THREE.BufferGeometry();
 const positions=new THREE.BufferAttribute(new Float32Array(trailCapacity*2*3),3).setUsage(THREE.DynamicDrawUsage);
 trailGeometry.setAttribute('position',positions);trailGeometry.setDrawRange(0,0);
 const path=new THREE.Line(trailGeometry,pathMaterial);path.frustumCulled=false;scene.add(path);
 let trailWrite=0,trailLength=0;
 function appendTrail(position){
  for(const offset of [trailWrite,trailWrite+trailCapacity]){
   positions.setXYZ(offset,...position);positions.addUpdateRange(offset*3,3);
  }
  positions.needsUpdate=true;
  trailWrite=(trailWrite+1)%trailCapacity;trailLength=Math.min(trailCapacity,trailLength+1);
  trailGeometry.setDrawRange(trailLength===trailCapacity?trailWrite:0,trailLength);
 }
 const referencePath=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineDashedMaterial({color:0x67d8b7,dashSize:.45,gapSize:.3,transparent:true,opacity:.9}));
 const ghost=new THREE.Mesh(new THREE.SphereGeometry(initialCourse.drone.radius,16,10),new THREE.MeshBasicMaterial({color:0x67d8b7,wireframe:true,transparent:true,opacity:.85}));
 const impact=new THREE.Mesh(new THREE.SphereGeometry(initialCourse.drone.radius+.08,16,10),new THREE.MeshBasicMaterial({color:0xff897a,wireframe:true}));
 scene.add(referencePath,ghost,impact);referencePath.visible=false;ghost.visible=false;impact.visible=false;let referenceFrames=null;
 const plannedPath=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineDashedMaterial({color:0x79b9e6,dashSize:.3,gapSize:.2}));scene.add(plannedPath);let plannedCourse=null;
 let recordedFrames=null;
 let disposed=false,raf=null,selectedGate=null,mode='follow',showRoof=true,latest=null,receivedAt=0,previousNext=-1,models=[],gateMaterials=new Map(),pathTick=-1,interpolationMs=100;
 const from=new THREE.Vector3(),to=new THREE.Vector3(),direction=new THREE.Vector3();
 const right=new THREE.Vector3(),up=new THREE.Vector3(),back=new THREE.Vector3(),lookTarget=new THREE.Vector3(),basis=new THREE.Matrix4();
 const rotationFrom=new THREE.Quaternion(),rotationTo=new THREE.Quaternion(),nextRotation=new THREE.Quaternion();
 let fromElapsed=0,interpolating=false;
 function blend(now){return interpolating?Math.min(1,(now-receivedAt)/interpolationMs):1}
 function invalidate(){if(!disposed&&raf===null)raf=requestAnimationFrame(draw)}
 controls.addEventListener('change',invalidate);
 renderer.domElement.addEventListener('webglcontextrestored',invalidate);
 function roofVisible(){for(const model of models)model.visible=showRoof&&mode!=='top'&&mode!=='orbit'}
 function loadHall(){
  environment.visible=false;models=hallRoofs;
  if(hallModel){hallModel.visible=true;host.dataset.hallVisible='true';roofVisible();onReady();return}
  if(hallLoading)return;hallLoading=true;
  new GLTFLoader().load(hallUrl,gltf=>{
   if(disposed){disposeObject(gltf.scene);return}
   hallLoading=false;hallModel=gltf.scene;simplifyHallNets(hallModel);invalidate();hallModel.position.set(50,0,50);hallModel.visible=!course.sceneDocument;scene.add(hallModel);host.dataset.hallVisible=String(hallModel.visible);
   hallModel.traverse(node=>{const id=node.userData?.threebox?.entityId;if(id&&(id.startsWith('roof-')||id.startsWith('truss-')||id.startsWith('light-housing-')||id.startsWith('light-diffuser-')))hallRoofs.push(node);if(id&&/^(circle|square)-gate-\d+$/.test(id))node.visible=false});
   if(!course.sceneDocument){models=hallRoofs;previousNext=-1;roofVisible();onReady()}
  },undefined,()=>{hallLoading=false;if(!disposed&&!course.sceneDocument)onError('训练场模型加载失败，请关闭训练后重试。')});
 }

 function markers(){
  if(!latest||previousNext===latest.next)return;previousNext=latest.next;
  while(nextGroup.children.length){const o=nextGroup.children[0];nextGroup.remove(o);disposeObject(o)}
  for(const [id,mats] of gateMaterials){const i=course.sequence.indexOf(id);for(const m of mats){
   m.userData.passed=i>=0&&i<latest.next;
   m.color.set((selectedGate?selectedGate===id:i===latest.next)?0xf4c96b:m.userData.passed?0x8b9ef4:0x81b64d);
  }}
  const gate=course.gates.find(g=>g.id===(selectedGate||course.sequence[latest.next]));if(!gate)return;
  const end=new THREE.Vector3(...gate.center),start=end.clone().addScaledVector(new THREE.Vector3(...gate.normal),-2);
  nextGroup.add(new THREE.ArrowHelper(new THREE.Vector3(...gate.normal),start,2.5,0xf4c96b,.45,.24));
 }
 // Keep the chase camera clear as it passes through a completed gate.
 // Use the gate plane so a large or off-centre aperture fades consistently.
 function fadePassedGates(){
  for(const gate of course.gates){
   const [material]=gateMaterials.get(gate.id);
   const [x,y,z]=gate.center,[nx,ny,nz]=gate.normal;
   const d=(camera.position.x-x)*nx+(camera.position.y-y)*ny+(camera.position.z-z)*nz;
   const opacity=mode==='follow'&&material.userData.passed
    ?THREE.MathUtils.smoothstep(Math.abs(d),.35,3.5):1;
   if(material.transparent!==(opacity<1)){
    material.transparent=opacity<1;material.depthWrite=!material.transparent;
    material.needsUpdate=true;
   }
   material.opacity=opacity;
  }
 }
 let flightScale=1,flying=false,measurementFrame=null,sampleMs=0,sampleFrames=0;
 function updateProjection(){
  // Preserve the horizontal view of the approach in portrait follow mode.
  const halfWidth=Math.tan(THREE.MathUtils.degToRad(58/2))*.75;
  camera.fov=mode==='follow'?THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2*Math.atan(halfWidth/camera.aspect)),58,84):58;
  camera.updateProjectionMatrix();
 }
 function size(){
  const w=Math.max(1,host.clientWidth),h=Math.max(1,host.clientHeight);
  // Bound fragment work on large and high-density displays.
  const ratio=Math.min(window.devicePixelRatio||1,1.5,Math.sqrt(1200000/(w*h)));
  renderer.setDrawingBufferSize(w,h,ratio*(flying?flightScale:1));camera.aspect=w/h;updateProjection();invalidate();
 }
 // Sample the next animation opportunity after a draw, excluding time spent
 // waiting for World snapshots. Limit the weight of isolated long stalls.
 function adaptFlightResolution(dt){
  if(!flying||document.hidden||dt<=0)return;
  sampleMs+=Math.min(250,dt);sampleFrames++;
  if(sampleMs<750||sampleFrames<6)return;
  const average=sampleMs/sampleFrames;
  let scale=flightScale;
  if(average>34)scale=Math.max(.45,flightScale*Math.sqrt(24/average));
  else if(average<19&&flightScale<1){
   if(sampleMs<3000)return;
   scale=Math.min(1,flightScale+.08);
  }
  sampleMs=0;sampleFrames=0;
  if(scale!==flightScale){flightScale=scale;size()}
 }
 const observer=new ResizeObserver(size);observer.observe(host);size();
 function resetCamera(){const points=[course.spawn,...course.gates.map(g=>g.center),...(course.finish?[course.finish.center]:[]),...(recordedFrames?recordedFrames.map(f=>f.position):[])],box=new THREE.Box3().setFromPoints(points.map(p=>new THREE.Vector3(...p))),at=box.getCenter(new THREE.Vector3()),span=Math.max(15,box.getSize(new THREE.Vector3()).length());camera.position.copy(at).add(new THREE.Vector3(span*.7,span*.8,span));controls.target.copy(at);controls.maxDistance=Math.max(105,span*4);controls.update()}
 /** @param {*} next @param {string|null} [selected] */
 function configure(next,selected=null){
  invalidate();selectedGate=selected;previousNext=-1;
  if(next===course)return;
  course=next;
  while(equipment.children.length){const object=equipment.children[0];equipment.remove(object);disposeObject(object)}gateMaterials.clear();
  for(const gate of course.gates){
   const visual=buildGateObject(gate,!course.sceneDocument||gate.suspensionHeight!==undefined);
   equipment.add(visual.object);gateMaterials.set(gate.id,[visual.material]);
  }
  if(course.finish){const finish=finishBeacon(course.finish.radius);finish.position.set(...course.finish.center);equipment.add(finish)}
  const layout=fieldLayout(course.sceneDocument);
  scene.background=layout?new THREE.Color(0x93b5c5):null;
  outdoors=!!layout?.outdoors;
  scene.fog=layout?new THREE.Fog(outdoors?0xc9dedc:0x93b5c5):null;
  if(course.sceneDocument){if(hallModel)hallModel.visible=false;host.dataset.hallVisible='false';environment.visible=true;models=sceneRoofs;loadEnvironment(course.sceneDocument,layout)}else loadHall();
  body.scale.setScalar(course.drone.radius/.245);envelope.geometry.dispose();envelope.geometry=new THREE.SphereGeometry(course.drone.radius,18,12);envelope.scale.setScalar(.245/course.drone.radius);
 }
 configure(initialCourse);resetCamera();

 function loadEnvironment(document,layout){
  const key=JSON.stringify(document);if(key===environmentKey){if(environmentReady)onReady();roofVisible();return}environmentKey=key;environmentReady=false;const epoch=++environmentGeneration;
  for(const child of [...environment.children]){environment.remove(child);if(!child.userData.sharedEnvironment)disposeObject(child)}sceneRoofs=[];models=sceneRoofs;
  const hierarchy=Core.buildHierarchyIndex(document),replaced=new Set(document.droneTraining.gates.flatMap(g=>[g.entityId,...hierarchy.descendants(g.entityId)]));
  if(layout?.outdoors)environment.add(landscape(layout));
  const floor=new THREE.Mesh(new THREE.PlaneGeometry(document.world.worldSize,document.world.worldSize),layout?fieldMaterial(layout):new THREE.MeshStandardMaterial({color:0x646d70,roughness:.95}));floor.rotation.x=-Math.PI/2;floor.position.set(document.world.worldSize/2,-.015,document.world.worldSize/2);environment.add(floor);
  library.retain(new Set(Object.keys(document.assets)));
  const pending=[];
  for(const entity of document.entities){
   if(hierarchy.isHidden(entity.id)||replaced.has(entity.id))continue;
   const frame=new THREE.Group();frame.position.set(...entity.position);frame.rotation.y=entity.rotation;frame.userData.sharedEnvironment=!!entity.assetId;environment.add(frame);
   if(entity.config?.trainingRoof){models.push(frame);roofVisible()}
   if(entity.assetId)pending.push(library.instantiate(entity).then(object=>{if(!disposed&&epoch===environmentGeneration)frame.add(object)}));
   else if(!['group','waypoint'].includes(entity.kind)){const mesh=new THREE.Mesh(new THREE.BoxGeometry(...entity.size),new THREE.MeshStandardMaterial({color:entity.kind==='obstacle'?0x647e91:0x788572,roughness:.8}));mesh.position.y=entity.size[1]/2;frame.add(mesh)}
  }
  Promise.all(pending).then(()=>{if(!disposed&&epoch===environmentGeneration){environmentReady=true;invalidate();if(course.sceneDocument)onReady()}}).catch(error=>{if(!disposed&&epoch===environmentGeneration&&course.sceneDocument)onError('场景模型加载失败，请导入训练工程包，或登录后重试：'+error.message)});
 }
 function draw(now){
  raf=null;
  if(flying&&measurementFrame===null){
   measurementFrame=requestAnimationFrame(next=>{
    measurementFrame=null;
    adaptFlightResolution(next-now);
   });
  }
  if(latest){
   const alpha=blend(performance.now());
   body.position.lerpVectors(from,to,alpha);
   body.quaternion.slerpQuaternions(rotationFrom,rotationTo,alpha);
   direction.set(0,0,-1).applyQuaternion(body.quaternion);
   up.set(0,1,0).applyQuaternion(body.quaternion);
   if(alpha<1)invalidate();
   if(ghost.visible&&referenceFrames){
    const elapsed=fromElapsed+(latest.elapsed-fromElapsed)*alpha;
    ghost.position.fromArray(sampleBaseline(referenceFrames,elapsed).position);
   }
   body.visible=mode!=='first';
   if(course.navigation&&!recordedFrames){if(course!==plannedCourse){plannedCourse=course;const route=planRoute(course);plannedPath.geometry.dispose();plannedPath.geometry=new THREE.BufferGeometry().setFromPoints(route.available?[[course.spawn[0],course.takeoffHeight,course.spawn[2]],...route.points].map(p=>new THREE.Vector3(...p)):[]);plannedPath.computeLineDistances();host.dataset.plannedRoute=String(route.available)}plannedPath.visible=true}else plannedPath.visible=false;
   markers();
   const at=body.position;
   if(mode==='first')camera.up.copy(up);else camera.up.set(0,1,0);
   if(mode==='first'||mode==='follow'){
    camera.position.copy(at).addScaledVector(direction,mode==='first'?0:-4);
    camera.position.y+=mode==='first'?.08:1.8;
    camera.lookAt(lookTarget.copy(at).addScaledVector(direction,mode==='first'?10:3));
   }else if(mode==='top'){
    camera.position.set(at.x,Math.max(65,course.hall.max[1]+10,at.y+25),at.z+.01);
    camera.lookAt(at.x,0,at.z);
   }
   else controls.update();
   if(scene.fog)fadePassedGates();
  }else controls.update();
  if(scene.fog){
   const close=mode==='first'||mode==='follow';
   scene.fog.near=close?(outdoors?18:26):camera.far;
   scene.fog.far=close?(outdoors?165:48):camera.far+1;
  }
  renderer.render(scene,camera);
 }
 invalidate();
 return {
  configure,
  reference(frames,position){
   invalidate();
   if(referenceFrames!==frames){referenceFrames=frames;referencePath.geometry.dispose();referencePath.geometry=new THREE.BufferGeometry().setFromPoints(frames?frames.map(f=>new THREE.Vector3(...f.position)):[]);referencePath.computeLineDistances()}
   referencePath.visible=!!frames;ghost.visible=!!position;if(position)ghost.position.set(...position);host.dataset.baselineShown=String(!!frames);
  },
  collision(position){invalidate();impact.visible=!!position;if(position)impact.position.set(...position);host.dataset.collisionShown=String(!!position)},
  trajectory(frames,index){
   invalidate();
   if(recordedFrames!==frames){
    if(recordedFrames)path.geometry.dispose();
    recordedFrames=frames;trailWrite=trailLength=0;pathTick=-1;trailGeometry.setDrawRange(0,0);
    path.geometry=frames?new THREE.BufferGeometry().setFromPoints(frames.map(frame=>new THREE.Vector3(...frame.position))):trailGeometry;
   }
   if(frames)path.geometry.setDrawRange(0,index+1);
  },
  update(state,options={}){
   const now=performance.now();
   const reset=options.instant||!latest||state.episode!==latest.episode||state.tick<latest.tick||(recordedFrames&&Math.abs(state.tick-latest.tick)>1);
   const active=state.status==='running'&&!options.instant;
   if(active!==flying){
    cancelAnimationFrame(measurementFrame);measurementFrame=null;flying=active;sampleMs=0;sampleFrames=0;
    if(flightScale!==1)size();
   }
   const pose=cameraPose(state,{mount:[0,0,0],yaw:0,pitch:0});
   nextRotation.setFromRotationMatrix(basis.makeBasis(right.fromArray(pose.right),up.fromArray(pose.up),back.fromArray(pose.forward).negate()));
   if(reset){
    rotationFrom.copy(nextRotation);rotationTo.copy(nextRotation);
    trailWrite=trailLength=0;pathTick=-1;previousNext=-1;
    to.fromArray(state.position);from.copy(to);fromElapsed=state.elapsed;interpolating=false;
   }else if(state.tick!==latest.tick||state.position.some((v,i)=>v!==latest.position[i])||!rotationTo.equals(nextRotation)){
    // A command response can arrive between polls. Continue from the current
    // interpolated pose instead of jumping ahead to the previous target.
    const alpha=blend(now);
    from.lerp(to,alpha);fromElapsed+=(latest.elapsed-fromElapsed)*alpha;
    to.fromArray(state.position);
    rotationFrom.slerp(rotationTo,alpha);rotationTo.copy(nextRotation);
    interpolating=!from.equals(to)||rotationFrom.angleTo(rotationTo)>1e-5||(ghost.visible&&fromElapsed!==state.elapsed);
    interpolationMs=options.intervalMs||100;
    // A remote baseline may deliver several 50 ms simulation ticks together.
    if(state.baseline&&active&&!recordedFrames&&latest.status==='running'){
     interpolationMs=Math.max(50,Math.min(350,(state.tick-latest.tick)*50));
    }
    receivedAt=now;
   }
   latest=state;invalidate();
   if(!recordedFrames&&state.tick!==pathTick){pathTick=state.tick;appendTrail(state.position)}
  },
  view(value){invalidate();mode=value;updateProjection();controls.enabled=value==='orbit';roofVisible();if(value==='orbit')resetCamera()},
  roof(value){invalidate();showRoof=value;roofVisible()},
  envelope(value){invalidate();envelope.visible=value},
  resetCamera,
  dispose(){disposed=true;cancelAnimationFrame(raf);cancelAnimationFrame(measurementFrame);observer.disconnect();controls.dispose();environmentGeneration++;scene.remove(environment);for(const child of [...environment.children])if(!child.userData.sharedEnvironment)disposeObject(child);library.dispose();if(recordedFrames)trailGeometry.dispose();disposeObject(scene);renderer.domElement.removeEventListener('webglcontextrestored',invalidate);renderer.dispose();renderer.domElement.remove()}
 };
}
function disposeObject(object){object.traverse(node=>{node.geometry?.dispose();const mats=Array.isArray(node.material)?node.material:[node.material];for(const material of mats)if(material){for(const value of Object.values(material))if(value?.isTexture)value.dispose();material.dispose()}})}
