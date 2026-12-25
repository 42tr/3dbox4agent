import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {CheckCircle,Stack, X} from '@phosphor-icons/react';
import Routes from '../../../scene-core/src/training-routes.js';
import {listTaskScenes,saveTaskScene,type TaskSceneInfo,type TaskSceneKind} from './task-scenes';

type Props={
 doc:any;training:boolean;close:()=>void;
 open?:(scene:TaskSceneInfo)=>void;
};

export function TaskSceneDialog({doc,training,close,open}:Props){
 const modal=useRef<HTMLDialogElement>(null),field=useRef<HTMLInputElement>(null);
 const [name,setName]=useState(doc.name as string);
 const agents=doc.entities.filter((e:any)=>e.kind==='agent').length;
 const hasWorld=agents&&doc.tasks.length;
 const [kind,setKind]=useState<TaskSceneKind>(doc.droneTraining&&(training||!hasWorld)?'training':'world');
 const [entries,setEntries]=useState<TaskSceneInfo[]>();
 const [error,setError]=useState(''),[pending,setPending]=useState(false);
 const [saved,setSaved]=useState<TaskSceneInfo>();
 const existing=entries?.find(row=>row.name===name.trim());
 const routes=Routes.routes(doc);
 const invalid=kind==='world'&&!hasWorld?'请先在「任务编排」中添加移动设备和任务，或在「训练」中配置无人机路线。'
  :kind==='training'&&!doc.droneTraining?.gates.length?'请先为当前路线添加圆环或方框。':'';
 useLayoutEffect(()=>{
  const node=modal.current!;
  node.showModal();field.current?.select();
  return ()=>node.close();
 },[]);
 useEffect(()=>{
  let alive=true;
  listTaskScenes().then(list=>{if(alive)setEntries(list)}).catch(e=>{if(alive)setError(e.message)});
  return ()=>{alive=false};
 },[]);
 async function submit(event:React.FormEvent){
  event.preventDefault();
  if(pending||!entries||invalid||!name.trim())return;
  setPending(true);setError('');
  try{setSaved(await saveTaskScene(doc,kind,name,existing?.id))}
  catch(e:any){setError(e.message)}
  finally{setPending(false)}
 }
 return <dialog ref={modal} className="se-task-scene-dialog" aria-labelledby="se-task-scene-title"
  onCancel={e=>{e.preventDefault();if(!pending)close()}} onKeyDown={e=>e.stopPropagation()}>
  <header>
   {saved?<CheckCircle size={22} color="#8dd8bb"/>:<Stack size={22} color="#c4b7fc"/>}
   <h2 id="se-task-scene-title">{saved?'已保存任务场景':'保存为任务场景'}</h2>
   <button type="button" aria-label="关闭" onClick={close} disabled={pending}><X size={16}/></button>
  </header>
  {saved?<div>
   <p role="status">「{saved.name}」已加入本浏览器的「我的任务场景」。</p>
   <p>在工作台打开「运行设置 → 任务场景」即可切换。后续编辑草稿不会改变这个版本。</p>
   <footer>
    <button type="button" autoFocus onClick={close}>继续搭建</button>
    {open&&<button type="button" className="se-primary" onClick={()=>open(saved)}>前往运行设置</button>}
   </footer>
  </div>:<form onSubmit={submit}>
   <label>任务场景名称
    <input ref={field} autoComplete="off" disabled={pending} required maxLength={100} value={name}
     onChange={e=>{setName(e.target.value);setError('')}}/>
   </label>
   {doc.droneTraining&&!!hasWorld&&<label>运行方式
    <select value={kind} disabled={pending} onChange={e=>{setKind(e.target.value as TaskSceneKind);setError('')}}>
     <option value="world">世界任务</option><option value="training">无人机训练</option>
    </select>
   </label>}
   <div className="se-task-scene-stat">{kind==='world'
    ?<>世界任务　{agents} 台设备 · {doc.tasks.length} 项任务{doc.world.taskFlow?' · 含任务编排':''}</>
    :<>无人机训练　{routes.length} 条路线 · 当前为{Routes.routeName(doc.droneTraining)}</>}
   </div>
   <p>保存当前布局、模型和任务配置，之后可在「运行设置 → 任务场景」中切换。仅保存在此浏览器。</p>
   {existing&&<p className="se-scene-warning">已有同名任务场景。更新会替换已保存的版本，当前运行不受影响。修改名称可另存一份。</p>}
   {(invalid||error)&&<p role="alert">{invalid||error}</p>}
   <footer>
    <button type="button" onClick={close} disabled={pending}>取消</button>
    <button type="submit" className="se-primary" disabled={pending||!entries||!name.trim()||!!invalid}>
     {pending?'正在保存…':existing?'更新任务场景':'保存任务场景'}
    </button>
   </footer>
  </form>}
 </dialog>;
}
