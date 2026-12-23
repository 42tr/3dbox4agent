import React,{useState,useRef,useEffect,useMemo} from 'react';
import {CameraPlus} from '@phosphor-icons/react';
import {PhotoModeling,type Launch} from './photo-modeling/PhotoModeling';
import {definition,editDraft} from './photo-modeling/project';
import type {Recipe} from './photo-modeling/model';
import {ActionMenu,Palette,ViewActions,usePanels} from './workspace-tools';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {ArrowLeft,ArrowCounterClockwise,ArrowClockwise,UploadSimple,DownloadSimple,FloppyDisk,Play,Pause,Stop,Plus,Trash,Copy,Cube,ArrowsOutCardinal,ArrowClockwise as Rotate,ArrowsOut,Eye,EyeSlash,Lock,LockOpen,Crosshair} from '@phosphor-icons/react';
import Core from '../../../scene-core/src/index.js';
import SceneGLB from '../../../scene-core/src/glb-scene.js';
import SceneImport from '../../../scene-core/src/scene-import.js';
import {SceneImportPanel} from './scene-import-panel';
import Templates from '../../../scene-core/src/templates.js';
import TemplateBundle from '../../../scene-core/src/template-bundle.js';
import {TemplatePanel} from './template-panel';
import {TransportPublication} from './transport-publication';
import {ReleasePanel} from './release-panel';
import Bundle from '../../../scene-core/src/bundle.js';
import {inspectGLB} from '../../../scene-core/src/glb.js';
import {createEditorViewport,measureGLB} from './viewport';
import {localScenes,assetBytes,sceneRequest,uploadAsset} from './storage';
import css from './editor.css';
import {WorldTrialClient,trialLimit,trialPolicy} from './world-trial';
import {SceneTrainingSettings,GateInspector} from './training-settings';
import Route from './training-route';
import {TrainingLibrary} from '../training-library';
import {FlightTutorial,suggestedRing,type FlightLesson} from './flight-tutorial';
import {publishRoute,ShareCode} from '../training-sharing';
import type {FlightDraft,CourseReference} from '../drone-course-types';
import {trainingRequest} from '../drone-training-client';
import Routes from '../../../scene-core/src/training-routes';
import {shapes} from '../../../scene-core/src/training-gates';
import {activeDraft,draftFromScene} from '../../../world/src/drone-training/scene-course';
import {compileDraft} from '../../../world/src/drone-training/course';
import TrainingBundle from '../../../scene-core/src/training-bundle';

type Document=any;
const labels:Record<string,string>={group:'对象组',decoration:'装饰模型',obstacle:'障碍设施',agent:'移动设备',warehouse:'仓储资源点',site:'维修资源点',sensor:'固定传感器',risk:'风险区域',terrain:'地表区域',waypoint:'作业锚点'};
const uid=(prefix='e')=>prefix+'-'+randomUUID();
const copy=(d:any)=>Core.clone(d);
const engine=()=> (window as any).SandboxEngine;
const staticOnly={staticOnly:true};
function download(name:string,data:BlobPart,mime:string){const url=URL.createObjectURL(new Blob([data],{type:mime})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function NumberField({label,value,onChange,min,max,step=.1,disabled=false}:{label:string;value:number;onChange:(n:number)=>void;min?:number;max?:number;step?:number;disabled?:boolean}){return <label>{label}<input type="number" value={Number.isFinite(value)?Math.round(value*1000)/1000:''} min={min} max={max} step={step} disabled={disabled} onChange={e=>{if(e.target.value!==''&&Number.isFinite(e.target.valueAsNumber))onChange(e.target.valueAsNumber)}}/></label>}

export function SceneEditor({initialTraining,onClose,sourceScene,onApply,onShowRuns,onTrain,nextSceneName,covered=false}:{initialTraining?:boolean;nextSceneName?:string|null;covered?:boolean;onClose:()=>void;sourceScene:()=>any;onApply?:(release:any)=>void;onShowRuns?:()=>void;onTrain?:(draft?:FlightDraft,reference?:CourseReference,onFly?:()=>void)=>void}){
 const [doc,setDoc]=useState<Document>(()=>Core.createDocument(uid('scene'),'我的巡检场景'));
 const docRef=useRef(doc);docRef.current=doc;
 const [selected,setSelected]=useState<string[]>([]),selectedRef=useRef(selected);selectedRef.current=selected;
 const [projectOpen,setProjectOpen]=useState(false),[libraryOpen,setLibraryOpen]=useState(!!initialTraining);
 const panels=usePanels();
 const [query,setQuery]=useState(''),[kindFilter,setKindFilter]=useState('');
 const [collapsed,setCollapsed]=useState<string[]>([]);
 const [checkOpen,setCheckOpen]=useState(false);
 const [compare,setCompare]=useState<string[]>([]);
 const [showHeight,setShowHeight]=useState(true);
 useEffect(()=>{setQuery('');setKindFilter('');setCollapsed([]);setCompare([])},[doc.id]);
 const [multiSelect,setMultiSelect]=useState(false);
 const multiSelectRef=useRef(false),projectTrigger=useRef<HTMLButtonElement>(null);
 multiSelectRef.current=multiSelect;
 const closeProject=()=>{setProjectOpen(false);projectTrigger.current?.focus()};
 const [taskId,setTaskId]=useState<string|null>(null),[notice,setNotice]=useState('');
 const [saved,setSaved]=useState('正在准备本地存储'),[persistenceError,setPersistenceError]=useState(false),[busy,setBusy]=useState(false),[panel,setPanel]=useState(initialTraining?'training':'objects');
 const [cutaway,setCutaway]=useState(true),[showCollision,setShowCollision]=useState(false);
 const [placing,setPlacing]=useState(''),[checking,setChecking]=useState(false);
 const [flown,setFlown]=useState<Document|null>(null);
 const [baseline,setBaseline]=useState<{doc:Document;text:string;passed?:boolean;entityId?:string}|null>(null);
 const training=panel==='training';
 const previewState=useRef({training,cutaway,showCollision,compare,showHeight});
 previewState.current={training,cutaway,showCollision,compare,showHeight};
 const autoFrame=useRef('');
 const [lesson,setLesson]=useState<FlightLesson|null>(null);
 const suggestion=useRef<HTMLButtonElement>(null);
 const suggestedPoint=useMemo(()=>training&&!placing?suggestedRing(doc,lesson):undefined,[doc,lesson,training,placing]);
 const [localList,setLocalList]=useState<any[]>([]),[serverList,setServerList]=useState<any[]>([]),[serverAvailable,setServerAvailable]=useState(false),[serverRevision,setServerRevision]=useState<number|undefined>();
 const [templateRows,setTemplateRows]=useState<any[]>([]),[templateScope,setTemplateScope]=useState('local'),[templateError,setTemplateError]=useState('');
 const templateListGeneration=useRef(0);
 const [historyVersion,setHistoryVersion]=useState(0),history=useRef<{past:Document[];future:Document[]}>({past:[],future:[]});
 const [mode,setMode]=useState('translate'),[snap,setSnap]=useState(true),[graphicsError,setGraphicsError]=useState('');
 const [trial,setTrial]=useState<any>(null),[playing,setPlaying]=useState(false),[seed,setSeed]=useState(42),[releaseId,setReleaseId]=useState('');
 const trialRef=useRef(trial),trialClient=useRef(new WorldTrialClient()),pendingStep=useRef<Promise<void>|null>(null);
 function updateTrial(next:any){trialRef.current=next;setTrial(next)}
 const [sceneImport,setSceneImport]=useState<any>(null),sceneImportRef=useRef(sceneImport);sceneImportRef.current=sceneImport;
 const sceneImportPreview=useMemo(()=>sceneImport?SceneImport.previewSceneImport(doc,sceneImport.plan,sceneImport.choices,sceneImport.layout):null,[doc,sceneImport]);
 const hierarchy=useMemo(()=>Core.buildHierarchyIndex(doc),[doc]);
 const locked=!!trial||!!sceneImport,editLocked=locked||busy;
 const root=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),viewport=useRef<any>(null),fileInput=useRef<HTMLInputElement>(null),sceneFileInput=useRef<HTMLInputElement>(null),sourceTarget=useRef<string|null>(null),mounted=useRef(true),operation=useRef<AbortController|null>(null),savedGeneration=useRef(0);
 const selectedEntity=doc.entities.find((e:any)=>e.id===selected[0]),task=doc.tasks.find((t:any)=>t.id===taskId);
 const compilation=useMemo(()=>{try{return Core.compileDocument(doc,engine(),staticOnly)}catch(e:any){return {issues:[{severity:'error',message:e.message}],world:null}}},[doc]);
 const agentCount=doc.entities.filter((entity:any)=>entity.kind==='agent').length;
 const issues=useMemo(()=>{
  const list=compilation.issues.filter((issue:any)=>issue.code!=='world_invalid'||(agentCount&&doc.tasks.length));
  for(const [index,issue] of list.entries()){
   if(issue.code!=='missing_task_target'&&issue.code!=='moving_task_target')continue;
   const owner=doc.tasks.find((t:any)=>t.targetEntityId===issue.entityId);
   if(owner)list[index]={...issue,entityId:owner.id};
  }
  if(!agentCount)list.unshift({severity:'error',code:'need_agent',message:'缺少移动设备'});
  if(!doc.tasks.length)list.push({severity:'error',code:'need_task',message:'缺少任务'});
  if(compilation.world&&!list.some((i:any)=>i.severity==='error'))try{const diagnostics=(window as any).SandboxSceneDiagnostics;for(const issue of diagnostics.analyze(compilation.world).warnings)list.push({severity:'warning',message:diagnostics.describe(issue),entityId:issue.taskId})}catch{}return list},[compilation,agentCount,doc.tasks]);
 const trainingIssues=useMemo(()=>training?Route.inspectRoute(doc):[],[doc,training]);
 const canFly=!!doc.droneTraining&&!trainingIssues.some((i:any)=>i.severity==='error');
 const [published,setPublished]=useState<{doc:Document;reference:CourseReference}|null>(null);
 const revisions=useRef(new Map<string,number>());
 function publish(){
  if(!canFly)return;
  setPlacing('');
  void perform(async signal=>{
   const snapshot=docRef.current,draft=activeDraft(snapshot);
   compileDraft(draft);
   await localScenes.save(snapshot,serverRevision);
   try{
    const ref=await publishRoute(draft,revisions.current.get(draft.id),signal);
    revisions.current.set(ref.id,ref.version);
    if(mounted.current&&docRef.current===snapshot){
     setPublished({doc:snapshot,reference:ref});
     setNotice('当前路线已保存为服务器版本 v'+ref.version);
    }
   }catch(error:any){
    if(error.code==='course_revision_conflict'){
     revisions.current.delete(draft.id);
     throw Error('服务器已有新版本。本次未保存，再次保存将在最新版本之后追加。');
    }
    throw error;
   }
  });
 }
 const flightTrigger=useRef<HTMLElement|null>(null);
 useEffect(()=>{
  if(!covered&&flightTrigger.current){
   const target=flightTrigger.current;
   flightTrigger.current=null;
   (target.isConnected?target:root.current)?.focus({preventScroll:true});
  }
 },[covered]);
 async function openFlight(draft?:FlightDraft,reference?:CourseReference,onFly?:()=>void){
  if(!onTrain||editLocked||operation.current)return;
  const trigger=document.activeElement;
  const snapshot=docRef.current;
  setPlacing('');
  await perform(async signal=>{
   if(draft)compileDraft(draft);
   await localScenes.save(snapshot,serverRevision);
   signal.throwIfAborted();
   if(trigger instanceof HTMLElement&&root.current?.contains(trigger))flightTrigger.current=trigger;
   onTrain(draft,reference,onFly);
  });
 }
 function launchTraining(){
  if(!canFly)return;
  const snapshot=docRef.current,draft=activeDraft(snapshot);
  const onFly=()=>{
   setFlown(snapshot);
   if(lesson?.courseId===draft.id)setLesson({courseId:draft.id,flown:snapshot});
  };
  void openFlight(draft,published&&published.doc===snapshot?published.reference:undefined,onFly);
 }
 async function checkBaseline(){
  const snapshot=docRef.current;
  setChecking(true);setBaseline(null);
  try{
   const {baseline:result}=await trainingRequest('course-validation',{method:'POST',body:JSON.stringify({draft:activeDraft(snapshot)})},undefined,true);
   if(mounted.current&&docRef.current===snapshot){
    const gate=result.gateId?compileDraft(activeDraft(snapshot)).gates.find((g:{id:string})=>g.id===result.gateId):null;
    setBaseline({doc:snapshot,passed:result.available,entityId:gate?.sourceEntityId,text:result.available?'基准验证通过 · '+result.elapsed.toFixed(2)+' 秒':result.reason});
   }
  }catch(e:any){
   if(mounted.current&&docRef.current===snapshot)setBaseline({doc:snapshot,text:'未能验证航线 · '+e.message});
  }finally{if(mounted.current)setChecking(false)}
 }
 function newTraining(tutorial=false){
  setPlacing('');
  void perform(async signal=>{
   await localScenes.save(docRef.current,serverRevision);
   signal.throwIfAborted();
   const next:Document=Route.blankScene();
   if(tutorial){
    next.name='我的三环路线';
    const start=next.entities.find((e:any)=>e.id===next.droneTraining.startEntityId);
    start.config.trainingField=true;
   }
   openDocument(next);setPanel('training');setLibraryOpen(true);
   if(tutorial)setLesson({courseId:next.droneTraining.courseId});
  });
 }
 function openTraining(sceneId:string,courseId:string){
  void perform(async signal=>{
   if(sceneId===docRef.current.id){
    if(docRef.current.droneTraining.courseId!==courseId)commit(d=>Routes.activate(d,courseId));
    select(null);setPlacing('');viewport.current?.overview();return;
   }
   await localScenes.save(docRef.current,serverRevision);
   const row=await localScenes.read(sceneId);
   signal.throwIfAborted();
   if(!row)throw Error('找不到所选工程，请刷新列表');
   Routes.activate(row.document,courseId);
   openDocument(row.document,row.serverRevision);
  });
 }
 function placeTraining(role:string,point:number[]|null){
  if(!point||!training||editLocked||operation.current)return;
  let id='';
  if(commit(d=>{id=Route.place(d,role,point)})){
   select(id);
   if(lesson?.courseId===docRef.current.droneTraining.courseId||role==='start'||role==='finish'||docRef.current.droneTraining.gates.length>=64)setPlacing('');
  }
 }
 const displayedIssues=panel==='training'?trainingIssues:issues;
 const blocking=issues.some((i:any)=>i.severity==='error');
 function changeDocument(next:Document){setPublished(null);setBaseline(null);setNotice('');savedGeneration.current++;setSaved('正在保存本地草稿…');docRef.current=next;setDoc(next)}
 function commit(update:(d:Document)=>void,allowImport=false){
  if(trialRef.current||sceneImportRef.current&&!allowImport)return false;
  const previous=docRef.current,next=copy(previous);
  try{update(next);if(next.importSources||next.entities.some((e:any)=>e.kind==='group'||e.parentId||e.visual))next.format=Core.HIERARCHY_FORMAT}catch(e:any){setNotice(e.message);viewport.current?.update(previous,selectedRef.current[0],null,{},!sceneImportRef.current,previewState.current.training,previewState.current.training?Route.inspectRoute(previous):[],previewState.current);return false}
  if(JSON.stringify(next)===JSON.stringify(previous))return false;
  history.current.past.push(previous);if(history.current.past.length>50)history.current.past.shift();history.current.future=[];changeDocument(next);setHistoryVersion(n=>n+1);setReleaseId('');return true;
 }
 function openDocument(next:Document,revision?:number){Core.validateDocument(next);setLesson(null);setPlacing('');changeDocument(copy(next));setSeed(next.runtimeDefaults?.seed??42);setServerRevision(revision);setSelected([]);setTaskId(null);history.current={past:[],future:[]};setHistoryVersion(n=>n+1);setReleaseId('');setNotice('已打开 '+next.name)}
 function undo(){if(locked||busy)return;const previous=history.current.past.pop();if(previous){history.current.future.push(docRef.current);changeDocument(previous);setHistoryVersion(n=>n+1);setReleaseId('')}}
 function redo(){if(locked||busy)return;const next=history.current.future.pop();if(next){history.current.past.push(docRef.current);changeDocument(next);setHistoryVersion(n=>n+1);setReleaseId('')}}
 function select(id:string|null,append=false){setTaskId(null);setSelected(previous=>{if(!id)return [];if(!append)return [id];if(previous.includes(id))return previous.filter(key=>key!==id);const index=Core.buildHierarchyIndex(docRef.current);if(index.ancestors(id).some((e:any)=>previous.includes(e.id)))return previous;const children=new Set(index.descendants(id));return [...previous.filter(key=>!children.has(key)),id]})}
 function patchEntity(update:(e:any)=>void){if(selectedEntity)commit(d=>{const entity=d.entities.find((e:any)=>e.id===selectedEntity.id);if(!entity)return;const next=copy(entity);update(next);if(next.parentId!==entity.parentId){Object.assign(entity,{parentId:next.parentId});Core.buildHierarchyIndex(d).ancestors(entity.id)}const changed=['position','rotation','size'].some(key=>JSON.stringify(next[key])!==JSON.stringify(entity[key]));if(changed)Core.transformEntity(d,entity.id,{position:next.position,rotation:next.rotation,size:next.size});for(const [key,value]of Object.entries(next))if(!['position','rotation','size'].includes(key))entity[key]=value;for(const key of ['parentId','visual'])if(!(key in next))delete entity[key]})}
 function newTransport(){
  const next=Core.fromScene(engine().getScene('industrial-park-v2'),engine(),42,staticOnly);
  next.id=uid('transport');next.name='园区运输中断';
  for(const task of next.tasks)if(task.id!=='inspect')task.targetEntityId='resource-site';
  openDocument(next);setPanel('objects');setLibraryOpen(false);
  setNotice('调整仓储点或作业点，再从右侧发布运输中断试题。');
 }
 function newScene(empty=false){openDocument(Core.createDocument(uid('scene'),empty?'未命名场景':'我的巡检场景',empty));setPanel('objects')}
 function addEntity(kind:string,assetId?:string,at?:number[]){const id=uid(),index=docRef.current.entities.filter((e:any)=>e.kind===kind).length;let size=[4,3,4],config:any={};if(kind==='obstacle')size=[10,6,8];if(kind==='agent'){size=[2,1.5,2];config={role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'}}if(['warehouse','site','waypoint'].includes(kind))size=[2,.5,2];if(kind==='sensor'){size=[1,3,1];config={range:30,interval:10}}if(['risk','terrain'].includes(kind))size=[12,.15,10];if(kind==='terrain')config={speedFactor:.7,energyFactor:1.2};
  const asset=assetId?docRef.current.assets[assetId]:null;if(asset?.size)size=asset.size;commit(d=>d.entities.push({...Core.entity(id,kind,asset?.name?.replace(/\.glb$/i,'')||labels[kind]+' '+(index+1),at??[45+index*3,0,45+index*3],size,config),...(assetId?{assetId}:{})}));select(id)
 }
 function duplicate(){if(!selected.length)return;
  if(training&&selected.length===1&&doc.droneTraining?.gates.some((g:any)=>g.entityId===selected[0])){
   let id='';if(commit(d=>{id=Route.copyGate(d,selected[0])}))select(id);return;
  }let ids:string[]=[];if(commit(d=>{ids=Core.duplicateEntities(d,selected,()=>uid())}))setSelected(ids)}
 function remove(){if(!selected.length||editLocked)return;
  if(training&&selected.length===1&&doc.droneTraining?.gates.some((g:any)=>g.entityId===selected[0])){
   if(commit(d=>Route.deleteGate(d,selected[0])))select(null);return;
  }if(commit(d=>{Core.deleteEntities(d,selected)}))setSelected([])}
 function patchTask(update:(t:any)=>void){if(task)commit(d=>update(d.tasks.find((t:any)=>t.id===task.id)))}
 function addTask(){const id=uid('task'),agent=doc.entities.find((e:any)=>e.kind==='agent'),target=doc.entities.find((e:any)=>e.kind==='waypoint'||e.kind==='site');commit(d=>d.tasks.push({id,name:'新任务',behavior:'survey',role:agent?.config.role??'rover',capability:agent?.config.capabilities?.[0]??'survey',...(target?{targetEntityId:target.id}:{target:[75,75]}),duration:10,dependsOn:[]}));setSelected([]);setTaskId(id)}
 useEffect(()=>{
  mounted.current=true;root.current?.focus();
  let alive=true;
  localScenes.list().then(rows=>{
   if(!alive)return;
   setLocalList(rows);
   if(history.current.past.length||sceneImportRef.current||operation.current||trialRef.current||!rows.length)return;
   openDocument(rows[0].document,rows[0].serverRevision);
   setSaved('已恢复本地草稿');
  }).catch(e=>{setSaved('保存失败：'+e.message+'，请导出草稿');setPersistenceError(true)});
  sceneRequest('/capabilities').then(()=>{if(alive)setServerAvailable(true)}).catch(()=>{});return()=>{alive=false;mounted.current=false;operation.current?.abort();const active=trialRef.current;void trialClient.current.dispose(active)}},[]);
 useEffect(()=>{const generation=++savedGeneration.current;setSaved('正在保存本地草稿…');const timer=setTimeout(()=>{localScenes.save(doc,serverRevision).then(()=>localScenes.list()).then(rows=>{if(mounted.current&&savedGeneration.current===generation){setSaved('已保存到此浏览器');setPersistenceError(false);setLocalList(rows)}}).catch(e=>{if(mounted.current){setSaved('保存失败：'+e.message+'，请导出草稿或工程包');setPersistenceError(true)}})},350);return()=>clearTimeout(timer)},[doc,serverRevision]);
 useEffect(()=>{if(!canvas.current)return;try{viewport.current=createEditorViewport(canvas.current,(id:any,append:boolean)=>select(id,append||multiSelectRef.current),(id:string,next:any)=>{if(operation.current||sceneImportRef.current)return;const selectedIds=selectedRef.current,current=docRef.current.entities.find((e:any)=>e.id===id);if(!current)return;const delta=next.position.map((n:number,i:number)=>n-current.position[i]);commit(d=>{const index=Core.buildHierarchyIndex(d),roots=[...new Set([id,...selectedIds])].filter(key=>!index.ancestors(key).some((e:any)=>selectedIds.includes(e.id)));for(const key of roots){const entity=d.entities.find((e:any)=>e.id===key);Core.transformEntity(d,key,key===id?next:{position:entity.position.map((n:number,i:number)=>n+delta[i])})}})},(message:string)=>setGraphicsError(message));viewport.current.update(docRef.current,selectedRef.current[0]);return()=>viewport.current?.dispose()}catch(e:any){setGraphicsError('三维视图不可用，仍可通过属性面板编辑和导出：'+e.message)}},[]);
 useEffect(()=>{viewport.current?.update(sceneImportPreview?.document??trial?.release.document??doc,selected[0],trial?.world??null,trial?.release.mapping??{},!editLocked,training&&!locked,trainingIssues,{cutaway,showCollision,compare,showHeight});
  const key=training&&!locked&&doc.droneTraining?doc.id+doc.droneTraining.courseId:'';
  if(key&&key!==autoFrame.current)viewport.current?.overview();
  autoFrame.current=key;
 },[doc,selected,trial,sceneImportPreview,editLocked,panel,trainingIssues,cutaway,showCollision,compare,showHeight]);
 useEffect(()=>{
  if(!training||covered||editLocked)setPlacing('');
  viewport.current?.placing(training&&!covered&&!editLocked?placing:'',placeTraining);
 },[placing,training,covered,editLocked,doc]);

 useEffect(()=>{
  viewport.current?.suggest(suggestion.current,suggestedPoint);
 },[suggestedPoint,editLocked]);
 useEffect(()=>{viewport.current?.mode(mode as any)},[mode]);useEffect(()=>{viewport.current?.snap(snap)},[snap]);
 useEffect(()=>{
  if(!playing||!trial||busy)return;
  if(trial.world.done||trialLimit(trial)){
   setPlaying(false);
   if(!trial.world.done)setNotice('达到试运行记录上限，可导出回放或返回编辑');
   return;
  }
  const timer=setTimeout(()=>{
   if(pendingStep.current||trialRef.current!==trial||operation.current)return;
   pendingStep.current=trialClient.current.step(trial).then(next=>{
    if(mounted.current&&trialRef.current===trial)updateTrial(next);
   }).catch((e:any)=>{
    if(mounted.current&&trialRef.current===trial){setPlaying(false);setNotice('无法确认试运行步进，可重试或结束会话：'+e.message)}
   }).finally(()=>{pendingStep.current=null});
  },100);
  return()=>clearTimeout(timer);
 },[playing,trial,busy]);
 async function perform(action:(signal:AbortSignal)=>Promise<void>){if(busy||operation.current)return;setBusy(true);const controller=new AbortController();operation.current=controller;try{await action(controller.signal)}catch(e:any){if(mounted.current)setNotice(e.message)}finally{if(mounted.current)setBusy(false);operation.current=null}}
 async function refreshTemplates(scope=templateScope){const generation=++templateListGeneration.current;try{const rows=scope==='local'?await localScenes.templates():(await sceneRequest('/templates')).templates;if(mounted.current&&templateListGeneration.current===generation){setTemplateRows(rows);setTemplateError('')}}catch(e:any){if(mounted.current&&templateListGeneration.current===generation)setTemplateError(e.message)}}
 useEffect(()=>{if(panel==='templates'){setTemplateRows([]);void refreshTemplates()}return()=>{templateListGeneration.current++}},[panel,templateScope]);
 async function templateAction(action:(signal:AbortSignal)=>Promise<void>){await perform(async signal=>{setTemplateError('');try{await action(signal)}catch(e:any){if(mounted.current)setTemplateError(e.message);throw e}})}
 async function loadTemplate(id:string,signal:AbortSignal){if(!/^[a-f0-9]{64}$/.test(id))throw Error('对象模板版本无效');const stored=await localScenes.template(id)??await sceneRequest('/templates/'+id,{signal}),record=await Templates.templateRecord(stored.template);if(record.id!==id)throw Error('对象模板版本摘要不匹配');return record}
 async function cacheTemplate(record:any,signal:AbortSignal){for(const hash of Object.keys(record.template.assets)){signal.throwIfAborted();const bytes=await assetBytes(hash);if(await Core.digest(bytes)!==hash)throw Error('对象模板模型摘要不匹配');const metadata=inspectGLB(bytes);for(const e of record.template.entities)if(e.assetId===hash&&e.visual?.nodeIndex>=metadata.nodes)throw Error('对象模板模型节点越界')}signal.throwIfAborted();await localScenes.saveTemplate(record.template)}
 async function saveSelectionTemplate(name:string,includeTasks:boolean){await templateAction(async signal=>{const record=await Templates.createTemplate(docRef.current,selectedRef.current,{name,includeTasks});await cacheTemplate(record,signal);setTemplateScope('local');await refreshTemplates('local');setNotice('已保存对象模板 '+record.template.name+'。放置后每个实例独立编辑。')})}
 async function placeTemplate(id:string,options:any){await templateAction(async signal=>{if(trialRef.current||sceneImportRef.current)throw Error('请先结束试运行或导入预览');const record=await loadTemplate(id,signal);await cacheTemplate(record,signal);const result=await Templates.instantiateTemplate(docRef.current,record.template,{...options,newId:()=>uid()});signal.throwIfAborted();if(commit(d=>Object.assign(d,result.document))){setSelected([result.instanceId]);setTaskId(null);viewport.current?.focus(result.instanceId);setNotice('已放置 '+record.template.name+'，可整体移动或修改子对象，支持撤销。')}})}
 async function exportTemplate(id:string){await templateAction(async signal=>{const record=await loadTemplate(id,signal),bytes=await TemplateBundle.exportTemplateBundle(record.template,assetBytes);signal.throwIfAborted();download('object-'+id.slice(0,12)+'.3dobject',bytes as any,'application/zip');setNotice('已导出包含模型的对象模板文件')})}
 async function uploadTemplate(id:string){await templateAction(async signal=>{const record=await loadTemplate(id,signal);for(const hash of Object.keys(record.template.assets))await uploadAsset(hash,record.template.assets[hash].name,signal);const saved=await sceneRequest('/templates',{method:'POST',body:JSON.stringify(record.template),signal});if(saved.id!==id)throw Error('服务器对象模板版本不匹配');setNotice('对象模板已上传服务器共享库')})}
 async function removeTemplate(id:string){await templateAction(async()=>{await localScenes.removeTemplate(id);await refreshTemplates();setNotice('已移除本地模板，场景中的实例保留')})}
 async function importTemplate(file:File){await templateAction(async signal=>{if(file.size>104*1024*1024)throw Error('对象模板文件超过大小上限');const record=await TemplateBundle.importTemplateBundle(new Uint8Array(await file.arrayBuffer()));for(const [hash,data]of Object.entries(record.assets)){signal.throwIfAborted();await localScenes.putAsset(hash,data as Uint8Array,record.template.assets[hash].name,inspectGLB(data))}signal.throwIfAborted();await localScenes.saveTemplate(record.template);setTemplateScope('local');await refreshTemplates('local');setNotice('已导入模板 '+record.template.name+'，可放入当前或其他场景')})}
 async function importFiles(files:FileList|null){if(!files?.length)return;const all=Array.from(files);if(all.length===1&&/\.3dobject$/i.test(all[0].name)){setPanel('templates');await importTemplate(all[0]);return}await perform(async()=>{for(const file of all){if(file.size>104*1024*1024)throw Error('文件超过导入大小上限');const bytes=new Uint8Array(await file.arrayBuffer());if(/\.glb$/i.test(file.name)){const metadata=inspectGLB(bytes),hash=await Core.digest(bytes),size=await measureGLB(bytes);await localScenes.putAsset(hash,bytes,file.name,metadata);if(!mounted.current)return;const id=uid();commit(d=>{d.assets[hash]={digest:hash,name:file.name.slice(0,200),size,metadata};d.entities.push({...Core.entity(id,'decoration',file.name.replace(/\.glb$/i,'').slice(0,100),[50,0,50],size),assetId:hash})});select(id);setNotice('已导入 '+file.name+'，可在右侧设置尺寸和仿真类型。'+metadata.warnings.join('；'))}else if(/\.3dtraining$/i.test(file.name)){const loaded=await TrainingBundle.importTrainingBundle(bytes);compileDraft(loaded.draft);for(const [hash,data]of Object.entries(loaded.assets))await localScenes.putAsset(hash,data as Uint8Array,loaded.draft.scene.assets[hash].name,inspectGLB(data));await localScenes.save(docRef.current,serverRevision);if(mounted.current){openDocument(Routes.fork(loaded.draft.scene));setPanel('training');setLibraryOpen(true)}}else if(/\.3dbox$/i.test(file.name)){const loaded=await Bundle.importBundle(bytes);for(const [hash,data]of Object.entries(loaded.assets)){const metadata=inspectGLB(data);await localScenes.putAsset(hash,data as Uint8Array,loaded.document.assets[hash].name,metadata)}if(mounted.current)openDocument(loaded.document)}else{if(bytes.length>2*1024*1024)throw Error('工程文本超过 2 MiB');const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);let value;try{value=JSON.parse(text)}catch{value=(window as any).SandboxSceneFormat.parseScene(text,file.name)}if(Core.DOCUMENT_FORMATS.includes(value.format))openDocument(value);else if(value.format==='3dbox-scene-map-v1')throw Error('请先选择整场景 GLB，再在导入预览中载入映射文件');else openDocument(Core.fromScene((window as any).SandboxSceneFormat.parseScene(text,file.name),engine(),42,staticOnly))}}})}
 async function beginSceneImport(file:File,target:string|null){await perform(async signal=>{
  if(file.size>50*1024*1024)throw Error('GLB 文件最大 50 MiB');const bytes=new Uint8Array(await file.arrayBuffer()),analysis=await SceneGLB.analyzeGLBScene(bytes,file.name);signal.throwIfAborted();await localScenes.putAsset(analysis.hash,bytes,file.name,analysis.metadata);signal.throwIfAborted();const newSourceId=uid('source'),sourceId=target??newSourceId,plan=await SceneImport.prepareSceneImport(docRef.current,analysis,{sourceId});signal.throwIfAborted();setSceneImport({bytes,analysis,plan,newSourceId,choices:{},layout:plan.layout});setSelected([]);setTaskId(null);setGraphicsError('');setNotice('正在预览整场景，应用前不会修改或自动保存导入结果。');
 })}
 function chooseSceneFile(target:string|null=null){sourceTarget.current=target;sceneFileInput.current?.click()}
 async function changeImportSource(id:string){await perform(async signal=>{const current=sceneImportRef.current;if(!current)return;const plan=await SceneImport.prepareSceneImport(docRef.current,current.analysis,{sourceId:id==='new'?current.newSourceId:id});signal.throwIfAborted();setSceneImport({...current,plan,choices:{},layout:plan.layout})})}
 async function loadSceneMap(file:File){await perform(async signal=>{const current=sceneImportRef.current;if(!current)return;if(file.size>1024*1024)throw Error('映射文件超过 1 MiB');const mapping=SceneGLB.validateSceneMap(JSON.parse(await file.text())),analysis=await SceneGLB.analyzeGLBScene(current.bytes,current.analysis.name,mapping),sourceId=mapping.sourceId&&Object.prototype.hasOwnProperty.call(docRef.current.importSources??{},mapping.sourceId)?mapping.sourceId:current.plan.sourceId,plan=await SceneImport.prepareSceneImport(docRef.current,analysis,{sourceId});signal.throwIfAborted();setSceneImport({...current,analysis,plan,choices:{},layout:plan.layout});setNotice('已载入明确的节点映射，请检查更新和冲突。')})}
 function importChoice(key:string,value:any){setSceneImport((current:any)=>{if(!current)return current;const choices={...current.choices,[key]:{...current.choices[key],...value}};if(value.include!==undefined||value.resolve!==undefined){const source=current.analysis.nodes.find((n:any)=>n.key===key),pending=[source?.nodeIndex],descendants=new Set<number>();while(pending.length){const index=pending.pop();for(const node of current.analysis.nodes)if(node.parentIndex===index){descendants.add(node.nodeIndex);pending.push(node.nodeIndex)}}for(const node of current.analysis.nodes)if(descendants.has(node.nodeIndex))choices[node.key]={...choices[node.key],...(value.include!==undefined?{include:value.include}:{}),...(value.resolve!==undefined?{resolve:value.resolve}:{})}}return {...current,choices}})}
 function cancelSceneImport(){operation.current?.abort();setSceneImport(null);sceneImportRef.current=null;setSelected([]);setGraphicsError('');setNotice('已取消整场景导入，原草稿保持不变。')}
 function applySceneImport(){const current=sceneImportRef.current;if(!current)return;const result=SceneImport.previewSceneImport(docRef.current,current.plan,current.choices,current.layout);if(result.issues.some((i:any)=>i.severity==='error')){setNotice(result.issues.map((i:any)=>i.message).join('；'));return}if(commit(d=>{Object.assign(d,result.document)},true)){setSceneImport(null);sceneImportRef.current=null;setSelected([]);setNotice('整场景已应用。网页中的任务与配置保留，可通过撤销恢复导入前状态。')}}
 function exportSceneMap(sourceId:string){try{const mapping=SceneImport.exportSceneMap(docRef.current,sourceId);download(sourceId+'.scene-map.json',JSON.stringify(mapping,null,2),'application/json');setNotice('已导出稳定标识映射；再次更新普通 GLB 时，在预览中载入此文件。')}catch(e:any){setNotice(e.message)}}
 async function saveServer(signal:AbortSignal){const current=copy(docRef.current);for(const hash of Object.keys(current.assets))await uploadAsset(hash,current.assets[hash].name,signal);const saved=await sceneRequest(serverRevision===undefined?'/scenes':'/scenes/'+current.id+'/draft',{method:serverRevision===undefined?'POST':'PUT',headers:serverRevision===undefined?{}:{'if-match':'"'+serverRevision+'"'},body:JSON.stringify(current),signal});if(mounted.current&&docRef.current.id===current.id){setServerRevision(saved.revision);await localScenes.save(docRef.current,saved.revision);if(JSON.stringify(current)!==JSON.stringify(docRef.current))throw Error('已保存操作开始时的版本，新增改动仍在本地，请再次保存。')}return saved.revision}
 async function releaseServer(){await perform(async signal=>{const revision=await saveServer(signal),result=await sceneRequest('/scenes/'+docRef.current.id+'/releases',{method:'POST',body:JSON.stringify({revision}),signal});setReleaseId(result.release.id);setNotice('已保存可运行版本 '+result.release.id.slice(0,12))})}
 async function startTrial(){await perform(async signal=>{
  const trialSeed=seed,release=await Core.createRelease(docRef.current,engine(),staticOnly);
  try{
   const active=await trialClient.current.start(release,trialSeed,()=>mounted.current&&!signal.aborted);
   if(!active)return;
   updateTrial(active);setPlaying(true);
   setNotice('世界服务正在试运行固定场景版本，运行位置不会写回编辑草稿。');
  }catch(e:any){throw Error('世界服务试运行不可用：'+e.message+'。仍可编辑和预览场景。')}
 })}
 function revealProperties(code?:string){
  panels.reveal();
  requestAnimationFrame(()=>{
   const properties=root.current?.querySelector<HTMLElement>('.se-properties');
   if(!properties)return;
   const field=code==='missing_role'||code==='role_config_mismatch'?'类型标识':code==='floating_obstacle'?'高度':code==='missing_task_target'||code==='moving_task_target'?'作业目标':'';
   const label=field&&Array.from(properties.querySelectorAll('label')).find(el=>el.firstChild?.textContent===field);
   const control=(label||properties).querySelector<HTMLElement>('input:enabled,select:enabled');
   control?.closest('details')?.setAttribute('open','');
   control?.focus({preventScroll:true});
   (control||properties).scrollIntoView({block:'nearest'});
  });
 }
 function fixIssue(issue:any){
  if(issue.code==='need_agent')addEntity('agent');
  else if(issue.code==='need_task')addTask();
  else if(doc.tasks.some((t:any)=>t.id===issue.entityId)){setSelected([]);setTaskId(issue.entityId)}
  else {select(issue.entityId);viewport.current?.focus(issue.entityId)}
  revealProperties(issue.code);
 }
 async function endTrial(){
  const active=trialRef.current;
  if(!active)return;
  setPlaying(false);
  try{await trialClient.current.end(active);if(mounted.current){updateTrial(null);setNotice('')}}
  catch(e:any){throw Error('未能确认试运行会话已结束，请重试：'+e.message)}
 }
 function exportTraining(){void perform(async()=>{const draft=draftFromScene(docRef.current);compileDraft(draft);const data=await TrainingBundle.exportTrainingBundle(draft,assetBytes);download(docRef.current.id+'.3dtraining',data as any,'application/zip');setNotice('已导出场景、训练配置和全部模型')})}
 async function exportProject(){await perform(async()=>{const release=await Core.createRelease(docRef.current,engine(),staticOnly),data=await Bundle.exportBundle(release,assetBytes);download(docRef.current.id+'.3dbox',data as any,'application/zip');setNotice('已导出包含模型与配置的完整工程包')})}
 function exportDraft(){download(doc.id+'.scene.json',JSON.stringify(doc,null,2),'application/json');setNotice('已导出草稿配置；模型请使用完整工程包导出。')}
 function exportReplay(){if(!trial)return;const archive={format:'3dbox-prototype-v1',config:{sceneId:trial.release.world.id,scene:trial.release.world,seed:trial.seed,policy:trialPolicy},frames:trial.frames};(window as any).SandboxReplay.validateArchive(archive,{createWorld:()=>trial.frames[0]});download(doc.id+'-trial.json',JSON.stringify(archive),'application/json');setNotice('已导出仿真回放；外观资源保留在场景工程包中')}
 const currentSelected=selectedEntity;
 const route=training?doc.droneTraining:null;
 const flyHint=!route?'请先初始化训练路线':!canFly?trainingIssues.find((i:any)=>i.severity==='error')?.message:'';
 const hasErrors=displayedIssues.some((i:any)=>i.severity==='error');
 const checkExpanded=checkOpen||hasErrors;
 const saveProject=()=>perform(async signal=>{await saveServer(signal);setServerAvailable(true);setNotice('工程已保存到服务器')});
 const exportLabel=training?'导出训练场':'导出工程包';
 const exportHint=training?flyHint||'打包全部路线和模型':'打包场景配置和模型';
 const exportDisabled=busy||!!sceneImport||training&&!canFly;
 const tree=panel==='objects'?hierarchy.order().filter((e:any)=>{
  if(query.trim()||kindFilter)return (!kindFilter||e.kind===kindFilter)&&[e.name,e.id,labels[e.kind]].join(' ').toLowerCase().includes(query.trim().toLowerCase());
  return !hierarchy.ancestors(e.id).some((a:any)=>collapsed.includes(a.id));
 }):[];
 const parents=new Set(doc.entities.map((e:any)=>e.parentId));
 const initializeRoute=()=>{if(commit(d=>Route.initialize(d))){setPlacing('');select(null)}};
 const [modeling,setModeling]=useState<Launch|null>(null);
 const [recipe,setRecipe]=useState<{hash:string;model?:Recipe}>();
 const modelHash=selected.length===1&&!currentSelected?.visual&&!currentSelected?.importSource?currentSelected?.assetId:undefined;
 useEffect(()=>{
   if(!modelHash)return;
   let active=true;
   assetBytes(modelHash).then(definition).catch(()=>undefined).then(model=>{
     if(active)setRecipe({hash:modelHash,model});
   });
   return()=>{active=false};
 },[modelHash]);
 const currentModel:Recipe|undefined=modelHash&&recipe?.hash===modelHash?recipe?.model:undefined;
 const photoHint=trial?'请先结束试运行':sceneImport?'请先应用或取消整场景导入':busy?'正在处理其他操作':'从单张照片或参数模板创建模型';
 function beginPhoto(file?:File,at?:number[]){
   if(editLocked)return;
   const rect=canvas.current?.getBoundingClientRect();
   const point=at??(rect?.width?viewport.current?.groundPoint(rect.left+rect.width/2,rect.top+rect.height/2):undefined);
   setModeling({file,at:point});
 }
 function revisePhoto(){
   if(editLocked||!currentModel)return;
   try{setModeling({edit:editDraft(currentSelected,currentModel)})}catch(error){setNotice((error as Error).message)}
 }
 function applyPhoto(id:string,next:Document){
   if(docRef.current!==doc||operation.current||trialRef.current||sceneImportRef.current)throw Error('场景已变化，请重新打开建模。');
   if(!commit(d=>Object.assign(d,next)))throw Error('没有可应用的修改。');
   setModeling(null);setPanel('objects');setQuery('');setKindFilter('');setPlacing('');select(id);
   const entity=next.entities.find((e:any)=>e.id===id);
   setNotice('已应用「'+entity.name+'」，可在对象属性中编辑部件。');
   requestAnimationFrame(()=>{viewport.current?.frameAsset(entity);root.current?.focus({preventScroll:true})});
 }
 const verified=baseline&&baseline.doc===doc&&baseline.passed;
 return <div className="scene-editor" inert={covered} ref={root} tabIndex={-1} role="region" aria-label="场景搭建" onKeyDown={e=>{if(e.key==='Tab'){const fields=Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),a[href]')??[]).filter(el=>el.getClientRects().length>0);const first=fields[0],last=fields[fields.length-1];if(first&&last&&(e.shiftKey&&document.activeElement===first||!e.shiftKey&&document.activeElement===last||document.activeElement===root.current)){e.preventDefault();(e.shiftKey?last:first).focus()}return}if(e.key==='Escape'&&placing){setPlacing('');return}if((e.target as HTMLElement).closest('input,textarea,select'))return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();e.shiftKey?redo():undo()}else if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();if(!trial)remove()}else if(e.key==='Escape'){setSelected([]);setTaskId(null)}}}>
  <style>{css}</style>
  {modeling&&<PhotoModeling doc={doc} launch={modeling} close={()=>setModeling(null)} apply={applyPhoto}/>}
  <header className="se-header"><button type="button" disabled={busy||!!sceneImport} title={sceneImport?'请先应用或取消导入预览':undefined} onClick={()=>perform(async()=>{try{await localScenes.save(docRef.current,serverRevision)}catch(e:any){setPersistenceError(true);setSaved('保存失败：'+e.message+'，请导出草稿或工程包');throw Error('草稿未保存，编辑器保持打开。请导出草稿或工程包后再处理存储问题。')}await endTrial();onClose()})}><ArrowLeft size={17}/>工作台</button><input aria-label="场景名称" className="se-title" value={doc.name} maxLength={100} disabled={editLocked} onChange={e=>commit(d=>{d.name=e.target.value})}/><span className="se-save-state" data-error={persistenceError} role="status">{saved}</span><div className="se-header-actions"><button type="button" title="撤销" aria-label="撤销" disabled={!history.current.past.length||editLocked} onClick={undo}><ArrowCounterClockwise size={17}/></button><button type="button" title="重做" aria-label="重做" disabled={!history.current.future.length||editLocked} onClick={redo}><ArrowClockwise size={17}/></button><div className="se-project" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setProjectOpen(false)}} onKeyDown={e=>{if(e.key==='Escape'&&projectOpen){e.stopPropagation();closeProject()}}}>
    <button ref={projectTrigger} type="button" className="se-file-toggle" aria-controls="se-project-actions" aria-expanded={projectOpen} onClick={()=>setProjectOpen(!projectOpen)}><span className="se-mobile-title">工程</span><span className="se-desktop-title">文件 ▾</span></button>
    <div id="se-project-actions" className="se-project-actions" data-open={projectOpen} onClick={()=>{if(projectOpen)closeProject()}}>
     <button type="button" disabled={busy||locked} onClick={()=>fileInput.current?.click()}><UploadSimple size={16}/>导入文件</button>
     <button type="button" title={photoHint} disabled={editLocked} onClick={()=>beginPhoto()}><CameraPlus size={16}/>照片建模</button>
     <button type="button" disabled={editLocked} onClick={()=>chooseSceneFile()}><UploadSimple size={16}/>导入整场景</button>
     <button className="se-quick-save" disabled={busy||locked} onClick={saveProject}>保存工程到服务器</button>
     <button className="se-quick-export" title={exportHint} disabled={exportDisabled} onClick={training?exportTraining:exportProject}>{exportLabel}</button>
     <button className="se-quick-export" disabled={busy} onClick={exportDraft}>导出草稿配置（不含模型）</button>
    </div></div>
    <div className="se-desktop-actions">
     <ActionMenu label="保存" primary={<button aria-label="保存工程到服务器" title="将工程和模型保存到服务器，需要登录" disabled={busy||locked} onClick={saveProject}><FloppyDisk size={16}/>保存</button>}>
      <button disabled={busy||locked} onClick={saveProject}>保存完整工程到服务器</button>
      <button disabled={editLocked} onClick={()=>{const next=Routes.fork(doc);next.name=(next.name+' 副本').slice(0,100);openDocument(next)}}>在本机另存副本</button>
      {training&&<button disabled={editLocked||!canFly||published?.doc===doc} onClick={publish}>保存当前路线为课程版本</button>}
     </ActionMenu>
     <ActionMenu label="导出" primary={<button aria-label={exportLabel} title={exportHint} disabled={exportDisabled} onClick={training?exportTraining:exportProject}><DownloadSimple size={16}/>导出</button>}>
      <button disabled={exportDisabled} onClick={training?exportTraining:exportProject}>{training?'全部路线与模型（.3dtraining）':'完整工程（.3dbox）'}</button>
      <button disabled={busy} onClick={exportDraft}>草稿配置（JSON，不含模型）</button>
     </ActionMenu>
    </div>{training&&!locked?<><button title={flyHint||"登录后验证当前路线"} disabled={!canFly||editLocked||checking} onClick={()=>void checkBaseline()}>{checking?'验证中…':'验证航线'}</button><button className="se-primary" title={flyHint||"使用当前路线试飞"} disabled={!canFly||editLocked||!onTrain} onClick={launchTraining}><Play size={16}/>试飞</button></>:<>{onApply&&<button type="button" aria-describedby="se-apply-note" title={blocking?"请先处理场景检查中的阻断项":undefined} disabled={busy||blocking||locked} onClick={()=>perform(async()=>onApply(await Core.createRelease(docRef.current,engine(),staticOnly)))}>应用场景到工作台</button>}<button type="button" className="se-primary" title={blocking?"请先处理场景检查中的阻断项":undefined} disabled={busy||blocking||locked} onClick={startTrial}><Play size={16}/>试运行</button></>}</div></header>
  <input type="file" hidden multiple data-import="asset" ref={fileInput} accept=".glb,.3dbox,.3dobject,.3dtraining,.json,.yaml,.yml" onChange={e=>{void importFiles(e.target.files);e.target.value=''}}/>
  <input hidden type="file" data-import="scene" ref={sceneFileInput} accept=".glb" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void beginSceneImport(file,sourceTarget.current)}}/>
  <div className="se-body" data-training={training} style={panels.style} data-left={panels.hidden.left} data-right={panels.hidden.right}>
   {panels.divider('left')}{panels.divider('right')}
   <button type="button" className="se-mobile-toggle se-library-toggle" aria-controls="se-library" aria-expanded={libraryOpen} onClick={()=>setLibraryOpen(!libraryOpen)}>{libraryOpen?'收起对象与资源':'展开对象与资源'}</button>
   <aside id="se-library" className="se-library" data-open={libraryOpen}><div className="se-tabs" role="tablist" aria-label="场景资源">{[['objects','对象'],['local','本地'],['server','服务器'],['templates','模板'],['training','训练']].map(([key,label])=><button type="button" role="tab" aria-selected={panel===key} key={key} onClick={()=>{setPanel(key);if(key==='server')sceneRequest('/scenes').then(v=>{setServerList(v.scenes);setServerAvailable(true)}).catch(e=>setNotice(e.message))}}>{label}</button>)}</div>
    {panel==='training'?<SceneTrainingSettings onRoute={fn=>{if(commit(fn)){setPlacing('');select(null)}}} issues={trainingIssues} placing={placing} onPlace={setPlacing} onNew={()=>newTraining()} onHistory={onTrain?()=>void openFlight():undefined} document={doc} selected={selected[0]} disabled={editLocked} onChange={next=>commit(d=>Object.assign(d,next))} onSelect={id=>{select(id);viewport.current?.focus(id)}} onLaunch={onTrain?launchTraining:undefined} onExport={exportTraining}>
     {onTrain&&<TrainingLibrary key={doc.id} document={doc} onRefresh={setLocalList} disabled={editLocked} open={openTraining} play={openFlight}/>}
    </SceneTrainingSettings>:panel==='templates'?<TemplatePanel rows={templateRows} scope={templateScope} onScope={setTemplateScope} busy={busy} locked={locked} selectionKey={selected.join(',')} selectionName={selectedEntity?.name??''} selectionCount={selected.filter(id=>hierarchy.byId.has(id)).length} error={templateError} onSave={saveSelectionTemplate} onPlace={placeTemplate} onExport={exportTemplate} onUpload={uploadTemplate} onRemove={removeTemplate} onImport={importTemplate} onRefresh={refreshTemplates}/>:panel==='objects'?<><section><h2>添加对象</h2><Palette labels={labels} disabled={editLocked} add={addEntity}/>
      <button type="button" className="se-import se-photo" disabled={editLocked} title={photoHint} onClick={()=>beginPhoto()}><CameraPlus size={18}/>照片建模</button>
      <button type="button" className="se-import" disabled={busy||locked} onClick={()=>fileInput.current?.click()}><UploadSimple size={17}/>导入 Blender GLB</button><p className="se-hint">模型先作为装饰导入，可在属性中设置为障碍或设备。</p>{Object.entries(doc.assets).map(([hash,asset]:any)=><button type="button" className="se-asset" key={hash} disabled={editLocked} draggable={!editLocked} onDragStart={e=>e.dataTransfer.setData('application/3dbox-object',JSON.stringify({kind:'decoration',assetId:hash}))} onClick={()=>addEntity('decoration',hash)}><Cube size={16}/>{asset.name}</button>)}{Object.keys(doc.importSources??{}).length>0&&<div className="se-import-sources"><h3>Blender 导入来源</h3>{Object.entries(doc.importSources).map(([id,source]:any)=><div key={id}><b>{source.label} · 第 {source.version} 版</b><button type="button" disabled={editLocked} onClick={()=>chooseSceneFile(id)}>更新来源</button><button type="button" disabled={busy||!!sceneImport} onClick={()=>exportSceneMap(id)}>导出映射</button></div>)}</div>}</section>
    <section className="se-tree"><div className="se-section-head"><h2>场景对象 <span>{doc.entities.length}</span></h2><button type="button" disabled={!selected.length||editLocked} title="复制所选对象" aria-label="复制所选对象" onClick={duplicate}><Copy size={15}/></button><button type="button" disabled={!selected.length||editLocked} title="删除所选对象" aria-label="删除所选对象" onClick={remove}><Trash size={15}/></button></div>{doc.entities.length===0&&<p className="se-hint">从上方添加对象，或把 GLB 文件拖入画布。</p>}<div className="se-search"><input type="search" aria-label="搜索场景对象" placeholder="搜索对象" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="筛选对象类型" value={kindFilter} onChange={e=>setKindFilter(e.target.value)}><option value="">全部类型</option>{Object.entries(labels).map(([key,value])=><option key={key} value={key}>{value}</option>)}</select></div>
     {!tree.length&&doc.entities.length>0&&<p role="status">没有匹配的对象</p>}
     {tree.map((e:any)=><div className={'se-tree-row'+(selected.includes(e.id)?' selected':'')} key={e.id} data-inherited-hidden={hierarchy.isHidden(e.id)} style={{paddingLeft:Math.min(hierarchy.ancestors(e.id).length,8)*10}}>
      {parents.has(e.id)&&!query.trim()&&!kindFilter&&<button aria-label={'折叠或展开'+e.name} aria-expanded={!collapsed.includes(e.id)}
       onClick={()=>setCollapsed(v=>v.includes(e.id)?v.filter(id=>id!==e.id):[...v,e.id])}>{collapsed.includes(e.id)?'▸':'▾'}</button>}
      <button type="button" className="se-object-name"  onClick={event=>select(e.id,multiSelect||event.ctrlKey||event.metaKey)} onDoubleClick={()=>viewport.current?.focus(e.id)}><Cube size={14}/><span>{e.name||'未命名对象'}</span></button><button type="button" aria-label={(e.hidden?'显示':'隐藏')+e.name} disabled={editLocked} onClick={()=>commit(d=>{const target=d.entities.find((v:any)=>v.id===e.id);target.hidden=!target.hidden})}>{e.hidden?<EyeSlash size={13}/>:<Eye size={13}/>}</button><button type="button" aria-label={(e.locked?'解锁':'锁定')+e.name} disabled={editLocked} onClick={()=>commit(d=>{const target=d.entities.find((v:any)=>v.id===e.id);target.locked=!target.locked})}>{e.locked?<Lock size={13}/>:<LockOpen size={13}/>}</button></div>)}</section></>:<section><h2>{panel==='local'?'此浏览器中的工程':'服务器共享场景'}</h2><button type="button" disabled={busy||locked} onClick={()=>newScene(false)}><Plus size={14}/>新建巡检场景</button><button type="button" disabled={busy||locked} onClick={()=>newScene(true)}>新建空白场景</button><button type="button" disabled={editLocked} onClick={newTransport}>新建运输中断试题</button><button type="button" disabled={busy||locked} onClick={()=>{try{openDocument(Core.fromScene(sourceScene(),engine(),42,staticOnly))}catch(e:any){setNotice(e.message)}}}>复制工作台当前场景</button><button type="button" disabled={busy||locked} onClick={()=>{const next=Routes.fork(doc);next.name=(next.name+' 副本').slice(0,100);openDocument(next)}}>当前工程另存副本</button>{(panel==='local'?localList:serverList).map(row=><button type="button" className="se-document" key={row.id} disabled={busy||locked} onClick={()=>{void perform(async()=>{const value=panel==='local'?await localScenes.read(row.id):await sceneRequest('/scenes/'+row.id);openDocument(value.document,value.serverRevision??value.revision);setPanel('objects')})}}><b>{row.document?.name??row.name}</b><small>{row.updatedAt??row.updated_at}</small></button>)}{panel==='server'&&!serverAvailable&&<p className="se-hint">登录并启动 Scene 服务后可使用服务器保存。本地搭建不需要连接服务。</p>}</section>}
   </aside>
   <div className="se-workspace" role="main"><div className="se-view-tools">{panels.toggle("left")}
    {!lesson&&!locked&&onTrain&&<button type="button" className="se-tutorial-entry" disabled={editLocked} onClick={()=>setLesson({})}>搭建教程</button>}
    {[[ 'translate','移动',ArrowsOutCardinal],['rotate','旋转',Rotate],['scale','缩放',ArrowsOut]].map(([key,label,Icon]:any)=><button type="button" key={key} disabled={editLocked} aria-pressed={mode===key} onClick={()=>{setPlacing('');setMode(key)}}><Icon size={15}/>{label}</button>)}<label className="se-check"><input type="checkbox" checked={snap} onChange={e=>setSnap(e.target.checked)}/>吸附</label><button type="button" onClick={()=>viewport.current?.top()}><Crosshair size={15}/>俯视</button><button type="button" aria-pressed={multiSelect} onClick={()=>setMultiSelect(!multiSelect)}>多选</button>{training&&doc.droneTraining&&<button onClick={()=>viewport.current?.overview()}>路线总览</button>}
    {training&&<>
     <label className="se-check"><input type="checkbox" checked={showCollision} onChange={e=>setShowCollision(e.target.checked)}/>碰撞范围</label>
     {doc.entities.some((e:any)=>e.config?.trainingRoof)&&<label className="se-check" title="只隐藏外观，保留碰撞"><input type="checkbox" checked={cutaway} onChange={e=>setCutaway(e.target.checked)}/>剖开屋顶</label>}
    </>}<span>{doc.world.worldSize} × {doc.world.worldSize} m</span>{panels.toggle("right")}</div>
    {training&&!locked&&!lesson&&<div data-empty={!route} className="se-steps" aria-label="训练搭建步骤">
     {!route?<><span>保留场景对象，添加起点、圆环和终点</span><button className="se-primary" disabled={editLocked} onClick={initializeRoute}>初始化训练路线</button></>:<>
      <span>✓ 创建训练场</span>
      <button onClick={()=>{panels.reveal('left');setLibraryOpen(true);setPanel('training');requestAnimationFrame(()=>root.current?.querySelector('.se-route-palette')?.scrollIntoView({block:'nearest'}))}}>{route.gates.length?'✓':'2'} 布置器材</button>
      <button onClick={()=>viewport.current?.overview()}>{canFly?'✓':'3'} 调整路线</button>
      <button disabled={!canFly||checking||editLocked} title={flyHint||'运行基准验证'} onClick={()=>void checkBaseline()}>{verified?'✓':'4'} 验证航线</button>
      <button disabled={!canFly||editLocked||!onTrain} title={flyHint||'打开试飞'} onClick={launchTraining}>{flown===doc?'✓':'5'} 试飞</button>
     </>}
    </div>}
    {lesson&&!locked&&<FlightTutorial lesson={lesson} doc={doc} training={training} disabled={editLocked}
     error={trainingIssues.find((i:any)=>i.severity==='error')?.message}
     start={()=>newTraining(true)} exit={()=>{setLesson(null);setPlacing('')}}
     resume={()=>{panels.reveal('left');setPanel('training');setLibraryOpen(true);if(lesson.courseId)openTraining(doc.id,lesson.courseId)}}
     place={point=>placeTraining('circle',point)} select={id=>{setPlacing('');select(id)}} commit={commit} fly={launchTraining}/>}
    <div className="se-canvas-wrap" onDragOver={e=>{e.preventDefault();if(training&&placing)viewport.current?.preview(placing,e.clientX,e.clientY)}} onDragLeave={()=>viewport.current?.preview(null)} onDrop={e=>{e.preventDefault();if(busy||locked)return;
     const shape=e.dataTransfer.getData('application/3dbox-training');
     if(training&&shape){placeTraining(shape,viewport.current?.trainingPoint(shape,e.clientX,e.clientY));setPlacing('');return}
     if(e.dataTransfer.files.length){
       const files=Array.from(e.dataTransfer.files);
       if(files.some(f=>f.type.startsWith('image/')||/\.(png|jpe?g)$/i.test(f.name))){
         if(files.length!==1){setNotice('每次请只拖入一张照片。');return}
         beginPhoto(files[0],viewport.current?.groundPoint(e.clientX,e.clientY));return;
       }
       void importFiles(e.dataTransfer.files);return
     }try{const value=JSON.parse(e.dataTransfer.getData('application/3dbox-object'));if(value.templateId){void placeTemplate(value.templateId,{position:viewport.current?.groundPoint(e.clientX,e.clientY)??[50,0,50],rotation:value.rotation??0,scale:value.scale??1});return}if(Object.prototype.hasOwnProperty.call(labels,value.kind))addEntity(value.kind,value.assetId,viewport.current?.groundPoint(e.clientX,e.clientY))}catch{}}}><canvas ref={canvas} aria-label="场景三维编辑画布"/>
    <ViewActions viewport={viewport} id={selected[0]}/>
    {suggestedPoint&&!editLocked&&<button className="se-suggest" ref={suggestion} aria-label="在此放置圆环" title="在此放置圆环" onClick={()=>placeTraining('circle',suggestedPoint)}><Plus size={20} weight="bold"/></button>}
    {placing&&<div className="se-placement">点击放置{({...shapes,start:'起点',finish:'终点',obstacle:'障碍'} as Record<string,string>)[placing]} <button onClick={()=>setPlacing('')}>退出放置</button></div>}
    {graphicsError&&<p className="se-graphics-warning"  role="status">{graphicsError}</p>}<p className="se-canvas-help"><span className="se-pointer-help">拖动旋转 · 滚轮缩放 · Ctrl / ⌘ 多选</span><span className="se-touch-help">单指拖动旋转 · 双指捏合缩放 · 点「多选」选择多个对象</span> · {training?'虚线表示顺序，箭头表示穿越方向，红色标记冲突或方向问题':'黄色线框为实际障碍范围'}</p>{trial&&<div className="se-trial"><b>独立试运行 · T+{trial.world.tick}</b><span>{trial.world.tasks.filter((t:any)=>t.status==='done').length}/{trial.world.tasks.length} 项任务完成</span><button type="button" onClick={()=>setPlaying(v=>!v)} disabled={busy||trial.world.done||trialLimit(trial)}>{playing?<Pause size={15}/>:<Play size={15}/>} {playing?'暂停':'继续'}</button><button type="button" disabled={busy} onClick={()=>perform(async()=>{await endTrial();setNotice('已结束试运行并返回编辑，出生配置保持不变')})}><Stop size={15}/>返回编辑</button><button type="button" onClick={()=>{try{exportReplay()}catch(e:any){setNotice(e.message)}}}>导出回放</button></div>}</div>
    {sceneImport&&sceneImportPreview&&<SceneImportPanel pending={sceneImport} preview={sceneImportPreview} sources={doc.importSources} busy={busy} onChoice={importChoice} onLayout={layout=>setSceneImport((current:any)=>current?{...current,layout}:current)} onSource={changeImportSource} onMapping={loadSceneMap} onFocus={id=>{setSelected([id]);setTaskId(null);viewport.current?.focus(id)}} onCancel={cancelSceneImport} onApply={applySceneImport}/>}
    <section className="se-validation" data-open={checkExpanded} aria-label={panel==='training'?'训练检查':'场景检查'}><div className="se-section-head"><h2>{panel==='training'?'训练检查':'场景检查'} <span>{displayedIssues.filter((i:any)=>i.severity==='error').length} 个阻断项 · {displayedIssues.filter((i:any)=>i.severity==='warning').length} 条提示</span></h2>{!hasErrors&&<button aria-expanded={checkExpanded} onClick={()=>setCheckOpen(!checkOpen)}>{checkExpanded?'收起详情':'检查详情'}</button>}<span>{releaseId?'已保存版本 '+releaseId.slice(0,12):'草稿'}</span></div>
     {!locked&&panel!=='training'&&<div className="se-readiness" data-blocked={blocking}>
      <strong>{blocking?'待修正':'可试运行'}</strong>
      <span>{agentCount} 台设备 · {doc.tasks.length} 项任务</span>
      {!blocking&&<span>试运行使用独立会话，结果不会写回草稿。</span>}
     </div>}
     {(busy||notice)&&<p className="se-notice" role="status">{busy?'正在处理，请稍候… ':''}{notice}</p>}
     {displayedIssues.length>0&&<ul>{displayedIssues.map((issue:any,i:number)=>{
      const add=issue.code==='need_agent'?'添加首台设备':issue.code==='need_task'?'添加首项任务':'';
      const exists=issue.entityId&&(doc.entities.some((e:any)=>e.id===issue.entityId)||doc.tasks.some((t:any)=>t.id===issue.entityId));
      return <li key={i} className={issue.severity}>
       <span>{issue.severity==='error'?'需要处理':'提示'}</span>{issue.message}
       {(add||exists)&&<button type="button" disabled={editLocked} onClick={()=>fixIssue(issue)}>{add||'定位属性'}</button>}
      </li>
     })}</ul>}
     {training&&baseline&&baseline.doc===doc&&<p className="se-notice" role="status">{baseline.text}{baseline.entityId&&<button onClick={()=>fixIssue(baseline)}>定位未通过的器材</button>}</p>}
     {panel==='training'&&!displayedIssues.length&&<p className="se-hint">当前训练配置通过检查，可进入场景训练。</p>}
     {onApply&&!training&&!locked&&<p id="se-apply-note" className="se-hint">应用到工作台将替换下次运行的场景{nextSceneName?'「'+nextSceneName+'」':''}，导航和通信使用场景默认值。当前世界保持不变。</p>}
    </section>
   </div>
   <aside className="se-properties">
    {!training&&(doc.id.startsWith('transport-')||doc.tasks.some((t:any)=>t.id==='deliver'&&t.targetEntityId==='resource-site'))&&
      <TransportPublication doc={doc} world={compilation.world} disabled={editLocked} blocked={blocking} change={commit} perform={perform}/>}
    <section>{sceneImport&&<p className="se-hint se-import-pending-note">正在预览整场景，请在导入面板中应用或取消。原草稿尚未修改。</p>}<h2>{selected.length>1?'已选 '+selected.length+' 个对象':currentSelected?'对象属性':task?'任务属性':route?'训练场设置':'场景设置'}</h2>{trial&&<p className="se-hint">试运行使用固定版本。返回编辑后修改配置。</p>}
    {currentModel?<div className="se-photo-actions">
      <button className="se-primary" disabled={editLocked||hierarchy.isLocked(currentSelected.id)} onClick={revisePhoto}>编辑部件</button>
      <button type="button" title="导出含建模参数的原始资产" disabled={editLocked} onClick={()=>perform(async()=>{
        const data=await assetBytes(modelHash);
        download(currentSelected.name+'.glb',data as BlobPart,'model/gltf-binary');
      })}><DownloadSimple size={16}/>导出模型 GLB</button>
      <span>照片建模 · {currentModel.parts.filter(p=>p.visible).length} 组</span>
    </div>:modelHash&&recipe?.hash===modelHash?<p className="se-hint">没有可编辑的部件参数，仅可整体编辑。</p>:null}
    {training&&currentSelected&&<GateInspector doc={doc} entity={currentSelected} commit={commit} select={select} disabled={editLocked||hierarchy.isLocked(currentSelected.id)||hierarchy.descendants(currentSelected.id).some((id:string)=>hierarchy.isLocked(id))}/>}
    {currentSelected?<fieldset disabled={editLocked||hierarchy.isLocked(currentSelected.id)}><label>名称<input value={currentSelected.name} maxLength={100} onChange={e=>patchEntity(v=>{v.name=e.target.value})}/></label><label>仿真类型<select aria-label="仿真类型" value={currentSelected.kind} onChange={e=>patchEntity(v=>{v.kind=e.target.value;if(v.kind==='agent'&&!v.config.role)v.config={role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'}})}>{Object.entries(labels).map(([kind,label])=><option value={kind} key={kind}>{label}</option>)}</select></label><label className="se-parent-label">父级对象<select aria-label="父级对象" value={currentSelected.parentId??''} onChange={e=>patchEntity(v=>{if(e.target.value)v.parentId=e.target.value;else delete v.parentId})}><option value="">无父级</option>{doc.entities.filter((e:any)=>e.id!==currentSelected.id&&!hierarchy.descendants(currentSelected.id).includes(e.id)).map((e:any)=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label>{hierarchy.descendants(currentSelected.id).length>0&&<p className="se-group-hint">有 {hierarchy.descendants(currentSelected.id).length} 个子对象。移动、旋转与等比缩放会作用于整组。</p>}<button type="button" className="se-template-shortcut" onClick={()=>setPanel('templates')}>保存为对象模板</button><details open><summary>位置（米）</summary><div className="se-fields">{['东向 X','高度','南向 Z'].map((label,i)=><NumberField key={label} label={label} value={currentSelected.position[i]} onChange={n=>patchEntity(v=>{v.position[i]=n;v.randomSpawn=false})}/>)}</div></details><details open><summary>尺寸（米）</summary><div className="se-fields">{['宽','高','深'].map((label,i)=><NumberField key={label} label={label} min={.1} disabled={hierarchy.descendants(currentSelected.id).length>0} value={currentSelected.size[i]} onChange={n=>patchEntity(v=>{v.size[i]=n})}/>)}</div>{hierarchy.descendants(currentSelected.id).length>0&&<NumberField label="整体缩放倍数" value={1} min={.01} step={.1} onChange={n=>{if(n>0)patchEntity(v=>{v.size=v.size.map((size:number)=>size*n)})}}/>}</details><details open><summary>旋转</summary><NumberField label="朝向（度）" value={currentSelected.rotation*180/Math.PI} min={-360} max={360} step={15} onChange={n=>patchEntity(v=>{v.rotation=n*Math.PI/180;v.randomSpawn=false})}/></details><div className="se-inline"><button type="button" onClick={()=>commit(d=>{for(const id of selected)if(!Core.ancestors(d,id).some((e:any)=>selected.includes(e.id))){const entity=d.entities.find((e:any)=>e.id===id);Core.transformEntity(d,id,{position:[entity.position[0],0,entity.position[2]]})}})}>贴地</button><button type="button" onClick={()=>viewport.current?.focus(currentSelected.id)}>定位对象</button></div>
    <details open><summary>业务属性</summary>
    {currentSelected.assetId&&<label>模型资产<select aria-label="模型资产" value={currentSelected.assetId} onChange={e=>patchEntity(v=>{v.assetId=e.target.value;delete v.visual})}>{Object.entries(doc.assets).map(([hash,a]:any)=><option value={hash} key={hash}>{a.name}</option>)}</select></label>}
    <label className="se-check"><input type="checkbox" checked={!!currentSelected.config?.trainingRoof} onChange={e=>patchEntity(v=>{v.config??={};v.config.trainingRoof=e.target.checked})}/>训练总览中剖开此对象</label>{currentSelected.kind==='obstacle'&&<p className="se-hint">{panel==='training'?'训练使用支持悬空、随对象水平旋转的三维矩形代理；黄色线框显示碰撞范围。':'使用贴地的矩形障碍代理。旋转时按外接矩形阻挡通行。'}</p>}
    {currentSelected.kind==='agent'&&<><h3>设备参数</h3><label>类型标识<input value={currentSelected.config.role??''} onChange={e=>patchEntity(v=>{v.config.role=e.target.value;v.randomSpawn=false})}/></label><label>显示名称<input value={currentSelected.config.label??''} onChange={e=>patchEntity(v=>{v.config.label=e.target.value})}/></label><label>能力（逗号分隔）<input value={(currentSelected.config.capabilities??[]).join(',')} onChange={e=>patchEntity(v=>{v.config.capabilities=e.target.value.split(/[,，]/).map((x:string)=>x.trim()).filter(Boolean)})}/></label><NumberField label="速度" value={currentSelected.config.speed??1.2} min={.1} max={100} onChange={n=>patchEntity(v=>{v.config.speed=n})}/><label>移动方式<select aria-label="移动方式" value={currentSelected.config.mobility??'ground'} onChange={e=>patchEntity(v=>{v.config.mobility=e.target.value})}><option value="ground">地面</option><option value="air">空中</option><option value="water">水面（需要水域场景）</option></select></label><p className="se-hint">同一类型的设备共享参数。缩放外观不会改变仿真运动代理。</p></>}
    {currentSelected.kind==='sensor'&&<><NumberField label="感知范围" value={currentSelected.config.range??30} min={1} onChange={n=>patchEntity(v=>{v.config.range=n})}/><NumberField label="上报间隔（步）" value={currentSelected.config.interval??10} min={1} step={1} onChange={n=>patchEntity(v=>{v.config.interval=n})}/></>}
    {currentSelected.kind==='terrain'&&<><NumberField label="速度系数" value={currentSelected.config.speedFactor??.7} min={.2} max={1} onChange={n=>patchEntity(v=>{v.config.speedFactor=n})}/><NumberField label="耗能系数" value={currentSelected.config.energyFactor??1.2} min={1} max={5} onChange={n=>patchEntity(v=>{v.config.energyFactor=n})}/></>}
    </details></fieldset>:task?<fieldset disabled={editLocked}><label>任务名称<input value={task.name} onChange={e=>patchTask(t=>{t.name=e.target.value})}/></label><label>行为<select aria-label="任务行为" value={task.behavior} onChange={e=>patchTask(t=>{t.behavior=e.target.value})}>{['survey','detect','confirm','deliver','repair','verify','sample','deploy','build'].map(v=><option key={v}>{v}</option>)}</select></label><label>设备类型<input value={task.role} onChange={e=>patchTask(t=>{t.role=e.target.value})}/></label><label>所需能力<input value={task.capability} onChange={e=>patchTask(t=>{t.capability=e.target.value})}/></label><label>作业目标<select aria-label="作业目标" value={task.targetEntityId??''} onChange={e=>patchTask(t=>{if(e.target.value)t.targetEntityId=e.target.value;else{delete t.targetEntityId;t.target??=[75,75]}})}><option value="">使用坐标</option>{doc.entities.map((v:any)=><option key={v.id} value={v.id}>{v.name}</option>)}</select></label>{!task.targetEntityId&&<div className="se-fields">{['东向 X','南向 Z'].map((label,i)=><NumberField key={label} label={label} value={task.target?.[i]??75} onChange={n=>patchTask(t=>{t.target??=[75,75];t.target[i]=n})}/>)}</div>}<NumberField label="作业耗时（步）" value={task.duration} min={1} step={1} onChange={n=>patchTask(t=>{t.duration=n})}/><h3>前置任务</h3>{doc.tasks.filter((t:any)=>t.id!==task.id).map((t:any)=><label className="se-check" key={t.id}><input type="checkbox" checked={task.dependsOn.includes(t.id)} onChange={e=>patchTask(v=>{v.dependsOn=e.target.checked?[...v.dependsOn,t.id]:v.dependsOn.filter((id:string)=>id!==t.id)})}/>{t.name}</label>)}<button type="button" className="se-danger" onClick={()=>{commit(d=>{d.tasks=d.tasks.filter((t:any)=>t.id!==task.id);for(const t of d.tasks)t.dependsOn=t.dependsOn.filter((id:string)=>id!==task.id)});setTaskId(null)}}><Trash size={14}/>删除任务</button></fieldset>:<fieldset disabled={editLocked}><NumberField label="世界边长（米）" value={doc.world.worldSize} min={100} max={256} step={1} onChange={n=>commit(d=>{d.world.worldSize=n})}/>{route?<><NumberField label="训练限高（米）" value={route.ceiling} min={2} max={100} onChange={n=>commit(d=>{d.droneTraining.ceiling=n})}/>
    <NumberField label="起飞高度（米）" value={route.takeoffHeight} min={.5} max={10} onChange={n=>commit(d=>{d.droneTraining.takeoffHeight=n})}/>
    <NumberField label="终点半径（米）" value={route.finishRadius} min={.5} max={5} onChange={n=>commit(d=>{d.droneTraining.finishRadius=n})}/>
    <div className="se-inline"><button onClick={()=>{select(route.startEntityId);viewport.current?.focus(route.startEntityId)}}>定位起点</button>
    <button onClick={()=>{select(route.finishEntityId);viewport.current?.focus(route.finishEntityId)}}>定位终点</button></div>
    <p className="se-hint">可直接点画布上的编号选择器材。按箭头方向通过全部器材，再飞入终点球。虚线仅表示顺序。</p>
    </>:<><NumberField label="默认感知范围" value={doc.world.sensorRange} min={1} onChange={n=>commit(d=>{d.world.sensorRange=n})}/><NumberField label="通信范围" value={doc.world.communication.range} min={1} onChange={n=>commit(d=>{d.world.communication.range=n})}/><NumberField label="通信延迟（步）" value={doc.world.communication.delay} min={1} step={1} onChange={n=>commit(d=>{d.world.communication.delay=n})}/><NumberField label="试运行种子" value={seed} min={0} max={4294967295} step={1} onChange={n=>{if(Number.isInteger(n)&&n>=0&&n<=4294967295){setSeed(n);commit(d=>{d.runtimeDefaults={...d.runtimeDefaults,seed:n}})}}}/><p className="se-hint">草稿自动保存在当前浏览器。发布版本或保存到服务器需要管理员登录。</p></>}</fieldset>}
   </section>
   {route&&<section><h2>路线显示</h2>
    <label className="se-check"><input type="checkbox" checked={showHeight} onChange={e=>setShowHeight(e.target.checked)}/>高度与地面投影</label>
    {doc.trainingRoutes?.length>0&&<fieldset className="se-comparison"><legend>叠加对比路线</legend>
     {doc.trainingRoutes.map((t:any,i:number)=><label className="se-check" key={t.courseId}>
      <input type="checkbox" checked={compare.includes(t.courseId)} onChange={()=>setCompare(ids=>ids.includes(t.courseId)?ids.filter(id=>id!==t.courseId):[...ids,t.courseId])}/>
      <span style={{color:'hsl('+((i*137+270)%360)+' 88% 76%)'}}>●</span>{Routes.routeName(t)}</label>)}
    </fieldset>}
   </section>}
   {training?<section><h2>保存与分享</h2>
    {route&&<>
     <p className="se-hint">登录后保存当前路线与场景模型。试飞使用刚保存的版本，修改后切回草稿。</p>
     <button type="button" disabled={editLocked||!canFly||published?.doc===doc} onClick={publish}>保存课程版本</button>
     {published&&published.doc===doc&&<ShareCode reference={published.reference}/>}
     <p className="se-hint">跨服务器分享请点顶部「导出」，工程包包含所有路线与模型。</p>
    </>}
    <button disabled={busy} onClick={exportDraft} title="仅包含 JSON 配置，不含模型">导出草稿配置</button>
    <p className="se-hint">草稿自动保存到本机。验证航线需要登录，验证失败仍可手动试飞。</p>
   </section>:<><section><div className="se-section-head"><h2>任务 <span>{doc.tasks.length}</span></h2><button type="button" disabled={editLocked} aria-label="添加任务" onClick={addTask}><Plus size={16}/></button></div>{doc.tasks.map((t:any)=><button type="button" className={'se-task'+(taskId===t.id?' selected':'')} key={t.id} onClick={()=>{setSelected([]);setTaskId(t.id)}}><b>{t.name}</b><small>{t.behavior} · {t.dependsOn.length} 项依赖{trial?' · '+(trial.world.tasks.find((x:any)=>x.id===t.id)?.status??''):''}</small></button>)}{!doc.tasks.length&&<p className="se-hint">添加任务并选择设备能力、目标及依赖。</p>}</section><section><h2>保存与版本</h2><button type="button" title={blocking?"请先处理场景检查中的阻断项":undefined} disabled={busy||blocking||locked} onClick={releaseServer}>发布可运行版本</button><button type="button" disabled={busy} onClick={exportDraft} title="仅包含 JSON 配置，不含模型">导出草稿配置</button><p className="se-hint">自动保存位于此浏览器。工程包携带模型，可迁移到其他机器。当前服务器库使用 Console 管理员身份。</p></section><ReleasePanel sceneId={doc.id} publishedId={releaseId} seed={seed} locked={editLocked} onShowRuns={onShowRuns&&!trial?()=>{void perform(async()=>{try{await localScenes.save(docRef.current,serverRevision);onShowRuns()}catch(e:any){setPersistenceError(true);setSaved('保存失败：'+e.message+'，请导出草稿');throw e}})}:undefined}/></>}</aside>
  </div>
 </div>;
}
