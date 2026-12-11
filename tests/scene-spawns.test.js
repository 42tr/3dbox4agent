'use strict';
const assert=require('node:assert/strict'),E=require('../src/engine'),Replay=require('../src/replay'),Init=require('../server/rust-world-initialization'),Native=require('../rust/physics/target/release/box_physics.node');
const C=require('../packages/scene-core'),{createServer}=require('../server/world-server');
(async()=>{
 const scene=C.compileDocument(C.createDocument(),E).world;scene.agents[0].spawns[0].heading=.75;
 for(const seed of [0,42,4294967295])assert.deepEqual(E.snapshot(E.create(seed,'nearest',scene)),Init.create(seed,'nearest',scene));
 const invalid=[s=>{s.agents[0].spawns[0].x=0},s=>{s.agents[0].spawns[0].heading=Infinity},s=>{s.agents[0].spawns=[]},s=>{s.agents[0].spawns[0].id='__proto__'},s=>{s.agents[0].count=2;s.agents[0].spawns.push({...s.agents[0].spawns[0]})}];
 for(const mutate of invalid){const s=structuredClone(scene);mutate(s);assert.throws(()=>E.create(42,'nearest',s));assert.throws(()=>Native.initializeWorld(JSON.stringify({scene:s}))) }
 const world=E.create(42,'nearest',scene),frames=[E.snapshot(world)];E.step(world);frames.push(E.snapshot(world));const archive={format:'3dbox-prototype-v1',config:{scene,sceneId:scene.id,seed:42,policy:'nearest'},frames};assert.ok(Replay.validateArchive(archive));const tampered=structuredClone(archive);tampered.frames[0].agents[0].initialHeading=1;assert.throws(()=>Replay.validateArchive(tampered));
 assert.ok(Replay.validateArchive(archive,{createWorld:null}));
 const wrongId=structuredClone(archive);wrongId.frames[0].agents[0].id='unknown-agent';
 assert.throws(()=>Replay.validateArchive(wrongId,{createWorld:null}));
 for(const options of [{},{physicsBackend:'rust',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust'}]){
  const server=createServer(options);await new Promise(r=>server.listen(0,'127.0.0.1',r));try{const base='http://127.0.0.1:'+server.address().port;let r=await fetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scene,seed:42,physicsMode:'rapier'})});let data=await r.json();assert.equal(r.status,201,JSON.stringify(data));assert.equal(data.world.agents[0].id,'agent-rover');r=await fetch(base+'/sessions/'+data.sessionId+'/step',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+data.adminToken},body:'{"count":3}'});data=await r.json();assert.equal(r.status,200,JSON.stringify(data));assert.equal(data.world.agents[0].initialHeading,.75)}finally{await new Promise(r=>server.close(r))}
 }
 console.log('Explicit spawns: JS/Rust seed parity, malformed and occupied positions, replay integrity and native session advance passed');
})().catch(e=>{console.error(e);process.exitCode=1});
