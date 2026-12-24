import React,{useState,useRef,useEffect,useLayoutEffect,useCallback} from 'react';
import {ArrowLeft,Play,Pause,ArrowCounterClockwise,DownloadSimple,UploadSimple,Drone} from '@phosphor-icons/react';
import {createTrainingView} from './drone-training-view';
import {validateReport} from '../../world/src/drone-training/flight-runtime';
import {randomUUID} from '../../scene-core/src/browser-crypto';
import styles from './drone-training.css';
import {score as calculateScore,difficultyName} from '../../scene-core/src/training-options';
import {FlightKeySettings,TouchFlightControls} from './drone-controls';
import {DroneSensorPreview} from './drone-sensor-preview';
import {loadBindings,keyName,bindingName,slowKeyCodes,flightInput,zeroInput} from './drone-input';
import {DroneCourseEditor} from './drone-course-editor';
import {trainingRequest as request,TrainingRequestError} from './drone-training-client';
import {useConsoleSession} from './console-session';
import {useDroneReplay,DroneReplayAnalysis,DroneReplayToolbar} from './drone-replay-controls';
import {DroneHistoryPanel} from './drone-history-panel';
import {readTrainingPointer,writeTrainingPointer} from './drone-history-client';
import type {TrainingSession as Session,TrainingPose as Pose,TrainingEvent,TrainingArchive as Archive,HistoryTracking} from './drone-training-types';
import type {TrainingCourse as Course,FlightDraft,CourseReference,BaselineCheck} from './drone-course-types';

const worldTickMs=50; // One World simulation tick.
const statuses:Record<string,string>={ready:'待起飞',countdown:'起飞倒计时',running:'训练中',paused:'已暂停',completed:'课程完成',failed:'时间已到'};
const eventNames:Record<string,string>={gate_passed:'通过器材',collision:'发生碰撞',miss:'偏离开口',wrong_direction:'逆向穿越',wrong_order:'顺序错误',completed:'完成课程',time_limit:'超过时限',takeoff:'完成起飞',start:'开始训练',pause:'暂停',resume:'继续',baseline:'基准飞行',hover:'悬停',recovered:'恢复练习',finish_reached:'到达终点'};
async function releaseSession(s:Session){try{return await request('sessions/'+s.sessionId,{method:'DELETE',keepalive:true},s.token)}catch(e){if(e instanceof TrainingRequestError&&[401,404].includes(e.status))return;throw e}}
function disposeSession(s:Session){return releaseSession(s).catch(()=>{})}
function download(value:unknown){const url=URL.createObjectURL(new Blob([JSON.stringify(value)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='drone-training-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
export function DroneTrainingPanel({onFly,onClose,initialDraft,initialReference,returnLabel='返回工作台'}: {onFly?:()=>void;onClose:()=>void;initialDraft?:FlightDraft|null;initialReference?:CourseReference;returnLabel?:string}){
 const account=useConsoleSession();
 const dialog=useRef<HTMLDialogElement>(null),host=useRef<HTMLDivElement>(null),file=useRef<HTMLInputElement>(null),viewRef=useRef<ReturnType<typeof createTrainingView>|null>(null),session=useRef<Session|null>(null),alive=useRef(true),keys=useRef(new Set<string>()),sequence=useRef(0),controlPending=useRef<Promise<void>|null>(null),busyRef=useRef(false),keyboardRef=useRef(false),generation=useRef(0);
 const [presetId,setPresetId]=useState(''),[course,setCourse]=useState<Course|null>(null),[state,setState]=useState<Pose|null>(null),[events,setEvents]=useState<TrainingEvent[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(false),[ready,setReady]=useState(false),[view,setView]=useState('follow'),[roof,setRoof]=useState(true),[envelope,setEnvelope]=useState(false),[keyboard,setKeyboard]=useState(false),[archive,setArchive]=useState<Archive|null>(null),[frame,setFrame]=useState(0),[playing,setPlaying]=useState(false);
 const [editing,setEditing]=useState(false),[preview,setPreview]=useState<Course|null>(null),[selectedEquipment,setSelectedEquipment]=useState(''),[courseReference,setCourseReference]=useState<CourseReference|null>(null),[baseline,setBaseline]=useState<BaselineCheck|null>(null);
 const [tracking,setTracking]=useState<HistoryTracking|null>(null),[historyOpen,setHistoryOpen]=useState(false),[notice,setNotice]=useState(''),[archiveOrigin,setArchiveOrigin]=useState<'local'|'server'|'deleted'>('local'),[archiveId,setArchiveId]=useState<string|null>(null);
 const [bindings,setBindings]=useState(loadBindings),[touchArmed,setTouchArmed]=useState(false),touchArmedRef=useRef(false),touchInput=useRef(zeroInput());
 const inputChanged=useRef<(()=>void)|null>(null),inputQueued=useRef(false);
 const acceptTouch=useCallback((input:ReturnType<typeof zeroInput>)=>{
  touchInput.current=input;
  if(touchArmedRef.current)inputChanged.current?.();
 },[]);
 function enableTouch(value:boolean){touchArmedRef.current=value;touchInput.current=zeroInput();setTouchArmed(value)}
 useEffect(()=>{if(state?.status!=='running'||state?.baseline||archive||editing||historyOpen)enableTouch(false)},[state?.status,state?.baseline,archive,editing,historyOpen]);
 const replay=useDroneReplay({archive,frame,playing,setFrame,setPlaying});
 const [moreOpen,setMoreOpen]=useState(false);
 const moreTrigger=useRef<HTMLButtonElement>(null);
 const historyTrigger=useRef<HTMLButtonElement>(null),historyWasOpen=useRef(false);
 useLayoutEffect(()=>{if(historyWasOpen.current&&!historyOpen)historyTrigger.current?.focus({preventScroll:true});historyWasOpen.current=historyOpen},[historyOpen]);
 const previewCourse=useCallback((next:Course,selected:string)=>{setPreview(next);setSelectedEquipment(selected)},[]);
 const visualCourse=editing?(preview||course):course;
 function cancelEditor(){setEditing(false);setPreview(null)}
 function accept(data:Partial<Session>){
  const current=session.current,next=data.state;
  if(!alive.current||!current||!next)return;
  const old=current.state;
  if(next.episode<old.episode||(next.episode===old.episode&&next.revision<old.revision))return;
  if(next.episode!==old.episode||next.revision!==old.revision){
   current.state=next;setState(next);if(data.events)setEvents(data.events);
  }
  // A checkpoint can finish without changing the simulation revision.
  const history=data.history;
  if(history&&JSON.stringify(history)!==JSON.stringify(current.history)){
   current.history=history;remember(history);
  }
 }
 function remember(value:HistoryTracking){
  setTracking(value);if(value.enabled&&value.id&&!value.deleted)writeTrainingPointer({id:value.id,mode:'session',open:true});else writeTrainingPointer(null);
 }
 function adopt(data:Session){
  const old=session.current;session.current=data;if(old&&old.sessionId!==data.sessionId)void disposeSession(old);sequence.current=0;setCourse(data.course);setState(data.state);setEvents(data.events);setCourseReference(data.courseReference||null);setBaseline(data.baseline||null);setPresetId(data.course.editableDraft?'@custom':data.course.id);setArchive(null);setArchiveId(null);setPlaying(false);setKeyboard(false);keyboardRef.current=false;keys.current.clear();if(data.history)remember(data.history);
 }
 useLayoutEffect(()=>{const node=dialog.current;node?.showModal();return ()=>node?.close()},[]);
 useEffect(()=>{alive.current=true;return ()=>{alive.current=false;keys.current.clear();if(session.current)void disposeSession(session.current)}},[]);
 async function create(id:string,draft?:FlightDraft,reference?:CourseReference|null){
  const epoch=++generation.current;busyRef.current=true;setBusy(true);setError('');setNotice('');setArchive(null);setPlaying(false);setKeyboard(false);keyboardRef.current=false;keys.current.clear();
  // A replay frame can say "ready" while the new session is still loading.
  // Only the response for the new flight can enable its start controls.
  if(archive){setState(null);setEvents([])}
  const old=session.current;
  try{
   const lifetime=account.authenticated?{record:true}:{pageScoped:true};
   const payload=JSON.stringify({...lifetime,...(reference?{courseRef:reference}:draft?{draft}:{presetId:id}),creationKey:randomUUID().replace(/-/g,'')});
   let data:Session;
   try{try{data=await request('sessions',{method:'POST',body:payload},undefined,!!reference||account.authenticated)}catch(e){if(old&&e instanceof TrainingRequestError&&['world_worker_limit','session_limit'].includes(e.code)){await releaseSession(old);if(session.current===old)session.current=null}data=await request('sessions',{method:'POST',body:payload},undefined,!!reference||account.authenticated)}}catch(e){
    if(!reference||!draft||!(e instanceof TrainingRequestError)||!['course_deleted','course_not_found'].includes(e.code))throw e;
    const copy={...draft,id:'custom-'+randomUUID()},fallback=JSON.stringify({...lifetime,draft:copy,creationKey:randomUUID().replace(/-/g,'')});
    try{data=await request('sessions',{method:'POST',body:fallback},undefined,account.authenticated)}catch{data=await request('sessions',{method:'POST',body:fallback},undefined,account.authenticated)}
    if(alive.current&&epoch===generation.current)setNotice('原服务器课程已删除，已从本次固定配置创建独立草稿，可继续练习或另存课程。');
   }
   if(!alive.current||epoch!==generation.current){void disposeSession(data);return false}
   adopt(data);return true;
  }catch(e){
   if(alive.current){
    const guestLimit=!account.authenticated&&e instanceof TrainingRequestError&&e.code==='world_worker_limit';
    setError(guestLimit?'运行进程已满，请稍后重试，或结束其他正在使用的场景。':(e as Error).message);
   }
   return false;
  }finally{if(alive.current&&epoch===generation.current){busyRef.current=false;setBusy(false)}}
 }
 useEffect(()=>{
  if(account.loading)return;let cancelled=false;
  async function open(){
   try{
    if(initialDraft||initialReference){await create('@custom',initialDraft??undefined,initialReference);return}
    const pointer=readTrainingPointer();
    if(account.authenticated&&pointer){
     try{
      const summary=await request('attempts/'+pointer.id,{},undefined,true);if(cancelled)return;
      if(pointer.mode!=='replay'&&summary.resumable){await recoverAttempt(pointer.id);return}
      await openServerReplay(pointer.id,pointer.mode==='replay'?pointer.frame:undefined,true);return;
     }catch(e){if(e instanceof TrainingRequestError&&e.status===404)writeTrainingPointer(null);else throw e}
    }
    if(!cancelled)setHistoryOpen(true);
   }catch(e){if(!cancelled)setError((e as Error).message)}
  }
  void open();return ()=>{cancelled=true};
 },[account.loading,account.authenticated]);
 useEffect(()=>{
  if(!host.current||!course)return;setReady(false);let cancelled=false;
  try{viewRef.current=createTrainingView(host.current,course,()=>{if(!cancelled)setReady(true)},(message:string)=>{if(!cancelled)setError(message)});viewRef.current.view(view);viewRef.current.roof(roof);viewRef.current.envelope(envelope)}catch{setError('三维视图无法启动，请启用浏览器硬件加速后重试。')}
  return ()=>{cancelled=true;viewRef.current?.dispose();viewRef.current=null};
 },[course]);
 useEffect(()=>{if(visualCourse)viewRef.current?.configure(visualCourse,editing?selectedEquipment:null)},[visualCourse,editing,selectedEquipment,course]);
 useEffect(()=>{if(state&&visualCourse)viewRef.current?.update(editing?{...state,position:visualCourse.spawn,velocity:[0,0,0],yaw:visualCourse.spawnYaw||0,tick:0,next:0,status:'ready',speed:0}:state,{instant:!!archive&&!playing,intervalMs:archive?50/replay.speed:(keyboardRef.current||touchArmedRef.current)?worldTickMs:100})},[state,editing,visualCourse,archive,playing,replay.speed]);
 useEffect(()=>{viewRef.current?.view(view)},[view]);
 useEffect(()=>{viewRef.current?.roof(roof)},[roof]);
 useEffect(()=>{viewRef.current?.envelope(envelope)},[envelope]);
 async function command(type:string,extra:Record<string,unknown>={}){
  const s=session.current;if(!s&&type==='resume'&&tracking?.id)return recoverAttempt(tracking.id);if(!s||busyRef.current||archive||editing||(historyOpen&&type!=='save'))return;busyRef.current=true;setBusy(true);setError('');keys.current.clear();
  if(type==='pause'||type==='reset'||type==='hover'){keyboardRef.current=false;setKeyboard(false)}
  try{
   // Apply hover, pause and reset after any input already on the wire.
   if(controlPending.current)await controlPending.current;
   if(!alive.current||session.current!==s)return false;
   const payload=JSON.stringify({requestId:randomUUID(),episode:s.state.episode,type,...extra});
   let data;try{data=await request('sessions/'+s.sessionId+'/commands',{method:'POST',body:payload},s.token)}catch{data=await request('sessions/'+s.sessionId+'/commands',{method:'POST',body:payload},s.token)}
   if(session.current===s){accept(data);if(type==='reset')sequence.current=0}if(['start','resume','reset'].includes(type))setNotice('');return true
  }catch(e){if(alive.current)setError((e as Error).message);return false}finally{busyRef.current=false;if(alive.current)setBusy(false)}
 }
 const tickFlight=state?.status==='running'&&(state.baseline||keyboard||touchArmed)&&!archive;
 useEffect(()=>{
  let cancelled=false,timer:ReturnType<typeof setTimeout>;
  async function poll(){
   const s=session.current;
   let delay=tickFlight?worldTickMs:100;
   if(s&&!archive){
    try{
     const query=tickFlight?'?afterTick='+s.state.tick:'';
     const data=await request('sessions/'+s.sessionId+query,{},s.token);
     if(!cancelled&&session.current===s){
      accept(data);
      if(tickFlight&&data.tickPolling&&data.state.status==='running')delay=0;
     }
    }catch(e){
     if(!cancelled&&session.current===s){
      keyboardRef.current=false;setKeyboard(false);keys.current.clear();
      if(e instanceof TrainingRequestError&&['world_process_exited','world_process_unavailable','world_worker_timeout'].includes(e.code)){
       session.current=null;enableTouch(false);setState({...s.state,status:'paused',velocity:[0,0,0],speed:0});
       if(s.history?.enabled)setNotice('运行进程已关闭。已保存的练习可在训练历史中恢复或回放。');
       else setError('临时训练已结束，请重新载入课程。');
      }else setError((e as Error).message);
     }
    }
   }
   if(!cancelled)timer=setTimeout(poll,delay);
  }
  void poll();return ()=>{cancelled=true;clearTimeout(timer)};
 },[archive,tickFlight]);
 useEffect(()=>{
  const controlled=new Set([...Object.values(bindings),...slowKeyCodes(bindings)]);
  function down(e:KeyboardEvent){
   if(!keyboardRef.current||session.current?.state.status!=='running'||!(e.target instanceof Element)||e.target.closest('input,select,textarea,[contenteditable=true]')||!controlled.has(e.code))return;
   e.preventDefault();
   if(e.code===bindings.hover){keys.current.clear();void command('hover');return}
   if(!keys.current.has(e.code)){keys.current.add(e.code);control(true)}
  }
  function up(e:KeyboardEvent){if(keys.current.delete(e.code))control(true)}
  function blur(){const manual=keyboardRef.current||keys.current.size>0||touchArmedRef.current;enableTouch(false);keys.current.clear();keyboardRef.current=false;setKeyboard(false);const s=session.current;if(manual&&s?.state.status==='running'&&!s.state.baseline)void command('hover')}
  function visibility(){if(document.hidden)blur()}
  function control(changed:boolean){
   const s=session.current;
   if(!alive.current||!s||s.state.status!=='running'||s.state.baseline||busyRef.current||(!keyboardRef.current&&!touchArmedRef.current))return;
   if(controlPending.current){
    if(changed)inputQueued.current=true;
    return;
   }
   const input=flightInput(keys.current,bindings,touchArmedRef.current?touchInput.current:zeroInput());
   // Held input expires on the server, so refresh it even without a new event.
   if(!changed&&!input.forward&&!input.right&&!input.up&&!input.yaw)return;
   const episode=s.state.episode;
   const payload={requestId:randomUUID(),episode,sequence:++sequence.current,type:'control',input};
   controlPending.current=request('sessions/'+s.sessionId+'/commands',{method:'POST',body:JSON.stringify(payload)},s.token)
    .then(data=>{if(session.current===s)accept(data)})
    .catch(e=>{
     if(!alive.current||session.current!==s||s.state.episode!==episode)return;
     keys.current.clear();keyboardRef.current=false;setKeyboard(false);enableTouch(false);setError((e as Error).message);
    })
    .finally(()=>{
     controlPending.current=null;
     if(inputQueued.current){
      inputQueued.current=false;inputChanged.current?.();
     }
    });
  }
  inputChanged.current=()=>control(true);
  const timer=setInterval(()=>control(false),120);window.addEventListener('keydown',down);window.addEventListener('keyup',up);window.addEventListener('blur',blur);document.addEventListener('visibilitychange',visibility);
  return ()=>{inputChanged.current=null;inputQueued.current=false;clearInterval(timer);window.removeEventListener('keydown',down);window.removeEventListener('keyup',up);window.removeEventListener('blur',blur);document.removeEventListener('visibilitychange',visibility)};
 },[archive,bindings]);
 useEffect(()=>{if(archive){setState(archive.frames[frame]);setEvents(archive.events.filter(e=>e.tick<=archive.frames[frame].tick));if(archiveOrigin==='server'&&archiveId)writeTrainingPointer({id:archiveId,mode:'replay',open:true,frame})}viewRef.current?.trajectory(archive?.frames||null,frame)},[archive,frame,archiveOrigin,archiveId,course]);
 useEffect(()=>{viewRef.current?.reference(replay.showReference&&replay.reference?.available?replay.reference.frames:null,replay.ghost?.position||null);viewRef.current?.collision(replay.collisionPosition)},[replay.showReference,replay.reference,replay.ghost?.position,replay.collisionPosition,course]);
 async function exportReport(){const s=session.current;if(archive){download(archive);return}if(!s)return;try{download(await request('sessions/'+s.sessionId+'/report',{},s.token))}catch(e){setError((e as Error).message)}}
 async function importReport(selected:File){
  try{if(selected.size>12*1024*1024)throw Error('训练记录不能超过 12 MB。');const value=validateReport(JSON.parse(await selected.text())) as Archive;keys.current.clear();setKeyboard(false);keyboardRef.current=false;generation.current++;const s=session.current;if(s)await releaseSession(s);session.current=null;setTracking(null);writeTrainingPointer(null);setHistoryOpen(false);setArchiveOrigin('local');setArchiveId(null);setNotice('');setCourse(value.course);setCourseReference(null);setBaseline(null);setPresetId(value.course.editableDraft?'@custom':value.course.id);setPlaying(false);setFrame(0);setArchive(value);setState(value.frames[0]);setEvents([]);setError('')}catch{setError('无法打开训练记录，请选择本功能导出的 JSON 文件（不超过 12 MB）。')}
 }
 async function openServerReplay(id:string,selectedFrame?:number,atEnd=false){
  try{
   const value=validateReport(await request('attempts/'+id+'/report',{},undefined,true)) as Archive;if(!alive.current)return false;
   const old=session.current;if(old)await releaseSession(old);if(!alive.current)return false;session.current=null;setTracking(null);keys.current.clear();keyboardRef.current=false;setKeyboard(false);setEditing(false);setPreview(null);setCourse(value.course);setCourseReference((value as any).courseReference||null);setPresetId(value.course.editableDraft?'@custom':value.course.id);setArchiveOrigin('server');setArchiveId(id);setNotice('');setPlaying(false);const index=selectedFrame===undefined?(atEnd?value.frames.length-1:0):Math.max(0,Math.min(value.frames.length-1,selectedFrame));setFrame(index);setArchive(value);setState(value.frames[index]);setEvents(value.events.filter(e=>e.tick<=value.frames[index].tick));writeTrainingPointer({id,mode:'replay',open:true,frame:index});setError('');return true;
  }catch(e){setError((e as Error).message);return false}
 }
 async function recoverAttempt(id:string){
  const requestId=randomUUID(),payload=JSON.stringify({requestId});busyRef.current=true;setBusy(true);keys.current.clear();keyboardRef.current=false;setKeyboard(false);
  try{
   let data:Session;try{data=await request('attempts/'+id+'/resume',{method:'POST',body:payload},undefined,true)}catch{data=await request('attempts/'+id+'/resume',{method:'POST',body:payload},undefined,true)}
   if(!alive.current){void disposeSession(data);return false}adopt(data);setHistoryOpen(false);setNotice('已恢复上次进度。点击继续训练后重新计时，键盘操控需重新启用。');setError('');return true;
  }catch(e){if(alive.current)setError((e as Error).message);return false}finally{busyRef.current=false;if(alive.current)setBusy(false)}
 }
 async function showHistory(){
  if(['running','countdown'].includes(session.current?.state.status||'')){const ok=await command('pause');if(!ok)return}setPlaying(false);setNotice('');setHistoryOpen(true);
 }
 useEffect(()=>{
  function leavePage(event:PageTransitionEvent){
   const s=session.current;
   if(!s)return;
   if(!s.history?.enabled){
    // A page in the back/forward cache still owns its session.
    if(!event.persisted)void disposeSession(s);
    return;
   }
   if(s.history.id)void request('sessions/'+s.sessionId+'/suspend',{method:'POST',keepalive:true,body:JSON.stringify({episode:s.state.episode})},s.token).catch(()=>{});
  }
  window.addEventListener('pagehide',leavePage);return ()=>window.removeEventListener('pagehide',leavePage);
 },[]);
 async function close(){
  keys.current.clear();keyboardRef.current=false;setKeyboard(false);setBusy(true);
  try{const s=session.current;if(s)await releaseSession(s);session.current=null;const pointer=readTrainingPointer();if(pointer)writeTrainingPointer({...pointer,open:false});onClose()}catch(e){setError((e as Error).message);setBusy(false)}
 }
 useEffect(()=>{
  if(onFly&&session.current&&state?.status==='running'&&!archive&&course?.id===initialDraft?.id)onFly();
 },[state?.status,archive,course,initialDraft,onFly]);
 const currentScore=course&&state?calculateScore(course,state):null;
 const running=state?.status==='running',active=!archive&&(running||state?.status==='countdown'),replaying=!!archive,hasFinished=state?.status==='completed'||state?.status==='failed';
 useEffect(()=>{if(!active)setMoreOpen(false)},[active]);
 const gate=state?.nextGate;
 const altitudeHint=gate&&(Math.abs(gate.heightError)<.05?'高度对齐':
  (gate.heightError>0?'上升 ':'下降 ')+Math.abs(gate.heightError).toFixed(1)+' m');
 return <dialog ref={dialog} tabIndex={-1} className="dt-panel" aria-labelledby="dt-title" onCancel={e=>{e.preventDefault();close()}} style={{margin:0,padding:0,border:0,width:'100vw',maxWidth:'none',height:'100dvh',maxHeight:'none'}}>
  <style>{styles}</style>
  <header className="dt-header" data-flying={active}><div className="dt-title"><Drone size={28}/><div><h1 id="dt-title">场景试飞</h1><p>{course?.name||'试飞记录与回放'}</p></div></div>
   <div className="dt-actions"><button onClick={()=>void close()}><ArrowLeft size={16}/>{returnLabel}</button>
    {!replaying&&(active||state?.status==='paused')&&<button className="dt-primary"
     disabled={busy||!ready||editing||historyOpen} onClick={()=>void command(active?'pause':'resume')}>
     {active?<Pause size={16}/>:<Play size={16}/>} {active?'暂停训练':'继续训练'}
    </button>}
    <div className="dt-more" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setMoreOpen(false)}}
     onKeyDown={e=>{if(e.key==='Escape'&&moreOpen){e.preventDefault();e.stopPropagation();setMoreOpen(false);moreTrigger.current?.focus()}}}>
     {active&&<button ref={moreTrigger} className="dt-more-toggle" aria-expanded={moreOpen}
      aria-controls="dt-secondary" onClick={()=>setMoreOpen(value=>!value)}>更多</button>}
     <div className="dt-secondary" id="dt-secondary" data-open={moreOpen} onClick={()=>setMoreOpen(false)}>
      {!replaying&&<button disabled={busy||!state||editing||historyOpen} onClick={()=>void command('reset')}><ArrowCounterClockwise size={16}/>重置</button>}
    <button disabled={!course||busy||active||state?.status==='paused'||replaying||historyOpen} aria-pressed={editing} onClick={()=>{if(editing)cancelEditor();else{setEditing(true);setView('orbit')}}}>{editing?'返回训练':'编辑课程'}</button>
    <button ref={historyTrigger} disabled={busy||editing||account.loading} aria-pressed={historyOpen} onClick={()=>{if(historyOpen)setHistoryOpen(false);else void showHistory()}}>训练历史</button>
    <button disabled={!state||busy||editing} onClick={()=>void exportReport()}><DownloadSimple size={16}/>导出记录</button><button disabled={active||busy||editing} onClick={()=>file.current?.click()}><UploadSimple size={16}/>打开回放</button>
     </div>
    </div>
   </div>
  </header>
  {error&&<div role="alert" className="dt-alert">{error}{!historyOpen&&!tracking?.error&&(course||initialDraft||initialReference)&&<button disabled={busy} onClick={()=>void create(presetId,course?.editableDraft??initialDraft??undefined,courseReference??initialReference)}>重新载入课程</button>}</div>}
  {notice&&<div className="dt-notice" role="status">{notice}</div>}
  {tracking?.error&&<div className="dt-alert" role="alert">{tracking.error==='history_full'?'训练历史已满。删除旧记录后可重试保存。':'保存失败，最新进度仍保留在当前会话。可重试保存或导出当前记录。'}<button disabled={busy} onClick={()=>void command('save')}>重试保存</button></div>}
  <div className={"dt-body"+(archive?" dt-replay-body":"")+(editing?" dt-editing":historyOpen?" dt-history-open":"")}>
   <section data-touch-enabled={touchArmed} className="dt-stage" aria-label="训练视图" data-training-status={state?.status} data-training-next={state?.next}><div className="dt-canvas" ref={host} data-ready={ready}/>
    <div className="dt-views" aria-label="视角">{[['first','第一人称'],['follow','跟随'],['top','俯视'],['orbit','场景总览']].map(([value,label])=><button key={value} aria-pressed={view===value} onClick={()=>setView(value)}>{label}</button>)}<button onClick={()=>viewRef.current?.resetCamera()} disabled={view!=='orbit'}>复位视角</button>{!replaying&&!editing&&!historyOpen&&<button disabled={!running||busy||!!state?.baseline} aria-pressed={touchArmed} onClick={async()=>{if(touchArmed){enableTouch(false);await command('hover')}else if(await command('hover'))enableTouch(true)}}>触屏操控</button>}</div>
    {touchArmed&&<TouchFlightControls onInput={acceptTouch} onHover={()=>void command('hover')} onClose={()=>{enableTouch(false);void command('hover')}}/>}
    {(!ready||!state||['ready','countdown','paused'].includes(state.status)||hasFinished)&&!replaying&&!editing&&!historyOpen&&<div className="dt-curtain"><div>
     <h2>{!course&&!busy?'打开试飞记录':!ready||!state?'正在准备训练场':state.status==='countdown'?String(Math.ceil(state.countdown)):statuses[state.status]}</h2>
     <p>{!course&&!busy?'从训练历史中选择记录，或打开本地回放文件。':!ready||!state?'载入场馆、器材与飞行配置。':state.status==='ready'?'从起飞点出发，按编号穿过金色器材。'+(course?.finish?'完成穿环后进入终点球。':'')+'先看基准飞行或开始手动训练。':state.status==='paused'?'计时已停止。继续后，手动飞行需重新启用键盘操控。':hasFinished?(currentScore?.completed?`计分用时 ${currentScore.adjustedSeconds.toFixed(2)} 秒（含碰撞加时 ${currentScore.penaltySeconds.toFixed(2)} 秒）。原用时 ${state.elapsed.toFixed(2)} 秒，碰撞 ${state.collisions} 次。`:`用时 ${state.elapsed.toFixed(2)} 秒，完成 ${state.next}/${state.progress}，碰撞 ${state.collisions} 次。`):`倒计时结束后起飞至 ${course?.takeoffHeight} 米。`}</p>
     {ready&&state?.status==='ready'&&<div className="dt-start-actions"><button className="dt-primary" disabled={busy} onClick={()=>void command('start')}>开始手动训练</button><button disabled={busy||baseline?.available===false} onClick={async()=>{if(await command('baseline',{enabled:true}))await command('start')}}>观看基准飞行</button></div>}
     {hasFinished&&<div className="dt-start-actions"><button className="dt-primary" disabled={busy} onClick={()=>void command('reset')}>再练一次</button><button onClick={async()=>{const s=session.current;if(s)try{const value=await request('sessions/'+s.sessionId+'/report',{},s.token);setKeyboard(false);keyboardRef.current=false;setCourse(value.course);setArchiveOrigin(value.history?.id?'server':'local');setArchiveId(value.history?.id||null);setFrame(0);setArchive(value);setPlaying(true)}catch(e){setError((e as Error).message)}}}>回看本次训练</button></div>}
    </div></div>}
    <div className="dt-status"><span>{editing?'编辑预览 · 尚未应用':replaying?(archiveOrigin==='server'?'回放 · 服务器记录':archiveOrigin==='deleted'?'回放 · 已删除记录':'回放 · 本地记录'):state?statuses[state.status]:busy?'连接中':'试飞记录'}{state?.baseline&&!replaying&&!editing?' · 基准飞行':''}</span><span>{editing?<><strong>{visualCourse?.gates.find(g=>g.id===selectedEquipment)?.name||'选择器材'}</strong> · 调整位置与方向</>:gate?<><strong>{gate.name}</strong>
     {running||replaying?<span className="dt-gate-guide">距环 {gate.distance.toFixed(1)} m · {altitudeHint}</span>:' · 按箭头方向穿越'}</>:hasFinished?'本轮训练已结束':'按顺序穿过器材'}</span></div>
   </section>
  {archive&&<DroneReplayToolbar replay={replay} disabled={busy} onNewTraining={()=>void create(presetId,course?.editableDraft,courseReference)}/>}
   <aside className="dt-sidebar" aria-label={historyOpen?'训练历史列表':editing?'课程编辑':'训练信息'}>{historyOpen?<DroneHistoryPanel authenticated={account.authenticated} currentId={archiveId||tracking?.id||null} onClose={()=>setHistoryOpen(false)} onReplay={id=>openServerReplay(id)} onResume={recoverAttempt} onExport={async id=>download(await request('attempts/'+id+'/report',{},undefined,true))} onDeleted={id=>{if(readTrainingPointer()?.id===id)writeTrainingPointer(null);if(archiveId===id){setArchiveOrigin('deleted');setNotice('服务器记录已删除，当前回放仍可导出。')}}}/>:editing&&course?<DroneCourseEditor course={course} reference={courseReference} onPreview={previewCourse} onCancel={cancelEditor} onApply={async(draft,reference)=>{const ok=await create('@custom',draft,reference);if(ok)cancelEditor();return !!ok}}/>:<>{archive&&<DroneReplayAnalysis replay={replay}/>}<h2>训练课程</h2>
    {!archive&&course&&tracking&&<p className="dt-save-state" role="status">{tracking?.enabled?tracking.deleted?'这次历史记录已删除':tracking.error?'最新进度尚未保存':tracking.finalized?'成绩已自动保存到服务器':tracking.savedAt?'进度自动保存中 · 上次 '+new Date(tracking.savedAt).toLocaleTimeString('zh-CN'):'开始后自动保存到服务器':'未登录 · 当前记录可导出，登录后新练习会自动保存'}</p>}
    {baseline?.available===false&&<p className="dt-field-help">{baseline.reason}。</p>}
    {courseReference&&<p className="dt-field-help">固定版本 v{courseReference.version} · 后续编辑不会改变本次训练。</p>}
    {course?.difficulty&&<p className="dt-field-help">难度：{difficultyName(course.difficulty)}</p>}<p className="dt-field-help">飞行模型：{course?.flightModel?'简化多旋翼动力学 v1':'运动学 kinematic-3d-v1'}{course?.navigation?' · 绕障规划已启用':''}</p>{course?.navigation&&<p className="dt-field-help">蓝色虚线为规划路线，紫色实线为实际轨迹。</p>}
    <dl className="dt-metrics"><div><dt>用时 / 秒</dt><dd>{state?.elapsed.toFixed(2)||'0.00'}</dd></div><div><dt>完成</dt><dd>{state?.next||0} / {course?.sequence.length||'—'}</dd></div><div><dt>速度 / m/s</dt><dd>{state?.speed.toFixed(1)||'0.0'}</dd></div><div><dt>高度 / m</dt><dd>{state?.position[1].toFixed(2)||'—'}</dd></div><div><dt>碰撞</dt><dd>{state?.collisions||0}</dd></div><div><dt>漏环 / 逆向</dt><dd>{state?.misses||0} / {state?.wrongDirection||0}</dd></div></dl>
    {currentScore&&<section className="dt-score-summary" aria-label="碰撞计分"><h3>{currentScore.completed?'本轮计分用时':'当前计分用时'}</h3><p className="dt-score-time">{currentScore.adjustedSeconds.toFixed(2)} <span>秒</span></p><p className="dt-field-help">原用时 {currentScore.rawSeconds.toFixed(2)} 秒 · 碰撞 {currentScore.collisions}×{currentScore.collisionPenaltySeconds}＝加时 {currentScore.penaltySeconds.toFixed(2)} 秒</p><p className="dt-field-help">计时＋碰撞加时 v1 · {currentScore.completed?'课程完成，成绩已形成':'尚未完成，仅供过程查看'}</p></section>}
    {!replaying&&<FlightKeySettings bindings={bindings} disabled={active||busy||keyboard||touchArmed} onChange={next=>{setBindings(next);keys.current.clear();try{localStorage.setItem('3dbox-drone-bindings-v1',JSON.stringify(next))}catch{setNotice('快捷键已应用，本浏览器无法保存设置。')}}}/>}{course?.sensors&&!replaying&&<DroneSensorPreview key={String(session.current?.sessionId)+':'+String(state?.episode)} enabled={!!session.current&&!busy} load={async()=>{const s=session.current;if(!s)throw Error('训练会话不可用');return request('sessions/'+s.sessionId+'/observations',{},s.token)}}/>}
    {gate&&<p className="dt-next">下一环距 {gate.distance.toFixed(1)} m · {altitudeHint}</p>}
    <ol className="dt-route" aria-label="穿环顺序">{course?.sequence.map((id,i)=><li key={id} aria-current={i===state?.next?'step':undefined} data-passed={i<(state?.next||0)}><span>{i+1}. {course.gates.find(g=>g.id===id)?.name}</span><span>{i<(state?.next||0)?'已通过':i===state?.next?'下一环':'待通过'}</span></li>)}</ol>{course?.finish&&<p className="dt-next">{state?.next===course.sequence.length?'前往终点球完成训练':'穿环后到达独立终点'} · 半径 {course.finish.radius} m</p>}
    <div className="dt-help">{!replaying&&<><button aria-pressed={keyboard} disabled={!running||busy||replaying} onClick={()=>{if(!keyboard){enableTouch(false);void command('hover').then(ok=>{if(ok&&alive.current){keyboardRef.current=true;setKeyboard(true);dialog.current?.focus()}})}else{keyboardRef.current=false;setKeyboard(false);keys.current.clear();void command('hover')}}}>{keyboard?'停止键盘操控':'启用键盘操控'}</button><button disabled={!running||busy||replaying} onClick={()=>void command('hover')}>立即悬停</button>
     <p><kbd>{keyName(bindings.forward)}</kbd> <kbd>{keyName(bindings.back)}</kbd> 前后 · <kbd>{keyName(bindings.left)}</kbd> <kbd>{keyName(bindings.right)}</kbd> 左右<br/><kbd>{keyName(bindings.up)}</kbd> <kbd>{keyName(bindings.down)}</kbd> 升降 · <kbd>{keyName(bindings.yawLeft)}</kbd> <kbd>{keyName(bindings.yawRight)}</kbd> 转向<br/><kbd>{bindingName('slow',bindings)}</kbd> 慢速 · <kbd>{keyName(bindings.hover)}</kbd> 悬停</p>
     <p>按键相对机头方向。松键减速；切换窗口自动悬停。触屏设备可打开视图上方的触屏操控，支持同时按住多个方向。</p></>}
     <label className="dt-toggle"><input type="checkbox" checked={roof} onChange={e=>setRoof(e.target.checked)}/>{course?.sceneDocument?'显示标记为剖开的对象':'显示屋顶（总览与俯视自动剖开）'}</label><label className="dt-toggle"><input type="checkbox" checked={envelope} onChange={e=>setEnvelope(e.target.checked)}/>显示机体碰撞球 · 半径 {course?.drone.radius||.25} m</label>
    </div>
    {!!events.length&&<><h2>训练事件</h2><ul className="dt-event-list">{events.slice(-8).reverse().map((e,i)=><li key={e.tick+'-'+e.type+'-'+i}><span>{eventNames[e.type]||e.type}{e.gateId?' · '+course?.gates.find(g=>g.id===e.gateId)?.name:''}</span>{replaying?<button onClick={()=>replay.seekEvent(e)}>{Number(e.time).toFixed(2)} s</button>:<span>{Number(e.time).toFixed(2)} s</span>}</li>)}</ul></>}
    <p>时限 {course?.timeLimitSeconds||180} 秒。{course?.sceneDocument?'世界边界、障碍设施与器材边框参与碰撞；装饰模型只作外观。':'场馆围网、屋架和器材边框均有碰撞；开口可通行。'}</p>
   </>}</aside>
  </div>
  <input type="file" accept=".json,application/json" ref={file} hidden onChange={e=>{const f=e.target.files?.[0];if(f)void importReport(f);e.target.value=''}}/>
  <span className="dt-sr" role="status" aria-live="polite">{editing?'课程编辑预览':state?statuses[state.status]:''}</span>
 </dialog>;
}
