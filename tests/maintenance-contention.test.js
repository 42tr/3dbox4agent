'use strict';

const assert = require('node:assert/strict');
const E = require('../packages/world/src/world-core');
const {maintenanceContention,maintenanceOrder,createRestockedBranch} = require('../packages/world/src/maintenance-order');
const {unwrapArchive} = require('../packages/world/src/replay');

const scene = E.getScene('industrial-park-contention-v1');
function advanceUntil(world, predicate) {
  while (!predicate() && !world.done && world.tick < 500) E.step(world);
  assert(predicate());
}

const world = E.create(42,'nearest',scene);
assert.equal(maintenanceOrder(world),null);
assert.equal(maintenanceContention(world).availableKits,1);
advanceUntil(world,()=>world.part.location==='carried');
const pending = maintenanceContention(world);
assert.equal(pending.availableKits,0);
assert.equal(pending.kitOwnerOrderId,'order-maintenance-001');
assert.deepEqual(pending.orders[1].blockedBy,['vehicle','spare_part']);
assert.equal(pending.orders[1].consumedQuantity,0);
assert.equal(pending.orders[0].waitTicks,pending.orders[0].firstDispatchTick-pending.orders[0].readyTick);
assert(!E.assign(world,'deliver-aux','vehicle-1').ok);

// Revoke a loaded delivery and give the dropped kit to the other order.
assert(E.setDispatchMode(world,'external').ok);
const delivery = world.tasks.find(task=>task.id==='deliver');
const revoke = {taskId:delivery.id, agentId:delivery.assignee, assignmentId:delivery.assignmentId,
  observedTick:world.tick, requestId:'change-order'};
const result = E.revokeTask(world,revoke);
assert(result.ok,JSON.stringify(result));
assert.equal(result.revocation.status,'accepted');
assert(E.revokeTask(world,revoke).duplicate);
assert.equal(maintenanceContention(world).kitOwnerOrderId,null);
assert.equal(maintenanceContention(world).availableKits,1);
assert.deepEqual(maintenanceContention(world).orders[0].evidence.map(mark=>mark.stage),['loaded','dropped']);
assert(E.assign(world,'deliver-aux','vehicle-1').ok);
assert(E.setDispatchMode(world,'rule').ok);
advanceUntil(world,()=>world.asset.condition==='repaired');
const beforeVerify = E.snapshot(world);
assert.equal(maintenanceContention(beforeVerify).orders[1].status,'awaiting_verification');
advanceUntil(world,()=>world.done);
const final = maintenanceContention(world);
assert(world.failed && final.stockExhausted);
assert.equal(final.kitOwnerOrderId,'order-maintenance-002');
assert.equal(final.consumedQuantity,1);
const [main,aux] = final.orders;
assert.equal(main.equipmentCondition,'fault');
assert.equal(main.status,'awaiting_stock');
assert.equal(main.consumedQuantity,0);
assert.deepEqual(main.blockedBy,['spare_part']);
assert.equal(aux.status,'accepted');
assert(aux.evidence.every(event=>event.taskId.endsWith('-aux')));
assert.equal(maintenanceContention(beforeVerify).orders[0].equipmentCondition,'fault');
const archive = {format:'3dbox-prototype-v1',config:{sceneId:scene.id,seed:42,policy:'nearest'},
  frames:[beforeVerify,E.snapshot(world)],maintenance_contention:final};
unwrapArchive(archive);
assert.throws(()=>unwrapArchive({...archive,maintenance_contention:{...final,consumedQuantity:2}}),/记录格式/);
assert.equal(createRestockedBranch(beforeVerify),null);
const branch = createRestockedBranch(world);
const restocked = E.snapshot(branch);
assert.deepEqual(maintenanceContention(branch).orders[1],aux);
assert.deepEqual(branch.events.slice(0,-1),world.events);
assert.deepEqual(branch.part.position,world.chargingStation);
assert.equal(maintenanceContention(branch).availableKits,1);
assert.equal(createRestockedBranch(branch),null);
advanceUntil(branch,()=>branch.done);
const recovered = maintenanceContention(branch);
assert(!branch.failed);
assert.deepEqual(recovered.orders[1],aux);
assert.deepEqual(recovered.orders.map(t=>t.status),['accepted','accepted']);
assert.equal(recovered.orders[0].batchId,recovered.replenishment.batchId);
assert.notEqual(recovered.orders[0].batchId,aux.batchId);
assert.equal(recovered.consumedQuantity,2);
assert.equal(createRestockedBranch(branch),null);
assert.deepEqual(maintenanceContention(world),final);
unwrapArchive({...archive,frames:[world,restocked,branch],maintenance_contention:recovered});
for(const patch of [{quantity:2},{orderId:aux.id},{stockoutSeq:1},{seq:0}]){
 const corrupt=structuredClone(restocked);
 Object.assign(corrupt.events.at(-1),patch);
 assert.throws(()=>unwrapArchive({...archive,frames:[corrupt],maintenance_contention:undefined}),/记录格式/);
}
console.log('Competing maintenance orders preserve kit custody across revocation, isolate repairs and validate replay evidence.');
