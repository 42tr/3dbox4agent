export const formatTick=(tick:number)=>'T+'+String(tick).padStart(4,'0');
export type ReplayEvent={frame?:number;id:number;index:number;tick:number;seq?:number;assignmentId?:number;kind:string;message:string;level:string;agentId?:string;taskId?:string};
export type ReplayView={key:string;base:number;scope:string;frame:number;frames:number;tick:number;firstTick:number;lastTick:number;busy:boolean;pending:boolean;imported:boolean;observer:boolean;offline:boolean;events:ReplayEvent[];notice:string;canImport?:boolean;canExport?:boolean;fileNotice?:string;exportNotice?:string;historyNotice?:string;windowFrames?:number;series?:number;snapshotId?:number};
export type ReplayContext={key:string;scope:string;frames:any[];pinned?:boolean;index:number;running:boolean;observer:boolean;imported:boolean;blocked:boolean;failed:boolean};
export type ReplayRequest={key:string;base:number;scope:string}&({kind:'frame';index:number}|{kind:'step';direction:1|-1;mode:'frame'|'tick'}|{kind:'event';id:number}|{kind:'latest'});
type Ops={step:(frames:any[],index:number,direction:1|-1,mode:'frame'|'tick')=>number;locateEvent:(frames:any[],index:number)=>{index:number;earliestRetained:boolean}};
type Result={ok:boolean;reason?:string;index?:number;tick?:number};
export function eventTone(level?:string,kind=''){
 if(level==='error'||level==='warning')return level;
 return level==='success'||/completed|finished|_done$/.test(kind)?'success':'info';
}

/** Cluster by physical hit area, not a fixed number of time slots. A warning
 * or error takes priority when several events share a single marker. */
export function replayMarkers(view:ReplayView,width:number,size:number){
 const groups:{left:number;event:ReplayEvent;entries:ReplayEvent[]}[]=[];
 if(view.scope!=='global'||view.frames<2||width<size)return groups;
 const priority=(e:ReplayEvent)=>e.level==='error'?3:e.level==='warning'?2:
  e.kind==='part_loaded'||e.kind==='run_completed'?1:0;
 const position=(frame:number)=>Math.max(size/2,Math.min(width-size/2,8+(width-16)*frame/(view.frames-1)));
 for(const event of view.events){
  if(event.frame===undefined)continue;
  const left=position(event.frame);
  const group=groups[groups.length-1];
  if(!group||left-group.left>=size){
   groups.push({left,event,entries:[event]});
  }else{
   group.entries.push(event);
   if(priority(event)>priority(group.event))group.event=event;
  }
 }
 // Align to the event the button will open without encroaching on its neighbour.
 groups.forEach((group,i)=>{
  const right=groups[i+1]?.left??width+size/2;
  group.left=Math.min(position(group.event.frame??0),right-size);
 });
 return groups;
}
const canonical=(v:any):any=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const signature=(v:any)=>JSON.stringify(canonical(v));
/** Navigation changes the displayed frame only. A running administrator pauses once;
 * observers never pause the authoritative world. Anchors survive append, not reset/truncation. */
export function createReplayNavigator(io:{read:()=>ReplayContext;ops:Ops;pause:()=>Promise<boolean>;setIndex:(index:number)=>void;changed:()=>void}){
 const identities=new WeakMap<object,number>();let nextIdentity=1,nextEvent=1,recordKey='',events=new Map<number,{index:number;signature:string}>(),eventIds=new Map<string,number>(),notice:{key:string;scope:string;text:string;frame:any}|null=null;
 type Work={key:string;scope:string;series:number;target:any;event?:{index:number;signature:string;tick:number;message:string;earliestRetained:boolean};promise:Promise<Result>};
 let active:Work|null=null;
 const identity=(value:object)=>{if(!value||typeof value!=='object')return 0;if(!identities.has(value))identities.set(value,nextIdentity++);return identities.get(value)!};
 // The pin adds one slider position even when the first live frame stays
 // unchanged. Use distinct keys for these two layouts of the same window.
 const base=(c:ReplayContext)=>c.pinned?-identity(c.frames[1]):identity(c.frames[0]);
 // Resolve a click against its exact window. Once a target is captured, allow
 // the same run to rotate during a pause and then find the retained object.
 const same=(c:ReplayContext,w:ReplayRequest|Work)=>c.key===w.key&&c.scope===w.scope&&
  ('base' in w?base(c)===w.base:identity(c.frames)===w.series);
 function project():ReplayView{
  const c=io.read(),b=base(c),series=identity(c.frames),key=c.key+':'+series;
  if(recordKey!==key){recordKey=key;events=new Map();eventIds=new Map()}
  const rows:ReplayEvent[]=[];
  let frame=0;
  // An agent observation contains no event log. Do not even read world.events here.
  if(c.scope==='global')for(const [index,e] of (c.frames[c.frames.length-1]?.events||[]).entries()){
   const sig=signature(e),eventKey=index+':'+sig;let id=eventIds.get(eventKey);if(id===undefined){id=nextEvent++;eventIds.set(eventKey,id);events.set(id,{index,signature:sig})}
   // World snapshots retain a cumulative log. Advance once per frame, including same-tick actions.
   while(frame<c.frames.length-1&&(c.frames[frame].events?.length??0)<=index)frame++;
   rows.push({id,index,frame,tick:e.tick,...(Number.isSafeInteger(e.seq)?{seq:e.seq}:{}),...(Number.isSafeInteger(e.assignmentId)?{assignmentId:e.assignmentId}:{}),kind:e.kind||'event',message:e.message,level:e.type||'info',...(typeof e.agentId==='string'?{agentId:e.agentId}:{}),...(typeof e.taskId==='string'?{taskId:e.taskId}:{})});
  }
  return {key:c.key,series,snapshotId:identity(c.frames[c.index]),base:b,scope:c.scope,frame:c.index,frames:c.frames.length,tick:c.frames[c.index]?.tick??0,firstTick:c.frames[0]?.tick??0,lastTick:c.frames[c.frames.length-1]?.tick??0,busy:c.blocked,pending:!!active,imported:c.imported,observer:c.observer,offline:c.failed,events:rows,notice:active&&same(c,active)?'正在定位快照…':notice&&notice.key===c.key&&notice.scope===c.scope&&notice.frame===c.frames[c.index]?notice.text:''};
 }
 function finish(c:ReplayContext,text:string){notice={key:c.key,scope:c.scope,text,frame:c.frames[c.index]};io.changed()}
 async function navigate(request:ReplayRequest):Promise<Result>{
  const c=io.read();if(!same(c,request)||!c.frames.length)return {ok:false,reason:'changed'};
  if(c.blocked&&!(active&&same(c,active)))return {ok:false,reason:'unavailable'};
  let index:number,event:Work['event'];
  try{
   if(request.kind==='event'){
    if(c.scope!=='global')return {ok:false,reason:'scope'};
    const ref=events.get(request.id),current=ref&&c.frames[c.frames.length-1]?.events?.[ref.index];
    if(!ref||!current||signature(current)!==ref.signature)return {ok:false,reason:'event_changed'};
    const found=io.ops.locateEvent(c.frames,ref.index);index=found.index;event={...ref,tick:current.tick,message:current.message,earliestRetained:found.earliestRetained};
   }else if(request.kind==='step')index=io.ops.step(c.frames,c.index,request.direction,request.mode);
   else index=request.kind==='latest'?c.frames.length-1:request.index;
   if(!Number.isSafeInteger(index)||index<0||index>=c.frames.length)return {ok:false,reason:'position'};
  }catch{return {ok:false,reason:'position'}}
  // Only "latest" follows frames appended before the pause finishes.
  const snapshot=request.kind==='latest'?null:c.frames[index];
  if(active){if(!same(c,active))return {ok:false,reason:'pending'};active.target=snapshot;active.event=event;return active.promise}
  // Install the work before yielding so multiple slider inputs share one pause.
  let resolve!:(r:Result)=>void;const promise=new Promise<Result>(r=>resolve=r),work:Work={key:c.key,scope:c.scope,series:identity(c.frames),target:snapshot,event,promise};active=work;
  const startedFailed=c.failed,needsPause=c.running&&!c.observer&&!c.failed&&(c.imported||request.kind!=='latest');
  finish(c,needsPause?'正在暂停并定位快照…':'正在定位快照…');
  void (async()=>{
   let result:Result={ok:false,reason:'changed'};
   try{
    const paused=needsPause?await io.pause():true,now=io.read();
    if(!same(now,work))return;
    if(!paused||now.blocked||now.failed!==startedFailed){finish(now,'未能完成定位，当前显示位置保持不变。');result={ok:false,reason:'pause_failed'};return}
    const target=work.target===null?now.frames.length-1:now.frames.indexOf(work.target);
    if(target<0){finish(now,'目标快照已不在保留记录中，请重新选择。');result={ok:false,reason:'expired'};return}
    // The pause may have refreshed the history while retaining snapshot objects.
    const e=work.event;
    if(e&&(signature(now.frames[target].events?.[e.index])!==e.signature||
           signature(now.frames[now.frames.length-1].events?.[e.index])!==e.signature)){
     finish(now,'事件记录已更改，请重新选择。');result={ok:false,reason:'event_changed'};return
    }
    const tick=now.frames[target].tick;io.setIndex(target);
    const text=e?(e.earliestRetained?'已定位到最早保留快照；事件可能更早发生。':tick===e.tick?'已定位到首个包含该事件的保留快照。':`事件记录于${formatTick(e.tick)}，首个保留快照为${formatTick(tick)}；没有该事件发生瞬间的快照。`):`已定位快照 ${target+1}/${now.frames.length} · ${formatTick(tick)}。`;
    finish({...now,index:target},e?`${formatTick(e.tick)} · ${e.message}　${text}`:text);result={ok:true,index:target,tick};
   }catch{const now=io.read();if(same(now,work))finish(now,'无法定位快照，请检查服务状态后重新选择。');result={ok:false,reason:'failed'}}
   finally{if(active===work)active=null;io.changed();resolve(result)}
  })();
  return promise;
 }
 return {project,navigate};
}
