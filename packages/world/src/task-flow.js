/* A task-to-task edge is always stored once, in dependsOn. Control edges are
 * explicit, so that opening an existing scene never changes its dispatch. */
(function (root) {
'use strict';
const own = (value,key) => Object.prototype.hasOwnProperty.call(value,key);
const record = v => v && typeof v==='object' && !Array.isArray(v);
const exact = (v,keys) => record(v) && Object.keys(v).length===keys.length && keys.every(k=>own(v,k));
const integer = (v,max=10000) => Number.isInteger(v) && v>=1 && v<=max;
const identifier = id => typeof id==='string' && /^[\w-]{1,64}$/.test(id) && !['__proto__','prototype','constructor'].includes(id);
const compare = (a,op,b) => op==='gte'?a>=b:op==='lte'?a<=b:op==='gt'?a>b:op==='lt'?a<b:a===b;
const mode = m => m==='all' || m==='any';
const requireThat = (ok,message) => { if(!ok) throw Error('任务编排 · '+message) };
function condition(c,agents,size) {
  if(!record(c))return false;
  const device=agents.has(c.agentId);
  if(c.kind==='near')return exact(c,['kind','agentId','x','z','radius']) && device &&
    [c.x,c.z].every(n=>Number.isFinite(n)&&n>=0&&n<=size) && Number.isFinite(c.radius)&&c.radius>0&&c.radius<=size*2;
  if(c.kind==='device')return exact(c,['kind','agentId','state']) && device && ['idle','busy','disabled','online'].includes(c.state);
  if(!['gte','lte','gt','lt','eq'].includes(c.op)||!Number.isFinite(c.value)||c.value<0)return false;
  if(c.kind==='battery')return exact(c,['kind','agentId','op','value'])&&device&&c.value<=100;
  return exact(c,['kind','op','value']) && Number.isInteger(c.value) &&
    (c.kind==='tick'?c.value<=10000000:['completed','available','disabled'].includes(c.kind)&&c.value<=100);
}
function edges(tasks,flow) {
  return tasks.flatMap(t=>(t.dependsOn||[]).map(from=>({from,to:t.id,port:'out'}))).concat(flow?.links||[]);
}
function graph(tasks,flow) {
  const vertices=[...tasks,...(flow?.nodes||[])];
  const incoming=new Map(vertices.map(v=>[v.id,[]])), outgoing=new Map(vertices.map(v=>[v.id,[]]));
  const all=edges(tasks,flow);
  for(const e of all) {
    requireThat(incoming.has(e.to)&&outgoing.has(e.from),'连线指向不存在的节点');
    incoming.get(e.to).push(e);outgoing.get(e.from).push(e);
  }
  const order=vertices.filter(v=>!incoming.get(v.id).length).map(v=>v.id);
  const count=new Map(vertices.map(v=>[v.id,incoming.get(v.id).length]));
  for(let i=0;i<order.length;i++)for(const {to} of outgoing.get(order[i])) {
    count.set(to,count.get(to)-1);
    if(!count.get(to))order.push(to);
  }
  requireThat(order.length===vertices.length,'连线形成了循环，请移除回到上游的连线');
  return {incoming,outgoing,order};
}
function validate(flow,tasks,agentIds,size=100) {
  if(flow===undefined)return;
  requireThat(exact(flow,['version','nodes','links'])&&flow.version===1&&Array.isArray(flow.nodes)&&integer(flow.nodes.length,100)&&
    Array.isArray(flow.links)&&flow.links.length<=500,'流程格式无效，最多支持 100 个控制节点和 500 条控制连线');
  const ids=new Map(tasks.map(t=>[t.id,'task'])), agents=new Set(agentIds);
  for(const n of flow.nodes) {
    requireThat(record(n)&&identifier(n.id)&&!ids.has(n.id)&&typeof n.name==='string'&&n.name.trim()&&n.name.length<=100,'节点 ID 重复或名称无效');
    ids.set(n.id,n.type);
    const base=['id','name','type'];
    if(n.type==='delay')requireThat(exact(n,base.concat('steps'))&&integer(n.steps),'「'+n.name+'」的延时应在 1 至 10000 步之间');
    else if(n.type==='join')requireThat(exact(n,base.concat('match'))&&mode(n.match),'「'+n.name+'」需要选择合流方式');
    else {
      const wait=n.type==='wait';
      requireThat((wait||n.type==='branch')&&exact(n,base.concat('match','conditions',...(wait?['timeout']:[])))&&
        mode(n.match)&&Array.isArray(n.conditions)&&integer(n.conditions.length,16)&&(!wait||integer(n.timeout)),
        '「'+n.name+'」需要 1 至 16 个条件，等待超时应在 1 至 10000 步之间');
      requireThat(n.conditions.every(c=>condition(c,agents,size)),'请检查「'+n.name+'」引用的设备、区域和条件值');
    }
  }
  const pairs=new Set();
  for(const l of flow.links) {
    requireThat(exact(l,['from','to','port'])&&ids.has(l.from)&&ids.has(l.to),'连线指向不存在的节点');
    const type=ids.get(l.from), key=l.from+'>'+l.to;
    requireThat(type!=='task'||ids.get(l.to)!=='task','任务之间请使用前置依赖');
    requireThat(!pairs.has(key),'两个节点之间只能连接一次');
    pairs.add(key);
    requireThat(['wait','branch'].includes(type)?['yes','no'].includes(l.port):l.port==='out','连线的出口无效');
  }
  const g=graph(tasks,flow);
  for(const n of flow.nodes) {
    requireThat(g.outgoing.get(n.id).length,'请为「'+n.name+'」连接后续节点');
    if(n.type==='join')requireThat(g.incoming.get(n.id).length>=2,'「'+n.name+'」至少需要两个输入');
  }
}
function read(c,world) {
  const a=world.agents.find(a=>a.id===c.agentId);
  switch(c.kind) {
    case 'device':return a.disabled?'disabled':a.status==='idle'?'idle':'busy';
    case 'near':return Math.sqrt((a.x-c.x)**2+(a.y-c.z)**2);
    case 'battery':return a.battery;
    case 'tick':return world.tick;
    case 'completed':return world.tasks.filter(t=>t.status==='done').length;
    case 'available':return world.agents.filter(a=>!a.disabled&&a.status==='idle'&&a.battery>5).length;
    case 'disabled':return world.agents.filter(a=>a.disabled).length;
  }
}
function matches(c,value) {
  if(c.kind==='device')return c.state==='online'?value!=='disabled':value===c.state;
  if(c.kind==='near')return value<=c.radius;
  return compare(value,c.op,c.value);
}
function initial(){return {nodes:{},skipped:[]}}
function skipped(s,id){return s.taskFlowState?.skipped.includes(id)??false}
function enabled(s,id) {
  if(!s.taskFlow)return true;
  return !skipped(s,id)&&s.taskFlow.links.every(l=>l.to!==id||s.taskFlowState.nodes[l.from]?.outcome===l.port);
}
// A token is accepted (+1), permanently absent (-1), or undecided (0).
// Latch each result exactly once, even if battery or location changes later.
function signal(s,inputs,any) {
  if(!inputs.length)return 1;
  const values=inputs.map(l=>{
    const result=s.taskFlowState.nodes[l.from]?.outcome;
    if(result)return result===l.port?1:-1;
    if(skipped(s,l.from))return -1;
    return s.tasks.some(t=>t.id===l.from&&t.status==='done')?1:0;
  });
  return any?Math.max(...values):Math.min(...values);
}
function advance(s) {
  const flow=s.taskFlow;if(!flow)return;
  const {incoming,order}=graph(s.tasks,flow), state=s.taskFlowState;
  const controls=new Map(flow.nodes.map(n=>[n.id,n]));
  for(const id of order) {
    const n=controls.get(id), prev=own(state.nodes,id)?state.nodes[id]:undefined;
    if(prev?.outcome||skipped(s,id))continue;
    const input=signal(s,incoming.get(id),n?.type==='join'&&n.match==='any');
    if(input===0)continue;
    if(!n){if(input<0)state.skipped.push(id);continue}
    const step=prev||{since:s.tick};
    state.nodes[id]=step;
    const elapsed=s.tick-step.since;
    if(input<0)step.outcome='skipped';
    else if(n.type==='join')step.outcome='out';
    else if(n.type==='delay'){if(elapsed>=n.steps)step.outcome='out'}
    else {
      step.readings=n.conditions.map(c=>read(c,s));
      step.checks=n.conditions.map((c,i)=>matches(c,step.readings[i]));
      if(n.match==='all'?step.checks.every(Boolean):step.checks.some(Boolean))step.outcome='yes';
      else if(n.type==='branch'||elapsed>=n.timeout)step.outcome='no';
    }
    if(step.outcome)step.at=s.tick;
  }
}
// A predecessor may have finished during this tick, after the dispatch phase.
function waiting(s) {
  return !!s.taskFlow?.nodes.some(n=>!s.taskFlowState.nodes[n.id]?.outcome &&
    signal(s,s.taskFlow.links.filter(l=>l.to===n.id),n.type==='join'&&n.match==='any')!==0);
}
// Archives can start partway through a run. Validate the shape of every
// recorded result, and forbid changing a decision already made in a prior frame.
function validState(s,prior) {
  const state=s.taskFlowState;
  if(!s.taskFlow)return state===undefined;
  if(!exact(state,['nodes','skipped'])||!record(state.nodes)||!Array.isArray(state.skipped)||
     new Set(state.skipped).size!==state.skipped.length||state.skipped.length>s.tasks.length)return false;
  const tasks=new Map(s.tasks.map(t=>[t.id,t])), controls=new Map(s.taskFlow.nodes.map(n=>[n.id,n]));
  for(const id of state.skipped){
    const t=tasks.get(id);
    if(!t||t.status!=='pending'||t.assignee!=null||t.assignmentId!==undefined)return false;
  }
  for(const [id,step] of Object.entries(state.nodes)){
    const n=controls.get(id);
    if(!n||!record(step)||!integer(step.since,s.tick))return false;
    const split=n.type==='branch'||n.type==='wait', keys=['since'];
    const outcome=step.outcome;
    if(outcome!==undefined){
      if(!integer(step.at,s.tick)||step.at<step.since)return false;
      if(outcome!=='skipped'&&(split?!['yes','no'].includes(outcome):outcome!=='out'))return false;
      keys.push('outcome','at');
    }else if(n.type!=='wait'&&n.type!=='delay')return false;
    if(outcome!=='skipped'){
      const elapsed=(step.at??s.tick)-step.since;
      if(split){
        keys.push('checks','readings');
        if(!Array.isArray(step.readings)||step.readings.length!==n.conditions.length||
           n.conditions.some((c,i)=>c.kind==='device'?!['idle','busy','disabled'].includes(step.readings[i]):!Number.isFinite(step.readings[i])))return false;
        if(!Array.isArray(step.checks)||step.checks.length!==n.conditions.length||step.checks.some((x,i)=>x!==matches(n.conditions[i],step.readings[i])))return false;
        const yes=n.match==='all'?step.checks.every(Boolean):step.checks.some(Boolean);
        if(yes!==(outcome==='yes')||n.type==='branch'&&elapsed!==0||n.type==='wait'&&
          (elapsed>n.timeout||outcome==='no'&&elapsed!==n.timeout||!outcome&&elapsed>=n.timeout))return false;
      }else if(n.type==='delay'?(outcome?elapsed!==n.steps:elapsed>=n.steps):elapsed!==0)return false;
    }
    if(!exact(step,keys))return false;
  }
  if(prior){
    if(prior.skipped.some(id=>!state.skipped.includes(id)))return false;
    for(const [id,before] of Object.entries(prior.nodes)){
      const after=state.nodes[id];
      if(after?.since!==before.since||before.outcome&&(before.outcome!==after.outcome||before.at!==after.at||
         JSON.stringify(before.readings)!==JSON.stringify(after.readings)))return false;
    }
  }
  return s.tasks.every(t=>!controls.has(t.id)&&(t.status==='pending'||enabled(s,t.id))) &&
    (!s.done||s.failed||s.tasks.every(t=>t.status==='done'||skipped(s,t.id)));
}
const api={validate,graph,edges,initial,enabled,skipped,advance,waiting,validState};
if(typeof module!=='undefined')module.exports=api;else root.SandboxTaskFlow=api;
})(typeof globalThis!=='undefined'?globalThis:this);
