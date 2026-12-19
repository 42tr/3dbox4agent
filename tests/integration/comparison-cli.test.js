'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {tmpdir} = require('node:os');
const {evaluate} = require('../../scripts/evaluate-drone');
const {createTrainingService} = require('../../packages/world/server/drone-training-service');
const {unwrapArchive,locateEvent} = require('../../packages/world/src/replay');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');

async function command(out,args,expected,env={}) {
  const child = spawn(process.execPath,['scripts/evaluate-comparison.js',...args,'--out',out],{
    stdio:['ignore','pipe','pipe'],env:{...process.env,...env},timeout:240000,
  });
  let logs='';
  child.stdout.on('data',v=>logs+=v);
  child.stderr.on('data',v=>logs+=v);
  const [code] = await once(child,'close');
  assert.equal(code,expected,logs);
  const report = JSON.parse(await fs.readFile(path.join(out,'comparison.json'),'utf8'));
  assert.equal(report.format,'3dbox-comparison-v1');
  assert.equal(report.exit_code,expected);
  assert((await fs.readFile(path.join(out,'comparison.md'),'utf8')).length>10);
  return report;
}

async function demoTimeout(dir) {
  const stack=await startEvaluationServer();
  let stalled=false;
  const proxy=http.createServer(async(req,res)=>{
    // Hang the first advance after creation, leaving a real, active Control run.
    if (req.headers['mcp-name']==='box_advance') { stalled=true; req.resume(); return; }
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const headers={...req.headers};
    delete headers.host;
    delete headers.connection;
    const response=await fetch(stack.controlBase+req.url,{method:req.method,headers,
      body:req.method==='POST'?Buffer.concat(chunks):undefined});
    res.writeHead(response.status,{'content-type':response.headers.get('content-type')});
    res.end(await response.text());
  });
  try {
    const auth=await stack.request('/runs/v1/integrations',stack.operator,{label:'CLI retry',max_concurrency:1});
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
    const env={BOX_CONTROL_TOKEN:auth.token,BOX_MCP_URL:'http://127.0.0.1:'+proxy.address().port+'/mcp/control'};
    const timed=await command(path.join(dir,'demo-timeout'),['--demo','--timeout','5'],2,env);
    assert(stalled);
    assert.equal(timed.error,'comparison_timeout');
    assert.deepEqual(timed.cleanup.unresolved_run_ids,[]);
    assert.deepEqual(timed.cleanup.runs.map(r=>r.status),['cancelled']);
    assert.equal((await stack.request('/runs/v1/runs/'+timed.cleanup.runs[0].run_id)).status,'cancelled');
    const retry=await command(path.join(dir,'demo-retry'),['--demo'],0,
      {...env,BOX_MCP_URL:stack.controlBase+'/mcp/control'});
    assert.equal(retry.summary.incomplete,0);
    assert(!JSON.stringify(timed).includes(auth.token));
    console.log('Timed-out demo freed the single available slot before retry');
  } finally {
    proxy.closeAllConnections();
    await new Promise(resolve=>proxy.close(resolve));
    await stack.close();
  }
}

(async()=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'comparison-cli-'));
  const root=process.env.BOX_COMPARISON_OUTPUT || dir;
  try {
    await demoTimeout(dir);
    const stalled = path.join(dir,'stalled.js');
    await fs.writeFile(stalled,'module.exports = () => new Promise(() => { setInterval(()=>{},1000) });');
    const timed = await command(path.join(dir,'timeout'),
      ['--local','--baseline',stalled,'--timeout','3'],2);
    assert.equal(timed.error,'comparison_timeout');
    const invalid = path.join(dir,'invalid.json');
    await fs.writeFile(invalid,JSON.stringify({name:'unversioned',scene:{}}));
    const rejected = await command(path.join(dir,'bad-manifest'),['--local','--manifest',invalid],2);
    assert.equal(rejected.error,'invalid_evaluation_manifest');
    console.log('Unresponsive adapter and invalid publication rejected with exit=2');
    for (const [name,agent,code] of [['pass','nearest',0],['regression','delayed',1]]) {
      const out=path.join(root,name);
      const r=await command(out,['--local','--suite','transport-interruption-v1','--gate',
        '--candidate','examples/evaluation/'+agent+'.js'],code);
      assert.equal(r.status,name);
      assert.match(r.driver_sha256,/^[a-f0-9]{64}$/);
      assert.notEqual(r.baseline.adapter_sha256,r.candidate.adapter_sha256);
      const pair=r.cases[0];
      assert.equal(pair.deltas.reassignment_delay,code?7:0);
      assert.equal(pair.deltas.total_ticks,code?7:0);
      for (const row of [pair.baseline,pair.candidate]) {
        const {archive}=unwrapArchive(JSON.parse(await fs.readFile(path.join(out,row.replay.run),'utf8')));
        for (const mark of [row.replay.fault,row.replay.reassignment]) {
          const index=archive.events.findIndex(e=>e.seq===mark.seq);
          assert.equal(archive.frames[locateEvent(archive.frames,index).index].tick,mark.tick);
        }
        assert(!JSON.stringify(archive).includes('adminToken'));
      }
      console.log(name+' exit='+code+' with two portable replays');
    }
    const service=createTrainingService({courseDataDir:path.join(dir,'courses'),operatorToken:'test-private'});
    const server=http.createServer(async(req,res)=>{
      if (await service.handle(req,res,new URL(req.url,'http://localhost'))) return;
      res.writeHead(503);res.end();
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    try {
      const url='http://127.0.0.1:'+server.address().port;
      const failed=await command(path.join(root,'unavailable'),['--batch',randomUUID(),'--baseline','a','--candidate','b','--gate'],
        2,{BOX_CONTROL_URL:url});
      assert.equal(failed.status,'error');
      assert.equal(failed.error,'control_http_503');
      console.log('Control HTTP 503 exit=2');
      const paths=[];
      for(const seed of [42,42]) {
        const r=await evaluate({baseUrl:url,courses:[{presetId:'hall-basic-v1'}],seeds:[seed],stepTicks:8});
        assert.deepEqual(r.plan,{courseCount:1,seeds:[seed],repeats:1});
        assert.equal(r.summary.completionRate,1,JSON.stringify(r.results));
        const file=path.join(dir,'flight-'+paths.length+'.json');
        paths.push(file);
        await fs.writeFile(file,JSON.stringify(r));
      }
      const flights=await command(path.join(root,'flight'),['--flights','--baseline',paths[0],'--candidate',paths[1],'--gate'],0);
      assert.deepEqual(flights.cases[0].deltas,{misses:0,collisions:0,seconds:0});
      assert(flights.cases[0].baseline.drone.radius>0);
      assert.equal(flights.courses[flights.cases[0].baseline.course_hash].sequence.length,3);
      for (const file of paths) {
        const source=JSON.parse(await fs.readFile(file,'utf8'));
        source.results=[];
        await fs.writeFile(file,JSON.stringify(source));
      }
      const missing=await command(path.join(dir,'missing-flights'),['--flights','--baseline',paths[0],'--candidate',paths[1],'--gate'],2);
      assert(missing.cases[0].issues.includes('missing_trial'));
      console.log('Flight pair: same course, engine, body and physics, zero delta');
    } finally {
      service.close();
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exitCode=1});
