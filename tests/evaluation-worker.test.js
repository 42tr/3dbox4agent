'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {tmpdir} = require('node:os');
const {runWorker} = require('../scripts/leaderboard-worker');

async function fixture(t) {
  const usageDir = await fs.mkdtemp(path.join(tmpdir(),'evaluation-usage-'));
  t.after(()=>fs.rm(usageDir,{recursive:true,force:true}));
  const candidate = {id:'worker',provider:'builtin',model:'none'};
  const trial = {id:'trial',candidate_id:candidate.id,batch_id:'batch',attempt:0,status:'pending'};
  const reports = [];
  const call = async (tool,args)=>{
    if (tool==='list_evaluation_trials') {
      assert.deepEqual(args,{candidate_id:candidate.id,batch_id:trial.batch_id});
      return {candidates:[candidate],trials:[{...trial}]};
    }
    if (tool==='start_evaluation_trial') {
      assert.equal(trial.status,'pending');
      trial.run_id='run';
      trial.status='running';
      return {run_id:'run',status:'running'};
    }
    if (tool==='get_run') return {run_id:'run',status:trial.status};
    if (tool==='report_evaluation_usage') {
      reports.push(args);
      return {...args,cost_usd:args.cost_usd??null,source:'client_reported'};
    }
    assert.fail(tool);
  };
  const adapter = async ()=>{
    trial.status='completed';
    return {input_tokens:27,output_tokens:8,private:'never persist this'};
  };
  const worker = {call,candidateId:candidate.id,batchId:'batch',adapter,usageDir,log:()=>{}};
  const files = async ()=>(await fs.readdir(usageDir,{recursive:true})).filter(f=>f.endsWith('.json'));
  return {worker,call,trial,reports,files};
}

for (const interruption of ['get_run','report_evaluation_usage','lost_ack']) {
  test('restart recovers only counters after '+interruption+' without a second execution',async t=>{
    const {worker,call,reports,files}=await fixture(t);
    await assert.rejects(runWorker({...worker,call:async(tool,args)=>{
      if (tool===interruption) throw Error('disconnected');
      const response=await call(tool,args);
      if (interruption==='lost_ack' && tool==='report_evaluation_usage') throw Error('disconnected');
      return response;
    }}),/disconnected/);
    const queued=await files();
    assert.equal(queued.length,1);
    const file=path.join(worker.usageDir,queued[0]);
    assert.equal((await fs.stat(file)).mode&0o777,0o600);
    assert(!((await fs.readFile(file,'utf8')).includes('never persist')));
    assert.equal((await runWorker(worker)).executed,0);
    assert.equal((await runWorker(worker)).executed,0);
    assert.equal(reports.length,interruption==='lost_ack'?2:1);
    for (const report of reports) assert.deepEqual(report,{
      trial_id:'trial',attempt:0,run_id:'run',input_tokens:27,output_tokens:8,
    });
    assert.deepEqual(await files(),[]);
  });
}

test('a retry or replacement run cannot inherit an earlier attempt’s usage',async t=>{
  for (const fields of [{attempt:1},{run_id:'replacement'}]) {
    const {worker,call,trial,reports,files}=await fixture(t);
    await assert.rejects(runWorker({...worker,call:async(tool,args)=>{
      if (tool==='report_evaluation_usage') throw Error('offline');
      return call(tool,args);
    }}),/offline/);
    Object.assign(trial,fields);
    assert.equal((await runWorker(worker)).executed,0);
    assert.deepEqual(reports,[]);
    assert.deepEqual(await files(),[]);
    assert((await fs.readdir(worker.usageDir,{recursive:true})).some(f=>f.endsWith('.superseded')));
  }
});

test('a missing acknowledgement keeps the record, another batch never consumes it',async t=>{
  const {worker,call,trial,reports,files}=await fixture(t);
  await assert.rejects(runWorker({...worker,call:(tool,args)=>
    tool==='report_evaluation_usage'?{}:call(tool,args)}),/usage_not_acknowledged/);
  trial.batch_id='other';
  await runWorker({...worker,batchId:'other'});
  assert.deepEqual(reports,[]);
  assert.equal((await files()).length,1);
});

test('unfiltered worker follows cursors and resumes an older running trial before pending work',async t=>{
  const {worker}=await fixture(t);
  const order=[];
  const candidates=[{id:'worker'}], rows=['pending','running'].map((status,i)=>({
    id:'t'+i,batch_id:'b'+i,candidate_id:'worker',status,attempt:0,
  }));
  const call=async(tool,args)=>{
    if (tool==='list_evaluation_trials') {
      assert.equal(args.batch_id,undefined);
      if (!args.cursor) return {trials:[rows[0]],candidates,next_cursor:10};
      assert.equal(args.cursor,10);
      return {trials:[rows[1]],candidates,next_cursor:null};
    }
    if (tool==='start_evaluation_trial') {
      order.push(args.trial_id);
      return {run_id:args.trial_id,status:'running'};
    }
    if (tool==='get_run') return {status:'completed'};
    assert.fail(tool);
  };
  const adapter=async({trial})=>{trial.status='completed';};
  const result=await runWorker({...worker,batchId:undefined,call,adapter});
  assert.equal(result.executed,2);
  assert.deepEqual(order,['t1','t0']);
});

test('preflight reads every page without launching, invoking the adapter or flushing usage',async t=>{
  const {checkWorker}=require('../scripts/leaderboard-worker');
  const {worker,trial,files}=await fixture(t);
  const adapter=async()=>assert.fail('must not run adapter');
  adapter.supportedProtocols=['survey-evaluation-v1'];
  const calls=[];
  const call=async (tool,args)=>{
    assert.equal(tool,'list_evaluation_trials');
    calls.push(args.cursor);
    return {candidates:[{id:'worker'}],next_cursor:args.cursor?null:4,
      trials:[{...trial,status:args.cursor?'running':'pending',protocol:'survey-evaluation-v1'}]};
  };
  assert.deepEqual(await checkWorker({...worker,adapter,call}),{pending:1,running:1,other:0});
  assert.deepEqual(calls,[undefined,4]);
  assert.deepEqual(await files(),[]);
  await assert.rejects(checkWorker({...worker,call}),{code:'protocol'});
  await assert.rejects(checkWorker({...worker,call:async()=>({candidates:[],trials:[]})}),{code:'candidate'});
  await assert.rejects(checkWorker({...worker,call:async()=>({candidates:[{id:'worker'}],trials:[]})}),{code:'batch'});
});
