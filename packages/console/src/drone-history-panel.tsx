import React,{useEffect,useState,useRef} from 'react';
import {ArrowLeft,ArrowClockwise,Play,DownloadSimple,Trash} from '@phosphor-icons/react';
import {trainingRequest} from './drone-training-client';
import type {AttemptSummary} from './drone-training-types';

type Props={authenticated:boolean;currentId:string|null;onReplay:(id:string)=>Promise<boolean>;onResume:(id:string)=>Promise<boolean>;onExport:(id:string)=>Promise<void>;onDeleted:(id:string)=>void;onClose:()=>void};
const outcomeNames:Record<string,string>={completed:'已完成',failed:'已超时',interrupted:'已重置',paused:'可恢复'};
const modeNames:Record<string,string>={manual:'手动训练',baseline:'基准演示',mixed:'混合操控'};
export function DroneHistoryPanel({authenticated,currentId,onReplay,onResume,onExport,onDeleted,onClose}:Props){
 const [items,setItems]=useState<AttemptSummary[]>([]),[total,setTotal]=useState(0),[cursor,setCursor]=useState<string|null>(null),[next,setNext]=useState<string|null>(null),[previous,setPrevious]=useState<(string|null)[]>([]),[loading,setLoading]=useState(true),[pending,setPending]=useState(''),[error,setError]=useState(''),[confirm,setConfirm]=useState(''),[announcement,setAnnouncement]=useState('');
 const deleteButtons=useRef(new Map<string,HTMLButtonElement>());
 const alive=useRef(true),generation=useRef(0),heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{heading.current?.focus({preventScroll:true});return ()=>{alive.current=false}},[]);
 async function load(before=cursor){
  if(!authenticated){setLoading(false);return}const epoch=++generation.current;setLoading(true);setError('');
  try{const page=await trainingRequest('attempts?limit=20'+(before?'&before='+encodeURIComponent(before):''),{},undefined,true);if(alive.current&&epoch===generation.current){setItems(page.attempts);setTotal(page.total);setNext(page.next)}}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current&&epoch===generation.current)setLoading(false)}
 }
 useEffect(()=>{void load(cursor)},[cursor,authenticated,currentId]);
 async function action(id:string,run:()=>Promise<unknown>){setPending(id);setError('');setAnnouncement('');try{await run()}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setPending('')}}
 async function remove(item:AttemptSummary){
  await trainingRequest('attempts/'+item.id,{method:'DELETE',body:JSON.stringify({expectedRevision:item.revision})},undefined,true);onDeleted(item.id);setConfirm('');await load();if(alive.current){setAnnouncement('已删除“'+item.courseName+'”的训练记录');heading.current?.focus({preventScroll:true})}
 }
 return <section className="dt-history" aria-labelledby="dt-history-title">
  <div className="dt-history-heading"><h2 id="dt-history-title" ref={heading} tabIndex={-1}>训练历史</h2><button onClick={onClose}><ArrowLeft size={14}/>返回训练信息</button></div>
  <p>共 {total} 次练习。恢复后先暂停，点击继续训练才会计时。</p>
  <div className="dt-history-tools"><button disabled={loading||!!pending||!authenticated} onClick={()=>void load()}><ArrowClockwise size={14}/>刷新列表</button>{cursor&&<button onClick={()=>{setPrevious([]);setCursor(null)}}>最新记录</button>}</div>
  {!authenticated&&<p role="status">登录后新开始的练习会自动保存到服务器；当前临时练习可先导出记录。</p>}
  {error&&<p role="alert" className="dt-editor-error">{error}</p>}
  {loading&&<p role="status">正在读取训练记录…</p>}
  {!loading&&authenticated&&!error&&!items.length&&<p role="status">{total?'本页记录已删除，可返回最新记录。':'暂无训练记录。开始一次练习后会自动保存，未完成的练习也可恢复。'}</p>}
  {announcement&&<p role="status" className="dt-save-state">{announcement}</p>}
  <ul className="dt-history-list" aria-label="训练记录">{items.map(item=><li key={item.id} data-attempt-id={item.id}>
   <div className="dt-history-name"><h3>{item.courseName}</h3><span>{item.active?'当前练习':outcomeNames[item.outcome]||item.outcome}</span></div>
   <p className="dt-history-meta">{new Date(item.createdAt).toLocaleString('zh-CN')} · {modeNames[item.mode]||item.mode}{item.courseReference?' · v'+item.courseReference.version:item.courseSource==='draft'?' · 草稿':''}</p>
   <p className="dt-history-result">完成 {item.passed}/{item.total} · {item.elapsed.toFixed(2)} 秒 · 碰撞 {item.collisions} 次</p>
   {(item.misses+item.wrongDirection+item.wrongOrder)>0&&<p className="dt-history-meta">漏环 {item.misses} · 逆向 {item.wrongDirection} · 错序 {item.wrongOrder}</p>}
   {item.error&&<p className="dt-editor-error">尚未保存最新进度，请在训练窗口重试保存或导出。</p>}
   <div className="dt-history-actions"><button disabled={!!pending} onClick={()=>void action(item.id,()=>onReplay(item.id))}><Play size={14}/>回放</button>{item.resumable&&<button disabled={!!pending} onClick={()=>void action(item.id,()=>onResume(item.id))}>恢复练习</button>}<button disabled={!!pending} onClick={()=>void action(item.id,()=>onExport(item.id))}><DownloadSimple size={14}/>导出</button><button ref={node=>{if(node)deleteButtons.current.set(item.id,node);else deleteButtons.current.delete(item.id)}} disabled={!!pending||item.active} onClick={()=>setConfirm(item.id)}><Trash size={14}/>删除</button></div>
   {item.id===currentId&&<p className="dt-history-meta">正在查看这次练习。</p>}
   {confirm===item.id&&<div className="dt-history-confirm"><p>删除这次训练记录和回放？课程版本会保留。</p><button disabled={!!pending} onClick={()=>void action(item.id,()=>remove(item))}>确认删除</button><button disabled={!!pending} onClick={()=>{setConfirm('');requestAnimationFrame(()=>{const button=deleteButtons.current.get(item.id);if(button&&!button.disabled)button.focus();else heading.current?.focus()})}}>取消删除</button></div>}
  </li>)}</ul>
  {(previous.length>0||next)&&<div className="dt-history-pages"><button disabled={!previous.length||loading} onClick={()=>{const stack=[...previous],last=stack.pop()!;setPrevious(stack);setCursor(last)}}>较新记录</button><button disabled={!next||loading} onClick={()=>{setPrevious([...previous,cursor]);setCursor(next)}}>较早记录</button></div>}
 </section>;
}
