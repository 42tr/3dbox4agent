import * as THREE from 'three';
import {Line2} from 'three/addons/lines/Line2.js';
import {LineGeometry} from 'three/addons/lines/LineGeometry.js';
import {LineMaterial} from 'three/addons/lines/LineMaterial.js';
import core from '../../../scene-core/src/index.js';
import {frameOverview,sceneBounds} from '../scene-editor/scene-framing.js';

// Survey annotations are independent of the shared entity models.
const vector=(p,y=0)=>new THREE.Vector3(p[0],y,p[1]);
const colors={agent:0x4df5d1,job:0xc3adff,active:0xffc579,done:0x58e1a4,conflict:0xff786f};
export function createSurveyLayer({scene,camera,canvas,orbit,disposeTree,invalidate}){
 const root=new THREE.Group(),base=new THREE.Group(),travel=new THREE.Group();
 root.add(base,travel);scene.add(root);
 let doc,center=0,labels=[],markers=[],paths=[],zone,relations=[];
 let cursor,shapeKey,halos=[];
 const cursorRing=disc(root,0xe5f9ff,.82,1,.84,.08);
 cursorRing.material.depthTest=false;
 const outline=new THREE.Box3Helper(new THREE.Box3(),0x95f5e4);
 outline.material.depthTest=false;outline.material.transparent=true;
 outline.renderOrder=4;
 root.add(outline);
 cursorRing.visible=outline.visible=false;
 function setPicker(next){
  hover();cursor=next;
 }
 function hover(entity,p){
  if(!cursor)return;
  outline.visible=!!entity;
  cursorRing.visible=!entity&&!!p&&p[0]>=0&&p[0]<=center*2&&p[2]>=0&&p[2]<=center*2;
  cursor.hidden=!outline.visible&&!cursorRing.visible;
  if(entity){
   const b=core.bounds(entity),y=entity.position[1];
   outline.box.min.set(b.x,y,b.y);
   outline.box.max.set(b.x+b.w,y+b.height,b.y+b.h);
   cursor.textContent=entity.name+(entity.kind==='obstacle'?' · 在建筑外侧设点':'');
  }else if(cursorRing.visible){
   cursorRing.position.set(p[0],.08,p[2]);
   cursor.textContent='X '+p[0].toFixed(1)+' m   /   Z '+p[2].toFixed(1)+' m';
  }
  invalidate();
 }
 const v=new THREE.Vector3();
 function clear(group){disposeTree(group);group.clear()}
 function disc(parent,color,inner,outer,opacity,y){
  const ring=new THREE.Mesh(new THREE.RingGeometry(inner,outer,64),new THREE.MeshBasicMaterial({
   color,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,toneMapped:false,
  }));
  ring.rotation.x=-Math.PI/2;ring.position.y=y;
  parent.add(ring);
  return ring;
 }
 function path(parent,points,color,dash=false){
  if(points.length<2)return;
  const props={color,depthWrite:false,transparent:true,opacity:dash?.72:.95,toneMapped:false};
  const geometry=new LineGeometry().setPositions(points.flatMap(v=>[v.x,v.y,v.z]));
  const material=new LineMaterial({...props,linewidth:dash?1.8:2.8,dashed:dash,dashSize:1,gapSize:.7});
  const line=new Line2(geometry,material);
  if(dash)line.computeLineDistances();
  parent.add(line);
 }
 function setup(next){
  doc=next;center=doc.world.worldSize/2;
  root.position.set(-center,0,-center);
  orbit.minDistance=4;orbit.maxDistance=center*9;
  orbit.maxPolarAngle=Math.PI*.43;
 }
 function mark(next){
  markers=next.markers;labels=next.labels;zone=next.zone;relations=next.relations;
  // Movement only changes the transform. Keep GPU buffers for rings, links
  // and zones until their shape, color or attachment changes.
  const key=JSON.stringify([zone,relations,markers.map(m=>[m.key,m.tone,m.radius,m.y])]);
  if(key===shapeKey){
   for(const [i,g] of halos)g.position.copy(vector(markers[i].point));
   invalidate();return;
  }
  shapeKey=key;halos=[];
  clear(base);
  if(zone){
   const disk=new THREE.Group();
   disk.position.copy(vector(zone.center));
   disc(disk,0xff806f,0,zone.radius,.24,.08);
   disc(disk,0xff9377,Math.max(0,zone.radius-.24),zone.radius,.9,.09);
   base.add(disk);
  }
  for(const [from,to] of relations){
   const a=vector(from,.45),b=vector(to,.45);
   path(base,[a,b],colors.job,true);
   const dir=b.clone().sub(a),length=dir.length();
   if(length>3){
    const arrow=new THREE.Mesh(new THREE.ConeGeometry(.54,1.55,3),new THREE.MeshBasicMaterial({color:colors.job,toneMapped:false}));
    arrow.position.copy(a).lerp(b,.58);
    arrow.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0),dir.normalize());
    base.add(arrow);
   }
  }
  for(const [i,m] of markers.entries()){
   if(!m.tone)continue;
   const color=colors[m.tone];
   const g=new THREE.Group();
   g.position.copy(vector(m.point));
   halos.push([i,g]);
   const r=m.radius,y=m.vehicle?0:m.y;
   const border=disc(g,color,r*.94,r,.96,y+.1);
   // Show targets behind tall buildings, but never draw through the vehicle.
   border.material.depthTest=!!m.vehicle;border.renderOrder=2;
   disc(g,color,0,r,.14,y+.08);
   if(!m.vehicle)disc(g,color,0,Math.min(.55,r*.34),1,m.y+.11);
   base.add(g);
  }
  invalidate();
 }
 function trails(next){
  if(paths===next)return;
  paths=next;
  clear(travel);
  for(const {points,route} of paths){
   const moved=points.filter(([x,z],i)=>!i||x!==points[i-1][0]||z!==points[i-1][1]);
   path(travel,moved.map(p=>vector(p,.28)),colors.agent);
   path(travel,route.map(p=>vector(p,.32)),colors.active,true);
  }
  invalidate();
 }
 function project(){
  if(!labels.length)return;
  const width=canvas.clientWidth,height=canvas.clientHeight;
  // Measure all labels before writing styles. Prefer a place above the anchor,
  // then try below it when a second vehicle or job uses the same location.
  const occupied=[];
  const measured=labels.filter(m=>m.node).map(m=>({...m,half:m.node.offsetWidth/2,h:m.node.offsetHeight}));
  for(const {node,point,y,half,h} of measured){
   v.set(point[0]-center,y,point[1]-center).project(camera);
   const x=(v.x+1)*width/2,groundY=(1-v.y)*height/2;
   const visible=Math.abs(v.z)<=1&&x>=0&&x<=width&&groundY>=0&&groundY<=height;
   node.style.visibility=visible?'visible':'hidden';
   if(!visible)continue;
   const px=Math.min(width-half-4,Math.max(half+4,x));
   const min=h+(height<320?39:62);
   const max=height-(height<320?34:55);
   const fits=y=>y>=min&&y<=max&&!occupied.some(q=>Math.abs(q.x-px)<q.half+half+4&&Math.abs(q.y-y)<h+3);
   const offset=height<320?12:22;
   let py=groundY-offset;
   while(py>=min&&!fits(py))py-=h+4;
   if(py<min){
    py=groundY+offset+h;
    while(py<=max&&!fits(py))py+=h+4;
    if(py>max)py=Math.min(Math.max(groundY-offset,h+4),height-4);
   }
   occupied.push({x:px,y:py,half});
   node.style.left=px+'px';node.style.top=py+'px';
   const below=py>groundY;
   node.style.setProperty('--stem',Math.max(0,below?py-h-groundY-3:groundY-py-3)+'px');
   node.style.setProperty('--dy',below?'0%':'100%');
   node.style.setProperty('--dx',(x-px)+'px');
  }
 }
 function fit(top=false){
  if(!doc)return;
  const layout=sceneBounds(doc),{corner}=layout;
  for(const {point:[x,z],y,radius} of markers){
   corner(x-radius,y,z);corner(x+radius,y,z);
   corner(x,y,z-radius);corner(x,y,z+radius);
  }
  if(zone)for(const dx of [-1,1])for(const dz of [-1,1])
   corner(zone.center[0]+dx*zone.radius,0,zone.center[1]+dz*zone.radius);
  frameOverview(camera,orbit,layout,canvas.clientWidth,canvas.clientHeight,top);
  orbit.update();
 }
 function focus(point){
  const offset=camera.position.clone().sub(orbit.target);
  orbit.target.set(point[0]-center,0,point[1]-center);
  camera.position.copy(orbit.target).add(offset.setLength(Math.min(38,offset.length())));
  orbit.update();
 }
 return {setup,mark,trails,fit,focus,project,setPicker,hover,get picking(){return !!cursor}};
}
