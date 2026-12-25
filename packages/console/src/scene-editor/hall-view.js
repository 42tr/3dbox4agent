import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {createAssetLibrary,disposeGLTF} from './asset-visual.mjs';
import hall from '../../../world/src/drone-training/hall.json';
import {simplifyHallNets} from '../drone-hall-net.mjs';
import model from '../../assets/drone-training/hall.glb';

// Match the original flight view's anti-aliasing of the fine wire nets.
// Apply it only to the official asset, before cloning its individual nodes.
export function createTrainingAssetLibrary(readBytes){
 return createAssetLibrary(readBytes,(hash,scene)=>{
  if(hash===hall.source.assetSha256)simplifyHallNets(scene);
 });
}

// The existing flight viewer embeds this same GLB as a data URL. Decoding
// locally also works from the standalone console with the network disabled.
export function hallBytes(){
 const binary=atob(model.slice(model.indexOf(',')+1));
 const bytes=new Uint8Array(binary.length);
 for(let i=0;i<bytes.length;i++)bytes[i]=binary.charCodeAt(i);
 return bytes;
}

// Both the kit and the editor's 100 m ground plane are centred on the origin.
export function frameHall(camera,orbit,view){
 const poses={
  inside:[[-6,8.4,26],[2.2,6.8,-5]],
  roof:[[4,9.2,30],[0,8.6,-7]],
  rings:[[-4,7.8,17],[4.5,6.3,-1]],
  frames:[[-16.4,12.55,-8.8],[-4.75,7,-23]],
  site:[[24,35,49],[0,3,0]],
  plan:[[27,66,6],[0,7.2,0]],
 };
 const [position,target]=poses[view];
 camera.position.set(...position);
 orbit.target.set(...target);
 if(view==='frames'&&camera.aspect<1.48){
  // Moving back on a narrow display also shifts the apparent centre of the
  // two rows. Aim closer to the middle, keeping the far frame below the tools.
  const back=Math.min(35,36*(1.48-camera.aspect));
  camera.position.z+=back;
  orbit.target.x+=Math.min(4,back*.17);
  orbit.target.y+=Math.min(1.3,back*.15);
 }
 if(view==='site'||view==='plan'){
  const distance=camera.position.distanceTo(orbit.target);
  const scale=Math.max(1,(view==='plan'?1.55:1.12)/Math.max(.25,camera.aspect));
  camera.position.sub(orbit.target).setLength(distance*scale).add(orbit.target);
 }
 orbit.update();
}

// Render the actual downloadable asset. Do not create an extra WebGL context
// until the user opens this specific lesson, or keep it while editing.
export function createHallPreview(canvas,ready,failed){
 const renderer=new THREE.WebGLRenderer({canvas,antialias:true});
 renderer.setPixelRatio(Math.min(window.devicePixelRatio,2));
 renderer.toneMapping=THREE.ACESFilmicToneMapping;
 const scene=new THREE.Scene();
 scene.background=new THREE.Color(0x152133);
 const light=new THREE.DirectionalLight(0xffeddc,2.3);
 light.position.set(-15,45,32);
 scene.add(new THREE.HemisphereLight(0xe2f1ff,0xadb7cc,2.25),light);
 const camera=new THREE.PerspectiveCamera(50,1,.1,400);
 const controls=new OrbitControls(camera,canvas);
 controls.minDistance=3;controls.maxDistance=170;
 controls.maxPolarAngle=Math.PI*.498;
 let disposed=false,asset,pose='inside';
 const roof=[];
 function draw(){if(!disposed&&asset)renderer.render(scene,camera)}
 function view(next){
  pose=next;
  for(const node of roof)node.visible=next!=='plan';
  frameHall(camera,controls,next);
  draw();
 }
 function resize(){
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w||!h||disposed)return;
  renderer.setSize(w,h,false);
  camera.aspect=w/h;
  camera.updateProjectionMatrix();
  view(pose);
 }
 const observer=new ResizeObserver(resize);
 observer.observe(canvas);
 resize();
 controls.addEventListener('change',draw);
 new GLTFLoader().parseAsync(hallBytes().buffer,'').then(gltf=>{
  if(disposed){disposeGLTF(gltf);return}
  asset=gltf;
  simplifyHallNets(gltf.scene);
  gltf.scene.traverse(node=>{
   if(/^(roof-|truss-|light-)/.test(node.userData?.threebox?.entityId))roof.push(node);
  });
  scene.add(gltf.scene);
  view(pose);
  ready();
 }).catch(()=>{if(!disposed)failed()});
 return {view,dispose(){
  disposed=true;
  observer.disconnect();
  controls.removeEventListener('change',draw);
  controls.dispose();
  if(asset)disposeGLTF(asset);
  renderer.dispose();
 }};
}
