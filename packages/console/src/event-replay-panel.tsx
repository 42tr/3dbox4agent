import {formatTick} from './event-replay';
import React,{useState} from 'react';
import {ArrowLeft,ArrowRight,ClockCounterClockwise} from '@phosphor-icons/react';
import type {ReplayView,ReplayRequest} from './event-replay';

export type ReplayFocus={kind:'issues'}|{kind:'task';id:string;name:string}|{kind:'event';id:number};
type Props={
 active?:boolean;view?:ReplayView;focus?:ReplayFocus;clearFocus?:()=>void;returnToTask?:()=>void;
 navigate:(request:ReplayRequest)=>void;diagnostics:()=>void;importFile?:()=>void;exportFile?:()=>void;
};
export function EventReplayPanel({active=true,view,focus,clearFocus,returnToTask,navigate,diagnostics,importFile,exportFile}:Props){
 const [query,setQuery]=useState('');
 const [level,setLevel]=useState(focus?.kind==='issues'?'issues':'all');
 const [page,setPage]=useState(0);
 const [unit,setUnit]=useState<'frame'|'tick'>('frame');
 if(!active)return null;
 if(!view)return <p className="mc-chain-empty">快照记录尚未载入。</p>;
 const global=view.scope==='global';
 const search=query.trim().toLocaleLowerCase();
 const tick=/^t\+\d+$/.test(search)?Number(search.slice(2)):null;
 const rows=global?view.events.filter(e=>{
  if(focus?.kind==='event')return e.id===focus.id;
  if(focus?.kind==='task'&&e.taskId!==focus.id)return false;
  const issue=e.level==='warning'||e.level==='error';
  if(level==='issues'&&!issue)return false;
  if(level!=='all'&&level!=='issues'&&level!==e.level)return false;
  if(tick!==null)return e.tick===tick;
  return !search||[e.message,e.kind,e.agentId,e.taskId,String(e.seq??'')].some(s=>s?.toLocaleLowerCase().includes(search));
 }):[];
 const pages=Math.max(1,Math.ceil(rows.length/30)),current=Math.min(page,pages-1),shown=rows.slice(current*30,(current+1)*30);
 const disabled=view.busy||view.pending||!view.frames;
 const origin={key:view.key,scope:view.scope,base:view.base};
 const step=(direction:1|-1)=>navigate({...origin,kind:'step',direction,mode:unit});
 return <section className="mc-replay-panel" aria-label="事件与快照回放">
  <div className="mc-chain-header">
   <span>事件回放 <code>{formatTick(view.tick)}</code></span>
   <small>{view.imported?'导入记录':view.observer?'只读世界记录':'当前运行记录'} · 快照 {view.frame+1}/{view.frames}</small>
  </div>
  {view.notice&&<p className="mc-replay-notice" role="status">{view.notice}</p>}
  <div className="mc-replay-controls">
   <div className="mc-replay-navigation">
    <select aria-label="回放步进单位" value={unit} onChange={e=>setUnit(e.target.value as 'frame'|'tick')}>
     <option value="frame">逐快照</option><option value="tick">逐仿真步</option>
    </select>
    <button className="mc-pill" disabled={disabled||view.frame===0} onClick={()=>step(-1)}><ArrowLeft size={13}/> 上一个</button>
    <button className="mc-pill" disabled={disabled||view.frame===view.frames-1} onClick={()=>step(1)}>下一个 <ArrowRight size={13}/></button>
    <button className="mc-pill" disabled={disabled||view.frame===view.frames-1} onClick={()=>navigate({...origin,kind:'latest'})}>最新快照</button>
   </div>
   <details className="mc-replay-tools">
    <summary>回放工具与说明</summary>
    <p className="mc-chain-hint">逐仿真步会跳到相邻一步的最后保留快照，同一步可能有多个版本。{global&&'事件列表覆盖整段保留记录，可能包含当前快照之后的事件。定位会跳到首个包含该事件的快照，采样或缺帧时可能晚于事件发生时间。'}</p>
    <div className="mc-replay-navigation">
     <button className="mc-pill" onClick={diagnostics}>完整记录工具</button>
     {global&&<>
      <button className="mc-pill" disabled={!view.canImport||disabled} title={view.canImport?'导入已有快照进行只读播放，不改变在线世界':'请返回全局视图并等待操作完成。'} onClick={importFile}>导入回放</button>
      <button className="mc-pill" disabled={!view.canExport||disabled} onClick={exportFile}>导出回放</button>
     </>}
    </div>
   </details>
   <p className="mc-chain-hint">{global&&view.frame<view.frames-1&&focus?.kind!=='event'&&'含当前快照之后的保留事件。'}{view.observer?'定位不会暂停服务端世界。':view.imported?'仅在导入的记录中定位。':'运行中定位历史快照会先暂停。'}</p>
  </div>
  {view.fileNotice&&global&&<p className="mc-chain-hint" role="status">{view.fileNotice}</p>}
  {view.offline&&<p className="mc-replay-notice">服务不可用，仅查看已收到的保留快照。</p>}
  {!global?<p className="mc-chain-empty">设备观察不提供全局事件记录，可逐快照查看本机历史，或返回全局观察。</p>:<>
   {focus&&focus.kind!=='issues'&&<div className="mc-replay-focus">
    <strong>{focus.kind==='task'?focus.name:'所选事件'}</strong>
    {focus.kind==='task'&&<button type="button" className="mc-pill" onClick={returnToTask}>返回任务链</button>}
    <button type="button" className="mc-pill" onClick={clearFocus}>全部事件</button>
   </div>}
   {focus?.kind!=='event'&&<div className="mc-chain-filters">
    <label>查找<input aria-label="查找回放事件" value={query} placeholder="事件、ID 或 T+步数" onChange={e=>{setQuery(e.target.value);setPage(0)}}/></label>
    <label>级别<select aria-label="回放事件级别" value={level} onChange={e=>{setLevel(e.target.value);setPage(0)}}>
     <option value="all">全部级别</option><option value="issues">警告和错误</option><option value="info">信息</option>
     <option value="success">成功</option><option value="warning">警告</option><option value="error">错误</option>
    </select></label>
    <small>{rows.length}/{view.events.length} 条</small>
    {(query||level!=='all')&&<button className="mc-pill" onClick={()=>{setQuery('');setLevel('all');setPage(0)}}>清除事件筛选</button>}
   </div>}
   <ol className="mc-replay-events" aria-label="保留事件记录">
    {shown.map(e=><li key={e.id} className={e.level}>
     <div><code>{formatTick(e.tick)}{e.seq!==undefined?' · #'+e.seq:''}{e.level==='warning'?' · 警告':e.level==='error'?' · 错误':''}</code>
      <b>{e.message}</b><small>{[e.kind,e.agentId,e.taskId].filter(Boolean).join(' · ')}</small>
     </div>
     <button className="mc-pill" disabled={disabled} onClick={()=>navigate({...origin,kind:'event',id:e.id})} aria-label={'定位事件 '+e.message}><ClockCounterClockwise size={14}/> 定位</button>
    </li>)}
   </ol>
   {!rows.length&&<p className="mc-chain-empty">{view.events.length?'当前筛选下暂无事件。':'保留记录中暂无事件。'}</p>}
   {pages>1&&<div className="mc-replay-pages"><button className="mc-pill" disabled={current===0} onClick={()=>setPage(current-1)}>上一页事件</button><span>{current+1}/{pages}</span><button className="mc-pill" disabled={current===pages-1} onClick={()=>setPage(current+1)}>下一页事件</button></div>}
  </>}
 </section>;
}
