import {fieldStyle,setFieldStyle} from './field-settings';
import React from 'react';
import {X} from '@phosphor-icons/react';
import Core from '../../../scene-core/src/index';
import {gatePose} from '../../../world/src/drone-training/scene-course';

export type FlightLesson={courseId?:string;flown?:any};
// Divide the remaining distance, including after the learner moves an endpoint or a ring.
export function suggestedRing(doc:any,lesson:FlightLesson|null){
 const t=doc.droneTraining;
 if(!lesson?.courseId||t?.courseId!==lesson.courseId||t.gates.length>=3||t.gates.some((g:any)=>g.shape!=='circle'))return;
 const last=t.gates.at(-1);
 const a=doc.entities.find((e:any)=>e.id===(last?.entityId??t.startEntityId));
 const b=doc.entities.find((e:any)=>e.id===t.finishEntityId);
 if(!a||!b)return;
 const from=last?gatePose(a,last).center:a.position;
 const at=(i:number)=>Math.round((from[i]+(b.position[i]-from[i])/(4-t.gates.length))*100)/100;
 return [at(0),last?from[1]:t.takeoffHeight,at(2)];
}
type Props={
 lesson:FlightLesson;doc:any;training:boolean;disabled:boolean;error?:string;
 start:()=>void;exit:()=>void;resume:()=>void;place:(point:number[])=>void;
 select:(id:string)=>void;commit:(fn:(doc:any)=>void)=>boolean;fly:()=>void;
};

// Read each milestone from the live route so undo, manual placement and numeric edits all work.
export function FlightTutorial({lesson,doc,training,disabled,error,start,exit,resume,place,select,commit,fly}:Props){
 const route=doc.droneTraining;
 function step(n:number,title:string,hint:string,label?:string,action?:()=>void){
  return <section className="se-lesson" aria-label="穿环路线搭建教程">
   <div aria-live="polite" aria-atomic="true">
    <strong><span>{n?n+' / 7':'搭建教程'}</span>{title}</strong>
    <p>{hint}</p>
    {n>0&&<ol className="se-lesson-track" aria-label="搭建进度">
     {['第一环','第二环','第三环','高度','山林','灯旗','试飞'].map((name,i)=>
      <li key={name} aria-current={i+1===n?'step':undefined} data-done={i+1<n||lesson.flown===doc}>{name}</li>)}
    </ol>}
   </div>
   {label&&<button className="se-primary" disabled={disabled} onClick={action}>{label}</button>}
   {action!==exit&&<button aria-label="退出教程" title="退出教程并保留工程" onClick={exit} disabled={disabled}><X size={16}/></button>}
  </section>;
 }
 if(!lesson.courseId)return step(0,'搭建一条穿环路线','当前工程会自动保存。起终点相距 32 米，放置三环、调整高度，再布置山林和跑道灯旗。','开始搭建',start);
 if(![route,...(doc.trainingRoutes||[])].some(r=>r?.courseId===lesson.courseId))return step(0,'教程路线已移除','撤销删除可继续，也可以退出教程。');
 if(!training||route?.courseId!==lesson.courseId)return step(0,'教程已暂停','返回教程路线继续搭建，或退出教程保留当前修改。','继续搭建',resume);
 const gates=route.gates;
 const wrong=gates.slice(0,3).findIndex((g:any)=>g.shape!=='circle');
 if(wrong!==-1)return step(wrong+1,'检查第 '+(wrong+1)+' 件器材','选中器材，把「器材形状」改成圆环，或用撤销移除它。','选中器材',()=>select(gates[wrong].entityId));
 if(gates.length<3){
  const n=gates.length+1;
  const hints=['点击画布上的 ＋ 放置第一环。也可以选「圆环」工具，再点击画布自由放置。','沿虚线向终点延伸。圆环会朝向上一段航线，箭头指示穿越方向。','在第二环和终点之间加一环，给飞行器留出减速空间。可拖动圆环调整间距。'];
  const point=suggestedRing(doc,lesson);
  if(!point)return step(n,'检查路线','起点、终点或圆环已移除，请撤销删除或修复路线引用。');
  const anchor=doc.entities.find((e:any)=>e.id===(gates.at(-1)?.entityId??route.startEntityId));
  const from=gates.length?gatePose(anchor,gates.at(-1)).center:anchor.position;
  const gap=Math.hypot(point[0]-from[0],point[2]-from[2]);
  return step(n,'放置第 '+n+' 环 · 前进 '+gap.toFixed(1)+' m · 高度 '+point[1].toFixed(1)+' m',hints[n-1],'放在建议位置',()=>place(point));
 }
 const second=gates[1],id=second.entityId,entity=doc.entities.find((e:any)=>e.id===id);
 if(!entity)return step(4,'找不到第二环','请撤销删除，或在路线列表解除失效引用后补放圆环。');
 const height=gatePose(entity,second).center[1];
 if(height<3.49){
  const locked=Core.isLocked(doc,id)||Core.descendants(doc,id).some((child:string)=>Core.isLocked(doc,child));
  return step(4,'抬高第二环',locked?'请先在「对象」中解锁器材。':'把第二环的「通行中心高度」从 '+height.toFixed(2)+' 米调到 3.5 米。第一环和第三环保持原高。',locked?undefined:'升到 3.5 m',()=>{
   select(id);
   commit(d=>Core.transformEntity(d,id,{position:[entity.position[0],entity.position[1]+3.5-height,entity.position[2]]}));
  });
 }
 if(error)return step(7,'修正路线后试飞',error+'。请查看下方的训练检查。');
 const style=fieldStyle(doc);
 if(style!=='airfield'&&Core.isLocked(doc,route.startEntityId))return step(style==='valley'?6:5,'解锁训练起点','环境设置保存在起点上。请先在「对象」中解锁训练起点，再回到「训练」。');
 if(style==='plain'||style==='track')return step(5,'搭建山谷训练场','给跑道两侧铺上草地，在航线外布置松林和远山。拖动画布，检查三环之间的视野。','布置山林',()=>commit(d=>setFieldStyle(d,'valley')));
 if(style==='valley')return step(6,'布置跑道两侧','沿跑道加引导灯，在每一环两侧立旗，方便判断距离。灯旗只作参照，不参与碰撞。','添加灯旗',()=>commit(d=>setFieldStyle(d,'airfield')));
 if(lesson.flown===doc)return step(7,'已试飞自己的路线','工程保存在本机。你可以继续移动圆环、添加障碍，或导出训练场分享给别人。','完成教程',exit);
 return step(7,'按编号依次穿环','路线检查通过。先选「观看基准飞行」，观察第二环前的爬升。手动训练时按编号穿环，最后飞入金色终点球。','开始试飞',fly);
}
