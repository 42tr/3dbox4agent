'use strict';
const assert=require('node:assert/strict');
const E=require('../src/world-core'),R=require('../src/replay');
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
console.log('archive integrity contract and presentation tests passed');
