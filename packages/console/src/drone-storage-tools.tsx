import React,{useEffect,useRef,useState} from 'react';
import {DownloadSimple,Trash} from '@phosphor-icons/react';
import {trainingRequest} from './drone-training-client';
import type {AttemptSummary} from './drone-training-types';
type Props={authenticated:boolean;items:AttemptSummary[];selected:string[];busy:boolean;onSelect:(ids:string[])=>void;onBusy:(value:boolean)=>void;onError:(value:string)=>void;onDeleted:(ids:string[])=>Promise<void>};
const mib=(n:number)=>(n/1048576).toFixed(2)+' MiB';
export function DroneStorageTools({authenticated,items,selected,busy,onSelect,onBusy,onError,onDeleted}:Props){
 const [usage,setUsage]=useState<any>(null),[usageError,setUsageError]=useState(''),[confirm,setConfirm]=useState(false),[message,setMessage]=useState(''),[loading,setLoading]=useState(false),epoch=useRef(0);
 useEffect(()=>{void load();return ()=>{epoch.current++}},[authenticated,items]);
 async function load(){const version=++epoch.current;setUsage(null);setUsageError('');if(!authenticated)return;setLoading(true);try{const value=await trainingRequest('storage',{},undefined,true);if(version===epoch.current)setUsage(value)}catch(e){if(version===epoch.current)setUsageError((e as Error).message)}finally{if(version===epoch.current)setLoading(false)}}
 async function batch(kind:'batch-export'|'batch-delete'){
  onBusy(true);onError('');setMessage('');const version=epoch.current;
  try{const records=items.filter(item=>selected.includes(item.id)).map(({id,revision})=>({id,revision}));const result=await trainingRequest('attempts/'+kind,{method:'POST',body:JSON.stringify({records})},undefined,true);if(version!==epoch.current)return;
   if(kind==='batch-export'){const url=URL.createObjectURL(new Blob([JSON.stringify(result)],{type:'application/json'})),link=document.createElement('a');link.href=url;link.download='drone-history-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);setMessage('已导出 '+records.length+' 条回放，服务器记录保留。')}
   else{setConfirm(false);onSelect([]);await onDeleted(result.deleted)}
  }catch(e){if(version===epoch.current)onError((e as Error).message)}finally{onBusy(false)}
 }
 const available=items.filter(item=>!item.active&&!item.inUse),history=usage?.history,courses=usage?.courses;
 return <details className="dt-storage-tools"><summary>存储与批量管理</summary><div role="region" aria-label="存储与批量管理">
  {loading&&<p role="status">正在读取存储容量…</p>}{usageError&&<p role="alert">{usageError}<button disabled={busy} onClick={()=>void load()}>重试读取容量</button></p>}
  {history&&<><p>历史 {history.count} / {history.maxAttempts} 条 · 压缩记录 {mib(history.bytes)} / {mib(history.maxBytes)}</p><meter aria-label="训练历史容量" min={0} max={history.maxBytes} value={history.bytes}/>{(history.count>=history.maxAttempts*.9||history.bytes>=history.maxBytes*.9)&&<p role="status">历史容量接近上限，建议先导出再删除不需要的记录。</p>}<p>课程 {courses.courses} / {courses.maxCourses} 门 · 版本 {courses.versions} / {courses.maxVersions} 个</p><p>训练数据库占用 {mib(history.diskBytes+courses.diskBytes)}。删除后额度立即释放，数据库文件可能保留空闲页。</p></>}
  <p>已选 {selected.length} 条。仅选择本页未被训练会话使用的记录；课程和模型会保留。完整迁移请使用备份工具。</p>
  <div className="dt-history-tools"><button disabled={busy||!available.length} onClick={()=>{onSelect(available.map(item=>item.id));setConfirm(false)}}>选择本页可清理记录</button><button disabled={busy||!selected.length} onClick={()=>{onSelect([]);setConfirm(false)}}>清除选择</button></div>
  <div className="dt-history-tools"><button disabled={busy||!selected.length} onClick={()=>void batch('batch-export')}><DownloadSimple size={14}/>导出所选</button><button disabled={busy||!selected.length} onClick={()=>setConfirm(true)}><Trash size={14}/>删除所选</button></div>
  {confirm&&<div className="dt-history-confirm"><p>删除所选 {selected.length} 条训练记录和回放？建议先导出。课程版本与模型保留。</p><button disabled={busy} onClick={()=>void batch('batch-delete')}>确认删除所选记录</button><button disabled={busy} onClick={()=>setConfirm(false)}>保留所选记录</button></div>}
  {message&&<p role="status">{message}</p>}
 </div></details>;
}
