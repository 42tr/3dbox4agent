import React,{useEffect,useMemo,useRef,useState} from 'react';
import {ArrowClockwise,ArrowCounterClockwise,ArrowLeft,CaretRight,CheckCircle,Copy,DownloadSimple,Eye,Flask,FolderOpen,GitBranch,NotePencil,Plus,Robot,Trash,UploadSimple,WarningCircle} from '@phosphor-icons/react';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {catalogue,fresh,issues,protocol,readDefinition,readPrivate,type Draft,type Library,type Modify,type Pin} from './model';
import {Bindings,privateFile,refs,type Incoming} from './bindings';
import {Graph,Sources,type EditorProps} from './graph';
import {Inspector} from './inspector';
import {Workbench,useWorkbenchSession} from './workbench';
import {Publication} from './publish';
import {BatchWorkspace} from './batches';
import {saveFile} from './api';
import {useEditHistory} from '../edit-history';
import css from './studio.css';

export function Shell({children,exit,busy=false,history}:{children:React.ReactNode;exit:()=>void;busy?:boolean;history?:(redo:boolean)=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const el=ref.current!;el.showModal();return()=>el.close();
  },[]);
  return <dialog className="ev-studio" aria-label="Agent 试题" ref={ref}
    onKeyDown={e=>{
      e.stopPropagation();
      if(history&&(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'&&!/^(INPUT|TEXTAREA)$/.test((e.target as HTMLElement).tagName)){
        e.preventDefault();if(!busy)history(e.shiftKey);
      }
    }} onCancel={e=>{e.preventDefault();if(!busy)exit()}}>
    <style>{css}</style>{children}
  </dialog>;
}

function load(key:string,doc:any,lib:Library,preset?:Draft) {
  try{
    const {active,items}=JSON.parse(localStorage.getItem(key)||'{}');
    if(Array.isArray(items)&&items.length){
      const drafts:Draft[]=items.map(item=>readPrivate(item));
      const changes=new Map<string,Incoming>();
      for(const [i,d] of drafts.entries()){
        const labels=items[i].labels;
        if(JSON.stringify(refs(d,lib))!==JSON.stringify(labels))changes.set(d.id,{draft:d,labels,same:true});
      }
      return {entries:drafts,current:drafts.find(d=>d.id===active)||drafts[0],error:'',changes};
    }
  }catch{
    const d=fresh(doc,lib,'extract');
    return {entries:[d],current:d,error:'本地存储不可用或草稿无法解析。未覆盖已有数据，请导出私有草稿。'};
  }
  const d=preset??fresh(doc,lib,'extract');
  return {entries:[d],current:d,error:''};
}
type Page='quick'|'edit'|'check'|'runs'|'history';
type Pane='sources'|'graph'|'inspector';
type Props={doc:any;quick?:boolean;preset?:Draft;insertVehicle?:()=>string|undefined;selected?:string;save:(signal:AbortSignal)=>Promise<string>;back:()=>void;locate:(id:string)=>void;flow:()=>void;viaFlow:boolean;addDevice?:()=>void};
export function EvaluationStudio({doc,quick,preset,insertVehicle,save,back,locate,selected,flow,viaFlow,addDevice}:Props) {
  const lib=useMemo(()=>catalogue(doc),[doc]);
  const key='3dbox:survey-drafts:'+doc.id;
  const [initial]=useState(()=>load(key,doc,lib,preset));
  const [d,update]=useState(initial.current),[entries,setEntries]=useState(initial.entries);
  const [page,setPage]=useState<Page>(quick?'quick':'edit'),[pane,show]=useState<Pane>('graph');
  const [pin,setPin]=useState<Pin>('overview'),[busy,setBusy]=useState(false);
  const [saved,setSaved]=useState(initial.error);
  const [notice,setNotice]=useState(''),[allErrors,expand]=useState(false);
  const [release,setRelease]=useState('');
  const workbench=useWorkbenchSession(release);
  const lastPage=useRef<Page>('quick');
  const [incoming,review]=useState<Incoming>();
  const pending=initial.changes?.get(d.id);
  const [menu,showMenu]=useState(false);
  const file=useRef<HTMLInputElement>(null);
  const history=useEditHistory<Draft>(80);
  useEffect(()=>{
    if(initial.error)return;
    try{
      localStorage.setItem(key,JSON.stringify({active:d.id,items:entries.map(v=>{
        const item=privateFile(v,lib,doc.id);
        return {...item,labels:initial.changes?.get(v.id)?.labels??item.labels};
      })}));
      setSaved('');
    }catch{setSaved('本地存储失败，请导出私有草稿。')}
  },[d,entries,key]);
  const errors=useMemo(()=>issues(d,lib),[d,lib]);
  function replace(next:Draft){
    setRelease('');update(next);setEntries(entries.map(v=>v.id===next.id?next:v));setNotice('');
  }
  const modify:Modify=edit=>{
    const next=structuredClone(d);
    edit(next);
    if(JSON.stringify(d)===JSON.stringify(next))return;
    history.record(d);
    replace(next);
  };
  function travel(redo:boolean){
    if(page!=='edit'&&page!=='quick')return;
    const next=history.move(d,redo);
    if(next)replace(next);
  }
  function select(p:Pin){
    setPage('edit');setPin(p);show('inspector');expand(false);showMenu(false);
  }
  function change(item:Draft,list:Draft[]){
    history.clear();
    setRelease('');update(item);setEntries(list);setPin('overview');setNotice('');show('graph');showMenu(false);expand(false);
  }
  function add(item:Draft){change(item,[item,...entries])}
  async function importDraft(f?:File){
    if(!f)return;
    setBusy(true);setNotice('');showMenu(false);
    try{
      if(f.size>262144)throw Error('文件过大，请选择 256 KB 以内的草稿或定义。');
      const json=JSON.parse(await f.text());
      if(json?.format===protocol){
        add(await readDefinition(json,doc,lib));
        setNotice('已核对场景版本并还原试题定义。此副本可独立编辑。');
        return;
      }
      const item=readPrivate(json);
      review({draft:{...item,id:randomUUID()},labels:json.labels,same:json.scene_id===doc.id});
    }catch(e:any){setNotice(e instanceof SyntaxError?'文件不是有效的 JSON。请选择私有草稿或试题定义。':e.message)}
    finally{setBusy(false)}
  }
  const activePin=pin.startsWith('edit-')&&!d.extra.some(t=>pin==='edit-'+t.id)?'overview':pin;
  const editor:EditorProps={lib,d,pin:activePin,select,modify,errors,locate,selected,addDevice};
  const open=(p:Page)=>{
    if(p==='check'&&pending){setPage('edit');review({...pending,draft:d});return}
    if(p==='history'&&page!=='history')lastPage.current=page;
    setPage(p);showMenu(false);expand(false);setNotice('');
  };
  function rebind(item:Draft){
    review(undefined);
    if(item.id!==d.id)add(item);
    else{
      initial.changes?.delete(d.id);
      if(JSON.stringify(item)===JSON.stringify(d))replace(item);
      else modify(next=>Object.assign(next,item));
    }
    setNotice('已保存引用。发布前请重新核对派生版本。');
  }
  const spatial=quick&&!incoming&&page!=='edit'&&page!=='history';
  return <Shell busy={busy} exit={()=>incoming?review(undefined):menu?showMenu(false):back()} history={incoming?undefined:travel}>
    {!spatial&&<div className="ev-head">
      <button disabled={busy} onClick={back}><ArrowLeft size={16}/>{viaFlow?'返回自动流程':'返回场景'}</button>
      <div className="ev-title"><Robot weight="duotone" size={22}/><strong>{quick?'测试我的 Agent':'Agent 试题'}</strong><small title={doc.name}>{doc.name}</small></div>
      <div className="ev-steps">{([[quick?(page==='history'&&lastPage.current==='runs'&&release?'runs':'quick'):'edit',quick?'返回 3D 测试':'设计试题'],['check','校题与发布'],[quick?'history':'runs','批次与复盘']] as const).map(([id,label],i)=>
        <button key={id} aria-current={page===id||id==='quick'&&page==='edit'?'step':undefined} disabled={busy||!!incoming} onClick={()=>open(id)}><span aria-hidden="true">{i+1}</span>{label}</button>)}</div>
      <span className="ev-grow"/><span className="ev-saved">{saved?'未保存':'本机草稿已保存'}</span>
    </div>}
    {saved&&<div className="ev-alert" role="alert">{saved}</div>}
    {notice&&<div className="ev-note" role="status">{notice}<button onClick={()=>setNotice('')}>知道了</button></div>}
    {incoming&&<Bindings incoming={incoming} lib={lib} accept={rebind} cancel={()=>review(undefined)}/>}
    {!incoming&&pending&&page!=='runs'&&<div className="ev-note">场景中引用的对象或作业有变更。<button onClick={()=>review({...pending,draft:d})}>核对变化</button></div>}
    {spatial&&<Workbench session={workbench} editor={editor} insertVehicle={insertVehicle} busy={busy} setBusy={setBusy} saved={saved}
      page={page} back={back} open={open} release={release} save={save} history={()=>open('history')}
      published={id=>{setRelease(id);open('runs')}} advanced={()=>open('edit')} start={()=>add(fresh(doc,lib,'blank'))}/>}
    {!incoming&&page==='edit'&&<>
      <div className="ev-toolbar">
        <select aria-label="切换试题草稿" value={d.id} onChange={e=>change(entries.find(x=>x.id===e.target.value)!,entries)}>
          {entries.map(v=><option key={v.id} value={v.id}>{v.name||'未命名试题'}</option>)}
        </select>
        <button aria-expanded={menu} onClick={()=>showMenu(!menu)}><FolderOpen size={16}/>草稿</button>
        <input ref={file} type="file" hidden accept=".json" aria-label="导入试题文件" onChange={e=>{void importDraft(e.target.files?.[0]);e.target.value=''}}/>
        <button className="ev-icon" aria-label="撤销试题编辑" title="撤销" disabled={!history.canUndo} onClick={()=>travel(false)}><ArrowCounterClockwise size={17}/></button>
        <button className="ev-icon" aria-label="重做试题编辑" title="重做" disabled={!history.canRedo} onClick={()=>travel(true)}><ArrowClockwise size={17}/></button>
        <div className="ev-split"/>
        <button className="ev-quiet" onClick={()=>select('overview')}><NotePencil/>题面与设备</button>
        <button className="ev-quiet" onClick={()=>select('cases')}>用例与预算</button>
        <button className="ev-quiet" onClick={()=>select('proof')}>验收规则</button>
        <span className="ev-grow"/>
        <button className="ev-view" onClick={()=>select('public')} aria-label="Agent 视角" title="Agent 视角"><Eye size={16}/><span>Agent 视角</span></button>
        <button className="ev-primary" onClick={()=>open('check')}><Flask size={16}/>去校题</button>
      </div>
      {menu&&<div className="ev-menu" onClick={()=>showMenu(false)}>
        <button onClick={()=>add(fresh(doc,lib,'blank'))}><Plus/>空白试题</button>
        <button onClick={()=>add(fresh(doc,lib,'tasks'))}><Plus/>从作业创建</button>
        <button disabled={!doc.world.taskFlow} onClick={()=>add(fresh(doc,lib,'extract'))}><GitBranch/>从已有流程提取</button>
        <button onClick={()=>add({...d,id:randomUUID(),name:d.name.slice(0,52)+' · 副本'})}><Copy/>复制为新草稿</button>
        <button onClick={()=>review({draft:d,labels:pending?.labels||refs(d,lib),same:true})}>重新绑定引用</button>
        <button onClick={()=>file.current?.click()}><UploadSimple/>导入私有草稿或定义</button>
        <button onClick={()=>saveFile(d.name+'.private.json',privateFile(d,lib,doc.id))}><DownloadSimple/>导出私有草稿</button>
        <small>包含种子和验收配置，勿发给被测方。</small>
        <button onClick={()=>{if(window.confirm('删除本机草稿「'+d.name+'」？已发布的试题不受影响。')){
          const rest=entries.filter(v=>v.id!==d.id);if(!rest.length)rest.push(fresh(doc,lib,'blank'));
          change(rest[0],rest);
        }}}><Trash/>删除本机草稿</button>
      </div>}
      <div className="ev-smallnav">{([['sources','素材'],['graph','节点图'],['inspector','属性']] as const).map(([k,text])=>
        <button key={k} aria-pressed={pane===k} onClick={()=>show(k)}>{text}</button>)}</div>
      <div className="ev-body" data-pane={pane} onClick={()=>showMenu(false)}>
        <Sources {...editor}/><Graph {...editor}/><Inspector key={activePin} {...editor}/>
      </div>
      {allErrors&&errors.length>0&&<div className="ev-errors">{errors.map((e,i)=><button key={i} onClick={()=>select(e.pin)}>{e.text}<CaretRight/></button>)}</div>}
      <div className="ev-foot">
        {errors.length?<button className="ev-warning" aria-expanded={allErrors} onClick={()=>expand(!allErrors)}><WarningCircle/>{errors.length} 项待修复</button>:
          <span className="ev-good"><CheckCircle/>本地检查通过</span>}
        <span className="ev-foot-text">出题不修改原流程 · {d.mode==='decision'?'条件决策':'目标调度'} · {d.ticks} 步 · {d.wall} 秒</span>
        <span className="ev-grow"/><button className="ev-text" onClick={flow}><GitBranch/>自动流程</button>
      </div>
    </>}
    {!incoming&&!quick&&page==='check'&&<Publication editor={editor} doc={doc} save={save} setBusy={setBusy} published={id=>{setRelease(id);open('runs')}}/>}
    {!incoming&&(page==='history'||(!quick&&page==='runs'))&&<BatchWorkspace initial={release} backToScene={viaFlow?undefined:back}/>}
  </Shell>;
}
