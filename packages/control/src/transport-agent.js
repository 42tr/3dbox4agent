'use strict';

const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
// The reference Agent has access only to the candidates in its coordinator view.
function nearest(task) {
  const distance = a => (a.x-task.target[0])**2 + (a.y-task.target[1])**2;
  return task.candidates.slice().sort((a,b) => distance(a)-distance(b) || a.id.localeCompare(b.id,'en'))[0]?.id;
}

async function runTransportExperiment(call, controller, onCreated = () => {}, options = {}) {
  if (!['nearest', 'external'].includes(controller)) throw Error('Use nearest or external');
  const run = await call('create_run', {
    request_id: randomUUID(), scene_id: 'industrial-park-v2',
    objective: {type: 'scene_completed', instruction: controller === 'nearest' ? '运输中断评测 · 内置最近设备策略' : '运输中断评测 · 外部参考 Agent'},
    config: {...(options.wallSeconds ? {max_wall_seconds:options.wallSeconds} : {}), experiment: {id: 'transport-interruption-v1', controller}},
  });
  await onCreated(run);
  return driveRun(call, run, controller === 'external' ? tasks => tasks : null, [], options);
}

async function driveRun(call, run, selectTasks, equipmentTasks = [], options = {}) {
  const {selectAgent = nearest, delayTicks = 0, onProgress = () => {}} = options;
  if (!Number.isInteger(delayTicks) || delayTicks < 0 || delayTicks > 100) throw Error('invalid_dispatch_delay');
  if (run.scene_id==='garden-maze-v1' && !run.config.maze_mode) {
    return require('./garden-agent').driveGarden(call,run,onProgress);
  }
  const identity = {run_id: run.run_id, control_epoch: run.control_epoch};
  let first = true;
  while (run.status === 'running') {
    let ticks = 100;
    if (selectTasks) {
      const {observation, world_revision} = await call('observe', {run_id: run.run_id, view: 'coordinator'});
      let revision = world_revision;
      const target = observation.tick + 1, expires = observation.tick + 80;
      async function execute(task, agent) {
        if (equipmentTasks.includes(task.id)) {
          const view = await call('observe', {run_id:run.run_id, view:'equipment', agent_id:agent});
          const cmd = view.observation.available.find(c => c.taskId === task.id);
          if (!cmd) throw Error('Assigned equipment stage unavailable: '+task.id);
          const result = await call('execute_equipment', {...identity, agent_id:agent, request_id:randomUUID(),
            object_id:cmd.objectId, stage:cmd.stage, assignment_id:cmd.assignmentId, target_tick:target, expires_tick:expires});
          revision = result.world_revision;
        } else {
          const result = await call('submit_action', {...identity, agent_id:agent, action: {
            requestId:randomUUID(), type:'execute_task', taskId:task.id, targetTick:target, expiresTick:expires,
          }});
          revision = result.world_revision;
        }
      }
      // After a worker restart an assignment can have committed before its action.
      // Check the authoritative action list before sending anything again.
      if (first) for (const task of observation.active || []) {
        const view = await call('observe', {run_id:run.run_id, view:'agent', agent_id:task.assignee});
        const submitted = view.observation.actions.some(a => a.taskId === task.id && ['pending','accepted'].includes(a.status));
        if (!submitted && view.observation.self.status === 'assigned') await execute(task, task.assignee);
      }
      first = false;
      // Parallel tasks in the same observation can share idle candidates.
      // A device assigned earlier in this batch is no longer available.
      const reserved = new Set();
      for (const task of await selectTasks(observation.tasks, observation)) {
        // An intentional delay is measured in simulated ticks, never wall-clock time.
        const remaining = 50 + delayTicks - observation.tick;
        if (delayTicks && task.id === 'deliver' && observation.tick >= 50 && remaining > 0) {
          ticks = Math.min(ticks, remaining);
          continue;
        }
        const candidates = task.candidates.filter(agent => !reserved.has(agent.id));
        if (!candidates.length) continue;
        const agent = await selectAgent({...task, candidates}, observation);
        if (!agent || reserved.has(agent)) continue;
        await call('assign_task', {...identity, request_id: randomUUID(), expected_revision: revision,
          task_id: task.id, agent_id: agent});
        reserved.add(agent);
        await execute(task, agent);
      }
      run.world_revision = revision;
    }
    const advanced = await call('advance', {...identity, request_id: randomUUID(),
      expected_revision: run.world_revision, max_ticks: ticks, until: ['task_finished', 'failure']});
    run = advanced.run;
    onProgress(run);
  }
  while (run.status === 'stopping') {
    await delay(300);
    run = await call('get_run', {run_id: run.run_id});
  }
  return run;
}

const {mcpClient} = require('./mcp-client');
module.exports = {runTransportExperiment, driveRun, mcpClient, nearest};
