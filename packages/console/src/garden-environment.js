import {explorationTrail,isExploration,trailColor} from './maze-view';
import * as THREE from 'three';
import maze from '../../world/scenes/garden-maze.json';
import {createGardenModel} from './scene-editor/garden-maze.js';
import {disposeGLTF} from './scene-editor/asset-visual.mjs';
import {pedestal,batchPlantings} from './garden-display.js';

export const isGardenMaze=state=>state.sceneId===maze.id && state.worldSize===maze.worldSize;
export function gardenLayoutKey(state) {
  return isExploration(state)?JSON.stringify([state.obstacles,state.tasks[0].target]):'';
}

export function createGardenEnvironment(scene,renderer,state,key) {
  const site=state.tasks[0]?.target??maze.resource.site;
  const layout=key?{...maze,obstacles:state.obstacles,resource:{...maze.resource,site},
    tasks:[{...maze.tasks.find(t=>t.id==='exit'),target:site,dependsOn:[]}]}:maze;
  const original=new Map(layout.obstacles.map(wall=>[wall.id,wall]));
  const {scene:model,entities}=createGardenModel(window.SandboxEngine,layout);
  const root=new THREE.Group();
  root.name=maze.name;
  root.add(...model.children);
  scene.add(root);
  const rover=root.children.find(m=>m.userData.threebox.kind==='agent');
  rover.removeFromParent();
  rover.position.set(0,0,0);
  rover.rotation.set(0,0,0);
  rover.geometry.userData.sharedAgentAsset=true;
  rover.receiveShadow=true;
  // The changing vehicle uses a small contact shadow. The garden shadow
  // map only needs to be rebuilt when its physical layout changes.
  const contact=new THREE.Mesh(new THREE.CircleGeometry(1,24),
    new THREE.MeshBasicMaterial({color:0x15261c,transparent:true,opacity:.38,depthWrite:false}));
  contact.rotation.x=-Math.PI/2;
  contact.position.y=.03;
  contact.scale.set(1.8,1.22,1);
  contact.geometry.userData.sharedAgentAsset=true;
  rover.add(contact);

  // A live edit can move a hedge between frames. Move its flowers, trees
  // and lamps with it, including those drawn in a single instanced batch.
  const anchored=[];
  for (const mesh of root.children) {
    const entity=entities.get(mesh.userData.threebox.entityId);
    const wall=original.get(entity.kind==='obstacle'?entity.id:entity.parentId);
    if (wall) anchored.push({wall,mesh,x:mesh.position.x,z:mesh.position.z});
  }
  const refreshPlantings=batchPlantings(root);
  const anisotropy=Math.min(renderer.capabilities.getMaxAnisotropy(),4);
  for (const mesh of root.children) {
    mesh.castShadow=mesh.userData.threebox?.entityId!=='paving';
    mesh.receiveShadow=true;
    if (mesh.userData.threebox?.kind==='obstacle') mesh.renderOrder=-1;
    if (mesh.material.map) mesh.material.map.anisotropy=anisotropy;
  }
  pedestal(root,maze.worldSize);
  const sunlight=new THREE.DirectionalLight(0xffe1ab,3.05);
  sunlight.position.set(-155,245,109);
  sunlight.castShadow=true;
  sunlight.shadow.autoUpdate=false;
  sunlight.shadow.mapSize.setScalar(Math.min(2048,renderer.capabilities.maxTextureSize));
  sunlight.shadow.normalBias=.055;
  sunlight.shadow.bias=-.00012;
  Object.assign(sunlight.shadow.camera,{left:-182,right:182,bottom:-182,top:182,near:5,far:550});
  sunlight.shadow.camera.updateProjectionMatrix();
  root.add(new THREE.HemisphereLight(0xf2fbff,0xc3c9a8,1.76),sunlight,sunlight.target);

  function mount(obstacles) {
    const live=new Map();
    for (const obstacle of obstacles) {
      const base=original.get(obstacle.id);
      if (base&&['w','h','height'].every(key=>obstacle[key]===base[key])) live.set(obstacle.id,obstacle);
    }
    for (const {wall,mesh,x,z} of anchored) {
      const current=live.get(wall.id);
      mesh.visible=!!current;
      if (!current) continue;
      mesh.position.x=x+current.x-wall.x;
      mesh.position.z=z+current.y-wall.y;
      mesh.updateMatrix();
    }
    refreshPlantings(null);
    sunlight.shadow.needsUpdate=true;
    // New and resized obstacles still use the normal World geometry.
    return obstacles.filter(o=>!live.has(o.id));
  }
  function dispose(){
    root.removeFromParent();
    sunlight.shadow.dispose();
    root.traverse(o=>{if(o.isInstancedMesh)o.dispose()});
    disposeGLTF({scenes:[root,rover]});
  }
  return {root,rover,mount,key,dispose};
}

// Keep the fallback plan readable at phone scale. The usual overlay still
// projects routes and devices using the full, unpadded World coordinates.
export function drawGardenWalls(ctx,state) {
  ctx.save();
  ctx.scale(ctx.canvas.width/state.worldSize,ctx.canvas.height/state.worldSize);
  for (const {id,x,y,w,h} of state.obstacles) {
    ctx.fillStyle='#5c482034';
    ctx.fillRect(x+.45,y+.8,w,h);
    ctx.fillStyle='#285646';
    ctx.fillRect(x,y,w,h);
    if (id==='fountain') {
      ctx.fillStyle='#118685';
      ctx.fillRect(x+.6,y+.6,w-1.2,h-1.2);
      ctx.strokeStyle='#f5d486';
      ctx.lineWidth=.8;
      ctx.beginPath();
      ctx.arc(x+w/2,y+h/2,Math.min(w,h)*.32,0,Math.PI*2);
      ctx.moveTo(x+w/2,y+h/2);
      ctx.lineTo(x+w*.72,y+h*.2);
      ctx.stroke();
    } else if (w>1&&h>1) {
      ctx.fillStyle=id.startsWith('border')?'#386c45':'#538048';
      ctx.fillRect(x+.32,y+.26,w-.64,h-.92);
      ctx.fillStyle='#91b360';
      ctx.fillRect(x+.32,y+.26,w-.64,.36);
    }
  }
  const north=state.obstacles.find(o=>o.id==='border-01');
  for (const [y,color] of [[north?north.y+north.h/2-.75:0,'#db611c'],[state.worldSize-1.5,'#008f93']]) {
    ctx.fillStyle=color;
    ctx.fillRect(state.worldSize/2-4,y,8,1.5);
  }
  if(isExploration(state))for(const {x,y,w,h,repeated} of explorationTrail(state).segments){
    ctx.fillStyle=trailColor(repeated);
    ctx.fillRect(x-w/2,y-h/2,w,h);
  }
  ctx.restore();
}
