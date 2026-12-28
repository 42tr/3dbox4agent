import {createMapOverlay} from './map-overlay';
import {assignmentRows} from '@42tr/3dbox4agent-world/task-graph';
import {createAuthoredPresentation} from './scene-editor/presentation.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import vehicleCamera from './vehicle-camera.js';
import vehicleHeading from './vehicle-heading.js';
import {updateRouteGeometry} from './route-geometry.mjs';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import motion from './visual-motion.js';
import quality from './render-quality.js';
import graphics from './graphics-state.js';
import {createLunarEnvironment} from './lunar-environment.js';
import {createIndustrialPark,industrialCampusLayout,isIndustrialPark} from './industrial-park.mjs';
import {createIndustrialDeviceModels,industrialDeviceScale,truckCargo} from './industrial-devices.mjs';
import {createSurfacePresentation} from './surface-presentation.js';
import {createTreeModel} from './tree-model.mjs';
import surfaceDomain from '@42tr/3dbox4agent-world/surface-domain';

// Visuals consume snapshots only; geometry is illustrative, not collision geometry.
window.SandboxGraphics=graphics;
window.SandboxIndustrialCampus=industrialCampusLayout;
window.createParkView = function(canvas, onSelect, onUnavailable, onAssetsChanged) {
  const renderer = new THREE.WebGLRenderer({canvas, context:graphics.createContext(canvas), antialias:true, alpha:false});
  let graphicsLost=false;
  canvas.addEventListener('webglcontextlost',()=>{graphicsLost=true;onUnavailable?.({code:'WEBGL_CONTEXT_LOST'})});
  let qualityName='high',nextRenderAt=-Infinity,lastRenderAt=-Infinity;
  let sceneRevision=0;
  renderer.setPixelRatio(quality.pixelRatio(qualityName,window.devicePixelRatio));
  renderer.setClearColor(0xdce9e4);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFShadowMap;
  // The light is fixed. Moving the viewpoint doesn't change the shadow map.
  renderer.shadowMap.autoUpdate=false;
  renderer.shadowMap.needsUpdate=true;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.15;
  const elevation=window.SandboxElevation;const floor=(x,y)=>elevation.height(lastState?.heightfield,x,y);
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xdce9e4, 230, 400);
  const camera = new THREE.PerspectiveCamera(42, 1, 2, 500);
  const viewCamera=camera.clone();
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping=true;controls.dampingFactor=.08;controls.minDistance=18;controls.maxDistance=210;controls.zoomToCursor=true;
  controls.maxPolarAngle=Math.PI*.49;controls.target.set(0,0,0);
  let lunarCamera=false,industrial=false,modern=false,center=50,cameraFocus=null,overviewCamera=null;
  let trackedAgentId='';
  let followRadius=Infinity,lastRequestedRadius=Infinity;
  const followTarget=new THREE.Vector3();
  const toWorld=p=>({x:p.x+center,y:p.z+center,z:p.y});
  function setViewportProjection(aspect) {
    camera.aspect=aspect;
    camera.zoom=modern&&!cameraFocus?Math.min(1.14,aspect*.76):1;
    camera.updateProjectionMatrix();
  }
  function setCameraLimits(following) {
    // A farther near plane preserves depth precision for thin paint and roof details.
    camera.near=following ? .1 : 2;
    setViewportProjection(camera.aspect);
    controls.minDistance=following?4:18;
    controls.maxDistance=industrial?410:210;
    controls.maxTargetRadius=!following&&industrial?170:Infinity;
    controls.enablePan=!following;
  }
  function resetCamera(){
    controls.enableDamping=false;
    controls.update();
    followRadius=lastRequestedRadius=Infinity;
    const object=agents.get(cameraFocus)?.group;
    setCameraLimits(!!object);
    if(object){
      const offset=vehicleCamera.offset(toWorld(object.position),object.rotation.y,lastState.obstacles,1.6,lastState.heightfield);
      camera.position.copy(object.position).add(new THREE.Vector3(offset.x,offset.y,offset.z));
      controls.target.copy(object.position);
      controls.target.y+=1;
    }else{
      const aspect=canvas.clientWidth/Math.max(1,canvas.clientHeight);
      if(lunarCamera){
        const fit=Math.max(1,Math.min(1.55,1.65/aspect));
        if(lunarCamera==='outpost'){camera.position.set(-12*fit,42*fit,2+68*fit);controls.target.set(4,0,2)}
        else{camera.position.set(-45*fit,40*fit,-6+56*fit);controls.target.set(0,0,-6)}
      }else if(modern){
        // Center the projected perimeter, allowing for the perspective of the near corner.
        controls.target.set(25,0,46);camera.position.set(163,190,224);
      }else if(industrial){
        const fit=Math.max(1,Math.min(1.45,1.42/aspect));
        controls.target.set(13,0,41);camera.position.set(13+82*fit,209*fit,41+183*fit);
      }else{camera.position.set(85,92,105);controls.target.set(0,0,0)}
    }
    controls.update();
    controls.enableDamping=true;
  }
  function updateCameraFocus(sceneChanged=false){
    const nextFocus=agents.has(lastSelected)?lastSelected:agents.has(trackedAgentId)?trackedAgentId:null;
    if(!sceneChanged&&cameraFocus===nextFocus)return false;
    if(!sceneChanged&&!cameraFocus&&nextFocus){
      overviewCamera={position:camera.position.clone(),target:controls.target.clone()};
    }
    cameraFocus=nextFocus;
    if(!cameraFocus&&overviewCamera){
      controls.enableDamping=false;
      controls.update();
      setCameraLimits(false);
      camera.position.copy(overviewCamera.position);
      controls.target.copy(overviewCamera.target);
      controls.update();
      controls.enableDamping=true;
      overviewCamera=null;
    }else{
      resetCamera();
    }
    return true;
  }
  function setTrackedAgent(id){
    if(trackedAgentId===id)return;
    trackedAgentId=id;
    updateCameraFocus();
  }
  const ambient=new THREE.HemisphereLight(0xd1e3fa,0x776957,2.05);scene.add(ambient);
  const sun=new THREE.DirectionalLight(0xfff2df,3.6);sun.position.set(-50,60,-40);sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);Object.assign(sun.shadow.camera,{left:-110,right:110,top:110,bottom:-110,near:1,far:250});sun.shadow.bias=-.0004;sun.shadow.normalBias=.085;sun.shadow.radius=2;scene.add(sun);
  let lunarEnvironment;
  const mat=(color,options={})=>new THREE.MeshStandardMaterial({color,roughness:.82,...options});
  const ground=mat(0xc7dbd1),road=mat(0x9db5aa),building=mat(0xf4f7f3),roof=mat(0xb1c9bf),dark=mat(0x587d70),windowMat=mat(0x86afa4),accent=mat(0x098b83),orange=mat(0xd8904d),red=mat(0xcf6650);
  const agentMetal=mat(0xc2c8c5,{roughness:.48,metalness:.18});
  const agentPanel=mat(0x263d46,{roughness:.5,metalness:.12});
  const agentGlass=mat(0x648d99,{roughness:.2,metalness:.28});
  const agentLamp=mat(0xffe0a1,{roughness:.3,emissive:0x4a3210,emissiveIntensity:.22});
  function box(parent,w,h,d,material,x,y,z){const mesh=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),material);mesh.position.set(x,y,z);mesh.castShadow=true;mesh.receiveShadow=true;parent.add(mesh);return mesh}
  // Device silhouettes are rebuilt often as snapshots change. Shared unit
  // geometry avoids allocating and disposing the same primitives for every
  // rover and robot while preserving per-device materials and transforms.
  function sharedGeometry(geometry){geometry.userData.sharedAgentAsset=true;return geometry}
  const agentGeometry={
    box:sharedGeometry(new RoundedBoxGeometry(1,1,1,2,.065)),
    cylinder:sharedGeometry(new THREE.CylinderGeometry(.5,.5,1,12)),
    sphere:sharedGeometry(new THREE.SphereGeometry(.5,12,8)),
    rotor:sharedGeometry(new THREE.TorusGeometry(.68,.055,6,20)),
  };
  function agentMesh(parent,geometry,material,x,y,z,sx=1,sy=1,sz=1,rx=0,ry=0,rz=0){
    const mesh=new THREE.Mesh(geometry,material);
    mesh.position.set(x,y,z);mesh.scale.set(sx,sy,sz);mesh.rotation.set(rx,ry,rz);
    mesh.castShadow=true;mesh.receiveShadow=true;parent.add(mesh);return mesh;
  }
  const authoredPresentation=createAuthoredPresentation(scene,renderer,refreshAssets);
  const surfacePresentation=createSurfacePresentation(scene);
  const legacyPark=createIndustrialPark(scene);
  const modernPark=createIndustrialPark(scene,{modern:true});
  const industrialModels=createIndustrialDeviceModels();
  let park=legacyPark;
  const parkGround=box(scene,100,1,100,ground,0,-.5,0);
  const shoreWater=box(scene,35,.04,100,mat(0x77acba),-32.5,.02,0);shoreWater.visible=false;
  const roads=new THREE.Group();scene.add(roads);box(roads,100,.08,12,road,0,.04,0);box(roads,9,.09,100,road,0,.05,0);
  const line=mat(0xe8eee9);for(let i=-45;i<=45;i+=9){box(roads,4,.1,.25,line,i,.12,0);box(roads,.25,.1,4,line,0,.13,i)}
  function buildingAt(x,z,w,d,h){
    const g=new THREE.Group();g.position.set(x,0,z);scene.add(g);
    box(g,w,h,d,building,0,h/2,0);box(g,w+.6,.8,d+.6,roof,0,h+.4,0);
    for(let off=-w/2+3;off<w/2-2;off+=5){const windowMesh=box(g,2.8,2.3,.12,windowMat,off,h*.62,d/2+.08);windowMesh.userData.decorative=true;windowMesh.visible=quality.profile(qualityName).detail}
    box(g,w*.4,.35,d*.3,dark,0,h+1,0);return g;
  }
  let obstacleKey=null,buildingGroups=[];
  function updateBuildings(obstacles) {
    const key=JSON.stringify([industrial,modern,center,obstacles,lastState?.heightfield]);
    if(key===obstacleKey)return;
    obstacleKey=key;
    for(const group of buildingGroups){
      group.removeFromParent();
      if(group.userData.industrial)park.dispose(group);
      else group.traverse(object=>{if(object.isMesh)object.geometry.dispose()});
    }
    buildingGroups=obstacles.map(obstacle=>{
      const {id,x,y,w,h,height}=obstacle;
      const group=(industrial?park.building(obstacle):null)??buildingAt(x+w/2-center,y+h/2-center,w,h,height);
      group.userData.obstacleId=id;
      group.position.y=elevation.bounds(lastState?.heightfield,obstacle)[1];
      if(group.userData.industrial)park.setDetail(group,quality.profile(qualityName).detail);
      return group;
    });
  }
  const constructionOverlays=new Map(),constructionMaterial=new THREE.LineBasicMaterial({color:0xd8b479}),unknownConstructionMaterial=new THREE.LineBasicMaterial({color:0x929eae});
  function updateConstruction(state,plan){
   lunarEnvironment?.setConstruction(plan);const status=new Map(plan.map(s=>[s.obstacleId,s.state]));for(const g of buildingGroups)g.visible=!status.has(g.userData.obstacleId)||status.get(g.userData.obstacleId)==='built';
   const pending=plan.filter(s=>s.state!=='built');for(const [id,item]of constructionOverlays)if(!pending.some(s=>s.obstacleId===id)){scene.remove(item.line);item.line.geometry.dispose();constructionOverlays.delete(id)}
   for(const s of pending){const o=state.obstacles.find(o=>o.id===s.obstacleId);if(!o)continue;const top=elevation.bounds(state.heightfield,o)[1],key=JSON.stringify([o,top]);let item=constructionOverlays.get(o.id);if(!item||item.key!==key){if(item){scene.remove(item.line);item.line.geometry.dispose()}const box=new THREE.BoxGeometry(o.w,o.height,o.h),line=new THREE.LineSegments(new THREE.EdgesGeometry(box),constructionMaterial);box.dispose();line.position.set(o.x+o.w/2-center,top+o.height/2,o.y+o.h/2-center);line.name='construction-perimeter-'+o.id;scene.add(line);item={key,line};constructionOverlays.set(o.id,item)}item.line.material=s.state==='unknown'?unknownConstructionMaterial:constructionMaterial}
  }
  let fieldKey='',fieldFloor=null;
  const fieldMaterial=mat(0x9b9487);
  function surfaceGeometry(rect,offset=0){const field=lastState?.heightfield,vertices=[],indices=[];
   if(!field){vertices.push(rect.x-center,offset,rect.y-center,rect.x+rect.w-center,offset,rect.y-center,rect.x-center,offset,rect.y+rect.h-center,rect.x+rect.w-center,offset,rect.y+rect.h-center);indices.push(0,2,1,1,2,3)}else{
    const mesh=elevation.mesh(field);function clip(poly,axis,bound,sign){const out=[];for(let i=0;i<poly.length;i++){const a=poly[i],b=poly[(i+1)%poly.length],da=sign*(a[axis]-bound),db=sign*(b[axis]-bound),ina=da>=0,inb=db>=0;if(ina)out.push(a);if(ina!==inb){const t=da/(da-db);out.push(a.map((n,j)=>n+(b[j]-n)*t))}}return out}
    for(let t=0;t<mesh.indices.length;t+=3){let poly=mesh.indices.slice(t,t+3).map(i=>mesh.vertices.slice(i*3,i*3+3));for(const [axis,bound,sign]of [[0,rect.x,1],[0,rect.x+rect.w,-1],[2,rect.y,1],[2,rect.y+rect.h,-1]])poly=clip(poly,axis,bound,sign);const start=vertices.length/3;for(const p of poly)vertices.push(p[0]-center,p[1]+offset,p[2]-center);for(let i=1;i+1<poly.length;i++)indices.push(start,start+i,start+i+1)}
   }const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));g.setIndex(indices);g.computeVertexNormals();return g;
  }
  const slopeMaterial=new THREE.MeshBasicMaterial({color:0xd1934c,transparent:true,opacity:.30,depthWrite:false,side:THREE.DoubleSide});let slopeOverlay=null;
  function updateField(state,lunar){const key=JSON.stringify([state.heightfield,lunar]);if(key===fieldKey)return;fieldKey=key;for(const object of [fieldFloor,slopeOverlay])if(object){scene.remove(object);object.geometry.dispose()}fieldFloor=slopeOverlay=null;if(!state.heightfield)return;
   if(!lunar){fieldFloor=new THREE.Mesh(surfaceGeometry({x:0,y:0,w:100,h:100}),fieldMaterial);fieldFloor.receiveShadow=true;scene.add(fieldFloor)}
   const vertices=[];for(const cell of elevation.profile(state.heightfield).filter(c=>c.blocked)){const geometry=surfaceGeometry(cell,.08),p=geometry.attributes.position,index=geometry.index;for(let i=0;i<index.count;i++){const n=index.getX(i);vertices.push(p.getX(n),p.getY(n),p.getZ(n))}geometry.dispose()}const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));slopeOverlay=new THREE.Mesh(geometry,slopeMaterial);scene.add(slopeOverlay);
  }
  function surfacePatch(rect,material,offset){if(!lastState?.heightfield)return box(scene,rect.w,.06,rect.h,material,rect.x+rect.w/2-center,offset,rect.y+rect.h/2-center);const object=new THREE.Mesh(surfaceGeometry(rect,offset),material);scene.add(object);return object}
  const terrainMaterial=new THREE.MeshStandardMaterial({color:0xbd9666,transparent:true,opacity:.54,roughness:1,depthWrite:false}),hazardMaterial=new THREE.MeshStandardMaterial({color:0xc75b3a,transparent:true,opacity:.66,roughness:1,depthWrite:false});let terrainKey=null,terrainMeshes=[];function updateTerrain(zones,effects){const key=JSON.stringify([zones,effects,lastState?.heightfield]);if(key===terrainKey)return;terrainKey=key;for(const mesh of terrainMeshes){scene.remove(mesh);mesh.geometry.dispose()}terrainMeshes=zones.map(z=>surfacePatch(z,effects.some(e=>e.zoneId===z.id)?hazardMaterial:terrainMaterial,.07))}
  const roadblockMaterial=mat(0xc45237);let roadblockKey='',roadblockMeshes=[];function updateRoadblocks(blocks,visible){const key=JSON.stringify([visible?blocks:[],lastState?.heightfield]);if(key===roadblockKey)return;roadblockKey=key;for(const mesh of roadblockMeshes){scene.remove(mesh);mesh.geometry.dispose()}roadblockMeshes=(visible?blocks:[]).map(b=>(()=>{const p=elevation.prism(lastState?.heightfield,b),base=p.base||0;return box(scene,b.w,p.height-base,b.h,roadblockMaterial,b.x+b.w/2-center,(base+p.height)/2,b.y+b.h/2-center)})())}
  // Layered broadleaf trees add a natural silhouette without per-tree draw calls.
  const treeLocations=[[-45,-10],[-40,12],[-8,-36],[42,-8],[40,12],[-6,39]];
  const trees=createTreeModel(treeLocations,{scale:1.06,seed:7});
  scene.add(trees);
  const fixedSensorMaterial=new THREE.MeshStandardMaterial({color:0x5f63ad,roughness:.5});let fixedSensorKey=null,fixedSensorMarkers=[];function updateFixedSensors(sensors,visible){const key=JSON.stringify([sensors,lastState?.heightfield]);if(key!==fixedSensorKey){fixedSensorKey=key;for(const g of fixedSensorMarkers){scene.remove(g);g.traverse(o=>{if(o.isMesh&&!o.geometry.userData.sharedLunarAsset&&!o.geometry.userData.sharedSurfaceAsset&&!o.geometry.userData.sharedSceneAsset)o.geometry.dispose()})}fixedSensorMarkers=sensors.map(f=>{const g=new THREE.Group(),pole=new THREE.Mesh(new THREE.CylinderGeometry(.18,.18,Math.max(f.height,.2),8),fixedSensorMaterial),head=new THREE.Mesh(new THREE.SphereGeometry(.7,12,8),fixedSensorMaterial);pole.position.y=Math.max(f.height,.2)/2;head.position.y=f.height;g.add(pole,head);g.position.set(f.x-center,floor(f.x,f.y),f.y-center);scene.add(g);return g})}for(const g of fixedSensorMarkers)g.visible=visible}
  const markers=new Map();function createMarker(){const marker=new THREE.Group();const ring=new THREE.Mesh(new THREE.TorusGeometry(2.6,.25,8,32),red);ring.rotation.x=Math.PI/2;ring.position.y=.3;marker.add(ring);const pillar=new THREE.Mesh(new THREE.ConeGeometry(1,3.4,5),red);pillar.position.y=4;pillar.rotation.z=Math.PI;marker.add(pillar);scene.add(marker);return marker}
  const sampleMarkers=new Map(),sampleMaterial=new THREE.MeshBasicMaterial({color:0x9252bd});function createSampleMarker(){const marker=new THREE.Group(),ring=new THREE.Mesh(new THREE.TorusGeometry(3.2,.3,8,24),sampleMaterial),crystal=new THREE.Mesh(new THREE.OctahedronGeometry(1.25),sampleMaterial);ring.rotation.x=Math.PI/2;ring.position.y=.4;crystal.position.y=3.2;marker.add(ring,crystal);scene.add(marker);return marker}
  const riskMaterial=new THREE.MeshBasicMaterial({color:0xb54555,transparent:true,opacity:.28,depthWrite:false,side:THREE.DoubleSide});let riskKey=null,riskMeshes=[];function updateRisk(zones){const key=JSON.stringify([zones,lastState?.heightfield]);if(key===riskKey)return;riskKey=key;for(const mesh of riskMeshes){scene.remove(mesh);mesh.geometry.dispose()}riskMeshes=zones.map(z=>surfacePatch(z,riskMaterial,.17))}
  const partMesh=box(scene,1.8,1.8,1.8,orange,0,.9,0);
  const agents=new Map(),pickables=[],transitions=new Map(),agentMaterials=new Map();let lastState=null,lastSelected=null,carriedBy=null;const reducedMotion=window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const routeLine=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:0x39ded2,transparent:true,opacity:.95}));scene.add(routeLine);
  const messageLines=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({vertexColors:true,transparent:true,opacity:.9,depthTest:false}));messageLines.renderOrder=5;scene.add(messageLines);let linksKey='';
  const VISUAL_RADIUS=.78;
  function fitAgentVisual(group,excluded){const bounds=new THREE.Box3();group.traverse(o=>{if(o.isMesh&&o!==excluded&&o.visible!==false)bounds.expandByObject(o)});if(!Number.isFinite(bounds.min.x))return;const radius=Math.hypot(bounds.max.x-bounds.min.x,bounds.max.z-bounds.min.z)/2;if(radius>VISUAL_RADIUS)group.scale.multiplyScalar(VISUAL_RADIUS/radius)}
  function updateLinks(hops,visible){messageLines.visible=visible&&hops.length>0;if(!messageLines.visible)return;const key=JSON.stringify([hops,lastState?.heightfield]);if(key===linksKey)return;linksKey=key;const positions=[],colors=[],palette={in_range:0x087a76,out_of_range:0xd07a3b,obstructed:0x985ac0,interrupted:0xc45444,unavailable:0xc45444};function segment(a,b,color){positions.push(...a,...b);colors.push(color.r,color.g,color.b,color.r,color.g,color.b)}for(const h of hops){const color=new THREE.Color(palette[h.status]??0xc45444),a=[h.fromX-center,h.fromAir?16.5:2+floor(h.fromX,h.fromY),h.fromY-center],b=[h.toX-center,h.toAir?16.5:2+floor(h.toX,h.toY),h.toY-center];segment(a,b,color);const dx=b[0]-a[0],dz=b[2]-a[2],length=Math.hypot(dx,dz);if(length>1e-6){const ux=dx/length,uz=dz/length,p=[a[0]+dx*.7,a[1]+(b[1]-a[1])*.7,a[2]+dz*.7],size=Math.min(2,length*.12);segment(p,[p[0]-ux*size-uz*size*.5,p[1],p[2]-uz*size+ux*size*.5],color);segment(p,[p[0]-ux*size+uz*size*.5,p[1],p[2]-uz*size-ux*size*.5],color)}}const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));messageLines.geometry.dispose();messageLines.geometry=geometry;}
  function industrialDeviceKind(agent,model){
    if(!modern)return null;
    if(model==='air')return 'drone';
    if(model==='robot')return 'repair';
    if(model==='wheeled'&&agent.role==='vehicle')return 'truck';
    return null;
  }
  function createAgent(a,model,industrialKind,visualKey){const g=new THREE.Group();g.userData.agentId=a.id;const visual=new THREE.Group();g.add(visual);
    const hex=window.SandboxAgentVisual.color(a.role);let color=agentMaterials.get(hex);if(!color){color=mat(hex);agentMaterials.set(hex,color)}
    if(industrialKind){
      industrialModels[industrialKind](visual);
    }else if(model==='air'){
      // Streamlined quad-rotor: enclosed battery, connected diagonal arms,
      // protected rotors, navigation lights, landing skids and a camera gimbal.
      agentMesh(visual,agentGeometry.sphere,color,0,.03,0,2.35,.74,1.9);
      agentMesh(visual,agentGeometry.box,agentPanel,-.15,-.34,0,1.48,.30,1.28);
      agentMesh(visual,agentGeometry.sphere,agentGlass,.72,.30,0,1.08,.38,1.12);
      agentMesh(visual,agentGeometry.box,agentMetal,-.43,.38,0,.88,.10,1.04);
      for(const [x,z] of [[-2.2,-2.2],[-2.2,2.2],[2.2,-2.2],[2.2,2.2]]){
        const length=Math.hypot(x,z)*.9,yaw=-Math.atan2(z,x);
        agentMesh(visual,agentGeometry.box,agentMetal,x*.5,0,z*.5,length,.16,.20,0,yaw);
        agentMesh(visual,agentGeometry.cylinder,agentPanel,x,.16,z,.38,.34,.38);
        agentMesh(visual,agentGeometry.rotor,dark,x,.35,z,1,1,1,Math.PI/2);
        agentMesh(visual,agentGeometry.box,agentMetal,x,.35,z,1.15,.025,.09,0,x*z>0?Math.PI/4:-Math.PI/4);
        agentMesh(visual,agentGeometry.sphere,agentLamp,x,.39,z,.14,.12,.14);
        agentMesh(visual,agentGeometry.sphere,x>0?accent:red,x,.25,z,.13,.13,.13);
      }
      for(const z of [-.72,.72]){
        agentMesh(visual,agentGeometry.box,agentMetal,0,-.82,z,1.8,.09,.10);
        for(const x of [-.55,.55])agentMesh(visual,agentGeometry.box,agentMetal,x,-.52,z,.08,.55,.08);
      }
      agentMesh(visual,agentGeometry.sphere,agentPanel,.91,-.49,0,.46,.46,.46);
      agentMesh(visual,agentGeometry.cylinder,agentGlass,1.13,-.49,0,.25,.16,.25,0,0,Math.PI/2);
    } else if(model==='water'){g.userData.releaseSurface=surfacePresentation.boat(visual,hex);} else if(model==='wheeled'){
      // Compact transport rover: lower chassis, protected cab, cargo deck,
      // four shared low-poly wheels, and small front/rear lights.
      agentMesh(visual,agentGeometry.box,dark,0,.58,0,4.15,.34,2.45);
      agentMesh(visual,agentGeometry.box,color,0,1.08,0,3.75,1.02,2.25);
      agentMesh(visual,agentGeometry.box,building,1.02,1.82,0,1.28,1.22,1.92);
      agentMesh(visual,agentGeometry.box,agentGlass,1.66,1.88,0,.08,.62,1.52);
      for(const z of [-.97,.97]){
        agentMesh(visual,agentGeometry.box,agentGlass,1.03,1.89,z,.82,.54,.04);
        agentMesh(visual,agentGeometry.box,agentMetal,-.95,1.66,z*1.16,1.56,.10,.08);
      }
      agentMesh(visual,agentGeometry.box,agentPanel,-.94,1.58,0,1.35,.55,1.92);
      agentMesh(visual,agentGeometry.box,agentMetal,-1.02,1.92,0,1.46,.10,2.02);
      for(const [x,z] of [[-1.25,-1.28],[-1.25,1.28],[1.25,-1.28],[1.25,1.28]]){
        agentMesh(visual,agentGeometry.cylinder,dark,x,.56,z,1.08,.46,1.08,Math.PI/2);
        agentMesh(visual,agentGeometry.cylinder,agentMetal,x,.56,z, .42,.48,.42,Math.PI/2);
      }
      for(const z of [-.72,.72]){
        agentMesh(visual,agentGeometry.box,agentLamp,1.88,1.03,z,.08,.22,.24);
        agentMesh(visual,agentGeometry.box,red, -1.88,1.02,z,.08,.18,.22);
      }
      for(const z of [-1.18,1.18])agentMesh(visual,agentGeometry.box,dark,1.12,2.42,z,.28,.12,.08);
      agentMesh(visual,agentGeometry.box,agentMetal,2.04,.62,0,.18,.24,2.34);
      agentMesh(visual,agentGeometry.box,agentMetal,-2.04,.62,0,.18,.24,2.34);
      agentMesh(visual,agentGeometry.cylinder,agentPanel,1.0,2.57,0,.14,.28,.14);
      agentMesh(visual,agentGeometry.sphere,accent,1.0,2.76,0,.22,.16,.22);
    }else{
      // Service robot: weighted base, reinforced body, sensor head, side arms
      // and a front tool plate. All parts use shared primitives.
      agentMesh(visual,agentGeometry.box,dark,0,.22,0,1.95,.34,1.65);
      for(const x of [-.58,.58])for(const z of [-.86,.86]){
        agentMesh(visual,agentGeometry.cylinder,agentPanel,x,.28,z,.56,.24,.56,Math.PI/2);
        agentMesh(visual,agentGeometry.cylinder,agentMetal,x,.28,z*1.15,.24,.26,.24,Math.PI/2);
      }
      agentMesh(visual,agentGeometry.box,color,0,1.02,0,1.78,1.38,1.52);
      agentMesh(visual,agentGeometry.box,agentPanel,.88,1.12,0,.08,.58,.82);
      agentMesh(visual,agentGeometry.box,accent,.932,1.24,0,.025,.07,.48);
      agentMesh(visual,agentGeometry.box,orange,.94,.77,0,.08,.14,.58);
      agentMesh(visual,agentGeometry.box,agentPanel,-.94,1.06,0,.18,.82,1.08);
      agentMesh(visual,agentGeometry.sphere,building,0,2.22,0,.72,.62,.68);
      agentMesh(visual,agentGeometry.box,agentGlass,.58,2.24,0,.10,.30,.48);
      agentMesh(visual,agentGeometry.cylinder,dark,0,2.86,0,.12,.34,.12);
      agentMesh(visual,agentGeometry.sphere,orange,0,3.22,0,.18,.18,.18);
      for(const z of [-.98,.98]){
        agentMesh(visual,agentGeometry.sphere,agentMetal,0,1.38,z,.22,.22,.22);
        agentMesh(visual,agentGeometry.cylinder,color,0,1.12,z, .16,.72,.16,Math.PI/2);
        agentMesh(visual,agentGeometry.box,agentMetal,.05,1.12,z*1.28,.28,.22,.18);
      }
    }
    const hit=new THREE.Mesh(new THREE.BoxGeometry(5,5,5),new THREE.MeshBasicMaterial({transparent:true,opacity:0,depthWrite:false}));hit.position.y=window.SandboxSensors.isAir(a)?0:2;hit.userData.agentId=a.id;g.add(hit);pickables.push(hit);scene.add(g);if(lunarEnvironment?.root.visible&&model!=='air')lunarEnvironment.agentModel(visual,a.role);agents.set(a.id,{group:g,hit,visual,visualKey,industrialKind});if(!industrialKind&&!lastState?.sceneId?.startsWith('lunar'))fitAgentVisual(visual,hit);
  }
  function focusTerrainEffects(state,selected){return state.agents.some(a=>a.id===selected)?[]:state.terrainEffects||[]}
  let lastFrameHistory,lastFrameIndex=-1,historyStart=0,lastMoving=false;
  function update(state,selected,showLinks=true,options={}){
    sceneRevision++;
    const previousDisplay=lastState;
    const selectionChanged=selected!==lastSelected;
    const movingLive=options.running||options.liveObserver;
    // A display update can contain several ticks at higher playback speeds.
    // Only join frames from the same advancing history, never a seek or reset.
    historyStart=options.historyStart??0;
    const priorIndex=lastMoving&&options.history===lastFrameHistory?
      (options.history?.[lastFrameIndex]===lastState?lastFrameIndex:options.history?.lastIndexOf(lastState)):-1;
    const advancing=priorIndex>=historyStart&&options.frameIndex>priorIndex;
    const smooth=motion.eligible(lastState,state,advancing?lastState:options.previous,selected,lastSelected,movingLive,reducedMotion?.matches);
    const same=state===lastState&&!selectionChanged,now=performance.now();
    lastFrameHistory=options.history;lastFrameIndex=options.frameIndex;lastMoving=movingLive;
    lastState=state;
    lastSelected=selected;
    const lunar=['lunar-base-v1','lunar-terrain-v1','lunar-sampling-v1','lunar-outpost-v1','lunar-heightfield-v1','lunar-thermal-v1','lunar-materials-v1','lunar-relay-v1','lunar-construction-v1','lunar-rescue-v1','lunar-power-v1'].includes(state.sceneId),shore=state.sceneId==='shore-coordination-v1'||!!state.surfaceDomain;const cameraLayout=lunar?(['lunar-outpost-v1','lunar-heightfield-v1','lunar-thermal-v1','lunar-materials-v1','lunar-relay-v1','lunar-construction-v1','lunar-rescue-v1','lunar-power-v1'].includes(state.sceneId)?'outpost':'lunar'):false;const sceneChanged=previousDisplay?.sceneId!==state.sceneId||previousDisplay?.worldSize!==state.worldSize||lunarCamera!==cameraLayout;
    lunarCamera=cameraLayout;
    modern=['industrial-park-v2','industrial-park-contention-v1'].includes(state.sceneId)&&state.worldSize===224;
    industrial=isIndustrialPark(state.sceneId)&&!state.heightfield&&!shore&&((state.worldSize??100)===100||modern);
    if(sceneChanged)overviewCamera=null;
    if(sceneChanged){camera.far=modern?1100:500;camera.updateProjectionMatrix()}
    center=(state.worldSize??100)/2;
    park=modern?modernPark:legacyPark;
    legacyPark.ground.visible=legacyPark.yard.visible=industrial&&!modern&&center===50;
    modernPark.ground.visible=modernPark.yard.visible=modern;
    if(industrial){
      park.updateYard(state.chargingStation,state.part?.site);
      park.setDetail(park.yard,quality.profile(qualityName).detail);
    }
    if(lunar&&!lunarEnvironment){
      lunarEnvironment=createLunarEnvironment(scene,renderer,()=>{
        refreshAssets();
        if(lunarEnvironment.root.visible)onAssetsChanged?.();
      });
    }
    if(lunarEnvironment)lunarEnvironment.root.visible=lunar;
    parkGround.visible=!industrial&&!lunar&&!state.heightfield;parkGround.scale.set((state.worldSize??100)/100,1,(state.worldSize??100)/100);updateField(state,lunar);if(lunar)lunarEnvironment.mount(state.obstacles,state.heightfield);roads.visible=!authoredPresentation.matches(state)&&!industrial&&!lunar&&!shore&&!state.heightfield&&center===50;trees.visible=!authoredPresentation.matches(state)&&!industrial&&!lunar&&!shore&&quality.profile(qualityName).detail;shoreWater.visible=shore&&!state.surfaceDomain;surfacePresentation.update(state.surfaceDomain,state.terrain||[],focusTerrainEffects(state,selected));ground.color.setHex(lunar?0x8b8985:shore?0xd8c9a5:0xc7dbd1);building.color.setHex(lunar?0xbcbcb6:shore?0xc4b89b:0xf4f7f3);roof.color.setHex(lunar?0x8b8f8c:shore?0x938f7d:0xb1c9bf);const backdrop=lunar?0x756754:modern?0x354655:industrial?0x758a94:0xdce9e4;renderer.setClearColor(backdrop);scene.fog.color.setHex(backdrop);updateBuildings(lunar&&state.obstacles.some(o=>o.id==='habitat')?[]:state.obstacles);scene.fog.near=lunar?160:modern?475:industrial?345:230;scene.fog.far=lunar?330:modern?610:industrial?485:400;const focus=state.agents.find(a=>a.id===selected);updateFixedSensors(state.fixedSensors||[],!focus);updateRoadblocks(state.roadblocks||[],!focus);updateRisk(focus?[]:state.riskZones||[]);updateTerrain(lunar?[]:(state.terrain||[]).filter(z=>!state.surfaceDomain||surfaceDomain.regionKind(state.surfaceDomain,z)!=='water'),focus?[]:state.terrainEffects||[]);const observation=focus?window.SandboxEngine.observe(state,focus.id):null,visibleIds=new Set(observation?.nearby.map(a=>a.id)||[]);updateConstruction(state,window.SandboxConstruction.visualPlan(state.construction,!!focus));updateLinks(focus?[]:window.SandboxLinks.activeHops(state),!focus&&showLinks);
    for(const a of state.agents){
      const old=agents.get(a.id),air=window.SandboxSensors.isAir(a),model=window.SandboxAgentVisual.model(a,air);
      const industrialKind=industrialDeviceKind(a,model);
      const style=industrialKind||(state.sceneId?.startsWith('lunar')?'lunar':'other');
      const key=a.role+'|'+model+'|'+style;
      if(old&&old.visualKey!==key){old.group.userData.releaseSurface?.();scene.remove(old.group);pickables.splice(pickables.indexOf(old.hit),1);old.group.traverse(o=>{if(o.isMesh&&!o.geometry.userData.sharedAgentAsset&&!o.geometry.userData.sharedLunarAsset&&!o.geometry.userData.sharedSurfaceAsset&&!o.geometry.userData.sharedSceneAsset)o.geometry.dispose()});old.hit.material.dispose();agents.delete(a.id)}
      if(!agents.has(a.id))createAgent(a,model,industrialKind,key);
      const {group,hit}=agents.get(a.id),wasVisible=group.visible,visible=!focus||a.id===focus.id||visibleIds.has(a.id);
      const height=air?(a.flightZ??16):floor(a.x,a.y),target={x:a.x-center,y:height,z:a.y-center};
      if(smooth&&old?.visualKey===key&&wasVisible&&visible){
        if(group.position.distanceToSquared(target)>1e-10)transitions.set(a.id,{from:{x:group.position.x,y:group.position.y,z:group.position.z},to:target,start:now,duration:options.duration||50});
        else transitions.delete(a.id);
      }else if(!same||!movingLive){transitions.delete(a.id);group.position.set(target.x,target.y,target.z)}
      group.visible=visible;
      if((lunar||modern)&&model!=='air'){
        const previous=previousDisplay&&state.tick===previousDisplay.tick+1&&state.sceneId===previousDisplay.sceneId?previousDisplay.agents.find(p=>p.id===a.id):null;
        group.rotation.y=vehicleHeading.yaw(a,previous,group.rotation.y);
      }else if(authoredPresentation.matches(state)){const base=model==='wheeled'?Math.PI/2:0,previous=previousDisplay&&state.tick===previousDisplay.tick+1?previousDisplay.agents.find(p=>p.id===a.id):null;group.rotation.y=base+vehicleHeading.yaw(a,previous,state.tick===0?(a.initialHeading??0):group.rotation.y-base)}else group.rotation.y=model==='wheeled'?Math.PI/2:0;
      group.traverse(o=>{if(o.isMesh&&o!==hit)o.material=a.disabled?disabledMaterial(o.material):restoreMaterial(o.material)});
    }
    const ids=new Set(state.agents.map(a=>a.id));for(const [id,v] of agents)if(!ids.has(id)){v.group.userData.releaseSurface?.();scene.remove(v.group);v.group.traverse(o=>{if(o.isMesh&&!o.geometry.userData.sharedAgentAsset&&!o.geometry.userData.sharedLunarAsset&&!o.geometry.userData.sharedSurfaceAsset&&!o.geometry.userData.sharedSceneAsset)o.geometry.dispose()});v.hit.material.dispose();pickables.splice(pickables.indexOf(v.hit),1);agents.delete(id);transitions.delete(id)}
    authoredPresentation.update(state,agents,buildingGroups);
    const cameraChanged=updateCameraFocus(sceneChanged);
    if(cameraChanged||selectionChanged||options.thumbnailContext!==thumbnailContext){
      thumbnailContext=options.thumbnailContext;
      refreshThumbnails();
    }
    const part=state.part,carrier=state.agents.find(a=>a.id===part.carrierId),p=carrier?[carrier.x,carrier.y]:part.position;
    carriedBy=carrier?.id||null;
    partMesh.visible=!focus&&!!p&&part.location!=='consumed';
    partMesh.castShadow=agents.get(carriedBy)?.industrialKind!=='truck';
    partMesh.rotation.y=0;
    partMesh.scale.setScalar(lunar ? .6 : 1);
    if(p)partMesh.position.set(p[0]-center,(carrier&&window.SandboxSensors.isAir(carrier)?(carrier.flightZ??16):floor(p[0],p[1]))+(carrier?(lunar?1.8:3):(lunar ? .54 : .9)),p[1]-center);
    const taskAgent=state.tasks.find(task=>task.status==='active')?.assignee;
    const movingAgents=state.agents.filter(a=>(a.status==='working'||a.status==='manual')&&a.route.length);
    const taskRoute=movingAgents.find(a=>a.id===taskAgent);
    const flight=!focus&&(state.actions||[]).find(a=>a.status==='accepted'&&a.flight?.path?.length&&(!taskRoute||a.agentId===taskAgent));
    const aircraft=flight&&state.agents.find(a=>a.id===flight.agentId);
    const moving=taskRoute||movingAgents[0];
    routeLine.visible=!!(aircraft||moving)&&!focus;
    if(aircraft){
      const start=window.SandboxSensors.position(aircraft,state.heightfield);
      updateRouteGeometry(routeLine,[start,...flight.flight.path].map(p=>new THREE.Vector3(p.x-center,p.z,p.y-center)));
    }else if(moving&&!focus){const air=window.SandboxSensors.isAir(moving),route=[[moving.x,moving.y],...moving.route],points=[];for(let i=1;i<route.length;i++){const a=route[i-1],b=route[i],cuts=air?[0,1]:elevation.cuts(state.heightfield,a,b);for(const t of cuts){const x=a[0]+(b[0]-a[0])*t,y=a[1]+(b[1]-a[1])*t;points.push(new THREE.Vector3(x-center,air?(moving.flightZ??16):floor(x,y)+.3,y-center))}}updateRouteGeometry(routeLine,points)}
    const samples=focus?(observation.samples||[]):state.events.filter(e=>e.kind==='sample_collected');const sampleIds=new Set(samples.map(x=>x.taskId));for(const [id,marker] of sampleMarkers)if(!sampleIds.has(id))marker.visible=false;for(const item of samples){if(!sampleMarkers.has(item.taskId))sampleMarkers.set(item.taskId,createSampleMarker());const marker=sampleMarkers.get(item.taskId);marker.visible=true;marker.position.set(item.position[0]-center,floor(...item.position),item.position[1]-center)}
    const targets=focus?[...new Map([...observation.visibleTargets.map(t=>({id:t.id,target:[t.x,t.y]})),...observation.assignedTasks].map(t=>[t.id,t])).values()]:assignmentRows(state).filter(t=>t.status==='active'||(t.status==='pending'&&t.dependsOn.every(id=>state.tasks.some(x=>x.id===id&&x.status==='done'))));const activeIds=new Set(targets.map(t=>t.id));for(const [id,marker] of markers)if(!activeIds.has(id))marker.visible=false;for(const t of targets){if(!markers.has(t.id))markers.set(t.id,createMarker());const marker=markers.get(t.id);marker.visible=true;marker.children[1].visible=!focus;marker.scale.setScalar(focus ? .32 : 1);marker.position.set(t.target[0]-center,floor(...t.target),t.target[1]-center)}
    renderer.shadowMap.needsUpdate=true;
  }
  const disabledCache=new Map();function disabledMaterial(original){if(original.userData.original)return original;if(!disabledCache.has(original)){const copy=original.clone();copy.color.set(0x889995);copy.userData.original=original;disabledCache.set(original,copy)}return disabledCache.get(original)}function restoreMaterial(material){return material.userData.original||material}
  const ray=new THREE.Raycaster(),mouse=new THREE.Vector2();let down=null;
  canvas.addEventListener('pointerdown',event=>{down=event.isPrimary&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey?event:null});
  const beyondClick=event=>Math.hypot(event.clientX-down.clientX,event.clientY-down.clientY)>5;
  canvas.addEventListener('pointermove',event=>{if(down&&event.pointerId===down.pointerId&&beyondClick(event))down=null});
  canvas.addEventListener('pointercancel',()=>{down=null});
  canvas.addEventListener('pointerup',event=>{
    const clicked=down&&event.pointerId===down.pointerId&&!beyondClick(event);
    down=null;
    if(!clicked)return;
    const rect=canvas.getBoundingClientRect();
    mouse.set((event.clientX-rect.left)/rect.width*2-1,-((event.clientY-rect.top)/rect.height)*2+1);
    ray.setFromCamera(mouse,viewCamera);
    const hit=ray.intersectObjects(pickables,false).find(h=>h.object.parent.visible);
    if(hit&&lastState)onSelect(hit.object.userData.agentId);
  });
  function setQuality(name){quality.profile(name);qualityName=name;renderer.setPixelRatio(quality.pixelRatio(name,window.devicePixelRatio));for(const g of buildingGroups)g.traverse(o=>{if(o.userData.decorative)o.visible=quality.profile(name).detail});const lunar=['lunar-base-v1','lunar-terrain-v1','lunar-sampling-v1','lunar-outpost-v1','lunar-heightfield-v1','lunar-thermal-v1','lunar-materials-v1','lunar-relay-v1','lunar-construction-v1','lunar-rescue-v1','lunar-power-v1'].includes(lastState?.sceneId),shore=lastState?.sceneId==='shore-coordination-v1'||!!lastState?.surfaceDomain;park.setDetail(park.yard,quality.profile(name).detail);trees.visible=!!lastState&&!industrial&&!lunar&&!shore&&quality.profile(name).detail;nextRenderAt=-Infinity;renderer.shadowMap.needsUpdate=true;refreshThumbnails()}
  const gl=renderer.getContext(),thumbnailFloat=renderer.extensions.has('EXT_color_buffer_float');
  const thumbnailColorSamples=gl.getInternalformatParameter(gl.RENDERBUFFER,thumbnailFloat?gl.RGBA16F:gl.RGBA8,gl.SAMPLES);
  const thumbnailDepthSamples=gl.getInternalformatParameter(gl.RENDERBUFFER,gl.DEPTH_COMPONENT24,gl.SAMPLES);
  const thumbnailSamples=[4,2].find(samples=>thumbnailColorSamples.includes(samples)&&thumbnailDepthSamples.includes(samples))??0;
  const thumbnailTarget=new THREE.WebGLRenderTarget(320,180,{depthBuffer:false});
  const thumbnailSource=new THREE.WebGLRenderTarget(320,180,{type:thumbnailFloat?THREE.HalfFloatType:THREE.UnsignedByteType,samples:thumbnailSamples});
  const thumbnailOutput=new OutputPass(),thumbnailCamera=new THREE.PerspectiveCamera(48,16/9,.1,500);
  let pixels=new Uint8Array(320*180*4),thumbnailImage=new ImageData(320,180);
  const paintedThumbnails=new WeakMap();
  let thumbnailContext,thumbnailGeneration=0;
  let lastThumbnailAt=-Infinity,thumbnailIndex=0,thumbnailPending=false;
  let draggingCamera=false,lastCameraInputAt=-Infinity;
  controls.addEventListener('start',()=>{draggingCamera=true;lastCameraInputAt=performance.now()});
  controls.addEventListener('end',()=>{draggingCamera=false;lastCameraInputAt=performance.now()});
  function refreshThumbnails(){sceneRevision++;thumbnailGeneration++;lastThumbnailAt=-Infinity}
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden)refreshThumbnails();
  });
  window.addEventListener('pageshow',event=>{if(event.persisted)refreshThumbnails()});
  function refreshAssets(){refreshThumbnails();renderer.shadowMap.needsUpdate=true}
  surfacePresentation.ready.then(refreshAssets);
  function thumbnails(now){
    const elapsed=now-lastThumbnailAt;
    if(thumbnailPending||draggingCamera||now-lastCameraInputAt<200||elapsed<125||!lastState)return;
    const sidebar=document.querySelector('.mc-device-content')?.getBoundingClientRect();
    const destinations=new Map();
    let visibleWidth=0;
    for(const target of document.querySelectorAll('canvas[data-device-camera]')){
      const {deviceCamera:id,cameraYaw:yaw,cameraPitch:pitch}=target.dataset;
      if(!agents.has(id))continue;
      const rect=target.getBoundingClientRect();
      const clip=target.closest('.mc-device-content')?sidebar:null;
      if(!rect.width||!rect.height||rect.bottom<=Math.max(0,clip?.top??0)||rect.top>=Math.min(window.innerHeight,clip?.bottom??Infinity)){
        paintedThumbnails.delete(target);
        continue;
      }
      visibleWidth=Math.max(visibleWidth,rect.width);
      const key=JSON.stringify([id,yaw,pitch]);
      if(!destinations.has(key))destinations.set(key,{id,yaw,pitch,key,targets:[]});
      destinations.get(key).targets.push(target);
    }
    if(!destinations.size)return;
    // Share each rendered view across its visible canvases at display resolution.
    const width=quality.cameraWidth(qualityName,visibleWidth,window.devicePixelRatio),height=width*9/16;
    const views=[...destinations.values()];
    for(const view of views)view.key=JSON.stringify([thumbnailGeneration,width,view.key]);
    // Prioritize newly visible views, then share updates fairly across stale thumbnails.
    let next=views.find(view=>view.targets.some(target=>paintedThumbnails.get(target)?.key!==view.key));
    if(!next){
      if(elapsed<375)return;
      for(let offset=0;offset<views.length;offset++){
        const index=(thumbnailIndex+offset)%views.length;
        if(views[index].targets.some(target=>paintedThumbnails.get(target)?.revision!==sceneRevision)){
          next=views[index];thumbnailIndex=index;break;
        }
      }
      if(!next)return;
      thumbnailIndex=(thumbnailIndex+1)%views.length;
    }
    lastThumbnailAt=now;
    const {id,yaw:customYaw,pitch:customPitch,key,targets}=next;
    const object=agents.get(id).group;
    const spec=lastState.agents.find(agent=>agent.id===id);
    const mountedCamera=spec?.camera?.enabled?spec.camera:null;
    if(mountedCamera){
      // Render from the camera mounted on the model. Camera mount coordinates
      // use the same local X/Y/Z basis as the model, with +X as forward.
      const mount=Array.isArray(mountedCamera.mount)&&mountedCamera.mount.length===3?mountedCamera.mount:[0,1.5,.8];
      const position=object.localToWorld(new THREE.Vector3(mount[0],mount[1],mount[2]));
      const yaw=THREE.MathUtils.degToRad(customYaw===undefined?(mountedCamera.yaw??0):Number(customYaw));
      const pitch=THREE.MathUtils.degToRad(customPitch===undefined?(mountedCamera.pitch??0):Number(customPitch));
      const direction=new THREE.Vector3(Math.cos(yaw),Math.tan(pitch),Math.sin(yaw)).applyQuaternion(object.quaternion).normalize();
      thumbnailCamera.position.copy(position);
      thumbnailCamera.lookAt(position.clone().add(direction.multiplyScalar(Math.max(1,Number(mountedCamera.range)||60))));
      thumbnailCamera.fov=Number.isFinite(mountedCamera.fov)?mountedCamera.fov:48;
    }else{
      // Legacy/custom devices without a camera definition keep the generic
      // nearby preview instead of failing the device-card renderer.
      const position=object.position;
      const offset=vehicleCamera.offset(toWorld(position),object.rotation.y,lastState.obstacles,1,lastState.heightfield);
      thumbnailCamera.position.copy(position).add(new THREE.Vector3(offset.x,offset.y,offset.z));
      thumbnailCamera.lookAt(position.x,position.y+.9,position.z);
      thumbnailCamera.fov=48;
    }
    thumbnailCamera.far=Math.max(100,Number(mountedCamera?.range)||500);
    thumbnailCamera.updateProjectionMatrix();
    const samples=qualityName==='low'?0:thumbnailSamples;
    if(thumbnailSource.samples!==samples&&thumbnailSource.width===width)thumbnailSource.dispose();
    thumbnailSource.samples=samples;
    if(thumbnailTarget.width!==width){
      thumbnailSource.setSize(width,height);
      thumbnailTarget.setSize(width,height);
      pixels=new Uint8Array(width*height*4);
      thumbnailImage=new ImageData(width,height);
    }
    const generation=thumbnailGeneration,revision=sceneRevision,tick=lastState.tick;
    thumbnailPending=true;
    try{
      renderer.setRenderTarget(thumbnailSource);renderer.render(scene,thumbnailCamera);
      // Match the main canvas: linear lighting -> ACES/exposure -> sRGB bytes.
      thumbnailOutput.render(renderer,thumbnailTarget,thumbnailSource);
      renderer.readRenderTargetPixelsAsync(thumbnailTarget,0,0,width,height,pixels).then(()=>{
        if(graphicsLost||thumbnailGeneration!==generation)return;
        const stride=width*4;
        for(let y=0;y<height;y++){
          const start=(height-1-y)*stride;
          thumbnailImage.data.set(pixels.subarray(start,start+stride),y*stride);
        }
        for(const target of targets){
          if(!target.isConnected||target.dataset.deviceCamera!==id)continue;
          if(target.width!==width||target.height!==height){target.width=width;target.height=height}
          target.getContext('2d').putImageData(thumbnailImage,0,0);
          target.dataset.ready='true';
          target.dataset.renderedTick=String(tick);
          paintedThumbnails.set(target,{key,revision});
        }
      }).catch(error=>{if(!graphicsLost)console.warn('Device preview readback failed:',error)})
        .finally(()=>{thumbnailPending=false});
    }finally{
      renderer.setRenderTarget(null);
    }
  }
  function updateViewCamera(elapsed){
    const object=agents.get(cameraFocus)?.group;
    if(object){
      followTarget.copy(object.position);
      followTarget.y+=1;
      camera.position.add(followTarget).sub(controls.target);
      controls.target.copy(followTarget);
    }
    controls.update();
    viewCamera.copy(camera);
    if(object){
      // Apply occlusion only to the rendered camera; OrbitControls retains the user's orbit.
      const radius=camera.position.distanceTo(controls.target);
      const fraction=vehicleCamera.visibleFraction(toWorld(camera.position),toWorld(controls.target),lastState.obstacles,lastState.heightfield);
      const limit=fraction<1?Math.max(.2,radius*fraction-.15):radius;
      const previous=followRadius*radius/lastRequestedRadius;
      followRadius=!Number.isFinite(previous)||reducedMotion?.matches?limit:
        Math.min(limit,previous+(limit-previous)*-Math.expm1(-elapsed/140));
      lastRequestedRadius=radius;
      viewCamera.position.lerpVectors(controls.target,camera.position,followRadius/radius);
    }
  }
  const stage=canvas.closest('.mc-stage'),overlay=stage?.querySelector('.mc-map-overlay');
  const drawOverlay=createMapOverlay(stage);
  let lastLayers='';
  const agentLabel=canvas.closest('.mc-stage')?.querySelector('.mc-stage-agent');
  const labelPosition=new THREE.Vector3();
  function positionAgentLabel(width,height){
    if(!agentLabel)return;
    const id=agentLabel.dataset.stageAgent;
    const agent=id&&agents.get(id)?.group;
    let visible=false;
    if(agent?.visible&&width&&height){
      labelPosition.copy(agent.position);
      labelPosition.y+=1.5;
      labelPosition.project(viewCamera);
      const x=(labelPosition.x+1)*width/2,y=(1-labelPosition.y)*height/2;
      visible=labelPosition.z>=-1&&labelPosition.z<=1&&x>=0&&x<width&&y>=0&&y<height;
      if(visible){
        const w=agentLabel.offsetWidth,h=agentLabel.offsetHeight;
        const left=x+w+16>width?x-w-10:x+10;
        const top=y<h+20?y+18:y-h-14;
        agentLabel.style.transform='translate('+Math.round(Math.max(4,left))+'px,'+Math.round(Math.min(height-h-4,top))+'px)';
      }
    }
    agentLabel.style.visibility=visible?'visible':'hidden';
  }
  let renderWidth=0,renderHeight=0,renderedRevision=-1;
  const renderedCamera=new THREE.Matrix4(),renderedProjection=new THREE.Matrix4();
  const viewPosition=new THREE.Vector3(),enlargedDevices=[];
  function placeTruckCargo(truck,scale=1){
    const [width,height,depth]=truckCargo.size;
    partMesh.position.set(truckCargo.x,truckCargo.height+height/2,0).multiplyScalar(scale)
      .applyQuaternion(truck.quaternion).add(truck.position);
    partMesh.rotation.y=truck.rotation.y;
    partMesh.scale.set(width/1.8,height/1.8,depth/1.8).multiplyScalar(scale);
  }
  function renderViewport(height,loadedTruck){
    let scaledCargo=false;
    if(modern){
      viewCamera.updateMatrixWorld();
      const projection=viewCamera.projectionMatrix.elements[5];
      for(const {group,visual,industrialKind} of agents.values()){
        if(!industrialKind||!group.visible)continue;
        const depth=-viewPosition.copy(group.position).applyMatrix4(viewCamera.matrixWorldInverse).z;
        const scale=industrialDeviceScale(industrialKind,depth,height,projection);
        if(scale<=1)continue;
        visual.scale.setScalar(scale);
        enlargedDevices.push(visual);
        if(group===loadedTruck){placeTruckCargo(group,scale);scaledCargo=true}
      }
    }
    const hidden=[];
    if(overlay&&!overlay.hidden){
      // Only the inspected task's route should remain visible in the overview.
      const {paths,targets,agent,task}=overlay.dataset;
      const inactiveTargets=[...markers].filter(([id])=>targets==='false'||(task&&id!==task)).map(([,marker])=>marker);
      for(const object of [...(paths==='false'||agent||task?[routeLine]:[]),...inactiveTargets]){
        if(object.visible){object.visible=false;hidden.push(object)}
      }
    }
    try{renderer.render(scene,viewCamera)}finally{
      for(const object of hidden)object.visible=true;
      // Device cameras use the normal model dimensions.
      for(const visual of enlargedDevices)visual.scale.setScalar(1);
      enlargedDevices.length=0;
      if(scaledCargo)placeTruckCargo(loadedTruck);
    }
  }
  function animate(now){
    if(graphicsLost)return;
    requestAnimationFrame(animate);
    if(document.hidden||canvas.closest('[inert]'))return;
    if(now+1<nextRenderAt)return;
    const interval=1000/quality.profile(qualityName).frameRate;
    nextRenderAt=(now>=nextRenderAt+interval?now:nextRenderAt)+interval;
    const elapsed=now-lastRenderAt;
    lastRenderAt=now;
    if(transitions.size)sceneRevision++;
    for(const [id,transition] of transitions){
      const agent=agents.get(id);
      if(!agent){transitions.delete(id);continue}
      const p=motion.position(transition.from,transition.to,transition.start,transition.duration,reducedMotion?.matches?transition.start+transition.duration:now);
      if(agent.group.position.x!==p.x||agent.group.position.y!==p.y||agent.group.position.z!==p.z)renderer.shadowMap.needsUpdate=true;
      agent.group.position.set(p.x,p.y,p.z);
      const spec=lastState?.agents.find(a=>a.id===id);
      if(spec&&!window.SandboxSensors.isAir(spec))agent.group.position.y=floor(p.x+center,p.z+center);
      if(p.done)transitions.delete(id);
    }
    let loadedTruck=null;
    const carrier=partMesh.visible&&agents.get(carriedBy);
    if(carrier?.industrialKind==='truck'){
      loadedTruck=carrier.group;
      placeTruckCargo(loadedTruck);
    }else if(carrier){
      partMesh.position.copy(carrier.group.position);
      partMesh.position.y+=lastState?.sceneId?.startsWith('lunar')?1.8:3;
    }
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(w&&h&&(w!==renderWidth||h!==renderHeight)){
      renderWidth=w;renderHeight=h;
      renderer.setSize(w,h,false);setViewportProjection(w/h);
      renderedRevision=-1;
    }
    updateViewCamera(elapsed);
    viewCamera.updateMatrixWorld();
    // Keep the last composite while a replay is paused. Camera damping and
    // tracking can still move the rendered view between World snapshots.
    const layers=overlay&&!overlay.hidden?JSON.stringify(overlay.dataset):'';
    if(layers!==lastLayers){lastLayers=layers;renderedRevision=-1}
    if(w&&h&&(renderedRevision!==sceneRevision||!renderedCamera.equals(viewCamera.matrixWorld)||
        !renderedProjection.equals(viewCamera.projectionMatrix))){
      if(overlay&&!overlay.hidden&&lastSelected==='global'){
        drawOverlay(viewCamera,w,h,lastState,agents,lastFrameHistory,lastFrameIndex,center,floor,overlay.dataset.agent,historyStart);
      }
      renderViewport(h,loadedTruck);
      renderedRevision=sceneRevision;
      renderedCamera.copy(viewCamera.matrixWorld);
      renderedProjection.copy(viewCamera.projectionMatrix);
    }
    positionAgentLabel(w,h);
    thumbnails(now);
  }
  requestAnimationFrame(animate);
  return {update,resetCamera,setQuality,setTrackedAgent,setPresentation:authoredPresentation.setRelease,
    get lunarStatus(){return lunarEnvironment?.root.visible?canvas.dataset.assets:undefined},
    retryLunarAssets(){if(lunarEnvironment?.root.visible)void lunarEnvironment.retry()}
  };
};
