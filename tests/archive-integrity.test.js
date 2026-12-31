'use strict';
const assert=require('node:assert/strict');
const E=require('../src/world-core'),R=require('../src/replay');
const {archiveBlob}=require('../packages/console/src/replay-files');
// Measure the complete browser file in bytes. Nested metadata and multi-byte
// characters count against the same limit as frames.
{
 const sample={format:'3dbox-scene-run-report-v1',name:'场景',report:{
  format:'3dbox-multiprocess-v1',archive:{frames:Array(R.MAX_FRAMES).fill(null)}
 }};
 const bytes=archiveBlob(sample).size;
 assert.equal(bytes,Buffer.byteLength(JSON.stringify(sample)));
 sample.report.archive.frames.push(null);
 assert.throws(()=>archiveBlob(sample),/5000/);
 sample.report.archive.frames.pop();
 sample.name+='a'.repeat(R.MAX_BYTES-bytes);
 assert.equal(archiveBlob(sample).size,R.MAX_BYTES);
 sample.name+='a';
 assert.throws(()=>archiveBlob(sample),/50 MiB/);
}
{
 const garden={config:{sceneId:'garden-maze-v1',maze_mode:'explore'},frames:Array(5402).fill(null)};
 assert(archiveBlob(garden).size>0);
 assert.throws(()=>archiveBlob({...garden,config:{sceneId:'garden-maze-v1'}}),/5000/);
 garden.frames.push(null);
 assert.throws(()=>archiveBlob(garden),/5402/);
}
const s=E.create(42),frames=[E.snapshot(s)];
for(let i=0;i<8;i++){E.step(s);frames.push(E.snapshot(s))}
const base={format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest'},frames};
const coverage={start:'complete',end:'unfinished',revisionRange:[0,8]};
const full={...base,coverage};
assert.deepEqual(R.unwrapArchive(full).integrity,{extent:'full',finished:false,completeResult:false,revisionRange:[0,8]});
assert.throws(()=>R.requireCompleteArchive(full),/完整结果需要/);
const window={...base,frames:frames.slice(4),coverage:{start:'partial',end:'unfinished',revisionRange:[4,8]}};
assert.equal(R.unwrapArchive(window).integrity.extent,'window');
assert.throws(()=>R.requireCompleteArchive(window),/窗口/);
// Legacy historyTruncated=false remains readable, but is not proof of a full revision range.
const legacy={format:'3dbox-multiprocess-v1',historyTruncated:false,archive:base};
assert.equal(R.unwrapArchive(legacy).coverage.start,'complete');
assert.equal(R.unwrapArchive(legacy).integrity.extent,'unknown');
assert.throws(()=>R.requireCompleteArchive(legacy));
assert.equal(R.unwrapArchive(base).integrity.extent,'unknown');
assert.equal(R.archiveIntegrity({start:'partial',end:'finished',revisionRange:[5000,5010]}).completeResult,false);
assert.match(R.integrityMessage(R.archiveIntegrity({start:'partial',end:'finished',revisionRange:[5000,5010]})),/窗口归档.*不可作为完整结果/);
assert.match(R.integrityMessage(R.archiveIntegrity(coverage)),/尚未结束/);
assert.match(R.integrityMessage(R.archiveIntegrity()),/完整性未知/);
assert.equal(R.archiveIntegrity({start:'complete',end:'finished',revisionRange:[0,8]}).completeResult,true);
// Contradictory explicit metadata must still fail validation, never be upgraded by the wrapper.
assert.throws(()=>R.unwrapArchive({...window,coverage:{...window.coverage,start:'complete'}}));
assert.throws(()=>R.unwrapArchive({...full,coverage:{...coverage,end:'finished'}}));
// Exercise the successful gate and a finished retained window with real validated snapshots.
const completed=E.create(23),completedFrames=[E.snapshot(completed)];
while(!completed.done&&completed.tick<1000){E.step(completed);completedFrames.push(E.snapshot(completed))}
assert(completed.done);
const finished={...base,config:{seed:23,policy:'nearest'},frames:completedFrames,
 coverage:{start:'complete',end:'finished',revisionRange:[0,completedFrames.length-1]}};
assert.equal(R.requireCompleteArchive(finished).integrity.completeResult,true);
const finishedWindow={...finished,frames:completedFrames.slice(-2),coverage:{start:'partial',end:'finished',revisionRange:[completedFrames.length-2,completedFrames.length-1]}};
assert.equal(R.unwrapArchive(finishedWindow).integrity.finished,true);
assert.throws(()=>R.requireCompleteArchive(finishedWindow));
// Run the actual Console presentation wrapper; failed imports must not update the old notice.
const fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync('packages/console/src/app.html','utf8');
const wrapper=html.match(/function loadReplay\(\.\.\.args\)\{[\s\S]*?\n\}/)[0];
const status={textContent:''};
const context={SandboxReplay:R,$:()=>status,importedArchive:null};
context.loadReplayContent=input=>{context.importedArchive=R.unwrapArchive(input).archive;status.textContent='已导入快照'};
vm.createContext(context);vm.runInContext(wrapper,context);
context.loadReplay(finishedWindow);
assert.match(status.textContent,/^窗口归档.*不可作为完整结果/);
context.loadReplay(finished);
assert.match(status.textContent,/^完整结果归档/);
const before=status.textContent;
assert.throws(()=>context.loadReplay({...finished,coverage:{...finished.coverage,revisionRange:[1,2]}}));
assert.equal(status.textContent,before);
// The browser uses the same coverage contract without reconstructing a world.
// Engine-derived scene references remain a service-side check, not proof supplied by frame 0.
const replaySource=fs.readFileSync('packages/world/src/replay.js','utf8');
const browserGlobals={};
for(const match of replaySource.matchAll(/require\('\.\/([^']+)'\):root\.(\w+)/g)){
 browserGlobals[match[2]]=require('../packages/world/src/'+match[1]);
}
let localExecutionCalls=0;
const deny=()=>{localExecutionCalls++;throw Error('browser attempted local simulation')};
// Match the production projection, not the full Node engine (which can hide
// missing browser exports). Resolve the sole renamed export explicitly.
const browserApi=fs.readFileSync('packages/console/build.py','utf8').match(/^browser_engine_api = '([^']+)'/m)[1].split(',');
browserGlobals.SandboxEngine=Object.fromEntries(browserApi.map(entry=>{
 const [name,source]=entry.split(':');
 const value=E[source==='SCENE'?'scene':name];
 assert.notEqual(value,undefined,`missing projected engine export: ${entry}`);
 return [name,value];
}));
Object.assign(browserGlobals.SandboxEngine,{create:deny,step:deny,snapshot:deny});
const browserContext=vm.createContext(browserGlobals);
vm.runInContext(replaySource,browserContext);
const browserReplay=browserContext.SandboxReplay;
assert.equal(browserReplay.requireCompleteArchive(finished).integrity.completeResult,true);
assert.equal(browserReplay.unwrapArchive(finishedWindow).integrity.extent,'window');
assert.throws(()=>browserReplay.requireCompleteArchive(finishedWindow),/完整结果需要/);
for(const replay of [R,browserReplay]){
 assert.throws(()=>replay.unwrapArchive({...window,coverage:{...window.coverage,start:'complete'}}));
 assert.throws(()=>replay.unwrapArchive({...full,coverage:{...coverage,end:'finished'}}));
 assert.throws(()=>replay.unwrapArchive({...finished,coverage:{...finished.coverage,revisionRange:[1,2]}}));
 const wrongScene=JSON.parse(JSON.stringify(full));
 wrongScene.frames[0].sceneId='not-the-archived-scene';
 assert.throws(()=>replay.unwrapArchive(wrongScene));
}
const forgedReference=JSON.parse(JSON.stringify(full));
for(const frame of forgedReference.frames)frame.worldSize+=1;
assert.throws(()=>R.unwrapArchive(forgedReference));
assert.equal(localExecutionCalls,0);
console.log('archive integrity contract and presentation tests passed');

// Generate a real service-side event without native physics, then exercise the
// shipped page, including its pruned engine and actual replay import wrapper.
const footprintScene=E.getScene();footprintScene.id='footprint-browser';footprintScene.obstacles=[];
const footprintState=E.create(42,'nearest',footprintScene,{dispatchMode:'external',physicsMode:'kinematic'});
const agent=footprintState.agents[0];agent.x=98;agent.y=50;
const footprintFrames=[E.snapshot(footprintState)];
assert(E.submitAction(footprintState,agent.id,{requestId:'footprint-move',type:'move',target:{x:100,y:50},targetTick:1,expiresTick:20}).ok);
do{E.step(footprintState);footprintFrames.push(E.snapshot(footprintState))}while(footprintState.actions.at(-1).status==='accepted'&&footprintState.tick<100);
assert.equal(footprintState.actions.at(-1).status,'completed');
const footprintArchive={format:'3dbox-prototype-v1',config:{seed:42,policy:'nearest',sceneId:footprintScene.id,scene:E.normalizeScene(footprintScene)},frames:footprintFrames};
assert(footprintFrames.at(-1).events.some(e=>e.kind==='footprint_boundary_exit'));
const forgedFootprint=structuredClone(footprintArchive);
forgedFootprint.frames.at(-1).events.find(e=>e.kind==='footprint_boundary_exit').to={x:50,y:50};
for(const replay of [R,browserReplay]){
 assert(replay.validateArchive(footprintArchive));
 assert.throws(()=>replay.validateArchive(forgedFootprint));
}
assert.equal(localExecutionCalls,0);

(async()=>{
 const http=require('node:http'),path=require('node:path'),{chromium}=require('playwright');
 const dist=path.resolve('packages/console/dist');
 assert(fs.existsSync(path.join(dist,'index.html')),'build Console before running this test');
 const server=http.createServer((req,res)=>{
  const file=path.resolve(dist,'.'+new URL(req.url,'http://localhost').pathname.replace(/\/$/,'/index.html'));
  if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end();return}
  res.setHeader('content-type',file.endsWith('.html')?'text/html':file.endsWith('.js')?'text/javascript':'application/octet-stream');
  res.end(fs.readFileSync(file));
 });
 let browser;
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--enable-unsafe-swiftshader']});
  const page=await browser.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'networkidle'});
  const result=await page.evaluate(({archive,forged})=>{
   const engine=globalThis.SandboxEngine;
   const absent=['create','step','snapshot'].every(key=>!(key in engine));
   let calls=0;
   for(const key of ['create','step','snapshot'])engine[key]=()=>{calls++;throw Error('local simulation forbidden')};
   if(typeof engine.footprintCrossing!=='function')throw Error('missing footprintCrossing in built page');
   SandboxReplay.validateArchive(archive);loadReplay(archive);
   const before=document.getElementById('replaystatus').textContent;
   let rejected=false;
   try{loadReplay(forged)}catch(error){if(error instanceof TypeError)throw error;rejected=true}
   return {absent,calls,rejected,unchanged:before===document.getElementById('replaystatus').textContent,status:before};
  },{archive:footprintArchive,forged:forgedFootprint});
  assert.equal(result.absent,true);assert.equal(result.calls,0);
  assert.equal(result.rejected,true);assert.equal(result.unchanged,true);assert(result.status.length>0);
  // Drive the real download and file-input controls. The saved JSON must be
  // compact and the coverage, final snapshot and events must survive re-import.
  const pending=page.waitForEvent('download');
  await page.evaluate(()=>document.getElementById('export').click());
  const saved=await (await pending).path();
  const raw=fs.readFileSync(saved,'utf8'),parsed=JSON.parse(raw);
  assert.equal(raw,JSON.stringify(parsed));
  assert.deepEqual(parsed.frames,footprintFrames);
  const expected=R.unwrapArchive(parsed).coverage;
  await page.evaluate(()=>{window.beforeImport=importedArchive});
  await page.setInputFiles('#replayFile',saved);
  await page.waitForFunction(()=>importedArchive!==window.beforeImport);
  assert.deepEqual(await page.evaluate(()=>({count:frames.length,last:frames.at(-1),coverage:importedArchive.coverage})),
    {count:footprintFrames.length,last:footprintFrames.at(-1),coverage:expected});
  const failure=await page.evaluate(()=>{
   const previous=importedArchive;
   importedArchive={...previous,frames:Array(SandboxReplay.MAX_FRAMES+1).fill(frames[0])};
   try{
    document.getElementById('export').click();
    return {notice:exportNotices.get(frames),same:previous.frames===frames};
   }finally{importedArchive=previous}
  });
  assert.match(failure.notice,/导出失败.*5000/);
  assert.equal(failure.same,true);
  assert.deepEqual(errors,[]);
  console.log('built Console imports valid footprint exits, rejects forged events, and never simulates locally');
 }finally{
  await browser?.close();
  await new Promise(resolve=>{server.closeAllConnections();server.close(resolve)});
 }
})().catch(error=>{console.error(error);process.exitCode=1});
