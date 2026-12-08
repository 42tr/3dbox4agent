import React,{useEffect,useRef,useState} from 'react';
import {ArrowClockwise,Trash} from '@phosphor-icons/react';
import {trainingRequest} from './drone-training-client';
import type {CourseRecord} from './drone-course-types';
type Row={id:string;name:string;revision:number;versionCount:number};
type Version={version:number;name:string;createdAt:string;courseHash:string};
type Props={currentId:string;refresh:number;disabled:boolean;onPending:(value:boolean)=>void;onOpen:(record:CourseRecord)=>void;onDeleted:(id:string)=>void};
export function DroneCourseLibrary({currentId,refresh,disabled,onPending,onOpen,onDeleted}:Props){
 const [rows,setRows]=useState<Row[]>([]),[id,setId]=useState(''),[versions,setVersions]=useState<Version[]>([]),[version,setVersion]=useState('');
 const [loading,setLoading]=useState(true),[versionLoading,setVersionLoading]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[confirm,setConfirm]=useState<Row|null>(null),[reload,setReload]=useState(0);
 const alive=useRef(true),generation=useRef(0),versionGeneration=useRef(0),deleteButton=useRef<HTMLButtonElement>(null),heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>()=>{alive.current=false;generation.current++;versionGeneration.current++},[]);
 useEffect(()=>{
  const epoch=++generation.current;setLoading(true);setError('');
  trainingRequest('courses',{},undefined,true).then(data=>{if(!alive.current||epoch!==generation.current)return;setRows(data.courses);setId(previous=>data.courses.some((r:Row)=>r.id===previous)?previous:data.courses.some((r:Row)=>r.id===currentId)?currentId:'')}).catch(e=>{if(alive.current&&epoch===generation.current){setError(e.message);setRows([]);setId('')}}).finally(()=>{if(alive.current&&epoch===generation.current)setLoading(false)});
 },[currentId,refresh,reload]);
 useEffect(()=>{
  const epoch=++versionGeneration.current;setVersions([]);setVersion('');setConfirm(null);if(!id){setVersionLoading(false);return}setVersionLoading(true);setError('');
  trainingRequest('courses/'+id+'/versions',{},undefined,true).then(data=>{if(!alive.current||epoch!==versionGeneration.current)return;setVersions(data.versions);setVersion(String(data.versions[0]?.version||''));setRows(current=>current.map(row=>row.id===id?{...row,revision:data.revision,versionCount:data.versions.length,name:data.versions[0]?.name||row.name}:row))}).catch(e=>{if(alive.current&&epoch===versionGeneration.current)setError(e.message)}).finally(()=>{if(alive.current&&epoch===versionGeneration.current)setVersionLoading(false)});
 },[id,refresh,reload]);
 const selected=rows.find(row=>row.id===id);
 async function open(){
  if(!id||!version)return;onPending(true);setError('');setMessage('');
  try{const record:CourseRecord=await trainingRequest('courses/'+id+'?version='+version,{},undefined,true);if(alive.current)onOpen(record)}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)onPending(false)}
 }
 async function remove(){
  if(!confirm)return;const target=confirm;onPending(true);setError('');setMessage('');
  try{
   const payload=JSON.stringify({expectedRevision:target.revision});let result;
   try{result=await trainingRequest('courses/'+target.id,{method:'DELETE',body:payload},undefined,true)}catch{result=await trainingRequest('courses/'+target.id,{method:'DELETE',body:payload},undefined,true)}
   if(!alive.current)return;setConfirm(null);setId('');setVersions([]);setRows(current=>current.filter(row=>row.id!==target.id));onDeleted(target.id);setMessage('已删除“'+target.name+'”及 '+result.removedVersions+' 个版本，训练记录和模型资产保留。');requestAnimationFrame(()=>heading.current?.focus({preventScroll:true}));setReload(n=>n+1);
  }catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)onPending(false)}
 }
 return <section className="dt-course-library" aria-labelledby="dt-library-title">
  <div className="dt-library-heading"><h3 id="dt-library-title" ref={heading} tabIndex={-1}>服务器课程库</h3><button aria-label="刷新课程库" disabled={disabled||loading||!!confirm} onClick={()=>{setReload(n=>n+1);setMessage('')}}><ArrowClockwise size={14}/></button></div>
  <fieldset disabled={disabled||loading||!!confirm}>
   <div className="dt-field"><label htmlFor="dt-server-course">服务器课程</label><select id="dt-server-course" value={id} onChange={e=>{versionGeneration.current++;setId(e.target.value);setVersions([]);setVersion('');setVersionLoading(!!e.target.value);setMessage('')}}><option value="">选择已保存课程</option>{rows.map(row=><option key={row.id} value={row.id}>{row.name} · v{row.revision}</option>)}</select></div>
   {id&&<label className="dt-field">课程版本<select aria-label="课程版本" value={version} disabled={versionLoading} onChange={e=>setVersion(e.target.value)}><option value="">{versionLoading?'正在读取版本…':'选择版本'}</option>{versions.map((v,i)=><option key={v.version} value={v.version}>v{v.version}{i===0?' · 最新':''} · {v.name}</option>)}</select></label>}
   <div className="dt-editor-buttons"><button disabled={!id||!version||versionLoading} onClick={()=>void open()}>打开服务器课程</button><button ref={deleteButton} disabled={!selected||versionLoading||!versions.length} onClick={()=>setConfirm(selected!)}><Trash size={14}/>删除课程</button></div>
  </fieldset>
  {loading&&<p role="status" className="dt-field-help">正在读取服务器课程…</p>}
  {!loading&&!error&&!rows.length&&<p role="status" className="dt-field-help">暂无服务器课程，可保存当前草稿。</p>}
  {version&&versions.find(v=>String(v.version)===version)&&<p className="dt-field-help">版本创建于 {new Date(versions.find(v=>String(v.version)===version)!.createdAt).toLocaleString('zh-CN')}。打开旧版本后保存会新增版本。</p>}
  {confirm&&<div className="dt-history-confirm"><p>删除课程“{confirm.name}”及全部 {confirm.versionCount} 个版本？已有练习、回放、当前草稿和模型资产保留。删除后无法从课程库恢复，可先打开需要的版本并导出。</p><button disabled={disabled} onClick={()=>void remove()}>确认删除课程</button><button disabled={disabled} onClick={()=>{setConfirm(null);requestAnimationFrame(()=>deleteButton.current?.focus())}}>取消删除课程</button></div>}
  {error&&<p role="alert" className="dt-editor-error">{error}</p>}
  {message&&<p role="status" className="dt-save-state">{message}</p>}
 </section>;
}
