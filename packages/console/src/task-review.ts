import {taskProgress, type TaskChainView, type TaskNode} from './task-chain';
import {taskAttempts} from './task-execution';
import type {ReplayEvent, ReplayView} from './event-replay';

export type TaskStep = {
  task: TaskNode;
  label: string;
  start?: ReplayEvent;
  finish?: ReplayEvent;
  bookmark?: ReplayEvent;
  milestones: ReplayEvent[];
};

const shortNames = new Map([
  ['detect','巡检'],['confirm','确认'],['deliver','运输'],['repair','维修'],['verify','复核'],
]);
const outcomes = new Set(['part_delivered','asset_repaired','asset_verified']);
// Use the same assignment and interruption boundaries as the execution log.
// Never associate a failed attempt's load with a replacement vehicle.
function bookmarks(tasks:TaskNode[],recording?:ReplayView) {
  const latest=new Map<string,ReplayEvent[]>();
  if (recording?.scope!=='global') return latest;
  const events=recording.events.filter(e=>e.taskId&&e.frame!==undefined&&e.tick>=recording.firstTick);
  const attempts=taskAttempts(tasks.map(({id,name,status})=>({id,name,status})),events,recording.lastTick);
  for (const attempt of attempts) {
    if (attempt.status==='interrupted') latest.delete(attempt.taskId);
    else latest.set(attempt.taskId,attempt.events);
  }
  return latest;
}

function reviewAttempt(events:ReplayEvent[]) {
  const start=events.find(e=>e.kind==='task_work_started')??events.find(e=>e.kind==='task_assigned');
  const highlight=events.find(e=>e.kind==='part_loaded'&&(!e.agentId||!start?.agentId||e.agentId===start.agentId));
  const finish=events.find(e=>e.kind==='task_completed');
  // A domain outcome can describe the very same snapshot better than “task completed”.
  const outcome=finish&&events.find(e=>outcomes.has(e.kind)&&e.frame===finish.frame&&e.tick===finish.tick);
  const milestones=[start,highlight,outcome??finish].filter((event):event is ReplayEvent=>!!event);
  return {start,finish,bookmark:highlight??start??finish,milestones};
}

/** The live view only describes the displayed snapshot. The recording strip
 * may link to later events in a completed or explicitly imported recording. */
export function taskSteps(view?:TaskChainView, recording?:ReplayView):TaskStep[] {
  if (!view || view.scope!==null || view.kind==='unavailable') return [];
  const {nodes}=taskProgress(view);
  const labels=new Map<string,number>(), byTask=bookmarks(nodes,recording);
  for (const task of nodes) {
    const label=task.behavior && shortNames.get(task.behavior);
    if (label) labels.set(label,(labels.get(label)??0)+1);
  }
  return nodes.sort((a,b)=>(a.level??0)-(b.level??0)).map(task=>{
    const short=task.behavior && shortNames.get(task.behavior);
    const label=short && labels.get(short)===1 && view.maintenanceOrder ? short : task.name;
    return {task,label,...reviewAttempt(byTask.get(task.id)??[])};
  });
}

export function nextTask(nodes:TaskNode[]) {
  return nodes.find(t=>t.status==='active') ?? nodes.find(t=>t.readiness==='queued')
    ?? nodes.find(t=>t.readiness==='ready') ?? nodes.find(t=>t.status==='pending');
}
