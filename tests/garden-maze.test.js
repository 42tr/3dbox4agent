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
const {gardenStep}=require('../packages/control/src/garden-agent');

async function checkObliqueStop(){
  const physics=require('../packages/world/server/physics');
  await physics.initialize();
  const world=Engine.create(42,'nearest',maze,{physicsMode:'rapier',dispatchMode:'external'});
  const engine=physics.createPhysics(world),[rover]=world.agents;
  try{
    // A rollback reconstructs the controller and must preserve the no-slide rule.
    engine.rollback(engine.checkpoint());
    const direction={bearingDeg:36,distanceM:10};
    const intent={type:'move',requestId:'oblique',targetTick:1,expiresTick:20,direction};
    const {x,y}=rover;
    assert(Engine.submitAction(world,rover.id,intent).ok);
    for(let i=0;i<3;i++)Engine.step(world,engine);
    const bearing=direction.bearingDeg*Math.PI/180;
    assert.equal(world.actions[0].status,'failed');
    assert(Math.abs((rover.x-x)*Math.cos(bearing)+(rover.y-y)*Math.sin(bearing))<1e-5);
    assert.deepEqual(rover.route,[]);
  }finally{engine.free()}
}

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
  const world=Engine.create(42,'nearest',builtin,{executionMode:'auto'});
  assert.equal(world.executionMode,'primitive');
  for(let i=0;i<10;i++)Engine.step(world);
  const [rover]=world.agents;
  assert.equal(rover.status,'assigned');
  assert.equal(rover.distance,0);
  assert.deepEqual(rover.route,[]);
  function send(fields){
    return Engine.submitAction(world,rover.id,{requestId:'drive-'+world.tick,
      targetTick:world.tick+1,expiresTick:world.tick+20,...fields});
  }
  for(const fields of [{type:'execute_task',taskId:'rose'},{type:'move',target:{x:68,y:176}}]){
    assert.deepEqual(send(fields),{ok:false,reason:'maze_direction_required'});
  }
  while (!world.done&&world.tick<1500) {
    if(rover.status==='assigned'){
      const view=Engine.observe(world,rover.id);
      const task=view.assignedTasks.find(t=>t.status==='active');
      assert.equal(view.directionOnly,true);
      assert.equal(view.self.returnEnergyEstimate,null);
      assert(send(gardenStep(view,task)).ok);
    }
    Engine.step(world);
    const [agent]=world.agents;
    assert(agent.route.length<=1);
    assert(Nav.free(agent.x,agent.y,maze.obstacles,Nav.RADIUS,maze.worldSize));
  }
  const stats=Engine.metrics(world);
  assert(world.done&&!world.failed);
  assert.equal(stats.completed,6);
  assert.equal(stats.collisionContacts,0);
  assert.equal(stats.boundaryInterventions,0);
  assert(stats.distance>3500);
  assert.deepEqual([rover.x,rover.y].map(Math.round),maze.resource.site);
  assert(world.actions.every(a=>a.type==='move'&&a.direction||a.type==='work_task'));
}

(async()=>{
  await checkWalk();
  checkRover();
  await checkObliqueStop();
  await checkProject();
  console.log('Garden maze: 440 connected cells, no automatic driving, six local surveys and portable project passed');
})().catch(error=>{console.error(error);process.exitCode=1});
