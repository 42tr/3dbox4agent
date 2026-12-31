'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {readFileSync,existsSync,writeFileSync,unlinkSync,utimesSync} = require('node:fs');
const {backendPath} = require('../../scripts/lib/backend');
const {spawn,execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {once} = require('node:events');
const {createServer} = require('node:http');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {worldRelay} = require('../fixtures/survey-relay');

async function mcpRetries(){
  const {mcpClient}=require('../../packages/control/src/mcp-client');
  const bodies=[],times=[];
  const gateway=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const text=Buffer.concat(chunks).toString();
    times.push(performance.now());
    bodies.push(text);
    if(bodies.length===1){
      res.writeHead(503,{'retry-after':'1'}).end('maintenance');
      return;
    }
    if(bodies.length>3){
      res.writeHead(403).end();
      return;
    }
    const limited=bodies.length===2;
    const structuredContent=limited?{code:'rate_limited',retryable:true,retry_after_ms:1000}:{tick:4};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({id:JSON.parse(text).id,jsonrpc:'2.0',result:{isError:limited,structuredContent}}));
  });
  gateway.listen(0,'127.0.0.1');
  await once(gateway,'listening');
  try{
    const call=mcpClient('http://127.0.0.1:'+gateway.address().port,'test',AbortSignal.timeout(10000));
    assert.equal((await call('advance',{request_id:randomUUID()})).tick,4);
    assert.equal(bodies.length,3);
    assert.equal(new Set(bodies).size,1,'keep the RPC ID, command ID and arguments');
    assert(times[1]-times[0]>=950&&times[2]-times[1]>=950);
    await assert.rejects(call('get_run',{}),{status:403});
    assert.equal(bodies.length,4,'never retry a permission error');
  }finally{gateway.close();gateway.closeAllConnections()}
}

(async()=>{
  await mcpRetries();
  const password=randomUUID();
  const server=await startEvaluationServer({password,worldRelay,deploymentGate:true});
  const origin=server.consoleBase;
  const control=join(server.dir,'control','control.sqlite3');
  const activity=file=>promisify(execFile)(backendPath(),['deployment-status',file]);
  async function probe(expected,external=origin){
    const data=expected==='store_unavailable'?'':(await activity(control)).stdout;
    const check=promisify(execFile)('python3',['scripts/check-agent-service.py','--local',origin,
      '--public',external,'--require-idle']);
    check.child.stdin.end(data);
    const {stdout,code}=await check.catch(error=>error);
    const report=JSON.parse(stdout);
    assert.equal(report.state,expected,stdout);
    assert.equal(code??0,expected==='healthy'?0:expected==='busy'?2:1);
    assert(!stdout.includes('instanceId'));
    return report;
  }
  try{
    await assert.rejects(activity(control+'.missing'));
    assert(!existsSync(control+'.missing'));
    await probe('store_unavailable');
    const gate=join(server.dir,'drain');
    assert.equal((await probe('healthy')).public.admission,'open');
    writeFileSync(gate,'');
    assert.equal((await probe('healthy')).local.admission,'drained');
    const denied=await fetch(origin+'/auth/login',{method:'POST',headers:{origin}});
    assert.equal(denied.status,503);
    assert.equal(denied.headers.get('Retry-After'),'3');
    assert.equal((await denied.json()).code,'deployment_draining');
    utimesSync(gate,1,1);
    assert.equal((await probe('healthy')).public.admission,'open');
    unlinkSync(gate);
    await probe('public_unavailable',server.controlBase);
    const other=createServer((req,res)=>{
      res.end(JSON.stringify({ok:true,runtime:{instanceId:'unrelated'},worldProcesses:{active:0}}));
    });
    other.listen(0,'127.0.0.1');
    await once(other,'listening');
    try{
      await probe('different_instances','http://127.0.0.1:'+other.address().port);
    }finally{other.close()}
    const login=await fetch(origin+'/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({username:'admin',password})});
    assert.equal(login.status,200);
    const cookie=login.headers.get('set-cookie').split(';')[0];
    for(const [bin,file,ext] of [
      [process.execPath,'packages/control/src/invitation-client.js','cjs'],
      ['python3','sdk/python/box_agent/invitation.py','py'],
    ]){
      const sdk=await fetch(origin+'/sdk/invitation.'+ext);
      assert.equal(sdk.status,200);
      assert.match(sdk.headers.get('content-disposition'),/^attachment/);
      assert.equal(await sdk.text(),readFileSync(file,'utf8'));
      const issued=await fetch(origin+'/console-api/runs/v1/invitations',{
        method:'POST',headers:{origin,cookie,'content-type':'application/json'},
        body:JSON.stringify({scene_id:'garden-maze-v1',seed:42,physics_mode:'kinematic',maze_mode:'explore'})
      });
      assert.equal(issued.status,200);
      const {code}=await issued.json();
      assert.equal((await probe('busy')).control.waiting_invitations,1);
      const request_id=randomUUID();
      const child=spawn(bin,[file],{stdio:['pipe','pipe','pipe'],timeout:25000});
      const exit=once(child,'exit');
      const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
      let errors='';
      child.stderr.on('data',d=>{errors+=d});
      async function send(body){
        child.stdin.write(JSON.stringify(body)+'\n');
        const {value,done}=await lines.next();
        assert(!done,'client unexpectedly stopped');
        assert(!value.includes(request_id)&&!value.includes(code)&&!value.includes('box_test_'),'credential in client output');
        return JSON.parse(value);
      }
      try{
        assert.equal((await send({origin:'http://example.invalid',code,request_id})).error,'invalid_origin');
        const grant=await send({origin,code,request_id});
        assert(grant.tools?.includes('box_step'));
        const counts=(await probe('busy')).control;
        assert(counts.active_runs>=1);
        assert.equal(counts.waiting_invitations,0);
        const {run_id,control_epoch}=grant.run;
        const get=(tool,input)=>send({tool,input});
        assert.equal((await get('get_run',{run_id:randomUUID()})).error,'wrong_run');
        assert.equal((await get('cancel_run',{})).error,'unknown_tool');
        writeFileSync(gate,'');
        const start=performance.now();
        const remove=setTimeout(()=>unlinkSync(gate),1200);
        const first=await get('observe',{agent_id:'rover-1',view:'agent'});
        clearTimeout(remove);
        assert(performance.now()-start>=2800,'honor Retry-After from the admission gate');
        assert.equal(first.observation.tick,0);
        // Lose the first committed tick. The client must retry the exact
        // action, including the automatically generated request ID.
        server.relay.loseResponse('/step');
        const advanced=await get('step',{agent_id:'rover-1',action:{type:'move',targetTick:1,
          expiresTick:20,direction:first.observation.moves[0]}});
        assert.equal(advanced.tick,1);
        assert(advanced.observation.pending_action);
        // A write accepted just before a deployment must finish before the
        // updater takes its final database snapshot, even after World commits.
        const pending=server.relay.holdResponse('/step');
        const advancing=get('advance',{max_ticks:4,until:['action_finished','failure']});
        let deadline;
        try{
          await Promise.race([pending.received,new Promise((_,reject)=>{
            deadline=setTimeout(()=>reject(Error('advance did not reach World')),5000);
          })]);
          writeFileSync(gate,'');
          const during=await probe('busy');
          assert.equal(during.local.admission,'busy');
          assert.equal(during.public.admission,'busy');
        }finally{
          clearTimeout(deadline);
          pending.release();
          if(existsSync(gate)) unlinkSync(gate);
        }
        const next=await advancing;
        assert.equal(next.tick,4);
        const current=await get('recover');
        assert.equal(current.run_id,run_id);
        assert.equal(current.budget.remaining_actions,1799);
        child.stdin.end();
        assert.equal((await exit)[0],0);
        assert.equal(errors,'');
        // Reattach after a client process exit with only the parent's private claim proof.
        const second=promisify(execFile)(bin,[file],{timeout:20000});
        second.child.stdin.end([JSON.stringify({origin,code,request_id}),'{"tool":"recover"}',''].join('\n'));
        const {stdout,stderr}=await second;
        assert(!stdout.includes(code)&&!stdout.includes(request_id)&&!stdout.includes('box_test_'));
        assert.equal(stderr,'');
        const [again,latest]=stdout.trim().split('\n').map(line=>JSON.parse(line));
        assert.equal(again.run.run_id,run_id);
        assert.equal(latest.tick,4);
        assert.equal(latest.budget.remaining_actions,1799);
        await server.request('/runs/v1/tools/box_cancel_run',server.operator,{run_id,control_epoch,request_id:randomUUID()});
        console.log(ext,'client download, scoped access, same-ID retries and recovery passed');
      }finally{child.kill()}
    }
  }finally{await server.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
