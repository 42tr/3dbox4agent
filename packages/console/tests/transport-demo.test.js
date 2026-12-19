'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {setTimeout:delay} = require('node:timers/promises');
const {once} = require('node:events');
const {createTransportDemo} = require('../server/transport-demo');

async function listen(t,handler) {
  const service = http.createServer(handler);
  service.listen(0,'127.0.0.1');
  await once(service,'listening');
  t.after(()=>new Promise(resolve=>{service.closeAllConnections();service.close(resolve);}));
  return 'http://127.0.0.1:'+service.address().port;
}
test('demo distinguishes unhealthy World, permission errors and worker capacity, revoking on errors',async t=>{
  let mode, revoked=0, enrolled=0;
  const upstream = await listen(t,(req,res)=>{
    const send = (code,data)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(data));};
    if (req.url==='/mcp/control') {
      assert.equal(req.headers.authorization,'Bearer temporary-agent');
      return send(200,{result:{isError:true,structuredContent:{code:'world_worker_limit'}}});
    }
    assert.equal(req.headers.authorization,'Bearer operator-only');
    if (req.url==='/world/health') return send(200,{ok:mode!=='unhealthy'});
    if (req.method==='DELETE') {
      assert.equal(req.url,'/runs/v1/integrations/temp');
      revoked++;
      return send(mode==='cleanup'?503:200,{});
    }
    if (mode==='denied') return send(403,{error:'operator-only'});
    enrolled++;
    return send(200,{integration:{id:'temp'},token:'temporary-agent'});
  });
  const url = await listen(t,createTransportDemo(upstream,'operator-only'));
  for (const [scenario,code] of [['unhealthy','service_unavailable'],['denied','permission_denied'],
    ['full','session_limit'],['cleanup','session_limit']]) {
    mode=scenario;
    const started = await fetch(url,{method:'POST'});
    assert.equal(started.status,202);
    assert.equal((await started.json()).status,'running');
    let job;
    for(let retry=0;retry<100;retry++){
      job=await (await fetch(url)).json();
      if (job.status!=='running') break;
      await delay(10);
    }
    assert.equal(job.status,'failed');
    assert.equal(job.error,code);
    assert.equal(!!job.cleanup_warning,scenario==='cleanup');
    assert.doesNotMatch(JSON.stringify(job),/operator-only|temporary-agent/);
  }
  assert.equal(enrolled,2);
  assert.equal(revoked,2);
});
