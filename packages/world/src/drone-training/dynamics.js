'use strict';
const G=require('./geometry'),R=require('./runtime');
const PROFILE=Object.freeze({id:'multirotor-dynamics-v1',massKg:1,gravity:9.80665,dragPerSecond:.18,thrustTimeConstant:.08,attitudeFrequency:8,attitudeDamping:1,maxTiltRadians:.6,maxThrustNewtons:20,substeps:5});
const zero=()=>({forward:0,right:0,up:0,yaw:0,slow:false});
function event(run,type,data={}){if(run.events.length<2000)run.events.push({tick:run.state.tick,time:run.state.activeTicks*R.DT,type,...data})}
function stepDynamics(run,input){
 const s=run.state,c=run.config,p=PROFILE,dt=R.DT/p.substeps;if(!s.attitude)s.attitude={roll:0,pitch:0,yaw:s.yaw,rollRate:0,pitchRate:0,yawRate:0,thrust:p.gravity};s.tick++;s.revision++;s.activeTicks++;
 const f=[Math.sin(s.yaw),0,-Math.cos(s.yaw)],right=[Math.cos(s.yaw),0,Math.sin(s.yaw)];let wish=G.add(G.add(G.mul(f,input.forward),G.mul(right,input.right)),[0,input.up,0]);wish=G.mul(wish,c.drone.maxSpeed*(input.slow?.25:1)/Math.max(1,G.length(wish)));
 for(let k=0;k<p.substeps&&s.status==='running';k++){
  const a=s.attitude,acc=G.add(G.mul(G.sub(wish,s.velocity),2.4),G.mul(s.velocity,p.dragPerSecond)),len=G.length(acc);if(len>c.drone.maxAcceleration)for(let j=0;j<3;j++)acc[j]*=c.drone.maxAcceleration/len;
  const force=G.add(acc,[0,p.gravity,0]),roll=Math.max(-p.maxTiltRadians,Math.min(p.maxTiltRadians,Math.atan2(G.dot(force,right),force[1]))),pitch=Math.max(-p.maxTiltRadians,Math.min(p.maxTiltRadians,Math.atan2(G.dot(force,f),force[1])));
  for(const [angle,target,rate] of [['roll',roll,'rollRate'],['pitch',pitch,'pitchRate']]){a[rate]+=(p.attitudeFrequency**2*(target-a[angle])-2*p.attitudeDamping*p.attitudeFrequency*a[rate])*dt;a[angle]+=a[rate]*dt}
  a.yawRate+=(input.yaw*c.drone.maxYawRate-a.yawRate)*Math.min(1,dt/.12);s.yaw+=a.yawRate*dt;a.yaw=s.yaw;a.thrust+=(Math.min(p.maxThrustNewtons,G.length(force)*p.massKg)-a.thrust)*Math.min(1,dt/p.thrustTimeConstant);
  const up=G.unit(G.add([0,Math.cos(a.roll)*Math.cos(a.pitch),0],G.add(G.mul(right,Math.sin(a.roll)),G.mul(f,Math.sin(a.pitch))))),acceleration=G.sub(G.add(G.mul(up,a.thrust/p.massKg),[0,-p.gravity,0]),G.mul(s.velocity,p.dragPerSecond));s.velocity=G.add(s.velocity,G.mul(acceleration,dt));const speed=G.length(s.velocity);if(speed>c.drone.maxSpeed)s.velocity=G.mul(s.velocity,c.drone.maxSpeed/speed);
  const from=[...s.position],to=G.add(from,G.mul(s.velocity,dt)),hit=G.sweep(from,to,c.drone.radius,run.geometry);if(hit){s.position=G.lerp(from,to,Math.max(0,hit.t-.001/Math.max(.001,G.length(G.sub(to,from)))));s.velocity=[0,0,0];if(run.contact!==hit.id){s.collisions++;event(run,'collision',{colliderId:hit.id,position:[...s.position]})}run.contact=hit.id}else{s.position=to;if(G.length(G.sub(to,from))>.001)run.contact=null}
  R.judge(run,from,s.position);if(s.status==='running'&&c.finish&&s.next===c.sequence.length&&G.capsuleHit(from,s.position,{a:c.finish.center,b:c.finish.center,radius:c.finish.radius-c.drone.radius},0)!==null){s.status='completed';s.velocity=[0,0,0];event(run,'finish_reached');event(run,'completed')}
 }
 if(s.status==='running'&&s.activeTicks*R.DT>=c.timeLimitSeconds){s.status='failed';s.velocity=[0,0,0];event(run,'time_limit')}
 const frame=R.snapshot(run);frame.attitude={...s.attitude};if(run.frames.length<6000)run.frames.push(frame);return frame;
}
module.exports={PROFILE,stepDynamics,zero};
