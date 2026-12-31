'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const E=require('../src/world-core'), R=require('../src/replay');
const F=require('../packages/console/src/replay-files');

const small={maxFrames:3,maxBytes:1048576};
const contents=async blob=>JSON.parse(await blob.text());
test('a buffered observer plays through rotated ticks and exports every revision exactly once',async()=>{
 const live=[],all=[],limits={...small,playback:true};
 let index=0;
 function append(...ticks){
  for(const tick of ticks){
   const rev=all.length,frame={tick,rev,comment:'迷宫'};
   all.push(frame);
   index=F.appendLive(live,frame,rev,index,limits);
   assert(live.length<=small.maxFrames+1);
  }
 }
 function advance(tick,revision){
  index=F.nextLiveTick(live,index);
  assert.equal(live[index].tick,tick);
  assert.equal(live[index].rev,revision);
  assert.equal(F.frameRevision(live,all.length-1,index),revision);
 }
 async function verifyExport(){
  assert.deepEqual((await contents(F.archiveBlob({frames:live}))).frames,all);
  const recent=await contents(F.archiveBlob({frames:live},true));
  assert.deepEqual(recent.frames,all.slice(-small.maxFrames));
 }
 append(0,0,1,1,2,3,4,4,5,6);
 assert.equal(live[index].rev,1,'same-tick commands at the live edge are immediately visible');
 assert(F.pinned(live));
 await verifyExport();
 advance(1,3);
 advance(2,4);
 await verifyExport();
 advance(3,5);
 advance(4,7); // the two revisions straddle the hot window
 append(7,8,9,10);
 advance(5,8);
 await verifyExport();
 index=live.length-1; // explicitly catch up while a backlog remains
 append(11);
 assert.equal(live[index].tick,10);
 advance(11,14);
 await verifyExport();
});

test('playback keeps its own contiguous prefix after the export limit and reports gaps',()=>{
 const frames=[],limits={maxFrames:2,playback:true};
 let index=0;
 for(let rev=0;rev<R.MAX_FRAMES+8;rev++)index=F.appendLive(frames,{tick:rev},rev,index,limits);
 assert.equal(frames.length,3);
 assert.throws(()=>F.archiveBlob({frames}),/超过/);
 for(let tick=1;tick<=R.MAX_FRAMES;tick++){
  assert.equal(F.playbackGap(frames,index),0);
  index=F.nextLiveTick(frames,index);
  assert.equal(frames[index].tick,tick);
 }
 assert.equal(F.playbackGap(frames,index),5,'automatic playback must stop before unavailable ticks');
 assert.equal(F.playbackGap(frames,1),0);
});

test('a paused garden observer drains growing logs without losing the middle or borrowing future actions',async()=>{
 const frames=[],all=[],limits={maxFrames:3,playback:true};
 let index=0,events=[],actions=[];
 function append(tick,status){
  events=[...events,{seq:events.length+1,tick,message:'x'.repeat(4096)}];
  const action={id:tick,status,result:{completedM:status==='completed'?6:0}};
  actions=status==='pending'?[...actions,action]:[...actions.slice(0,-1),action];
  const world={sceneId:'garden-maze-v1',tick,events,actions};
  index=F.appendLive(frames,world,all.length,index,limits);
  all.push(world);
 }
 for(let tick=0;tick<=90;tick++){
  append(tick,'pending');
  append(tick,'completed');
  if(tick===8)assert.deepEqual((await contents(F.archiveBlob({frames}))).frames,all);
 }
 assert.throws(()=>F.archiveBlob({frames}),/50 MiB/);
 assert.equal(frames[index].tick,0);
 for(let tick=1;tick<=90;tick++){
  assert.equal(F.playbackGap(frames,index),0);
  index=F.nextLiveTick(frames,index);
  assert.deepEqual(frames[index],all[2*tick+1]);
 }
});

test('window rotation preserves one inspected revision and never duplicates it in the download',async()=>{
 const world=E.create(42),frames=[],all=[];
 let index=0;
 for(let rev=0;rev<=35;rev++){
  if(rev)E.step(world);
  const frame=E.snapshot(world);
  all.push(frame);
  index=F.appendLive(frames,frame,rev,index,small);
  if(rev===2)index=1;
  if(rev>=2){
   assert.equal(frames[index],all[1]);
   assert.equal(F.frameRevision(frames,rev,index),1);
  }
  assert(frames.length<=4);
 }
 assert(F.pinned(frames));
 assert.deepEqual(frames,[all[1],...all.slice(-3)]);
 assert.equal(F.frameRevision(frames,35,1),33);
 assert.match(F.info(frames).historyNotice,/33–35.*选中的修订 1.*0–35/);
 const report={format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest'},frames,coverage:F.coverage(frames,35,false)};
 const full=await contents(F.archiveBlob(report)),local=await contents(F.archiveBlob(report,true));
 assert.deepEqual(full.frames,JSON.parse(JSON.stringify(all)));
 assert.deepEqual(R.unwrapArchive(full).coverage,{revisionRange:[0,35],start:'complete',end:'unfinished'});
 assert.deepEqual(local.frames,full.frames.slice(-3));
 assert.deepEqual(R.unwrapArchive(local).coverage,{revisionRange:[33,35],start:'partial',end:'unfinished'});
 assert.throws(()=>R.requireCompleteArchive(local));
 const wrapped={format:'3dbox-scene-run-report-v1',name:'中文版本🏝',report};
 assert.deepEqual(await contents(F.archiveBlob(wrapped)),{...wrapped,report:full});
 assert.deepEqual(await contents(F.archiveBlob(wrapped,true)),{...wrapped,report:local});
 assert.equal(F.appendLive(frames,E.snapshot(world),36,frames.length-1,small),2);
 assert(!F.pinned(frames));
 assert.equal(frames.length,3);
 // Reopening the downloaded archive uses an independent, unbounded timeline.
 assert.deepEqual(F.info(full.frames),{});
 assert.deepEqual(await contents(F.archiveBlob(full)),full);
});

test('UTF-8 byte budget and same-tick actions use revision order, with a single large frame exception',async()=>{
 const frames=[],frame={tick:0,message:'🌊'},bytes=Buffer.byteLength(JSON.stringify(frame));
 const budget={...small,maxBytes:bytes*2-1};
 let index=F.appendLive(frames,frame,7,0,budget);
 index=F.appendLive(frames,frame,8,index,budget);
 assert.equal(index,0);
 assert.equal(F.info(frames).windowBytes,bytes);
 assert.equal(F.info(frames).windowFrames,1);
 const last={tick:0,message:'大'.repeat(500),done:true};
 F.appendLive(frames,last,9,index,budget);
 assert.deepEqual(frames,[last]);
 const coverage=F.coverage(frames,9,false);
 assert.deepEqual(coverage,{revisionRange:[7,9],start:'partial',end:'finished'});
 assert.deepEqual(await contents(F.archiveBlob({frames,coverage})),{frames:[frame,frame,last],coverage});
 const fork=[];
 for(let i=0;i<4;i++)F.appendLive(fork,frame,i,fork.length-1,small);
 const fromFork=F.coverage(fork,3,true);
 assert.equal((await contents(F.archiveBlob({frames:fork,coverage:fromFork}))).coverage.start,'partial');
 assert.throws(()=>F.appendLive(fork,frame,5,0,small),/不连续/);
});

test('over-limit full export fails explicitly and a partial export stays opt-in',async()=>{
 const frames=[];
 let index=0;
 for(let revision=0;revision<=R.MAX_FRAMES;revision++){
  index=F.appendLive(frames,{tick:revision},revision,index);
  if(revision===R.MAX_FRAMES-1){
   assert.equal(frames.length,2000);
   assert.equal((await contents(F.archiveBlob({frames}))).frames.length,R.MAX_FRAMES);
  }
 }
 assert.equal(frames.length,2000);
 assert.throws(()=>F.archiveBlob({frames}),/5000/);
 const result=await contents(F.archiveBlob({frames},true));
 assert.deepEqual(result.frames,frames);
 assert.deepEqual(result.coverage,{start:'partial',end:'unfinished',revisionRange:[3001,5000]});
 assert.equal(F.info(frames).count,5001);
 assert.deepEqual(F.coverage(frames,5000,false),result.coverage);
 assert.match(F.info(frames).historyNotice,/超过 5000/);
});

const journalSource={sessionId:'test',adminToken:'token'};
const meta={type:'end',sessionId:'test',metadata:{scene:{id:'中文'}},through:1,lastRecordedRevision:1,frameCount:2,eventCount:1};
const rows=[{revision:0,world:{tick:0,events:[]}},{revision:1,world:{tick:1,events:[{seq:1,message:'开工'}]},cameraFrames:{a:'图'}}];
const expected=[rows[0].world,{...rows[1].world,cameraFrames:{a:'图'}}];
test('journal stream rejects missing or inconsistent footers and survives split UTF-8 characters',async()=>{
 function read(records){
  const raw=Buffer.from(records.map(r=>JSON.stringify(r)+'\n').join(''));
  return F.readJournal(journalSource,async(path,options)=>{
   assert.equal(path,'/event-journals/test/replay?archive=1&camera=sampled');
   assert.equal(options.headers.authorization,'Bearer token');
   const stream=new ReadableStream({start(controller){
    for(const b of raw)controller.enqueue(Uint8Array.of(b));
    controller.close();
   }});
   return new Response(stream,{headers:{'content-type':'application/x-ndjson; charset=utf-8'}});
  });
 }
 assert.deepEqual(await read([...rows,meta]),{snapshots:expected,info:meta});
 for(const bad of [rows, [rows[1],meta], [...rows,meta,meta], [...rows,{...meta,frameCount:1}],
  [...rows,{...meta,eventCount:2}], [...rows,{...meta,sessionId:'other'}],
  [...rows,{...meta,through:0}], [...rows,{...meta,lastRecordedRevision:0}]]){
  await assert.rejects(()=>read(bad));
 }
});
test('legacy paged journal reuses its first response and freezes the through revision',async()=>{
 const paths=[];
 const {snapshots}=await F.readJournal(journalSource,async path=>{
  paths.push(path);
  return Response.json({...meta,frames:[rows[paths.length-1]],nextAfter:paths.length===1?0:null});
 });
 assert.deepEqual(snapshots,expected);
 assert.deepEqual(paths,['/event-journals/test/replay?archive=1&camera=sampled','/event-journals/test/replay?after=0&limit=25&through=1']);
 await assert.rejects(()=>F.readJournal(journalSource,async()=>Response.json({...meta,frames:rows,nextAfter:0})),/游标/);
 await assert.rejects(()=>F.readJournal(journalSource,async()=>Response.json({error:'archive_too_large'},{status:413})),/50 MiB/);
});
