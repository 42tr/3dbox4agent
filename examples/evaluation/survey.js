'use strict';

// Replace choose() with a call to your policy. Its inputs are the public
// objective and current observation. Never forward credentials or call()
// itself to a model. Return {task_id,agent_id} or {wait:1} for a legal wait.
const {protocol,driveSurvey,selectSurvey}=require('../../packages/control/src/survey-agent');

async function choose({objective,view}){
  // This sample handles open scheduling with the public reference planner.
  if(objective.mode==='goals')return selectSurvey({objective,view});
  if(!view.tasks.length)return {wait:100};
  let job=view.tasks[0];
  if(view.decision?.state==='open'){
    const {operator,value,if_true_name,if_false_name}=objective.rule;
    const n=view.decision.sample.battery_milli_percent;
    const match={gt:n>value,gte:n>=value,lt:n<value,lte:n<=value};
    job=view.tasks.find(t=>t.name===(match[operator]?if_true_name:if_false_name));
  }
  return {task_id:job.id,agent_id:job.candidates[0].id};
}

async function adapter({call,run}){
  // driveSurvey performs the external assign, execute_task and advance calls,
  // including resuming an already dispatched job after a disconnect.
  await driveSurvey(call,run,choose);
  // Only report actual counters. Omit the return value if usage is unknown.
  return {input_tokens:0,output_tokens:0,cost_usd:0};
}
adapter.supportedProtocols=[protocol];
module.exports=adapter;
