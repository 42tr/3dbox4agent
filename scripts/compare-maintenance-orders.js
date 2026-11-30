'use strict';

const {randomUUID} = require('node:crypto');
const {driveRun, mcpClient} = require('./run-transport-experiment');
const {orderDefinitions} = require('../packages/world/src/maintenance-order');

async function runMaintenanceContention(call, first) {
  if (!['main','aux'].includes(first)) throw Error('Unknown maintenance order');
  const preferredTask = first === 'main' ? 'deliver' : 'deliver-aux';
  const run = await call('create_run', {
    request_id:randomUUID(), scene_id:'industrial-park-contention-v1',
    objective:{type:'all_tasks_done', task_ids:['verify'], instruction:'优先恢复主设备，并独立复核'},
    config:{seed:42, speed:5},
  });
  return driveRun(call, run, tasks => {
    // Both deliveries see the same vehicle in this observation. Issue one assignment.
    const delivery = tasks.find(task => task.id === preferredTask && task.candidates.length);
    return delivery ? [delivery] : tasks.filter(task => task.id !== 'deliver' && task.id !== 'deliver-aux');
  }, orderDefinitions('industrial-park-contention-v1').flatMap(spec=>Object.values(spec.tasks)));
}

if (require.main === module) {
  (async () => {
    const token = process.env.BOX_CONTROL_TOKEN;
    if (!token) throw Error('Set BOX_CONTROL_TOKEN to an Agent integration token');
    const call = mcpClient(process.env.BOX_MCP_URL || 'http://127.0.0.1:8789/mcp/control', token);
    for (const first of ['main','aux']) {
      const run = await runMaintenanceContention(call, first);
      console.log(JSON.stringify({first, run_id:run.run_id, console_url:run.console_url, result:run.result,
        archive_status:run.archive_status, maintenance_contention:run.maintenance_contention}));
      if (run.archive_status !== 'ready' || !run.maintenance_contention?.stockExhausted ||
          run.result?.success !== (first === 'main')) process.exitCode = 1;
    }
  })().catch(error => {console.error(error.message); process.exitCode = 1;});
}

module.exports = {runMaintenanceContention};
