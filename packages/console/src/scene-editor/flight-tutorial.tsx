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
    <strong><span>{n?n+' / 5':'搭建教程'}</span>{title}</strong>
    <p>{hint}</p>
   </div>
   {label&&<button className="se-primary" disabled={disabled} onClick={action}>{label}</button>}
   {action!==exit&&<button aria-label="退出教程" title="退出教程并保留工程" onClick={exit} disabled={disabled}><X size={16}/></button>}
  </section>;
 }
 if(!lesson.courseId)return step(0,'搭建一条穿环路线','先保存当前工程，再新建带起点和终点的空场。你将放置三个圆环、调整高度并试飞。','开始搭建',start);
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
  return step(n,'放置第 '+n+' 环',hints[n-1],'放在建议位置',()=>place(point));
 }
 const second=gates[1],id=second.entityId,entity=doc.entities.find((e:any)=>e.id===id);
 if(!entity)return step(4,'找不到第二环','请撤销删除，或在路线列表解除失效引用后补放圆环。');
 const height=gatePose(entity,second).center[1];
 if(height<3.49){
  const locked=Core.isLocked(doc,id)||Core.descendants(doc,id).some((child:string)=>Core.isLocked(doc,child));
  return step(4,'抬高第二环',locked?'请先在「对象」中解锁器材。':'选中第二环，在属性中把「通行中心高度」调到 3.5 米，练习爬升和下降。',locked?undefined:'升到 3.5 m',()=>{
   select(id);
   commit(d=>Core.transformEntity(d,id,{position:[entity.position[0],entity.position[1]+3.5-height,entity.position[2]]}));
  });
 }
 if(error)return step(5,'修正路线后试飞',error+'。请查看下方的训练检查。');
 if(lesson.flown===doc)return step(5,'已试飞自己的路线','工程保存在本机。你可以继续移动圆环、添加障碍，或导出训练场分享给别人。','完成教程',exit);
 return step(5,'按编号依次穿环','路线检查通过。进入试飞后选择基准飞行或手动训练，穿过第三环后飞入终点球。','开始试飞',fly);
}
