import {landscape} from '../training-landscape';
import {fieldLayout,fieldMaterial,finishBeacon} from '../training-field';
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {TransformControls} from 'three/addons/controls/TransformControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import core from '../../../scene-core/src/index.js';
import {buildGateObject} from '../drone-equipment.mjs';
import {createTrainingOverlay} from './training-overlay';
import {createTrainingAssetLibrary,frameHall} from './hall-view';
import {placement} from './training-route';
import heading from '../vehicle-heading.js';
import {assetBytes} from './storage';

function disposeTree(object,shared=false){object.traverse(o=>{if(!o.isMesh&&!o.isLine)return;if(shared||!o.userData.sharedSceneAsset){o.geometry?.dispose();for(const m of Array.isArray(o.material)?o.material:[o.material]){if(!m)continue;for(const value of Object.values(m))if(value?.isTexture)value.dispose();m.dispose()}}})}
export async function measureGLB(bytes){const gltf=await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');try{const size=new THREE.Box3().setFromObject(gltf.scene).getSize(new THREE.Vector3());return [size.x,size.y,size.z].map(n=>Math.max(.1,n))}finally{disposeTree(gltf.scene,true)}}
export function createEditorViewport(canvas,onSelect,onTransform,onError){
 const renderer=new THREE.WebGLRenderer({canvas,antialias:true});renderer.setPixelRatio(Math.min(2,window.devicePixelRatio));renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;
 const scene=new THREE.Scene();scene.background=new THREE.Color(0x182331);const camera=new THREE.PerspectiveCamera(45,1,.1,2000);camera.position.set(90,110,95);
 const orbit=new OrbitControls(camera,canvas);orbit.enableDamping=true;orbit.maxPolarAngle=Math.PI*.49;orbit.target.set(0,0,0);orbit.update();
 scene.add(new THREE.HemisphereLight(0xc5d8f1,0x68746a,2.5));const light=new THREE.DirectionalLight(0xfff2dc,3);light.position.set(-40,80,20);scene.add(light);
 const ground=new THREE.Mesh(new THREE.PlaneGeometry(1,1),new THREE.MeshStandardMaterial({color:0x354f54,roughness:1}));ground.rotation.x=-Math.PI/2;ground.position.y=-.05;scene.add(ground);
 const originalGround=ground.material;
 ground.receiveShadow=true;
 light.shadow.mapSize.set(1536,1536);
 light.shadow.bias=-.00025;
 scene.add(light.target);
 let fieldKey=null,scenery=null;
 function updateField(layout){
  const key=layout?JSON.stringify(layout):null;
  if(key===fieldKey)return;
  if(fieldKey){ground.material.map.dispose();ground.material.dispose()}
  if(scenery){scene.remove(scenery);disposeTree(scenery);scenery=null}
  if(layout?.outdoors){
   scenery=landscape(layout);
   scenery.position.set(-center,0,-center);
   scene.add(scenery);
  }
  fieldKey=key;
  ground.material=layout?fieldMaterial(layout):originalGround;
  grid.visible=!layout;
  control.setSize(layout ? .48 : .8);
 }
 let grid=new THREE.GridHelper(100,20,0x89a6ac,0x52696e);grid.position.y=.02;scene.add(grid);
 const control=new TransformControls(camera,canvas);const controlHelper=control.getHelper();scene.add(controlHelper);control.setTranslationSnap(1);control.setRotationSnap(Math.PI/12);control.setScaleSnap(.1);control.setSize(.8);
 const selectionBounds=new THREE.Box3(),selection=new THREE.Box3Helper(selectionBounds,0xb7b0ff);selection.visible=false;scene.add(selection);
 const objects=new Map(),library=createTrainingAssetLibrary(assetBytes);const proxyRoot=new THREE.Group(),taskRoot=new THREE.Group();scene.add(proxyRoot,taskRoot);
 let doc=null,hierarchy=null,editEnabled=true,selected=null,center=50,disposed=false,frame,dragging=false,run=false,trainingPreview=false,cutaway=false,pointerStart=null;
 const overlay=createTrainingOverlay(scene,camera,canvas,objects,disposeTree);
 let placing=null,placeCallback=null,snapping=true,snapStep=1,previewPose=null;
 const ghost=new THREE.Group();
 const ghostMaterial=new THREE.MeshBasicMaterial({color:0x7cf7e1,transparent:true,opacity:.58,depthWrite:false});
 scene.add(ghost);
 const ray=new THREE.Raycaster(),pointer=new THREE.Vector2();
 function fallback(e){const group=new THREE.Group(),colors={agent:0xb7b0ff,obstacle:0x9daea8,decoration:0x839993,warehouse:0xe0be83,site:0xe39b7c,sensor:0x7fc6ce,risk:0xc67d7b,terrain:0x819963};const material=new THREE.MeshStandardMaterial({color:colors[e.kind]||0x9daea8,roughness:.75,transparent:['risk','terrain'].includes(e.kind),opacity:['risk','terrain'].includes(e.kind)?.45:1});
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(...(e.kind==='group'?[.4,.4,.4]:e.size)),material);mesh.castShadow=!material.transparent;mesh.receiveShadow=true;mesh.position.y=e.size[1]/2;group.add(mesh);if(e.kind==='agent'){const front=new THREE.Mesh(new THREE.ConeGeometry(.5,1,3),new THREE.MeshStandardMaterial({color:0xf4eee2}));front.rotation.z=-Math.PI/2;front.position.set(e.size[0]/2+.3,e.size[1]*.7,0);group.add(front)}return group;
 }
 function make(e){const root=new THREE.Group();root.userData.entityId=e.id;root.userData.sceneEntity=e;const visual=fallback(e);root.add(visual);scene.add(root);const item={root,visual,loaded:false,key:JSON.stringify([e.kind,e.size,e.assetId,e.visual])};objects.set(e.id,item);
  if(e.assetId)library.instantiate(e).then(pivot=>{if(disposed||objects.get(e.id)!==item)return;root.remove(item.visual);disposeTree(item.visual);item.visual=pivot;item.loaded=true;root.add(pivot);refreshVisibility();if(selected)select(selected)}).catch(error=>{if(!disposed&&objects.get(e.id)===item){item.failed=true;refreshVisibility();onError('模型“'+e.name+'”加载失败，正在显示代理外形：'+error.message)}});
  return item;
 }
 function updateSelection(){selectionBounds.makeEmpty();if(!doc||!objects.has(selected))return;const ids=[selected,...hierarchy.descendants(selected)];for(const id of ids){const item=objects.get(id);if(item?.root.visible)selectionBounds.expandByObject(item.trainingVisual||item.root)}if(selectionBounds.isEmpty()){const position=objects.get(selected).root.getWorldPosition(new THREE.Vector3());selectionBounds.setFromCenterAndSize(position,new THREE.Vector3(.5,.5,.5))}}
 function refreshVisibility(){invalidate();if(!doc)return;const replaced=new Set(trainingPreview?(doc.droneTraining?.gates||[]).flatMap(g=>[g.entityId,...hierarchy.descendants(g.entityId)]):[]);for(const [id,item]of objects){item.root.visible=!hierarchy.isHidden(id);item.visual.visible=true;if(!item.loaded){const children=hierarchy.descendants(id).map(id=>objects.get(id)).filter(item=>item?.root.userData.sceneEntity.assetId),assembly=children.length>0&&children.every(item=>item.loaded);item.visual.visible=item.root.userData.sceneEntity.kind==='group'?id===selected&&!run:!assembly}}for(const [id,item]of objects)if(replaced.has(id)||item.trainingVisual||trainingPreview&&cutaway&&item.root.userData.sceneEntity.config?.trainingRoof&&id!==selected)item.visual.visible=false;const assets=[...objects.values()].filter(item=>item.root.userData.sceneEntity.assetId);canvas.dataset.sceneVisibleModels=String(assets.filter(item=>item.loaded&&item.root.visible&&item.visual.visible).length);canvas.dataset.sceneAssets=assets.some(item=>item.failed)?'failed':assets.every(item=>item.loaded)?'ready':'loading'}
 function select(id){selected=id;const item=objects.get(id);control.detach();selection.visible=!!item;refreshVisibility();if(item){updateSelection();if(!placing&&!run&&editEnabled&&!hierarchy.isLocked(id)&&!hierarchy.descendants(id).some(child=>hierarchy.isLocked(child)))control.attach(item.root)}}
 control.addEventListener('dragging-changed',e=>{dragging=e.value;orbit.enabled=!dragging});control.addEventListener('objectChange',()=>{const object=control.object;if(!object)return;const children=doc?hierarchy.descendants(object.userData.entityId):[];if(children.length&&control.getMode()==='scale'){const values=object.scale.toArray(),factor=values.reduce((a,b)=>Math.abs(b-1)>Math.abs(a-1)?b:a,1);object.scale.setScalar(Math.max(.001,factor))}if(children.length&&control.dragging){const base=object.userData.sceneEntity,factor=object.scale.x,delta=object.rotation.y-base.rotation,c=Math.cos(delta),s=Math.sin(delta);for(const id of children){const item=objects.get(id);if(!item)continue;const e=item.root.userData.sceneEntity,dx=(e.position[0]-base.position[0])*factor,dz=(e.position[2]-base.position[2])*factor;item.root.position.set(object.position.x+dx*c+dz*s,object.position.y+(e.position[1]-base.position[1])*factor,object.position.z-dx*s+dz*c);item.root.rotation.y=e.rotation+delta;item.root.scale.setScalar(factor)}}updateSelection();overlay.refresh()});
 control.addEventListener('mouseUp',()=>{const root=control.object;if(!root||!doc)return;const e=root.userData.sceneEntity;onTransform(e.id,{position:[root.position.x+center,root.position.y,root.position.z+center].map(n=>Math.round(n*1000)/1000),rotation:Math.atan2(Math.sin(root.rotation.y),Math.cos(root.rotation.y)),size:e.size.map((n,i)=>Math.max(.1,n*root.scale.getComponent(i)))})});
 function pointerRay(x,y){
  const r=canvas.getBoundingClientRect();
  pointer.set((x-r.left)/r.width*2-1,-(y-r.top)/r.height*2+1);
  ray.setFromCamera(pointer,camera);
 }
 function trainingPoint(shape,x,y){
  if(!trainingPreview||!doc?.droneTraining||!editEnabled)return null;
  pointerRay(x,y);
  const target=objects.get(doc.droneTraining[shape+'EntityId']);
  const height=target?target.root.position.y+(target.trainingVisual?.position.y||0):shape==='obstacle'?0:placement(doc,shape,[0,0,0]).center[1];
  const p=ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0,1,0),-height),new THREE.Vector3());
  if(!p)return null;
  const round=n=>snapping?Math.round(n):Math.round(n*100)/100;
  return [round(p.x+center),height,round(p.z+center)];
 }
 function groundPoint(x,y){
  pointerRay(x,y);
  const p=ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0,1,0),0),new THREE.Vector3());
  if(!p)return null;
  const round=n=>Math.round((snapping?Math.round(n/snapStep)*snapStep:n)*100)/100;
  return [round(p.x+center),0,round(p.z+center)];
 }
 function preview(shape,x,y){
  invalidate();
  if(!shape){leave();return}
  if(trainingPreview){overlay.preview(shape,trainingPoint(shape,x,y));return}
  const source=hierarchy.byId.get(shape),point=groundPoint(x,y);
  ghost.visible=!!source&&!!point&&point.every(n=>n>=0&&n<=center*2);
  if(!ghost.visible)return;
  // Reuse the original meshes, including the relative offsets of a group.
  // The ghost owns only its material, never the library's model geometries.
  if(!ghost.children.length){
   for(const id of [shape,...hierarchy.descendants(shape)]){
    const item=objects.get(id);
    if(!item?.root.visible)continue;
    item.root.updateWorldMatrix(true,true);
    item.visual.traverseVisible(o=>{
     if(!o.isMesh)return;
     const mesh=new THREE.Mesh(o.geometry,ghostMaterial);
     mesh.matrixAutoUpdate=false;
     mesh.matrix.copy(o.matrixWorld);
     ghost.add(mesh);
    });
   }
  }
  ghost.position.set(point[0]-source.position[0],0,point[2]-source.position[2]);
 }
 function move(e){if(placing)preview(placing,e.clientX,e.clientY)}
 function leave(){invalidate();overlay.preview(null);ghost.visible=false;ghost.clear()}
 function down(e){pointerStart=e.isPrimary&&e.button===0?{x:e.clientX,y:e.clientY}:null}
 function up(e){
  const start=pointerStart;pointerStart=null;
  if(previewPose||!start||!e.isPrimary||dragging||Math.hypot(e.clientX-start.x,e.clientY-start.y)>5)return;
  if(placing){
   const point=trainingPreview?trainingPoint(placing,e.clientX,e.clientY):groundPoint(e.clientX,e.clientY);
   if(point)placeCallback?.(placing,point);
   return;
  }
  if(control.axis)return;
  pointerRay(e.clientX,e.clientY);
  const badge=overlay.pick(ray);
  if(badge){onSelect(badge,e.ctrlKey||e.metaKey);return}
  const hits=ray.intersectObjects([...objects.values()].filter(o=>o.root.visible).map(o=>o.root),true);
  let object=hits.find(hit=>{
   for(let o=hit.object;o;o=o.parent)if(!o.visible)return false;
   return true;
  })?.object;
  while(object&&objects.get(object.userData.entityId)?.root!==object)object=object.parent;
  onSelect(object?.userData.entityId??null,e.ctrlKey||e.metaKey)
 }
 canvas.addEventListener('pointermove',move);canvas.addEventListener('pointerleave',leave);
 canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointerup',up);canvas.addEventListener('webglcontextlost',()=>onError('三维上下文已丢失，请导出或保存工程后重新打开编辑器'));
 function frameScene(resetAngle=false){
  const bounds=new THREE.Box3(),corners=[];
  for(const e of doc.entities){
   if(e.kind==='group'||hierarchy.isHidden(e.id))continue;
   const b=core.bounds(e);
   for(const x of [b.x,b.x+b.w])for(const z of [b.y,b.y+b.h])for(const y of [0,b.height]){
    const p=new THREE.Vector3(x-center,e.position[1]+y,z-center);
    bounds.expandByPoint(p);
    corners.push(p);
   }
  }
  if(bounds.isEmpty())return;
  // Fit the actual projected corners in both directions. A sphere around
  // the whole layout would leave large margins on flat or narrow scenes.
  const direction=resetAngle?new THREE.Vector3(90,110,95).normalize():camera.position.clone().sub(orbit.target).normalize();
  const right=new THREE.Vector3().crossVectors(camera.up,direction).normalize();
  const up=new THREE.Vector3().crossVectors(direction,right);
  const height=Math.max(1,canvas.clientHeight);
  const tan=Math.tan(THREE.MathUtils.degToRad(camera.fov/2));
  const side=tan*Math.max(1,canvas.clientWidth)/height*.88,bottom=tan*.88;
  const top=tan*Math.max(.25,.88-124/height); // leave room for preview actions
  const sphere=bounds.getBoundingSphere(new THREE.Sphere());
  let leftEdge=-Infinity,rightEdge=-Infinity,topEdge=-Infinity,bottomEdge=-Infinity;
  for(const p of corners){
   p.sub(sphere.center);
   const x=p.dot(right),y=p.dot(up),depth=p.dot(direction);
   leftEdge=Math.max(leftEdge,depth*side-x);
   rightEdge=Math.max(rightEdge,depth*side+x);
   topEdge=Math.max(topEdge,depth*top+y);
   bottomEdge=Math.max(bottomEdge,depth*bottom-y);
  }
  const distance=Math.max(1,(leftEdge+rightEdge)/(2*side),(topEdge+bottomEdge)/(top+bottom));
  orbit.target.copy(sphere.center)
   .addScaledVector(right,(rightEdge-leftEdge)/2)
   .addScaledVector(up,(topEdge-bottomEdge+distance*(bottom-top))/2);
  camera.position.copy(orbit.target).addScaledVector(direction,distance);
  const radius=Math.max(2,sphere.radius);
  // Fit shadows to just the visible layout, only in the static preview.
  light.target.position.copy(sphere.center);
  light.position.set(-2,4,1).setLength(3*radius).add(sphere.center);
  light.shadow.normalBias=radius*.001;
  Object.assign(light.shadow.camera,{left:-radius,right:radius,bottom:-radius,top:radius,far:6*radius});
  light.shadow.camera.updateProjectionMatrix();
  orbit.update();
 }
 function update(next,id,world=null,mapping={},canEdit=true,showTraining=false,issues=[],options={}){
  cutaway=!!options.cutaway;
  trainingPreview=showTraining;canvas.dataset.sceneTraining=showTraining?'preview':'off';
  if(doc!==next)hierarchy=core.buildHierarchyIndex(next);doc=next;run=!!world;editEnabled=canEdit;const oldCenter=center;center=doc.world.worldSize/2;ground.scale.set(doc.world.worldSize,doc.world.worldSize,1);
  if(oldCenter!==center){scene.remove(grid);disposeTree(grid);grid=new THREE.GridHelper(center*2,20,0x89a6ac,0x52696e);grid.position.y=.02;scene.add(grid)}
  updateField(trainingPreview?fieldLayout(doc):null);
  if(options.preview&&!previewPose){
   previewPose={position:camera.position.clone(),target:orbit.target.clone()};
   renderer.shadowMap.enabled=light.castShadow=true;
   frameScene();
  }else if(!options.preview&&previewPose){
   renderer.shadowMap.enabled=light.castShadow=false;
   light.position.set(-40,80,20);light.target.position.set(0,0,0);
   camera.position.copy(previewPose.position);orbit.target.copy(previewPose.target);
   previewPose=null;orbit.update();
  }
  grid.visible=!fieldKey&&!options.preview&&(trainingPreview||options.grid!==false);
  canvas.dataset.scenePreview=options.preview?'on':'off';
  const live=new Set(doc.entities.map(e=>e.id));for(const [key,item]of objects)if(!live.has(key)){if(control.object===item.root)control.detach();scene.remove(item.root);disposeTree(item.root);objects.delete(key)}
  for(const e of doc.entities){const key=JSON.stringify([e.kind,e.size,e.assetId,e.visual]);let item=objects.get(e.id);if(item?.key!==key){if(item){if(control.object===item.root)control.detach();scene.remove(item.root);disposeTree(item.root)}item=make(e)}const root=item.root;root.userData.sceneEntity=e;root.visible=!e.hidden;root.position.set(e.position[0]-center,e.position[1],e.position[2]-center);root.rotation.y=e.rotation;root.scale.set(1,1,1);
   if(world){const driver=hierarchy.drivingAgent(e.id);if(driver){const runtimeId=mapping[driver.id]?.runtimeIds[0]??driver.id,a=world.agents.find(a=>a.id===runtimeId);if(a){const previous=objects.get(driver.id),yaw=heading.yaw(a,world.tick===previous?.tick+1?previous.previous:null,world.tick===0?(a.initialHeading??driver.rotation):(previous?.yaw??a.initialHeading??driver.rotation)),delta=yaw-driver.rotation,dx=e.position[0]-driver.position[0],dz=e.position[2]-driver.position[2],c=Math.cos(delta),s=Math.sin(delta),air=a.mobility==='air'||a.mobility===undefined&&a.role==='drone',altitude=air?(a.flightZ??16):((window.SandboxElevation?.height(world.heightfield,a.x,a.y))??0);root.position.set(a.x+dx*c+dz*s-center,altitude+e.position[1],a.y-dx*s+dz*c-center);root.rotation.y=e.rotation+delta;if(e.id===driver.id){item.yaw=yaw;item.tick=world.tick;item.previous={id:a.id,x:a.x,y:a.y}}}}}

  }
  for(const e of doc.entities){
   const item=objects.get(e.id);
   if(item.trainingVisual){
    item.root.remove(item.trainingVisual);disposeTree(item.trainingVisual);item.trainingVisual=null;
   }
   if(!trainingPreview||!doc.droneTraining)continue;
   const t=doc.droneTraining,row=t.gates.find(g=>g.entityId===e.id);
   let visual;
   if(row&&row.clearance.every(v=>Number.isFinite(v)&&v>0)){
    const [x,y,z]=row.centerOffset??[0,0,0];
    // The editor attaches equipment to the entity, in local space. Both the
    // aperture and the world-height ceiling mount must use that same basis.
    const suspended=row.suspensionHeight!==undefined;
    visual=buildGateObject({
     id:e.id,center:[x,e.size[1]/2+y,z],normal:[0,0,-1],shape:row.shape,
     inner:row.clearance.map(v=>v/2),band:.12,thickness:.12,
     suspensionHeight:suspended?row.suspensionHeight-e.position[1]:undefined,
    },suspended).object;
   }else if(t.finishEntityId===e.id&&t.finishRadius>0){
    visual=finishBeacon(t.finishRadius);visual.position.y=e.size[1]/2;
   }else if(t.startEntityId===e.id){
    visual=new THREE.Mesh(new THREE.CylinderGeometry(.6,.6,.04,24),new THREE.MeshStandardMaterial({color:0x37fa9c}));visual.position.y=.05;
   }
   if(visual){item.root.add(visual);item.trainingVisual=visual}
  }
  for(const child of [...proxyRoot.children]){proxyRoot.remove(child);disposeTree(child)}for(const e of doc.entities.filter(e=>e.kind==='obstacle'&&!hierarchy.isHidden(e.id))){if(trainingPreview&&doc.droneTraining?.gates.some(g=>g.entityId===e.id||hierarchy.ancestors(e.id).some(parent=>parent.id===g.entityId)))continue;const b=trainingPreview?{w:e.size[0],height:e.size[1],h:e.size[2]}:core.bounds(e),mesh=new THREE.Mesh(new THREE.BoxGeometry(b.w,b.height,b.h),new THREE.MeshBasicMaterial({color:0xffcd85,wireframe:true,transparent:true,opacity:.55}));if(trainingPreview){mesh.position.set(e.position[0]-center,e.position[1]+e.size[1]/2,e.position[2]-center);mesh.rotation.y=e.rotation}else mesh.position.set(b.x+b.w/2-center,b.height/2+.02,b.y+b.h/2-center);proxyRoot.add(mesh)}proxyRoot.visible=!run&&(!trainingPreview||!!options.showCollision);
  for(const child of [...taskRoot.children]){taskRoot.remove(child);disposeTree(child)}for(const t of doc.tasks){const target=t.targetEntityId?doc.entities.find(e=>e.id===t.targetEntityId)?.position:null,p=target?[target[0],target[2]]:t.target;if(!p)continue;const ring=new THREE.Mesh(new THREE.TorusGeometry(2,.12,6,24),new THREE.MeshBasicMaterial({color:0xf1c47d}));ring.rotation.x=Math.PI/2;ring.position.set(p[0]-center,.2,p[1]-center);taskRoot.add(ring)}
  overlay.update(trainingPreview?doc:null,id,issues,options);taskRoot.visible=!trainingPreview&&!options.preview;
  if(options.preview)proxyRoot.visible=false;
  library.retain(new Set(doc.entities.filter(e=>e.assetId).map(e=>e.assetId)));select(id);
 }
 let fittedView;
 function fitView(frame){
  frame();
  fittedView={frame,position:camera.position.clone(),target:orbit.target.clone()};
  invalidate();
 }
 const observer=new ResizeObserver(()=>{
  const {width,height}=canvas.getBoundingClientRect();
  if(!width||!height)return;
  renderer.setSize(width,height,false);
  camera.aspect=width/height;
  camera.updateProjectionMatrix();
  if(previewPose)frameScene();
  // Preserve a chosen overview on rotation or panel resize. Never pull the
  // camera back after the user has orbited, zoomed or picked a new target.
  else if(fittedView&&camera.position.distanceToSquared(fittedView.position)<1e-8&&orbit.target.distanceToSquared(fittedView.target)<1e-8)fitView(fittedView.frame);
  else fittedView=null;
  invalidate();
 });
 observer.observe(canvas);
 let suggestion=null;
 const projected=new THREE.Vector3();
 function projectSuggestion(){
  if(!suggestion)return;
  const {button,position}=suggestion;
  projected.copy(position).project(camera);
  button.hidden=Math.abs(projected.z)>1;
  button.style.left=(projected.x+1)*50+'%';
  button.style.top=(1-projected.y)*50+'%';
 }
 const axes=canvas.parentElement.querySelectorAll('.se-view-actions g');
 const axisPoint=new THREE.Vector3(),lastRotation=new THREE.Quaternion();
 function updateAxes(){
  if(lastRotation.equals(camera.quaternion))return;
  lastRotation.copy(camera.quaternion);
  const inverse=camera.quaternion.clone().invert();
  axes.forEach((group,i)=>{
   const p=axisPoint.set(0,0,0).setComponent(i,1).applyQuaternion(inverse);
   const [line,text]=group.children;
   line.setAttribute('x2',p.x*21);line.setAttribute('y2',-p.y*21);
   text.setAttribute('x',p.x*28);text.setAttribute('y',-p.y*28);
  });
 }
 // Redraw only on changes. Orbit damping schedules its own follow-up frames.
 function invalidate(){
  if(!disposed&&frame==null)frame=requestAnimationFrame(draw);
 }
 function draw(){
  frame=null;
  if(disposed||canvas.closest('[inert]'))return;
  orbit.update();updateAxes();projectSuggestion();overlay.resizeLabels();
  renderer.render(scene,camera);
 }
 const cover=new MutationObserver(invalidate);
 cover.observe(canvas.closest('.scene-editor'),{attributes:true,attributeFilter:['inert']});
 orbit.addEventListener('change',invalidate);
 control.addEventListener('change',invalidate);
 canvas.addEventListener('webglcontextrestored',invalidate);
 invalidate();
 return {reset(){if(previewPose&&doc.entities.length){frameScene(true);return}orbit.target.set(0,0,0);camera.position.set(90,110,95).multiplyScalar(center/50/Math.min(1,camera.aspect));orbit.update()},update,select,trainingPoint,preview,overview(){fitView(()=>overlay.overview(orbit))},
  hallView(view){fitView(()=>frameHall(camera,orbit,view))},
  // The first click should leave room to place a few adjacent pieces.
  // Keep the viewing angle and never override a deliberate drop position.
  frameFirstShape([x,y,z],size){
   const offset=camera.position.clone().sub(orbit.target);
   const distance=Math.max(12,Math.hypot(...size)*4)/Math.min(1,camera.aspect);
   if(offset.length()<=distance)return;
   orbit.target.set(x-center,y+size[1]/2,z-center);
   camera.position.copy(orbit.target).add(offset.setLength(distance));
   orbit.update();
  },
  // Show a just-built asset from its front, including enough of the nearby
  // scene for placement. The general overview can dwarf a small cabinet.
  frameAsset(entity){
   const [x,y,z]=entity.position,[width,height,depth]=entity.size;
   const distance=Math.max(1,Math.hypot(width,height,depth)*1.72)/Math.min(1,camera.aspect);
   const offset=new THREE.Vector3(.55,.42,1).normalize().applyAxisAngle(new THREE.Vector3(0,1,0),entity.rotation);
   orbit.target.set(x-center,y+height*.5,z-center);
   camera.position.copy(orbit.target).addScaledVector(offset,distance);
   orbit.update();
  },
  suggest(button,point){
   suggestion=button&&point?{button,position:new THREE.Vector3(point[0]-center,point[1],point[2]-center)}:null;
   projectSuggestion();
  },
  placing(shape,callback){placing=shape;placeCallback=callback;canvas.style.cursor=shape?'crosshair':'';leave();select(selected)},
  groundPoint,
  mode(mode){
   control.setMode(mode);
   control.showX=control.showZ=mode!=='rotate';
  },
  snap(on,step=1){
   snapping=on;snapStep=step;
   control.setTranslationSnap(on?step:null);
   control.setRotationSnap(on?Math.PI/12:null);
   control.setScaleSnap(on ? .1 : null);
  },
  focus(id){const object=objects.get(id)?.trainingVisual||objects.get(id)?.root;if(object){const position=object.getWorldPosition(new THREE.Vector3());orbit.target.copy(position);camera.position.copy(position).add(new THREE.Vector3(18,22,20));orbit.update()}},top(){camera.position.set(0,center*2,.01);orbit.target.set(0,0,0);orbit.update()},dispose(){disposed=true;cancelAnimationFrame(frame);observer.disconnect();cover.disconnect();
   canvas.removeEventListener('webglcontextrestored',invalidate);
   ghost.clear();ghostMaterial.dispose();light.shadow.dispose();updateField(null);overlay.clear();canvas.removeEventListener('pointermove',move);canvas.removeEventListener('pointerleave',leave);canvas.removeEventListener('pointerdown',down);canvas.removeEventListener('pointerup',up);control.detach();control.dispose();orbit.dispose();disposeTree(scene);library.dispose();renderer.dispose()}};
}
