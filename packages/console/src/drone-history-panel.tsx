import React,{useEffect,useState,useRef} from 'react';
import {ArrowLeft,ArrowClockwise,Play,DownloadSimple,Trash} from '@phosphor-icons/react';
import {difficultyName} from '../../scene-core/src/training-options';
import {trainingRequest} from './drone-training-client';
import {DroneStorageTools} from './drone-storage-tools';
import {ManagedTrainingRuns} from './drone-managed-runs';
import {DroneLeaderboard} from './drone-leaderboard';
import type {AttemptSummary} from './drone-training-types';

type Props={authenticated:boolean;currentId:string|null;onReplay:(id:string)=>Promise<boolean>;onResume:(id:string)=>Promise<boolean>;onExport:(id:string)=>Promise<void>;onDeleted:(id:string)=>void;onClose:()=>void};
const outcomeNames:Record<string,string>={completed:'已完成',failed:'已超时',interrupted:'已重置',paused:'可恢复',cancelled:'已取消'};
const modeNames:Record<string,string>={manual:'手动训练',baseline:'基准演示',mixed:'混合操控'};
const defaultFilters={query:'',mode:'all',outcome:'all'};
export function DroneHistoryPanel({authenticated,currentId,onReplay,onResume,onExport,onDeleted,onClose}:Props){
 const [items,setItems]=useState<AttemptSummary[]>([]),[total,setTotal]=useState(0),[cursor,setCursor]=useState<string|null>(null),[next,setNext]=useState<string|null>(null),[previous,setPrevious]=useState<(string|null)[]>([]),[loading,setLoading]=useState(true),[pending,setPending]=useState(''),[error,setError]=useState(''),[confirm,setConfirm]=useState(''),[announcement,setAnnouncement]=useState('');
 const [selected,setSelected]=useState<string[]>([]);
 const [boardOpen,setBoardOpen]=useState(false),[runtimeOpen,setRuntimeOpen]=useState(false);
 const runtimeTrigger=useRef<HTMLButtonElement>(null);
 const [draftFilters,setDraftFilters]=useState(defaultFilters),[filters,setFilters]=useState(defaultFilters),[totalAll,setTotalAll]=useState(0);
 const filtered=!!filters.query||filters.mode!=='all'||filters.outcome!=='all';
 const boardTrigger=useRef<HTMLButtonElement>(null);
 const deleteButtons=useRef(new Map<string,HTMLButtonElement>());
 const alive=useRef(true),generation=useRef(0),heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{heading.current?.focus({preventScroll:true});return ()=>{alive.current=false}},[]);
 async function load(before=cursor){
  const epoch=++generation.current;setSelected([]);if(!authenticated){setItems([]);setTotal(0);setTotalAll(0);setConfirm('');setLoading(false);setError('');return}setLoading(true);setError('');
  try{const params=new URLSearchParams({limit:'20',...filters});if(before)params.set('before',before);const page=await trainingRequest('attempts?'+params,{},undefined,true);if(alive.current&&epoch===generation.current){setItems(page.attempts);setTotal(page.total);setTotalAll(page.totalAll??page.total);setNext(page.next)}}catch(e){if(alive.current&&epoch===generation.current)setError((e as Error).message)}finally{if(alive.current&&epoch===generation.current)setLoading(false)}
 }
 useEffect(()=>{void load(cursor)},[cursor,authenticated,currentId,filters]);
 function selectFilters(next:typeof defaultFilters){setDraftFilters(next);setFilters({...next,query:next.query.trim()});setPrevious([]);setCursor(null);setConfirm('');setAnnouncement('')}
 async function action(id:string,run:()=>Promise<unknown>){setPending(id);setError('');setAnnouncement('');try{await run()}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setPending('')}}
 async function remove(item:AttemptSummary){
  await trainingRequest('attempts/'+item.id,{method:'DELETE',body:JSON.stringify({expectedRevision:item.revision})},undefined,true);onDeleted(item.id);setConfirm('');await load();if(alive.current){setAnnouncement('已删除“'+item.courseName+'”的训练记录');heading.current?.focus({preventScroll:true})}
 }
 if(runtimeOpen)return <section className="dt-history"><button className="dt-history-board-back" onClick={()=>{setRuntimeOpen(false);requestAnimationFrame(()=>runtimeTrigger.current?.focus())}}><ArrowLeft size={14}/>返回训练历史</button><ManagedTrainingRuns authenticated={authenticated} onReplay={async id=>{const ok=await onReplay(id);if(ok)onClose();return ok}}/></section>;
 if(boardOpen)return <section className="dt-history"><button className="dt-history-board-back" onClick={()=>{setBoardOpen(false);requestAnimationFrame(()=>boardTrigger.current?.focus())}}><ArrowLeft size={14}/>返回训练历史</button><DroneLeaderboard authenticated={authenticated} initialAttemptId={currentId} onReplay={async id=>{const ok=await onReplay(id);if(ok)onClose();return ok}}/></section>;
 return <section className="dt-history" aria-labelledby="dt-history-title">
  <div className="dt-history-heading"><h2 id="dt-history-title" ref={heading} tabIndex={-1}>训练历史</h2><button onClick={onClose}><ArrowLeft size={14}/>返回训练信息</button></div>
  <p role="status">{filtered?'筛选结果 '+total+' / 共 '+totalAll:'共 '+total} 次练习。恢复后先暂停，点击继续训练才会计时。</p>
  {authenticated&&<DroneStorageTools authenticated={authenticated} items={items} selected={selected} busy={!!pending||loading} onSelect={setSelected} onBusy={value=>setPending(value?'batch':'')} onError={setError} onDeleted={async ids=>{ids.forEach(onDeleted);setPrevious([]);setCursor(null);await load(null);setAnnouncement('已删除 '+ids.length+' 条训练记录');heading.current?.focus({preventScroll:true})}}/>}
  {authenticated&&<details className="dt-history-filters"><summary>筛选记录{filtered?' · 已应用':''}</summary><form onSubmit={e=>{e.preventDefault();selectFilters(draftFilters)}}><fieldset disabled={!!pending||loading}>
   <label className="dt-field">课程名称包含<input aria-label="课程名称包含" maxLength={80} value={draftFilters.query} onChange={e=>setDraftFilters({...draftFilters,query:e.target.value})}/></label>
   <div className="dt-field-grid"><label className="dt-field">操控方式<select aria-label="操控方式" value={draftFilters.mode} onChange={e=>setDraftFilters({...draftFilters,mode:e.target.value})}><option value="all">全部方式</option>{Object.entries(modeNames).map(([value,name])=><option key={value} value={value}>{name}</option>)}</select></label><label className="dt-field">训练结果<select aria-label="训练结果" value={draftFilters.outcome} onChange={e=>setDraftFilters({...draftFilters,outcome:e.target.value})}><option value="all">全部结果</option>{Object.entries(outcomeNames).map(([value,name])=><option key={value} value={value}>{name}</option>)}</select></label></div>
   <div className="dt-history-tools"><button type="submit">应用筛选</button><button type="button" onClick={()=>selectFilters(defaultFilters)}>清除筛选</button></div>
  </fieldset></form></details>}
  <div className="dt-history-tools"><button ref={runtimeTrigger} disabled={!!pending} onClick={()=>setRuntimeOpen(true)}>运行管理</button><button ref={boardTrigger} disabled={!!pending} onClick={()=>setBoardOpen(true)}>成绩排行</button><button disabled={loading||!!pending||!authenticated} onClick={()=>void load()}><ArrowClockwise size={14}/>刷新列表</button>{cursor&&<button onClick={()=>{setPrevious([]);setCursor(null)}}>最新记录</button>}</div>
  {!authenticated&&<p role="status">登录后新开始的练习会自动保存到服务器；当前临时练习可先导出记录。</p>}
  {error&&<p role="alert" className="dt-editor-error">{error}</p>}
  {loading&&<p role="status">正在读取训练记录…</p>}
  {!loading&&authenticated&&!error&&!items.length&&<p role="status">{total?'本页记录已删除，可返回最新记录。':filtered?'没有符合筛选条件的记录，可清除筛选查看全部练习。':'暂无训练记录。开始一次练习后会自动保存，未完成的练习也可恢复。'}</p>}
  {announcement&&<p role="status" className="dt-save-state">{announcement}</p>}
  <ul className="dt-history-list" aria-label="训练记录" aria-busy={loading}>{items.map(item=><li key={item.id} data-attempt-id={item.id}>
   {authenticated&&<label className="dt-bulk-select"><input type="checkbox" aria-labelledby={'dt-record-select-'+item.id+' dt-record-name-'+item.id+' dt-record-time-'+item.id} disabled={!!pending||loading||item.active||item.inUse} checked={selected.includes(item.id)} onChange={e=>setSelected(e.target.checked?[...selected,item.id]:selected.filter(id=>id!==item.id))}/><span id={'dt-record-select-'+item.id}>选择此训练记录</span>{item.inUse?' · 会话使用中':''}</label>}
   <div className="dt-history-name"><h3 id={'dt-record-name-'+item.id}>{item.courseName}</h3><span>{item.active?'当前练习':outcomeNames[item.outcome]||item.outcome}</span></div>
   <p id={'dt-record-time-'+item.id} className="dt-history-meta">{new Date(item.createdAt).toLocaleString('zh-CN')} · {modeNames[item.mode]||item.mode}{item.courseReference?' · v'+item.courseReference.version:item.courseSource==='draft'?' · 草稿':''}</p>
   <p className="dt-history-result">完成 {item.passed}/{item.total} · {item.elapsed.toFixed(2)} 秒 · 碰撞 {item.collisions} 次</p>
   {item.difficulty&&<p className="dt-history-meta">难度：{difficultyName(item.difficulty)}</p>}
   {item.score&&<p className="dt-history-score">{item.score.completed?'计分用时 '+item.score.adjustedSeconds.toFixed(2)+' 秒':'未完成，尚未形成计分成绩'} · 碰撞加时 {item.score.penaltySeconds.toFixed(2)} 秒（每次 {item.score.collisionPenaltySeconds} 秒 · v1）</p>}
   {(item.misses+item.wrongDirection+item.wrongOrder)>0&&<p className="dt-history-meta">漏环 {item.misses} · 逆向 {item.wrongDirection} · 错序 {item.wrongOrder}</p>}
   {item.error&&<p className="dt-editor-error">尚未保存最新进度，请在训练窗口重试保存或导出。</p>}
   <div className="dt-history-actions"><button disabled={!!pending||loading} onClick={()=>void action(item.id,()=>onReplay(item.id))}><Play size={14}/>回放</button>{item.resumable&&<button disabled={!!pending||loading} onClick={()=>void action(item.id,()=>onResume(item.id))}>恢复练习</button>}<button disabled={!!pending||loading} onClick={()=>void action(item.id,()=>onExport(item.id))}><DownloadSimple size={14}/>导出</button><button ref={node=>{if(node)deleteButtons.current.set(item.id,node);else deleteButtons.current.delete(item.id)}} disabled={!!pending||loading||item.active} onClick={()=>setConfirm(item.id)}><Trash size={14}/>删除</button></div>
   {item.id===currentId&&<p className="dt-history-meta">正在查看这次练习。</p>}
   {confirm===item.id&&<div className="dt-history-confirm"><p>删除这次训练记录和回放？课程版本会保留。</p><button disabled={!!pending||loading} onClick={()=>void action(item.id,()=>remove(item))}>确认删除</button><button disabled={!!pending||loading} onClick={()=>{setConfirm('');requestAnimationFrame(()=>{const button=deleteButtons.current.get(item.id);if(button&&!button.disabled)button.focus();else heading.current?.focus()})}}>取消删除</button></div>}
  </li>)}</ul>
  {(previous.length>0||next)&&<div className="dt-history-pages"><button disabled={!previous.length||loading||!!pending} onClick={()=>{const stack=[...previous],last=stack.pop()!;setPrevious(stack);setCursor(last)}}>较新记录</button><button disabled={!next||loading||!!pending} onClick={()=>{setPrevious([...previous,cursor]);setCursor(next)}}>较早记录</button></div>}
 </section>;
}
