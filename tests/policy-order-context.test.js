'use strict';
const assert=require('node:assert/strict'),{spawn}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {createSupervisor}=require('../server/world-supervisor'),Report=require('../src/policy-report'),Replay=require('../src/replay');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-policy-order-')),files=path.join(dir,'runs');
 const server=createSupervisor({worldOptions:{
  catalogPath:path.join(dir,'catalog.sqlite3'),trainingDataDir:path.join(dir,'training'),
  physicsBackend:'rust',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust',
 }});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  const args=['sdk/python/policy_compare.py','--url',`http://127.0.0.1:${server.address().port}`,'--candidate','sdk/python/matching_policy.py','--count','2','--speed','5','--physics','rapier','--protocol','2','--fault-tick','3','--require-recording-context','--archive-seed','42','--trace-archive-decisions','--archive-dir',files,'--trace-all-decisions'];
  const child=spawn('python3',args,{env:{...process.env,BOX_TOKEN:'secret-order-test'}});let output='',err='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',v=>output+=v);child.stderr.on('data',v=>err+=v);assert.equal(await new Promise((r,j)=>{child.once('error',j);child.once('close',r)}),0,err);
  assert.deepEqual(err.match(/seed \d+: (baseline|candidate)/g),['seed 42: baseline','seed 42: candidate','seed 43: candidate','seed 43: baseline']);
  const report=JSON.parse(output);Report.summarize(report);assert.deepEqual(Report.orderDetails(report),{mode:'alternating',baselineFirst:1,candidateFirst:1});
  const sessions=new Set(),instances=new Set();for(const pair of report.pairs)for(const name of ['baseline','candidate']){const run=pair[name];assert.equal(run.recordingContext.sessionId,run.sourceSessionId);assert.equal(run.recordingContext.runtime.physicsBackend,'rust');sessions.add(run.sourceSessionId);instances.add(run.recordingContext.runtime.instanceId);if(run.archive){const saved=Report.extractRun(report,pair.seed,name);Replay.unwrapArchive(saved);assert.deepEqual(saved.recordingContext,saved.archive.recordingContext)}}assert.equal(sessions.size,4);assert.equal(instances.size,4);assert(!output.includes('secret-order-test'));assert(!output.includes('adminToken'));
  const reordered=structuredClone(report);reordered.pairs[1].executionOrder=['baseline','candidate'];assert.throws(()=>Report.summarize(reordered),/顺序/);
  const legacy=structuredClone(report);delete legacy.config.executionOrder;for(const p of legacy.pairs)delete p.executionOrder;assert.equal(Report.orderDetails(legacy).mode,null);Report.summarize(legacy);
  const missing=structuredClone(report);delete missing.pairs[0].baseline.recordingContext;assert.throws(()=>Report.summarize(missing),/会话环境/);
  const duplicate=structuredClone(report);duplicate.pairs[0].candidate.recordingContext=duplicate.pairs[0].baseline.recordingContext;duplicate.pairs[0].candidate.sourceSessionId=duplicate.pairs[0].baseline.sourceSessionId;assert.throws(()=>Report.summarize(duplicate),/复用/);
  const mismatch=structuredClone(report);mismatch.pairs[0].baseline.archive.recordingContext.runtime.instanceId='ffffffff-ffff-4fff-8fff-ffffffffffff';assert.throws(()=>Report.extractRun(mismatch,42,'baseline'),/来源/);assert.throws(()=>Replay.unwrapArchive(mismatch.pairs[0].baseline));
  const wrongBackend=structuredClone(report);wrongBackend.serverRuntime.navigationBackend='js';assert.throws(()=>Report.summarize(wrongBackend),/配置不一致/);
  assert.equal(fs.readdirSync(files).length,4);for(const pair of report.pairs)for(const name of ['baseline','candidate']){const run=pair[name],ref=run.externalRun,bytes=fs.readFileSync(path.join(files,ref.file));assert.equal(bytes.length,ref.bytes);assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),ref.sha256);const full=JSON.parse(bytes);Replay.unwrapArchive(full);assert(full.policyTrace.length);assert(full.config.traceDecisions);assert.deepEqual(full.recordingContext,run.recordingContext);assert.equal(!!run.archive,pair.seed===42);if(process.platform!=='win32')assert.equal(fs.statSync(path.join(files,ref.file)).mode&0o777,0o600)}
  const compact=structuredClone(report);for(const p of compact.pairs)for(const name of ['baseline','candidate'])for(const key of ['archive','policyTrace','processLogs'])delete p[name][key];Report.summarize(compact);for(const p of compact.pairs)for(const name of ['baseline','candidate']){const full=JSON.parse(fs.readFileSync(path.join(files,p[name].externalRun.file)));const restored=Report.hydrateRun(compact,p.seed,name,full);Replay.unwrapArchive(restored);assert(restored.policyTrace.length);const forged=structuredClone(full);forged.reason='changed summary';assert.throws(()=>Report.hydrateRun(compact,p.seed,name,forged),/不一致/)}
  const forgedFile=structuredClone(report);forgedFile.pairs[0].candidate.externalRun.file='../private';assert.throws(()=>Report.summarize(forgedFile),/外部运行/);
  console.log('counterbalanced real policy order, four isolated world contexts, archived provenance, legacy metadata and tamper rejection passed');
 }finally{await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
})().catch(error=>{console.error(error);process.exitCode=1});
