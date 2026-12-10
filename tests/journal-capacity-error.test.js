'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const Journal=require('../packages/world/server/event-journal');
const {createServer}=require('../packages/world/server/world-server');
for(const [code,status] of [['journal_storage_full',507],['journal_record_too_large',413],['journal_io_error',503]])test(`HTTP journal failure preserves ${code} cause`,async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'journal-cause-'));
 const journalApi={...Journal,create(...args){const journal=Journal.create(...args);return {...journal,append(){throw Object.assign(Error(code),{code,status});}};}};
 const server=createServer({journalDir:dir,catalogPath:path.join(dir,'catalog.sqlite3'),journalApi});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 try{
  const created=await fetch(base+'/sessions',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>r.json());
  const step=()=>fetch(base+'/sessions/'+created.sessionId+'/step',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+created.adminToken},body:'{"count":1}'});
  for(let attempt=0;attempt<2;attempt++){const response=await step();assert.equal(response.status,503);assert.deepEqual(await response.json(),{error:'journal_write_failed',journalFailure:{code,status}});}
  const state=await fetch(base+'/sessions/'+created.sessionId,{headers:{authorization:'Bearer '+created.adminToken}}).then(r=>r.json());assert.equal(state.running,false);assert.equal(state.journal.healthy,false);
 }finally{await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});}
});
