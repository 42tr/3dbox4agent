/** Derive task attempts from the displayed snapshot only. Missing history stays unknown. */
export type ExecutionEvent={seq?:number;tick:number;kind?:string;taskId?:string;agentId?:string;assignmentId?:number;message:string;type?:string};
export type ExecutionTask={id:string;name:string;status:string;assignee?:string|null;assignmentId?:number;phase?:string|null;behavior?:string};
export type TaskAttempt<T extends ExecutionEvent=ExecutionEvent>={key:string;taskId:string;name:string;agentId:string|null;assignmentId:number|null;assignedTick:number|null;startedTick:number|null;endedTick:number|null;status:'assigned'|'running'|'completed'|'interrupted'|'unknown';events:T[];lastIndex:number;source:'events'|'snapshot';elapsed:number|null;phase:string|null;behavior:string|null};
const interrupted=new Set(['device_fault','energy_depleted','low_energy_replan','task_revoked']);
export function taskAttempts<T extends ExecutionEvent>(tasks:ExecutionTask[],events:T[],tick:number,scopeAgent:string|null=null):TaskAttempt<T>[]{
 const taskById=new Map(tasks.map(t=>[t.id,t])),attempts:TaskAttempt<T>[]=[],open=new Map<string,TaskAttempt<T>>();
 const create=(task:ExecutionTask,event:T|null,index:number):TaskAttempt<T>=>{
  const item:TaskAttempt<T>={
   key:task.id+':'+(event?.seq??index),taskId:task.id,name:task.name,
   agentId:event?(event.agentId??null):(task.assignee??scopeAgent),assignmentId:event?.assignmentId??null,
   assignedTick:null,startedTick:null,endedTick:null,status:'unknown',events:[],lastIndex:index,
   source:event?'events':'snapshot',elapsed:null,phase:null,behavior:task.behavior??null,
  };
  attempts.push(item);open.set(task.id,item);return item;
 };
 for(let i=0;i<events.length;i++){
  const e=events[i],t=e.taskId?taskById.get(e.taskId):null;if(!t||!e.kind||!Number.isFinite(e.tick)||e.tick>tick)continue;
  let item=open.get(t.id);
  const otherAssignment=item?.assignmentId!=null&&e.assignmentId!=null&&item.assignmentId!==e.assignmentId;
  const otherAgent=item?.agentId!=null&&e.agentId!=null&&item.agentId!==e.agentId;
  if(e.kind==='task_assigned'){
   if(item){item.status='interrupted';open.delete(t.id)}
   item=create(t,e,i);item.assignedTick=e.tick;item.status='assigned';
  }else if(e.kind==='task_work_started'){
   if(item&&(otherAssignment||otherAgent)){item.status='interrupted';open.delete(t.id);item=undefined}
   item=item??create(t,e,i);
   // A start may be the first retained evidence of who accepted the work.
   item.agentId??=e.agentId??null;
   item.assignmentId??=e.assignmentId??null;
   item.startedTick=e.tick;item.status='running';
  }else if(e.kind==='task_completed'){
   // Legacy completions only identify the device. Keep those as separate
   // attempts if there is no matching assignment in the retained history.
   if(otherAssignment)continue;
   if(item&&otherAgent){item.status='interrupted';open.delete(t.id);item=undefined}
   item=item??create(t,e,i);item.endedTick=e.tick;item.status='completed';open.delete(t.id);
  }else{
   if(!item||otherAssignment||otherAgent)continue;
   if(interrupted.has(e.kind)){
    item.endedTick=e.tick;item.status='interrupted';open.delete(t.id);
   }
  }
  if(item){item.events.push(e);item.lastIndex=i}
 }
 // Old or scope-limited snapshots may have task state without assignment events.
 // They can describe current state, but cannot prove when execution began.
 for(const task of tasks){if(!['active','done'].includes(task.status)||attempts.some(x=>x.taskId===task.id))continue;const item=create(task,null,events.length+attempts.length);item.assignmentId=task.assignmentId??null;item.status=task.status==='done'?'completed':task.phase?'running':'unknown';open.delete(task.id)}
 for(const item of attempts){
  if(item.startedTick!==null){
   const end=item.endedTick??(['assigned','running'].includes(item.status)?tick:null);
   if(end!==null&&end>=item.startedTick)item.elapsed=end-item.startedTick;
  }
  const task=taskById.get(item.taskId)!;
  if(item.source==='snapshot'||(item.status!=='interrupted'&&task.assignee&&task.assignee===item.agentId&&
    (task.assignmentId==null||task.assignmentId===item.assignmentId)))item.phase=task.phase??null;
 }
 return attempts.sort((a,b)=>a.lastIndex-b.lastIndex);
}
