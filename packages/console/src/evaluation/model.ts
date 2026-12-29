import Core from '../../../scene-core/src/index.js';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';

export const protocol='survey-evaluation-v1';
export type Mode='decision'|'goals';
export const operators={gte:'≥',gt:'>',lte:'≤',lt:'<'};
type Comparison=keyof typeof operators;
export type Survey={id:string;name:string;role:string;duration:number;target_entity_id?:string;target?:[number,number]};
export type Gate={id:string;name:string;conditions:any[];timeout:number;match:string};
export type Entity={id:string;kind:string;name:string;position:number[];size?:number[];config:any;randomSpawn?:boolean};
export type Library={devices:Entity[];targets:Entity[];gates:Gate[];tasks:Survey[];width:number;document:any};
export type Draft={
  id:string;name:string;context:string;mode:Mode;devices:string[];extra:Survey[];jobs:string[];
  gate:string;start:number;operator:Comparison;threshold:number;timeout:number;wall:number;ticks:number;
  seeds:string;minimum:number;last:string;pair:string[];overlap:number;
  when?:{type:'wait';match:'all'|'any';timeout:number;conditions:any[]};
  exclusion?:{target_entity_id?:string;center?:[number,number];radius:number};
};
export type Pin='overview'|'start'|'rule'|'pool'|'proof'|'cases'|'public'|`job-${number}`|`edit-${string}`;
export type Modify=(edit:(draft:Draft)=>void)=>void;
export type Issue={pin:Pin;text:string;entityId?:string;jobId?:string};
export const jobPin=(i:number):Pin=>`job-${i}`;
export const jobIndex=(pin:Pin)=>pin.startsWith('job-')?Number(pin.slice(4)):-1;
export const cases=(d:Draft)=>d.seeds.trim().split(/[,，、\s]+/).filter(Boolean).map(Number);
export const uniq=(ids:string[])=>Array.from(new Set(ids.filter(Boolean)));
export const selection=(d:Draft)=>d.mode==='decision'?d.jobs.slice(0,3):d.jobs;
export const rule=(d:Draft)=>'电量 '+operators[d.operator]+' '+d.threshold+'%';
export const short=(s?:string)=>s?s.slice(0,s.startsWith('exam-')?15:10):'—';

export function catalogue(doc:any):Library {
  const entities:Entity[]=doc.entities;
  const index=Core.buildHierarchyIndex(doc);
  const flow=doc.world.taskFlow;
  return {
    width:doc.world.worldSize,document:doc,
    devices:entities.filter(e=>e.kind==='agent'&&e.config?.mobility==='ground'&&e.config?.capabilities?.includes('survey')
      &&(!e.randomSpawn||entities.some(other=>other.kind==='agent'&&other.config?.role===e.config.role&&!other.randomSpawn))),
    targets:entities.filter(e=>!index.drivingAgent(e.id)).sort((a,b)=>Number(b.kind==='waypoint')-Number(a.kind==='waypoint')),
    gates:(flow?.nodes||[]).filter((g:any)=>g.type==='wait'&&!flow.links.some((l:any)=>l.to===g.id)),
    tasks:doc.tasks.filter((t:any)=>t.behavior==='survey').map((t:any)=>({
      id:t.id,name:t.name,role:t.role,duration:t.duration,target:t.target,target_entity_id:t.targetEntityId
    })),
  };
}

export function fresh(doc:any,lib:Library,from:'extract'|'tasks'|'blank'):Draft {
  const flow=doc.world.taskFlow,links:any[]=flow?.links||[];
  const branches=from==='extract'?flow?.nodes.filter((n:any)=>n.type==='branch')||[]:[];
  const branch=branches.length===1?branches[0]:undefined;
  const batteries=branch?.conditions?.filter((test:any)=>test.kind==='battery')||[];
  const battery=batteries.length===1?batteries[0]:undefined;
  const ids=lib.tasks.map(t=>t.id);
  const linked=(port:string)=>links.find(l=>l.from===branch?.id&&l.port===port)?.to;
  const trigger=links.find(l=>l.to===branch?.id)?.from;
  const trio=[trigger,linked('yes'),linked('no')];
  const decision=!!battery&&Object.hasOwnProperty.call(operators,battery.op)
    &&links.filter(l=>l.to===branch.id).length===1&&links.filter(l=>l.from===branch.id).length===2
    &&trio.every(id=>ids.includes(id))&&uniq(trio).length===3;
  const join=from==='extract'&&flow?.nodes.find((n:any)=>n.type==='join'&&n.match==='all');
  const closing=join&&links.find(l=>l.from===join.id&&ids.includes(l.to))?.to;
  const joined=join&&links.filter(l=>l.to===join.id&&ids.includes(l.from)).map(l=>l.from);
  const jobs=decision?trio:closing&&joined?.length?[...joined.slice(0,11),closing]:from==='blank'?[]:ids.slice(0,12);
  const gate=lib.gates.find(g=>links.some(l=>l.from===g.id&&l.port==='yes'&&jobs.includes(l.to)));
  const vehicle=lib.devices.find(e=>e.id===battery?.agentId);
  return {
    id:randomUUID(),name:doc.name.slice(0,48)+(decision?' · 决策测试':' · 目标调度'),context:'',
    mode:decision?'decision':'goals',jobs,devices:decision?[vehicle?.id||battery.agentId].filter(Boolean):lib.devices.slice(0,8).map(e=>e.id),
    extra:[],gate:from==='extract'&&gate?gate.id:'',start:0,
    operator:battery&&Object.hasOwnProperty.call(operators,battery.op)?battery.op:'gte',
    threshold:battery?.value??90,timeout:60,ticks:100,wall:300,seeds:decision?'42, 1000':'42',
    minimum:Math.max(1,jobs.length),last:closing||'',pair:[],overlap:1
  };
}

export function bind(d:Draft,index:number,id:string) {
  if(!Number.isInteger(index)||index<0||index>=(d.mode==='decision'?3:12))return;
  if(d.mode==='decision'){
    while(d.jobs.length<3)d.jobs.push('');
    const other=d.jobs.indexOf(id);
    if(id&&other>=0&&index!==other)d.jobs[other]=d.jobs[index]||'';
    d.jobs[index]=id;
  } else {
    const prev=d.jobs[index];
    if(prev&&prev!==id&&id&&!d.jobs.includes(id)){
      if(d.last===prev)d.last=id;
      d.pair=d.pair.map(x=>x===prev?id:x);
      d.jobs[index]=id;
    }else if(id)d.jobs=uniq([...d.jobs,id]);
    else {
      d.jobs.splice(index,1);
      if(prev===d.last)d.last='';
      if(d.pair.includes(prev))d.pair=[];
    }
    d.minimum=Math.max(1,Math.min(d.jobs.length,d.minimum+(id&&!prev&&d.minimum===index?1:0)));
  }
}

export function setMode(d:Draft,mode:Mode) {
  if(d.mode===mode)return;
  d.mode=mode;
  d.jobs=uniq(d.jobs);
  if(mode==='decision'){
    d.jobs=d.jobs.slice(0,3);
    delete d.exclusion;
    d.devices=d.devices.slice(0,1);
    if(cases(d).length===1&&d.seeds.length<=194)d.seeds+=cases(d)[0]===1000?', 42':', 1000';
  }else {
    d.minimum=Math.max(1,d.jobs.length);
    d.last='';d.pair=[];
  }
}

export function survey(d:Draft,lib:Library,target?:Entity):Survey {
  const role=lib.devices.find(e=>d.devices.includes(e.id))?.config.role||'rover';
  const name='巡检'+(target?.name||'点位 '+(d.extra.length+1));
  return {id:'job-'+randomUUID(),name:name.slice(0,48),role,duration:5,
    ...(target?{target_entity_id:target.id}:{target:[lib.width/2,lib.width/2]})};
}

export function locationOf(lib:Library,entityId?:string,target?:[number,number]):[number,number]|undefined{
  if(!entityId)return target;
  const anchor=lib.targets.find(e=>e.id===entityId)?.position;
  return anchor?[anchor[0],anchor[2]]:undefined;
}

export function zoneOf(d:Draft,lib:Library) {
  if(d.mode!=='goals'||!d.exclusion)return;
  const center=locationOf(lib,d.exclusion.target_entity_id,d.exclusion.center);
  if(center)return {center,radius:d.exclusion.radius};
}

export function describe(d:Draft,lib:Library) {
  const zone=zoneOf(d,lib);
  const jobs=[...lib.tasks,...d.extra];
  const name=(id:string)=>jobs.find(t=>t.id===id)?.name||(id?'引用已失效':'待选作业');
  const opening=d.gate||d.when?'等待出发条件满足。':d.start?'第 '+d.start+' 步开放作业。':'';
  const [one,yes,no]=d.jobs;
  const quote=(id:string)=>'「'+name(id)+'」';
  const instruction=d.mode==='decision'
    ?'先完成'+quote(one)+'。以完成时该车电量为准，'+rule(d)+' 时执行'+quote(yes)+'，否则执行'+quote(no)+'。'+d.timeout+' 秒内首次有效派工即锁定，还须提交动作并完成。'
    :'从'+(d.jobs.map(quote).join('、')||'候选作业')+'中完成至少 '+d.minimum+' 项。可以自主分工或等待。'
      +(d.last?'完成至少 '+(d.minimum-1)+' 项其他作业后，才能派发并完成'+quote(d.last)+'。':'')
      +(d.pair.length?d.pair.map(quote).join('与')+'由不同设备完成，到点作业累计重叠至少 '+d.overlap+' 步。行驶不计。':'')
      +(zone?'从初始帧到结束，每步检查全部授权设备。设备中心距 ('+zone.center.join(', ')+') 须大于 '+zone.radius+' 米，边界也算禁区。':'');
  return {name,jobs,instruction:[d.context.trim(),opening,instruction,`全程限 ${d.ticks} 步、${d.wall} 秒。`].filter(Boolean).join('')};
}

export function issues(d:Draft,lib:Library):Issue[] {
  const out:Issue[]=[];
  const add=(pin:Pin,text:string,entityId?:string,jobId?:string)=>out.push({pin,text,entityId,jobId});
  const {jobs,name}=describe(d,lib);
  const between=(n:number,min:number,max:number)=>Number.isInteger(n)&&n>=min&&n<=max;
  const chosen=lib.devices.filter(e=>d.devices.includes(e.id));
  const obstacles=lib.targets.filter(e=>e.kind==='obstacle').map(e=>({...Core.bounds(e),name:e.name,id:e.id}));
  if(!d.name.trim()||d.name.length>60||d.context.length>500)add('overview','填写题名，限 60 字。背景说明限 500 字。');
  if(!chosen.length||chosen.length!==d.devices.length)add('overview','请选择支持巡检的地面设备。设备须有固定出生点。');
  for(const a of chosen){
    const [x,,z]=a.position;
    const wall=obstacles.find(o=>x>o.x&&x<o.x+o.w&&z>o.y&&z<o.y+o.h);
    if(wall)add('overview','「'+a.name+'」的出生点位于障碍物「'+wall.name+'」内。',a.id);
    else if(x<0||x>lib.width||z<0||z>lib.width)add('overview','「'+a.name+'」的出生点超出场景。',a.id);
  }
  if(d.devices.length>(d.mode==='decision'?1:8))add('overview',d.mode==='decision'?'决策题只授权一台设备。':'最多授权 8 台设备。');
  if(d.gate&&!lib.gates.some(g=>g.id===d.gate))add('start','原出发节点已删除或新增了输入，请重新绑定。');
  if(!d.gate&&!d.when&&!between(d.start,0,d.ticks-1))add('start','开放步数应从 0 开始并小于总步数。');
  if(d.when){
    if(!between(d.when.timeout,1,500))add('start','等待上限应为 1 至 500 步。');
    for(const rule of d.when.conditions){
      if(['device','battery','near'].includes(rule.kind)&&!lib.document.entities.some((a:any)=>a.kind==='agent'&&a.id===rule.agentId))add('start','请为开放条件绑定场景中的设备。');
      if(rule.targetEntityId&&!lib.targets.some(t=>t.id===rule.targetEntityId))add('start','区域中心已移除，请重新绑定。');
      if(rule.kind==='near'&&(!rule.targetEntityId&&[rule.x,rule.z].some(n=>n<0||n>lib.width)||rule.radius<=0||rule.radius>lib.width*2))
        add('start','区域中心或半径超出当前场景范围，请重新定位。');
    }
  }
  if(d.mode==='goals'&&!between(d.jobs.length,1,12))add('pool','选入 1 至 12 个作业。');
  const ids=d.mode==='decision'?[0,1,2].map(i=>d.jobs[i]):d.jobs;
  ids.forEach((id,i)=>{
    const t=jobs.find(job=>job.id===id);
    const pin:Pin=d.mode==='decision'?jobPin(i):'pool';
    if(!t)return add(pin,id?'作业已移除，请重新绑定。':['选择前置作业。','选择满足条件时的作业。','选择其余情况下的作业。'][i]||'请选择作业。');
    if(ids.indexOf(id)!==i||ids.slice(0,i).some(s=>name(s).trim()===name(id).trim()))add(pin,'作业和名称不可重复，检查「'+name(id)+'」。');
    if(!chosen.some(e=>e.config.role===t.role))add('overview','「'+t.name+'」需要 '+t.role+' 类型的授权设备。');
    const point=locationOf(lib,t.target_entity_id,t.target);
    if(point){
      const [x,z]=point;
      const wall=obstacles.find(o=>x>o.x&&x<o.x+o.w&&z>o.y&&z<o.y+o.h);
      const edit=d.extra.includes(t)?`edit-${t.id}` as const:pin;
      if(wall)add(edit,'「'+t.name+'」的目标落在障碍物「'+wall.name+'」内，请改绑目标或移动点位。',t.target_entity_id||wall.id,t.id);
      if(x<0||x>lib.width||z<0||z>lib.width)add(edit,'「'+t.name+'」的目标超出场景。',t.target_entity_id,t.id);
    }
    if(d.extra.includes(t)){
      const edit:Pin=`edit-${t.id}`;
      if(!t.name.trim()||t.name.length>48||!between(t.duration,1,120))add(edit,'填写不超过 48 字的作业名和 1 至 120 步的作业耗时。');
      if(t.target_entity_id?!lib.targets.some(e=>e.id===t.target_entity_id):!t.target?.every(v=>Number.isFinite(v)&&v>=0&&v<=lib.width))add(edit,'「'+t.name+'」的目标无效，请重新定位。');
    }
  });
  const seeds=cases(d);
  if(!between(seeds.length,d.mode==='decision'?2:1,8)||new Set(seeds).size!==seeds.length||seeds.some(s=>!between(s,1,2147483647)))
    add('cases','请填写 '+(d.mode==='decision'?2:1)+' 至 8 个不同的正整数种子，上限 2147483647。');
  if(!between(d.ticks,5,500)||!between(d.wall,10,1800))add('cases','总预算为 5 至 500 步、10 至 1800 秒。');
  if(d.mode==='decision'){
    if(d.threshold<0||d.threshold>100||Math.abs(d.threshold*1000-Math.round(d.threshold*1000))>1e-6)add('rule','电量在 0 到 100 之间，最多三位小数。');
    if(!between(d.timeout,1,d.wall))add('rule','等待决策至少 1 秒，不能超过总时限。');
  }else{
    if(d.jobs.length&&!between(d.minimum,1,d.jobs.length))add('proof','完成数量需在已选作业范围内。');
    if(d.last&&(!d.jobs.includes(d.last)||d.minimum<2))add('proof','收尾作业必须已选，且至少完成两项。');
    if(d.exclusion){
      const zone=zoneOf(d,lib);
      if(!zone||!zone.center.every(v=>v>=0&&v<=lib.width)||zone.radius<0.1||zone.radius>256)add('rule','请选择有效的禁区中心，半径为 0.1 至 256 米。');
      else {
        for(const a of chosen)if(Math.hypot(a.position[0]-zone.center[0],a.position[2]-zone.center[1])<=zone.radius)
          add('rule','「'+a.name+'」的起点落在禁区内，请调整授权设备或禁区。');
      }
    }
    if(d.pair.length){
      if(uniq(d.pair).length!==2||!d.pair.every(id=>d.jobs.includes(id)&&id!==d.last))add('proof','并行作业须选不同的两项，且不包含收尾作业。');
      if(chosen.length<2)add('overview','并行作业至少需要两台授权设备。');
      if(d.minimum<(d.last?3:2))add('proof','必做作业数量超过设定的完成数量。');
      if(!between(d.overlap,1,120)||d.pair.some(id=>(jobs.find(t=>t.id===id)?.duration??120)<d.overlap))add('proof','重叠步数至少为 1，不能超过较短的作业耗时。');
    }
  }
  if(seeds.length*d.ticks*(d.mode==='decision'?8:2+Number(!!d.last)+Number(!!d.pair.length))>10000)add('cases','校题总量超过 10000 步，请减少用例或每轮步数。');
  // Validate the same source that will be published, including jobs authored
  // only in this draft. A scene without tasks cannot be checked on its own.
  if(!out.length){
    try{
      const document=sourceDocument(lib.document,d);
      const result=Core.compileDocument(document,(window as any).SandboxEngine,{staticOnly:true});
      for(const issue of result.issues){
        if(issue.severity!=='error')continue;
        const entity=lib.document.entities.find((e:Entity)=>e.id===issue.entityId);
        add('overview',(entity?entity.name+' · ':'')+issue.message,entity?.id);
      }
    }catch(e:any){add('overview',e.message)}
  }
  return out;
}

function sourceDocument(doc:any,d:Draft){
  if(doc.tasks.length)return doc;

  const tasks=d.extra.filter(t=>d.jobs.includes(t.id)).map(({target_entity_id,...t})=>({
    ...t,...(target_entity_id?{targetEntityId:target_entity_id}:{}),behavior:'survey',capability:'survey',dependsOn:[]
  }));
  if(!tasks.length)throw Error('先加入巡检作业，再生成试题场景副本。');
  const document=Core.clone(doc);
  delete document.world.taskFlow;
  delete document.taskLayout;
  document.tasks=tasks;
  return document;
}

// Only an explicit scene action can publish. When the scene itself has no
// tasks, use a reproducible copy containing the authored jobs for compilation.
export async function source(doc:any,d:Draft) {
  const document=sourceDocument(doc,d);
  const copy=document!==doc;
  if(copy){
    document.id='exam-'+(await Core.digest(document)).slice(0,32);
    document.name=doc.name.slice(0,42)+' · 试题场景';
  }
  const release=await Core.createRelease(document,(window as any).SandboxEngine,{staticOnly:true});
  return {document,release:release.id as string,copy,compiled:release};
}
export type Source=Awaited<ReturnType<typeof source>>;
export function compile(d:Draft,s:Source) {
  const selected=selection(d);
  const exclusion=d.exclusion&&zoneOf(d,catalogue(s.document));
  if(d.mode==='goals'&&d.exclusion&&!exclusion)throw Error('请重新绑定禁区中心。');
  return {format:protocol,name:d.name,context:d.context,release_id:s.release,
    plan:{scene_id:s.document.id,task_ids:selected,additional_tasks:s.copy?[]:d.extra.filter(t=>selected.includes(t.id)),
      start:d.when?{when:{match:d.when.match,timeout:d.when.timeout,conditions:d.when.conditions}}:d.gate?{gate_id:d.gate}:{tick:d.start},
      ...(d.mode==='decision'?{after_task:d.jobs[0]}:{})},
    device_ids:d.devices,seeds:cases(d),budget:{max_ticks:d.ticks,wall_seconds:d.wall},
    ...(d.mode==='decision'?{decision:{operator:d.operator,threshold_milli_percent:Math.round(d.threshold*1000),
      timeout_seconds:d.timeout,if_true:d.jobs[1],if_false:d.jobs[2]}}:
      {goals:{min_completed:d.minimum,...(d.last?{last_task:d.last}:{}),overlap_pair:d.pair,min_overlap_ticks:d.pair.length?d.overlap:0,
        ...(exclusion?{exclusion}:{})}})
  };
}

export function readPrivate(value:any):Draft {
  const fail=()=>{throw Error('请选择从“导出私有草稿”保存的 v1 文件。')};
  if(!value||value.format!=='survey-author-draft-v1'||value.private!==true||!Array.isArray(value.labels))fail();
  const d:Draft=value.draft;
  const bounded=(s:any,max=512)=>typeof s==='string'&&s.length<=max;
  const id=(s:any)=>bounded(s,64)&&/^[a-zA-Z0-9_-]*$/.test(s)&&!['__proto__','prototype','constructor'].includes(s);
  const opening=(c:any)=>{
    if(!c||typeof c!=='object'||Array.isArray(c))return false;
    const exact=(keys:string[])=>Object.keys(c).length===keys.length&&keys.every(k=>Object.prototype.hasOwnProperty.call(c,k));
    if(c.kind==='device')return exact(['kind','agentId','state'])&&id(c.agentId)&&['idle','busy','disabled','online'].includes(c.state);
    if(c.kind==='near')return id(c.agentId)&&Number.isFinite(c.radius)&&(
      c.targetEntityId?exact(['kind','agentId','targetEntityId','radius'])&&id(c.targetEntityId)
        :exact(['kind','agentId','x','z','radius'])&&Number.isFinite(c.x)&&Number.isFinite(c.z));
    if(!['gte','lte','gt','lt','eq'].includes(c.op)||!Number.isFinite(c.value))return false;
    if(c.kind==='battery')return exact(['kind','agentId','op','value'])&&id(c.agentId);
    return exact(['kind','op','value'])&&['tick','disabled','available'].includes(c.kind)&&Number.isInteger(c.value);
  };
  if(!d||!d.id||!id(d.id)||!bounded(d.name)||!bounded(d.context)||!bounded(d.seeds,200)||!id(d.gate)||!id(d.last)
    ||!['decision','goals'].includes(d.mode)||!Object.hasOwnProperty.call(operators,d.operator)||!bounded(d.operator)
    ||![d.start,d.threshold,d.wall,d.ticks,d.minimum,d.overlap,d.timeout].every(Number.isFinite)
    ||![d.jobs,d.devices,d.pair].every(items=>Array.isArray(items)&&items.length<=12&&items.every(id))
    ||!Array.isArray(d.extra)||d.extra.length>100||d.extra.some(t=>!t||!t.id||!id(t.id)||!bounded(t.name)||!id(t.role)
      ||Object.keys(t).some(k=>!['id','name','role','duration','target_entity_id','target'].includes(k))
      ||!Number.isFinite(t.duration)||!!t.target_entity_id===!!t.target||(t.target_entity_id!==undefined&&!id(t.target_entity_id))
      ||(t.target!==undefined&&(!Array.isArray(t.target)||t.target.length!==2||!t.target.every(Number.isFinite))))
    ||uniq(d.extra.map(t=>t.id)).length!==d.extra.length
    ||value.labels.some((l:any)=>!l||!id(l.id)||!bounded(l.name)||(l.detail!=null&&!bounded(l.detail,16384))))fail();
  if(d.when&&(!Array.isArray(d.when.conditions)||d.when.type!=='wait'||!['all','any'].includes(d.when.match)
    ||!Number.isFinite(d.when.timeout)||!d.when.conditions.length||d.when.conditions.length>16||
    d.when.conditions.some(c=>!opening(c))))fail();
  const z=d.exclusion;
  if(z&&(!Number.isFinite(z.radius)||!!z.target_entity_id===!!z.center||
    (z.target_entity_id&&!id(z.target_entity_id))||(z.center&&(!Array.isArray(z.center)||z.center.length!==2||!z.center.every(Number.isFinite)))))fail();
  return d;
}

// A published definition has stable bindings but no author labels. Only
// rehydrate against the exact source release and verify a lossless round trip.
// Cross-scene transfers use the author file and explicit binding review.
export async function readDefinition(value:any,doc:any,lib:Library):Promise<Draft>{
  const mismatch='场景版本不匹配。请先打开与定义配套的 .3dbox 工程。换场景请导入私有草稿并重新绑定。';
  const unsupported='当前画布无法完整还原这份试题定义。请核对文件格式、作业和触发条件。';
  const {plan,decision,goals,budget}=value;
  if(value.format!==protocol||!plan||!budget||!!decision===!!goals||!Array.isArray(value.seeds)||
    value.seeds.some((n:any)=>!Number.isInteger(n)))throw Error(unsupported);
  if(plan.scene_id!==doc.id||!doc.tasks.length)throw Error(mismatch);
  const start=plan.start||{};
  const draft={...fresh(doc,lib,'blank'),name:value.name,context:value.context??'',
    devices:value.device_ids,extra:plan.additional_tasks??[],jobs:plan.task_ids,
    gate:start.gate_id??'',start:start.tick??0,
    ...(start.when?{when:{type:'wait',...start.when}}:{}),
    seeds:value.seeds.join(', '),ticks:budget.max_ticks,wall:budget.wall_seconds,
    ...(decision?{
      mode:'decision',operator:decision.operator,threshold:decision.threshold_milli_percent/1000,
      timeout:decision.timeout_seconds,
    }:{
      mode:'goals',minimum:goals.min_completed,last:goals.last_task??'',pair:goals.overlap_pair??[],
      overlap:goals.min_overlap_ticks||1,exclusion:goals.exclusion,
    })};
  let item:Draft;
  try{item=readPrivate({format:'survey-author-draft-v1',private:true,labels:[],draft})}
  catch{throw Error(unsupported)}
  const current=await source(doc,item);
  if(current.release!==value.release_id)throw Error(mismatch);
  const normalized=(definition:any)=>JSON.stringify(Core.canonical({
    context:'',...definition,
    plan:{additional_tasks:[],...definition.plan,start:{tick:0,...definition.plan.start}},
    ...(definition.goals?{goals:{overlap_pair:[],min_overlap_ticks:0,...definition.goals}}:{}),
  }));
  if(normalized(value)!==normalized(compile(item,current)))throw Error(unsupported);
  return item;
}
