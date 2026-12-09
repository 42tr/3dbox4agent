'use strict';
const G=require('./geometry');
class Heap{
 constructor(){this.a=[];this.serial=0}
 push(v){v.serial=this.serial++;const a=this.a;a.push(v);let i=a.length-1;while(i){const p=(i-1)>>1;if(this.less(a[p],v))break;a[i]=a[p];i=p}a[i]=v}
 less(a,b){return a.f<b.f||a.f===b.f&&a.serial<b.serial}
 pop(){const a=this.a,out=a[0],last=a.pop();if(a.length){let i=0;while(i*2+1<a.length){let c=i*2+1;if(c+1<a.length&&this.less(a[c+1],a[c]))c++;if(this.less(last,a[c]))break;a[i]=a[c];i=c}a[i]=last}return out}
}
function planRoute(course,{maxNodes=18000,resolution=.75}={}){
 const geometry=G.compileGeometry(course),radius=course.drone.radius+.16,points=[],stages=[],min=course.hall.min,max=course.hall.max;let expanded=0,from=[course.spawn[0],course.takeoffHeight,course.spawn[2]];
 function edge(a,b,stage,physicalOnly=false){if(G.sweep(a,b,radius,geometry))return false;if(physicalOnly)return true;return !course.sequence.slice(stage).some(id=>{const g=course.gates.find(g=>g.id===id),x=G.dot(G.sub(a,g.center),g.normal),y=G.dot(G.sub(b,g.center),g.normal);if(x*y>0||Math.abs(y-x)<1e-10)return false;return G.gateClear(g,G.lerp(a,b,-x/(y-x)),course.drone.radius)})}
 function leg(start,goal,stage){
  if(edge(start,goal,stage))return [goal];const heap=new Heap(),cost=new Map(),parent=new Map(),nodes=new Map(),closed=new Set(),origin=start,step=resolution,key=p=>p.join(','),position=p=>p.map((v,i)=>origin[i]+v*step),seed=[0,0,0],seedKey=key(seed);heap.push({p:seed,g:0,f:G.length(G.sub(start,goal))});cost.set(seedKey,0);nodes.set(seedKey,start);
  while(heap.a.length&&expanded<maxNodes){const cur=heap.pop(),id=key(cur.p);if(closed.has(id))continue;closed.add(id);expanded++;const pos=position(cur.p);
   if(edge(pos,goal,stage)){let ids=[id];while(parent.has(ids[0]))ids.unshift(parent.get(ids[0]));const path=ids.slice(1).map(id=>nodes.get(id));path.push(goal);const smooth=[];let at=start,i=0;while(i<path.length){let far=i;for(let j=path.length-1;j>i;j--)if(edge(at,path[j],stage)){far=j;break}smooth.push(path[far]);at=path[far];i=far+1}return smooth}
   for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)for(let z=-1;z<=1;z++){if(!x&&!y&&!z)continue;const p=G.add(cur.p,[x,y,z]),next=position(p),nid=key(p);if(closed.has(nid)||next.some((n,i)=>n<=min[i]+radius||n>=max[i]-radius)||!edge(pos,next,stage))continue;const g=cur.g+step*Math.hypot(x,y,z);if(g>=(cost.get(nid)??Infinity))continue;cost.set(nid,g);parent.set(nid,id);nodes.set(nid,next);heap.push({p,g,f:g+G.length(G.sub(next,goal))})}
  }return null;
 }
 for(let stage=0;stage<course.sequence.length;stage++){
  const gate=course.gates.find(g=>g.id===course.sequence[stage]),approach=G.add(gate.center,G.mul(gate.normal,-1.5)),exit=G.add(gate.center,G.mul(gate.normal,1.5));const path=leg(from,approach,stage);
  if(!path||!edge(approach,exit,stage,true))return {available:false,reason:expanded>=maxNodes?'规划达到搜索预算，不能确认全局可达；请调整布局或手动训练':'未找到满足机体净空的路线，请调整器材或障碍',gateId:gate.id,expanded,resolution};
  for(const p of [...path,exit]){points.push(p);stages.push(stage)}from=exit;
 }
 if(course.finish){const path=leg(from,course.finish.center,course.sequence.length);if(!path)return {available:false,reason:'未找到通往独立终点的路线',expanded,resolution};for(const p of path){points.push(p);stages.push(course.sequence.length)}}
 return {available:true,format:'3dbox-drone-route-v1',points,stages,expanded,resolution,clearanceMargin:.16,length:points.reduce((n,p,i)=>n+G.length(G.sub(p,i?points[i-1]:[course.spawn[0],course.takeoffHeight,course.spawn[2]])),0)};
}
function plannedInput(run){
 const route=run.route||(run.route=planRoute(run.config));if(!route.available)throw Error('route_unavailable');const s=run.state;let i=s.navigationIndex||0;while(i<route.points.length-1&&G.length(G.sub(route.points[i],s.position))<.12)i++;s.navigationIndex=i;return targetInput(run,route.points[i]);
}
function targetInput(run,target){const s=run.state,v=G.mul(G.sub(target,s.position),.9),scale=Math.max(1,G.length(v)/1.6)*run.config.drone.maxSpeed;return {forward:G.dot(v,[Math.sin(s.yaw),0,-Math.cos(s.yaw)])/scale,right:G.dot(v,[Math.cos(s.yaw),0,Math.sin(s.yaw)])/scale,up:v[1]/scale,yaw:0,slow:false}}
function waypointInput(run){const s=run.state,g=run.config.gates.find(g=>g.id===run.config.sequence[s.next]);if(!g)return targetInput(run,run.baselineExit||run.config.finish?.center||s.position);if(run.baselineGate!==g.id){run.baselineGate=g.id;run.baselineApproach=false}const approach=G.add(g.center,G.mul(g.normal,-2));if(G.length(G.sub(approach,s.position))<.25)run.baselineApproach=true;if(run.baselineExit&&G.length(G.sub(run.baselineExit,s.position))<.25)run.baselineExit=null;return targetInput(run,run.baselineExit||(run.baselineApproach?G.add(g.center,G.mul(g.normal,1.5)):approach))}
module.exports={planRoute,plannedInput,waypointInput};
