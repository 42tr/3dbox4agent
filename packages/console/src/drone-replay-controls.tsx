import React,{useEffect,useMemo,useRef,useState} from 'react';
import {ArrowCounterClockwise,Play,Pause} from '@phosphor-icons/react';
import {collisionWindow,collisionPoint,frameAtTick,sampleBaseline,positionDifference,validateReference} from './drone-replay.mjs';
import {trainingRequest} from './drone-training-client';
import type {TrainingArchive,TrainingEvent} from './drone-training-types';

type Reference={courseHash?:string;engineHash?:string;available:boolean;reason?:string;elapsed?:number;frames?:{elapsed:number;position:number[]}[]};
type Window={start:number;end:number;at:number};
type ReplayProps={archive:TrainingArchive|null;frame:number;playing:boolean;setFrame:React.Dispatch<React.SetStateAction<number>>;setPlaying:React.Dispatch<React.SetStateAction<boolean>>};
export function useDroneReplay({archive,frame,playing,setFrame,setPlaying}:ReplayProps){
 const [speed,setSpeed]=useState(1),[storedClip,setClip]=useState<{archive:TrainingArchive;range:Window}|null>(null),[collisionIndex,setCollisionIndex]=useState(0);
 const [showReference,setShowReference]=useState(false),[reference,setReference]=useState<Reference|null>(null),[referenceStatus,setReferenceStatus]=useState('idle'),[referenceError,setReferenceError]=useState(''),[retry,setRetry]=useState(0);
 const clip=storedClip?.archive===archive?storedClip.range:null;
 const cache=useRef(new Map<string,Reference>());
 const collisions=useMemo(()=>archive?.events.filter(e=>e.type==='collision')||[],[archive]);
 const collision=collisions[collisionIndex]||null;
 useEffect(()=>{setSpeed(1);setClip(null);setCollisionIndex(0);setShowReference(false);setReference(null);setReferenceStatus('idle');setReferenceError('')},[archive]);
 useEffect(()=>{
  if(!archive||!showReference)return;
  let cancelled=false;
  async function load(){
   if(!archive)return;
   if(!archive.engineHash){setReferenceStatus('unavailable');setReferenceError('该记录未保存引擎指纹，无法生成同版本基准；仍可回放与慢放。');return}
   const key=archive.engineHash+':'+archive.courseHash;
   if(cache.current.has(key)){setReference(cache.current.get(key)!);setReferenceStatus('ready');return}
   setReferenceStatus('loading');setReferenceError('');setReference(null);
   try{
    const result=validateReference(await trainingRequest('replay-baseline',{method:'POST',body:JSON.stringify({course:archive.course,courseHash:archive.courseHash,engineHash:archive.engineHash})}),archive) as Reference;
    if(cancelled)return;
    if(cache.current.size>=8)cache.current.delete(cache.current.keys().next().value!);cache.current.set(key,result);setReference(result);setReferenceStatus('ready');
   }catch(e){if(!cancelled){setReferenceStatus('error');setReferenceError((e as Error).message)}}
  }
  void load();return ()=>{cancelled=true};
 },[archive,showReference,retry]);
 useEffect(()=>{
  if(!playing||!archive)return;
  const start=performance.now(),first=clip?.start||0,last=clip?.end??archive.frames.length-1,startTick=archive.frames[frame].tick;
  let raf:number;
  function advance(now:number){
   if(!archive)return;
   const tick=startTick+(now-start)*speed/50;
   if(tick>=archive.frames[last].tick){setFrame(last);setPlaying(false);return}
   setFrame(frameAtTick(archive.frames,tick,first,last));raf=requestAnimationFrame(advance);
  }
  raf=requestAnimationFrame(advance);return ()=>cancelAnimationFrame(raf);
 },[archive,playing,speed,clip]);
 useEffect(()=>{function hidden(){if(document.hidden)setPlaying(false)}document.addEventListener('visibilitychange',hidden);return ()=>document.removeEventListener('visibilitychange',hidden)},[]);
 const currentReference=archive&&reference?.courseHash===archive.courseHash&&reference?.engineHash===archive.engineHash?reference:null;
 const pose=archive?.frames[frame],ghost=showReference&&currentReference?.available&&pose&&!['ready','countdown'].includes(pose.status)?sampleBaseline(currentReference.frames,pose.elapsed):null;
 function seekEvent(event:TrainingEvent){if(!archive)return;setPlaying(false);setClip(null);setFrame(frameAtTick(archive.frames,event.tick));const index=collisions.indexOf(event);if(index>=0)setCollisionIndex(index)}
 function selectCollision(index:number){setCollisionIndex(index);if(collisions[index])seekEvent(collisions[index])}
 function slowCollision(){if(!archive||!collision)return;const window=collisionWindow(archive.frames,collision);setClip({archive,range:window});setSpeed(.25);setFrame(window.start);setPlaying(true)}
 function togglePlayback(){if(!archive)return;const end=clip?.end??archive.frames.length-1;if(!playing&&frame>=end)setFrame(clip?.start||0);setPlaying(!playing)}
 return {archive,frame,playing,speed,setSpeed,clip,clearClip:()=>{setPlaying(false);setClip(null)},collisions,collision,collisionIndex,selectCollision,slowCollision,togglePlayback,seekEvent,
  seek:(index:number)=>{setPlaying(false);setFrame(index)},showReference,setShowReference,reference:currentReference,referenceStatus,referenceError,retryReference:()=>setRetry(n=>n+1),
  ghost,difference:pose?positionDifference(pose.position,ghost):null,collisionPosition:archive&&collision?collisionPoint(archive.frames,collision):null};
}
type Controller=ReturnType<typeof useDroneReplay>;
export function DroneReplayAnalysis({replay:r}:{replay:Controller}){
 if(!r.archive)return null;
 const {course}=r.archive,collision=r.collision;
 function colliderName(id?:string){if(!id)return '未登记接触体';const gate=course.gates.find(g=>g.id===id||id.startsWith(g.id+'-'));if(gate)return gate.name;const names:Record<string,string>={'floor':'地面','roof-limit':'顶部边界','net-left':'左侧边界','net-right':'右侧边界','net-back':'后方边界','front-limit':'前方边界'};return names[id]||id}
 return <section className="dt-replay-analysis" aria-label="训练复盘">
  <h2>训练复盘</h2>
  <h3>碰撞复盘 · {r.collisions.length} 次</h3>
  {r.collisions.length?<>
   <label className="dt-field">选择碰撞<select aria-label="选择碰撞" value={r.collisionIndex} onChange={e=>r.selectCollision(Number(e.target.value))}>{r.collisions.map((e,i)=><option key={i} value={i}>{i+1}. {e.time.toFixed(2)} s · {colliderName(e.colliderId)}</option>)}</select></label>
   <button onClick={r.slowCollision}><Play size={15}/>慢放碰撞前后</button>
   <p className="dt-field-help">前后各 2 秒，以 0.25 倍速播放；到片段末尾自动暂停。红色球标记所选碰撞位置。</p>
   {collision&&<p className="dt-field-help">所选碰撞：{collision.time.toFixed(2)} s · {colliderName(collision.colliderId)}</p>}
  </>:<p className="dt-field-help">这段记录没有碰撞事件，可用时间轴检查穿环过程。</p>}
  <h3>基准航线对比</h3>
  <label className="dt-toggle"><input type="checkbox" checked={r.showReference} onChange={e=>r.setShowReference(e.target.checked)}/>显示同课程基准航线</label>
  {r.showReference&&<>
   {r.referenceStatus==='loading'&&<p role="status" className="dt-field-help">正在按本次记录的固定课程计算基准…</p>}
   {r.referenceError&&<p role="status" className="dt-field-help">{r.referenceError}{r.referenceStatus==='error'&&<button className="dt-reference-retry" onClick={r.retryReference}>重试对比</button>}</p>}
   {r.reference?.available===false&&<p role="status" className="dt-field-help">{r.reference.reason}。本次回放仍可正常播放。</p>}
   {r.reference?.available&&<>
    <p className="dt-trajectory-legend"><span className="dt-actual-line">本次轨迹（实线）</span><span className="dt-reference-line">基准航线（虚线）</span></p>
    <p className="dt-field-help">按起飞后用时对齐，空心青色球表示基准位置。位置差包含进度差异，不是偏离路线的距离。</p>
    <dl className="dt-comparison-metrics"><div><dt>同时间位置差 / m</dt><dd>{r.difference===null?'等待起飞':r.difference.toFixed(2)}</dd></div><div><dt>基准用时 / 秒</dt><dd>{r.reference.elapsed?.toFixed(2)}</dd></div></dl>
    {r.ghost?.finished&&<p className="dt-field-help">基准已完成，参考球停留在终点。</p>}
   </>}
  </>}
 </section>;
}
export function DroneReplayToolbar({replay:r,onNewTraining,disabled}:{replay:Controller;onNewTraining:()=>void;disabled:boolean}){
 if(!r.archive)return null;
 const {frames,events}=r.archive,min=r.clip?.start||0,max=r.clip?.end??frames.length-1;
 const names:Record<string,string>={collision:'碰撞',gate_passed:'通过器材',miss:'偏离开口',wrong_direction:'逆向穿越',wrong_order:'顺序错误',finish_reached:'到达终点'};
 return <div className="dt-replay" aria-label="训练回放" data-replay-frame={r.frame} data-replay-playing={r.playing} data-replay-clip={!!r.clip}>
  <div className="dt-replay-transport"><button onClick={r.togglePlayback}>{r.playing?<Pause size={15}/>:<Play size={15}/>} {r.playing?'暂停回放':'播放回放'}</button><label>回放速度<select aria-label="回放速度" value={r.speed} onChange={e=>r.setSpeed(Number(e.target.value))}>{[.25,.5,1,2].map(speed=><option key={speed} value={speed}>{speed}×</option>)}</select></label><label className="dt-timeline" htmlFor="dt-frame">回放进度<input id="dt-frame" type="range" min={min} max={max} value={r.frame} onChange={e=>r.seek(Number(e.target.value))}/></label><span>{frames[r.frame].elapsed.toFixed(2)} s</span><button disabled={disabled} onClick={onNewTraining}>返回新训练</button></div>
  <div className="dt-replay-context"><label className="dt-event-picker">定位事件<select aria-label="定位事件" value="" onChange={e=>{if(e.target.value!=='')r.seekEvent(events[Number(e.target.value)])}}><option value="">选择碰撞 / 穿环事件</option>{events.map((e,i)=>names[e.type]?<option key={i} value={i}>{e.time.toFixed(2)} s · {names[e.type]}</option>:null)}</select></label>{r.clip?<><span role="status">碰撞片段 · {frames[min].elapsed.toFixed(2)}–{frames[max].elapsed.toFixed(2)} s</span><button onClick={r.clearClip}><ArrowCounterClockwise size={14}/>退出片段</button></>:<span>整段回放 · {frames[frames.length-1].elapsed.toFixed(2)} s</span>}</div>
 </div>;
}
