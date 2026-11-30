(function(root){
'use strict';
const Operations = typeof module !== 'undefined' ? require('./task-operations') : root.SandboxTaskOperations;
const Nav = typeof module !== 'undefined' ? require('./navigation') : root.SandboxNavigation;
const Surface = typeof module !== 'undefined' ? require('./surface-domain') : root.SandboxSurfaceDomain;
const Elevation = typeof module !== 'undefined' ? require('./elevation') : root.SandboxElevation;
const Device = typeof module !== 'undefined' ? require('./device-capabilities') : root.SandboxDeviceCapabilities;

// One work order and its issued kit in the modern park. Inventory and batch
// quantities in the discovery catalog are separate from this single World part.
const order = Object.freeze({
  id: 'order-maintenance-001',
  equipmentId: 'equipment-main',
  partId: 'spare_part',
  batchId: 'batch-maintenance-parts-001',
});

const mainTasks = {deliver:'deliver', repair:'repair', verify:'verify'};
const restockBatch = 'batch-maintenance-parts-002';
const lanes = [
  {identity:order, tasks:mainTasks},
  {identity:{...order, id:'order-maintenance-002', equipmentId:'equipment-aux'},
    tasks:{deliver:'deliver-aux', repair:'repair-aux', verify:'verify-aux'}},
];

function equipmentWork(world, actorId, assignedTasks) {
  const view = {available:[], assignments:[]};
  const primitive = world.executionMode === 'primitive';
  if ((!primitive && world.executionMode !== 'agent') || world.done) return view;
  const actor = world.agents.find(a => a.id === actorId);
  if (!actor) return view;
  const activeActions = world.actions.filter(a => a.agentId === actorId && ['pending','accepted'].includes(a.status));
  for (const spec of orderDefinitions(world.sceneId)) {
    for (const [stage,taskId] of Object.entries(spec.tasks)) {
      const task = world.tasks.find(t => t.id === taskId && t.behavior === stage);
      if (task?.status !== 'active' || task.assignee !== actorId) continue;
      const job = {objectId:spec.equipmentId, orderId:spec.id, stage, taskId, assignmentId:task.assignmentId};
      const observed = primitive ? assignedTasks?.find(t => t.id === taskId) : undefined;
      if (observed) {
        const pickup = ['to_pickup','loading'].includes(observed.phase);
        job.workOperation = observed.workOperation?.operation ?? (stage === 'deliver' ? (pickup ? 'load' : 'handoff') : stage);
      }
      let readiness = 'ready';
      const working = activeActions.some(a => a.taskId === taskId);
      const approaching = observed?.withinReach === false && activeActions.some(a => a.type === 'move');
      if (actor.disabled || actor.status !== 'assigned' || working || approaching) readiness = 'busy';
      else if (primitive && !observed) readiness = 'blocked';
      else if (observed && !observed.withinReach) readiness = 'out_of_reach';
      else if (observed?.workOperation?.reason) readiness = 'blocked';
      const assignment = {...job, readiness};
      if (observed) {
        assignment.withinReach = observed.withinReach;
        assignment.waypoint = observed.waypoint?.slice() ?? null;
        if (observed.approachPoint !== undefined) assignment.approachPoint = observed.approachPoint?.slice() ?? null;
        if (readiness === 'blocked') assignment.reason = observed.workOperation.reason;
      }
      view.assignments.push(assignment);
      if (readiness === 'ready') view.available.push({...job, operation:'execute'});
    }
  }
  return view;
}

function equipmentCommands(world, actorId, assignedTasks) {
  return equipmentWork(world,actorId,assignedTasks).available;
}

function previousInterruption(events, assignment) {
  let previous, interruption;
  for (const e of events) {
    if (e.taskId !== assignment.taskId) continue;
    if (e.kind === 'task_assigned') {
      if (e.assignmentId === assignment.assignmentId) return interruption;
      previous = e;
      interruption = undefined;
    } else if (!interruption && Number.isSafeInteger(previous?.assignmentId) && e.agentId === previous.agentId &&
        ['device_fault','task_revoked','energy_depleted','low_energy_replan'].includes(e.kind) &&
        (e.assignmentId === undefined || e.assignmentId === previous.assignmentId)) {
      interruption = {previousAssignmentId:previous.assignmentId, interruptedTick:e.tick, reason:e.kind};
    }
  }
}

// Use the static map and the querying device's current contacts. A dropped kit
// can share its waypoint with the failed carrier, even before it is in sight.
function workApproach(world, actor, job, nearby) {
  const goal = job.waypoint;
  if (!goal) return null;
  const start = [actor.x,actor.y], size = world.worldSize ?? 100;
  const obstacles = world.obstacles, heightfield = world.heightfield;
  const map = obstacles.concat(Surface.masks(world.surfaceDomain,'ground'),
    world.riskNavigation === 'avoid' ? world.riskZones ?? [] : []);
  const contacts = nearby.filter(c => c.z === undefined ? Device.mobility(c) !== 'air' :
    Math.abs(c.z - (1.5 + Elevation.height(heightfield,c.x,c.y))) < 1.6);
  const distance = p => Math.hypot(p[0]-start[0],p[1]-start[1]);
  // Prefer the near side of the work area. The second ring and center cover tight bays.
  const candidates = job.approachPoint ? [job.approachPoint] : [];
  for (const radius of [3.2,1.8]) {
    candidates.push(...Surface.approaches(goal,radius).sort((p,q) => distance(p)-distance(q)));
  }
  candidates.push(goal);
  for (const p of candidates) {
    if (Math.hypot(p[0]-goal[0],p[1]-goal[1]) > 4) continue;
    if (contacts.some(c => Math.hypot(p[0]-c.x,p[1]-c.y) <= 1.8)) continue;
    if (!Nav.clearSegment(p,goal,obstacles,0,size) || !Elevation.traversable(heightfield,p,goal,0)) continue;
    if (Nav.plan(start,p,map,[],'distance',heightfield,size)) return p.slice();
  }
  return null;
}

function equipmentCommandView(world, actorId, assignedTasks, nearby = []) {
  const {available,assignments} = equipmentWork(world,actorId,assignedTasks);
  const actor = world.agents.find(a => a.id === actorId);
  for (const assignment of assignments) {
    if (assignment.readiness === 'out_of_reach' && ['deliver','repair'].includes(assignment.stage) && Device.mobility(actor) === 'ground') {
      assignment.approachPoint = workApproach(world,actor,assignment,nearby);
      if (!assignment.approachPoint) {
        assignment.readiness = 'blocked';
        assignment.reason = 'no_approach_point';
      }
    }
    const handover = previousInterruption(world.events,assignment);
    if (handover) assignment.handover = handover;
  }
  const own = world.events.filter(e => e.kind === 'maintenance_command_submitted' && e.agentId === actorId);
  return {tick:world.tick, executionMode:world.executionMode, assignments, available, commands:commandReceipts(world,own)};
}

// The World action owns execution status. The submission event binds it to an order and assignment.
function commandReceipts(world, events) {
  if (!events.length) return [];
  const actions = new Map(world.actions.map(a => [a.agentId+'/'+a.requestId,a]));
  return events.map(e => {
    const action = actions.get(e.agentId+'/'+e.requestId);
    return {objectId:e.objectId, orderId:e.orderId, operation:'execute', stage:e.stage, taskId:e.taskId,
      ...(e.workOperation !== undefined ? {workOperation:e.workOperation} : {}),
      assignmentId:e.assignmentId, agentId:e.agentId, requestId:e.requestId, submittedTick:e.tick,
      status:action.status, ...(action.updatedTick !== undefined ? {updatedTick:action.updatedTick} : {}),
      ...(action.reason ? {reason:action.reason} : {})};
  });
}

function validCommandHistory(world) {
  const submissions = world.events.filter(e => e.kind === 'maintenance_command_submitted');
  if (!submissions.length) return true;
  const primitive = world.executionMode === 'primitive';
  if ((!primitive && world.executionMode !== 'agent') || !Array.isArray(world.actions)) return false;
  const actionType = primitive ? 'work_task' : 'execute_task';
  const specs = orderDefinitions(world.sceneId), commands = new Map();
  const assignments = new Map(), submitted = new Map(), latest = new Map(), completions = new Map();
  const pickups = new Set(), carrying = new Set();
  const actions = new Map(world.actions.map(a => [a?.agentId+'/'+a?.requestId,a]));
  for (const event of world.events) {
    if (event.kind === 'task_assigned') assignments.set(event.taskId,event);
    if (event.kind === 'action_submitted') submitted.set(event.agentId+'/'+event.requestId,event);
    if (event.kind === 'task_completed') completions.set(event.taskId,event);
    if (event.kind === 'part_loaded') {
      carrying.add(event.taskId);
      pickups.add([event.agentId,event.taskId,event.tick].join('/'));
    }
    if (event.kind === 'part_dropped' || event.kind === 'part_delivered') carrying.delete(event.taskId);
    if (event.actionType === actionType && ['action_accepted','action_completed','action_cancelled','action_failed','action_rejected'].includes(event.kind))
      latest.set(event.agentId+'/'+event.requestId,event);
    if (event.kind !== 'maintenance_command_submitted') continue;
    const {agentId,requestId,taskId,assignmentId,objectId,orderId,stage,tick} = event;
    const key = agentId+'/'+requestId, intent = submitted.get(key), assignment = assignments.get(taskId);
    const spec = specs.find(s => s.equipmentId === objectId && s.id === orderId);
    const action = actions.get(key);
    if (!spec || !Object.hasOwn(spec.tasks,stage) || spec.tasks[stage] !== taskId ||
        assignment?.agentId !== agentId || assignment?.assignmentId !== assignmentId || !Number.isSafeInteger(assignmentId) ||
        action?.type !== actionType || action.taskId !== taskId || action.submittedTick !== tick ||
        intent?.actionType !== actionType || intent.tick !== tick || commands.has(key)) return false;
    if (primitive) {
      if (action.operation !== undefined) {
        if (!Operations.flows[stage]?.includes(action.operation) || event.workOperation !== action.operation ||
            action.operationAssignmentId !== assignmentId) return false;
      } else {
        const expected = stage === 'deliver' ? (carrying.has(taskId) ? 'handoff' : 'load') : stage;
        if (event.workOperation !== expected) return false;
      }
    } else if (event.workOperation !== undefined) return false;
    commands.set(key,{action,workOperation:event.workOperation});
  }
  for (const [key,{action,workOperation}] of commands) {
    const update = latest.get(key);
    if (update ? update.kind !== 'action_'+action.status || update.tick !== action.updatedTick || update.reason !== action.reason
               : action.status !== 'pending') return false;
    if (action.status === 'completed') {
      if (primitive && workOperation === 'load' && !pickups.has([action.agentId,action.taskId,action.updatedTick].join('/'))) return false;
      // Intermediate work operations finish their own action while the assignment stays active.
      if (primitive && !['handoff','self_test','repair','verify'].includes(workOperation)) continue;
      const done = completions.get(action.taskId);
      if (done?.agentId !== action.agentId || done.tick !== action.updatedTick) return false;
    }
  }
  return true;
}

function projectOrder(world, identity, ids, equipmentCondition, partLocation = world.part.location) {
  const tasks = new Map((world.tasks ?? []).map(task => [task.id, task]));
  if (!Object.entries(ids).every(([behavior,id]) => tasks.get(id)?.behavior === behavior)) return null;

  const agents = new Map((world.agents ?? []).map(agent => [agent.id, agent]));
  const operations = new Map();
  let explicitInstall = false;
  let explicitHandoff = false;
  for (const action of world.actions ?? []) {
    if (action.type !== 'work_task' || action.status !== 'completed' || !action.operation) continue;
    operations.set(action.agentId + '/' + action.requestId, action);
    if (action.taskId === ids.repair && action.operation === 'install') explicitInstall = true;
    if (action.taskId === ids.deliver && action.operation === 'handoff') explicitHandoff = true;
  }
  const evidence = [];
  const submissions = [];
  const commandsByRequest = new Map(), executing = new Map();
  let handoff, installation, selfTest, verification;
  let consumedQuantity = 0;
  const add = (stage, event) => {
    const command = executing.get(event.agentId);
    const requestId = event.requestId ?? (command?.taskId === event.taskId ? command.requestId : undefined);
    const mark = {
      stage, tick:event.tick, seq:event.seq ?? null, agentId:event.agentId,
      agentName:agents.get(event.agentId).name ?? event.agentId, taskId:event.taskId,
      ...(requestId ? {requestId} : {}),
    };
    evidence.push(mark);
    return mark;
  };
  for (const e of world.events ?? []) {
    if (!Number.isSafeInteger(e.tick) || e.tick > world.tick) continue;
    if (e.kind === 'maintenance_command_submitted' && e.orderId === identity.id) {
      submissions.push(e);
      commandsByRequest.set(e.agentId+'/'+e.requestId,e);
    } else if (e.actionType === 'execute_task' || e.actionType === 'work_task') {
      const command = commandsByRequest.get(e.agentId+'/'+e.requestId);
      if (command && e.kind === 'action_accepted') executing.set(e.agentId,command);
      else if (command && executing.get(e.agentId) === command) executing.delete(e.agentId);
    }
    const role = agents.get(e.agentId)?.role;
    const action = e.kind === 'task_operation_completed' ? operations.get(e.agentId + '/' + e.requestId) : null;
    const receipt = action?.result && action.taskId === e.taskId && action.operation === e.operation &&
      action.result.assignmentId === e.assignmentId && action.result.observedTick === e.tick &&
      action.result.partId === identity.partId ? action.result : null;
    if (e.taskId === ids.deliver && role === 'vehicle') {
      if (e.kind === 'part_loaded') add('loaded', e);
      if (e.kind === 'part_dropped') add('dropped', e);
      if ((!explicitHandoff && e.kind === 'part_delivered') ||
          (receipt?.operation === 'handoff' && receipt.quantity === 1 && receipt.partLocation === 'site')) handoff = add('handoff', e);
    } else if (e.taskId === ids.repair && role === 'robot') {
      // Explicit installation may be followed by a different robot's self-test.
      // Both modes emit asset_repaired, including older aggregate recordings.
      if ((receipt?.operation === 'install' && receipt.consumed === 1) || (!explicitInstall && e.kind === 'asset_repaired')) {
        consumedQuantity++;
        installation = add('installed', e);
      }
      if ((receipt?.operation === 'self_test' && receipt.passed === true) || (e.kind === 'asset_repaired' && e.selfTestPassed === true)) {
        selfTest = add('self_test', e);
      }
    } else if (e.taskId === ids.verify && role === 'drone' && e.kind === 'asset_verified') {
      verification = add('verified', e);
    }
  }
  const stages = [handoff, installation, selfTest, verification];
  const ordered = stages.every((mark, i) => mark &&
    (i === 0 || evidence.indexOf(mark) > evidence.indexOf(stages[i-1])));
  const accepted = ordered && consumedQuantity === 1 && partLocation === 'consumed' &&
    equipmentCondition === 'operational' && stages.every(mark => tasks.get(mark.taskId).status === 'done');
  let status = 'in_progress';
  if (accepted) status = 'accepted';
  else if (verification || equipmentCondition === 'operational') status = 'incomplete_evidence';
  else if (selfTest && equipmentCondition === 'repaired') status = 'awaiting_verification';
  return {version:1, ...identity, status, consumedQuantity, partLocation,
    equipmentCondition, evidence, ...(submissions.length ? {commands:commandReceipts(world,submissions)} : {})};
}

function maintenanceOrder(world) {
  if (world.sceneId !== 'industrial-park-v2' || !world.part || !world.asset) return null;
  return projectOrder(world, order, mainTasks, world.asset.condition);
}

function maintenanceContention(world) {
  if (world.sceneId !== 'industrial-park-contention-v1' || !world.part || !world.asset) return null;
  const tasks = new Map(world.tasks.map(task => [task.id, task]));
  if (!lanes.every(lane => Object.entries(lane.tasks).every(([kind,id]) => tasks.get(id)?.behavior === kind))) return null;
  const events = world.events.filter(event => event.tick <= world.tick);
  const restock = events.find(e => e.kind === 'maintenance_restocked');
  const readyTick = events.find(e => e.kind === 'task_completed' && e.taskId === 'confirm')?.tick ?? null;
  // An unloaded kit stays at its assigned worksite even if the handoff action is revoked.
  const owner = lanes.find(({identity,tasks:ids}) => {
    if (restock && restock.orderId !== identity.id) return false;
    const delivery = tasks.get(ids.deliver);
    return delivery.status === 'done' || delivery.operationState?.last === 'unload' || world.part.reservedBy === delivery.id;
  });
  const vehicles = world.agents.filter(agent => agent.role === 'vehicle' && agent.capabilities.includes('deliver'));
  const vehicleAvailable = vehicles.some(agent => !agent.disabled && agent.status === 'idle' && agent.battery > 5);
  const orders = lanes.map(lane => {
    const delivery = tasks.get(lane.tasks.deliver);
    const archived = restock && restock.orderId !== lane.identity.id;
    const identity = restock?.orderId === lane.identity.id ? {...lane.identity, batchId:restock.batchId} : lane.identity;
    const receipt = projectOrder(world, identity, lane.tasks,
      archived ? 'operational' : owner === lane ? world.asset.condition : 'fault',
      archived ? 'consumed' : world.part.location);
    const dispatched = events.find(e => e.kind === 'task_assigned' && e.taskId === delivery.id);
    const blockedBy = [];
    if (readyTick !== null && delivery.status === 'pending') {
      if (!vehicleAvailable) blockedBy.push('vehicle');
      if (owner && owner !== lane) blockedBy.push('spare_part');
    }
    const status = blockedBy.includes('spare_part') ? 'awaiting_stock' : blockedBy.includes('vehicle') ? 'awaiting_vehicle' : receipt.status;
    return {...receipt, status, verificationTaskId:lane.tasks.verify, priority:delivery.priority ?? 0,
      readyTick, firstDispatchTick:dispatched?.tick ?? null,
      waitTicks:readyTick === null ? null : (dispatched?.tick ?? world.tick) - readyTick, blockedBy};
  });
  const consumedQuantity = orders.reduce((sum, entry) => sum + entry.consumedQuantity, 0);
  const terminal = events.find(e => e.kind === 'run_failed' && e.tick === world.tick);
  const blocked = lanes.findIndex(lane => lane.tasks.deliver === terminal?.taskId);
  const stockExhausted = world.done && world.failed && world.part.location === 'consumed' &&
    consumedQuantity === 1 && orders.some(entry => entry.status === 'accepted') &&
    terminal?.reason === 'part_unavailable' && blocked >= 0 && orders[blocked].blockedBy.includes('spare_part');
  return {version:1, availableKits:world.part.location === 'consumed' || owner ? 0 : 1, consumedQuantity,
    kitOwnerOrderId:owner?.identity.id ?? null, stockExhausted, orders,
    ...(restock ? {replenishment:{tick:restock.tick, batchId:restock.batchId, orderId:restock.orderId,
      quantity:restock.quantity, stockoutSeq:restock.stockoutSeq}} : {})};
}

// Fork only from a verified shortage. The source snapshot and its historical receipts stay intact.
function createRestockedBranch(source) {
  const contention = maintenanceContention(source);
  if (!contention?.stockExhausted || contention.replenishment) return null;
  const target = contention.orders.find(entry => entry.status === 'awaiting_stock');
  const shortage = source.events.find(e => e.tick === source.tick && e.kind === 'run_failed' && e.reason === 'part_unavailable');
  const world = structuredClone(source);
  world.part = {...world.part, location:'warehouse', position:[...world.chargingStation], carrierId:null, reservedBy:null};
  world.asset.condition = 'fault';
  world.done = false;
  world.failed = false;
  world.events.push({seq:world.events.length+1, tick:world.tick, kind:'maintenance_restocked', type:'info',
    message:'仓库补入一件维修备件', quantity:1, batchId:restockBatch, orderId:target.id, stockoutSeq:shortage.seq});
  return world;
}

function validRestockHistory(world) {
  if (world.sceneId !== 'industrial-park-contention-v1') return !world.events.some(e => e.kind === 'maintenance_restocked');
  const receipts = world.events.filter(e => e.kind === 'maintenance_restocked');
  if (!receipts.length) {
    const shortage = world.events.find(e => e.kind === 'run_failed' && e.reason === 'part_unavailable');
    const bothDelivered = lanes.every(lane => world.tasks.some(t => t.id === lane.tasks.deliver && t.status === 'done'));
    return !bothDelivered && (!shortage || (world.done && world.failed && world.tick === shortage.tick));
  }
  const [receipt] = receipts;
  const target = lanes.find(lane => lane.identity.id === receipt.orderId);
  const shortage = world.events[receipt.stockoutSeq-1];
  if (receipts.length !== 1 || !target ||
      receipt.quantity !== 1 || receipt.batchId !== restockBatch || !Number.isSafeInteger(receipt.stockoutSeq) ||
      shortage?.kind !== 'run_failed' || shortage.seq !== receipt.stockoutSeq || shortage.reason !== 'part_unavailable' ||
      shortage.taskId !== target.tasks.deliver || shortage.tick !== receipt.tick || shortage.seq >= receipt.seq ||
      world.events.indexOf(receipt)+1 !== receipt.seq) return false;
  const previous = lanes.find(lane => lane !== target);
  const priorEvents = world.events.slice(0,receipt.stockoutSeq-1);
  const prior = projectOrder({...world,events:priorEvents}, previous.identity, previous.tasks, 'operational', 'consumed');
  if (world.events.at(-1) === receipt && world.tick === receipt.tick &&
      (world.done || world.failed || world.part.location !== 'warehouse' || world.part.reservedBy !== null ||
       world.part.carrierId !== null || !world.part.position?.every((v,i) => v === world.chargingStation?.[i]) ||
       world.asset.condition !== 'fault' || world.asset.diagnosis !== 'confirmed')) return false;
  return prior?.status === 'accepted' &&
    !priorEvents.some(e => e.kind === 'task_completed' && e.taskId === target.tasks.deliver);
}

function orderDefinitions(sceneId) {
  if (!['industrial-park-contention-v1','industrial-park-v2'].includes(sceneId)) return [];
  const definitions = sceneId === 'industrial-park-contention-v1' ? lanes : [lanes[0]];
  return definitions.map(({identity,tasks}) => ({...identity,tasks:{...tasks}}));
}

const api = {order, orderDefinitions, equipmentCommands, equipmentCommandView, commandReceipts, validCommandHistory,
  maintenanceOrder, maintenanceContention, createRestockedBranch, validRestockHistory};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.SandboxMaintenanceOrder = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
