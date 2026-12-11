import React,{useState,useEffect,useLayoutEffect,useMemo,useRef} from 'react';
import {ArrowUp,ArrowDown,X,FloppyDisk,DownloadSimple,UploadSimple,Plus} from '@phosphor-icons/react';
import {compileDraft,draftFromCourse,preset} from '../../world/src/drone-training/course';
import TrainingBundle from '../../scene-core/src/training-bundle';
import {inspectGLB} from '../../scene-core/src/glb';
import {assetBytes,uploadAsset,localScenes} from './scene-editor/storage';
import {DroneTrainingOptions} from './drone-training-options';
import {gateKeyboardEdit} from './drone-input';
import {normalizeOptions} from '../../scene-core/src/training-options';
import {DroneCourseLibrary} from './drone-course-library';
import {SceneTrainingSettings} from './scene-editor/training-settings';
import {randomUUID} from '../../scene-core/src/browser-crypto';
import {trainingRequest} from './drone-training-client';
import type {TrainingCourse,CourseDraft,CourseReference,CourseRecord,BaselineCheck} from './drone-course-types';

const LOCAL_KEY='3dbox-drone-course-draft-v1';
const freshId=()=>'custom-'+randomUUID();
function readLocal(){try{const text=localStorage.getItem(LOCAL_KEY);if(!text||text.length>768*1024)return null;const value=JSON.parse(text);compileDraft(value.draft);return value as {draft:CourseDraft;revision:number}}catch{return null}}
async function writeFile(draft:CourseDraft){if(draft.scene){const bytes=await TrainingBundle.exportTrainingBundle(draft,assetBytes),url=URL.createObjectURL(new Blob([bytes as any],{type:'application/zip'})),link=document.createElement('a');link.href=url;link.download='training-course.3dtraining';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);return}const url=URL.createObjectURL(new Blob([JSON.stringify(draft,null,2)],{type:'application/json'})),link=document.createElement('a');link.href=url;link.download='training-course.3dcourse.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function Numeric({label,value,onChange,min,max,step=.1}:{label:string;value:number;onChange:(value:number)=>void;min:number;max:number;step?:number}){
 return <label className="dt-field">{label}<input type="number" value={Number.isFinite(value)?value:''} min={min} max={max} step={step} onChange={e=>onChange(e.target.valueAsNumber)}/></label>;
}
type Props={course:TrainingCourse;reference:CourseReference|null;onPreview:(course:TrainingCourse,selected:string)=>void;onApply:(draft:CourseDraft,reference:CourseReference|null)=>Promise<boolean>;onCancel:()=>void};
export function DroneCourseEditor({course,reference,onPreview,onApply,onCancel}:Props){
 const [draft,setDraft]=useState<CourseDraft>(()=>draftFromCourse(course,course.id.startsWith('custom-')?course.id:freshId()));
 const [revision,setRevision]=useState(reference?.version||0),[saved,setSaved]=useState<CourseReference|null>(reference),[selected,setSelected]=useState(course.sequence[0]),[addition,setAddition]=useState(''),[sceneSelection,setSceneSelection]=useState('');
 const [libraryRefresh,setLibraryRefresh]=useState(0);
 const [pending,setPending]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState(''),[local,setLocal]=useState(readLocal),[dirty,setDirty]=useState(false),[localStatus,setLocalStatus]=useState('修改后自动保存到此浏览器'),[baseline,setBaseline]=useState<BaselineCheck|null>(null);
 const input=useRef<HTMLInputElement>(null),alive=useRef(true);
 useEffect(()=>()=>{alive.current=false},[]);
 const validation=useMemo(()=>{try{return {course:compileDraft(draft) as TrainingCourse,error:''}}catch(e){return {course:null,error:(e as Error).message}}},[draft]);
 useEffect(()=>{if(!draft.scene||!validation.course)return;const gates=validation.course.gates,target=gates.find(g=>g.sourceEntityId===sceneSelection);setSelected(current=>target?.id||(gates.some(g=>g.id===current)?current:validation.course!.sequence[0]))},[sceneSelection,validation.course]);
 useEffect(()=>{if(validation.course)onPreview(validation.course,selected)},[validation.course,selected,onPreview]);
 useEffect(()=>{
  if(!dirty||!validation.course)return;
  try{localStorage.setItem(LOCAL_KEY,JSON.stringify({draft,revision}));setLocalStatus('草稿已保存到此浏览器')}catch{setLocalStatus('浏览器存储不可用，请导出课程文件保留修改')}
 },[draft,revision,dirty,validation.course]);
 function edit(next:CourseDraft){setDraft(next.scene?next:normalizeOptions(next));setDirty(true);setSaved(null);setBaseline(null);setError('');setMessage('')}
 function resetDraft(next:CourseDraft,nextRevision=0,nextReference:CourseReference|null=null){setDraft(next);setRevision(nextRevision);setSaved(nextReference);setSelected(next.sequence?.[0]||'');setDirty(false);setSceneSelection('');setBaseline(null);setError('');setMessage('');setLocalStatus('修改后自动保存到此浏览器')}
 const [keyboardEdit,setKeyboardEdit]=useState(false),keyboardRoot=useRef<HTMLElement>(null);
 useLayoutEffect(()=>{if(keyboardEdit)keyboardRoot.current?.focus()},[keyboardEdit]);
 const equipment=validation.course?.gates||course.gates;
 const gate=draft.gates?.find(g=>g.id===selected)!,original=equipment.find(g=>g.id===selected)||(preset('hall-basic-v1') as TrainingCourse).gates.find(g=>g.id===selected)!;
 function editGate(next:Partial<typeof gate>){edit({...draft,gates:draft.gates.map(g=>g.id===selected?{...g,...next}:g)})}
 function move(index:number,offset:number){const sequence=[...draft.sequence];[sequence[index],sequence[index+offset]]=[sequence[index+offset],sequence[index]];edit({...draft,sequence})}
 async function save(){
  if(!validation.course)return;setPending(true);setError('');
  const requestId=randomUUID(),payload=JSON.stringify({requestId,draft,expectedRevision:revision});
  try{
   if(draft.scene)for(const [hash,asset] of Object.entries(draft.scene.assets))await uploadAsset(hash,(asset as any).name);
   let data:CourseRecord;try{data=await trainingRequest('courses/'+draft.id,{method:'PUT',body:payload},undefined,true)}catch{data=await trainingRequest('courses/'+draft.id,{method:'PUT',body:payload},undefined,true)}
   if(!alive.current)return;setRevision(data.revision);setSaved({id:data.id,version:data.version});setDraft(data.draft);setMessage('已保存版本 '+data.version+'，后续修改不会覆盖它');setDirty(true);setLibraryRefresh(n=>n+1);
  }catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setPending(false)}
 }
 async function checkBaseline(){
  setPending(true);setError('');try{const result=await trainingRequest('course-validation',{method:'POST',body:JSON.stringify({draft})},undefined,true);if(alive.current){setBaseline(result.baseline);setMessage(result.route?.available?'全局净空路线检查通过 · '+result.route.points.length+' 个路点 · '+result.route.length.toFixed(1)+' m':result.route?.reason||'')}}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setPending(false)}
 }
 async function importDraft(file:File){
  try{let value:any;if(/\.3dtraining$/i.test(file.name)){if(file.size>104*1024*1024)throw Error('训练工程包超过 104 MiB');const loaded=await TrainingBundle.importTrainingBundle(new Uint8Array(await file.arrayBuffer()));value=loaded.draft;compileDraft(value);for(const [hash,data]of Object.entries(loaded.assets))await localScenes.putAsset(hash,data as Uint8Array,value.scene.assets[hash].name,inspectGLB(data));}else{if(file.size>768*1024)throw Error('课程文件须小于 768 KiB');value=JSON.parse(await file.text())}compileDraft(value);resetDraft({...value,id:freshId()});setDirty(true);setMessage('已导入课程副本，应用后即可训练')}catch(e){setError('无法导入：'+(e as Error).message)}
 }
 const label=(id:string)=>equipment.find(g=>g.id===id)?.name||id;
 return <section className="dt-course-editor" aria-label="课程编辑器" ref={keyboardRoot} tabIndex={keyboardEdit?0:undefined} onKeyDown={e=>{if(!keyboardEdit||e.target!==keyboardRoot.current)return;if(e.code==='Escape'){e.preventDefault();e.stopPropagation();setKeyboardEdit(false);return}const next=gateKeyboardEdit(draft,draft.scene?sceneSelection:selected,e.code,e.shiftKey,e.altKey);if(next){e.preventDefault();e.stopPropagation();edit(next)}}}>
  <div className="dt-editor-heading"><h2>编辑课程</h2><p>预览中的修改尚未应用到训练。金色器材为当前选中对象。</p></div>
  <fieldset disabled={pending} className="dt-editor-fields">
   <div className="dt-keyboard-editor"><button type="button" aria-pressed={keyboardEdit} onClick={()=>setKeyboardEdit(v=>!v)}>键盘移动当前器材</button>{keyboardEdit&&<p className="dt-field-help" role="status">方向键移动 0.1 m，Shift 加快到 1 m；PageUp / PageDown 升降，Alt＋左右转向 5°，Esc 结束。此时课程编辑区获得键盘焦点。</p>}</div>
   <label className="dt-field">课程名称<input maxLength={80} value={draft.name} onChange={e=>edit({...draft,name:e.target.value})}/></label>
   <p className="dt-save-state" role="status">{saved?'服务器版本 '+saved.version+' · 可直接训练':revision?'已修改 · 保存时将新增版本':'尚未保存到服务器'}<br/>{localStatus}</p>
   {local&&<button className="dt-text-button" onClick={()=>{resetDraft(local.draft,local.revision||0);setDirty(true);setLocal(null);setMessage('已恢复此浏览器的草稿')}}>恢复上次本地草稿</button>}
   {!draft.scene&&<DroneTrainingOptions value={draft} onChange={edit} disabled={pending}/>}
   {draft.scene?<SceneTrainingSettings document={draft.scene} selected={validation.course?.gates.find(g=>g.id===selected)?.sourceEntityId} onFocus={setSceneSelection} disabled={pending} onChange={scene=>edit({...draft,scene})}/>:<><details open><summary>穿环顺序 · {draft.sequence.length} 个器材</summary>
    <ol className="dt-edit-route" aria-label="编辑穿环顺序">{draft.sequence.map((id,index)=><li key={id} data-selected={selected===id}><button className="dt-route-name" aria-pressed={selected===id} onClick={()=>setSelected(id)}>{index+1}. {label(id)}</button><div><button aria-label={'上移 '+label(id)} disabled={index===0} onClick={()=>move(index,-1)}><ArrowUp size={14}/></button><button aria-label={'下移 '+label(id)} disabled={index===draft.sequence.length-1} onClick={()=>move(index,1)}><ArrowDown size={14}/></button><button aria-label={'移出路线 '+label(id)} disabled={draft.sequence.length===1} onClick={()=>edit({...draft,sequence:draft.sequence.filter(x=>x!==id)})}><X size={14}/></button></div></li>)}</ol>
    {draft.sequence.length<13&&<div className="dt-add-gate"><label className="dt-sr" htmlFor="dt-addition">待添加器材</label><select id="dt-addition" value={addition} onChange={e=>setAddition(e.target.value)}><option value="">选择器材</option>{equipment.filter(g=>!draft.sequence.includes(g.id)).map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select><button disabled={!addition||draft.sequence.includes(addition)} onClick={()=>{edit({...draft,sequence:[...draft.sequence,addition]});setSelected(addition);setAddition('')}}><Plus size={14}/>加入路线</button></div>}
    <p className="dt-field-help">移出路线仅取消计分；场中的器材仍参与碰撞。</p>
   </details>
   <details open><summary>器材位置与开口</summary>
    <div className="dt-field"><label htmlFor="dt-edit-equipment">编辑器材</label><select id="dt-edit-equipment" value={selected} onChange={e=>setSelected(e.target.value)}>{equipment.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></div>
    <div className="dt-field-grid">
     {['东向 X / m','高度 Y / m','南向 Z / m'].map((name,i)=><Numeric key={name} label={name} value={gate.center[i]} min={i===1?1:20} max={i===1?12:80} onChange={value=>editGate({center:gate.center.map((x,j)=>i===j?value:x)})}/>)}
     <Numeric label="穿越方向 / 度" value={gate.yawDegrees} min={-180} max={180} step={5} onChange={value=>editGate({yawDegrees:value})}/>
     <Numeric label={original.shape==='circle'?'净空直径 / m':'净空宽度 / m'} value={gate.clearance[0]} min={.8} max={6} step={.05} onChange={value=>editGate({clearance:original.shape==='circle'?[value,value]:[value,gate.clearance[1]]})}/>
     {original.shape==='square'&&<Numeric label="净空高度 / m" value={gate.clearance[1]} min={.8} max={6} step={.05} onChange={value=>editGate({clearance:[gate.clearance[0],value]})}/>}
    </div><p className="dt-field-help">0° 向场馆后方（−Z），90° 向右（+X），180° 向入口（+Z）。悬杆和碰撞会随器材更新。</p>
   </details>
   <details><summary>起飞与飞行参数</summary><div className="dt-field-grid">
    <Numeric label="机体半径 / m" value={draft.drone.radius} min={.1} max={.6} step={.05} onChange={value=>edit({...draft,drone:{...draft.drone,radius:value}})}/>
    <Numeric label="最大速度 / m/s" value={draft.drone.maxSpeed} min={.5} max={10} step={.5} onChange={value=>edit({...draft,drone:{...draft.drone,maxSpeed:value}})}/>
    <Numeric label="加速度 / m/s²" value={draft.drone.maxAcceleration} min={1} max={20} step={1} onChange={value=>edit({...draft,drone:{...draft.drone,maxAcceleration:value}})}/>
    <Numeric label="偏航速度 / rad/s" value={draft.drone.maxYawRate} min={.2} max={4} onChange={value=>edit({...draft,drone:{...draft.drone,maxYawRate:value}})}/>
    <Numeric label="起点 X / m" value={draft.spawn[0]} min={33} max={67} onChange={value=>edit({...draft,spawn:[value,draft.spawn[1]]})}/>
    <Numeric label="起点 Z / m" value={draft.spawn[1]} min={21} max={79} onChange={value=>edit({...draft,spawn:[draft.spawn[0],value]})}/>
    <Numeric label="机头方向 / 度" value={draft.headingDegrees} min={-180} max={180} step={5} onChange={value=>edit({...draft,headingDegrees:value})}/>
    <Numeric label="起飞高度 / m" value={draft.takeoffHeight} min={.5} max={10} onChange={value=>edit({...draft,takeoffHeight:value})}/>
    <Numeric label="训练时限 / 秒" value={draft.timeLimitSeconds} min={10} max={240} step={10} onChange={value=>edit({...draft,timeLimitSeconds:value})}/>
    <Numeric label="倒计时 / 秒" value={draft.countdownSeconds} min={0} max={10} step={1} onChange={value=>edit({...draft,countdownSeconds:value})}/>
   </div></details>
   </>}
   <details><summary>保存与读取课程</summary>
    <div className="dt-editor-buttons"><button disabled={!validation.course||!!saved} onClick={()=>void save()}><FloppyDisk size={15}/>保存到服务器</button><button onClick={()=>{resetDraft({...draft,id:freshId(),name:(draft.name.slice(0,76)+' 副本')});setDirty(true);setMessage('已创建独立副本，可另行保存')}}>另存课程副本</button><button disabled={!validation.course} onClick={()=>void writeFile(draft).catch(e=>setError(e.message))}><DownloadSimple size={15}/>导出课程</button><button onClick={()=>input.current?.click()}><UploadSimple size={15}/>导入课程副本</button></div>
    <DroneCourseLibrary currentId={draft.id} refresh={libraryRefresh} disabled={pending} onPending={setPending} onOpen={record=>{resetDraft(record.draft,record.revision,{id:record.id,version:record.version});setMessage('已打开服务器版本 '+record.version)}} onDeleted={id=>{if(draft.id===id){resetDraft({...draft,id:freshId()});setDirty(true);setMessage('服务器课程已删除。当前配置保留为独立草稿，可另行保存。')}}}/>
    <p className="dt-field-help">每次保存新增独立版本，旧版本仍可用于训练和回放。</p>
   </details>
   <button disabled={!validation.course} onClick={()=>void checkBaseline()}>验证基准航线</button>
   {baseline&&<p role="status" className="dt-field-help">{baseline.available?'基准验证通过 · '+baseline.elapsed?.toFixed(2)+' 秒':baseline.reason}</p>}
  </fieldset>
  {(validation.error||error)&&<p className="dt-editor-error" role="alert">{validation.error||error}</p>}
  {message&&<p className="dt-save-state" role="status">{message}</p>}
  <div className="dt-editor-footer"><button className="dt-primary" disabled={!validation.course||pending} onClick={async()=>{setPending(true);try{await onApply(draft,saved)}finally{if(alive.current)setPending(false)}}}>{pending?'正在处理…':'应用课程并返回训练'}</button><button disabled={pending} onClick={onCancel}>取消编辑</button></div>
  <input hidden type="file" accept=".json,.3dtraining,application/json" ref={input} onChange={e=>{const file=e.target.files?.[0];if(file)void importDraft(file);e.target.value=''}}/>
 </section>;
}
