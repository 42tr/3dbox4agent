'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const crypto=require('node:crypto');
const fs=require('node:fs');
const C=require('../packages/world/src/drone-training/course');
const G=require('../packages/world/src/drone-training/geometry');
const R=require('../packages/world/src/drone-training/runtime');
const course=()=>C.preset('hall-basic-v1');
const run=()=>R.create(course());
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
test('versioned Blender registration retains all 13 stable gate IDs and open dimensions',()=>{
 const c=course();assert.equal(c.boxes.length,527);assert.equal(c.gates.length,13);assert.equal(c.gates.filter(g=>g.shape==='circle').length,5);assert.equal(c.gates.filter(g=>g.shape==='square').length,8);assert.equal(c.sequence.length,3);
 assert.deepEqual(c.gates[0].center,[55.1,6.9,59.5]);assert.equal(c.gates[0].inner[0],1.27);assert.deepEqual(c.gates[0].normal,[0,0,-1]);
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync('packages/console/assets/drone-training/hall.glb')).digest('hex'),c.source.assetSha256,'render model and collision profile must come from the same source');
 c.spawn[0]=99;assert.equal(course().spawn[0],50);assert.throws(()=>C.validateCourse(c),/spawn/);
 const bad=course();bad.gates[1].id=bad.gates[0].id;assert.throws(()=>C.validateCourse(bad),/gate/);
 const axes=course();axes.boxes[0].axes[1]=axes.boxes[0].axes[0];assert.throws(()=>C.validateCourse(axes),/box/);
});
test('continuous collision stops high speed travel at floor, nets, roof beams and frame rims; openings remain hollow',()=>{
 const c=course(),shapes=G.compileGeometry(c),g=c.gates[0],p=g.center;
 assert.equal(G.sweep([p[0],p[1],65],[p[0],p[1],55],.25,shapes),null);
 for(const shape of ['circle','square']){
  const gate=c.gates.find(g=>g.shape===shape),[x,y,z]=gate.center;
  assert.equal(G.sweep([x,y,z+1],[x,y,z-1],.25,shapes),null);
  const hit=G.sweep([x+gate.inner[0],y,z+3],[x+gate.inner[0],y,z-3],.25,shapes);assert.equal(hit.id,gate.id);assert(hit.t>0&&hit.t<1);
 }
 const floor=G.sweep([50,2,75],[50,-100,75],.25,shapes);assert(floor&&floor.t<.02);
 assert(G.sweep([50,5,75],[100,5,75],.25,shapes));assert(G.sweep([50,5,75],[50,5,0],.25,shapes));
 assert(G.sweep([50,12,77],[50,20,77],.25,shapes));
 const ray=G.sweep([p[0]+g.inner[0],p[1],65],[p[0]+g.inner[0],p[1],55],0,shapes);assert.equal(ray.id,g.id);
});
test('exact capsule sweep catches tangent and endpoint strikes without sampling',()=>{
 const cap={a:[0,0,0],b:[0,10,0],radius:.1};
 assert(Math.abs(G.capsuleHit([-10,5,0],[10,5,0],cap,.25)-.4825)<1e-8);
 assert.equal(G.capsuleHit([-10,5,.36],[10,5,.36],cap,.25),null);
 assert(G.capsuleHit([0,12,0],[0,-12,0],cap,.25)<.1);
 assert.equal(G.capsuleHit([0,5,0],[0,5,0],cap,0),0);
});
test('gate credit waits for the trailing body; reverse, order, miss and repeats are distinct',()=>{
 const r=run(),g=r.config.gates[0],[x,y,z]=g.center;
 R.judge(r,[x,y,z+1],[x,y,z-.05]);assert.equal(r.state.next,0);
 R.judge(r,[x,y,z-.05],[x,y,z-.4]);assert.equal(r.state.next,1);
 R.judge(r,[x,y,z+1],[x,y,z-1]);assert.equal(r.state.next,1);
 const reverse=run();R.judge(reverse,[x,y,z-1],[x,y,z+1]);assert.equal(reverse.state.next,0);assert.equal(reverse.state.wrongDirection,1);
 const order=run(),g2=order.config.gates[1],[a,b,c]=g2.center;R.judge(order,[a,b,c+1],[a,b,c-1]);assert.equal(order.state.next,0);assert.equal(order.state.wrongOrder,1);
 const miss=run();R.judge(miss,[x+3,y,z+1],[x+3,y,z-1]);assert.equal(miss.state.misses,1);assert.equal(miss.state.next,0);
 const cancel=run();R.judge(cancel,[x,y,z+1],[x,y,z-.05]);R.judge(cancel,[x,y,z-.05],[x,y,z+.1]);assert.equal(cancel.pending.size,0);
 const fast=run();R.judge(fast,[x,y,z+20],[x,y,z-20]);assert.equal(fast.state.next,3);
});
test('high speed authoritative physics clips rim collision before judging passage',()=>{
 const r=run(),g=r.config.gates[0],[x,y,z]=g.center;r.state.status='running';r.state.position=[x+g.inner[0],y,z+.4];r.state.velocity=[0,0,-100];
 R.step(r);assert.equal(r.state.next,0);assert.equal(r.state.collisions,1);assert(r.state.position[2]>z);
});
test('fixed step countdown, pause, reset, hover, deadman, slow mode and yaw-relative controls',()=>{
 const r=run();R.command(r,{type:'start'});for(let i=0;i<20;i++)R.step(r);R.command(r,{type:'pause'});const frozen=R.snapshot(r);for(let i=0;i<100;i++)R.step(r);assert.deepEqual(R.snapshot(r),frozen);
 R.command(r,{type:'resume'});for(let i=0;i<40;i++)R.step(r);assert.equal(r.state.status,'running');assert.equal(r.state.activeTicks,0);assert.equal(r.state.position[1],2.5);
 const input={forward:1,right:0,up:0,yaw:0,slow:false};R.command(r,{type:'control',input});for(let i=0;i<40;i++)R.step(r);assert(G.length(r.state.velocity)<1e-9,'control expires and decelerates to hover');
 R.command(r,{type:'hover'});assert.deepEqual(r.state.velocity,[0,0,0]);
 R.command(r,{type:'reset'});assert.equal(r.state.episode,2);assert.equal(r.state.status,'ready');assert.deepEqual(r.state.position,r.config.spawn);assert.equal(r.events.length,0);
 r.state.status='running';r.state.yaw=Math.PI/2;for(let i=0;i<20;i++){R.command(r,{type:'control',input:{...input,slow:true}});R.step(r)}assert(Math.abs(r.state.velocity[0]-1)<1e-9);assert(Math.abs(r.state.velocity[2])<1e-9);
 const old=JSON.stringify(r.state);assert.throws(()=>R.command(r,{type:'control',input:{...input,up:NaN}}),/invalid_control/);assert.equal(JSON.stringify(r.state),old);
});
test('both baseline courses complete deterministically with no collision or missed gate',()=>{
 for(const c of C.presets()){
  const a=R.create(C.preset(c.id)),b=R.create(C.preset(c.id));
  for(const r of [a,b]){R.command(r,{type:'baseline',enabled:true});R.command(r,{type:'start'});for(let i=0;i<5000&&r.state.status!=='completed';i++)R.step(r)}
  assert.equal(a.state.status,'completed');assert.equal(a.state.next,c.gates);assert.equal(a.state.collisions,0);assert.equal(a.state.misses,0);assert.deepEqual(R.snapshot(a),R.snapshot(b));assert.equal(a.events.filter(e=>e.type==='start').length,1);
  const report=R.report(a,hash(a.config));assert.equal(R.validateReport(JSON.parse(JSON.stringify(report))).frames.length,a.frames.length);
 }
});
test('timeout and bounded replay reject malformed poses, wrong layouts and oversized history',()=>{
 const r=run();R.command(r,{type:'start'});for(let i=0;i<4000;i++)R.step(r);assert.equal(r.state.status,'failed');assert.equal(r.state.activeTicks,3600);
 const value=R.report(r,hash(r.config));R.validateReport(JSON.parse(JSON.stringify(value)));
 for(const edit of [v=>delete v.frames[0].speed,v=>v.frames[0].position[0]=null,v=>v.frames[0].next=999,v=>v.events[0].time='bad',v=>v.course.gates[0].center[0]++,v=>v.frames=Array(6001).fill(v.frames[0])]){const copy=JSON.parse(JSON.stringify(value));edit(copy);assert.throws(()=>R.validateReport(copy))}
});
test('observations use the collision geometry for all six clearance rays',()=>{
 const r=run(),g=r.config.gates[0];r.state.position=G.add(g.center,[0,0,1]);const o=R.observation(r);assert(o.clearance.forward>2);assert(o.clearance.down>5);assert(o.clearance.right<13);
 r.state.position=G.add(g.center,[g.inner[0],0,1]);assert(R.observation(r).clearance.forward<1);
});
