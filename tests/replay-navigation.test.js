'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{buildSync}=require('esbuild'),R=require('../src/replay');
const compiled={module:{exports:{}},exports:{}};vm.runInNewContext(buildSync({stdin:{contents:"export * from './src/event-replay';",resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'cjs'}).outputFiles[0].text,compiled);const D=compiled.module.exports;
(async()=>{
const frames=[0,0,1,1,1,2,4,4].map((tick,i)=>({tick,id:i}));
assert.equal(R.step(frames,0,1,'frame'),1);assert.equal(R.step(frames,1,-1,'frame'),0);assert.equal(R.step(frames,0,1,'tick'),4);assert.equal(R.step(frames,4,1,'tick'),5);assert.equal(R.step(frames,5,1,'tick'),7);assert.equal(R.step(frames,7,-1,'tick'),5);assert.equal(R.step(frames,5,-1,'tick'),4);assert.equal(R.step(frames,1,-1,'tick'),0);assert.equal(R.step(frames,6,1,'tick'),7);assert.equal(R.step(frames,7,1,'frame'),7);assert.throws(()=>R.step(frames,-1,1,'frame'));assert.throws(()=>R.step(frames,0,1,'bogus'));assert.throws(()=>R.step([{tick:-1}],0,1,'frame'));
const e0={seq:1,tick:1,message:'first'},e1={seq:2,tick:1,message:'second'},events=[{tick:0,events:[]},{tick:1,events:[e0]},{tick:1,events:[{message:'first',tick:1,seq:1},e1]},{tick:2,events:[e0,e1]}];assert.deepEqual(R.locateEvent(events,0),{index:1,earliestRetained:false});assert.deepEqual(R.locateEvent(events,1),{index:2,earliestRetained:false});assert.deepEqual(R.locateEvent(events.slice(2),0),{index:0,earliestRetained:true});assert.throws(()=>R.locateEvent(events,2));
const source=fs.readFileSync('src/app.html','utf8'),play=source.slice(source.indexOf("$('play').onclick="),source.indexOf("$('reset').onclick=")),nav=source.slice(source.indexOf("function replayNavigationContext()"),source.indexOf("$('view').onchange=render;"));const playback=source.slice(source.indexOf('let replayTimer=null;'),source.indexOf('let agentLegendKey='));
// A failed evidence jump must leave the current read-only World and replay cursor intact.
const importSource=source.slice(source.indexOf('function loadReplay('),source.indexOf("$('replayFile').onchange"));
const retained={frames:events.slice(3)};
const viewer={busy:false,remoteId:'observer',remoteObserver:true,replayLoadEpoch:4,viewIndex:7,
  SandboxReplay:{unwrapArchive:()=>({archive:retained}),locateEvent:R.locateEvent},
  localPreview(){assert.fail('disconnected observer before verifying the event')}};
vm.runInNewContext(importSource,viewer);
assert.throws(()=>viewer.loadReplay({},1,true),/未保留/);
assert.throws(()=>viewer.loadReplay({},10,true),/找不到/);
assert.throws(()=>viewer.loadReplay({},null,true),/找不到/);
assert.equal(viewer.replayLoadEpoch,4);
assert.equal(viewer.viewIndex,7);
assert(play&&nav&&playback);
// Exercise the same cursor used by the stream, HTTP recovery and the local
// playback controls. A synthetic display clock makes tab stalls deterministic.
{
 const incoming=source.slice(source.indexOf('let pendingLivePaint=null;'),source.indexOf('async function syncRemote('));
 const F=require('../packages/console/src/replay-files');
 const pending=new Map(),controls={view:{value:'global'},replayunit:{value:'frame'}};
 let now=0,serial=0,revision=-1;
 const live={
  $:id=>controls[id]??={},window:{SandboxReplayUI:D,SandboxReplayFiles:F},SandboxReplayFiles:F,SandboxReplay:R,
  performance:{now:()=>now},
  requestAnimationFrame(fn){pending.set(++serial,fn);return serial},
  cancelAnimationFrame(id){pending.delete(id)},
  epoch:1,replayLoadEpoch:0,remoteId:'world',observerRunId:'run',remoteObserver:true,importedArchive:null,
  streamReady:true,streamEncoding:'delta-v1',taskBackend:'rust',communicationBackend:'rust',navigationBackend:'rust',
  remoteContext:{},remoteFailure:false,forkOrigin:null,observerEnded:false,busy:false,catalogBusy:false,journalBusy:false,
  frames:[],viewIndex:0,revision,statusRevision:-1,running:false,render(){},
  remoteAction(){assert.fail('a playback control wrote to the World')},
 };
 vm.createContext(live);
 vm.runInContext(playback+incoming+nav,live);
 const tick=()=>live.frames[live.viewIndex].tick;
 const receive=(...ticks)=>live.applyRemote({frames:ticks.map(tick=>({revision:++revision,world:{tick}}))},'world',1);
 function draw(ms){
  now+=ms;
  const callbacks=[...pending.values()];pending.clear();
  callbacks.forEach(fn=>fn(now));
 }
 receive(0,1,2);
 draw(16);
 assert.equal(tick(),2,'join an existing run at the latest frame');
 receive(2,3,3,4);
 receive(5,6);
 assert.equal(live.state.tick,6,'incoming delta base advances immediately');
 assert.equal(live.revision,8);
 assert.equal(tick(),2);
 draw(148);assert.equal(tick(),2);
 draw(2);assert.equal(tick(),3);
 assert.equal(live.viewIndex,5,'present the last revision of the same tick');
 draw(10000);assert.equal(tick(),4,'a suspended tab does not fast-forward');
 draw(16);assert.equal(tick(),4);
 live.toggleReplayPlayback();
 receive(7,8);
 draw(500);assert.equal(tick(),4,'local pause holds as new data arrives');
 assert.equal(live.frames.length,11,'all revisions remain available for export');
 live.toggleReplayPlayback();
 vm.runInContext('replayRate=5',live);
 draw(30);assert.equal(tick(),5);
 draw(30);assert.equal(tick(),6);
 await controls.timeline.oninput({target:{value:1}});
 draw(500);assert.equal(tick(),1,'scrubbing cancels automatic playback');
 await controls.live.onclick();
 assert.equal(tick(),8,'the viewer can go straight to the live edge');
 receive(9,10);
 live.observerEnded=true;live.epoch++;
 draw(30);assert.equal(tick(),9);
 draw(30);assert.equal(tick(),10,'the last batch drains after the observer socket closes');
 draw(30);assert.equal(pending.size,0);
 live.observerEnded=false;live.epoch=1;
 receive(11);
 live.applyRemote({truncated:true,frames:[{revision:99,world:{tick:92}}]},'world',1);
 draw(500);assert.equal(tick(),92,'a history gap starts a new clock');
 assert.equal(pending.size,0);
 live.frames=[];live.viewIndex=0;live.revision=revision=-1;
 receive(0);draw(30);
 receive(...Array.from({length:7005},(_,i)=>i+1));
 for(let n=0;n<5002;n++)draw(30);
 assert.equal(tick(),5000,'the display holds at the last contiguous frame');
 assert.equal(live.playbackGap(),5);
 assert.equal(pending.size,0);
 live.toggleReplayPlayback();
 assert.equal(tick(),5006,'explicitly resuming at the next available frame crosses the gap');
 draw(30);assert.equal(tick(),5007);
 live.stopReplayPlayback();
}
const elements=new Map(),$=id=>{if(!elements.has(id))elements.set(id,{value:id==='speed'?'1':id==='replayunit'?'frame':id==='view'?'global':'',onclick:null});return elements.get(id)},context={$,window:{SandboxReplayUI:D},epoch:0,replayLoadEpoch:0,remoteObserver:false,busy:false,catalogBusy:false,journalBusy:false,remoteFailure:false,observerEnded:false,SandboxReplay:R,frames,viewIndex:0,importedArchive:{},running:false,timer:null,remoteId:null,render:()=>{},run:()=>{},remoteAction:async()=>{},performance:{now:()=>0},requestAnimationFrame:fn=>{context.nextTick=fn;return 1},cancelAnimationFrame:()=>{}};vm.createContext(context);vm.runInContext(playback+play+nav,context);$('replaynext').onclick();assert.equal(context.viewIndex,1);$('replayunit').value='tick';$('replaynext').onclick();assert.equal(context.viewIndex,4);$('replayprev').onclick();assert.equal(context.viewIndex,1);$('play').onclick();assert.equal(vm.runInContext('replayTimer',context),1);assert.equal(context.running,false);context.nextTick(150);assert.equal(context.viewIndex,4);let returns=0;context.returnToWorld=()=>{returns++;context.stopReplayPlayback()};await $('live').onclick();assert.equal(returns,1);assert.equal(context.viewIndex,4);context.importedArchive=null;await $('live').onclick();assert.equal(context.viewIndex,7);context.importedArchive={};assert.equal(vm.runInContext('replayTimer',context),null);$('replayprev').onclick();assert.equal(context.viewIndex,5);let imports=0,exports=0;$('importReplay').click=()=>imports++;$('export').click=()=>exports++;let fileView=vm.runInContext('replayNavigator.project()',context);context.replayFile('import',fileView.key,fileView.base);context.replayFile('export',fileView.key,fileView.base);assert.equal(imports,1);assert.equal(exports,1);context.remoteId='session';context.replayFile('import',fileView.key,fileView.base);assert.equal(imports,1);context.remoteId=null;context.busy=true;context.replayFile('export',fileView.key,fileView.base);assert.equal(exports,1);context.busy=false;$('view').value='rover-1';context.replayFile('export',fileView.key,fileView.base);assert.equal(exports,1);$('view').value='global';context.epoch++;context.replayFile('export',fileView.key,fileView.base);assert.equal(exports,1);const eventElements=new Map();class Node{constructor(){this.children=[];this.value='';this.textContent='';this.disabled=false}replaceChildren(...x){this.children=[...x]}append(...xs){for(const x of xs)this.children.push(...(x.fragment?x.children:[x]));if(this.children.length&&this.value==='')this.value=this.children[0].value}get options(){return this.children}}const event$=id=>{if(!eventElements.has(id))eventElements.set(id,new Node());return eventElements.get(id)},document={createElement:()=>new Node(),createDocumentFragment:()=>Object.assign(new Node(),{fragment:true})},eventSource=source.slice(source.indexOf('function indexReplayEvents()'),source.indexOf('function loadReplay('));assert(eventSource);const eventContext={$:event$,document,SandboxReplay:R,frames:events,importedArchive:{},viewIndex:0,render:()=>{},cancelAnimationFrame:()=>{}};vm.createContext(eventContext);vm.runInContext(playback+eventSource+'replayTimer=1;',eventContext);eventContext.indexReplayEvents();assert.equal(event$('replayeventselect').options.length,2);event$('replayeventselect').value='1';event$('replayeventjump').onclick();assert.equal(eventContext.viewIndex,2);assert.equal(vm.runInContext('replayTimer',eventContext),null);assert(event$('replayeventstatus').textContent.includes('首个包含'));console.log('replay frame, tick and event navigation passed');

})().catch(e=>{console.error(e);process.exitCode=1});
