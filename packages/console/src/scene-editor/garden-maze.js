import * as THREE from 'three';
import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
import Core from '../../../scene-core/src/index.js';
import {inspectGLB,readGLB} from '../../../scene-core/src/glb.js';
import {scaling} from '../../../scene-core/src/scene-math.js';
import maze from '../../../world/scenes/garden-maze.json';
import {disposeGLTF} from './asset-visual.mjs';
import * as Garden from './garden-model.js';

const colors={rose:0xf04d72,amber:0xff971a,wisteria:0x995eda,jade:0x25c8bd,sundial:0x155976};
const entry=0x008f93, exit=0xe55e17;

function gardenDocument(engine,id,layout=maze) {
  // Use the same physical layout for the editable project and the headless
  // scene. No local world or initial simulation snapshot is needed.
  const doc=Core.fromScene(layout,engine,42,{staticOnly:true});
  doc.id=id;
  doc.name=maze.name;
  return doc;
}

export function createGardenMaze(engine,id) {
  return buildGardenProject(gardenDocument(engine,id));
}

// The built-in world can use the meshes directly, without a GLB round trip
// or requiring IndexedDB and a saved editor project on first launch.
export function createGardenModel(engine,layout=maze) {
  return arrangeGarden(gardenDocument(engine,maze.id,layout),layout);
}

function arrangeGarden(doc,layout=maze) {
  doc.format=Core.HIERARCHY_FORMAT;
  const center=doc.world.worldSize/2;
  const entities=new Map(doc.entities.map(e=>[e.id,e]));
  const scene=new THREE.Scene();
  const leaves=Garden.foliage();
  const paint=new THREE.MeshStandardMaterial({vertexColors:true,roughness:.76});

  function group(id,name) {
    doc.entities.push(Core.entity(id,'group',name,[center,0,center],[1,1,1]));
  }
  function attach(entity,mesh,parentId) {
    if (parentId) entity.parentId=parentId;
    mesh.position.fromArray(entity.position).sub(new THREE.Vector3(center,0,center));
    mesh.rotation.y=entity.rotation;
    mesh.name=entity.name;
    mesh.userData.threebox={version:1,entityId:entity.id,kind:entity.kind,config:entity.config};
    scene.add(mesh);
  }
  function place(id,name,geometry,position,parentId,angle=0,kind='decoration') {
    geometry.computeBoundingBox();
    const size=geometry.boundingBox.getSize(new THREE.Vector3()).toArray().map(n=>Math.max(n,.1));
    const entity=Core.entity(id,kind,name,position,size);
    entity.rotation=angle;
    doc.entities.push(entity);
    entities.set(id,entity);
    attach(entity,new THREE.Mesh(geometry,paint),parentId);
    return entity;
  }

  group('outer','外围绿篱');
  group('east-west','横向绿篱');
  group('north-south','纵向绿篱');
  group('landmarks','门楼与花廊');
  group('garden','园灯与塔柏');
  const runs=new Map();
  for (const e of doc.entities) {
    if (e.kind!=='obstacle') continue;
    if (e.id==='fountain') {
      e.name='中央日晷泉';
      attach(e,new THREE.Mesh(Garden.sundial(),paint));
      continue;
    }
    const key=e.size.join(',');
    if (!runs.has(key)) runs.set(key,Garden.hedge(e.size));
    const outer=e.id.startsWith('border');
    const horizontal=e.size[0]>e.size[2];
    e.name=(outer?'外围绿篱':horizontal?'横向绿篱':'纵向绿篱')+' '+e.id.slice(-2);
    attach(e,new THREE.Mesh(runs.get(key),leaves),outer?'outer':horizontal?'east-west':'north-south');
  }

  const floor=Core.entity('paving','decoration','砂岩铺地',[center,0,center],[doc.world.worldSize,.1,doc.world.worldSize]);
  doc.entities.push(floor);
  entities.set(floor.id,floor);
  attach(floor,Garden.paving(doc.world.worldSize));
  const vehicle=entities.get('rover-1');
  vehicle.name='迷宫巡游车';
  vehicle.size=[3.08,2.39,2.34];
  attach(vehicle,new THREE.Mesh(Garden.rover(),paint));

  const north=layout.obstacles.find(o=>o.id==='border-01');
  const northZ=north?north.y+north.h/2:2;
  for (const south of [true,false]) {
    const pad=entities.get(south?'resource-warehouse':'resource-site');
    const color=south?entry:exit;
    const scale=!south&&pad.position[2]<northZ ? .5 : 1;
    pad.size=[7.66*scale,.14,7.66*scale];
    pad.name=south?'南门 · 入口':'北门 · 出口';
    attach(pad,new THREE.Mesh(Garden.medallion(color).scale(scale,1,scale),paint),'landmarks');
    place(south?'south-gate':'north-gate',south?'南门 · 碧色旗':'北门 · 橙色旗',
      Garden.gate(color,true).scale(1,1,south?1:(north?.h??4)/4),[center,0,south?254:northZ],'landmarks');
  }
  for (const task of doc.tasks) {
    const [x,z]=task.target;
    if (task.id==='exit') task.targetEntityId='resource-site';
    else {
      const color=colors[task.id];
      const pad=place('pad-'+task.id,task.name, Garden.medallion(color),[x,0,z],'landmarks',0,'waypoint');
      task.targetEntityId=pad.id;
      if (task.id!=='sundial') {
        const angle=['amber','wisteria'].includes(task.id)?Math.PI/2:0;
        place('arch-'+task.id,task.name+' · 拱门',Garden.gate(color),[x,0,z],pad.id,angle);
      }
    }
    delete task.target;
  }

  const tree=Garden.cypress(),lamp=Garden.lamp(),tower=Garden.turret();
  for (const x of [2,254]) for (const z of [northZ,254]) {
    place('tower-'+x+'-'+z,'角楼',tower,[x,0,z],'garden');
  }
  for (const side of [2,254]) for (const t of [14,38,62,86,110,146,170,194,218,242]) {
    for (const [x,z] of [[side,t],[t,side===2?northZ:side]]) {
      place('cypress-'+x+'-'+z,'塔柏',tree,[x,4,z],'garden');
    }
  }
  // Four planting schemes let a walker recognise each quarter from the
  // ground. Children follow their hedge when a run is moved in the editor.
  const schemes=[
    [colors.wisteria,[0x705381,0xb881d4,0xe1baff],[[26,14],[38,74],[86,26],[98,62],[50,110],[110,98]]],
    [colors.jade,[0x176253,0x37a76c,0x98d556],[[158,74],[182,38],[218,26],[242,86],[206,110],[158,110]]],
    [colors.rose,[0xaa4051,0xf07b8c,0xffbac0],[[14,146],[50,170],[98,182],[74,206],[38,230],[110,242]]],
    [colors.amber,[0xb65822,0xf39426,0xffce54],[[158,146],[242,170],[182,194],[218,206],[134,218],[182,242]]],
  ];
  const garlands=[],trees=[];
  for (const [color,palette,sites] of schemes) {
    const canopy=Garden.floweringTree(palette);
    garlands.push(Garden.garland(color));
    for (let [x,z] of sites) {
      let wall=layout.obstacles.find(o=>x>o.x && x<o.x+o.w && z>o.y && z<o.y+o.h);
      if (layout!==maze) {
        // Snap each garden planting to a real hedge in the generated layout.
        const best=layout.obstacles.filter(o=>o.id.startsWith('maze-hedge-')).map(o=>{
          const a=Math.max(o.x+4,Math.min(o.x+o.w-4,x)), b=Math.max(o.y+4,Math.min(o.y+o.h-4,z));
          return {wall:o,x:a,z:b,dist:Math.hypot(a-x,b-z)};
        }).sort((a,b)=>a.dist-b.dist)[0];
        if(!best||trees.some(([u,v])=>Math.hypot(u-best.x,v-best.z)<8))continue;
        ({wall,x,z}=best);
      }
      if(!wall)continue;
      place('tree-'+x+'-'+z,'花树',canopy,[x,0,z],wall.id,(x+z)*.01);
      trees.push([x,z]);
    }
  }
  const pads=doc.tasks.map(t=>entities.get(t.targetEntityId).position);
  const nearPad=(x,z)=>pads.some(([a,,b])=>Math.hypot(a-x,b-z)<10);
  // Mark hedge ends, never a gap or a turning lane.
  for (const wall of layout.obstacles) {
    if (wall.id==='fountain') continue;
    const horizontal=wall.w>wall.h;
    const start=horizontal?wall.x:wall.y;
    const length=horizontal?wall.w:wall.h;
    const row=(horizontal?wall.y:wall.x)/12;
    // Align the cascades between junctions rather than across other runs.
    for (let t=8+12*Math.ceil(start/12)+12*(row%3); t<start+length-5; t+=36) {
      const x=horizontal?t:wall.x+2, z=horizontal?wall.y+2:t;
      if (nearPad(x,z) || Math.hypot(x-center,z-248)<10) continue;
      const garland=garlands[(x>center?1:0)+(z>center?2:0)];
      place('flowers-'+x+'-'+z,'垂花',garland,[x,wall.height-1.6,z],wall.id,horizontal?0:Math.PI/2);
    }
    if (wall.id.startsWith('border')) continue;
    const x=wall.x+2,z=wall.y+2;
    for (const [a,b] of [[x,z],[wall.x+wall.w-2,wall.y+wall.h-2]]) {
      if (Math.abs(a-center)<12 && Math.abs(b-center)>116 || nearPad(a,b) ||
        trees.some(([u,v])=>Math.hypot(a-u,b-v)<5)) continue;
      const key='lamp-'+a+'-'+b;
      if (!entities.has(key)) place(key,'铜顶园灯',lamp,[a,wall.height-.08,b],wall.id);
    }
  }

  return {scene,entities};
}

// Also used by the standalone example, which supplies the same static
// document from Node and only needs the browser for canvas and GLB export.
export async function buildGardenProject(doc) {
  const {scene,entities}=arrangeGarden(doc);
  // A single, self-contained glTF shares the tile textures and repeated
  // meshes. Reference the exported node IDs, independent of exporter order.
  try {
    const bytes=new Uint8Array(await new GLTFExporter().parseAsync(scene,{binary:true,trs:true}));
    const digest=await Core.digest(bytes);
    const name='日晷花园迷宫.glb',metadata=inspectGLB(bytes);
    doc.assets[digest]={name,digest,metadata};
    readGLB(bytes).json.nodes.forEach((node,nodeIndex)=>{
      const e=entities.get(node.extras.threebox.entityId);
      e.assetId=digest;
      e.visual={nodeIndex,matrix:scaling(e.size.map(n=>1/n))};
    });
    return {document:Core.validateDocument(doc),asset:{name,digest,metadata,bytes}};
  } finally {
    disposeGLTF({scene});
  }
}
