import {useEffect,useMemo,useRef,useState} from 'react';
import {Copy,Trash} from '@phosphor-icons/react';
import Routes from '../../scene-core/src/training-routes.js';
import {TrainingAgentAccess} from './training-agent-access';
import {DEFAULT_SCENE_ID,type SettingsContext,type SettingsResult} from './world-settings';
import {
 listTaskScenes,readTaskScene,removeTaskScene,trainingSelection,worldRelease,
 type TaskScene,type TaskSceneInfo,
} from './scene-editor/task-scenes';

type Request={info:TaskSceneInfo;courseId?:string};
type Actions={
 stage:(key:string,release:any)=>SettingsResult;
 reset:(key:string)=>SettingsResult;
 edit:(row:TaskScene)=>void;
 train:(draft:any,request:Request)=>void;
};
type Flight={scene:TaskScene;courseId:string};

export function useTaskSceneMenu(open:boolean,context:SettingsContext|undefined,actions:Actions){
 const [rows,setRows]=useState<TaskSceneInfo[]>([]);
 const [flight,setFlight]=useState<Flight>();
 const [pending,setPending]=useState(false),[error,setError]=useState('');
 const [removing,setRemoving]=useState(false);
 const target=useRef<Request|undefined>(undefined);
 const revision=useRef(0);
 const available=open&&!!context&&!context.observer&&!context.focused;
 const selected=flight?.scene??(context?.values.scenario==='_custom'
  ?rows.find(row=>row.id===context.taskSceneId):undefined);

 // The route stays outside WorldSettings. A flight must never issue a ground-world restart.
 const route=useMemo(()=>{
  if(!flight)return;
  try{return {...trainingSelection(flight.scene.document,flight.courseId),error:undefined}}
  catch(e:any){return {error:e.message as string,draft:undefined,course:undefined}}
 },[flight]);

 function clear(){setError('');setFlight(undefined);setRemoving(false)}
 async function operate(fn:(active:()=>boolean)=>Promise<void>){
  const version=++revision.current,active=()=>version===revision.current;
  setPending(true);setError('');setRemoving(false);
  try{await fn(active)}
  catch(e:any){if(active())setError(e.message)}
  finally{if(active())setPending(false)}
 }

 function choose(info:TaskSceneInfo,courseId?:string){
  if(!context)return;
  const key=context.key;
  return operate(async active=>{
   const scene=await readTaskScene(info.id);
   if(!active())return;
   if(scene.kind==='training'){
    setFlight({scene,courseId:courseId??scene.document.droneTraining.courseId});
    return;
   }
   const release=await worldRelease(scene.document);
   if(!active())return;
   const result=actions.stage(key,release);
   if(!result.ok)throw Error(result.reason||'未能切换任务场景');
   setFlight(undefined);
  });
 }

 useEffect(()=>{
  clear();setPending(false);setRows([]);
  if(!available)return;
  let alive=true,read=0;
  const refresh=async()=>{
   const generation=++read;
   try{
    const entries=await listTaskScenes();
    if(!alive||generation!==read)return;
    setRows(entries);
    const requested=target.current;
    if(requested){
     target.current=undefined;
     void choose(requested.info,requested.courseId);
    }
   }catch(e:any){if(alive)setError(e.message)}
  };
  void refresh();
  window.addEventListener('focus',refresh);
  return ()=>{alive=false;revision.current++;window.removeEventListener('focus',refresh)};
 },[available,context?.key]);

 useEffect(()=>{
  if(flight&&available&&!rows.some(item=>item.id===flight.scene.id)){
   setFlight(undefined);setRemoving(false);
   setError('这座训练场已在其他页面更新或移除，请重新选择。');
  }
 },[rows,flight,available]);

 function remove(){
  if(!selected||!context)return;
  void operate(async active=>{
   await removeTaskScene(selected);
   if(!active())return;
   setRows(list=>list.filter(row=>row.id!==selected.id));
   if(!flight)actions.reset(context.key);
   clear();
  });
 }
 function edit(){
  if(!selected)return;
  void operate(async active=>{
   const row=await readTaskScene(selected.id);
   if(!active())return;
   if(flight)Routes.activate(row.document,flight.courseId);
   actions.edit(row);
  });
 }
 function start(){
  if(flight&&route?.draft)actions.train(route.draft,{info:flight.scene,courseId:flight.courseId});
 }
 const setRoute=(id:string)=>{if(flight){setError('');setRemoving(false);setFlight({...flight,courseId:id})}};
 return {rows,selected,flight,route,error,pending,removing,setRemoving,remove,edit,choose,clear,setRoute,start,
  request:(entry:Request)=>{target.current=entry},
  value:selected?.id??context?.values.scenario??DEFAULT_SCENE_ID};
}
export type TaskSceneMenu=ReturnType<typeof useTaskSceneMenu>;

export function SavedSceneActions({menu}:{menu:TaskSceneMenu}){
 const row=menu.selected;
 if(!row)return null;
 return <div className="mc-saved-scene">
  {menu.removing?<><span>从本机移除「{row.name}」？原工程和当前运行都会保留。</span>
   <button type="button" className="mc-pill" onClick={()=>menu.setRemoving(false)}>取消</button>
   <button type="button" className="mc-pill danger" onClick={menu.remove}>确认移除</button></>
  :<><span>本机保存 · {new Date(row.updatedAt).toLocaleString('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</span>
   <button type="button" className="mc-pill" onClick={menu.edit}><Copy size={14}/>编辑副本</button>
   <button type="button" className="mc-pill" onClick={()=>menu.setRemoving(true)}><Trash size={14}/>移除</button></>}
 </div>;
}

export function FlightSceneFields({menu}:{menu:TaskSceneMenu}){
 if(!menu.flight)return null;
 const {scene,courseId}=menu.flight;
 const course=menu.route?.course;
 return <>
  <label>训练路线
   <select name="trainingRoute" value={courseId} onChange={event=>menu.setRoute(event.target.value)}>
    {Routes.routes(scene.document).map((t:any)=><option key={t.courseId} value={t.courseId}>{Routes.routeName(t)}</option>)}
   </select>
  </label>
  {course&&<section className="mc-scenario-preview" aria-label="无人机路线预览">
   <FlightMap course={course}/>
   <div><strong>无人机训练 · {course.sequence.length} 件器材</strong>
    <p>限时 {course.timeLimitSeconds} 秒 · 起飞高度 {course.takeoffHeight} m</p>
    <details><summary>查看穿越顺序</summary>
     <ol>{course.sequence.map((id:string)=><li key={id}>{course.gates.find((g:any)=>g.id===id)?.name}</li>)}<li>终点</li></ol>
    </details>
   </div>
  </section>}
  {menu.route?.draft&&<TrainingAgentAccess key={scene.id+'/'+courseId} routeKey={scene.id+'/'+courseId} draft={menu.route.draft}/>}
 </>;
}

function FlightMap({course}:{course:any}){
 const points:number[][]=[course.spawn,...course.sequence.map((id:string)=>course.gates.find((g:any)=>g.id===id).center),course.finish.center];
 const xs=points.map(p=>p[0]),zs=points.map(p=>p[2]);
 const [x,z]=[Math.min(...xs),Math.min(...zs)],w=Math.max(...xs)-x,h=Math.max(...zs)-z;
 const scale=80/Math.max(w,h,1);
 const xy=points.map(([a,,b])=>[50+(a-x-w/2)*scale,50+(b-z-h/2)*scale]);
 return <svg viewBox="0 0 100 100" role="img" aria-label="训练路线俯视图，绿色为起点，金色为终点">
  <polyline points={xy.map(point=>point.join(',')).join(' ')} fill="none" stroke="#b3b3ff" strokeWidth="1.8"/>
  {xy.map(([a,b],i)=><circle key={i} cx={a} cy={b} r={i===0||i===xy.length-1?4.5:3.1}
   fill={i===0?'#79dab1':i===xy.length-1?'#ffd484':'#c9c7ff'} stroke="#232e40"/>)}
 </svg>;
}
