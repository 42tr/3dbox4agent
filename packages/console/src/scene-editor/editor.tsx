import {useState,useRef,useEffect,useMemo} from 'react';
import {SceneStart} from './scene-start';
import Runtime from '../../../scene-core/src/runtime.js';
import {createGardenMaze} from './garden-maze';
import {useEditHistory} from '../edit-history';
import {TaskFlowEditor} from './task-flow-editor';
import {TaskSceneDialog} from './task-scene-dialog';
import type {TaskScene,TaskSceneInfo} from './task-scenes';
import {loadExample,type Example} from '../evaluation/examples';
import type {Draft} from '../evaluation/model';
import {EvaluationStudio} from '../evaluation/studio';
import {Robot} from '@phosphor-icons/react';
import {behaviorHint,behaviors,connect,deleteBlock,makeTask,status as taskStatus} from './task-flow-model';
import {BookOpen,CameraPlus,CaretDoubleDown,CaretDoubleUp,FlowArrow} from '@phosphor-icons/react';
import {PhotoModeling,type Launch} from './photo-modeling/PhotoModeling';
import {definition,editDraft} from './photo-modeling/project';
import type {Recipe} from './photo-modeling/model';
import {ActionMenu,Palette,ShapeColors,ViewActions,usePanels} from './workspace-tools';
import {isBasicShape,shapeAsset} from './basic-shapes';
import {freePosition,groupSelection,ungroupSelection} from './object-layout';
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
import {SceneTutorial} from './scene-tutorial';
import {HallTutorial,type HallEntry} from './hall-tutorial';
import Hall from './hall-project';
import {hallBytes} from './hall-view';
import type {GuideTools} from './scene-guide';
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

export function SceneEditor({initialTraining,initialTaskScene,onTaskScene,onClose,sourceScene,onApply,onShowRuns,onTrain,nextSceneName,covered=false}:{initialTraining?:boolean;initialTaskScene?:TaskScene;onTaskScene?:(info:TaskSceneInfo)=>void;nextSceneName?:string|null;covered?:boolean;onClose:()=>void;sourceScene:()=>any;onApply?:(release:any)=>void;onShowRuns?:()=>void;onTrain?:(draft?:FlightDraft,reference?:CourseReference,onFly?:()=>void)=>void}){
 const [doc,setDoc]=useState<Document>(()=>initialTaskScene?Routes.fork(initialTaskScene.document):Core.createDocument(uid('scene'),'未命名场景',true));
 const [saveSceneOpen,setSaveSceneOpen]=useState(false);
 function showTaskSceneDialog(){setStampId('');setPlacing('');setSaveSceneOpen(true)}
 function selectSaved(info:TaskSceneInfo){
  setSaveSceneOpen(false);
  void perform(async signal=>{
   await saveBeforeSwitch(signal);
   onTaskScene?.(info);
  });
 }
 const docRef=useRef(doc);docRef.current=doc;
 const [selected,setSelected]=useState<string[]>([]),selectedRef=useRef(selected);selectedRef.current=selected;
 const [projectOpen,setProjectOpen]=useState(false),[libraryOpen,setLibraryOpen]=useState(!!initialTraining);
 const panels=usePanels();
 const [query,setQuery]=useState(''),[kindFilter,setKindFilter]=useState('');
 const [collapsed,setCollapsed]=useState<string[]>([]);
 const [checkOpen,setCheckOpen]=useState(false);
 const [compare,setCompare]=useState<string[]>([]);
 const [showHeight,setShowHeight]=useState(true);
 const [multiSelect,setMultiSelect]=useState(false);
 const multiSelectRef=useRef(false),projectTrigger=useRef<HTMLButtonElement>(null);
 multiSelectRef.current=multiSelect;
 const closeProject=()=>{setProjectOpen(false);projectTrigger.current?.focus()};
 const [flowOpen,setFlowOpen]=useState(false);
 const [exam,setExam]=useState<'scene'|'flow'|'quick'|null>(null);
 const [preset,setPreset]=useState<Draft>();
 const [taskId,setTaskId]=useState<string|null>(null),[notice,setNotice]=useState('');
 const [saved,setSaved]=useState('正在准备本地存储'),[persistenceError,setPersistenceError]=useState(false),[busy,setBusy]=useState(false),[panel,setPanel]=useState(initialTraining?'training':'objects');
 const [cutaway,setCutaway]=useState(true),[showCollision,setShowCollision]=useState(false);
 const [placing,setPlacing]=useState(''),[checking,setChecking]=useState(false);
 const [stampId,setStampId]=useState('');
 const [preview,setPreview]=useState(false);
 const previewTrigger=useRef<HTMLButtonElement>(null);
 const [flown,setFlown]=useState<Document|null>(null);
 const [baseline,setBaseline]=useState<{doc:Document;text:string;passed?:boolean;entityId?:string}|null>(null);
 const training=panel==='training';
 const previewState=useRef({training,cutaway,showCollision,compare,showHeight});
 previewState.current={training,cutaway,showCollision,compare,showHeight};
 const autoFrame=useRef('');
 const [loaded,setLoaded]=useState(false);
 const [dismissedStart,setDismissedStart]=useState(false);
 const [sceneLesson,setSceneLesson]=useState<'intro'|'building'|null>(null);
 const [hallKit,setHallKit]=useState<Awaited<ReturnType<typeof Hall.prepareKit>>|null>(null);
 const hallProgress=useMemo(()=>hallKit?Hall.progress(doc,hallKit):null,[doc,hallKit]);
 const guideTrigger=useRef<HTMLButtonElement>(null);
 const [flightLesson,setFlightLesson]=useState<FlightLesson|null>(null);
 const suggestion=useRef<HTMLButtonElement>(null);
 const suggestedPoint=useMemo(()=>training&&!placing?suggestedRing(doc,flightLesson):undefined,[doc,flightLesson,training,placing]);
 const [localList,setLocalList]=useState<any[]>([]),[serverList,setServerList]=useState<any[]>([]),[serverAvailable,setServerAvailable]=useState(false),[serverRevision,setServerRevision]=useState<number|undefined>();
 const [templateRows,setTemplateRows]=useState<any[]>([]),[templateScope,setTemplateScope]=useState('local'),[templateError,setTemplateError]=useState('');
 const templateListGeneration=useRef(0);
 const history=useEditHistory<Document>(50);
 const [mode,setMode]=useState('translate'),[snap,setSnap]=useState(true),[graphicsError,setGraphicsError]=useState('');
 const [snapStep,setSnapStep]=useState(1),[grid,setGrid]=useState(true);
 const [trial,setTrial]=useState<any>(null),[playing,setPlaying]=useState(false),[seed,setSeed]=useState<number>(doc.runtimeDefaults?.seed??42),[releaseId,setReleaseId]=useState('');
 const trialRef=useRef(trial),trialClient=useRef(new WorldTrialClient()),pendingStep=useRef<Promise<void>|null>(null);
 function updateTrial(next:any){trialRef.current=next;setTrial(next)}
 const [sceneImport,setSceneImport]=useState<any>(null),sceneImportRef=useRef(sceneImport);sceneImportRef.current=sceneImport;
 const sceneImportPreview=useMemo(()=>sceneImport?SceneImport.previewSceneImport(doc,sceneImport.plan,sceneImport.choices,sceneImport.layout):null,[doc,sceneImport]);
 const hierarchy=useMemo(()=>Core.buildHierarchyIndex(doc),[doc]);
 const locked=!!trial||!!sceneImport||preview,editLocked=locked||busy;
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
  if(compilation.world&&agentCount&&doc.tasks.length&&!list.some((i:any)=>i.severity==='error'))try{const diagnostics=(window as any).SandboxSceneDiagnostics;for(const issue of diagnostics.analyze(compilation.world).warnings)list.push({severity:'warning',message:diagnostics.describe(issue),entityId:issue.taskId})}catch{}return list},[compilation,agentCount,doc.tasks]);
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
   if(flightLesson?.courseId===draft.id)setFlightLesson({courseId:draft.id,flown:snapshot});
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
   await saveBeforeSwitch(signal);
   const next:Document=Route.blankScene();
   if(tutorial){
    next.name='我的三环路线';
    const start=next.entities.find((e:any)=>e.id===next.droneTraining.startEntityId);
    start.config.trainingField=true;
   }
   openDocument(next,undefined,'training');setLibraryOpen(true);
   if(tutorial)setFlightLesson({courseId:next.droneTraining.courseId});
  });
 }
 function openTraining(sceneId:string,courseId:string){
  void perform(async signal=>{
   if(sceneId===docRef.current.id){
    if(docRef.current.droneTraining.courseId!==courseId)commit(d=>Routes.activate(d,courseId));
    select(null);setPlacing('');viewport.current?.overview();return;
   }
   await saveBeforeSwitch(signal);
   const row=await localScenes.read(sceneId);
   signal.throwIfAborted();
   if(!row)throw Error('找不到所选工程，请刷新列表');
   Routes.activate(row.document,courseId);
   openDocument(row.document,row.serverRevision,'training');
  });
 }
 function placeTraining(role:string,point:number[]|null){
  if(!point||!training||editLocked||operation.current)return;
  let id='';
  if(commit(d=>{id=Route.place(d,role,point)})){
   select(id);
   if(flightLesson?.courseId===docRef.current.droneTraining.courseId||role==='start'||role==='finish'||docRef.current.droneTraining.gates.length>=64)setPlacing('');
  }
 }
 const hasSimulation=agentCount>0||doc.tasks.length>0||!!doc.world.taskFlow;
 // Suspended obstacles are valid in a 3D flight scene. Only show the ground
 // simulator's placement rule when the project also uses that simulator.
 const displayedIssues=training?trainingIssues:doc.droneTraining&&!hasSimulation
  ?issues.filter((issue:any)=>issue.code!=='floating_obstacle'):issues;
 function taskInfo(t:any){
  const controls=doc.world.taskFlow?.links.filter((l:any)=>l.to===t.id).length??0;
  const state=trial?taskStatus({id:t.id,type:'task',data:t,name:t.name},trial.world):null;
  const labels:Record<string,string>={blocked:'未能执行',ready:'就绪',waiting:'等待中',pending:'待触发',skipped:'已跳过',active:'执行中',done:'已完成'};
  return t.behavior+' · '+t.dependsOn.length+' 项依赖'+(controls?' · '+controls+' 路触发':'')+(state?' · '+labels[state]:'');
 }
 function openFlow(){setNotice('');setStampId('');setPlacing('');setFlowOpen(true)}
 function newExample(key:Example){
  void perform(async signal=>{
   const example=await loadExample(key);
   await saveBeforeSwitch(signal);
   openDocument(example.document);
   setPreset(example.draft);
   openExam('quick');
  });
 }
 function openExam(from:'scene'|'flow'|'quick'){
   setPlaying(false);setStampId('');setPlacing('');setFlowOpen(false);setExam(from);
 }
 async function saveExamSource(signal:AbortSignal){
   const revision=await saveServer(signal);
   const {release}=await sceneRequest('/scenes/'+docRef.current.id+'/releases',{method:'POST',body:JSON.stringify({revision}),signal});
   setReleaseId(release.id);setServerAvailable(true);
   return release.id;
 }
 const needsSetup=!agentCount||!doc.tasks.length;
 const empty=!doc.entities.length&&!doc.tasks.length&&!doc.droneTraining;
 const blocking=needsSetup||issues.some((i:any)=>i.severity==='error');
 const runHint=needsSetup?'试运行需要至少一台移动设备和一项任务':blocking?'请先处理场景检查中的阻断项':undefined;
 function changeDocument(next:Document){setReleaseId('');setPublished(null);setBaseline(null);setNotice('');savedGeneration.current++;setSaved('正在保存本地草稿…');docRef.current=next;setDoc(next)}
 function commit(update:(d:Document)=>void,allowImport=false){
  if(preview||trialRef.current||sceneImportRef.current&&!allowImport)return false;
  const previous=docRef.current,next=copy(previous);
  try{update(next);if(next.importSources||next.entities.some((e:any)=>e.kind==='group'||e.parentId||e.visual))next.format=Core.HIERARCHY_FORMAT}catch(e:any){setNotice(e.message);viewport.current?.update(previous,selectedRef.current[0],null,{},!sceneImportRef.current,previewState.current.training,previewState.current.training?Route.inspectRoute(previous):[],previewState.current);return false}
  if(JSON.stringify(next)===JSON.stringify(previous))return false;
  history.record(previous);changeDocument(next);return true;
 }
 function openDocument(next:Document,revision?:number,nextPanel:string|null='objects'){
  Core.validateDocument(next);
  setPreset(undefined);setDismissedStart(false);
  setFlightLesson(null);setSceneLesson(null);setHallKit(null);setPlacing('');setStampId('');if(nextPanel)setPanel(nextPanel);
  changeDocument(copy(next));setSeed(next.runtimeDefaults?.seed??42);setServerRevision(revision);
  setSelected([]);setTaskId(null);setCollapsed([]);setQuery('');setKindFilter('');setCompare([]);setMultiSelect(false);
  history.clear();setNotice('已打开 '+next.name);
 }
 function travel(redo:boolean){
  if(editLocked)return;
  const next=history.move(docRef.current,redo);
  if(next)changeDocument(next);
 }
 const undo=()=>travel(false),redo=()=>travel(true);
 function select(id:string|null,append=false){setStampId('');setTaskId(null);setSelected(previous=>{if(!id)return [];if(!append)return [id];if(previous.includes(id))return previous.filter(key=>key!==id);const index=Core.buildHierarchyIndex(docRef.current);if(index.ancestors(id).some((e:any)=>previous.includes(e.id)))return previous;const children=new Set(index.descendants(id));return [...previous.filter(key=>!children.has(key)),id]})}
 function patchEntity(update:(e:any)=>void){if(selectedEntity)commit(d=>{const entity=d.entities.find((e:any)=>e.id===selectedEntity.id);if(!entity)return;const next=copy(entity);update(next);if(next.parentId!==entity.parentId){Object.assign(entity,{parentId:next.parentId});Core.buildHierarchyIndex(d).ancestors(entity.id)}const changed=['position','rotation','size'].some(key=>JSON.stringify(next[key])!==JSON.stringify(entity[key]));if(changed)Core.transformEntity(d,entity.id,{position:next.position,rotation:next.rotation,size:next.size});for(const [key,value]of Object.entries(next))if(!['position','rotation','size'].includes(key))entity[key]=value;for(const key of ['parentId','visual'])if(!(key in next))delete entity[key]})}
 // Save synchronously with respect to switching projects. The debounced
 // autosave may still be pending when the user opens a different document.
 async function saveBeforeSwitch(signal:AbortSignal){
  const current=docRef.current;
  setSaved('正在保存本地草稿…');
  try{await localScenes.save(current,serverRevision)}
  catch(e:any){
   setPersistenceError(true);setSaved('保存失败：'+e.message);
   throw Error('当前场景尚未保存，已保留原工程。请先导出工程包。');
  }
  signal.throwIfAborted();
  setPersistenceError(false);
  setSaved('已保存到此浏览器');
 }
 function newProject(create:()=>Document,afterOpen?:()=>void){
  void perform(async signal=>{
   const next=create();
   await saveBeforeSwitch(signal);
   openDocument(next);
   afterOpen?.();
  });
 }
 function newTransport(){
  newProject(()=>{
   const next=Core.fromScene(engine().getScene('industrial-park-v2'),engine(),42,staticOnly);
   next.id=uid('transport');next.name='园区运输中断';
   for(const task of next.tasks)if(task.id!=='inspect')task.targetEntityId='resource-site';
   return next;
  },()=>{
   setLibraryOpen(false);
   setNotice('调整仓储点或作业点，再从右侧发布运输中断试题。');
  });
 }
 function newScene(empty:boolean,tutorial=false){
  newProject(()=>Core.createDocument(uid('scene'),empty?'未命名场景':'我的巡检场景',empty),tutorial?startSceneLesson:undefined);
 }
 function newMaze(){
  void perform(async signal=>{
   await saveBeforeSwitch(signal);
   const {document:next,asset}=await createGardenMaze(engine(),uid('maze'));
   signal.throwIfAborted();
   await localScenes.putAsset(asset.digest,asset.bytes,asset.name,asset.metadata);
   signal.throwIfAborted();
   openDocument(next);
   setLibraryOpen(false);
   setCollapsed(next.entities.filter((e:any)=>e.kind==='group').map((e:any)=>e.id));
   setNotice('从碧色南门出发，穿过花廊和中央日晷泉，抵达橙色北门。点「试运行」查看巡游车的路线。');
   if(viewport.current)enterPreview();
  });
 }
 function copyProject(){
  newProject(()=>{
   const next=Routes.fork(doc);
   next.name=(next.name+' 副本').slice(0,100);
   return next;
  });
 }
 function openStored(id:string){
  void perform(async signal=>{
   await saveBeforeSwitch(signal);
   const value=panel==='local'?await localScenes.read(id):await sceneRequest('/scenes/'+id,{signal});
   signal.throwIfAborted();
   if(!value)throw Error('找不到所选工程，请刷新列表');
   openDocument(value.document,value.serverRevision??value.revision);
  });
 }
 function startSceneLesson(){
  setFlightLesson(null);setPanel('objects');setSceneLesson('building');
  panels.reveal('left');panels.reveal('right');
  setQuery('');setKindFilter('');setMultiSelect(false);setStampId('');
  if(sceneLesson!=='building'){setMode('translate');select(null)}
 }
 function exitSceneLesson(){
  setSceneLesson(null);setStampId('');
  requestAnimationFrame(()=>guideTrigger.current?.focus({preventScroll:true}));
 }
 function downloadHall(){
  download(Hall.fileName,hallBytes(),'model/gltf-binary');
 }
 const beginHall:HallEntry['begin']=async({file,resume})=>{
  let failure:string|undefined;
  await perform(async signal=>{
   try{
    if(file&&file.size>50*1024*1024)throw Error('GLB 文件最大 50 MiB');
    const bytes=file?new Uint8Array(await file.arrayBuffer()):hallBytes();
    const source=resume?Hall.findSource(docRef.current):undefined;
    if(resume&&!source)throw Error('当前工程的场馆来源已更改，请重新打开教程。');
    const kit=await Hall.prepareKit(bytes,source);
    signal.throwIfAborted();
    if(!resume)await saveBeforeSwitch(signal);
    await localScenes.putAsset(kit.asset.digest,bytes,kit.asset.name,kit.asset.metadata);
    signal.throwIfAborted();
    if(!resume)openDocument(Hall.newScene());
    setSceneLesson(null);setFlightLesson(null);setHallKit(kit);
    setLibraryOpen(false);setMode('translate');setMultiSelect(false);
    setShowCollision(false);setCutaway(true);setCheckOpen(false);select(null);
    setNotice(resume?'已恢复训练场搭建进度。':'场馆模型已就绪，原工程可在「本地」中打开。');
   }catch(e:any){failure=e.message}
  });
  return failure;
 };
 function focusHall(step:number){
  if(step>=5)viewport.current?.overview();
  else if(step>0)viewport.current?.hallView(['','site','roof','rings','frames'][step]);
  else viewport.current?.reset();
 }
 const hallStep=hallProgress?.step;
 useEffect(()=>{
  if(hallStep===undefined)return;
  setPanel(hallStep>=5?'training':'objects');
  setPlacing('');select(null);
  const frame=requestAnimationFrame(()=>focusHall(hallStep));
  return ()=>cancelAnimationFrame(frame);
 },[hallStep,hallKit]);
 function showLibrary(area:'shapes'|'templates'|'simulation'|'tree'){
  panels.reveal('left');
  if(root.current?.querySelector<HTMLElement>('.se-library-toggle')?.offsetHeight)setLibraryOpen(true);
  setPanel(area==='templates'?'templates':'objects');
  requestAnimationFrame(()=>{
   const library=root.current?.querySelector<HTMLElement>('.se-library');
   if(!library)return;
   const details=library.querySelector<HTMLDetailsElement>('.se-simulation-tools');
   if(area==='simulation'&&details)details.open=true;
   const selector={shapes:'.se-palette [role=group]',templates:selectedEntity?'.se-templates fieldset':'.se-template-scope',
     simulation:'.se-simulation-tools',tree:'.se-tree-tools'}[area];
   const anchor=library.querySelector<HTMLElement>(selector);
   // Keep the first selectable object below the sticky tabs, without opening the mobile keyboard.
   const object=area==='tree'?library.querySelector<HTMLElement>('.se-object-name'):null;
   library.scrollTop=0;
   if(anchor&&(object??anchor).getBoundingClientRect().bottom>library.getBoundingClientRect().bottom){
    const tabs=library.querySelector('.se-tabs')!;
    library.scrollTop=anchor.getBoundingClientRect().top-tabs.getBoundingClientRect().bottom-6;
   }
   if(root.current)root.current.scrollTop=0;
   const target=area==='tree'?object:anchor?.querySelector<HTMLElement>('summary,button:enabled,input:enabled');
   target?.focus({preventScroll:true});
  });
 }
 function viewCenter(){
  const rect=canvas.current?.getBoundingClientRect();
  return rect?.width?viewport.current?.groundPoint(rect.left+rect.width/2,rect.top+rect.height/2):undefined;
 }
 function addEntity(kind:string,assetId?:string,at?:number[],shape?:Awaited<ReturnType<typeof shapeAsset>>){
  const current=docRef.current,id=uid(),index=current.entities.filter((e:any)=>e.kind===kind).length;
  let size=[4,3,4],config:any={};
  if(kind==='obstacle')size=[10,6,8];
  if(kind==='agent'){size=[2,1.5,2];config={role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'}}
  if(['warehouse','site','waypoint'].includes(kind))size=[2,.5,2];
  if(kind==='sensor'){size=[1,3,1];config={range:30,interval:10}}
  if(['risk','terrain'].includes(kind))size=[12,.15,10];
  if(kind==='terrain')config={speedFactor:.7,energyFactor:1.2};
  const asset=shape??(assetId?current.assets[assetId]:null);
  if(assetId&&!asset)return;
  if(asset?.size)size=asset.size;
  const label=kind==='agent'&&exam==='quick'?config.label:labels[kind];
  let name=asset?.name?.replace(/\.glb$/i,'').slice(0,100)||label+' '+(index+1);
  if(shape){
   const names=new Set(current.entities.map((e:any)=>e.name));
   let number=1;
   while(names.has(name+' '+number))number++;
   name+=' '+number;
  }
  const position=at??freePosition(current,size,viewCenter());
  setStampId('');
  if(commit(d=>{
   if(d.entities.length>=1000)throw Error('场景最多容纳 1000 个对象');
   if(shape)d.assets[shape.digest]=shape;
   d.entities.push({...Core.entity(id,kind,name,position,size,config),...(assetId?{assetId}:{})});
   // A trigger can be drawn before the first device exists. Only fill the
   // empty placeholder, without ever redirecting a saved device reference.
   if(kind==='agent'&&index===0)for(const node of d.world.taskFlow?.nodes??[]){
    for(const rule of node.conditions??[])if(rule.agentId==='')rule.agentId=id;
   }
  })){
   select(id);
   if(shape&&!at&&!current.entities.length)viewport.current?.frameFirstShape(position,size);
   return id;
  }
 }
 function addShape(key:string,at?:number[]){
  if(!isBasicShape(key)||editLocked)return;
  void perform(async signal=>{
   const asset=await shapeAsset(key);
   signal.throwIfAborted();
   addEntity('decoration',asset.digest,at,asset);
  });
 }
 function recolor(color:string){
  const previous=doc.assets[selectedEntity.assetId];
  if(!isBasicShape(previous.shape)||previous.color===color)return;
  void perform(async signal=>{
   const asset=await shapeAsset(previous.shape,color);
   signal.throwIfAborted();
   commit(d=>{
    const entity=d.entities.find((e:any)=>e.id===selectedEntity.id);
    d.assets[asset.digest]=asset;
    entity.assetId=asset.digest;
    if(!d.entities.some((e:any)=>e.assetId===previous.digest)&&
       !Object.values(d.importSources??{}).some((s:any)=>s.assetDigest===previous.digest))delete d.assets[previous.digest];
   });
  });
 }
 function groupSelected(){
  const id=uid();
  if(commit(d=>groupSelection(d,selected,id))){
   setMultiSelect(false);select(id);
  }
 }
 function ungroupSelected(){
  let ids:string[]=[];
  if(commit(d=>{ids=ungroupSelection(d,selected[0])})){
   setStampId('');setSelected(ids);
  }
 }
 function copyObjects(ids:string[],dropPoint?:number[]){
  let copies:string[]=[];
  let point=dropPoint;
  if(commit(d=>{
   const source=ids.length===1?hierarchy.byId.get(ids[0]):null;
   if(source&&!point&&!hierarchy.isLocked(source.id)&&!hierarchy.descendants(source.id).some((id:string)=>hierarchy.isLocked(id))){
    const {w,height,h}=Core.bounds(source);
    point=freePosition(docRef.current,[w,height,h],source.position);
   }
   copies=Core.duplicateEntities(d,ids,()=>uid());
   if(d.entities.length>1000)throw Error('场景最多容纳 1000 个对象');
   if(point){
    const entity=d.entities.find((e:any)=>e.id===copies[0]);
    Core.transformEntity(d,entity.id,{position:[point[0],entity.position[1],point[2]]});
   }
  })&&!dropPoint){setStampId('');setSelected(copies);setTaskId(null)}
 }
 function placeCopy(id:string,point:number[]){
  if(operation.current||editLocked||!hierarchy.byId.has(id))return;
  if(!point||point.some(n=>n<0||n>doc.world.worldSize)){
   setNotice('请在场景范围内放置');return;
  }
  copyObjects([id],point);
 }
 function duplicate(){if(!selected.length)return;
  if(training&&selected.length===1&&doc.droneTraining?.gates.some((g:any)=>g.entityId===selected[0])){
   let id='';if(commit(d=>{id=Route.copyGate(d,selected[0])}))select(id);return;
  }copyObjects(selected)}
 function remove(){if(!selected.length||editLocked)return;
  if(training&&selected.length===1&&doc.droneTraining?.gates.some((g:any)=>g.entityId===selected[0])){
   if(commit(d=>Route.deleteGate(d,selected[0])))select(null);return;
  }if(commit(d=>{Core.deleteEntities(d,selected)}))setSelected([])}
 function patchTask(update:(t:any)=>void){if(task)commit(d=>update(d.tasks.find((t:any)=>t.id===task.id)))}
 function addTask(){const next=makeTask(doc);if(commit(d=>d.tasks.push(next))){setSelected([]);setTaskId(next.id)}}
 useEffect(()=>{
  mounted.current=true;root.current?.focus();
  let alive=true;
  localScenes.list().then(rows=>{
   if(!alive)return;
   setLocalList(rows);
   if(initialTaskScene||history.canUndo||sceneImportRef.current||operation.current||trialRef.current||!rows.length)return;
   openDocument(rows[0].document,rows[0].serverRevision,null);
   setSaved('已恢复本地草稿');
  }).catch(e=>{setSaved('保存失败：'+e.message+'，请导出草稿');setPersistenceError(true)}).finally(()=>{if(alive)setLoaded(true)});
  sceneRequest('/capabilities').then(()=>{if(alive)setServerAvailable(true)}).catch(()=>{});return()=>{alive=false;mounted.current=false;operation.current?.abort();const active=trialRef.current;void trialClient.current.dispose(active)}},[]);
 useEffect(()=>{const generation=++savedGeneration.current;setSaved('正在保存本地草稿…');const timer=setTimeout(()=>{localScenes.save(doc,serverRevision).then(()=>localScenes.list()).then(rows=>{if(mounted.current&&savedGeneration.current===generation){setSaved('已保存到此浏览器');setPersistenceError(false);setLocalList(rows)}}).catch(e=>{if(mounted.current){setSaved('保存失败：'+e.message+'，请导出草稿或工程包');setPersistenceError(true)}})},350);return()=>clearTimeout(timer)},[doc,serverRevision]);
 useEffect(()=>{if(!canvas.current)return;try{viewport.current=createEditorViewport(canvas.current,(id:any,append:boolean)=>select(id,append||multiSelectRef.current),(id:string,next:any)=>{if(operation.current||sceneImportRef.current)return;const selectedIds=selectedRef.current,current=docRef.current.entities.find((e:any)=>e.id===id);if(!current)return;const delta=next.position.map((n:number,i:number)=>n-current.position[i]);commit(d=>{const index=Core.buildHierarchyIndex(d),roots=[...new Set([id,...selectedIds])].filter(key=>!index.ancestors(key).some((e:any)=>selectedIds.includes(e.id)));for(const key of roots){const entity=d.entities.find((e:any)=>e.id===key);Core.transformEntity(d,key,key===id?next:{position:entity.position.map((n:number,i:number)=>n+delta[i])})}})},(message:string)=>setGraphicsError(message));viewport.current.update(docRef.current,selectedRef.current[0]);return()=>viewport.current?.dispose()}catch(e:any){setGraphicsError('三维视图不可用，仍可通过属性面板编辑和导出：'+e.message)}},[]);
 useEffect(()=>{viewport.current?.update(sceneImportPreview?.document??trial?.release.document??doc,preview?null:selected[0],trial?.world??null,trial?.release.mapping??{},!editLocked,training&&!locked,trainingIssues,{cutaway,showCollision,compare,showHeight,preview,grid});
  const key=training&&!locked&&doc.droneTraining?doc.id+doc.droneTraining.courseId:'';
  if(key&&key!==autoFrame.current)viewport.current?.overview();
  autoFrame.current=key;
 },[doc,selected,trial,sceneImportPreview,editLocked,panel,trainingIssues,cutaway,showCollision,compare,showHeight,preview,grid]);
 useEffect(()=>{if(!docRef.current.droneTraining||!previewState.current.training)viewport.current?.reset()},[doc.id]);
 useEffect(()=>{
  const routeTool=training&&!covered&&!editLocked?placing:'';
  const source=panel==='objects'&&!covered&&!editLocked&&hierarchy.byId.has(stampId)&&!hierarchy.isHidden(stampId)?stampId:'';
  if(!routeTool)setPlacing('');
  if(!source)setStampId('');
  viewport.current?.placing(routeTool||source,training?placeTraining:placeCopy);
 },[placing,stampId,panel,covered,editLocked,doc]);

 useEffect(()=>{
  viewport.current?.suggest(suggestion.current,suggestedPoint);
 },[suggestedPoint,editLocked]);
 useEffect(()=>{viewport.current?.mode(mode as any)},[mode]);useEffect(()=>{viewport.current?.snap(snap,training?1:snapStep)},[snap,snapStep,training]);
 function advanceTrial(trial:any){
   if(trial.world.done||trialLimit(trial))return;
   if(pendingStep.current||trialRef.current!==trial||operation.current)return;
   pendingStep.current=trialClient.current.step(trial).then(next=>{
    if(mounted.current&&trialRef.current===trial)updateTrial(next);
   }).catch((e:any)=>{
    if(mounted.current&&trialRef.current===trial){setPlaying(false);setNotice('无法确认试运行步进，可重试或结束会话：'+e.message)}
   }).finally(()=>{pendingStep.current=null});

 }
 useEffect(()=>{
  if(!playing||!trial||busy)return;
  if(trial.world.done||trialLimit(trial)){
   setPlaying(false);
   if(!trial.world.done)setNotice('达到试运行记录上限，可导出回放或返回编辑');
   return;
  }
  const timer=setTimeout(()=>advanceTrial(trial),100);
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
 async function importFiles(files:FileList|null,at?:number[]){
  if(!files?.length)return;
  const all=Array.from(files);
  if(all.length===1&&/\.3dobject$/i.test(all[0].name)){
   setPanel('templates');await importTemplate(all[0]);return;
  }
  await perform(async signal=>{
   for(const file of all){
    if(file.size>104*1024*1024)throw Error('文件超过导入大小上限');
    const bytes=new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    if(/\.glb$/i.test(file.name)){
     const metadata=inspectGLB(bytes),hash=await Core.digest(bytes),size=await measureGLB(bytes);
     await localScenes.putAsset(hash,bytes,file.name,metadata);
     signal.throwIfAborted();
     const id=uid(),position=at??freePosition(docRef.current,size,viewCenter());
     if(commit(d=>{
      if(d.entities.length>=1000)throw Error('场景最多容纳 1000 个对象');
      d.assets[hash]??={digest:hash,name:file.name.slice(0,200),size,metadata};
      const name=file.name.replace(/\.glb$/i,'').slice(0,100);
      d.entities.push({...Core.entity(id,'decoration',name,position,size),assetId:hash});
     })){
      select(id);
      setNotice('已导入 '+file.name+'，可在右侧设置尺寸和仿真类型。'+metadata.warnings.join('；'));
     }
     at=undefined;
     continue;
    }
    let next:Document;
    const trainingFile=/\.3dtraining$/i.test(file.name);
    if(trainingFile||/\.3dbox$/i.test(file.name)){
     let assets:Record<string,Uint8Array>;
     if(trainingFile){
      const loaded=await TrainingBundle.importTrainingBundle(bytes);
      compileDraft(loaded.draft);
      next=Routes.fork(loaded.draft.scene);
      assets=loaded.assets as Record<string,Uint8Array>;
     }else{
      const loaded=await Bundle.importBundle(bytes);
      next=loaded.document;
      assets=loaded.assets as Record<string,Uint8Array>;
     }
     for(const [hash,data]of Object.entries(assets)){
      signal.throwIfAborted();
      await localScenes.putAsset(hash,data,next.assets[hash].name,inspectGLB(data));
     }
    }else{
     if(bytes.length>2*1024*1024)throw Error('工程文本超过 2 MiB');
     const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
     const parser=(window as any).SandboxSceneFormat;
     let value;
     try{value=JSON.parse(text)}catch{value=parser.parseScene(text,file.name)}
     if(value.format==='3dbox-scene-map-v1')throw Error('请先选择整场景 GLB，再在导入预览中载入映射文件');
     next=Core.DOCUMENT_FORMATS.includes(value.format)?Core.validateDocument(value)
      :Core.fromScene(parser.parseScene(text,file.name),engine(),42,staticOnly);
    }
    await saveBeforeSwitch(signal);
    const existing=await localScenes.read(next.id);
    signal.throwIfAborted();
    openDocument(existing?Routes.fork(next):next,undefined,trainingFile?'training':'objects');
    if(trainingFile)setLibraryOpen(true);
    if(existing)setNotice('已将「'+next.name+'」作为副本打开，原工程保留在本机。');
   }
  });
 }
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
 async function startTrial(play=true){setNotice('');await perform(async signal=>{
  const trialSeed=seed,release=await Core.createRelease(docRef.current,engine(),staticOnly);
  try{
   const active=await trialClient.current.start(release,trialSeed,()=>mounted.current&&!signal.aborted);
   if(!active)return;
   updateTrial(active);setPlaying(play);
   setNotice('世界服务正在试运行固定场景版本，运行位置不会写回编辑草稿。');
  }catch(e:any){throw Error('世界服务试运行不可用：'+e.message+'。仍可编辑和预览场景。')}
 })}
 function revealProperties(code?:string,preferredField?:string){
  panels.reveal();
  requestAnimationFrame(()=>{
   const properties=root.current?.querySelector<HTMLElement>('.se-properties');
   if(!properties)return;
   const field=preferredField??(code==='missing_role'||code==='role_config_mismatch'?'类型标识':code==='floating_obstacle'?'高度':code==='missing_task_target'||code==='moving_task_target'?'作业目标':'');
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
 async function exportProject(){
  await perform(async()=>{
   const snapshot=docRef.current;
   const data=blocking?await Bundle.exportDraftBundle(snapshot,assetBytes)
    :await Bundle.exportBundle(await Core.createRelease(snapshot,engine(),staticOnly),assetBytes);
   download(snapshot.id+'.3dbox',data as BlobPart,'application/zip');
   setNotice(blocking?'已导出可继续编辑的场景工程包，包含配置和全部模型。':'已导出包含模型与配置的完整工程包');
  });
 }
 function exportDraft(){download(doc.id+'.scene.json',JSON.stringify(doc,null,2),'application/json');setNotice('已导出草稿配置；模型请使用完整工程包导出。')}
 async function exportReplay(){
  if(!trial)return;
  // Trial readers expect a flat World archive. Embed the verified presentation
  // alongside the frames, keeping the existing format and frame access intact.
  const archive={format:'3dbox-prototype-v1',config:{sceneId:trial.release.world.id,scene:trial.release.world,seed:trial.seed,policy:trialPolicy},
   frames:trial.frames,sceneRuntime:await Runtime.createRuntime(trial.release)};
  (window as any).SandboxReplay.validateArchive(archive,{createWorld:()=>trial.frames[0]});
  download(doc.id+'-trial.json',JSON.stringify(archive),'application/json');
  setNotice('已导出含场景布局的仿真回放。自定义 GLB 文件保留在工程包中。');
 }
 const currentSelected=selectedEntity;
 const collisionToggle=<label className="se-check"><input type="checkbox" checked={showCollision} onChange={e=>setShowCollision(e.target.checked)}/>显示碰撞范围</label>;
 const basicAsset=selected.length===1&&currentSelected?.assetId&&isBasicShape(doc.assets[currentSelected.assetId]?.shape)?doc.assets[currentSelected.assetId]:null;
 const stamp=stampId?hierarchy.byId.get(stampId):undefined;
 const canStamp=currentSelected&&selected.length===1&&!hierarchy.isHidden(currentSelected.id)&&
  !hierarchy.isLocked(currentSelected.id)&&!hierarchy.descendants(currentSelected.id).some((id:string)=>hierarchy.isLocked(id));
 function toggleStamp(){
  if(!canStamp||editLocked)return;
  setPanel('objects');setMultiSelect(false);setStampId(stamp?'':currentSelected.id);
 }
 const previewUnavailable=editLocked||!!graphicsError&&!viewport.current;
 function enterPreview(){setStampId('');setPreview(true)}
 function leavePreview(){
  setPreview(false);
  requestAnimationFrame(()=>previewTrigger.current?.focus({preventScroll:true}));
 }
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
 const parents=new Set<string>(doc.entities.map((e:any)=>e.parentId).filter(Boolean));
 const collapsedAll=parents.size>0&&[...parents].every(id=>collapsed.includes(id));
 const toggleGroupsLabel=collapsedAll?'展开全部对象组':'折叠全部对象组';
 const initializeRoute=()=>{if(commit(d=>Route.initialize(d))){setPlacing('');select(null)}};
 const [modeling,setModeling]=useState<Launch|null>(null);
 const [recipe,setRecipe]=useState<{hash:string;model?:Recipe}>();
 const modelHash=!basicAsset&&selected.length===1&&!currentSelected?.visual&&!currentSelected?.importSource?currentSelected?.assetId:undefined;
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
   setStampId('');
   setModeling({file,at:at??viewCenter()});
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
 // Tutorial shortcuts share the editor's normal commands and validation.
 // Selecting a topic reveals a tool. Edits and simulation still require an explicit action.
 function tutorialTools(){
  const shapes=()=>showLibrary('shapes'),objects=()=>showLibrary('tree');
  const templates=()=>showLibrary('templates'),simulation=()=>showLibrary('simulation');
  const photo=()=>beginPhoto(),exam=()=>openExam('scene');
  const addBox={label:'添加长方体',run:()=>addShape('box')};
  const addDevice={label:'添加移动设备',run:()=>fixIssue({code:'need_agent'})};
  const chooseObject=doc.entities.length?{label:'选择场景对象',run:objects}:addBox;
  const showSelection=()=>{setPanel('objects');revealProperties()};
  const gridSettings=()=>{select(null);setPanel('objects');setSnap(true);revealProperties(undefined,'平移吸附间距')};
  // Keep the next step in view on small screens when setting up a trial.
  const needSetup=!agentCount?{label:'添加移动设备',run:()=>addEntity('agent')}:!doc.tasks.length?{label:'添加巡检作业',run:addTask}:null;
  const placeCopies={label:stamp?'结束连续放置':'开始连续放置',run:toggleStamp,disabled:!canStamp};
  const multi={label:multiSelect?'结束多选':'开启多选',run:()=>{setPanel('objects');setMultiSelect(!multiSelect)}};
  const tools:GuideTools={
   shapes:{
    open:shapes,hint:'点选基础形状，或拖到画布指定位置。选中后可以在对象属性里调整尺寸和颜色。',
    actions:[addBox,{label:'查看全部形状',run:shapes}],
   },
   photo:{
    open:photo,hint:'选择照片或参数模板，调整箱柜、集装箱或圆柱罐体的部件，确认后放入场景。',
    actions:[{label:'打开照片建模',run:photo}],
   },
   import:{
    open:()=>setPanel('objects'),
    hint:'单个模型会作为一个装饰对象放入场景。整场景保留 GLB 的对象层级，可先预览再应用。',
    actions:[{label:'导入单个模型',run:()=>fileInput.current?.click()},{label:'导入整场景 GLB',run:()=>chooseSceneFile()}],
   },
   templates:{
    open:templates,hint:'选中对象或对象组，在「模板」里保存。打开其他工程后，可从模板库拖到画布上复用。',
    actions:panel==='templates'?[chooseObject]:[{label:'打开模板库',run:templates}],
   },
   transform:{
    open:currentSelected?showSelection:doc.entities.length?objects:shapes,
    hint:'选中对象后，拖动三维轴移动、旋转或缩放。也可以在属性中输入准确数值，基础形状还能自定义颜色。',
    actions:[currentSelected?{label:'查看对象属性',run:showSelection}:chooseObject],
   },
   grid:{
    hint:'切到俯视便于对齐。勾选「吸附」，在场景设置里调整平移间距，或开关地面网格。',
    actions:[{label:snap?'调整吸附间距':'开启并设置吸附',run:gridSettings},{label:'切到俯视',run:()=>viewport.current?.top()}],
   },
   group:{
    open:doc.entities.length?objects:shapes,
    hint:stamp?'在画布上逐次点击，每次放置一个独立副本。按 Esc 或点「结束连续放置」停止。':
     '多选同一父级的对象就能组合。选中单个对象或组，开启连续放置后在画布上逐次点击即可摆放副本。',
    actions:stamp?[placeCopies]:!doc.entities.length?[addBox]:selected.length>1?
     [{label:'组合选中对象',run:groupSelected},{label:'取消选择',run:()=>select(null)}]:
     [doc.entities.length===1?{...addBox,label:'再添加一个长方体'}:multi,currentSelected?placeCopies:chooseObject],
   },
   preview:{
    hint:'静态预览会隐藏编辑工具，不需要设备和任务。导出 .3dbox 工程可带走所有模型，在另一台设备上继续编辑。',
    actions:[{label:'进入静态预览',run:enterPreview,disabled:previewUnavailable},{label:'导出 .3dbox',run:exportProject,disabled:exportDisabled}],
   },
   simulation:{
    open:simulation,hint:'从「仿真对象」添加设备、障碍、传感器和资源点。选中设备，在属性中配置能力和速度。',
    actions:[addDevice,{label:'查看仿真对象',run:simulation}],
   },
   flow:{
    open:openFlow,hint:'把作业和等待、分支、合流节点连起来，设置触发条件，再用单步调试检查先后顺序。',
    actions:[{label:'打开任务编排',run:openFlow}],
   },
   trial:{
    hint:needSetup?'试运行需要移动设备和作业。先补齐缺少的内容，再运行任务。':blocking?'先解决场景检查中的阻断项，再开始试运行。':'在独立会话中运行任务。可以暂停、导出回放，再返回编辑，原场景布局保留。',
    actions:[needSetup??(blocking?{label:'查看场景检查',run:()=>root.current?.querySelector('.se-validation')?.scrollIntoView({block:'nearest'})}
      :{label:'开始试运行',run:()=>startTrial()})],
   },
   exam:{
    open:exam,hint:'设置 Agent 能控制的设备、任务目标和验收条件。校题后可发布私有试题，比较不同版本的决策。',
    actions:[{label:'打开 Agent 试题',run:exam}],
   },
  };
  function openTool(id:keyof GuideTools){
   if(id!=='group'){setMultiSelect(false);setStampId('')}
   tools[id].open?.();
  }
  return {tools,openTool};
 }
 const offerStart=loaded&&empty&&!dismissedStart&&!history.canUndo&&!history.canRedo&&
  panel==='objects'&&!locked&&!sceneLesson&&!hallKit&&!stampId&&!modeling;
 const verified=baseline&&baseline.doc===doc&&baseline.passed;
 return <div className="scene-editor" data-preview={preview} inert={covered} ref={root} tabIndex={-1} role="region" aria-label="场景搭建" onKeyDown={e=>{if(e.key==='Tab'){const fields=Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled):not([type=hidden]),select:not(:disabled),textarea:not(:disabled),a[href]')??[]).filter(el=>el.getClientRects().length>0);const first=fields[0],last=fields[fields.length-1];if(first&&last&&(e.shiftKey&&document.activeElement===first||!e.shiftKey&&document.activeElement===last||document.activeElement===root.current)){e.preventDefault();(e.shiftKey?last:first).focus()}return}if(preview){if(e.key==='Escape')leavePreview();return}if(e.key==='Escape'&&(placing||stampId)){setPlacing('');setStampId('');return}if((e.target as HTMLElement).closest('input,textarea,select'))return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();e.shiftKey?redo():undo()}else if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();if(!trial)remove()}else if(e.key==='Escape'){setSelected([]);setTaskId(null)}}}>
  <style>{css}</style>
  {saveSceneOpen&&<TaskSceneDialog doc={doc} training={training} close={()=>setSaveSceneOpen(false)} open={onTaskScene?selectSaved:undefined}/>}
  {exam&&<EvaluationStudio doc={doc} preset={preset} quick={exam==='quick'}
    insertVehicle={editLocked?undefined:()=>addEntity('agent')} selected={selected[0]} viaFlow={exam==='flow'} save={saveExamSource}
    addDevice={editLocked?undefined:()=>{setExam(null);addEntity('agent')}}
    back={()=>{setExam(null);if(exam==='flow')openFlow()}} flow={()=>{setExam(null);openFlow()}}
    locate={id=>{setExam(null);select(id);revealProperties();viewport.current?.focus(id)}}/>}
  {flowOpen&&<TaskFlowEditor doc={doc} initialId={taskId} change={commit} saved={saved} notice={notice} busy={busy} issues={issues}
    evaluate={()=>openExam('flow')}
    undo={undo} redo={redo} canUndo={history.canUndo} canRedo={history.canRedo}
    addDevice={()=>addEntity('agent')} trial={trial} playing={playing} pause={setPlaying} start={startTrial}
    stop={()=>void perform(endTrial)} step={()=>{if(trial&&!playing&&!busy)advanceTrial(trial)}}
    locate={id=>{setFlowOpen(false);select(id);viewport.current?.focus(id)}}
    close={id=>{setFlowOpen(false);if(id){setSelected([]);setTaskId(id)}else if(taskId&&!task)setTaskId(null)}}/>}
  {modeling&&<PhotoModeling doc={doc} launch={modeling} close={()=>setModeling(null)} apply={applyPhoto}/>}
  <header className="se-header"><button type="button" disabled={busy||!!sceneImport} title={sceneImport?'请先应用或取消导入预览':undefined} onClick={()=>perform(async()=>{try{await localScenes.save(docRef.current,serverRevision)}catch(e:any){setPersistenceError(true);setSaved('保存失败：'+e.message+'，请导出草稿或工程包');throw Error('草稿未保存，编辑器保持打开。请导出草稿或工程包后再处理存储问题。')}await endTrial();onClose()})}><ArrowLeft size={17}/>工作台</button><input aria-label="场景名称" className="se-title" value={doc.name} maxLength={100} disabled={editLocked} onChange={e=>commit(d=>{d.name=e.target.value})}/><span className="se-save-state" data-error={persistenceError} role="status">{saved}</span><div className="se-header-actions"><button type="button" title="撤销" aria-label="撤销" disabled={!history.canUndo||editLocked} onClick={undo}><ArrowCounterClockwise size={17}/></button><button type="button" title="重做" aria-label="重做" disabled={!history.canRedo||editLocked} onClick={redo}><ArrowClockwise size={17}/></button><div className="se-project" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setProjectOpen(false)}} onKeyDown={e=>{if(e.key==='Escape'&&projectOpen){e.stopPropagation();closeProject()}}}>
    <button ref={projectTrigger} type="button" className="se-file-toggle" aria-controls="se-project-actions" aria-expanded={projectOpen} onClick={()=>setProjectOpen(!projectOpen)}><span className="se-mobile-title">工程</span><span className="se-desktop-title">文件 ▾</span></button>
    <div id="se-project-actions" className="se-project-actions" data-open={projectOpen} onClick={()=>{if(projectOpen)closeProject()}}>
     <button type="button" disabled={editLocked} onClick={()=>newScene(true)}><Plus size={16}/>新建空白场景</button>
     <button type="button" disabled={busy||locked} onClick={()=>fileInput.current?.click()}><UploadSimple size={16}/>导入文件</button>
     <button type="button" title={photoHint} disabled={editLocked} onClick={()=>beginPhoto()}><CameraPlus size={16}/>照片建模</button>
     <button type="button" disabled={editLocked} onClick={()=>chooseSceneFile()}><UploadSimple size={16}/>导入整场景</button>
     <button type="button" disabled={editLocked} onClick={showTaskSceneDialog}>保存为任务场景</button>
     <button className="se-quick-save" disabled={busy||locked} onClick={saveProject}>保存工程到服务器</button>
     <button className="se-quick-export" title={exportHint} disabled={exportDisabled} onClick={training?exportTraining:exportProject}>{exportLabel}</button>
     <button className="se-quick-export" disabled={busy} onClick={exportDraft}>导出草稿配置（不含模型）</button>
    </div></div>
    <div className="se-desktop-actions">
     <ActionMenu label="保存" primary={<button aria-label="保存工程到服务器" title="将工程和模型保存到服务器，需要登录" disabled={busy||locked} onClick={saveProject}><FloppyDisk size={16}/>保存</button>}>
      <button type="button" disabled={editLocked} onClick={showTaskSceneDialog}>保存为任务场景</button>
      <button disabled={busy||locked} onClick={saveProject}>保存完整工程到服务器</button>
      <button disabled={editLocked} onClick={copyProject}>在本机另存副本</button>
      {training&&<button disabled={editLocked||!canFly||published?.doc===doc} onClick={publish}>保存当前路线为课程版本</button>}
     </ActionMenu>
     <ActionMenu label="导出" primary={<button aria-label={exportLabel} title={exportHint} disabled={exportDisabled} onClick={training?exportTraining:exportProject}><DownloadSimple size={16}/>导出</button>}>
      <button disabled={exportDisabled} onClick={training?exportTraining:exportProject}>{training?'全部路线与模型（.3dtraining）':'完整工程（.3dbox）'}</button>
      <button disabled={busy} onClick={exportDraft}>草稿配置（JSON，不含模型）</button>
     </ActionMenu>
    </div>{training&&!locked?<><button title={flyHint||"登录后验证当前路线"} disabled={!canFly||editLocked||checking} onClick={()=>void checkBaseline()}>{checking?'验证中…':'验证航线'}</button><button className="se-primary" title={flyHint||"使用当前路线试飞"} disabled={!canFly||editLocked||!onTrain} onClick={launchTraining}><Play size={16}/>试飞</button></>:<>
     {!training&&!sceneImport&&!preview&&<button type="button" className="se-flow-entry" disabled={busy} onClick={openFlow}><FlowArrow size={17}/>任务编排</button>}
     {!training&&!sceneImport&&!preview&&<>
      <button type="button" className="se-flow-entry" disabled={busy} onClick={()=>openExam('scene')}>Agent 试题</button>
      <button type="button" className="se-primary" disabled={editLocked} onClick={()=>openExam('quick')}><Robot size={17}/>测试我的 Agent</button>
     </>}
     {!locked&&<button type="button" className={needsSetup&&!empty?'se-primary':''} ref={previewTrigger} disabled={previewUnavailable} onClick={enterPreview}><Eye size={16}/>预览场景</button>}
     {onApply&&<button type="button" className="se-apply" aria-describedby="se-apply-note" title={runHint} disabled={busy||blocking||locked} onClick={()=>perform(async()=>onApply(await Core.createRelease(docRef.current,engine(),staticOnly)))}>应用场景到工作台</button>}<button type="button" className={needsSetup?'se-trial-disabled':'se-primary'} title={runHint} disabled={busy||blocking||locked} onClick={()=>startTrial()}><Play size={16}/>试运行</button></>}</div></header>
  <input type="file" hidden multiple data-import="asset" ref={fileInput} accept=".glb,.3dbox,.3dobject,.3dtraining,.json,.yaml,.yml" onChange={e=>{void importFiles(e.target.files);e.target.value=''}}/>
  <input hidden type="file" data-import="scene" ref={sceneFileInput} accept=".glb" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void beginSceneImport(file,sourceTarget.current)}}/>
  <div className="se-body" data-training={training} style={panels.style} data-left={panels.hidden.left} data-right={panels.hidden.right}>
   {panels.divider('left')}{panels.divider('right')}
   <button type="button" className="se-mobile-toggle se-library-toggle" aria-controls="se-library" aria-expanded={libraryOpen} onClick={()=>setLibraryOpen(!libraryOpen)}>{libraryOpen?'收起对象与资源':'展开对象与资源'}</button>
   <aside id="se-library" className="se-library" data-open={libraryOpen}><div className="se-tabs" role="tablist" aria-label="场景资源">{[['objects','对象'],['local','本地'],['server','服务器'],['templates','模板'],['training','训练']].map(([key,label])=><button type="button" role="tab" aria-selected={panel===key} key={key} onClick={()=>{if(key==='training')setSceneLesson(null);setPanel(key);if(key==='server')sceneRequest('/scenes').then(v=>{setServerList(v.scenes);setServerAvailable(true)}).catch(e=>setNotice(e.message))}}>{label}</button>)}</div>
    {panel==='training'?<SceneTrainingSettings onRoute={fn=>{if(commit(fn)){setPlacing('');select(null)}}} issues={trainingIssues} placing={placing} onPlace={setPlacing} onNew={()=>newTraining()} onHistory={onTrain?()=>void openFlight():undefined} document={doc} selected={selected[0]} disabled={editLocked} onChange={next=>commit(d=>Object.assign(d,next))} onSelect={id=>{select(id);viewport.current?.focus(id)}} onLaunch={onTrain?launchTraining:undefined} onExport={exportTraining}>
     {onTrain&&<TrainingLibrary key={doc.id} document={doc} onRefresh={setLocalList} disabled={editLocked} open={openTraining} play={openFlight}/>}
    </SceneTrainingSettings>:panel==='templates'?<TemplatePanel rows={templateRows} scope={templateScope} onScope={setTemplateScope} busy={busy} locked={locked} selectionKey={selected.join(',')} selectionName={selectedEntity?.name??''} selectionCount={selected.filter(id=>hierarchy.byId.has(id)).length} error={templateError} onSave={saveSelectionTemplate} onPlace={placeTemplate} onExport={exportTemplate} onUpload={uploadTemplate} onRemove={removeTemplate} onImport={importTemplate} onRefresh={refreshTemplates}/>:panel==='objects'?<><section><h2>添加对象</h2><p className="se-add-hint">点击添加，或拖到画布指定位置。</p><Palette labels={labels} simulation={hasSimulation} disabled={editLocked} add={addEntity} addShape={addShape}/>
      <button type="button" className="se-import se-photo" disabled={editLocked} title={photoHint} onClick={()=>beginPhoto()}><CameraPlus size={18}/>照片建模</button>
      <button type="button" className="se-import" disabled={busy||locked} onClick={()=>fileInput.current?.click()}><UploadSimple size={17}/>导入 Blender GLB</button><p className="se-hint">可将模型文件直接拖到画布上。</p>{Object.entries(doc.assets).filter(([,a]:any)=>!isBasicShape(a.shape)).map(([hash,asset]:any)=><button type="button" className="se-asset" key={hash} disabled={editLocked} draggable={!editLocked} onDragStart={e=>e.dataTransfer.setData('application/3dbox-object',JSON.stringify({kind:'decoration',assetId:hash}))} onClick={()=>addEntity('decoration',hash)}><Cube size={16}/>{asset.name}</button>)}{Object.keys(doc.importSources??{}).length>0&&<div className="se-import-sources"><h3>Blender 导入来源</h3>{Object.entries(doc.importSources).map(([id,source]:any)=><div key={id}><b>{source.label} · 第 {source.version} 版</b><button type="button" disabled={editLocked} onClick={()=>chooseSceneFile(id)}>更新来源</button><button type="button" disabled={busy||!!sceneImport} onClick={()=>exportSceneMap(id)}>导出映射</button></div>)}</div>}</section>
    <section className="se-tree"><div className="se-tree-tools">
     <div className="se-section-head"><h2>场景对象 <span>{doc.entities.length}</span></h2>
      {parents.size>0&&!query.trim()&&!kindFilter&&<button type="button" aria-label={toggleGroupsLabel} title={toggleGroupsLabel}
       onClick={()=>setCollapsed(collapsedAll?[]:[...parents])}>
       {collapsedAll?<CaretDoubleDown size={15}/>:<CaretDoubleUp size={15}/>}
      </button>}
      <button type="button" disabled={!selected.length||editLocked} title="复制所选对象" aria-label="复制所选对象" onClick={duplicate}><Copy size={15}/></button><button type="button" disabled={!selected.length||editLocked} title="删除所选对象" aria-label="删除所选对象" onClick={remove}><Trash size={15}/></button></div>{doc.entities.length===0&&<p className="se-hint">从上方添加对象，或把 GLB 文件拖入画布。</p>}<div className="se-search"><input type="search" aria-label="搜索场景对象" placeholder="搜索对象" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="筛选对象类型" value={kindFilter} onChange={e=>setKindFilter(e.target.value)}><option value="">全部类型</option>{Object.entries(labels).map(([key,value])=><option key={key} value={key}>{value}</option>)}</select></div>
     </div>
     {!tree.length&&doc.entities.length>0&&<p role="status">没有匹配的对象</p>}
     {tree.map((e:any)=><div className={'se-tree-row'+(selected.includes(e.id)?' selected':'')} key={e.id} data-inherited-hidden={hierarchy.isHidden(e.id)} style={{paddingLeft:Math.min(hierarchy.ancestors(e.id).length,8)*10}}>
      {parents.has(e.id)&&!query.trim()&&!kindFilter&&<button aria-label={'折叠或展开'+e.name} aria-expanded={!collapsed.includes(e.id)}
       onClick={()=>setCollapsed(v=>v.includes(e.id)?v.filter(id=>id!==e.id):[...v,e.id])}>{collapsed.includes(e.id)?'▸':'▾'}</button>}
      <button type="button" className="se-object-name"  onClick={event=>select(e.id,multiSelect||event.ctrlKey||event.metaKey)} onDoubleClick={()=>viewport.current?.focus(e.id)}><Cube size={14}/><span>{e.name||'未命名对象'}</span></button><button type="button" aria-label={(e.hidden?'显示':'隐藏')+e.name} disabled={editLocked} onClick={()=>commit(d=>{const target=d.entities.find((v:any)=>v.id===e.id);target.hidden=!target.hidden})}>{e.hidden?<EyeSlash size={13}/>:<Eye size={13}/>}</button><button type="button" aria-label={(e.locked?'解锁':'锁定')+e.name} disabled={editLocked} onClick={()=>commit(d=>{const target=d.entities.find((v:any)=>v.id===e.id);target.locked=!target.locked})}>{e.locked?<Lock size={13}/>:<LockOpen size={13}/>}</button></div>)}</section></>:<section><h2>{panel==='local'?'此浏览器中的工程':'服务器共享场景'}</h2><button type="button" className="se-primary" disabled={editLocked} onClick={()=>newScene(true)}><Plus size={14}/>新建空白场景</button><button type="button" disabled={editLocked} onClick={()=>newScene(false)}>新建巡检场景</button><button type="button" disabled={editLocked} onClick={newMaze}>新建花园迷宫</button><button type="button" disabled={editLocked} onClick={newTransport}>新建运输中断试题</button><button type="button" disabled={busy||locked} onClick={()=>newProject(()=>Core.fromScene(sourceScene(),engine(),42,staticOnly))}>复制工作台当前场景</button><button type="button" disabled={busy||locked} onClick={copyProject}>当前工程另存副本</button>{(panel==='local'?localList:serverList).map(row=><button type="button" className="se-document" key={row.id} disabled={busy||locked} onClick={()=>openStored(row.id)}><b>{row.document?.name??row.name}</b><small>{row.updatedAt??row.updated_at}</small></button>)}{panel==='server'&&!serverAvailable&&<p className="se-hint">登录并启动 Scene 服务后可使用服务器保存。本地搭建不需要连接服务。</p>}</section>}
   </aside>
   <div className="se-workspace" role="main"><div className="se-view-tools">{panels.toggle("left")}
    {!training&&!sceneLesson&&!hallKit&&!locked&&<button type="button" ref={guideTrigger} className="se-tutorial-entry" aria-haspopup="dialog" disabled={editLocked} onClick={()=>setSceneLesson('intro')}><BookOpen size={15} weight="duotone"/>搭建教程</button>}
    {training&&!flightLesson&&!hallKit&&!locked&&onTrain&&<button type="button" className="se-tutorial-entry" disabled={editLocked} onClick={()=>{setSceneLesson(null);setFlightLesson({})}}>穿环教程</button>}
    {[[ 'translate','移动',ArrowsOutCardinal],['rotate','旋转',Rotate],['scale','缩放',ArrowsOut]].map(([key,label,Icon]:any)=><button type="button" key={key} disabled={editLocked} aria-pressed={mode===key} onClick={()=>{setPlacing('');setStampId('');setMode(key)}}><Icon size={15}/>{label}</button>)}<label className="se-check"><input type="checkbox" checked={snap} onChange={e=>setSnap(e.target.checked)}/>吸附</label><button type="button" onClick={()=>viewport.current?.top()}><Crosshair size={15}/>俯视</button><button type="button" aria-pressed={multiSelect} onClick={()=>setMultiSelect(!multiSelect)}>多选</button>{training&&doc.droneTraining&&<button onClick={()=>viewport.current?.overview()}>路线总览</button>}
    {training&&<>
     <label className="se-check"><input type="checkbox" checked={showCollision} onChange={e=>setShowCollision(e.target.checked)}/>碰撞范围</label>
     {doc.entities.some((e:any)=>e.config?.trainingRoof)&&<label className="se-check" title="只隐藏外观，保留碰撞"><input type="checkbox" checked={cutaway} onChange={e=>setCutaway(e.target.checked)}/>剖开屋顶</label>}
    </>}<span>{doc.world.worldSize} × {doc.world.worldSize} m</span>{panels.toggle("right")}</div>
    {training&&!locked&&!flightLesson&&!hallKit&&<div data-empty={!route} className="se-steps" aria-label="训练搭建步骤">
     {!route?<><span>保留场景对象，添加起点、圆环和终点</span><button className="se-primary" disabled={editLocked} onClick={initializeRoute}>初始化训练路线</button></>:<>
      <span>✓ 创建训练场</span>
      <button onClick={()=>{panels.reveal('left');setLibraryOpen(true);setPanel('training');requestAnimationFrame(()=>root.current?.querySelector('.se-route-palette')?.scrollIntoView({block:'nearest'}))}}>{route.gates.length?'✓':'2'} 布置器材</button>
      <button onClick={()=>viewport.current?.overview()}>{canFly?'✓':'3'} 调整路线</button>
      <button disabled={!canFly||checking||editLocked} title={flyHint||'运行基准验证'} onClick={()=>void checkBaseline()}>{verified?'✓':'4'} 验证航线</button>
      <button disabled={!canFly||editLocked||!onTrain} title={flyHint||'打开试飞'} onClick={launchTraining}>{flown===doc?'✓':'5'} 试飞</button>
     </>}
    </div>}
    {sceneLesson&&<SceneTutorial key={doc.id+sceneLesson} doc={doc} hierarchy={hierarchy} selected={selected[0]} intro={sceneLesson==='intro'}
     hall={{resume:!!Hall.findSource(doc),download:downloadHall,begin:beginHall}}
     hidden={locked||training} disabled={editLocked} start={startSceneLesson} blank={()=>newScene(true,true)}
     exit={exitSceneLesson} {...tutorialTools()} add={()=>addShape('box')}
     addJob={addTask} createExam={()=>openExam('scene')}
     enlarge={id=>{
      setStampId('');select(id);
      commit(d=>Core.transformEntity(d,id,{size:hierarchy.byId.get(id).size.map((v:number)=>v*1.2)}));
     }} duplicate={id=>{setStampId('');copyObjects([id])}}/>}
    {hallKit&&hallProgress&&!locked&&<HallTutorial step={hallProgress.step} disabled={editLocked}
     download={downloadHall} exit={()=>{setHallKit(null);setPlacing('');exitSceneLesson()}}
     next={()=>commit(d=>Hall.advance(d,hallKit))}
     refocus={()=>{setPanel(hallProgress.step>=5?'training':'objects');focusHall(hallProgress.step)}}
     routes={hallProgress.routes.filter(Boolean)} currentRoute={route?.courseId}
     switchRoute={id=>{setPanel('training');openTraining(doc.id,id)}}
     saveTaskScene={showTaskSceneDialog}
     fly={training&&canFly&&onTrain?launchTraining:undefined}
     exportProject={training&&canFly?exportTraining:undefined}
     error={training&&route&&!canFly?flyHint:undefined}/>}
    {training&&flightLesson&&!locked&&<FlightTutorial lesson={flightLesson} doc={doc} training={training} disabled={editLocked}
     error={trainingIssues.find((i:any)=>i.severity==='error')?.message}
     start={()=>newTraining(true)} exit={()=>{setFlightLesson(null);setPlacing('')}}
     resume={()=>{panels.reveal('left');setPanel('training');setLibraryOpen(true);if(flightLesson.courseId)openTraining(doc.id,flightLesson.courseId)}}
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
       void importFiles(e.dataTransfer.files,viewport.current?.groundPoint(e.clientX,e.clientY));return
     }try{const value=JSON.parse(e.dataTransfer.getData('application/3dbox-object'));if(isBasicShape(value.shape)){addShape(value.shape,viewport.current?.groundPoint(e.clientX,e.clientY));return}if(value.templateId){void placeTemplate(value.templateId,{position:viewport.current?.groundPoint(e.clientX,e.clientY)??[50,0,50],rotation:value.rotation??0,scale:value.scale??1});return}if(Object.prototype.hasOwnProperty.call(labels,value.kind))addEntity(value.kind,value.assetId,viewport.current?.groundPoint(e.clientX,e.clientY))}catch{}}}><canvas ref={canvas} aria-label="场景三维编辑画布"/>
    {offerStart&&<SceneStart busy={busy}
     dismiss={()=>{setDismissedStart(true);root.current?.focus({preventScroll:true})}}
     draw={()=>{setDismissedStart(true);showLibrary('shapes')}}
     example={newExample} inspection={()=>newScene(false)} delivery={newTransport} training={()=>newTraining()} maze={newMaze}
     open={files=>{
      const file=files[0];
      if(/\.glb$/i.test(file.name))void beginSceneImport(file,null);
      else void importFiles(files);
     }}/>}
    {preview?<div className="se-preview-tools">
     <b>{doc.name}</b><span>静态预览</span>
     <button onClick={()=>viewport.current?.reset()}>视角复位</button>
     <button className="se-primary" autoFocus onClick={leavePreview}>退出预览</button>
    </div>:null}
    <ViewActions viewport={viewport} id={selected[0]}/>
    {stamp&&<div className="se-placement"><span>连续放置「{stamp.name}」</span><button onClick={()=>setStampId('')}>退出放置</button></div>}
    {suggestedPoint&&!editLocked&&<button className="se-suggest" ref={suggestion} aria-label="在此放置圆环" title="在此放置圆环" onClick={()=>placeTraining('circle',suggestedPoint)}><Plus size={20} weight="bold"/></button>}
    {placing&&<div className="se-placement">点击放置{({...shapes,start:'起点',finish:'终点',obstacle:'障碍'} as Record<string,string>)[placing]} <button onClick={()=>setPlacing('')}>退出放置</button></div>}
    {graphicsError&&<p className="se-graphics-warning"  role="status">{graphicsError}</p>}<p className="se-canvas-help"><span className="se-pointer-help">拖动旋转 · 滚轮缩放 · Ctrl / ⌘ 多选</span><span className="se-touch-help">单指拖动旋转 · 双指捏合缩放 · 点「多选」选择多个对象</span> · {training?'虚线表示顺序，箭头表示穿越方向，红色标记冲突或方向问题':showCollision&&!trial?'黄色线框为实际障碍范围':'双击列表中的对象可定位'}</p>{trial&&<div className="se-trial"><b>独立试运行 · T+{trial.world.tick}</b><span>{trial.world.tasks.filter((t:any)=>t.status==='done').length}/{trial.world.tasks.length} 项任务完成{trial.world.taskFlowState&&' · '+trial.world.taskFlowState.skipped.length+' 项跳过'}</span><button type="button" onClick={()=>setPlaying(v=>!v)} disabled={busy||trial.world.done||trialLimit(trial)}>{playing?<Pause size={15}/>:<Play size={15}/>} {playing?'暂停':'继续'}</button><button type="button" disabled={busy} onClick={()=>perform(async()=>{await endTrial();setNotice('已结束试运行并返回编辑，出生配置保持不变')})}><Stop size={15}/>返回编辑</button><button type="button" disabled={busy} onClick={()=>void perform(exportReplay)}>导出回放</button></div>}</div>
    {sceneImport&&sceneImportPreview&&<SceneImportPanel pending={sceneImport} preview={sceneImportPreview} sources={doc.importSources} busy={busy} onChoice={importChoice} onLayout={layout=>setSceneImport((current:any)=>current?{...current,layout}:current)} onSource={changeImportSource} onMapping={loadSceneMap} onFocus={id=>{setSelected([id]);setTaskId(null);viewport.current?.focus(id)}} onCancel={cancelSceneImport} onApply={applySceneImport}/>}
    <section className="se-validation" data-open={checkExpanded} aria-label={panel==='training'?'训练检查':'场景检查'}><div className="se-section-head"><h2>{panel==='training'?'训练检查':'场景检查'} <span>{displayedIssues.filter((i:any)=>i.severity==='error').length} 个阻断项 · {displayedIssues.filter((i:any)=>i.severity==='warning').length} 条提示</span></h2>{!hasErrors&&<button aria-expanded={checkExpanded} onClick={()=>setCheckOpen(!checkOpen)}>{checkExpanded?'收起详情':'检查详情'}</button>}<span>{releaseId?'已保存版本 '+releaseId.slice(0,12):'草稿'}</span></div>
     {!locked&&!training&&<div className="se-readiness" data-blocked={hasErrors}>
      <strong>{needsSetup?'自由搭建':blocking?'暂不可试运行':'可试运行'}</strong>
      <span>{doc.entities.length} 个对象 · {agentCount} 台设备 · {doc.tasks.length} 项任务</span>
      {needsSetup?<div className="se-setup">
       <span>可选仿真</span>
       {!agentCount&&<button disabled={editLocked} onClick={()=>fixIssue({code:'need_agent'})}>添加首台设备</button>}
       {!doc.tasks.length&&<button disabled={editLocked} onClick={()=>fixIssue({code:'need_task'})}>添加首项任务</button>}
      </div>:!blocking&&<span>试运行使用独立会话，结果不会写回草稿。</span>}
     </div>}
     {(busy||notice)&&<p className="se-notice" role="status">{busy?'正在处理，请稍候… ':''}{notice}</p>}
     {displayedIssues.length>0&&<ul>{displayedIssues.map((issue:any,i:number)=>{
      const exists=issue.entityId&&(doc.entities.some((e:any)=>e.id===issue.entityId)||doc.tasks.some((t:any)=>t.id===issue.entityId));
      return <li key={i} className={issue.severity}>
       <span>{issue.severity==='error'?'需要处理':'提示'}</span>{issue.message}
       {exists&&<button type="button" disabled={editLocked} onClick={()=>fixIssue(issue)}>定位属性</button>}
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
    {panel==='objects'&&selected.length>1&&<button disabled={editLocked} onClick={groupSelected}>组合所选</button>}
    {currentSelected?<fieldset disabled={editLocked||hierarchy.isLocked(currentSelected.id)}>
    {panel==='objects'&&selected.length===1&&currentSelected.kind==='group'&&!currentSelected.assetId&&!currentSelected.importSource&&hierarchy.descendants(currentSelected.id).length>0&&
     <button type="button" className="se-stamp" onClick={ungroupSelected}>解散对象组</button>}<label>名称<input value={currentSelected.name} maxLength={100} onChange={e=>patchEntity(v=>{v.name=e.target.value})}/></label>{basicAsset&&<ShapeColors color={basicAsset.color} change={recolor}/>}
    {panel==='objects'&&selected.length===1&&<button type="button" className="se-stamp" aria-pressed={!!stamp} disabled={!canStamp}
     onClick={toggleStamp}><Copy size={15}/>{stamp?'停止连续放置':'连续放置'}</button>}
    <label>仿真类型<select aria-label="仿真类型" value={currentSelected.kind} onChange={e=>patchEntity(v=>{v.kind=e.target.value;if(v.kind==='agent'&&!v.config.role)v.config={role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'}})}>{Object.entries(labels).map(([kind,label])=><option value={kind} key={kind}>{label}</option>)}</select></label><label className="se-parent-label">父级对象<select aria-label="父级对象" value={currentSelected.parentId??''} onChange={e=>patchEntity(v=>{if(e.target.value)v.parentId=e.target.value;else delete v.parentId})}><option value="">无父级</option>{doc.entities.filter((e:any)=>e.id!==currentSelected.id&&!hierarchy.descendants(currentSelected.id).includes(e.id)).map((e:any)=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label>{hierarchy.descendants(currentSelected.id).length>0&&<p className="se-group-hint">有 {hierarchy.descendants(currentSelected.id).length} 个子对象。移动、旋转与等比缩放会作用于整组。</p>}<button type="button" className="se-template-shortcut" onClick={()=>setPanel('templates')}>保存为对象模板</button><details open><summary>位置（米）</summary><div className="se-fields">{['东向 X','高度','南向 Z'].map((label,i)=><NumberField key={label} label={label} value={currentSelected.position[i]} onChange={n=>patchEntity(v=>{v.position[i]=n;v.randomSpawn=false})}/>)}</div></details><details open><summary>尺寸（米）</summary><div className="se-fields">{['宽','高','深'].map((label,i)=><NumberField key={label} label={label} min={.1} disabled={hierarchy.descendants(currentSelected.id).length>0} value={currentSelected.size[i]} onChange={n=>patchEntity(v=>{v.size[i]=n})}/>)}</div>{hierarchy.descendants(currentSelected.id).length>0&&<NumberField label="整体缩放倍数" value={1} min={.01} step={.1} onChange={n=>{if(n>0)patchEntity(v=>{v.size=v.size.map((size:number)=>size*n)})}}/>}</details><details open><summary>旋转</summary><NumberField label="朝向（度）" value={currentSelected.rotation*180/Math.PI} min={-360} max={360} step={15} onChange={n=>patchEntity(v=>{v.rotation=n*Math.PI/180;v.randomSpawn=false})}/></details><div className="se-inline"><button type="button" onClick={()=>commit(d=>{for(const id of selected)if(!Core.ancestors(d,id).some((e:any)=>selected.includes(e.id))){const entity=d.entities.find((e:any)=>e.id===id);Core.transformEntity(d,id,{position:[entity.position[0],0,entity.position[2]]})}})}>贴地</button><button type="button" onClick={()=>viewport.current?.focus(currentSelected.id)}>定位对象</button></div>
    <details open={training||hasSimulation||!!currentModel||!['decoration','group'].includes(currentSelected.kind)}><summary>模型与仿真属性</summary>
    {currentSelected.assetId&&<label>模型资产<select aria-label="模型资产" value={currentSelected.assetId} onChange={e=>patchEntity(v=>{v.assetId=e.target.value;delete v.visual})}>{Object.entries(doc.assets).map(([hash,a]:any)=><option value={hash} key={hash}>{a.name}</option>)}</select></label>}
    {training&&<label className="se-check"><input type="checkbox" checked={!!currentSelected.config?.trainingRoof} onChange={e=>patchEntity(v=>{v.config??={};v.config.trainingRoof=e.target.checked})}/>训练总览中剖开此对象</label>}{currentSelected.kind==='obstacle'&&<>
     {!training&&collisionToggle}
     <p className="se-hint">{panel==='training'?'训练使用支持悬空、随对象水平旋转的三维矩形代理；黄色线框显示碰撞范围。':'使用贴地的矩形障碍代理。旋转时按外接矩形阻挡通行。'}</p>
    </>}
    {currentSelected.kind==='agent'&&<><h3>设备参数</h3><label>类型标识<input value={currentSelected.config.role??''} onChange={e=>patchEntity(v=>{v.config.role=e.target.value;v.randomSpawn=false})}/></label><label>显示名称<input value={currentSelected.config.label??''} onChange={e=>patchEntity(v=>{v.config.label=e.target.value})}/></label><label>能力（逗号分隔）<input value={(currentSelected.config.capabilities??[]).join(',')} onChange={e=>patchEntity(v=>{v.config.capabilities=e.target.value.split(/[,，]/).map((x:string)=>x.trim()).filter(Boolean)})}/></label><NumberField label="速度" value={currentSelected.config.speed??1.2} min={.1} max={100} onChange={n=>patchEntity(v=>{v.config.speed=n})}/><label>移动方式<select aria-label="移动方式" value={currentSelected.config.mobility??'ground'} onChange={e=>patchEntity(v=>{v.config.mobility=e.target.value})}><option value="ground">地面</option><option value="air">空中</option><option value="water">水面（需要水域场景）</option></select></label><p className="se-hint">同一类型的设备共享参数。缩放外观不会改变仿真运动代理。</p></>}
    {currentSelected.kind==='sensor'&&<><NumberField label="感知范围" value={currentSelected.config.range??30} min={1} onChange={n=>patchEntity(v=>{v.config.range=n})}/><NumberField label="上报间隔（步）" value={currentSelected.config.interval??10} min={1} step={1} onChange={n=>patchEntity(v=>{v.config.interval=n})}/></>}
    {currentSelected.kind==='terrain'&&<><NumberField label="速度系数" value={currentSelected.config.speedFactor??.7} min={.2} max={1} onChange={n=>patchEntity(v=>{v.config.speedFactor=n})}/><NumberField label="耗能系数" value={currentSelected.config.energyFactor??1.2} min={1} max={5} onChange={n=>patchEntity(v=>{v.config.energyFactor=n})}/></>}
    </details></fieldset>:task?<fieldset disabled={editLocked}><label>任务名称<input value={task.name} onChange={e=>patchTask(t=>{t.name=e.target.value})}/></label><label>行为<select aria-label="任务行为" value={task.behavior} onChange={e=>patchTask(t=>{t.behavior=e.target.value})}>{Object.entries(behaviors).map(([value,label])=><option key={value} value={value}>{label} · {value}</option>)}</select></label><p className="se-hint">{behaviorHint(task.behavior)}</p><label>设备类型<input value={task.role} onChange={e=>patchTask(t=>{t.role=e.target.value})}/></label><label>所需能力<input value={task.capability} onChange={e=>patchTask(t=>{t.capability=e.target.value})}/></label><label>作业目标<select aria-label="作业目标" value={task.targetEntityId??''} onChange={e=>patchTask(t=>{if(e.target.value)t.targetEntityId=e.target.value;else{delete t.targetEntityId;t.target??=[75,75]}})}><option value="">使用坐标</option>{doc.entities.map((v:any)=><option key={v.id} value={v.id}>{v.name}</option>)}</select></label>{!task.targetEntityId&&<div className="se-fields">{['东向 X','南向 Z'].map((label,i)=><NumberField key={label} label={label} value={task.target?.[i]??75} onChange={n=>patchTask(t=>{t.target??=[75,75];t.target[i]=n})}/>)}</div>}<NumberField label="作业耗时（步）" value={task.duration} min={1} step={1} onChange={n=>patchTask(t=>{t.duration=n})}/><button type="button" onClick={openFlow}><FlowArrow size={15}/>编排触发条件</button><h3>前置任务</h3>{doc.tasks.filter((t:any)=>t.id!==task.id).map((t:any)=><label className="se-check" key={t.id}><input type="checkbox" checked={task.dependsOn.includes(t.id)} onChange={e=>e.target.checked?commit(d=>connect(d,{from:t.id,to:task.id,port:'out'})):patchTask(v=>{v.dependsOn=v.dependsOn.filter((id:string)=>id!==t.id)})}/>{t.name}</label>)}<button type="button" className="se-danger" onClick={()=>{commit(d=>deleteBlock(d,task.id));setTaskId(null)}}><Trash size={14}/>删除任务</button></fieldset>:<fieldset disabled={editLocked}><NumberField label="世界边长（米）" value={doc.world.worldSize} min={100} max={256} step={1} onChange={n=>commit(d=>{d.world.worldSize=n})}/>{route?<><NumberField label="训练限高（米）" value={route.ceiling} min={2} max={100} onChange={n=>commit(d=>{d.droneTraining.ceiling=n})}/>
    <NumberField label="起飞高度（米）" value={route.takeoffHeight} min={.5} max={10} onChange={n=>commit(d=>{d.droneTraining.takeoffHeight=n})}/>
    <NumberField label="终点半径（米）" value={route.finishRadius} min={.5} max={5} onChange={n=>commit(d=>{d.droneTraining.finishRadius=n})}/>
    <div className="se-inline"><button onClick={()=>{select(route.startEntityId);viewport.current?.focus(route.startEntityId)}}>定位起点</button>
    <button onClick={()=>{select(route.finishEntityId);viewport.current?.focus(route.finishEntityId)}}>定位终点</button></div>
    <p className="se-hint">可直接点画布上的编号选择器材。按箭头方向通过全部器材，再飞入终点球。虚线仅表示顺序。</p>
    </>:<>
     {!training&&<>
      <label>平移吸附间距<select value={snapStep} disabled={!snap} onChange={e=>setSnapStep(Number(e.target.value))}>
       {[0.1,0.5,1,5].map(step=><option key={step} value={step}>{step} 米</option>)}
      </select></label>
      <label className="se-check"><input type="checkbox" checked={grid} onChange={e=>setGrid(e.target.checked)}/>显示地面网格</label>
      {collisionToggle}
     </>}
     <details open={!needsSetup}><summary>任务仿真参数</summary>
     <NumberField label="默认感知范围" value={doc.world.sensorRange} min={1} onChange={n=>commit(d=>{d.world.sensorRange=n})}/><NumberField label="通信范围" value={doc.world.communication.range} min={1} onChange={n=>commit(d=>{d.world.communication.range=n})}/><NumberField label="通信延迟（步）" value={doc.world.communication.delay} min={1} step={1} onChange={n=>commit(d=>{d.world.communication.delay=n})}/><NumberField label="试运行种子" value={seed} min={0} max={4294967295} step={1} onChange={n=>{if(Number.isInteger(n)&&n>=0&&n<=4294967295){setSeed(n);commit(d=>{d.runtimeDefaults={...d.runtimeDefaults,seed:n}})}}}/></details></>}</fieldset>}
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
    <button type="button" disabled={editLocked} onClick={showTaskSceneDialog}>设为任务场景</button>
    {route&&<>
     <p className="se-hint">登录后保存当前路线与场景模型。试飞使用刚保存的版本，修改后切回草稿。</p>
     <button type="button" disabled={editLocked||!canFly||published?.doc===doc} onClick={publish}>保存课程版本</button>
     {published&&published.doc===doc&&<ShareCode reference={published.reference}/>}
     <p className="se-hint">跨服务器分享请点顶部「导出」，工程包包含所有路线与模型。</p>
    </>}
    <button disabled={busy} onClick={exportDraft} title="仅包含 JSON 配置，不含模型">导出草稿配置</button>
    <p className="se-hint">草稿自动保存到本机。验证航线需要登录，验证失败仍可手动试飞。</p>
   </section>:<>
    {hasSimulation&&<section><div className="se-section-head"><h2>任务 <span>{doc.tasks.length}</span></h2><button type="button" disabled={editLocked} aria-label="添加任务" onClick={addTask}><Plus size={16}/></button></div>{doc.tasks.map((t:any)=><button type="button" className={'se-task'+(taskId===t.id?' selected':'')} key={t.id} onClick={()=>{setSelected([]);setTaskId(t.id)}}><b>{t.name}</b><small>{taskInfo(t)}</small></button>)}{!doc.tasks.length&&<p className="se-hint">需要仿真时，添加任务并设置设备能力和作业目标。</p>}</section>}
    <section>
     <h2>{hasSimulation?'保存与版本':'场景文件'}</h2>
     <button type="button" disabled={editLocked} onClick={showTaskSceneDialog}>设为任务场景</button>
     {hasSimulation
      ?<button type="button" title={runHint} disabled={busy||blocking||locked} onClick={releaseServer}>发布可运行版本</button>
      :<button type="button" disabled={exportDisabled} onClick={exportProject}><DownloadSimple size={15}/>下载完整工程（.3dbox）</button>}
     <button type="button" disabled={busy} onClick={exportDraft} title="仅包含 JSON 配置，不含模型">导出草稿配置</button>
     <p className="se-hint">{hasSimulation?'本地草稿自动保存。发布版本需登录服务器。':'完整工程包含模型，可以在其他设备上继续编辑。草稿配置只包含 JSON。'}</p>
    </section>
    <ReleasePanel sceneId={doc.id} publishedId={releaseId} seed={seed} locked={editLocked} onShowRuns={onShowRuns&&!trial?()=>{void perform(async()=>{try{await localScenes.save(docRef.current,serverRevision);onShowRuns()}catch(e:any){setPersistenceError(true);setSaved('保存失败：'+e.message+'，请导出草稿');throw e}})}:undefined}/></>}</aside>
  </div>
 </div>;
}
