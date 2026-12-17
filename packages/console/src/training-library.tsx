import React,{useState} from 'react';
import Routes from '../../scene-core/src/training-routes';
import {activeDraft} from '../../world/src/drone-training/scene-course';
import {localScenes,manageLocalTraining} from './scene-editor/storage';
import {parseCourseCode} from './training-sharing';
import type {FlightDraft,CourseReference} from './drone-course-types';

type Row={id:string;document:any;updatedAt:string};
type Props={disabled:boolean;document:any;onRefresh:(rows:Row[])=>void;open:(id:string,courseId:string)=>void;play:(draft?:FlightDraft,reference?:CourseReference)=>Promise<void>};

export function TrainingLibrary({disabled,document,onRefresh,open,play}:Props){
 const [rows,setRows]=useState<Row[]>([]),[id,setId]=useState(''),[route,setRoute]=useState('');
 const [query,setQuery]=useState(''),[code,setCode]=useState(''),[title,setTitle]=useState('');
 const [action,setAction]=useState(''),[message,setMessage]=useState(''),[pending,setPending]=useState(false);
 // The open document may still be inside the editor's autosave delay.
 const projects=[...(document.droneTraining?[{id:document.id,document,updatedAt:''}]:[]),...rows.filter(row=>row.id!==document.id)];
 const visible=projects.filter(r=>r.document.name.toLowerCase().includes(query.trim().toLowerCase()));
 const selected=visible.find(r=>r.id===id)??visible[0];
 const active=selected?.id===document.id;
 const routes=selected?Routes.routes(selected.document):[];
 const current=routes.find((t:any)=>t.courseId===route)??routes[0];
 function reset(){setAction('');setRoute('');setMessage('')}
 async function perform(fn:()=>Promise<void>){
  setPending(true);setMessage('');
  try{await fn()}catch(e){setMessage((e as Error).message)}finally{setPending(false)}
 }
 async function refresh(){
  const all=await localScenes.list();
  onRefresh(all);
  const local=all.filter((r:Row)=>r.document?.droneTraining);
  setRows(local);reset();
 }
 async function change(){
  if(!selected||active&&action!=='copy')return;
  if(action==='copy'){
   const copy=Routes.fork(selected.document);
   copy.name=title.trim();
   await localScenes.save(copy);
   setId(copy.id);setQuery('');
  }else{
   await manageLocalTraining(selected.id,selected.updatedAt,action==='delete'?'delete':'rename',title);
   setId(action==='delete'?'':selected.id);setQuery('');
  }
  await refresh();
  setMessage(action==='delete'?'已移除本地工程':action==='copy'?'已创建独立副本':'训练场已改名');
 }
 async function train(){
  if(!selected)return;
  const source=active?structuredClone(selected):await localScenes.read(selected.id);
  if(!source||source.updatedAt!==selected.updatedAt)throw Error('训练场已更改，请刷新后选择');
  Routes.activate(source.document,current.courseId);
  const draft=activeDraft(source.document);
  await play(draft);
 }
 return <details className="dt-build-course dt-local-training" onToggle={ev=>{if(ev.currentTarget.open)void perform(refresh)}}>
  <summary>我的训练场</summary>
  <fieldset disabled={pending||disabled}>
   <label>课程分享码<input aria-label="输入课程分享码" value={code} placeholder="粘贴同一服务器的分享码" onChange={e=>setCode(e.target.value)}/></label>
   <button disabled={!code.trim()} onClick={()=>void perform(async()=>{
    const ref=parseCourseCode(code);
    if(!ref)throw Error('分享码格式不正确，请粘贴完整的课程分享码');
    await play(undefined,ref);
   })}>打开分享课程</button>
   <h3>本机工程 · {projects.length}</h3>
   <input type="search" placeholder="搜索训练场" aria-label="搜索训练场" value={query} onChange={e=>{reset();setId('');setQuery(e.target.value)}}/>
   <button onClick={()=>void perform(refresh)}>刷新训练场列表</button>
   {selected?<><label>本地训练场<select aria-label="本地训练场" value={selected.id} onChange={e=>{reset();setId(e.target.value)}}>
    {visible.map(row=><option key={row.id} value={row.id}>{row.document.name}</option>)}
   </select></label>
   <label>练习路线<select aria-label="练习路线" value={current.courseId} onChange={e=>setRoute(e.target.value)}>
    {routes.map((t:any)=><option key={t.courseId} value={t.courseId}>{Routes.routeName(t)} · {t.gates.length} 件</option>)}
   </select></label>
   <div className="dt-local-buttons">
    <button className="dt-primary" disabled={!current.gates.length} onClick={()=>void perform(train)}>开始练习</button>
    <button onClick={()=>open(selected.id,current.courseId)}>编辑训练场</button>
   </div>
   <div className="dt-local-buttons">
    <button disabled={active} aria-label="重命名训练场" onClick={()=>{setAction('rename');setTitle(selected.document.name)}}>改名</button>
    <button aria-label="复制训练场" onClick={()=>{setAction('copy');setTitle(selected.document.name.slice(0,97)+' 副本')}}>复制</button>
    <button disabled={active} aria-label="删除训练场" onClick={()=>setAction('delete')}>删除</button>
   </div>
   {active&&<p>当前工程可在顶部改名。删除前请先切换工程。</p>}
   {action&&<>
    {action==='delete'?<p>确认删除「{selected.document.name}」的整个本机工程？包括对象、任务和全部路线，无法撤销。服务器版本和训练历史保留。</p>:
     <label>训练场名称<input value={title} maxLength={100} onChange={e=>setTitle(e.target.value)}/></label>}
    <button disabled={action!=='delete'&&!title.trim()} onClick={()=>void perform(change)}>{action==='delete'?'确认删除本地工程':action==='copy'?'创建训练场副本':'保存训练场名称'}</button>
    <button onClick={()=>setAction('')}>取消</button>
   </>}
   </>:<p>{projects.length?'没有匹配的训练场':'本机暂无训练场，可新建空白训练场或跟随搭建教程练习。'}</p>}
  </fieldset>
  {message&&<p role="status">{message}</p>}
 </details>;
}
