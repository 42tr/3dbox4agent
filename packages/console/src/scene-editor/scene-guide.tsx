import React,{useLayoutEffect,useRef,useState} from 'react';
import {
  ArrowRight,ArrowsOutCardinal,BookOpen,CameraPlus,CaretRight,Cube,Eye,FileArrowUp,
  DownloadSimple,FlowArrow,GridFour,Intersect,PlayCircle,Plus,Robot,Stack,Truck,X,
} from '@phosphor-icons/react';
import {basicShapes} from './basic-shapes';
import {GuideIllustration,HallIllustration} from './guide-illustration';
import {HallIntro,type HallEntry} from './hall-tutorial';
import css from './scene-guide.css';

const groups=[
  {name:'创建与导入',topics:[
    {id:'shapes',title:'基础形状',Icon:Cube,summary:'墙体、地板等 '+Object.keys(basicShapes).length+' 种形状'},
    {id:'photo',title:'照片建模',Icon:CameraPlus,summary:'用照片或模板生成模型'},
    {id:'import',title:'导入 Blender GLB',Icon:FileArrowUp,summary:'导入单个模型或整场景'},
    {id:'templates',title:'对象模板',Icon:Stack,summary:'保存部件，跨工程复用'},
  ]},
  {name:'编辑与布局',topics:[
    {id:'transform',title:'位置与外观',Icon:ArrowsOutCardinal,summary:'移动、旋转、缩放和换色'},
    {id:'grid',title:'网格与吸附',Icon:GridFour,summary:'切换俯视，按间距对齐'},
    {id:'group',title:'组合与连续放置',Icon:Intersect,summary:'多选成组，重复摆放副本'},
    {id:'preview',title:'预览与导出',Icon:Eye,summary:'静态预览，打包完整工程'},
  ]},
  {name:'仿真与评测',topics:[
    {id:'simulation',title:'仿真对象',Icon:Truck,summary:'设备、设施、区域和资源'},
    {id:'flow',title:'任务编排',Icon:FlowArrow,summary:'触发条件、分支与合流'},
    {id:'trial',title:'试运行与回放',Icon:PlayCircle,summary:'运行任务，查看执行过程'},
    {id:'exam',title:'Agent 试题',Icon:Robot,summary:'定义验收规则，对比决策'},
  ]},
] as const;
const topicCount=groups.reduce((total,group)=>total+group.topics.length,0);

export type GuideTopic=(typeof groups)[number]['topics'][number];
export type GuideTools=Record<GuideTopic['id'],{
  open?:()=>void;
  hint:string;
  actions:{label:string;run:()=>void;disabled?:boolean}[];
}>;

type GuideProps={
  hall:HallEntry;
  practicing:boolean;
  canCreate:boolean;
  active?:GuideTopic;
  start:()=>void;
  blank:()=>void;
  choose:(topic:GuideTopic)=>void;
  dismiss:()=>void;
  disabled:boolean;
};

export function SceneGuide({practicing,canCreate,active,start,blank,choose,dismiss,disabled,hall}:GuideProps){
  const dialog=useRef<HTMLDialogElement>(null);
  const hallTrigger=useRef<HTMLButtonElement>(null);
  const [inHall,setInHall]=useState(false);
  const back=()=>{
    setInHall(false);
    requestAnimationFrame(()=>hallTrigger.current?.focus({preventScroll:true}));
  };
  useLayoutEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  useLayoutEffect(()=>{
    dialog.current!.scrollTop=0;
    if(inHall)dialog.current?.querySelector<HTMLElement>('.se-hall-back')?.focus({preventScroll:true});
  },[inHall]);
  return <dialog className="se-guide" ref={dialog} aria-labelledby="se-guide-title"
    onKeyDown={e=>e.stopPropagation()}
    onCancel={e=>{e.preventDefault();if(!disabled)inHall?back():dismiss()}}
    onClick={e=>{
      if(e.target!==e.currentTarget||disabled)return;
      const r=e.currentTarget.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dismiss();
    }}>
    <style>{css}</style>
    <section className="se-guide-body" aria-label="通用场景搭建教程">
      <div className="se-guide-heading">
        <BookOpen size={22} weight="duotone"/>
        <h2 id="se-guide-title">搭建教程</h2>
        {inHall?<p><span>完整案例 · </span>无人机训练场</p>:<p>{topicCount} 项搭建能力<span>，点选任一项在当前工程中练习</span></p>}
        <button type="button" aria-label={practicing||active?'返回练习':'退出教程'} disabled={disabled} onClick={dismiss}><X size={18}/></button>
      </div>
      {inHall?<HallIntro entry={hall} disabled={disabled} back={back}/>:<>
      <div className="se-guide-examples">
      <div className="se-guide-intro">
        <GuideIllustration/>
        <div>
          <h3>从一个形状开始</h3>
          <p><span>放置对象</span><ArrowRight/><span>调整外形</span><ArrowRight/><span>复制摆放</span></p>
          <div className="se-guide-actions">
            <button type="button" className="se-primary" disabled={disabled} onClick={start}>
              {practicing?'继续入门练习':'开始搭建'}<ArrowRight size={16} weight="bold"/>
            </button>
            {canCreate&&<button type="button" disabled={disabled} onClick={blank} aria-label="从空白开始" title="先保存当前工程，再新建空白场景" className="se-guide-alt"><Plus size={16}/><span>从空白开始</span></button>}
          </div>
        </div>
      </div>
      <div className="se-guide-intro se-hall-example">
        <HallIllustration/>
        <div>
          <h3>无人机训练场</h3>
          <p>5 个圆环 · 8 个方框<span> · 4 条路线</span></p>
          <div className="se-guide-actions">
            <button ref={hallTrigger} type="button" className="se-primary" disabled={disabled} onClick={()=>setInHall(true)}>
              搭建训练场<ArrowRight size={16} weight="bold"/>
            </button>
            <button type="button" className="se-guide-alt" aria-label="下载训练场模型" title="下载场馆模型 GLB" disabled={disabled} onClick={hall.download}>
              <DownloadSimple size={16}/><span>下载模型</span>
            </button>
          </div>
        </div>
      </div>
      </div>
      <div className="se-guide-groups">
        {groups.map(({name,topics})=><div className="se-guide-group" key={name} role="group" aria-label={name}>
          <h3>{name}</h3>
          {topics.map(topic=>{
            const {id,title,summary,Icon}=topic;
            return <button key={id} className="se-guide-tool" type="button" aria-label={title}
              aria-describedby={'se-guide-'+id} aria-current={active?.id===id?true:undefined}
              disabled={disabled} onClick={()=>choose(topic)}>
              <span className="se-guide-icon"><Icon weight="duotone" size={22}/></span>
              <span><b>{title}</b><small id={'se-guide-'+id}>{summary}</small></span>
              <CaretRight size={14}/>
            </button>;
          })}
        </div>)}
      </div>
      </>}
    </section>
  </dialog>;
}
