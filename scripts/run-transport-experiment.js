'use strict';

const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {choose} = require('../packages/world/src/world-core');
const preset = require('../packages/world/experiments/transport-interruption-v1.json');

async function runTransportExperiment(call, controller, onCreated = () => {}) {
  if (!['nearest', 'external'].includes(controller)) throw Error('Use nearest or external');
  const run = await call('create_run', {
    request_id: randomUUID(), scene_id: preset.scene_id,
    objective: {type: 'scene_completed', instruction: controller === 'nearest' ? '运输中断评测 · 内置最近设备策略' : '运输中断评测 · 外部参考 Agent'},
    config: {experiment: {id: preset.id, controller}},
  });
  await onCreated(run);
  return driveRun(call, run, controller === 'external' ? tasks => tasks : null);
}

async function driveRun(call, run, selectTasks, equipmentTasks = []) {
  const identity = {run_id: run.run_id, control_epoch: run.control_epoch};
  while (run.status === 'running') {
    if (selectTasks) {
      const {observation, world_revision} = await call('observe', {run_id: run.run_id, view: 'coordinator'});
      let revision = world_revision;
      for (const task of selectTasks(observation.tasks)) {
        const agent = choose({task, candidates: task.candidates}, 'nearest');
        if (!agent) continue;
        await call('assign_task', {...identity, request_id: randomUUID(), expected_revision: revision,
          task_id: task.id, agent_id: agent});
        const target = observation.tick + 1, expires = observation.tick + 80;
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
      run.world_revision = revision;
    }
    const advanced = await call('advance', {...identity, request_id: randomUUID(),
      expected_revision: run.world_revision, max_ticks: 100, until: ['task_finished', 'failure']});
    run = advanced.run;
  }
  while (run.status === 'stopping') {
    await delay(300);
    run = await call('get_run', {run_id: run.run_id});
  }
  return run;
}

function mcpClient(url, token) {
  const version = '2026-07-28';
  return async (tool, args) => {
    const name = 'box_' + tool, id = randomUUID();
    const body = JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name, arguments:args,
      _meta:{'io.modelcontextprotocol/protocolVersion':version,
        'io.modelcontextprotocol/clientInfo':{name:'transport-experiment',version:'1'},
        'io.modelcontextprotocol/clientCapabilities':{}}}});
    for (let attempt = 1; ; attempt++) {
      // Reuse the application request ID after an ambiguous response.
      let response, raw;
      try {
        response = await fetch(url, {method:'POST', redirect:'error', body, signal:AbortSignal.timeout(35000),
          headers:{authorization:'Bearer '+token, 'content-type':'application/json', accept:'application/json, text/event-stream',
            'mcp-protocol-version':version, 'mcp-method':'tools/call', 'mcp-name':name}});
        raw = await response.text();
      } catch (error) {
        if (attempt >= 3) throw error;
        await delay(300 * attempt);
        continue;
      }
      if (!response.ok) throw Error(name+' HTTP '+response.status);
      const message = response.headers.get('content-type')?.includes('text/event-stream')
        ? raw.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5))).find(m=>m.id===id)
        : JSON.parse(raw);
      if (!message?.result) throw Error(name+' received an invalid MCP response');
      const result = message.result.structuredContent;
      if (!message.result.isError) return result;
      if (result?.code !== 'outcome_unknown' || attempt >= 3) throw Error(name+': '+result?.code);
      await delay(300 * attempt);
    }
  };
}

if (require.main === module) {
  (async () => {
    const token = process.env.BOX_CONTROL_TOKEN;
    if (!token) throw Error('Set BOX_CONTROL_TOKEN to an Agent integration token');
    const call = mcpClient(process.env.BOX_MCP_URL || 'http://127.0.0.1:8789/mcp/control', token);
    const run = await runTransportExperiment(call, process.argv[2], r=>console.error(r.console_url));
    console.log(JSON.stringify({run_id:run.run_id,status:run.status,archive_status:run.archive_status,
      console_url:run.console_url,experiment_score:run.experiment_score},null,2));
    if (run.status !== 'completed' || run.archive_status !== 'ready') process.exitCode = 1;
  })().catch(error=>{console.error(error.message);process.exitCode=1});
}

module.exports = {runTransportExperiment, driveRun, mcpClient};
