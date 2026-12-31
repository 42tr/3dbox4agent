// Check the actual UTF-8 file, including all report and scene metadata.
(function(root){
'use strict';
const Replay=typeof module!=='undefined'?require('../../world/src/replay'):root.SandboxReplay;

// The timeline holds live objects. Older frames are kept only as compact JSON
// parts so a download can stream them into a Blob without reparsing the prefix.
// A new frame array (reset, recovery gap, import) starts a separate lifetime.
const histories=new WeakMap();
const encoder=new TextEncoder();
const windowLimits={maxFrames:2000,maxBytes:16*1048576};

function pack(h,part){
 if(h.error)return;
 h.pending+=part;
 if(h.pending.length>=256*1024){h.parts.push(new Blob([h.pending]));h.pending=''}
}

// A long garden run repeats its entire event and action history every tick.
// As in the World journal, borrow only append-only events and settled actions
// from the preceding revision. Keep the changing move (and pose) in each row.
function gardenPrefix(world){
 if(world.sceneId!=='garden-maze-v1'||!Array.isArray(world.events)||!Array.isArray(world.actions))return;
 const active=world.actions.findIndex(a=>!['completed','failed','rejected','cancelled'].includes(a.status));
 return {events:world.events.length,actions:active<0?world.actions.length:active};
}
function queueFrame(h,pinned,world,raw){
 const counts=gardenPrefix(world);
 const prev=counts&&(h.unplayed.length?h.unplayed.at(-1).counts:gardenPrefix(pinned));
 const base=prev&&prev.events<=counts.events&&prev.actions<=counts.actions?prev:null;
 const data=base?JSON.stringify({...world,events:world.events.slice(base.events),actions:world.actions.slice(base.actions)}):
  raw??JSON.stringify(world);
 const bytes=encoder.encode(data).byteLength;
 if(h.unplayedBytes+bytes>Replay.MAX_BYTES)return;
 h.unplayed.push({tick:world.tick,data,bytes,base,counts});
 h.unplayedBytes+=bytes;
}
function readQueued(previous,row){
 const current=JSON.parse(row.data);
 if(!row.base)return current;
 current.events=previous.events.concat(current.events);
 current.actions=previous.actions.slice(0,row.base.actions).concat(current.actions);
 return current;
}

function appendLive(frames,world,revision,index,{
 maxFrames=windowLimits.maxFrames,maxBytes=windowLimits.maxBytes,
 playback=false,
}={}){
 let h=histories.get(frames);
 if(!h){
  h={first:revision,last:revision-1,firstTick:world.tick,pin:null,sizes:[],bytes:0,
   total:2,parts:[],pending:'',unplayed:[],unplayedBytes:0,error:''};
  histories.set(frames,h);
 }
 if(revision!==h.last+1)throw Error('实时快照版本不连续');
 const follow=!frames.length||index===frames.length-1&&(!playback||world.tick===frames[index].tick);
 if(h.pin!==null&&index>0){
  h.unplayed=[];h.unplayedBytes=0;
  frames.shift();index--;h.pin=null;
 }
 const size=encoder.encode(JSON.stringify(world)).byteLength;
 frames.push(world);h.sizes.push(size);h.bytes+=size;h.last=revision;
 h.total+=size+(revision===h.first?0:1);
 if(!h.error){
  if(revision-h.first+1>Replay.MAX_FRAMES)h.error=`快照超过 ${Replay.MAX_FRAMES} 帧`;
  else if(h.total>Replay.MAX_BYTES)h.error=`回放文件超过 ${Replay.MAX_BYTES/1048576} MiB`;
  if(h.error){h.parts=[];h.pending=''}
 }
 // Always keep the latest world, plus at most one separately pinned selection.
 while(h.sizes.length>1&&(h.sizes.length>maxFrames||h.bytes>maxBytes)){
  const pos=h.pin===null?0:1,oldest=revision-h.sizes.length+1;
  // The download always contains the original snapshots, independently
  // of the bounded queue used to drain an observer's display clock.
  const raw=h.error?undefined:JSON.stringify(frames[pos]);
  if(raw!==undefined)pack(h,raw+',');
  if(playback&&h.pin!==null&&oldest===h.pin+h.unplayed.length+1&&h.unplayed.length<Replay.MAX_FRAMES)
   queueFrame(h,frames[0],frames[pos],raw);
  if(!follow&&index===pos)h.pin=oldest;
  else{frames.splice(pos,1);if(index>pos)index--}
  h.bytes-=h.sizes.shift();
 }
 return follow?frames.length-1:index;
}

// Report a real discontinuity only after exhausting the compact prefix.
// A user can then choose the next available tick or the live edge.
function playbackGap(frames,index){
 const h=histories.get(frames);
 if(index!==0||h?.pin==null||!h.error||frames[1].tick<=frames[0].tick+1)return 0;
 return h.unplayed.some(f=>f.tick>frames[0].tick)?0:frames[1].tick-frames[0].tick-1;
}
function nextLiveTick(frames,index){
 const h=histories.get(frames);
 if(index===0&&h?.unplayed.length){
  const next=h.unplayed.find(f=>f.tick>frames[0].tick);
  // At the window boundary prefer the final revision of a tick, even if
  // its first revision has already rolled out.
  if(next&&next.tick<frames[1].tick){
   while(h.unplayed.length&&h.unplayed[0].tick<=next.tick){
    const frame=h.unplayed.shift();
    h.unplayedBytes-=frame.bytes;
    frames[0]=readQueued(frames[0],frame);
    h.pin++;
   }
   return 0;
  }
 }
 return Replay.step(frames,index,1,'tick');
}

function pinned(frames){return histories.get(frames)?.pin!=null}
function frameRevision(frames,revision,index){
 return (index===0?histories.get(frames)?.pin:null)??(revision-frames.length+1+index);
}
function info(frames){
 const h=histories.get(frames);
 if(!h)return {};
 const count=h.last-h.first+1,n=h.sizes.length;
 const result={count,windowBytes:h.bytes,first:h.error?h.last-n+1:h.first};
 if(count===n){
  if(h.first>0)result.historyNotice=`仅收到修订 ${h.first}–${h.last}，导出为局部回放。`;
  return result;
 }
 result.windowFrames=n;
 result.historyNotice=`时间轴保留修订 ${h.last-n+1}–${h.last}。`+
  (h.pin===null?'':`另保留选中的修订 ${h.pin}。`)+
  (h.error?h.error+'，可单独导出最近窗口。':`普通导出包含修订 ${h.first}–${h.last}，共 ${count} 帧。`);
 return result;
}
function coverage(frames,revision,branch,windowOnly=false){
 const h=histories.get(frames);
 if(!h)return Replay.liveCoverage(frames,revision,branch);
 const recent=windowOnly||!!h.error;
 const first=recent?h.last-h.sizes.length+1:h.first;
 const tick=recent?frames[frames.length-h.sizes.length].tick:h.firstTick;
 return {...Replay.liveCoverage([{tick}],first,branch),
  end:frames.at(-1).done?'finished':'unfinished',revisionRange:[first,h.last]};
}
function beforeField(object,field){
 const metadata={...object};
 delete metadata[field];
 const start=JSON.stringify(metadata).slice(0,-1);
 return start+(start==='{'?'':',')+JSON.stringify(field)+':';
}
// Keep the validated compact frames for download. The playback timeline
// uses expanded rows, which would repeat the entire log thousands of times.
function archiveForExport(input,loaded){
 const source=loaded.multiprocess||loaded.scheduled?input.archive:input;
 const frames=source.frames?.some(f=>f.logPrefix!==undefined)?source.frames:loaded.archive.frames;
 return {...loaded.archive,frames,coverage:loaded.coverage};
}
function archiveBlob(input,windowOnly=false){
 const report=input?.format==='3dbox-scene-run-report-v1'?input.report:input;
 const archive=['3dbox-scheduled-run-v1','3dbox-multiprocess-v1'].includes(report?.format)?report.archive:report;
 if(!Array.isArray(archive?.frames)||!archive.frames.length)throw Error('回放没有快照');
 const h=histories.get(archive.frames);
 if(h?.error&&!windowOnly)throw Error(h.error);
 const count=h?(windowOnly?h.sizes.length:h.last-h.first+1):archive.frames.length;
 const limit=Replay.frameLimit(archive.config);
 if(count>limit)throw Error(`快照超过 ${limit} 帧`);
 let parts;
 if(h&&h.sizes.length<h.last-h.first+1){
  const hot=archive.frames.slice(-h.sizes.length);
  const metadata={...archive,coverage:coverage(archive.frames,h.last,archive.coverage?.start==='partial',windowOnly)};
  // Every cold frame has a trailing comma and at least one hot frame follows.
  parts=[beforeField(metadata,'frames'),'[',...(windowOnly?[]:[...h.parts,h.pending]),JSON.stringify(hot).slice(1),'}'];
  if(archive!==report){parts.unshift(beforeField(windowOnly?{...report,historyTruncated:true}:report,'archive'));parts.push('}')}
  if(report!==input){parts.unshift(beforeField(input,'report'));parts.push('}')}
 }else parts=[JSON.stringify(input)];
 const blob=new Blob(parts,{type:'application/json'});
 if(blob.size>Replay.MAX_BYTES)throw Error(`回放文件超过 ${Replay.MAX_BYTES/1048576} MiB`);
 return blob;
}

// A successful HTTP status is not enough. Do not open or save a prefix when
// the stream ends early, the session changes, or the footer does not agree.
async function readJournal(source,fetchWorld,current=()=>true){
 const id=source.sessionId,root='/event-journals/'+encodeURIComponent(id)+'/replay?';
 const headers={authorization:'Bearer '+source.adminToken};
 const snapshots=[];
 let info,bytes=0;
 function check(){if(!current())throw Error('已切换运行')}
 async function read(query){
  const response=await fetchWorld(root+query,{headers,signal:AbortSignal.timeout(35000)});
  check();
  if(!response.ok){
   const code=(await response.json()).error;
   throw Error(({archive_too_large:'回放超过 50 MiB',archive_frame_limit:'快照超过 5000 帧',journal_corrupt:'日志完整性校验失败'})[code]||code||response.status);
  }
  return response;
 }
 function append(entry){
  if(!entry?.world||entry.revision!==snapshots.length)throw Error('快照版本不连续');
  if(snapshots.length>=Replay.MAX_FRAMES)throw Error('快照超过 5000 帧');
  const {world,cameraFrames}=entry;
  snapshots.push(cameraFrames&&Object.keys(cameraFrames).length?{...world,cameraFrames}:world);
 }
 const first=await read('archive=1&camera=sampled');
 if(first.headers.get('content-type')?.split(';')[0]==='application/x-ndjson'){
  const reader=first.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let line='';
  try{
   while(true){
    const {done,value}=await reader.read();
    check();
    if(done)break;
    bytes+=value.byteLength;
    if(bytes>Replay.MAX_BYTES+2*1048576)throw Error('回放超过 50 MiB');
    const chunk=decoder.decode(value,{stream:true});
    let start=0,end;
    while((end=chunk.indexOf('\n',start))!==-1){
     if(info)throw Error('日志结束标记后还有数据');
     const row=JSON.parse(line+chunk.slice(start,end));
     if(row.type==='end')info=row;
     else append(row);
     line='';start=end+1;
    }
    line+=chunk.slice(start);
   }
   if(line+decoder.decode()||!info||info.frameCount!==snapshots.length||
      !Number.isSafeInteger(info.lastRecordedRevision)||info.lastRecordedRevision<info.through||
      (info.lastRecordedRevision===info.through&&info.eventCount!==snapshots.at(-1)?.events?.length))
    throw Error('日志结束标记缺失或不一致');
  }finally{await reader.cancel().catch(()=>{})}
 }else{
  // Older servers ignore archive=1 and return their first ordinary page.
  let page=await first.json();
  const through=page.through;
  if(!Number.isSafeInteger(through)||through<0||through>=Replay.MAX_FRAMES)throw Error('快照数量超出页面限制');
  while(true){
   check();
   if(page.sessionId!==id||page.through!==through||!Array.isArray(page.frames))throw Error('回放页不一致');
   for(const entry of page.frames){
    append(entry);
    bytes+=encoder.encode(JSON.stringify(snapshots.at(-1))).length;
    if(bytes>Replay.MAX_BYTES)throw Error('回放超过 50 MiB');
   }
   if(page.nextAfter===null){info=page;break}
   if(!page.frames.length||page.nextAfter!==snapshots.length-1||page.nextAfter>=through)throw Error('回放游标不连续');
   page=await (await read('after='+page.nextAfter+'&limit=25&through='+through)).json();
  }
 }
 check();
 if(!snapshots.length||info.sessionId!==id||info.through!==snapshots.length-1||!info.metadata?.scene)
  throw Error('回放缺少快照或场景信息');
 return {snapshots,info};
}

const api={archiveBlob,archiveForExport,appendLive,nextLiveTick,playbackGap,pinned,frameRevision,info,coverage,readJournal};
if(typeof module!=='undefined')module.exports=api;
else root.SandboxReplayFiles=api;
})(typeof globalThis!=='undefined'?globalThis:this);
