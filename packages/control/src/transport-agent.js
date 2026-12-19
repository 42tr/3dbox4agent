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
      for (const task of await selectTasks(observation.tasks, observation)) {
        // An intentional delay is measured in simulated ticks, never wall-clock time.
        const remaining = 50 + delayTicks - observation.tick;
        if (delayTicks && task.id === 'deliver' && observation.tick >= 50 && remaining > 0) {
          ticks = Math.min(ticks, remaining);
          continue;
        }
        const agent = await selectAgent(task, observation);
        if (!agent) continue;
        await call('assign_task', {...identity, request_id: randomUUID(), expected_revision: revision,
          task_id: task.id, agent_id: agent});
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

function mcpClient(url, token, signal) {
  const version = '2026-07-28';
  return async (tool, args) => {
    const name = 'box_' + tool, id = randomUUID();
    const body = JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name, arguments:args,
      _meta:{'io.modelcontextprotocol/protocolVersion':version,
        'io.modelcontextprotocol/clientInfo':{name:'transport-experiment',version:'1'},
        'io.modelcontextprotocol/clientCapabilities':{}}}});
    for (let attempt = 1; ; attempt++) {
      // Reuse the application request ID after an ambiguous response.
      signal?.throwIfAborted();
      let response, raw;
      try {
        response = await fetch(url, {method:'POST', redirect:'error', body, signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000),
          headers:{authorization:'Bearer '+token, 'content-type':'application/json', accept:'application/json, text/event-stream',
            'mcp-protocol-version':version, 'mcp-method':'tools/call', 'mcp-name':name}});
        raw = await response.text();
      } catch (error) {
        if (attempt >= 3 || signal?.aborted) throw error;
        await delay(300 * attempt);
        continue;
      }
      if (!response.ok) throw Object.assign(Error(name+' HTTP '+response.status), {status:response.status});
      const message = response.headers.get('content-type')?.includes('text/event-stream')
        ? raw.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5))).find(m=>m.id===id)
        : JSON.parse(raw);
      if (!message?.result) throw Error(name+' received an invalid MCP response');
      const result = message.result.structuredContent;
      if (!message.result.isError) return result;
      if (result?.code !== 'outcome_unknown' || attempt >= 3) throw Object.assign(Error(name+': '+result?.code), {code:result?.code});
      await delay(300 * attempt);
    }
  };
}

module.exports = {runTransportExperiment, driveRun, mcpClient, nearest};
