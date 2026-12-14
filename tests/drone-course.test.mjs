import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as THREE from 'three';
import C from '../packages/world/src/drone-training/course.js';
import G from '../packages/world/src/drone-training/geometry.js';
import R from '../packages/world/src/drone-training/runtime.js';
import {buildGateObject} from '../packages/console/src/drone-equipment.mjs';
import baseline from '../packages/world/src/drone-training/baseline.js';
const {verifyBaseline}=baseline;
const draft=()=>C.draftFromCourse(C.preset('hall-basic-v1'),'custom-'+crypto.randomUUID());
test('course editor compiles fixed source, adjustable start/body/control parameters and independent supports',()=>{
 const d=draft();d.drone.radius=.4;d.drone.maxSpeed=3;d.headingDegrees=90;d.gates[0].center[0]-=2;d.gates[0].yawDegrees=40;d.gates[0].clearance=[3,3];
 const c=C.compileDraft(d);assert.equal(c.boxes.length,501);assert.equal(c.spawn[1],.46);assert.equal(c.spawnYaw,Math.PI/2);assert.equal(c.gateSupports,'procedural-v1');assert.equal(c.gates[0].inner[0],1.5);assert(C.validatePresentation(c));
 const p=c.gates[0].center,normal=c.gates[0].normal,geometry=G.compileGeometry(c);
 assert.equal(G.sweep(G.add(p,G.mul(normal,1)),G.add(p,G.mul(normal,-1)),.4,geometry),null);
 const roof=G.sweep([p[0]+1,11,p[2]],[p[0]-1,11,p[2]],.1,geometry);assert.equal(roof.id,c.gates[0].id+'-suspension');
 const state=R.create(c).state;assert.equal(state.yaw,Math.PI/2);assert.deepEqual(state.position,c.spawn);
 const changed=structuredClone(c);changed.boxes[0].center[0]++;assert.throws(()=>C.validatePresentation(changed),/layout/);
});
test('visual mesh and continuous collision agree after translating/rotating/resizing circular and square gates',()=>{
 const d=draft();d.gates[0].center=[53,6,61];d.gates[0].yawDegrees=90;d.gates[0].clearance=[3.2,3.2];
 const c=C.compileDraft(d),colliders=G.compileGeometry(c);
 for(const gate of [c.gates[0],c.gates.find(g=>g.shape==='square')]){
  const {object}=buildGateObject(gate);object.updateMatrixWorld(true);
  const axes=G.basis(gate.normal),point=G.add(gate.center,G.mul(axes[0],gate.inner[0]+gate.band/2));
  for(const [p,expected] of [[gate.center,false],[point,true]]){
   const origin=G.add(p,G.mul(gate.normal,2)),end=G.add(p,G.mul(gate.normal,-2)),ray=new THREE.Raycaster(new THREE.Vector3(...origin),new THREE.Vector3(...G.mul(gate.normal,-1)),0,4);
   assert.equal(ray.intersectObject(object,true).length>0,expected,'visible opening/frame');assert.equal(!!G.sweep(origin,end,0,colliders),expected,'same physical opening/frame');
  }
  const support=G.gateSupports(gate)[0];assert(support.center[1]>gate.center[1]);assert.equal(support.center[0],gate.center[0]);
 }
 const original=C.preset('hall-basic-v1').gates[0].center;assert.equal(G.sweep(G.add(original,[0,0,1]),G.add(original,[0,0,-1]),.25,colliders),null,'old gate location no longer blocks the route');
});
test('validation rejects foreign source/IDs, missing gates, overlap, blocked takeoff and insufficient clearance',()=>{
 for(const change of [d=>d.sourceAssetSha256='0'.repeat(64),d=>d.gates.pop(),d=>d.gates[1].id=d.gates[0].id,d=>d.sequence.push(d.sequence[0]),d=>d.gates[0].clearance=[.8,.8],d=>d.gates[0].center[1]=14,d=>d.spawn=[100,100],d=>d.drone.radius=NaN,d=>d.takeoffHeight=0,d=>d.gates[1].center=[...d.gates[0].center],d=>d.drone.extra='unknown']){
  const d=draft();if(change.toString().includes('clearance'))d.drone.radius=.5;change(d);assert.throws(()=>C.compileDraft(d));
 }
});
test('custom sequence scoring follows time along the segment rather than mesh enumeration',()=>{
 const d=draft();d.sequence=['circle-gate-02','circle-gate-01'];const r=R.create(C.compileDraft(d));
 const g=r.config.gates[0],[x,y,z]=g.center;R.judge(r,[x,y,z+20],[x,y,z-20]);assert.equal(r.state.next,1,'early first ring cannot be credited after passing later ring');assert.equal(r.state.wrongOrder,1);
 const reverse=draft();reverse.sequence=['circle-gate-01'];reverse.gates[0].yawDegrees=180;const c=C.compileDraft(reverse),rr=R.create(c),p=c.gates[0].center;R.judge(rr,G.add(p,[0,0,-1]),G.add(p,[0,0,1]));assert.equal(rr.state.next,1);
});
test('all four presets have verified baselines and custom reports retain editable layout/version',()=>{
 for(const p of C.presets()){const result=verifyBaseline(C.preset(p.id));assert(result.available,p.id);assert(result.elapsed<180)}
 const d=draft();d.sequence=['circle-gate-01'];d.gates[0].center[0]-=.5;d.drone.radius=.35;
 const c=C.compileDraft(d,3),r=R.create(c);R.command(r,{type:'baseline',enabled:true});R.command(r,{type:'start'});while(['running','countdown'].includes(r.state.status))R.step(r);
 assert.equal(r.state.status,'completed');const report=R.report(r,'a'.repeat(64));assert.equal(R.validateReport(structuredClone(report)).course.version,3);
 const short={...d,timeLimitSeconds:10};assert.equal(verifyBaseline(C.compileDraft(short)).available,false);
});
test('reset clears waypoint flight state so the next attempt follows the same course',()=>{
 const r=R.create(C.preset('hall-squares-v1')),attempts=[];
 for(let attempt=0;attempt<2;attempt++){
  R.command(r,{type:'baseline',enabled:true});R.command(r,{type:'start'});while(['countdown','running'].includes(r.state.status))R.step(r);
  attempts.push([r.state.status,r.state.activeTicks,r.state.collisions,r.state.next]);R.command(r,{type:'reset'});
 }
 assert.deepEqual(attempts[0],['completed',2032,0,8]);assert.deepEqual(attempts[1],attempts[0]);
});

test('diamond and hexagonal mesh, sweep and crossing agree at each rotated side',()=>{
 for(const shape of ['diamond','hexagon']){
  const gate={id:'polygon',shape,center:[50,4,50],normal:[-.6,0,-.8],inner:[1.2,1.2],band:.12,thickness:.12};
  const {object}=buildGateObject(gate,false);object.updateMatrixWorld(true);
  const geometry=G.compileGeometry({hall:{min:[0,0,0],max:[100,15,100]},gates:[gate],boxes:[]});
  const [u,v]=G.basis(gate.normal),count=shape==='diamond'?4:6;
  for(let i=0;i<count;i++){
   const angle=2*Math.PI*i/count+(count===4?Math.PI/4:0);
   const edge=G.add(G.mul(u,-Math.sin(angle)),G.mul(v,Math.cos(angle)));
   for(const [dist,blocked] of [[0,false],[1.26,true]]){
    const point=G.add(gate.center,G.mul(edge,dist));
    const start=G.add(point,gate.normal),end=G.sub(point,gate.normal);
    const ray=new THREE.Raycaster(new THREE.Vector3(...start),new THREE.Vector3(...G.mul(gate.normal,-1)),0,2);
    assert.equal(ray.intersectObject(object).length>0,blocked);
    assert.equal(!!G.sweep(start,end,0,geometry),blocked);
   }
   assert(G.gateClear(gate,G.add(gate.center,G.mul(edge,.94)),.25));
   assert(!G.gateClear(gate,G.add(gate.center,G.mul(edge,.96)),.25));
  }
 }
});
