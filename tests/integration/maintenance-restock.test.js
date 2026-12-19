'use strict';
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createServer} = require('../../packages/world/server/world-server');
const {validateArchive} = require('../../packages/world/src/replay');

async function verify(physicsBackend, rules) {
  const dir = mkdtempSync(join(tmpdir(), '3dbox-restock-'));
  const server = createServer({journalDir:dir, replayJournal:true, physicsBackend,
    taskBackend:rules, communicationBackend:rules, navigationBackend:rules});
  try {
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    async function api(path, method, input, token, status=200) {
      const response = await fetch('http://127.0.0.1:'+server.address().port+path, {method,
        headers:{'content-type':'application/json', ...(token ? {authorization:'Bearer '+token} : {})},
        body:JSON.stringify(input)});
      const payload = await response.json();
      assert.equal(response.status,status,path+' '+(payload.error??''));
      return payload;
    }
    const sceneId = 'industrial-park-contention-v1';
    const source = await api('/sessions','POST',{sceneId},undefined,201);
    const parent = '/sessions/'+source.sessionId, journal = '/event-journals/'+source.sessionId;
    const postFork = (revision,token,status,intervention='restock_maintenance_kit') =>
      api(journal+'/fork','POST',{revision,intervention},token,status);
    assert.equal((await postFork(0,source.adminToken,409)).error,'maintenance_stockout_required');
    const ended = await api(parent+'/step','POST',{count:350},source.adminToken);
    assert(ended.maintenanceContention.stockExhausted);
    assert.equal((await postFork(ended.revision,undefined,401)).error,'unauthorized');
    assert.equal((await postFork(ended.revision,source.adminToken,400,'other')).error,'invalid_fork_intervention');
    const branch = await postFork(ended.revision,source.adminToken,201);
    assert.equal(branch.running,false);
    assert.equal(branch.revision,0);
    assert.equal(branch.world.tick,ended.world.tick);
    assert.deepEqual(branch.world.events.slice(0,-1),ended.world.events);
    assert.equal(branch.maintenanceContention.availableKits,1);
    const root = '/sessions/'+branch.sessionId, token = branch.adminToken;
    const scanAgent = ended.world.tasks.find(t=>t.id==='verify').assignee;
    await api(root+'/agents/'+scanAgent+'/actions','POST',
      {requestId:'scan-after-restock',type:'scan',targetTick:ended.world.tick+1,expiresTick:ended.world.tick+10},token);
    const result = await api(root+'/step','POST',{count:350},token);
    const receipt = result.maintenanceContention;
    assert.equal(result.world.failed,false);
    assert(result.world.done);
    assert.equal(result.world.actions.find(a=>a.requestId==='scan-after-restock').result.kind,'normal');
    assert.deepEqual(receipt.orders[0],ended.maintenanceContention.orders[0]);
    assert.deepEqual(receipt.orders.map(o=>o.status),['accepted','accepted']);
    assert.equal(receipt.replenishment.tick,120);
    assert.equal(receipt.orders[1].firstDispatchTick,receipt.replenishment.tick+1);
    assert.equal(receipt.orders[1].waitTicks,84);
    assert.equal(result.world.events.find(e=>e.kind==='task_assigned' && e.taskId==='deliver-aux').tick,
      receipt.orders[1].firstDispatchTick);
    assert.equal(receipt.consumedQuantity,2);
    assert.equal(receipt.availableKits,0);
    const config = {sceneId,seed:42,policy:'nearest'};
    validateArchive({format:'3dbox-prototype-v1',config,frames:[branch.world,result.world],maintenance_contention:receipt});
    const persisted = await api(journal+'/replay?after='+(ended.revision-1)+'&limit=1','GET',undefined,source.adminToken);
    assert.deepEqual(persisted.frames[0].world,ended.world);
    const child = await api('/event-journals/'+branch.sessionId+'/replay?after=-1&limit=4','GET',undefined,token);
    assert.deepEqual(child.frames[0].world,branch.world);
    assert.equal(child.frames.length,4);
    for(const frame of child.frames) assert.deepEqual(frame.world.events.slice(0,branch.world.events.length),branch.world.events);
    assert.equal(child.metadata.forkedFrom.revision,ended.revision);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  }
}
(async()=>{
  await verify('wasm','js');
  await verify('rust','rust');
  console.log('Authenticated stockout forks complete both orders and preserve source evidence on both backends.');
})().catch(error=>{console.error(error);process.exitCode=1});
