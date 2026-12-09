'use strict';
const G=require('./geometry');
function cameraPose(frame,c){
 const yaw=frame.yaw,a=frame.attitude||{roll:0,pitch:0},baseF=[Math.sin(yaw),0,-Math.cos(yaw)],baseR=[Math.cos(yaw),0,Math.sin(yaw)],up=G.unit(G.add([0,Math.cos(a.roll)*Math.cos(a.pitch),0],G.add(G.mul(baseR,Math.sin(a.roll)),G.mul(baseF,Math.sin(a.pitch))))),forward=G.unit(G.sub(baseF,G.mul(up,G.dot(baseF,up)))),right=G.unit(G.cross(forward,up)),origin=G.add(frame.position,G.add(G.mul(right,c.mount[0]),G.add(G.mul(up,c.mount[1]),G.mul(forward,-c.mount[2])))),y=c.yaw*Math.PI/180,p=c.pitch*Math.PI/180,f=G.unit(G.add(G.mul(G.add(G.mul(forward,Math.cos(y)),G.mul(right,Math.sin(y))),Math.cos(p)),G.mul(up,Math.sin(p)))),r=G.unit(G.cross(f,up)),u=G.unit(G.cross(r,f));return {origin,forward:f,right:r,up:u};
}
module.exports={cameraPose};
