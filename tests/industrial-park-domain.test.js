'use strict';

const assert = require('node:assert/strict');
const E = require('../packages/world/src/world-core');
const Domain = require('../packages/world/src/industrial-park-domain');
const {equipmentCommandView} = require('../packages/world/src/maintenance-order');
const Nav = require('../packages/world/src/navigation');
const {createServer} = require('../packages/world/server/world-server');

const scene = E.getScene('industrial-park-v2');
const domain = Domain.createIndustrialParkDomain(scene, {clock: (() => { let tick = 0; return () => ++tick; })()});
const catalog = domain.catalog();
assert.equal(Domain.createCatalog('industrial-park-v2').sceneId, 'industrial-park-v2');

assert.equal(catalog.sceneId, 'industrial-park-v2');
assert(catalog.objects.some(object => object.id === 'warehouse' && object.type === 'warehouse'));
assert(catalog.objects.some(object => object.id === 'equipment-main' && object.operations.includes('diagnose')));
assert(catalog.objects.some(object => object.id === 'vehicle-1' && object.operations.includes('dispatch')));
assert(catalog.objects.some(object => object.type === 'person' && object.operations.includes('authenticate')));
assert(catalog.objects.some(object => object.type === 'order' && object.operations.includes('release')));
const workOrder = catalog.objects.find(o=>o.id==='order-maintenance-001');
const kit = catalog.objects.find(o=>o.id===workOrder.properties.partId);
assert.equal(workOrder.parentId,'equipment-main');
assert.equal(kit.properties.quantity,1);
assert.equal(kit.parentId,'batch-maintenance-parts-001');
assert.equal(catalog.taskTemplates.scene.length, 5);
const verification = catalog.taskTemplates.scene.find(task => task.id === 'verify');
assert.equal(verification.requiredCapability, 'verify');
assert.deepEqual(
  catalog.objects.filter(object => object.capabilities.includes('verify')).map(object => object.id),
  ['drone-1', 'drone-2', 'drone-3', 'drone-4', 'drone-5'],
);
assert(catalog.operationCatalog.equipment.includes('createMaintenanceOrder'));
const sceneTaskDomain = Domain.createIndustrialParkDomain(scene);
const sceneTask = sceneTaskDomain.createSceneTask('inspect');
assert.equal(sceneTask.type, Domain.TASK_TYPES.INSPECTION);
assert.deepEqual(sceneTask.input.target, [112, 70]);

const events = [];
domain.subscribe(event => events.push(event));
const first = domain.execute('equipment-main', 'diagnose', {result: 'bearing_wear'}, {requestId: 'diagnose-1', actorId: 'robot-1'});
const replay = domain.execute('equipment-main', 'diagnose', {result: 'bearing_wear'}, {requestId: 'diagnose-1', actorId: 'robot-1'});
assert.deepEqual(replay, first);
assert.equal(domain.getObject('equipment-main').properties.diagnosis, 'bearing_wear');
assert.equal(events.length, 1);
assert.throws(() => domain.execute('equipment-main', 'diagnose', {result: 'other'}, {requestId: 'diagnose-1'}), /request_id_conflict/);
const equipment = domain.object('equipment-main');
assert.equal(typeof equipment.diagnose, 'function');
equipment.diagnose({result: 'bearing_wear-verified'}, {requestId: 'diagnose-2'});
assert.equal(domain.getObject('equipment-main').properties.diagnosis, 'bearing_wear-verified');

const task = domain.createTask(Domain.TASK_TYPES.MAINTENANCE, {id: 'maintenance-1', targetObjectId: 'equipment-main'});
assert.equal(task.status, 'pending');
assert.equal(domain.getObject('maintenance-1').type, 'task');
domain.assignTask(task.id, 'robot-1');
domain.startTask(task.id);
for (let i = 0; i < 4; i++) domain.advanceTask(task.id);
assert.equal(domain.getTask(task.id).status, 'completed');
assert.equal(domain.getObject(task.id).state, 'completed');
assert.equal(domain.listTasks({status: 'completed'}).length, 1);

const operationTask = domain.createTask({type: Domain.TASK_TYPES.INSPECTION, id: 'inspection-1'});
domain.execute(operationTask.id, 'assign', {actorId: 'drone-1'}, {requestId: 'task-assign-1'});
domain.execute(operationTask.id, 'start', {}, {requestId: 'task-start-1'});
assert.equal(domain.getTask(operationTask.id).status, 'active');

// A scoped stop recommendation may use the static map and current contacts.
{
  const actor={id:'vehicle-1',role:'vehicle',status:'assigned',x:6,y:16};
  const peer={id:'robot-1',role:'robot',x:30,y:30};
  const w={sceneId:scene.id, executionMode:'primitive', tick:1, worldSize:36, agents:[actor,peer],
    obstacles:[], events:[], actions:[], tasks:[{id:'deliver',behavior:'deliver',status:'active',assignee:actor.id,assignmentId:1}]};
  const goal=[21,16], tasks=[{id:'deliver',phase:'to_pickup',withinReach:false,waypoint:goal}];
  const read=(nearby=[])=>equipmentCommandView(w,actor.id,tasks,nearby);
  const first=read().assignments[0].approachPoint;
  [peer.x,peer.y]=first;
  assert.deepEqual(read().assignments[0].approachPoint,first);
  assert.deepEqual(read([{...peer,role:'drone',z:16}]).assignments[0].approachPoint,first);
  const alternate=read([peer]).assignments[0].approachPoint;
  assert(Math.hypot(alternate[0]-peer.x,alternate[1]-peer.y)>1.6);
  assert(Math.hypot(alternate[0]-goal[0],alternate[1]-goal[1])<=4);
  assert.deepEqual(read([{...peer,role:'drone',z:1.5}]).assignments[0].approachPoint,alternate);
  w.obstacles=[{x:first[0]-.3,y:first[1]-.3,w:.6,h:.6}];
  const detour=read().assignments[0].approachPoint;
  assert(Nav.plan([actor.x,actor.y],detour,w.obstacles,[],'distance',null,w.worldSize));
  assert(Nav.clearSegment(detour,goal,w.obstacles,0,w.worldSize));
  // An impassable wall still leaves the area around the kit geometrically clear.
  w.obstacles=[{x:12,y:0,w:1,h:w.worldSize}];
  const blocked=read();
  assert.deepEqual(blocked.available,[]);
  assert.equal(blocked.assignments[0].readiness,'blocked');
  assert.equal(blocked.assignments[0].reason,'no_approach_point');
  assert.equal(blocked.assignments[0].approachPoint,null);
  assert.deepEqual(blocked.assignments[0].waypoint,goal);
}

(async () => {
  const server = createServer({physicsBackend: 'wasm'});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(origin + '/industrial-park/catalog');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.sceneId, 'industrial-park-v2');
    assert(body.objects.length >= 40);
    const tasks = await fetch(origin + '/industrial-park/tasks');
    assert.equal(tasks.status, 200);
    assert.equal((await tasks.json()).templates.scene.length, 5);
    const contest = await (await fetch(origin+'/industrial-park/catalog?sceneId=industrial-park-contention-v1')).json();
    const object = id => contest.objects.find(row=>row.id===id);
    assert.equal(object('batch-maintenance-parts-001').properties.quantity,1);
    assert.equal(object('spare_part').properties.orderId,undefined);
    assert.deepEqual(object('equipment-aux').location,{x:141,y:108});
    assert.equal(object('order-maintenance-002').properties.priority,2);
    assert.equal(contest.taskTemplates.scene.find(task=>task.id==='deliver').priority,10);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log('industrial park domain catalog, commands, task lifecycle, and HTTP discovery pass');
})().catch(error => { console.error(error); process.exitCode = 1; });
