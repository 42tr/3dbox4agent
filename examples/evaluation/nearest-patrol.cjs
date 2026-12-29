'use strict';

// A minimal external Agent for a single rover and independent inspection points.
// Choose the closest available task using only the public coordinator view.
const {driveSurvey,protocol}=require('../../packages/control/src/survey-agent');
const {setTimeout:delay}=require('node:timers/promises');

async function choose({objective,view}){
  const rules=objective.requirements;
  if(objective.mode!=='goals'||rules.last_task_name||rules.overlap_names.length||rules.exclusion)
    throw Error('Use this example for simple inspection goals without ordering, overlap or exclusion zones.');
  if(view.active.length||!view.tasks.length)return {wait:100};
  const options=view.tasks.flatMap(task=>task.candidates.map(agent=>({
    task,agent,distance:Math.hypot(task.target[0]-agent.x,task.target[1]-agent.y),
  })));
  if(!options.length)return {wait:1};
  const {task,agent,distance}=options.sort((a,b)=>a.distance-b.distance)[0];
  // Optional pacing for a live demonstration. Wall time continues to count.
  if(process.env.BOX_PATROL_DEMO==='1'){
    console.error('T+'+view.tick+'  '+task.name+'  ·  '+distance.toFixed(1)+' m');
    await delay(3500);
  }
  return {task_id:task.id,agent_id:agent.id};
}

async function patrol({call,run}){
  await driveSurvey(call,run,choose);
  return {input_tokens:0,output_tokens:0,cost_usd:0};
}
patrol.supportedProtocols=[protocol];
module.exports=patrol;
