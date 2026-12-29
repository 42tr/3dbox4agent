import {formatTick} from './event-replay';
import {useState} from 'react';
import {ClockCounterClockwise} from '@phosphor-icons/react';
import type {ReplayView,ReplayRequest} from './event-replay';

export type ReplayFocus={kind:'issues'}|{kind:'task';id:string;name:string}|{kind:'event';id:number;group?:Set<number>};
type Props={
 active?:boolean;view?:ReplayView;focus?:ReplayFocus;clearFocus?:()=>void;returnToTask?:()=>void;
 unit?:'frame'|'tick';changeUnit?:(unit:'frame'|'tick')=>void;
 navigate:(request:ReplayRequest)=>void;diagnostics:()=>void;importFile?:()=>void;exportFile?:()=>void;exportWindow?:()=>void;
};
export function EventReplayPanel({active=true,view,focus,clearFocus,returnToTask,navigate,unit='frame',changeUnit,diagnostics,importFile,exportFile,exportWindow}:Props){
 const [query,setQuery]=useState('');
 const [level,setLevel]=useState(focus?.kind==='issues'?'issues':'all');
 const [page,setPage]=useState(0);
 if(!active)return null;
 if(!view)return <p className="mc-chain-empty">快照记录尚未载入。</p>;
 const global=view.scope==='global';
 const search=query.trim().toLocaleLowerCase();
 const tick=/^t\+\d+$/.test(search)?Number(search.slice(2)):null;
 const rows=global?view.events.filter(e=>{
  if(focus?.kind==='event')return focus.group?.has(e.id)??e.id===focus.id;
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
 return <section className="mc-replay-panel" aria-label="事件与快照回放">
  {view.notice&&<p className="mc-replay-notice" role="status">{view.notice}</p>}
  <div className="mc-replay-controls">
   <span className="mc-replay-position" title={formatTick(view.tick)}>
    {view.imported?'导入':view.observer?'只读':''}快照 {view.frame+1}/{view.frames}
   </span>
   <details className="mc-replay-tools">
    <summary>回放工具与说明</summary>
    <label>步进单位 <select aria-label="回放步进单位" value={unit} onChange={e=>changeUnit?.(e.target.value as 'frame'|'tick')}>
     <option value="frame">逐快照</option><option value="tick">逐仿真步</option>
    </select></label>
    <p className="mc-chain-hint">逐仿真步跳至相邻步的最后一个快照。{global&&'列表覆盖整段保留记录。定位到首个含该事件的快照，缺帧时可能晚于事件发生时间。'}</p>
    <div className="mc-replay-navigation">
     <button className="mc-pill" onClick={diagnostics}>完整记录工具</button>
     {global&&<>
      <button className="mc-pill" disabled={!view.canImport||disabled} title={view.canImport?'导入已有快照进行只读播放，不改变在线世界':'请返回全局视图并等待操作完成。'} onClick={importFile}>导入回放</button>
      <button className="mc-pill" disabled={!view.canExport||disabled} onClick={exportFile}>导出回放</button>
      {view.windowFrames&&<button className="mc-pill" disabled={!view.canExport||disabled} onClick={exportWindow}>仅导出最近 {view.windowFrames} 帧</button>}
     </>}
    </div>
   </details>
   <p className="mc-chain-hint">{global&&view.frame<view.frames-1&&focus?.kind!=='event'&&'含后续事件。'}{view.observer?'定位不暂停服务端。':view.imported?'仅定位导入记录。':'回看时暂停运行。'}</p>
  </div>
  {view.historyNotice&&global&&<p className="mc-chain-hint">{view.historyNotice}</p>}
  {view.exportNotice&&global&&<p className="mc-replay-notice" role="status">{view.exportNotice}</p>}
  {view.fileNotice&&global&&<p className="mc-chain-hint" role="status">{view.fileNotice}</p>}
  {view.offline&&<p className="mc-replay-notice">服务不可用，仅查看已收到的保留快照。</p>}
  {!global?<p className="mc-chain-empty">设备观察不提供全局事件，可逐快照回看。</p>:<>
   {focus&&focus.kind!=='issues'&&<div className="mc-replay-focus">
    <strong>{focus.kind==='task'?focus.name:focus.group?'此处有 '+rows.length+' 条事件':'所选事件'}</strong>
    {focus.kind==='task'&&<button type="button" className="mc-pill" onClick={returnToTask}>返回任务链</button>}
    <button type="button" className="mc-pill" onClick={clearFocus}>全部事件</button>
   </div>}
   {focus?.kind!=='event'&&<div className="mc-chain-filters">
    <input aria-label="查找回放事件" value={query} placeholder="事件、ID 或 T+步数" onChange={e=>{setQuery(e.target.value);setPage(0)}}/>
    <select aria-label="回放事件级别" value={level} onChange={e=>{setLevel(e.target.value);setPage(0)}}>
     <option value="all">全部级别</option><option value="issues">警告和错误</option><option value="info">信息</option>
     <option value="success">成功</option><option value="warning">警告</option><option value="error">错误</option>
    </select>
    <small>{rows.length===view.events.length?'':rows.length+'/'}{view.events.length} 条</small>
    {(query||level!=='all')&&<button className="mc-pill" onClick={()=>{setQuery('');setLevel('all');setPage(0)}}>清除事件筛选</button>}
   </div>}
   <ol className="mc-replay-events" aria-label="保留事件记录">
    {shown.map(e=><li key={e.id} className={e.level} data-current={e.frame===view.frame}>
     <code>{formatTick(e.tick)}{e.level==='warning'?' 警告':e.level==='error'?' 错误':''}</code>
     <div>
      <b>{e.message}</b>
      <small>{[e.seq!==undefined?'#'+e.seq:'',e.kind,e.agentId,e.taskId].filter(Boolean).join(' · ')}</small>
     </div>
     <button className="mc-pill" disabled={disabled} onClick={()=>navigate({...origin,kind:'event',id:e.id})}
      title={'定位到 '+formatTick(e.tick)} aria-label={'定位事件 '+e.message}><ClockCounterClockwise size={16}/></button>
    </li>)}
   </ol>
   {!rows.length&&<p className="mc-chain-empty">{view.events.length?'当前筛选下暂无事件。':'保留记录中暂无事件。'}</p>}
   {pages>1&&<div className="mc-replay-pages"><button className="mc-pill" disabled={current===0} onClick={()=>setPage(current-1)}>上一页事件</button><span>{current+1}/{pages}</span><button className="mc-pill" disabled={current===pages-1} onClick={()=>setPage(current+1)}>下一页事件</button></div>}
  </>}
 </section>;
}
