import React,{useEffect,useRef,useState} from 'react';
import {ArrowLeft,ArrowRight,Check,Cube,DownloadSimple,FileArrowUp,Play,FrameCorners,X} from '@phosphor-icons/react';
import {createHallPreview} from './hall-view';
import {HallIllustration} from './guide-illustration';
import Hall from './hall-project';
import css from './hall-tutorial.css';

export type HallEntry={
  resume:boolean;
  download:()=>void;
  begin:(options:{file?:File;resume?:boolean})=>Promise<string|undefined>;
};
const stages=[
  {name:'场地',title:'铺设地坪与围网',hint:'模型已就绪。将场馆按原尺寸放在画布中心，在地坪的三侧装上围墙和防护网。',action:'铺设场地'},
  {name:'屋架',title:'安装钢屋架和照明',hint:'地坪和三面围网已就位。沿长边架设 10 榀钢屋架，装上金属屋面和 15 盏条形灯。',action:'安装屋架与灯光'},
  {name:'圆环',title:'沿航线悬挂 5 个圆环',hint:'从场馆入口向内依次挂环。环心高度为 6.9、6.1、7、7.2 和 7.7 米，吊杆连接到屋架。',action:'悬挂 5 个圆环'},
  {name:'方框',title:'在场馆尽头布置 8 个方框',hint:'前排 5 个，后排 3 个。两排间隔 4 米，每个方框的通行宽度为 2.26 米。',action:'布置 8 个方框'},
  {name:'三环',title:'设置三环入门路线',hint:'从入口起飞，按顺序穿过前三个圆环，再进入金色终点球。通行中心按环口校准，地坪、围网、墙和屋架参与碰撞。',action:'创建三环路线'},
  {name:'全场',title:'串联全部 13 件器材',hint:'保留三环入门，添加五环、八方框和全程路线。全程先过 5 环，再按原场馆编号穿过两排方框，最后飞入终点球。',action:'创建全场路线'},
];

function HallPreview(){
  const canvas=useRef<HTMLCanvasElement>(null);
  const viewer=useRef<ReturnType<typeof createHallPreview>|null>(null);
  const [plan,setPlan]=useState(false);
  const [status,setStatus]=useState('loading');
  useEffect(()=>{
    try{viewer.current=createHallPreview(canvas.current,()=>setStatus('ready'),()=>setStatus('failed'))}
    catch{setStatus('failed')}
    return ()=>{viewer.current?.dispose();viewer.current=null};
  },[]);
  return <div className="se-hall-view" data-state={status}>
    <canvas ref={canvas} aria-label="室内训练场模型预览"/>
    {status==='ready'?<>
      <div className="se-hall-cameras">
        <button type="button" aria-pressed={!plan} onClick={()=>{viewer.current?.view('inside');setPlan(false)}}>室内视角</button>
        <button type="button" aria-pressed={plan} onClick={()=>{viewer.current?.view('plan');setPlan(true)}}>俯视布局</button>
      </div>
      <span>拖动旋转 · 滚轮或双指缩放</span>
    </>:<><HallIllustration/><span role="status">{status==='failed'?'三维预览不可用，仍可下载和搭建':'正在载入场馆模型…'}</span></>}
  </div>;
}

export function HallIntro({entry,back,disabled}:{entry:HallEntry;back:()=>void;disabled:boolean}){
  const input=useRef<HTMLInputElement>(null);
  const [error,setError]=useState('');
  const [waiting,setWaiting]=useState(false);
  async function start(options:Parameters<HallEntry['begin']>[0]){
    setError('');setWaiting(true);
    const failure=await entry.begin(options);
    if(failure)setError(failure);
    setWaiting(false);
  }
  return <div className="se-hall-intro">
    <style>{css}</style>
    <button type="button" className="se-hall-back" onClick={back} disabled={disabled}><ArrowLeft size={16}/>返回能力总览</button>
    <div className="se-hall-intro-body">
      <HallPreview/>
      <div className="se-hall-brief">
        <h3>室内无人机训练场</h3>
        <p>在约 36 × 60 米的场馆里搭建 4 条路线，从三环入门练到全程 13 门。</p>
        <ol aria-label="训练场搭建步骤">
          <li><b>搭建场馆</b>地坪、围网、屋架和照明</li>
          <li><b>安装器材</b>5 个悬吊圆环和 8 个方框</li>
          <li><b>设置路线</b>校准环口，设置起终点和穿越顺序</li>
        </ol>
        <button type="button" className="se-hall-download" aria-label="下载场馆模型" aria-describedby="se-hall-file" onClick={entry.download} disabled={disabled}>
          <DownloadSimple size={19}/>下载场馆模型<small id="se-hall-file">GLB · 2.03 MiB</small>
        </button>
      </div>
    </div>
    <div className="se-hall-start">
      <p>{entry.resume?'可以继续当前训练场，也可以新建独立工程。':'开始时会先保存当前工程，再为训练场新建独立工程。'}<br/>使用内置模型即可搭建，也可以选择刚下载的 GLB。</p>
      <div className="se-guide-actions">
        <input ref={input} type="file" hidden accept=".glb" aria-label="选择训练场模型 GLB" onChange={event=>{
          const file=event.currentTarget.files?.[0];event.currentTarget.value='';
          if(file)void start({file});
        }}/>
        <button type="button" disabled={disabled} onClick={()=>input.current?.click()}><FileArrowUp size={16}/>选择本地 GLB</button>
        <button type="button" className={entry.resume?'':'se-primary'} disabled={disabled} onClick={()=>void start({})}>
          {entry.resume?'新建训练场':'使用内置模型'}<ArrowRight size={16}/>
        </button>
        {entry.resume&&<button type="button" disabled={disabled} className="se-primary" onClick={()=>void start({resume:true})}>继续搭建<ArrowRight size={16}/></button>}
      </div>
    </div>
    {waiting&&<p className="se-hall-status" role="status">正在检查模型和保存工程…</p>}
    {error&&<p className="se-hall-status" role="alert">{error}</p>}
  </div>;
}

type LessonProps={
  step:number;
  disabled:boolean;
  next:()=>void;
  exit:()=>void;
  download:()=>void;
  refocus:()=>void;
  routes:{courseId:string;routeName:string}[];
  currentRoute?:string;
  switchRoute:(id:string)=>void;
  fly?:()=>void;
  exportProject?:()=>void;
  saveTaskScene:()=>void;
  error?:string;
};
export function HallTutorial({step,disabled,next,exit,download,refocus,switchRoute,routes,currentRoute,fly,exportProject,saveTaskScene,error}:LessonProps){
  const current=stages[step];
  return <section className="se-lesson se-hall-lesson" aria-label="无人机训练场搭建教程">
    <style>{css}</style>
    <div aria-live="polite">
      <strong>
        <span>{current?(step+1)+' / '+stages.length:<Check size={16} weight="bold"/>}</span>
        {current?.title??'室内训练场已搭好'}
      </strong>
      <p>{error??current?.hint??'四条路线已就绪。保存为任务场景后，可在工作台的「运行设置」中切换。'}</p>
      <ol className="se-lesson-track" aria-label="训练场搭建进度">
        {stages.map((part,i)=><li key={part.name} data-done={step>i} aria-current={step===i?'step':undefined}>{part.name}</li>)}
      </ol>
    </div>
    <div className="se-hall-commands">
      <button type="button" disabled={disabled} onClick={download} title="下载完整场馆模型 GLB"><DownloadSimple size={15}/>下载模型</button>
      {current&&<button type="button" disabled={disabled} onClick={refocus} title="回到这一步的推荐视角"><FrameCorners size={15}/>推荐视角</button>}
      {current?<button className="se-primary" type="button" disabled={disabled} onClick={next}>{current.action}<ArrowRight size={14}/></button>:<>
        <select aria-label="切换教程路线" value={currentRoute??''} disabled={disabled} onChange={e=>switchRoute(e.target.value)}>
          {!routes.some(t=>t.courseId===currentRoute)&&<option value={currentRoute??''} disabled>选择训练路线</option>}
          {routes.map(t=><option key={t.courseId} value={t.courseId}>{t.routeName}</option>)}
        </select>
        <button type="button" disabled={disabled} onClick={saveTaskScene}>保存为任务场景</button>
        {exportProject&&<button type="button" disabled={disabled} onClick={exportProject}><Cube size={15}/>下载训练工程</button>}
        {fly&&<button type="button" disabled={disabled} onClick={fly}><Play size={15}/>试飞当前路线</button>}
        <button className="se-primary" type="button" disabled={disabled} onClick={exit}>完成教程</button>
      </>}
    </div>
    {current&&<button type="button" aria-label="退出教程" title="退出教程并保留工程" onClick={exit} disabled={disabled}><X size={16}/></button>}
  </section>;
}
