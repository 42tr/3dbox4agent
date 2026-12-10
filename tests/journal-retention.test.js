'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const Journal=require('../packages/world/server/event-journal');
test('retention removes all expired segments, retains active/recent journals and cleans orphan segments',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'journal-retention-'));
 const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333','44444444-4444-4444-8444-444444444444'];
 const add=(id,suffix='',old=true)=>{const file=path.join(dir,id+'.jsonl'+suffix);fs.writeFileSync(file,'test');if(old)fs.utimesSync(file,new Date(0),new Date(0));return file;};
 try{
  const expired=[add(ids[0]),add(ids[0],'.00000001')],active=[add(ids[1]),add(ids[1],'.00000001')],recent=[add(ids[2]),add(ids[2],'.00000001',false)],orphan=add(ids[3],'.00000001');
  Journal.sweep(dir,Date.now()-10000,new Set([ids[1]]));
  for(const file of [...expired,orphan])assert.equal(fs.existsSync(file),false);
  for(const file of [...active,...recent])assert.equal(fs.existsSync(file),true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
