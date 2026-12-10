'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),Journal=require('../server/event-journal');

function testSegments(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'3dbox-journal-segments-')),token='a'.repeat(64);
 const file=id=>path.join(dir,id+'.jsonl');
 const segments=id=>fs.readdirSync(dir).filter(name=>name.startsWith(id+'.jsonl.')).sort().map(name=>path.join(dir,name));
 try{
  // A production-size rollover must remain readable beyond the former total cap.
  const largeId=crypto.randomUUID(),large=Journal.create(dir,largeId,token,{});
  const data='x'.repeat(8*1024*1024);
  for(let seq=1;seq<=8;seq++)large.append(seq,[{seq,data}]);
  large.append(9,[{seq:9}]);large.close(9,'deleted');
  const [second]=segments(largeId);assert.equal(segments(largeId).length,1);
  assert(fs.statSync(file(largeId)).size+fs.statSync(second).size>Journal.MAX_BYTES);
  const end=Journal.read(dir,largeId,token,8,1);
  assert.equal(end.eventCount,9);assert.equal(end.closed,true);
  assert.deepEqual(end.events,[{revision:9,event:{seq:9}}]);

  const id=crypto.randomUUID(),blob=Array.from({length:16},(_,i)=>crypto.createHash('sha256').update(String(i)).digest('hex')).join('');
  const world=revision=>({events:Array.from({length:revision},(_,i)=>({seq:i+1})),blob,revision});
  const journal=Journal.create(dir,id,token,{},[],{segmentBytes:1300,initialWorld:world(0)});
  for(let rev=1;rev<=9;rev++)journal.append(rev,[{seq:rev}],world(rev));
  const paths=segments(id);assert(paths.length>2);
  assert(paths.some(name=>JSON.parse(fs.readFileSync(name,'utf8').split('\n')[0]).payload.encoding==='delta'));
  assert.throws(()=>Journal.read(dir,id,'b'.repeat(64),0,1),{status:401});
  const replayed=Journal.replay(dir,id,token,0,3,9);
  assert.deepEqual(replayed.frames.map(f=>f.world),[world(1),world(2),world(3)]);
  assert.equal(replayed.nextAfter,3);
  assert.deepEqual(Journal.replay(dir,id,token,8,1,9).frames,[{revision:9,world:world(9)}]);
  const events=Journal.read(dir,id,token,2,2);
  assert.deepEqual(events.events.map(e=>e.event.seq),[3,4]);assert.equal(events.nextAfter,4);

  const tail=paths.at(-1),tailSize=fs.statSync(tail).size;
  fs.appendFileSync(tail,'{"partial"');
  assert.equal(Journal.replay(dir,id,token,8,1,null).partialTail,true);
  fs.truncateSync(tail,tailSize);
  const backup=fs.readFileSync(paths[0]);
  fs.unlinkSync(paths[0]);
  assert.throws(()=>Journal.read(dir,id,token,0,1),/journal_corrupt/);
  fs.writeFileSync(paths[0],backup);
  fs.appendFileSync(paths[0],'{"partial"');
  assert.throws(()=>Journal.read(dir,id,token,0,1),/journal_corrupt/);
  fs.truncateSync(paths[0],backup.length);
  fs.writeFileSync(paths[0],backup.toString().replace(/"previous":"[0-9a-f]/,match=>match.slice(0,-1)+(match.endsWith('0')?'1':'0')));
  assert.throws(()=>Journal.replay(dir,id,token,-1,1,0),/journal_corrupt/);
  fs.writeFileSync(paths[0],backup);
  journal.close(9,'server_shutdown');
  assert.equal(Journal.replay(dir,id,token,8,1,9).closeReason,'server_shutdown');

  // A footer can be the first record in a new segment. Staged files
  // from an interrupted publish are not part of the visible journal.
  const footerId=crypto.randomUUID(),footer=Journal.create(dir,footerId,token,{},[],{segmentBytes:350});
  footer.append(1,[{seq:1}]);
  assert.equal(segments(footerId).length,1);
  fs.writeFileSync(file(footerId)+'.00000002.tmp-interrupted','{"partial"');
  assert.equal(Journal.read(dir,footerId,token,0,10).closed,false);
  footer.close(1,'deleted');
  const footerPath=file(footerId)+'.00000002';
  assert.equal(JSON.parse(fs.readFileSync(footerPath,'utf8')).payload.type,'closed');
  assert.equal(Journal.read(dir,footerId,token,0,10).closed,true);

  // Capacity and I/O failures do not advance the durable event cursor.
  const smallId=crypto.randomUUID(),small=Journal.create(dir,smallId,token,{},[],{segmentBytes:500});
  assert.throws(()=>small.append(1,[{seq:1,data:'x'.repeat(500)}]),{code:'journal_record_too_large',status:413});
  assert.equal(small.info().healthy,false);assert.equal(small.info().error,'journal_record_too_large');
  assert.throws(()=>small.append(1,[{seq:1}]),{code:'journal_unavailable'});
  small.close(1,'deleted');assert.equal(Journal.read(dir,smallId,token,0,10).closed,false);

  const failId=crypto.randomUUID(),failing=Journal.create(dir,failId,token,{},[],{segmentBytes:500});
  const link=fs.linkSync,originalWrite=fs.writeSync;
  try{
   fs.linkSync=()=>{throw Object.assign(Error('disk full'),{code:'ENOSPC'})};
   assert.throws(()=>failing.append(1,[{seq:1,data:'x'.repeat(180)}]),{code:'journal_storage_full',status:507});
  }finally{fs.linkSync=link}
  assert.deepEqual(segments(failId),[]);assert.equal(Journal.read(dir,failId,token,0,10).eventCount,0);
  const partialId=crypto.randomUUID(),partial=Journal.create(dir,partialId,token,{});
  try{
   let calls=0;
   fs.writeSync=(fd,buffer,offset,length,position)=>{
    if(calls++===0)return originalWrite(fd,buffer,offset,10,position);
    throw Object.assign(Error('I/O failure'),{code:'EIO'});
   };
   assert.throws(()=>partial.append(1,[{seq:1}]),{code:'journal_io_error',status:503});
  }finally{fs.writeSync=originalWrite}
  const recovered=Journal.read(dir,partialId,token,0,10);
  assert.equal(recovered.eventCount,0);assert.equal(recovered.partialTail,false);
  console.log('segmented journal rollover, replay, recovery and I/O failures passed');
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
module.exports=testSegments;
if(require.main===module)testSegments();
