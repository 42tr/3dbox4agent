'use strict';

const shapes=Object.freeze({circle:'圆环',square:'方框',diamond:'菱形框',hexagon:'六边框'});
const validShape=shape=>typeof shape==='string'&&Object.hasOwn(shapes,shape);
const polygonSides=shape=>shape==='diamond'?4:shape==='hexagon'?6:0;

// Regular frames use the diameter of the inscribed circle for clearance.
// The renderer, collision boxes and crossing test share these local axes.
function polygonBars(gate){
 const count=polygonSides(gate.shape);
 if(!count)return [];
 const radius=gate.inner[0],outer=radius+gate.band;
 const halfLength=outer*Math.tan(Math.PI/count);
 return Array.from({length:count},(_,index)=>{
  const angle=2*Math.PI*index/count+(count===4?Math.PI/4:0);
  const c=Math.cos(angle),s=Math.sin(angle),r=radius+gate.band/2;
  return {angle,tangent:[c,s],outward:[-s,c],center:[-s*r,c*r],half:[halfLength,gate.band/2,gate.thickness/2]};
 });
}
function frameExtent(gate){
 const bars=polygonBars(gate);
 if(!bars.length)return gate.inner.map(r=>r+gate.band);
 return [0,1].map(i=>Math.max(...bars.map(b=>Math.abs(b.center[i])+Math.abs(b.tangent[i])*b.half[0]+Math.abs(b.outward[i])*b.half[1])));
}
module.exports={shapes,validShape,polygonSides,polygonBars,frameExtent};
