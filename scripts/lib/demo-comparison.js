'use strict';

const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {compareDemo} = require('../../packages/control/src/evaluation-report');
const {runTransportExperiment,mcpClient} = require('../run-transport-experiment');

const terminal = status=>['completed','cancelled','timeout','failed'].includes(status);

async function cleanupDemo(endpoint,token,runs,pendingRequest) {
  // Cancellation has its own budget even when the comparison signal is already aborted.
  const signal = AbortSignal.timeout(10000);
  const call = mcpClient(endpoint,token,signal);
  const cleanup = {runs:[],unresolved_run_ids:[],unresolved_request_ids:[]};
  if (pendingRequest) {
    // A create response may have been lost. Never issue a new create during cleanup.
    // Only match this invocation's unique request, on the same Control origin.
    try {
      const url = new URL(endpoint);
      if (!url.pathname.endsWith('/mcp/control')) throw Error('unknown_control_endpoint');
      url.pathname = url.pathname.replace(/\/mcp\/control$/,'/runs/v1/runs');
      const response = await fetch(url,{signal,redirect:'error',headers:{authorization:'Bearer '+token}});
      const match = response.ok && (await response.json()).runs.find(r=>r.request_id===pendingRequest &&
        !r.evaluation && r.config?.experiment?.id==='transport-interruption-v1');
      if (!match?.run_id) throw Error('creation_unconfirmed');
      runs.set(match.run_id,match.status);
    } catch { cleanup.unresolved_request_ids.push(pendingRequest); }
  }
  for (const [run_id,initial] of runs) {
    const result = {run_id,status:initial};
    cleanup.runs.push(result);
    if (terminal(initial)) continue;
    try {
      let run = await call('get_run',{run_id});
      if (['starting','running'].includes(run.status)) {
        run = await call('cancel_run',{run_id,control_epoch:run.control_epoch,request_id:randomUUID()});
      }
      result.status = run.status;
      // Stopping runs still occupy their integration's concurrency slot.
      while (result.status==='stopping') {
        await delay(200,undefined,{signal});
        result.status = (await call('get_run',{run_id})).status;
      }
    } catch (error) {
      result.error = signal.aborted ? 'cleanup_timeout' : error.code || 'cleanup_failed';
    }
    if (!terminal(result.status)) cleanup.unresolved_run_ids.push(run_id);
  }
  return cleanup;
}

async function demoComparison({endpoint,token,consoleBase,signal}) {
  const client = mcpClient(endpoint,token,signal);
  const capabilities = await client('get_capabilities',{scene_id:'industrial-park-v2'});
  if (!capabilities.experiments.some(e=>e.id==='transport-interruption-v1')) throw Error('transport_unavailable');
  const created = new Map(), completed = [];
  let pendingRequest;
  async function call(tool,args) {
    if (tool==='create_run') pendingRequest = args.request_id;
    return client(tool,args);
  }
  try {
    for (const controller of ['nearest','external']) {
      signal.throwIfAborted();
      const run = await runTransportExperiment(call,controller,r=>{
        created.set(r.run_id,r.status);
        pendingRequest = undefined;
        console.error(controller,consoleBase+'#run='+r.run_id);
      });
      created.set(run.run_id,run.status);
      completed.push(run);
    }
    return compareDemo(...completed,consoleBase);
  } catch (error) {
    // A definite server rejection did not create a run.
    if (error.code && error.code!=='outcome_unknown' && !signal.aborted) pendingRequest = undefined;
    error.cleanup = await cleanupDemo(endpoint,token,created,pendingRequest);
    throw error;
  }
}

module.exports = {demoComparison};
