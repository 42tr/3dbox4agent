'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),{buildSync}=require('esbuild'),React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),E=require('../src/engine'),Replay=require('../src/replay');
const scope={module:{exports:{}},exports:{},require};vm.runInNewContext(buildSync({stdin:{contents:"export * from './src/event-replay';export * from './src/event-replay-panel';export {RunSummary} from './packages/console/src/run-summary';",resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'cjs',external:['react','react-dom/server'],mainFields:['module','main']}).outputFiles[0].text,scope);const D=scope.module.exports;
function fixture(frames,extra={}){let context={key:'world-1',scope:'global',frames,index:frames.length-1,running:false,observer:false,imported:false,blocked:false,failed:false,...extra},pauses=0,changes=0,hook=async()=>{context.running=false;return true};const nav=D.createReplayNavigator({read:()=>context,ops:Replay,pause:async()=>{pauses++;return hook()},setIndex:i=>context.index=i,changed:()=>changes++});const request=more=>{const v=nav.project();return nav.navigate({key:v.key,base:v.base,scope:v.scope,...more})};return {nav,request,get c(){return context},set c(v){context=v},get pauses(){return pauses},get changes(){return changes},set hook(v){hook=v}}}
(async()=>{
 const w=E.create(42,'nearest',E.getScene('lunar-outpost-v1'),{dispatchMode:'external'}),frames=[E.snapshot(w)];assert(E.assign(w,'survey','rover-1').ok);frames.push(E.snapshot(w));assert(E.injectLowEnergy(w,'rover-1',1).ok);frames.push(E.snapshot(w));assert.equal(frames[0].tick,frames[2].tick);let f=fixture(frames),view=f.nav.project();assert.equal(view.events.length,frames.at(-1).events.length);assert(view.events.some(e=>e.level==='warning'));const assigned=view.events.find(e=>e.kind==='task_assigned'),low=view.events.find(e=>e.kind==='low_energy_injected');assert(assigned&&low);
 assert.deepEqual([assigned.frame,low.frame],[1,2],'markers distinguish different frames in the same tick');
 let result=await f.request({kind:'event',id:assigned.id});assert(result.ok);assert.equal(f.c.index,1);assert.equal(f.c.frames[f.c.index].tasks.find(t=>t.id==='survey').assignee,'rover-1');result=await f.request({kind:'event',id:low.id});assert(result.ok);assert.equal(f.c.index,2);assert.equal(f.c.frames[f.c.index].agents[0].battery,1);assert.equal(f.pauses,0);
 await f.request({kind:'step',direction:-1,mode:'frame'});assert.equal(f.c.index,1);await f.request({kind:'step',direction:-1,mode:'tick'});assert.equal(f.c.index,0);E.step(w);frames.push(E.snapshot(w));await f.request({kind:'step',direction:1,mode:'tick'});assert.equal(f.c.index,3);assert.equal(f.c.frames[3].tick,1);
 // Event identity is stable when a later frame is appended; rows are detached whitelisted values.
 const oldId=assigned.id,oldRows=f.nav.project(),raw=JSON.stringify(frames);oldRows.events[0].message='changed';assert.equal(JSON.stringify(frames),raw);assert.equal(f.nav.project().events.find(e=>e.kind==='task_assigned').id,oldId);assert(!('text' in f.nav.project().events[0]));
 let sampled=fixture([{tick:0,events:[]},{tick:10,events:[{seq:1,tick:4,type:'warning',kind:'fault',message:'sampled'}]}]);result=await sampled.request({kind:'event',id:sampled.nav.project().events[0].id});assert(result.ok);assert(sampled.nav.project().notice.includes('T+0004'));assert(sampled.nav.project().notice.includes('T+0010'));const truncated=fixture([{tick:10,events:[{seq:1,tick:4,type:'warning',message:'old'}]}]);await truncated.request({kind:'event',id:truncated.nav.project().events[0].id});assert(truncated.nav.project().notice.includes('可能更早发生'));
 // The event order belongs to the run, while slider offsets belong to one window.
 const sliding=fixture(frames.slice());
 const oldWindow=sliding.nav.project();
 sliding.c.frames.shift();sliding.c.index--;
 const rotated=sliding.nav.project();
 assert.equal(rotated.series,oldWindow.series);
 assert.equal(rotated.snapshotId,oldWindow.snapshotId);
 assert.notEqual(rotated.base,oldWindow.base);
 assert.deepEqual(rotated.events.map(e=>e.id),oldWindow.events.map(e=>e.id));
 assert.equal((await sliding.nav.navigate({...oldWindow,kind:'frame',index:1})).reason,'changed');
 // A small incoming frame can release the pin without evicting the first hot frame.
 const pinned=fixture(frames.slice(),{pinned:true});
 const beforeRelease=pinned.nav.project();
 pinned.c.frames.shift();pinned.c.index--;pinned.c.pinned=false;
 const released=pinned.nav.project();
 assert.equal(released.series,beforeRelease.series);
 assert.equal(released.snapshotId,beforeRelease.snapshotId);
 pinned.c.index--;
 assert.notEqual(pinned.nav.project().snapshotId,released.snapshotId);
 assert.equal((await pinned.nav.navigate({...beforeRelease,kind:'frame',index:1})).reason,'changed');
 const rotating=fixture(frames.slice(),{running:true});
 const selected=frames[2];
 rotating.hook=async()=>{rotating.c.frames.shift();rotating.c.running=false;return true};
 assert((await rotating.request({kind:'frame',index:2})).ok);
 assert.equal(rotating.c.frames[rotating.c.index],selected);
 const evicted=fixture(frames.slice(),{running:true});
 evicted.hook=async()=>{evicted.c.frames.shift();evicted.c.running=false;return true};
 assert.equal((await evicted.request({kind:'frame',index:0})).reason,'expired');
 // Scoped projection must not read global event/task/agent data, even a contaminated input.
 const guarded=[{tick:0},{tick:1}];for(const frame of guarded)for(const key of ['events','agents','tasks'])Object.defineProperty(frame,key,{get(){throw Error('global leak '+key)}});const own=fixture(guarded,{scope:'rover-1'});assert.equal(own.nav.project().events.length,0);assert((await own.request({kind:'step',direction:-1,mode:'frame'})).ok);assert.equal(own.c.index,0);assert.equal((await own.request({kind:'event',id:1})).reason,'scope');
 // One server pause for rapid input; the last selected frame wins without repeating a mutation.
 const pending=fixture(frames,{running:true});let release;pending.hook=()=>new Promise(r=>release=()=>{pending.c.running=false;r(true)});const first=pending.request({kind:'frame',index:0}),second=pending.request({kind:'frame',index:1});assert.equal(pending.pauses,1);release();assert((await first).ok);assert((await second).ok);assert.equal(pending.c.index,1);assert(!pending.nav.project().pending);
 // Retained targets survive append during pause; reset/truncation/scope/auth transitions are fenced.
 for(const change of ['reset','truncate','scope','failed']){const x=fixture(frames.slice(),{running:true});let resume;x.hook=()=>new Promise(r=>resume=()=>{x.c.running=false;r(true)});const before=x.c.index,work=x.request({kind:'frame',index:0});if(change==='reset')x.c={...x.c,key:'new',index:0,frames:[{tick:0,events:[]}]};if(change==='truncate')x.c.frames=x.c.frames.slice(1);if(change==='scope')x.c.scope='rover-2';if(change==='failed')x.c.failed=true;const index=x.c.index;resume();assert(!(await work).ok);assert.equal(x.c.index,index);assert(!x.nav.project().notice.includes('已定位'));assert.equal(x.pauses,1)}
 const appended=fixture(frames.slice(),{running:true});appended.hook=async()=>{appended.c.frames.push({tick:20,events:frames.at(-1).events});appended.c.running=false;return true};assert((await appended.request({kind:'frame',index:1})).ok);assert.equal(appended.c.index,1);
 const noticeFrame=fixture(frames.slice());await noticeFrame.request({kind:'frame',index:0});assert(noticeFrame.nav.project().notice);noticeFrame.c.index=noticeFrame.c.frames.length-1;assert.equal(noticeFrame.nav.project().notice,'');
 const denied=fixture(frames,{running:true});denied.hook=async()=>false;const oldIndex=denied.c.index;assert.equal((await denied.request({kind:'frame',index:0})).reason,'pause_failed');assert.equal(denied.c.index,oldIndex);
 for(const context of [{observer:true,running:true},{failed:true,running:true},{imported:false,running:true}]){const x=fixture(frames,context);assert((await x.request({kind:context.observer||context.failed?'frame':'latest',index:0})).ok);assert.equal(x.pauses,0)}
 const imported=fixture(frames,{imported:true,running:true});assert((await imported.request({kind:'latest'})).ok);assert.equal(imported.pauses,1);
 const busy=fixture(frames,{blocked:true});assert.equal((await busy.request({kind:'frame',index:0})).reason,'unavailable');const expired=f.nav.project();f.c.frames=f.c.frames.slice(1);assert.equal((await f.nav.navigate({key:expired.key,base:expired.base,scope:expired.scope,kind:'frame',index:0})).reason,'changed');assert.equal((await f.request({kind:'frame',index:-1})).reason,'position');assert.equal((await f.request({kind:'frame',index:999999})).reason,'position');
 const altered=fixture([{tick:0,events:[]},{tick:1,events:[{seq:1,tick:1,message:'before'}]}]);const token=altered.nav.project().events[0].id;altered.c.frames[1].events[0].message='after';assert.equal((await altered.request({kind:'event',id:token})).reason,'event_changed');
 // The selected snapshot and the final log must still agree after awaiting a pause.
 const entry={seq:1,tick:1,message:'selected'};
 const live=()=>fixture([
  {tick:0,events:[]},{tick:1,events:[{...entry}]},{tick:2,events:[{...entry}]},
 ],{running:true});
 for(const index of [1,2]){
  const x=live();
  const id=x.nav.project().events[0].id;
  x.hook=async()=>{
   x.c.running=false;
   x.c.frames[index].events[0].message='replaced';
   return true;
  };
  const result=await x.request({kind:'event',id});
  assert.equal(result.reason,'event_changed','a changed event must cancel the jump');
  assert.equal(x.c.index,2);
  assert(!x.nav.project().pending);
  assert(!x.nav.project().notice.includes('selected'));
  assert((await x.request({kind:'frame',index:0})).ok,'a cancelled jump must release the navigator');
 }
 const extended=live();
 extended.hook=async()=>{
  extended.c.running=false;
  extended.c.frames.push({tick:3,events:[{message:'selected',tick:1,seq:1}]});
  return true;
 };
 const retained=await extended.request({kind:'event',id:extended.nav.project().events[0].id});
 assert(retained.ok);
 assert.equal(extended.c.index,1,'appending an equivalent event in another key order preserves the target');

 // Switching from an event to "latest" during the pause follows the last received frame.
 const latest=live();
 let finishPause;
 latest.hook=()=>new Promise(resolve=>{finishPause=resolve});
 const jump=latest.request({kind:'event',id:latest.nav.project().events[0].id});
 const follow=latest.request({kind:'latest'});
 latest.c.frames.push({tick:3,events:[{...entry}]});
 latest.c.running=false;
 finishPause(true);
 assert((await jump).ok && (await follow).ok);
 assert.equal(latest.pauses,1);
 assert.equal(latest.c.index,3);
 assert(!latest.nav.project().notice.includes('selected'));
 let calls=0;const html=renderToStaticMarkup(React.createElement(D.EventReplayPanel,{view:sampled.nav.project(),navigate(){calls++},diagnostics(){calls++}}));assert(html.includes('整段保留记录'));assert(html.includes('逐快照'));assert(html.includes('T+0004'));assert(html.includes('查找回放事件'));assert.equal(calls,0);const ownHtml=renderToStaticMarkup(React.createElement(D.EventReplayPanel,{view:own.nav.project(),navigate(){},diagnostics(){}}));assert(ownHtml.includes('设备观察不提供全局事件'));assert(!ownHtml.includes('查找回放事件'));assert(!ownHtml.includes('sampled'));
 const safe=renderToStaticMarkup(React.createElement(D.EventReplayPanel,{view:{...sampled.nav.project(),events:[{...sampled.nav.project().events[0],message:'<script>unsafe</script>'}]},navigate(){},diagnostics(){}}));assert(safe.includes('&lt;script&gt;'));assert(!safe.includes('<script>unsafe'));
 // A linked task or event must not match a similar ID or a different row at the same tick.
 const scopedRows=[
  {id:21,tick:7,taskId:'repair',message:'开始维修',level:'info'},
  {id:22,tick:7,taskId:'repair-2',message:'另一项维修受阻',level:'warning'},
  {id:23,tick:7,taskId:'repair',message:'维修中断',level:'error'},
 ];
 const renderFocus=(focus,scope='global')=>renderToStaticMarkup(React.createElement(D.EventReplayPanel,{
  view:{...sampled.nav.project(),scope,notice:'',events:scopedRows},focus,navigate(){calls++},diagnostics(){calls++},
 }));
 const taskFocus={kind:'task',id:'repair',name:'设备维修'};
 const linked=renderFocus(taskFocus);
 assert(linked.includes('开始维修')&&linked.includes('维修中断')&&!linked.includes('另一项维修受阻'));
 const one=renderFocus({kind:'event',id:22});
 assert(one.includes('另一项维修受阻')&&!one.includes('开始维修')&&!one.includes('维修中断'));
 const issues=renderFocus({kind:'issues'});
 assert(issues.includes('维修中断')&&issues.includes('另一项维修受阻')&&!issues.includes('开始维修'));
 const scoped=renderFocus(taskFocus,'rover-1');
 assert(!scoped.includes('设备维修')&&!scoped.includes('开始维修')&&!scoped.includes('返回任务链'));
 // A past frame must never summarize later events, even at the same simulation tick.
 const run = {scope:null,kind:'graph',tick:0,done:true,nodes:[{status:'done',name:'巡检'}]};
 const summary = (chain, replay) => renderToStaticMarkup(React.createElement(D.RunSummary,{
   scene:'测试场景',chain,replay,failed:false,showTasks(){calls++},navigate(){calls++},
 }));
 const last = {...view,frame:2,frames:3,events:[low,{...low,id:999,level:'error',message:'模拟错误'}]};
 assert.equal(summary({...run,scope:'rover-1'},last),'');
 const past = summary(run,{...last,frame:1});
 assert(past.includes('返回最新'));
 assert(!past.includes('模拟错误')&&!past.includes('保留事件'));
 const current = summary({...run,done:false,nodes:[{name:'运输',status:'active'}]},last);
 assert(current.includes('当前 · 运输')&&!current.includes('模拟错误'));
 const completedSummary = summary(run,last);
 assert(completedSummary.includes('1 / 1 已完成')&&completedSummary.includes('2 条保留事件'));
 assert(completedSummary.includes('1 警告 · 1 错误')&&completedSummary.includes('模拟错误'));
 assert(summary(run,{...last,pending:true}).includes('disabled=""'));
 assert(!summary(run,{...last,scope:'rover-1'}).includes('模拟错误'));
 assert(sampled.nav.project().notice.includes('sampled'));
 assert.equal(calls,0);
 console.log('Event replay: same-tick exact first frame, snapshot/tick stepping, sampled/truncated truth, scoped no-global reads, immutable rows, single-pause latest selection, append/reset/truncation/scope/auth fences, failure/no mutation, observer/offline/latest behavior, imported pause, stale event IDs and React semantics passed');
})().catch(e=>{console.error(e);process.exitCode=1});
