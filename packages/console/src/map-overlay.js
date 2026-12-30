import * as THREE from 'three';
import {isExploration,explorationTrail,trailColor} from './maze-view';

// Draw annotations outside WebGL so sensor images never capture operator hints.
export function createMapOverlay(stage){
 const surface=stage?.querySelector('.mc-map-overlay');
 const footprint=stage?.querySelector('.mc-footprint');
 if(!surface||!footprint)return ()=>{};
 const ctx=surface.getContext('2d'),mini=footprint.getContext('2d');
 const point=new THREE.Vector3(),ray=new THREE.Raycaster(),ground=new THREE.Plane(new THREE.Vector3(0,1,0),0);
 const project=(x,y,z,camera)=>point.set(x,y,z).project(camera);
 return function draw(camera,w,h,state,agents,history,index,center,floor,id,historyStart=0){
  if(!state||!w||!h)return;
  const ratio=Math.min(2,window.devicePixelRatio||1);
  if(surface.width!==Math.round(w*ratio)||surface.height!==Math.round(h*ratio)){
   surface.width=Math.round(w*ratio);surface.height=Math.round(h*ratio);
  }
  ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,w,h);
  mini.clearRect(0,0,220,170);
  // Horizon rays terminate at the far plane. Canvas clipping handles off-map corners.
  mini.beginPath();
  for(const [x,y] of [[-1,-1],[1,-1],[1,1],[-1,1]]){
   ray.setFromCamera({x,y},camera);
   if(!ray.ray.intersectPlane(ground,point))ray.ray.at(camera.far,point);
   mini.lineTo((point.x+center)*110/center,(point.z+center)*85/center);
  }
  mini.closePath();mini.fillStyle='#91deff26';mini.fill();
  mini.strokeStyle='#a6e7ff';mini.lineWidth=3;mini.stroke();
  const {devices,paths,sensing,targets,task,targetX,targetY}=surface.dataset;
  ctx.lineJoin='round'; ctx.lineCap='round';
  const screen=(x,y,z)=>{
   const p=project(x,y,z,camera);
   return Math.abs(p.z)<=1?[(1+p.x)*w/2,(1-p.y)*h/2]:null;
  };
  function circle(p,r,color,fill){
   if(!p)return;
   ctx.beginPath();ctx.arc(...p,r,0,Math.PI*2);ctx.fillStyle=fill;ctx.fill();
   ctx.strokeStyle=color;ctx.lineWidth=2;ctx.stroke();
  }
  function path(points,color,pattern,width=2){
   ctx.beginPath();let pen=false;
   for(const p of points){
    if(p){if(pen)ctx.lineTo(...p);else ctx.moveTo(...p)}
    pen=!!p;
   }
   ctx.lineWidth=width;ctx.strokeStyle=color;ctx.setLineDash(pattern);ctx.stroke();ctx.setLineDash([]);
  }
  const exploration=isExploration(state);
  if(paths==='true'&&exploration){
   // Keep observer annotations out of vehicle camera renders. This trail
   // includes earlier visits even when the rolling frame history has expired.
   for(const {x,y,w,h,repeated} of explorationTrail(state).segments){
    const dx=w>h?w/2:0,dy=w>h?0:h/2;
    path([screen(x-dx-center,.14,y-dy-center),screen(x+dx-center,.14,y+dy-center)],trailColor(repeated),[],4);
   }
  }
  if(targets==='true'){
   const places=task?(targetX!==undefined&&targetY!==undefined?[[Number(targetX),Number(targetY)]]:[]):
     state.tasks.filter(t=>t.status==='active'&&t.target).map(t=>t.target);
   for(const [x,y] of places){
    const spot=screen(x-center,floor(x,y),y-center);
    circle(spot,14,'#182239dc','#9a9bff35');
    circle(spot,12,'#dabfff','#0000');
    if(!id)circle(spot,4,'#272748','#d8d3ff');
    mini.beginPath();mini.arc(x*110/center,y*85/center,6,0,2*Math.PI);
    mini.strokeStyle='#ddccff';mini.stroke();
   }
  }
  const a=state.agents.find(a=>a.id===id);
  const root=agents.get(id)?.group;
  if(!a||!root?.visible)return;
  const p=screen(...root.position.toArray());
  if(sensing==='true'&&(a.sensorRange??state.sensorRange)>0){
   const r=a.sensorRange??state.sensorRange;
   path(Array.from({length:97},(_,i)=>{
    const x=a.x+r*Math.cos(i*Math.PI/48),y=a.y+r*Math.sin(i*Math.PI/48);
    return screen(x-center,floor(x,y),y-center);
   }),'#adf2ff',[5,4]);
   ctx.fillStyle='#58d7ff18';ctx.fill();
  }
  if(paths==='true'){
   if(!exploration){
    const trail=[];
    for(let i=Math.max(historyStart,index-90);i<index;i++){
     const prev=history?.[i]?.agents.find(v=>v.id===id);
     if(prev)trail.push(screen(prev.x-center,prev.flightZ??floor(prev.x,prev.y),prev.y-center));
    }
    trail.push(p);
    path(trail,'#202348ac',[],4.5);
    path(trail,'#bdb6ff',[],2.5);
   }
   const flight=state.actions?.find(v=>v.agentId===id&&v.status==='accepted'&&v.flight?.path?.length);
   const plan=flight?flight.flight.path.map(v=>screen(v.x-center,v.z,v.y-center)):
    (a.route??[]).map(([x,y])=>screen(x-center,a.flightZ??floor(x,y),y-center));
   path([p,...plan],'#0d2c3adc',[],5);
   path([p,...plan],'#7ff6dd',[5,6],2.5);
   const next=p&&plan.find(q=>q&&Math.hypot(q[0]-p[0],q[1]-p[1])>16);
   if(next){
    ctx.save();ctx.translate(...p);ctx.rotate(Math.atan2(next[1]-p[1],next[0]-p[0]));
    path([[14,-5],[21,0],[14,5]],'#7affeb',[],3);ctx.restore();
   }
  }
  if(devices==='true'){
   const pulse=stage.dataset.advancing==='true'&&!window.matchMedia('(prefers-reduced-motion: reduce)').matches?
    2*Math.sin(performance.now()*.005):0;
   circle(p,17+pulse,'#102f35cc','#0000');
   circle(p,12,'#effffa','#55ffe129');
   circle(p,15.5+pulse,'#57ffdb','#0000');
   mini.beginPath();mini.arc(a.x*110/center,a.y*85/center,6,0,2*Math.PI);
   mini.strokeStyle='#70ffe5';mini.stroke();
  }
 };
}
