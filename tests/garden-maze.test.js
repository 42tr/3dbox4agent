'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {unzipSync,strFromU8}=require('fflate');
const Engine=require('../src/engine');
const Nav=require('../packages/world/src/navigation');
const Core=require('../packages/scene-core');
const {importBundle}=require('../packages/scene-core/src/bundle');
const {readGLB}=require('../packages/scene-core/src/glb');
const maze=require('../packages/world/scenes/garden-maze.json');

async function checkProject() {
  const output=join(__dirname,'..','output');
  const file=fs.readFileSync(join(output,'garden-maze.3dbox'));
  const html=fs.readFileSync(join(output,'garden-maze.html'),'utf8');
  const encoded=html.match(/id="project">([A-Za-z0-9+/=]+)<\/script>/);
  assert.ok(encoded,'the offline tour includes a project');
  assert.deepEqual(Buffer.from(encoded[1],'base64'),file);
  const {document,assets}=await importBundle(file);
  const compiled=Core.compileDocument(document,Engine);
  assert.deepEqual(compiled.issues,[]);
  assert.deepEqual(compiled.world,Engine.normalizeScene(maze));
  assert.deepEqual(JSON.parse(strFromU8(unzipSync(file)['compiled/world.json'])),compiled.world);

  const [glb]=Object.values(assets);
  assert.deepEqual(Buffer.from(glb),fs.readFileSync(join(output,'garden-maze.glb')));
  const {nodes}=readGLB(glb).json;
  for (const e of document.entities) {
    if (e.kind==='group') continue;
    assert.equal(assets[e.assetId],glb);
    assert.equal(nodes[e.visual.nodeIndex].extras.threebox.entityId,e.id);
    if (e.id.startsWith('tree-')||e.id.startsWith('lamp-')) {
      const [x,,z]=e.position;
      assert.ok(!Nav.free(x,z,maze.obstacles,0,maze.worldSize),e.id+' obstructs a path');
    }
  }
}

async function checkWalk() {
  const {gardenPaths}=await import('../examples/garden-maze/paths.mjs');
  const {route,free,move}=gardenPaths(maze);
  const {worldSize:size,resource:{warehouse,site}}=maze;
  assert.equal(size,256);
  // The only openings are the two eight-metre-wide gates.
  for (let t=1;t<size;t++) {
    assert.equal(free(t,2),Math.abs(t-size/2)<4);
    assert.equal(free(t,size-2),Math.abs(t-size/2)<4);
    assert(!free(2,t)&&!free(size-2,t));
  }
  const degrees=[0,0,0,0,0];
  for (let x=8;x<size;x+=12) for (let z=8;z<size;z+=12) {
    if (!free(x,z)) continue;
    const path=route({x,z});
    assert.deepEqual(path.at(-1),site,'an isolated pocket at '+[x,z]);
    const neighbours=[[6,0],[-6,0],[0,6],[0,-6]].filter(([u,v])=>
      free(x+u,z+v)&&free(x+2*u,z+2*v));
    degrees[neighbours.length]++;
    if (path.length>1) {
      const [u,v]=path[1];
      assert.equal(Math.abs(x-u)+Math.abs(z-v),12);
      assert(Nav.clearSegment([x,z],[u,v],maze.obstacles,Nav.RADIUS,size));
    }
  }
  assert.deepEqual(degrees,[0,31,378,31,0]);
  const player={x:warehouse[0],z:warehouse[1]},steps=route(player);
  assert(steps.length>300,'an unintended shortcut bypasses the maze');
  let visited=0;
  for (const [x,z] of steps) {
    move(player,x-player.x,z-player.z);
    assert.deepEqual([player.x,player.z],[x,z]);
    const [tx,tz]=maze.tasks[visited].target;
    if (x===tx&&z===tz) visited++;
  }
  assert.equal(visited,maze.tasks.length);
  assert.deepEqual([player.x,player.z],site);
  // Oversized moves must stop at the world edge or slide along a wall.
  move(player,0,-size);
  assert(player.z<=1&&free(player.x,player.z));
  move(player,size,0);
  assert(player.x<132&&free(player.x,player.z));
  const againstWall={x:68,z:248};
  move(againstWall,12,-100);
  assert(againstWall.x>79.99&&againstWall.z>244&&free(againstWall.x,againstWall.z));
}

function checkRover() {
  const builtin=Engine.getScene(maze.id);
  assert.deepEqual(builtin,maze);
  const world=Engine.create(42,'nearest',builtin);
  while (!world.done&&world.tick<900) {
    Engine.step(world);
    const [agent]=world.agents;
    assert(Nav.free(agent.x,agent.y,maze.obstacles,Nav.RADIUS,maze.worldSize));
  }
  const stats=Engine.metrics(world);
  assert(world.done&&!world.failed);
  assert.equal(stats.completed,6);
  assert.equal(stats.collisionContacts,0);
  assert.equal(stats.boundaryInterventions,0);
  assert(stats.distance>3500);
  assert.deepEqual([world.agents[0].x,world.agents[0].y],maze.resource.site);
}

(async()=>{
  await checkWalk();
  checkRover();
  await checkProject();
  console.log('Garden maze: all 440 cells connected, walking and rover routes clear, portable project matches the editable scene');
})().catch(error=>{console.error(error);process.exitCode=1});
