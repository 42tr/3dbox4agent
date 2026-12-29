'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const {createHash, randomUUID} = require('node:crypto');
const {startEvaluationServer} = require('./evaluation-server');
const {Worker} = require('node:worker_threads');
const {compareBoard} = require('../../packages/control/src/evaluation-report');

async function executeAgent(workerData,signal,env) {
  signal.throwIfAborted();
  const worker = new Worker(require.resolve('./local-agent'),{workerData,env});
  const aborted = ()=>void worker.terminate();
  signal.addEventListener('abort',aborted,{once:true});
  try {
    const message = await new Promise((resolve,reject)=>{
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',()=>reject(signal.aborted ? signal.reason : Error('agent_worker_exited')));
    });
    if (message.error) throw Object.assign(Error(message.error),{code:message.code,status:message.status});
    return message.result;
  } finally {
    signal.removeEventListener('abort',aborted);
    await worker.terminate();
  }
}

async function localComparison({baseline, candidate, suite, repetitions, manifest, out, signal}) {
  for (const [name,value] of Object.entries({baseline,candidate,manifest,suite,out})) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw Error('invalid_'+name);
  }
  if (!manifest && !['transport-interruption-v1','transport-interruption-v2'].includes(suite))
    throw Error('unsupported_comparison_suite');
  candidate ??= require.resolve('../../examples/evaluation/nearest');
  const driver = createHash('sha256');
  for (const module of ['../leaderboard-worker','./evaluation-usage','../../packages/control/src/transport-agent',
    '../../packages/control/src/mcp-client'])
    driver.update(await fs.readFile(require.resolve(module),{signal}));
  const driverSha = driver.digest('hex');
  const adapters = await Promise.all([baseline,candidate].map(async file => {
    const source = file === undefined ? require.resolve('../leaderboard-worker') : require.resolve(path.resolve(file));
    const sha = createHash('sha256').update(await fs.readFile(source,{signal})).digest('hex');
    return {file:file === undefined ? undefined : source,version:path.basename(source)+'-'+sha.slice(0,10),sha};
  }));
  const server = await startEvaluationServer({signal});
  const post = (route, body) => server.request(route,server.operator,body);
  try {
    if (manifest) {
      // A portable publication is data only. Re-validate locally and require the same evaluator digest.
      const {format,id,name,scene,digest} = JSON.parse(await fs.readFile(manifest,{encoding:'utf8',signal}));
      if (format!=='3dbox-transport-suite-v1' || typeof name!=='string' || !scene ||
          !/^[0-9a-f]{64}$/.test(digest) || id!=='transport-route-'+digest.slice(0,24))
        throw Error('invalid_evaluation_manifest');
      const saved = await post('/leaderboard/v1/suites',{name,scene});
      if (saved.id !== id || saved.digest !== digest) throw Error('suite_version_unavailable');
      suite = saved.id;
    }
    const user = await post('/runs/v1/integrations',{label:'Local regression'});
    const ids = [];
    for (const [i,entry] of adapters.entries()) {
      const c = await post('/leaderboard/v1/candidates',{integration_id:user.integration.id,
        agent_name:i ? 'Candidate' : 'Baseline',agent_version:entry.version,provider:'builtin',model:'none',
        model_version:'none',settings:{adapter_sha256:entry.sha,driver_sha256:driverSha}});
      ids.push(c.id);
    }
    const batch = await post('/leaderboard/v1/batches',{request_id:randomUUID(),suite_id:suite,
      name:'Local regression',candidate_ids:ids,repetitions});
    for (const [index,entry] of adapters.entries()) {
      await executeAgent({file:entry.file,endpoint:server.controlBase+'/mcp/control',token:user.token,
        candidateId:ids[index],batchId:batch.id,usageDir:path.join(server.dir,'usage')},signal);
    }
    const board = await server.request('/leaderboard/v1/batches/'+batch.id);
    const report = compareBoard(board,...ids);
    report.driver_sha256 = driverSha;
    report.baseline.adapter_sha256 = adapters[0].sha;
    report.candidate.adapter_sha256 = adapters[1].sha;
    await fs.mkdir(path.join(out,'replays'),{recursive:true});
    for (const pair of report.cases) for (const row of [pair.baseline,pair.candidate]) {
      if (!row?.replay.run) continue;
      signal.throwIfAborted();
      const relative = 'replays/'+row.run_id+'.json';
      const archive = await server.request('/runs/v1/runs/'+row.run_id+'/report');
      await fs.writeFile(path.join(out,relative),JSON.stringify(archive)+'\n',{mode:0o600,signal});
      // The loopback server is temporary. Link to portable archives, retaining exact event IDs.
      row.replay.run = relative;
      for (const key of ['fault','reassignment']) if (row.replay[key]) row.replay[key].href = null;
    }
    return report;
  } finally { await server.close(); }
}
module.exports = {localComparison,executeAgent};
