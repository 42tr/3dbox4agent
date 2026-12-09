'use strict';
const G=require('./geometry'),R=require('./flight-runtime'),{createHash}=require('node:crypto');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function random(seed,tick,index){let n=(seed^Math.imul(tick+1,0x9e3779b1)^Math.imul(index+1,0x85ebca6b))>>>0;n^=n>>>16;n=Math.imul(n,0x7feb352d);n^=n>>>15;n=Math.imul(n,0x846ca68b);return ((n^(n>>>16))>>>0)/4294967296}
function tree(shapes){const min=[0,1,2].map(i=>Math.min(...shapes.map(s=>s.min[i]))),max=[0,1,2].map(i=>Math.max(...shapes.map(s=>s.max[i])));if(shapes.length<=8)return {min,max,shapes};const axis=[0,1,2].sort((a,b)=>max[b]-min[b]-(max[a]-min[a]))[0],sorted=[...shapes].sort((a,b)=>a.min[axis]+a.max[axis]-b.min[axis]-b.max[axis]),mid=sorted.length>>1;return {min,max,left:tree(sorted.slice(0,mid)),right:tree(sorted.slice(mid))}}
function bounds(a,b,node){let lo=0,hi=1;for(let i=0;i<3;i++){const d=b[i]-a[i];if(Math.abs(d)<1e-12){if(a[i]<node.min[i]||a[i]>node.max[i])return null}else{let x=(node.min[i]-a[i])/d,y=(node.max[i]-a[i])/d;if(x>y)[x,y]=[y,x];lo=Math.max(lo,x);hi=Math.min(hi,y);if(lo>hi)return null}}return lo}
function trace(a,b,node){let hit=null;function visit(n){const t=bounds(a,b,n);if(t===null||hit&&t>hit.t)return;if(n.shapes){for(const s of n.shapes){const t=s.type==='capsule'?G.capsuleHit(a,b,s,0):G.boxHit(a,b,s,0);if(t!==null&&(!hit||t<hit.t))hit={t,id:s.id,layer:s.layer}}}else{const l=bounds(a,b,n.left),r=bounds(a,b,n.right);if((l??Infinity)<(r??Infinity)){visit(n.left);visit(n.right)}else{visit(n.right);visit(n.left)}}}visit(node);return hit}
const {cameraPose}=require('./camera-pose');

function render(run,frame,c){
 const [width,height]=c.resolution,pose=cameraPose(frame,c),fx=width/(2*Math.tan(c.fov*Math.PI/360)),cx=(width-1)/2,cy=(height-1)/2,rgb=Buffer.alloc(width*height*3),depth=Buffer.alloc(width*height*4),visible=new Map(),bvh=run.sensorBVH||(run.sensorBVH=tree(run.geometry)),gateIds=new Set(run.config.gates.map(g=>g.id));
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const index=y*width+x,ray=G.unit(G.add(pose.forward,G.add(G.mul(pose.right,(x-cx)/fx),G.mul(pose.up,-(y-cy)/fx)))),projection=G.dot(ray,pose.forward),hit=trace(pose.origin,G.add(pose.origin,G.mul(ray,c.range/projection)),bvh),distance=hit?hit.t*c.range:0;let color=hit?(gateIds.has(hit.id)?[125,186,73]:hit.id==='floor'?[146,150,145]:hit.layer==='boundary'?[119,130,140]:[72,90,105]):[21,29,43];
  if(hit&&gateIds.has(hit.id)){const v=visible.get(hit.id)||{gateId:hit.id,pixels:0,bounds:[x,y,x,y]};v.pixels++;v.bounds=[Math.min(v.bounds[0],x),Math.min(v.bounds[1],y),Math.max(v.bounds[2],x),Math.max(v.bounds[3],y)];visible.set(hit.id,v)}
  for(let j=0;j<3;j++)rgb[index*3+j]=Math.max(0,Math.min(255,Math.round(color[j]*(hit?.t?1-.25*hit.t:1)+(random(c.seed,frame.tick,index*3+j)-.5)*2*c.rgbNoise)));
  depth.writeFloatLE(distance?Math.max(.001,Math.min(c.range,distance+(random(c.seed,frame.tick,index+300000)-.5)*2*c.depthNoise)):0,index*4);
 }
 return {format:'3dbox-drone-camera-v1',renderer:'collision-geometry-raycast-v1',source:'场馆边界、碰撞代理与器材几何；不含 GLB 贴图和装饰细节',frameId:hash([c,frame.tick,frame.position,frame.yaw,frame.attitude||null]),capturedTick:frame.tick,capturedSeconds:frame.tick*R.DT,resolution:[width,height],intrinsics:{fx,fy:fx,cx,cy},extrinsics:{coordinates:'east-up-south',opticalAxes:'right-down-forward',position:pose.origin,right:pose.right,down:G.mul(pose.up,-1),forward:pose.forward},near:.001,far:c.range,rgb:{encoding:'rgb8-base64',data:rgb.toString('base64')},depth:{encoding:'float32-le-base64',units:'metres-optical-z',invalid:0,data:depth.toString('base64')},groundTruth:{visibleGates:[...visible.values()]},cost:{rays:width*height,bytes:rgb.length+depth.length}};
}
function observe(run){
 const truth=R.observation(run),c=run.config.sensors;if(!c)return truth;
 const latest=Math.floor((truth.tick-c.latencyTicks)/c.updateEveryTicks)*c.updateEveryTicks;let capture=latest;while(capture>=0&&random(c.seed,capture,700000)<c.dropProbability)capture-=c.updateEveryTicks;
 const frame=capture<0?null:[...run.frames].reverse().find(f=>f.tick<=capture),stats=run.observationStats||(run.observationStats={requests:0,renderedFrames:0,rays:0,bytes:0,cacheHits:0});stats.requests++;
 if(!frame)return {...truth,truth,perception:{available:false,reason:'采样尚未到达或已丢帧',deliveredTick:truth.tick},sensor:null,observationCost:{...stats}};
 const id=hash([c,frame.tick,frame.position,frame.yaw,frame.attitude||null]);run.sensorCache??=new Map();let sensor=run.sensorCache.get(id);if(!sensor){sensor=render(run,frame,c);if(run.sensorCache.size>=2)run.sensorCache.delete(run.sensorCache.keys().next().value);run.sensorCache.set(id,sensor);stats.renderedFrames++;stats.rays+=sensor.cost.rays;stats.bytes+=sensor.cost.bytes}else stats.cacheHits++;
 return {...truth,truth,perception:{available:true,position:frame.position.map((n,i)=>n+(random(c.seed,frame.tick,i+900000)-.5)*2*c.positionNoise),yaw:frame.yaw,sourceTick:frame.tick,deliveredTick:truth.tick,ageTicks:truth.tick-frame.tick,noise:{distribution:'seeded-uniform',positionMetres:c.positionNoise,depthMetres:c.depthNoise,rgbLevels:c.rgbNoise}},sensor,observationCost:{...stats}};
}
module.exports={observe,render,random,cameraPose};
