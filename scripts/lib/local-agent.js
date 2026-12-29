'use strict';

// Keep a user's blocking adapter off the CLI event loop, so the time budget
// can still shut down the worker and its temporary World and Control.
const {workerData,parentPort} = require('node:worker_threads');
const {referenceAdapter,runWorker} = require('../leaderboard-worker');
const {mcpClient} = require('../run-transport-experiment');
const {file,endpoint,token,batchId,candidateId,usageDir} = workerData;

async function execute() {
  const adapter = file === undefined ? referenceAdapter : require(file);
  if (typeof adapter !== 'function') throw Error('adapter_must_export_function');
  const log = line => {
    const event = JSON.parse(line);
    if (workerData.quietProgress && event.run_id && event.remaining !== undefined) return;
    delete event.console_url;
    console.error(JSON.stringify(event));
  };
  return runWorker({call:mcpClient(endpoint,token),adapter,log,batchId,candidateId,usageDir});
}
execute().then(result=>parentPort.postMessage({result}),error=>{
  parentPort.postMessage({error:error.message,code:error.code,status:error.status});
});
