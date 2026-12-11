/* Deterministic grid navigation with conservative expanded rectangular obstacles. */
(function(root){
'use strict';
const Elevation=typeof module!=='undefined'?require('./elevation'):root.SandboxElevation;
const GRID=2, RADIUS=2;
function inside(x,y,rect,radius=RADIUS){const pad=rect.padding??radius;return x>=rect.x-pad&&x<=rect.x+rect.w+pad&&y>=rect.y-pad&&y<=rect.y+rect.h+pad}
function free(x,y,obstacles,radius=RADIUS,worldSize=100){return x>=radius&&x<=worldSize-radius&&y>=radius&&y<=worldSize-radius&&!obstacles.some(o=>inside(x,y,o,radius))}
// Slab intersection checks the complete swept segment, not just its endpoints.
function clearSegment(a,b,obstacles,radius=RADIUS,worldSize=100){
 if(!free(a[0],a[1],obstacles,radius,worldSize)||!free(b[0],b[1],obstacles,radius,worldSize))return false;
 for(const o of obstacles){let lo=0,hi=1;const pad=o.padding??radius;for(const [start,delta,min,max] of [[a[0],b[0]-a[0],o.x-pad,o.x+o.w+pad],[a[1],b[1]-a[1],o.y-pad,o.y+o.h+pad]]){
   if(Math.abs(delta)<1e-10){if(start<min||start>max){lo=2;break}}else{let t1=(min-start)/delta,t2=(max-start)/delta;if(t1>t2)[t1,t2]=[t2,t1];lo=Math.max(lo,t1);hi=Math.min(hi,t2);if(lo>hi)break}
  }if(lo<=hi&&hi>=0&&lo<=1)return false;
 }return true;
}
class Heap{constructor(){this.a=[]} push(v){let i=this.a.push(v)-1;while(i){let p=(i-1)>>1;if(this.less(this.a[p],v))break;this.a[i]=this.a[p];i=p}this.a[i]=v} pop(){if(!this.a.length)return null;const top=this.a[0],last=this.a.pop();if(this.a.length){let i=0;while(true){let l=i*2+1,r=l+1;if(l>=this.a.length)break;let c=r<this.a.length&&this.less(this.a[r],this.a[l])?r:l;if(this.less(last,this.a[c]))break;this.a[i]=this.a[c];i=c}this.a[i]=last}return top}less(a,b){return a.f<b.f||(a.f===b.f&&(a.h<b.h||(a.h===b.h&&a.id<b.id)))}}
// Integrate time or energy along a straight segment through rectangular terrain zones.
function segmentCost(a,b,zones=[],metric='distance',heightfield=null){
 const dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);if(!length||metric==='distance'||(!zones.length&&!Elevation.hasCosts(heightfield)))return length;if(!['time','energy'].includes(metric))throw Error('invalid navigation metric');
 const cuts=heightfield?Elevation.cuts(heightfield,a,b):[0,1];for(const z of zones){if(Math.abs(dx)>1e-12)for(const x of [z.x,z.x+z.w]){const t=(x-a[0])/dx,y=a[1]+t*dy;if(t>0&&t<1&&y>=z.y-1e-9&&y<=z.y+z.h+1e-9)cuts.push(t)}if(Math.abs(dy)>1e-12)for(const y of [z.y,z.y+z.h]){const t=(y-a[1])/dy,x=a[0]+t*dx;if(t>0&&t<1&&x>=z.x-1e-9&&x<=z.x+z.w+1e-9)cuts.push(t)}}
 cuts.sort((a,b)=>a-b);let cost=0;for(let i=1;i<cuts.length;i++){const span=cuts[i]-cuts[i-1];if(span<1e-12)continue;const mid=(cuts[i]+cuts[i-1])/2,x=a[0]+dx*mid,y=a[1]+dy*mid;const grade=Elevation.factor(heightfield,x,y);let speed=grade.speedFactor,energy=grade.energyFactor;for(const z of zones)if(x>=z.x&&x<=z.x+z.w&&y>=z.y&&y<=z.y+z.h){speed=Math.min(speed,z.speedFactor);energy=Math.max(energy,z.energyFactor)}cost+=length*span*(metric==='time'?1/speed:energy)}return cost;
}
function plan(start,target,obstacles,zones=[],metric='distance',heightfield=null,worldSize=100){
 if(heightfield){Elevation.validate(heightfield);const added=Elevation.blockedCells(heightfield).filter(b=>!obstacles.some(o=>o.x===b.x&&o.y===b.y&&o.w===b.w&&o.h===b.h&&(o.padding??RADIUS)===RADIUS));obstacles=obstacles.concat(added)}
 if(!['distance','time','energy'].includes(metric))throw Error('invalid navigation metric');
 const weighted=metric!=='distance'&&(zones.length>0||Elevation.hasCosts(heightfield));
 if(!free(...start,obstacles,RADIUS,worldSize)||!free(...target,obstacles,RADIUS,worldSize))return null;
 const clear=(a,b)=>clearSegment(a,b,obstacles,RADIUS,worldSize);
 const edge=weighted?(a,b)=>segmentCost(a,b,zones,metric,heightfield):(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
 let bestCost=Infinity,bestGoal=null;
 if(clear(start,target)){
  if(!weighted)return [target.slice()];
  bestCost=edge(start,target);
 }
 const side=Math.floor(worldSize/GRID)+1,key=(x,y)=>y*side+x,open=new Heap(),costs=new Map(),parents=new Map();
 const heuristic=(x,y)=>Math.hypot(target[0]-x*GRID,target[1]-y*GRID);
 function anchors(point){
  const cx=Math.round(point[0]/GRID),cy=Math.round(point[1]/GRID),out=[];
  for(let dx=-2;dx<=2;dx++)for(let dy=-2;dy<=2;dy++){
   const x=cx+dx,y=cy+dy,p=[x*GRID,y*GRID];
   if(x>=0&&y>=0&&x<side&&y<side&&clear(point,p))out.push({x,y,id:key(x,y),cost:edge(point,p)});
  }
  return out;
 }
 const starts=anchors(start),ends=anchors(target),goalCosts=new Map(ends.map(x=>[x.id,x.cost]));
 if(!starts.length||!ends.length)return Number.isFinite(bestCost)?[target.slice()]:null;
 function enqueue(x,y,id,g,parent){
  const h=heuristic(x,y);
  costs.set(id,g);parents.set(id,parent);open.push({x,y,id,g,h,f:g+h});
 }
 for(const item of starts)enqueue(item.x,item.y,item.id,item.cost,null);
 const dirs=[[1,0],[0,1],[-1,0],[0,-1],[1,1],[-1,1],[-1,-1],[1,-1]];
 while(open.a.length){
  const cur=open.pop();
  if(cur.g!==costs.get(cur.id))continue;
  if(cur.f>bestCost+1e-9)break;
  if(goalCosts.has(cur.id)){
   const total=cur.g+goalCosts.get(cur.id);
   if(total<bestCost-1e-9||(Math.abs(total-bestCost)<1e-9&&bestGoal!==null&&cur.id<bestGoal)){bestCost=total;bestGoal=cur.id}
  }
  const p=[cur.x*GRID,cur.y*GRID];
  for(const [dx,dy] of dirs){
   const x=cur.x+dx,y=cur.y+dy,q=[x*GRID,y*GRID];
   if(x<0||x>=side||y<0||y>=side||!clear(p,q))continue;
   const id=key(x,y),g=cur.g+(weighted?edge(p,q):GRID*Math.hypot(dx,dy));
   if(g+1e-9>=(costs.get(id)??Infinity))continue;
   enqueue(x,y,id,g,cur.id);
  }
 }
 if(bestGoal===null)return Number.isFinite(bestCost)?[target.slice()]:null;
 const path=[target.slice()];
 for(let id=bestGoal;id!==null;id=parents.get(id))path.push([(id%side)*GRID,Math.floor(id/side)*GRID]);
 path.reverse();
 const out=[];
 let from=start;
 for(let i=0;i<path.length;){
  let far=i,routed=weighted?edge(from,path[i]):0;
  for(let j=i+1;j<path.length;j++){
   if(weighted)routed+=edge(path[j-1],path[j]);
   if(clear(from,path[j])&&(!weighted||edge(from,path[j])<=routed+1e-8))far=j;
  }
  if(Math.hypot(from[0]-path[far][0],from[1]-path[far][1])>1e-9)out.push(path[far]);
  from=path[far];i=far+1;
 }
 return out.length?out:[target.slice()];
}
const api={GRID,RADIUS,free,clearSegment,segmentCost,plan};if(typeof module!=='undefined')module.exports=api;else root.SandboxNavigation=api;
})(typeof globalThis!=='undefined'?globalThis:this);
