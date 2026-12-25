'use strict';

// Coordinates: east, up, south; metres. One geometry is used for motion and rays.
const {polygonBars,polygonSides,frameExtent}=require('../../../scene-core/src/training-gates');
const add=(a,b)=>a.map((x,i)=>x+b[i]);
const sub=(a,b)=>a.map((x,i)=>x-b[i]);
const mul=(a,s)=>a.map(x=>x*s);
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const length=a=>Math.hypot(...a);
const unit=a=>mul(a,1/length(a));
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const lerp=(a,b,t)=>add(a,mul(sub(b,a),t));
function basis(normal){const n=unit(normal),u=unit(cross(n,Math.abs(n[1])<.95?[0,1,0]:[1,0,0]));return [u,cross(u,n),n]}

function boxHit(a,b,box,radius){
 const p=sub(a,box.center),d=sub(b,a);let lo=0,hi=1;
 for(let i=0;i<3;i++){
  const x=dot(p,box.axes[i]),v=dot(d,box.axes[i]),h=box.half[i]+radius;
  if(Math.abs(v)<1e-12){if(Math.abs(x)>h)return null;continue}
  let l=(-h-x)/v,u=(h-x)/v;if(l>u)[l,u]=[u,l];lo=Math.max(lo,l);hi=Math.min(hi,u);
  if(lo>hi)return null;
 }
 return lo;
}
// Exact continuous point versus capsule. Split at the segment's endpoint planes,
// then solve distance^2 = radius^2 on each quadratic interval (no sampling).
function capsuleHit(a,b,capsule,radius){
 const edge=sub(capsule.b,capsule.a),ee=dot(edge,edge),p=sub(a,capsule.a),d=sub(b,a);
 const r=radius+capsule.radius,q0=ee?dot(p,edge)/ee:0,qd=ee?dot(d,edge)/ee:0;
 const cuts=[0,1];if(Math.abs(qd)>1e-12)for(const plane of [0,1]){const t=(plane-q0)/qd;if(t>0&&t<1)cuts.push(t)}
 cuts.sort((x,y)=>x-y);
 for(let i=0;i<cuts.length-1;i++){
  const lo=cuts[i],hi=cuts[i+1],q=q0+qd*(lo+hi)/2;
  const off=q<=0?p:q>=1?sub(p,edge):sub(p,mul(edge,q0));
  const vel=q<=0||q>=1?d:sub(d,mul(edge,qd));
  const A=dot(vel,vel),B=2*dot(off,vel),C=dot(off,off)-r*r;
  if(A*lo*lo+B*lo+C<=1e-10)return lo;
  if(A<1e-16)continue;
  const disc=B*B-4*A*C;if(disc<0)continue;
  const t=(-B-Math.sqrt(disc))/(2*A);if(t>=lo-1e-10&&t<=hi+1e-10)return Math.max(lo,t);
 }
 return null;
}
function withBounds(shape){
 const extent=shape.type==='capsule'?[0,1,2].map(i=>Math.abs(shape.a[i]-shape.b[i])/2+shape.radius):[0,1,2].map(i=>shape.axes.reduce((s,axis,j)=>s+Math.abs(axis[i])*shape.half[j],0));
 const center=shape.type==='capsule'?lerp(shape.a,shape.b,.5):shape.center;
 return {...shape,min:sub(center,extent),max:add(center,extent)};
}
function gateSupports(g){
 // Older hall courses use a fixed 14.7 m mount. Editable scenes specify
 // each mount independently, so a moved hoop keeps hanging from the roof.
 const legacy=g.suspensionHeight===undefined;
 const top=legacy?g.center[1]+g.inner[1]+g.band:g.center[1]+frameExtent(g)[1];
 const ceiling=legacy?14.7:g.suspensionHeight,axes=basis(g.normal),width=g.shape==='circle'?.055:.05;
 if(!legacy&&ceiling<=top)return [];
 return [
  {id:g.id+'-suspension',center:[g.center[0],(top+ceiling)/2,g.center[2]],half:[width/2,(ceiling-top)/2,width/2],axes,layer:'gate-support'},
  {id:g.id+'-bracket',center:[g.center[0],legacy?14.74:ceiling+.04,g.center[2]],half:[g.shape==='circle'?.5:.425,g.shape==='circle'?.045:.0425,.07],axes,layer:'gate-support'}
 ];
}
function compileGeometry(course){
 const shapes=course.boxes.map(b=>withBounds({...b,type:'box'}));
 const [min,max]=[course.hall.min,course.hall.max];
 for(let axis=0;axis<3;axis++)for(const side of [0,1]){
  const center=lerp(min,max,.5),half=sub(max,min).map(v=>v/2+2);center[axis]=(side?max:min)[axis]+(side?.5:-.5);half[axis]=.5;
  shapes.push(withBounds({id:[['net-left','net-right'],['floor','roof-limit'],['net-back','front-limit']][axis][side],type:'box',center,half,axes:[[1,0,0],[0,1,0],[0,0,1]],layer:'boundary'}));
 }
 for(const g of course.gates){
  if(course.gateSupports==='procedural-v1'||g.suspensionHeight!==undefined)shapes.push(...gateSupports(g).map(b=>withBounds({...b,type:'box'})));
  const axes=basis(g.normal),[u,v]=axes;
  if(g.shape==='circle'){
   const r=g.inner[0]+g.band/2;
   for(let i=0;i<64;i++){
    const point=t=>add(g.center,add(mul(u,r*Math.cos(t)),mul(v,r*Math.sin(t))));
    shapes.push(withBounds({id:g.id,type:'capsule',a:point(i*Math.PI/32),b:point((i+1)*Math.PI/32),radius:Math.max(g.band,g.thickness)/2,layer:'gate'}));
   }
  }else if(polygonSides(g.shape)){
   const world=([x,y])=>add(mul(u,x),mul(v,y));
   for(const bar of polygonBars(g)){
    shapes.push(withBounds({id:g.id,type:'box',layer:'gate',half:bar.half,
     center:add(g.center,world(bar.center)),axes:[world(bar.tangent),world(bar.outward),axes[2]]}));
   }
  }else{
   for(let axis=0;axis<2;axis++)for(const sign of [-1,1]){
    const half=[g.inner[0]+g.band,g.inner[1]+g.band,g.thickness/2];half[axis]=g.band/2;
    shapes.push(withBounds({id:g.id,type:'box',center:add(g.center,mul(axes[axis],sign*(g.inner[axis]+g.band/2))),half,axes,layer:'gate'}));
   }
  }
 }
 return shapes;
}
function sweep(a,b,radius,shapes){
 let first=null;
 for(const shape of shapes){
  if([0,1,2].some(i=>Math.max(a[i],b[i])+radius<shape.min[i]||Math.min(a[i],b[i])-radius>shape.max[i]))continue;
  const t=shape.type==='capsule'?capsuleHit(a,b,shape,radius):boxHit(a,b,shape,radius);
  if(t!==null&&(!first||t<first.t))first={t,id:shape.id,layer:shape.layer};
 }
 return first;
}
function gateClear(g,point,radius){
 const axes=basis(g.normal),p=sub(point,g.center),x=dot(p,axes[0]),y=dot(p,axes[1]);
 if(polygonSides(g.shape))return polygonBars(g).every(({outward:[nx,ny]})=>x*nx+y*ny<=g.inner[0]-radius);
 return g.shape==='circle'?Math.hypot(x,y)<=g.inner[0]-radius:Math.abs(x)<=g.inner[0]-radius&&Math.abs(y)<=g.inner[1]-radius;
}
module.exports={add,sub,mul,dot,length,unit,cross,lerp,basis,boxHit,capsuleHit,compileGeometry,sweep,gateClear,gateSupports};
