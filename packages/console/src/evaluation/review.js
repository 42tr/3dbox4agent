'use strict';

// Compare only destinations offered to this particular rover before dispatch.
// Straight-line preference never overrides a verdict or an explicit constraint.
function proximity(proof){
  if(proof?.objective?.mode!=='goals')return;
  const rule=proof.objective.requirements;
  if(!rule||rule.exclusion||rule.last_task_name||rule.overlap_names?.length)return;
  const choices=[];
  for(const claim of proof.progress?.claims||[]){
    const options=[];
    for(const t of claim.observation?.tasks||[]){
      const agent=t.candidates?.find(a=>a.id===claim.agent_id);
      if(!agent||![agent.x,agent.y,t.target?.[0],t.target?.[1]].every(Number.isFinite))continue;
      const meters=Math.hypot(t.target[0]-agent.x,t.target[1]-agent.y);
      options.push({id:t.id,name:t.name,meters});
    }
    const picked=options.find(o=>o.id===claim.task_id);
    if(!picked||options.length<2)continue;
    const nearest=options.reduce((a,b)=>a.meters<=b.meters?a:b);
    choices.push({tick:claim.assigned_tick,revision:claim.assigned_revision,picked,nearest,options,
      matched:picked.meters-nearest.meters<1e-6});
  }
  if(choices.length)return choices;
}

function baseline(trial,calibration){
  if(!trial?.case_id||!Number.isSafeInteger(trial.seed)||!calibration||trial.verdict!=='pass')return;
  const row=calibration.results?.find(v=>v.case_id===trial.case_id&&v.seed===trial.seed&&
    v.reverse===trial.reverse&&v.verdict==='pass'&&['read','plan'].includes(v.policy));
  if(row&&Number.isFinite(row.tick)&&Number.isFinite(trial.tick))return {policy:row.policy,tick:row.tick,delta:trial.tick-row.tick};
}

// Multiple committed commands can share a tick. Never silently seek to a
// different revision or the start of a truncated archive.
function locate(film,revision,seq){
  const {frames,partial}=film;
  if(!frames.length)return -1;
  if(Number.isSafeInteger(revision)){
    const i=revision-frames[0].revision;
    return frames[i]?.revision===revision?i:-1;
  }
  if(!Number.isSafeInteger(seq)||(partial&&seq<=frames[0].eventSeq))return -1;
  return frames.findIndex(f=>f.eventSeq>=seq);
}

function entries(film){
  const {proof,frames,events}=film;
  const all=[];
  function add(tick,revision,seq,kind,text){
    const index=locate(film,revision,seq);
    all.push({tick,index,kind,text,revision:revision??frames[index]?.revision});
  }
  for(const e of events){
    if(e.kind==='tool.failed')add(e.tick,e.world_revision,undefined,'error','调用失败 · '+(e.payload.code||e.payload.tool));
    else if(e.kind==='tool.observed'&&e.payload.view==='coordinator')
      add(e.tick,e.world_revision,undefined,'read','读取协调器观察');
  }
  for(const c of proof?.progress?.claims||[]){
    add(c.assigned_tick,c.assigned_revision,c.assigned_seq,'claim','派工 · '+c.name);
    if(c.action_request)add(c.action_receipt?.submittedTick??c.assigned_tick,c.action_revision,undefined,'action','提交执行动作 · '+c.name);
    if(c.completed_tick!=null)add(c.completed_tick,c.completed_revision,c.completed_seq,'done','完成 · '+c.name);
  }
  const order={claim:0,action:1,done:2,read:3,error:4};
  return all.sort((a,b)=>a.tick-b.tick||(a.revision??Infinity)-(b.revision??Infinity)||order[a.kind]-order[b.kind]);
}

function conditionDetail(rule,world){
  const name=id=>world?.tasks.find(t=>t.id===id)?.name??world?.agents.find(a=>a.id===id)?.name??id;
  if(rule.code==='first_choice'){
    if(rule.actual==null)return '尚未选择';
    return '选择「'+name(rule.actual)+'」，要求「'+name(rule.expected)+'」';
  }
  if(rule.code==='exclusion'&&rule.actual!=null)return name(rule.actual)+' 进入禁区';
  if(Number.isFinite(rule.expected))return (rule.actual??'—')+' / '+rule.expected;
  return '';
}

module.exports={proximity,baseline,locate,entries,conditionDetail};
