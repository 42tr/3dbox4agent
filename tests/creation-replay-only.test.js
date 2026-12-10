'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createRegistry}=require('../packages/world/server/creation-registry');
const {createServer}=require('../packages/world/server/world-server');
const {createSupervisor}=require('../packages/world/server/world-supervisor');
test('receipt-only retries never invoke creation after registry loss',async()=>{
 const input={creationKey:'a'.repeat(64)};let created=0;
 const registry=createRegistry(),create=async()=>({sessionId:'original',n:++created});
 const original=await registry.run(input,create);
 assert.deepEqual(await registry.run(input,create,{replayOnly:true}),original);
 await assert.rejects(createRegistry().run(input,create,{replayOnly:true}),{message:'creation_receipt_unavailable',status:409});
 assert.equal(created,1);
});
for(const supervised of [false,true])test(`${supervised?'supervisor':'direct'} restart fences ambiguous creation retries`,async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'creation-fence-'));
 const options={catalogPath:path.join(dir,'catalog.sqlite3'),journalDir:path.join(dir,'journals')};
 let server,base;
 const start=async()=>{server=supervised?createSupervisor({worldOptions:options}):createServer(options);await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;};
 const stop=async()=>{await new Promise(r=>server.close(r));server=null;};
 const input={creationKey:'b'.repeat(64),creationExpiresAt:Date.now()+600000,seed:42};
 const create=async(replayOnly)=>{const r=await fetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json',...(replayOnly?{'x-3dbox-creation-replay-only':'1'}:{})},body:JSON.stringify(input)});return {status:r.status,value:await r.json()};};
 try{
  await start();const first=await create(false);assert.equal(first.status,201);
  const replay=await create(true);assert.equal(replay.status,201);assert.equal(replay.value.sessionId,first.value.sessionId);assert.equal(replay.value.adminToken,first.value.adminToken);
  await stop();await start();
  const lost=await create(true);assert.equal(lost.status,409);assert.equal(lost.value.error,'creation_receipt_unavailable');
  const gone=await fetch(base+'/sessions/'+first.value.sessionId,{headers:{authorization:'Bearer '+first.value.adminToken}});assert.equal(gone.status,404);
  if(supervised)assert.equal(server.inspectWorkers().length,0);
 }finally{if(server)await stop();fs.rmSync(dir,{recursive:true,force:true});}
});
