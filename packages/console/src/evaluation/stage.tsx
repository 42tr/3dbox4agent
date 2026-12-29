import {useLayoutEffect,useMemo,useRef,useState,type MutableRefObject} from 'react';
import {ArrowsOut,Check,Cube,Eye,MapTrifold,Plus,Truck} from '@phosphor-icons/react';
import {createEditorViewport} from '../scene-editor/viewport';
import {createSurveyLayer} from './survey-layer';
import {locationOf,zoneOf,type Entity} from './model';
import {TargetMap} from './map';
import type {EditorProps} from './graph';
import type {useAuthoring} from './quick';

type Marker={
  key:string;point:number[];y:number;radius:number;text:string;id?:string;index?:number;
  vehicle?:boolean;tone?:'done'|'active'|'job'|'agent'|'conflict';detail?:string;alias?:string;
};
type Props={
  editor:EditorProps;author:ReturnType<typeof useAuthoring>;editing:boolean;world?:any;
  trail:any[];focusRef:MutableRefObject<(point:number[])=>void>;hint:string;status?:string;
};
function height(e?:Entity){return e?e.position[1]+(e.size?.[1]||0):0}

function pins({editor:{d,lib,errors},author,editing,world}:Props){
  const markers:Marker[]=[];
  for(const a of lib.devices){
    const active=d.devices.includes(a.id);
    if(!active&&(!editing||markers.length>=10))continue;
    const pose=world?.agents.find((v:any)=>v.id===a.id);
    const radius=a.size?Math.max(2,Math.hypot(a.size[0],a.size[2])/2+.4):2;
    markers.push({key:a.id,id:a.id,text:a.name,vehicle:true,alias:pose?.name!==a.name?pose?.name:undefined,
      point:pose?[pose.x,pose.y]:[a.position[0],a.position[2]],y:height(a),radius,
      tone:errors.some(e=>e.entityId===a.id)?'conflict':active?'agent':undefined,
      detail:pose?Math.round(pose.battery)+'%':active?'已授权':'授权'});
  }
  const points=new Map<string,number[]>();
  author.selectedJobs.forEach((job,i)=>{
    if(!job)return;
    const p=locationOf(lib,job.target_entity_id,job.target);
    if(!p)return;
    points.set(job.id,p);
    const target=lib.targets.find(t=>t.id===job.target_entity_id);
    const task=world?.tasks.find((t:any)=>t.id===job.id||t.name===job.name);
    const detail=task?.status==='done'?'完成':task?.assignee?'执行中':
      d.mode==='decision'?['前置','满足','其余'][i]:d.last===job.id?'收尾':d.pair.includes(job.id)?'协作':'';
    markers.push({key:job.id,text:job.name,point:p,y:height(target),radius:2.1,index:i+1,detail,
      tone:errors.some(e=>e.jobId===job.id)?'conflict':task?.status==='done'?'done':task?.assignee?'active':'job'});
  });
  if(editing&&author.simple){
    const targets=author.available.filter(t=>['warehouse','site','waypoint'].includes(t.kind)&&!(t as any).hidden);
    for(const t of targets.slice(0,Math.max(0,10-markers.length))){
      markers.push({key:t.id,id:t.id,text:t.name,point:[t.position[0],t.position[2]],y:height(t),radius:1});
    }
  }
  const relations:number[][][]=[];
  for(const [id,point] of points){
    const start=d.mode==='decision'?points.get(d.jobs[0]):point;
    const end=d.mode==='decision'?point:points.get(d.last);
    if(start&&end&&start!==end&&(d.mode==='decision'||id!==d.last))relations.push([start,end]);
  }
  return {markers,relations,zone:zoneOf(d,lib)};
}

export function SurveyStage(props:Props){
  const {editor:{lib,d,errors},author,world,trail,editing,focusRef,hint,status}=props;
  const [warning,warn]=useState(''),[fallback,flat]=useState(false);
  const surface=useRef<HTMLCanvasElement>(null);
  const cursor=useRef<HTMLOutputElement>(null);
  const view=useRef<ReturnType<typeof createEditorViewport>|null>(null);
  const tags=useRef(new Map<string,HTMLButtonElement>());
  const handlers=useRef(props);handlers.current=props;
  const layout=useMemo(()=>pins(props),[d,lib,world,editing]);
  const paths=useMemo(()=>{
    if(!world)return [];
    return d.devices.map(id=>{
      const coords=(a:any)=>[a.x,a.y];
      const current=world.agents.find((a:any)=>a.id===id);
      const points=trail.map(frame=>frame.agents.find((a:any)=>a.id===id)).filter(Boolean).map(coords);
      return {points,route:current?[coords(current),...(current.route||[])]:[]};
    });
  },[world,trail,d.devices]);
  useLayoutEffect(()=>{
    if(!surface.current)return;
    try{
      const current=createEditorViewport(surface.current,(id:string|null,_append:boolean,p?:number[])=>{
        const v=handlers.current;
        if(v.editing&&v.author.simple)v.author.pick(id,p?[p[0],p[2]]:undefined);
        else if(id)view.current?.focus(id);
      },()=>{},(message:string)=>{warn(message);if(message.includes('上下文'))flat(true)},createSurveyLayer);
      current.snap(true,.1);
      view.current=current;
      focusRef.current=p=>current.layer.focus(p);
      return ()=>{current.dispose();view.current=null;focusRef.current=()=>{}};
    }catch{warn('三维视图不可用，已切换到平面图。');flat(true)}
  },[]);
  useLayoutEffect(()=>{view.current?.update(lib.document,null,null,{},false)},[lib]);
  useLayoutEffect(()=>{
    const v=view.current;
    if(!v)return;
    v.present(world);
    v.layer.mark({...layout,labels:layout.markers.map(m=>({...m,node:tags.current.get(m.key)}))});
    v.layer.trails(paths);
  },[layout,paths,world]);
  useLayoutEffect(()=>{view.current?.fitSurvey()},[lib]);
  const canPick=editing&&author.simple;
  useLayoutEffect(()=>{
    view.current?.layer.setPicker(canPick&&!fallback?cursor.current:null);
  },[canPick,fallback]);
  return <section className="wb-stage" aria-label="任务场景" data-pick={canPick} data-flat={fallback}>
    <output className="wb-cursor" ref={cursor} aria-live="off" hidden/>
    <canvas ref={surface} aria-label="Agent 测试三维场景"/>
    {fallback&&<TargetMap d={d} lib={lib} conflicts={errors} hint={canPick?'点图选择坐标':''}
      world={world} set={canPick?point=>author.pick(null,point):undefined}/>}
    <div className="wb-scene-info"><Cube weight="duotone"/><strong>{lib.document.name}</strong>
      <span>{lib.width} × {lib.width} m</span></div>
    <div className="wb-tools">
      <button aria-label="场景全览" title="场景全览" onClick={()=>{flat(false);view.current?.fitSurvey()}} disabled={!view.current&&fallback}><ArrowsOut/></button>
      <button aria-label="俯视场景" title="俯视场景" onClick={()=>{flat(false);view.current?.fitSurvey(true)}} disabled={!view.current&&fallback}><Eye/></button>
      <button aria-label="平面图" aria-pressed={fallback} title="平面图" onClick={()=>view.current&&flat(!fallback)}><MapTrifold/></button>
    </div>
    <div className="wb-labels" hidden={fallback}>
      {layout.markers.map(m=>{
        const pickable=m.id&&canPick;
        const label=pickable?(m.vehicle?m.tone?'取消授权 ':'授权 ':'加入目标 '):'聚焦 ';
        return <button key={m.key} ref={node=>{if(node)tags.current.set(m.key,node);else tags.current.delete(m.key)}}
          className="wb-tag" title={label+m.text+(m.alias?' · 仿真名称 '+m.alias:'')} data-tone={m.tone||'neutral'} aria-label={label+m.text}
          onClick={()=>pickable?author.pick(m.id!):focusRef.current(m.point)}>
          <b>{m.vehicle?<Truck/>:m.tone==='done'?<Check/>:m.index??<Plus/>}</b>
          <span>{m.text}</span>{m.detail&&<em>{m.detail}</em>}
        </button>;
      })}
    </div>
    {layout.zone&&<div className="wb-zone">禁区 · 半径 {layout.zone.radius} m</div>}
    <div className="wb-scene-foot">
      {warning&&<p role="alert">{warning}</p>}
      {status&&<strong role="status">{status}</strong>}
      {hint&&<span>{hint}</span>}
    </div>
  </section>;
}
