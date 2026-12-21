'use strict';
// In-process reference used only by tests and the legacy benchmark.

const {mcpClient, runTransportExperiment} = require('@42tr/3dbox4agent-control/transport-agent');
const {json} = require('../../../packages/console/server/console-auth');

// Only a fixed, model-free walkthrough can be started here. The operator token
// is used to issue/revoke an isolated Agent identity, never to drive a world.
function createTransportDemo(controlUrl = process.env.BOX_CONTROL_URL || 'http://127.0.0.1:8789', operator) {
  const origin = new URL(controlUrl).origin;
  let job = {status:'idle', runs:[]};

  async function request(path, method = 'GET', body) {
    const response = await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{authorization:'Bearer '+operator,'content-type':'application/json'},
      body:body ? JSON.stringify(body) : undefined});
    if (!response.ok) {
      const info = await response.json().catch(()=>({}));
      throw Object.assign(Error('control_request_failed'),{status:response.status,code:info.code});
    }
    return response.json();
  }
  function failure(e) {
    if ([401,403].includes(e.status) || ['forbidden','unauthorized'].includes(e.code)) return 'permission_denied';
    if (e.code === 'world_worker_limit') return 'session_limit';
    if (['integration_limit','session_limit','budget_exhausted','world_session_lost'].includes(e.code)) return e.code;
    return 'service_unavailable';
  }
  async function execute(current) {
    let enrollment;
    try {
      const health = await request('/world/health');
      if (!health.ok) throw Error('world_unavailable');
      enrollment = await request('/runs/v1/integrations','POST',{label:'运输中断入门示例',transport_demo:true});
      const call = mcpClient(origin+'/mcp/control',enrollment.token,AbortSignal.timeout(540000));
      for (const controller of ['nearest','external']) {
        const update = run => {
          const {run_id,status,tick,archive_status,archive_start,experiment_score,result,runtime_digest,config} = run;
          current.runs[controller === 'nearest' ? 0 : 1] = {controller,run_id,status,tick,archive_status,
            archive_start,experiment_score,result,runtime_digest,config};
        };
        const run = await runTransportExperiment(call,controller,update,{wallSeconds:300,onProgress:update});
        update(run);
        if (run.status !== 'completed') { current.error = 'trial_failed'; break; }
      }
    } catch (e) { current.error = failure(e); }
    finally {
      if (enrollment) {
        try { await request('/runs/v1/integrations/'+enrollment.integration.id,'DELETE'); }
        catch { current.cleanup_warning = true; }
      }
      current.status = current.error ? 'failed' : 'finished';
      current.elapsed_ms = Date.now()-current.started_at;
    }
  }
  return (req,res) => {
    if (req.method === 'GET') return json(res,200,job);
    if (req.method !== 'POST') return json(res,405,{error:'method_not_allowed'});
    req.resume();
    if (job.status !== 'running') {
      job = {status:'running', started_at:Date.now(), runs:[]};
      void execute(job);
    }
    return json(res,202,job);
  };
}
module.exports = {createTransportDemo};
