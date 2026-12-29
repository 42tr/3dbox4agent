import {useLayoutEffect,useRef,type ReactNode} from 'react';
import {CaretRight,Check,SkipForward,X} from '@phosphor-icons/react';
import {formatTick,type ReplayEvent} from './event-replay';
import {readinessLabels} from './task-chain';
import type {TaskStep} from './task-review';

type StepProps={
  steps:TaskStep[];
  selected?:string;
  recording:boolean;
  disabled:boolean;
  choose:(step:TaskStep)=>void;
};

export function TaskStrip({steps,selected,recording,disabled,choose}:StepProps) {
  const list=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const root=list.current, current=root?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!root || !current) return;
    const reveal=()=>{
      const bounds=root.getBoundingClientRect(), box=current.getBoundingClientRect();
      if (box.left<bounds.left) root.scrollLeft+=box.left-bounds.left;
      else if (box.right>bounds.right) root.scrollLeft+=box.right-bounds.right;
    };
    reveal();
    const resize=new ResizeObserver(reveal);
    resize.observe(root);
    return ()=>resize.disconnect();
  },[selected,steps.length]);
  if (!steps.length) return null;
  const serial=steps.every(({task},i)=>task.level!==null&&(!i||task.level!==steps[i-1].task.level));
  const compact=steps.length<=5&&steps.every(s=>s.label.length<=2);
  return <div ref={list} className="mc-task-strip" data-compact={compact} role="group" aria-label={recording?'任务回放':'任务流程'}>
    {steps.map((step,index)=>{
      const {task,label,start,finish,bookmark}=step;
      const status=readinessLabels[task.readiness];
      const begin=start??finish;
      const range=begin?'T+'+begin.tick+(start&&finish?'–'+finish.tick:''):'';
      const action=bookmark?'回看 '+formatTick(bookmark.tick):'查看任务';
      const details=[task.name,status,task.assignee?.name,range].filter(Boolean).join(' · ');
      return <button type="button" className="mc-step" data-step={task.id} data-status={task.readiness}
        key={task.id} aria-pressed={selected===task.id} disabled={disabled&&!!bookmark}
        title={details+' · '+action} aria-label={action+' '+details}
        onClick={()=>choose(step)}>
        <span className="mc-step-name"><i aria-hidden="true">{task.status==='done'?<Check size={15} weight="bold"/>:
          task.status==='skipped'?<SkipForward size={14}/>:serial?String(index+1).padStart(2,'0'):<span className="mc-step-dot"/>}</i>
          <strong>{label}</strong></span>
        {range&&<span className="mc-step-caption">{range}</span>}
      </button>;
    })}
  </div>;
}

export function ReviewList({steps,disabled,choose}:StepProps) {
  return <section className="mc-review-list" aria-label="任务复盘">
    {steps.map(step=>{
      const {task,bookmark}=step;
      return <button type="button" key={task.id} disabled={disabled&&!!bookmark} onClick={()=>choose(step)}
        title={bookmark?'回看 '+formatTick(bookmark.tick):'查看详情'}>
        <span><strong>{task.name}</strong><small>{task.assignee?.name??readinessLabels[task.readiness]}</small></span>
        <time>{bookmark?<><span className="mc-sr-only">回看 </span>{formatTick(bookmark.tick)}</>:'详情'}</time>
        <CaretRight size={15}/>
      </button>;
    })}
  </section>;
}

type DetailProps={
  step:TaskStep;
  frame:number;
  disabled:boolean;
  children?:ReactNode;
  close:()=>void;
  showTask:()=>void;
  seek:(event:ReplayEvent)=>void;
};

export function TaskInsight({step,frame,disabled,children,close,showTask,seek}:DetailProps) {
  const {task,milestones}=step;
  const current=milestones.filter(event=>event.frame!==undefined&&event.frame<=frame).pop();
  return <section className="mc-task-insight" aria-label="选中任务">
    <div><button type="button" className="mc-task-link" onClick={showTask} title="查看任务详情">
      <strong>{task.name}</strong><CaretRight size={16}/>
    </button><button className="mc-icon" type="button" onClick={close} title="取消选择任务" aria-label="取消选择任务"><X size={16}/></button></div>
    {children}
    {milestones.length?<ol aria-label="任务关键时刻">{milestones.map(event=>
      <li key={event.id}><button type="button" aria-current={event===current?'step':undefined} disabled={disabled}
        title={event.message} onClick={()=>seek(event)}><time>{formatTick(event.tick)}</time>
        <span>{event.kind==='task_assigned'?'设备接单':event.kind==='task_work_started'?'开始执行':
          event.kind==='part_loaded'?'已装载备件':event.kind==='task_completed'?'任务完成':event.message}</span></button></li>
    )}</ol>:<p>{readinessLabels[task.readiness]}{task.target&&' · 目标 '+task.target.map(n=>+n.toFixed(1)).join(' / ')+' m'}</p>}
  </section>;
}
