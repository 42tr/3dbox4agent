'use strict';
const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createServer}=require('../server/world-server'),Replay=require('../src/replay'),Trace=require('../src/policy-trace');
const {describeRun}=require('./policy-run-support');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-asynch-'));
 const pidFile=path.join(dir,'policy.pid');
 // Only the last case needs a startup barrier. Its 30 ticks would otherwise
 // expire in 300 ms, potentially before the coordinator even starts Python.
 let waitingForPid=false;
 const server=createServer({canTick:()=>!waitingForPid||fs.existsSync(pidFile)});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`;
 async function run(policy,args=[]){const child=spawn('python3',['sdk/python/policy_experiment.py','--url',url,'--policy',policy,'--archive','--timeout','20',...args],{env:{...process.env,BOX_TOKEN:'sentinel-token',BOX_COORDINATOR_TOKEN:'sentinel-coordinator'},stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',resolve)});if(!out)throw Error(err);assert(!out.includes('sentinel-token')&&!out.includes('sentinel-coordinator'));return {code,report:JSON.parse(out),err}}
 try{
  // Leave the short decision window to the deliberate stale-observation case.
  const live=['--policy-protocol','2','--link-profile','long'];
  const fast=await run('sdk/python/example_policy.py',[...live,'--speed','2','--trace-decisions']);
  assert.equal(fast.code,0,describeRun(fast.report));
  let r=fast.report;assert.equal(r.status,'completed');assert(r.decisionSummary.accepted>=6);assert(r.metrics.ticks>0);assert.equal(r.config.executionMode,'auto');assert.equal(r.config.policyProtocol,2);assert.equal(r.proposalSummary.submitted,0);assert(Replay.unwrapArchive(r).multiprocess);assert.equal(r.config.traceDecisions,true);assert.equal(r.policyTraceTruncated,false);assert(r.policyTrace.some(x=>x.kind==='start'&&x.observation.version===2));assert(r.policyTrace.some(x=>x.kind==='result'&&x.choice&&x.elapsedMs>=0));assert(r.policyTrace.some(x=>x.kind==='submission'&&r.decisions.some(d=>d.requestId===x.requestId)));assert(Trace.build(r).calls.some(x=>x.worldResult?.status==='accepted'));const indexed=Trace.build(r).calls;assert(indexed.every(x=>Number.isSafeInteger(x.worldRevision)));assert(indexed.some(x=>Trace.locate(x,r.archive.frames,r.archive.coverage).mode==='revision'&&Trace.locate(x,r.archive.frames,r.archive.coverage).index>=0));assert(indexed.every(x=>!('worldRevision' in x.observation)));assert(!JSON.stringify(r.processLogs).includes('TRACE '));const traceFile=path.join(dir,'real-trace.json');fs.writeFileSync(traceFile,JSON.stringify(r));const rerun=spawnSync('python3',['sdk/python/policy_rerun.py',traceFile,'--policy','sdk/python/example_policy.py','--max-calls','30'],{encoding:'utf8'});assert.equal(rerun.status,0,rerun.stderr);const repeated=JSON.parse(rerun.stdout);assert(repeated.summary.match>0);assert.equal(repeated.summary.different,0);
  assert.equal(r.decisionSummary.submitted,r.decisions.length);assert.equal(r.decisionSummary.stale,r.decisions.filter(d=>d.reason==='stale_observation').length);
  const liveEvidence=await run('sdk/python/evidence_policy.py',[...live,'--speed','1','--scout','--outage','first-report']);
  assert.equal(liveEvidence.code,0,describeRun(liveEvidence.report));
  r=liveEvidence.report;assert.equal(r.agentProcesses,1);assert(r.evidenceSummary.delivered>0);assert(r.evidenceSummary.linkedTasksCompleted>0);assert(r.outageInjected&&r.outageObserved);assert(r.evidenceSummary.interrupted>0);const firstReport=r.evidenceReports.find(x=>x.requestId==='patrol-report-1');assert.equal(firstReport.reason,'interrupted');assert(r.evidenceReports.some(x=>x.status==='delivered'&&x.scanRequestId===firstReport.scanRequestId&&x.requestId!==firstReport.requestId));
  const linked=r.proposals.find(p=>p.status==='accepted'&&p.evidenceId);assert(linked);const evidence=r.evidenceReports.find(e=>e.id===linked.evidenceId&&e.status==='delivered');assert(evidence);assert.deepEqual(linked.task.target,evidence.result.position);assert(!r.decisions.some(d=>d.agentId===evidence.agentId&&(d.submittedTick??d.appliedTick)<evidence.appliedTick));assert(r.events.some(e=>e.kind==='task_completed'&&e.taskId===linked.task.id));assert(Replay.unwrapArchive(r).multiprocess);
  const noProposal=await run('sdk/python/example_policy.py',[...live,'--speed','2','--scout']);assert.equal(noProposal.code,1,noProposal.err);assert.equal(noProposal.report.status,'failed');assert.equal(noProposal.report.reason,'evidence_task_incomplete',describeRun(noProposal.report));assert.equal(noProposal.report.config.traceDecisions,false);assert(!('policyTrace' in noProposal.report));assert.equal(noProposal.report.evidenceSummary.linkedTasksCompleted,0);
  const slow=path.join(dir,'slow.py');fs.writeFileSync(slow,"import json,sys,time\no=json.load(sys.stdin); time.sleep(.4); t=o['tasks'][0]; json.dump({'taskId':t['id'],'agentId':t['candidates'][0]['id']},sys.stdout)\n");
  const delayed=await run(slow,['--speed','5','--max-ticks','180','--trace-decisions']);assert.equal(delayed.code,1,delayed.err);r=delayed.report;assert.equal(r.status,'timeout');assert.equal(r.reason,'tick_limit');assert(r.decisionSummary.stale>0);assert(r.policyTrace.some(x=>x.kind==='result'&&x.elapsedMs>=400));assert(r.policyTrace.some(x=>x.kind==='submission'&&x.reason==='stale_observation'));assert(Trace.build(r).calls.some(x=>x.worldResult?.reason==='stale_observation'));assert(r.decisionSummary.maxSubmissionAgeTicks>5);assert.equal(r.decisionSummary.accepted,0);assert(Replay.unwrapArchive(r).multiprocess);
  const broken=path.join(dir,'broken.py');fs.writeFileSync(broken,"raise Exception('private-policy-stderr')\n");const stoppedErrors=await run(broken,['--max-policy-errors','2']);assert.equal(stoppedErrors.code,1,stoppedErrors.err);assert.equal(stoppedErrors.report.reason,'policy_error_limit');assert.deepEqual(stoppedErrors.report.policySummary,{calls:2,errors:2,waits:0});assert(!JSON.stringify(stoppedErrors.report).includes('private-policy-stderr'));
  const waits=path.join(dir,'waits.py');fs.writeFileSync(waits,"print('null')\n");const stoppedCalls=await run(waits,['--max-policy-calls','2']);assert.equal(stoppedCalls.code,1,stoppedCalls.err);assert.equal(stoppedCalls.report.reason,'policy_call_limit');assert.deepEqual(stoppedCalls.report.policySummary,{calls:2,errors:0,waits:2});
  const hanging=path.join(dir,'hanging.py');
  fs.writeFileSync(hanging,`import os, time
pid_file = ${JSON.stringify(pidFile)}
with open(pid_file + '.tmp', 'w') as out:
    out.write(str(os.getpid()))
os.replace(pid_file + '.tmp', pid_file)
time.sleep(10)
`);
  waitingForPid=true;
  const stopped=await run(hanging,['--speed','5','--max-ticks','30','--trace-decisions']);
  const details=describeRun(stopped.report);
  assert.equal(stopped.code,1,details);
  assert.equal(stopped.report.status,'timeout',details);
  assert.equal(stopped.report.reason,'tick_limit',details);
  assert(fs.existsSync(pidFile),details);
  assert.deepEqual(stopped.report.policyTraceIncompleteCalls,[1],details);
  assert.equal(stopped.report.policyTrace[0].observation.tick,0,details);
  const pid=Number(fs.readFileSync(pidFile,'utf8'));
  assert(Number.isSafeInteger(pid)&&pid>0);
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  console.log('real-time policy experiment and replay integration passed');
 }finally{server.close();fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
