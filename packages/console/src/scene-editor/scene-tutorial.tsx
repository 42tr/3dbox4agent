import React, {useLayoutEffect, useRef, useState} from 'react';
import {SquaresFour,X} from '@phosphor-icons/react';
import {SceneGuide,type GuideTopic,type GuideTools} from './scene-guide';
import type {HallEntry} from './hall-tutorial';
import type Core from '../../../scene-core/src/index.js';

type Entity = {id:string; parentId?:string; name:string; position:number[]; size:number[]; rotation:number};
type Props = {
  doc:{entities:Entity[];tasks:unknown[]};
  hierarchy:ReturnType<typeof Core.buildHierarchyIndex>;
  selected?:string;
  intro:boolean;
  hidden:boolean;
  disabled:boolean;
  start:()=>void;
  blank:()=>void;
  exit:()=>void;
  add:()=>void;
  addJob:()=>void;
  createExam:()=>void;
  tools:GuideTools;
  hall:HallEntry;
  openTool:(id:keyof GuideTools)=>void;
  enlarge:(id:string)=>void;
  duplicate:(id:string)=>void;
};

const steps = ['放置对象','调整外形','复用对象','自由搭建'];

function changed(original:Entity | undefined, current:Entity) {
  return original && (original.rotation !== current.rotation ||
    original.size.some((v,i)=>v!==current.size[i]) ||
    original.position.some((v,i)=>v!==current.position[i]));
}

// Store only the initial poses for this lesson. The document remains the
// source of truth, including when the user undoes or redoes an operation.
export function SceneTutorial({doc,hierarchy,selected,intro,hidden,disabled,start,blank,exit,add,addJob,createExam,tools,hall,openTool,enlarge,duplicate}:Props) {
  const entities:Entity[] = doc.entities;
  const [overview,setOverview]=useState(intro);
  const [topic,setTopic]=useState<GuideTopic>();
  const strip=useRef<HTMLElement>(null);
  const hasContent=entities.length>0||doc.tasks.length>0;
  const [existing] = useState(()=>new Set(entities.map(e=>e.id)));
  const [origins,setOrigins] = useState(()=>new Map<string,Entity>());
  useLayoutEffect(()=>{
    if (intro) return;
    const added = entities.filter(e=>!existing.has(e.id)&&!origins.has(e.id));
    if (!added.length) return;
    const next = new Map(origins);
    for (const e of added) next.set(e.id,e);
    setOrigins(next);
  },[entities,existing,intro,origins]);
  useLayoutEffect(()=>{
    if(!overview&&!hidden)strip.current?.focus({preventScroll:true});
  },[overview,topic,hidden]);
  if (hidden) return null;
  if (overview) return <SceneGuide practicing={!intro} active={topic} canCreate={hasContent} hall={hall}
    disabled={disabled} dismiss={()=>{if(intro&&!topic)exit();else setOverview(false)}}
    start={()=>{setTopic(undefined);setOverview(false);start()}}
    blank={()=>{setOverview(false);setTopic(undefined);blank()}}
    choose={item=>{setOverview(false);setTopic(item);openTool(item.id)}}/>;

  const browse=<button type="button" className="se-browse" disabled={disabled} onClick={()=>setOverview(true)}>
    <SquaresFour size={16} weight="duotone"/>能力总览
  </button>;
  const close=<button type="button" aria-label="退出教程" title="退出教程并保留工程" disabled={disabled} onClick={exit}><X size={16}/></button>;

  if(topic){
    const {hint,actions}=tools[topic.id];
    return <section ref={strip} tabIndex={-1} className="se-lesson se-scene-lesson" aria-label="通用场景搭建教程">
      <div aria-live="polite">
        <strong>{browse}{topic.title}</strong>
        <p>{hint}</p>
      </div>
      {actions.map(({label,run,disabled:unavailable},index)=><button key={label} type="button"
        disabled={disabled||unavailable} className={index===0?'se-primary':''} onClick={()=>run()}>{label}</button>)}
      {close}
    </section>;
  }

  function step(n:number,title:string,hint:string,label?:string,action?:()=>void) {
    return <section ref={strip} tabIndex={-1} className="se-lesson se-scene-lesson" aria-label="通用场景搭建教程">
      <div aria-live="polite" aria-atomic="true">
        <strong>{browse}{n>0&&<span>{n} / {steps.length}</span>}{title}</strong>
        <p>{hint}</p>
        {n>0&&<ol className="se-lesson-track" aria-label="搭建进度">
          {steps.map((item,i)=><li key={item} aria-current={i+1===n?'step':undefined} data-done={i+1<n}>{item}</li>)}
        </ol>}
      </div>
      {intro&&hasContent&&<button disabled={disabled} onClick={blank}>从空白开始</button>}
      {n===4&&<>
        <button disabled={disabled||doc.tasks.length>=100} onClick={()=>{exit();addJob()}}>添加作业</button>
        <button disabled={disabled} onClick={()=>{exit();createExam()}}>创建试题</button>
      </>}
      {label&&<button className="se-primary" disabled={disabled} onClick={action}>{label}</button>}
      {action!==exit&&close}
    </section>;
  }
  // While an empty project is being created, leave the old editor usable if saving fails.
  if (intro) return step(0,'自由搭建场景','新建前会先保存原工程。也可以直接在当前工程中练习。','开始搭建',start);

  // Importing a model hierarchy or placing a template counts as one assembly.
  const added = entities.filter(e=>!existing.has(e.id));
  const roots = added.filter(e=>!e.parentId||existing.has(e.parentId));
  if (!added.length) return step(1,'放置一个对象','从「对象」里任选形状拖到画布，或直接点击添加。也可以导入模型、用照片建模或放入模板。','添加长方体',add);
  const editable = (e:Entity)=>!hierarchy.isLocked(e.id)&&!hierarchy.descendants(e.id).some((id:string)=>hierarchy.isLocked(id));
  const target = added.find(e=>e.id===selected&&editable(e)) ?? roots.find(editable);
  if (!added.some(e=>changed(origins.get(e.id),e))) {
    if (!target) return step(2,'调整位置或大小','新对象已锁定。可以在对象列表中解锁，或再放置一个对象。');
    return step(2,'调整位置或大小','拖动选中对象的移动轴，或在属性中修改位置、尺寸或朝向。试试按原比例放大「'+target.name+'」。','放大 1.2 倍',()=>enlarge(target.id));
  }
  if (roots.length<2) {
    const source = roots[0] ?? target;
    return step(3,'复用或添加另一个对象','复制后可以独立移动副本。也可以放入另一种对象，或用「连续放置」在画布上多次摆放。',source?'复制一份':undefined,source?()=>duplicate(source.id):undefined);
  }
  return step(4,'继续设计你的场景','完成教程后可以继续搭建。还可以添加自动流程的作业，或给接入的 Agent 出一道试题。','完成教程',exit);
}
