'use strict';

const {runTransportExperiment, driveRun, mcpClient} = require('../packages/control/src/transport-agent');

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
