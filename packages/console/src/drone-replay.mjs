// Replay utilities use recorded simulation time, independently of render rate.
export function frameAtTick(frames,tick,min=0,max=frames.length-1){
 let lo=min,hi=max;
 while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(frames[mid].tick<=tick)lo=mid;else hi=mid-1}
 return lo;
}
export function collisionWindow(frames,event,seconds=2){
 const at=frameAtTick(frames,event.tick),time=frames[at].elapsed;
 let start=at,end=at;
 while(start>0&&frames[start-1].elapsed>=Math.max(0,time-seconds)&&frames[start-1].status!=='countdown'&&frames[start-1].status!=='ready')start--;
 while(end<frames.length-1&&frames[end+1].elapsed<=time+seconds)end++;
 return {start,end,at};
}
export function collisionPoint(frames,event){
 const p=event?.position;
 return Array.isArray(p)&&p.length===3&&p.every(Number.isFinite)?p:frames[frameAtTick(frames,event.tick)].position;
}
export function sampleBaseline(frames,elapsed){
 if(!frames?.length)return null;
 let lo=0,hi=frames.length-1;
 while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(frames[mid].elapsed<=elapsed)lo=mid;else hi=mid-1}
 const a=frames[lo],b=frames[Math.min(lo+1,frames.length-1)],alpha=Math.max(0,Math.min(1,(elapsed-a.elapsed)/(b.elapsed-a.elapsed||1)));
 return {position:a.position.map((x,i)=>x+(b.position[i]-x)*alpha),finished:elapsed>=frames[frames.length-1].elapsed};
}
export function positionDifference(position,reference){return reference?Math.hypot(...position.map((x,i)=>x-reference.position[i])):null}
export function validateReference(value,archive){
 if(!value||value.courseHash!==archive.courseHash||value.engineHash!==archive.engineHash||value.physics!==(archive.physics||'kinematic-3d-v1')||typeof value.available!=='boolean')throw Error('基准数据与本次记录不匹配，请重试');
 if(!value.available)return value;
 if(!Number.isFinite(value.elapsed)||value.elapsed<0||value.elapsed>240||!Array.isArray(value.frames)||!value.frames.length||value.frames.length>6000)throw Error('基准轨迹数据无效，请重试');
 let previous=-1;
 for(const f of value.frames){if(!Number.isFinite(f.elapsed)||f.elapsed<previous||f.elapsed>value.elapsed||!Array.isArray(f.position)||f.position.length!==3||f.position.some(x=>!Number.isFinite(x)||Math.abs(x)>10000))throw Error('基准轨迹数据无效，请重试');previous=f.elapsed}
 if(previous!==value.elapsed)throw Error('基准轨迹不完整，请重试');return value;
}
