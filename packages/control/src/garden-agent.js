'use strict';

// Reference Agent for the six-stop tour. It has only the device's local
// observations and its own action history. The rover never chooses a turn.
const {randomUUID} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');

function gardenStep(observation, task) {
  const {self, moves, actions} = observation;
  if (task.withinReach) return {type:'work_task', taskId:task.id};
  // A cell's entry direction lets us retrace it after a restart. Subdivide
  // longer straight moves so returning from the other end works as well.
  const parent = new Map(), delta = [[0,-1],[1,0],[0,1],[-1,0]];
  const key = (x,y) => Math.round(x)+','+Math.round(y);
  for (const a of actions) {
    if (!a.direction || a.status !== 'completed' || a.direction.bearingDeg%90) continue;
    const {start:{x,y}, bearingDeg, distanceM} = a.direction;
    const [dx,dy] = delta[bearingDeg/90];
    if (!parent.size) parent.set(key(x,y),null);
    for (let step=12; step<=distanceM; step+=12) {
      const cell=key(x+dx*step,y+dy*step);
      if (!parent.has(cell)) parent.set(cell,(bearingDeg+180)%360);
    }
  }
  const [tx,ty] = task.target;
  const choices = moves.filter(m=>m.distanceM===12).map(m=>{
    const [dx,dy] = delta[m.bearingDeg/90];
    const x=self.x+12*dx,y=self.y+12*dy;
    return {seen:parent.has(key(x,y)),m,dist:Math.hypot(x-tx,y-ty)};
  });
  const back = parent.get(key(self.x,self.y));
  const next = choices.filter(c=>!c.seen).sort((a,b)=>a.dist-b.dist)[0]
    || choices.find(c=>c.m.bearingDeg===back);
  if (!next) throw Error('No further passage or recorded way back');
  const {m,dist} = next;
  const longer = moves.find(v=>v.bearingDeg===m.bearingDeg && v.distanceM===24);
  const [dx,dy] = delta[m.bearingDeg/90];
  const keepGoing = next.seen
    ? parent.get(key(self.x+12*dx,self.y+12*dy))===m.bearingDeg
    : !parent.has(key(self.x+24*dx,self.y+24*dy));
  return {type:'move', direction:longer && keepGoing && dist>4 ? longer : m};
}

async function driveGarden(call, run, onProgress) {
  const {run_id,control_epoch} = run;
  const agent_id = 'rover-1', base = {run_id,control_epoch};
  while (run.status==='running') {
    let {observation:view,world_revision:revision} = await call('observe',{run_id,view:'agent',agent_id});
    if (!view.actions.some(a=>['pending','accepted'].includes(a.status))) {
      let task = view.assignedTasks.find(t=>t.status==='active');
      if (!task) {
        const queue = await call('observe',{run_id,view:'coordinator'});
        const next = queue.observation.tasks.find(t=>t.candidates.some(c=>c.id===agent_id));
        if (!next) throw Error('No available garden survey');
        const assigned = await call('assign_task',{...base,agent_id,task_id:next.id,
          request_id:randomUUID(),expected_revision:queue.world_revision});
        if (assigned.decision.status!=='accepted') throw Error('Garden assignment rejected');
        const update = await call('observe',{run_id,view:'agent',agent_id});
        view = update.observation;
        task = view.assignedTasks.find(t=>t.status==='active');
      }
      if (!task) throw Error('Missing assigned survey');
      const submitted = await call('submit_action',{...base,agent_id,action:{
        requestId:randomUUID(),targetTick:view.tick+1,expiresTick:view.tick+20,...gardenStep(view,task),
      }});
      revision = submitted.world_revision;
    }
    const advanced = await call('advance',{...base,request_id:randomUUID(),expected_revision:revision,
      max_ticks:4,until:['action_finished','failure']});
    run = advanced.run;
    onProgress(run);
  }
  while (run.status==='stopping') {
    await delay(300);
    run = await call('get_run',{run_id});
  }
  return run;
}

module.exports = {gardenStep, driveGarden};
