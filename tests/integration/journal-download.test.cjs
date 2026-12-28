'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');

(async()=>{
 const server=await startEvaluationServer();
 try{
  const base=server.world.base;
  const create=await fetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({seed:42,sceneId:'industrial-park-v2',dispatchMode:'external'})});
  assert.equal(create.status,201);
  const {sessionId,adminToken}=await create.json();
  const headers={authorization:'Bearer '+adminToken,'content-type':'application/json'};
  const root=base+'/sessions/'+sessionId,journal=base+'/event-journals/'+sessionId+'/replay?';
  async function step(count){
   const r=await fetch(root+'/step',{method:'POST',headers,body:JSON.stringify({count}),signal:AbortSignal.timeout(60000)});
   assert.equal(r.status,200);
   return (await r.json()).revision;
  }
  async function read(query,expected=200){
   const r=await fetch(journal+query,{headers,signal:AbortSignal.timeout(60000)});
   assert.equal(r.status,expected,query);
   if(!r.ok||!query.includes('archive=1'))return r.json();
   assert.match(r.headers.get('content-type'),/^application\/x-ndjson/);
   assert.equal(r.headers.get('cache-control'),'no-store');
   const data=await r.text();
   assert(data.endsWith('\n'));
   const frames=data.trimEnd().split('\n').map(line=>JSON.parse(line));
   const meta=frames.pop();
   assert.equal(meta.type,'end');
   assert.equal(meta.sessionId,sessionId);
   assert.equal(meta.frameCount,meta.through+1);
   assert.equal(meta.frameCount,frames.length);
   assert(frames.every((v,i)=>v.revision===i));
   return {meta,frames};
  }
  assert.equal((await fetch(journal+'archive=1')).status,401);
  await read('archive=1&limit=1',400);
  await read('archive=1&after=0',400);
  await read('archive=1&through=1',400);
  const through=await step(130);
  assert.equal(through,130);
  const full=await read('archive=1&through=130&camera=0');
  assert.equal(full.meta.active,true);
  assert.equal(full.meta.healthy,true);
  assert.equal(full.meta.closed,false);
  const paged=[];
  while(paged.length<=through){
   const page=await read('after='+(paged.length-1)+'&limit=25&camera=0&through=130');
   assert(page.frames.length);
   paged.push(...page.frames);
  }
  assert.deepEqual(full.frames,paged);
  await step(2);
  const fixed=await read('archive=1&through=5');
  assert.equal(fixed.meta.lastRecordedRevision,132);
  assert.deepEqual(fixed.frames,(await read('through=5')).frames);
  assert(fixed.frames[0].cameraFrames);
  assert.equal((await fetch(root,{method:'DELETE',headers})).ok,true);
  const closed=await read('archive=1&camera=0');
  assert.equal(closed.meta.closed,true);
  assert.equal(closed.meta.active,false);
  assert.equal(closed.frames.length,133);
  // A damaged tail must fail before the first frame can be published, even
  // for an archive requesting only the prefix before that tail.
  const file=path.join(server.dir,'journal',sessionId+'.jsonl');
  const data=fs.readFileSync(file,'utf8');
  const records=data.trimEnd().split('\n');
  assert.equal(records.length,135);
  records[110]=records[110].replace('"revision":109','"revision":108');
  assert.notEqual(records[110],data.split('\n')[110]);
  fs.writeFileSync(file,records.join('\n')+'\n');
  assert.equal((await read('archive=1&through=5',500)).error,'journal_corrupt');
  assert.equal((await read('archive=1',500)).error,'journal_corrupt');
  fs.writeFileSync(file,data.slice(0,data.lastIndexOf('\n',data.length-2)+1)+'{"torn"');
  const partial=await read('archive=1&camera=0');
  assert.equal(partial.meta.partialTail,true);
  assert.equal(partial.meta.closed,false);
  assert.deepEqual(partial.frames,closed.frames);
  console.log('Journal archive: one verified scan, cameras, fixed boundary, paged parity and damaged tail rejection passed.');
 }finally{await server.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
