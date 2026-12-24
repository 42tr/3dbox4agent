import Core from '../../../scene-core/src/index.js';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {freePosition} from './object-layout';

export type Kind='task'|'branch'|'wait'|'delay'|'join';
export type Port='out'|'yes'|'no';
export type Point={x:number;y:number};
export type Wire={from:string;port:Port;to:string};
export type Pin=Omit<Wire,'to'>;
export type Block={id:string;name:string;type:Kind;data:any};
export type Positions=Record<string,Point>;
export type Change=(update:(draft:any)=>void)=>boolean;
export type Condition='battery'|'tick'|'completed'|'near'|'device'|'available'|'disabled';
export const kinds:Record<Kind,string>={task:'作业任务',branch:'条件分支',wait:'等待条件',delay:'延时',join:'合流'};
export const rules:Record<Condition,string>={tick:'仿真步数',battery:'设备电量',near:'进入指定区域',device:'设备状态',completed:'已完成任务数',available:'可用设备数',disabled:'故障设备数'};
export const operators:Record<string,string>={gte:'≥',lte:'≤',gt:'>',lt:'<',eq:'='};
export const devices:Record<string,string>={idle:'空闲',busy:'忙碌',disabled:'故障或停用',online:'未停用'};
export const behaviors:Record<string,string>={survey:'巡检',detect:'探测异常',confirm:'确认异常',deliver:'配送备件',repair:'维修',verify:'维修复核',sample:'采样',deploy:'部署中继',build:'建造'};
const hints:Record<string,string>={
  survey:'前往指定位置并停留作业。适合巡查、盘点和到点检查。',
  detect:'完成后将设施故障标记为疑似异常。',
  confirm:'完成后确认设施故障，维修任务还需要备件到位。',
  deliver:'先到仓储点或备件掉落处取件，再运到作业目标。需要可用备件。',
  repair:'需要先确认异常，并把备件送到现场。可将两项任务都连到这里。',
  verify:'仅用于已维修的设施。普通到点检查请选择“巡检”。',
  sample:'采集样本，需要有采样能力和可用采样空间的设备。',
  deploy:'需要可部署的中继设备。部署后设备会留在目标位置。',
  build:'需要选择已配置的建设点，并满足建设所需的资源条件。'
};
export function behaviorHint(id:string){return Object.prototype.hasOwnProperty.call(hints,id)?hints[id]:''}
export const W=198,H=118,GAP=76;
const uid=(prefix:string)=>prefix+'-'+randomUUID();
function uniqueName(d:any,name:string){
  const used=new Set(blocks(d).map(v=>v.name));
  if(!used.has(name))return name;
  let i=2;while(used.has(name+' '+i))i++;
  return name+' '+i;
}
const logic=()=> (window as any).SandboxTaskFlow;
export function blocks(d:any):Block[]{
  return [...d.tasks.map((t:any)=>({type:'task',id:t.id,name:t.name,data:t})),...(d.world.taskFlow?.nodes??[]).map((n:any)=>({id:n.id,name:n.name,type:n.type,data:n}))];
}
export function wires(d:any):Wire[]{return logic().edges(d.tasks,d.world.taskFlow)}
export function split(type:Kind){return type==='branch'||type==='wait'}
export function portName(type:Kind,port:Port){
  if(port==='out')return type==='task'?'完成':'输出';
  if(type==='wait')return port==='yes'?'满足':'超时';
  return port==='yes'?'是':'否';
}
export const portY=(port:Port)=>H/2+(port==='yes'?-24:port==='no'?24:0);
export const pinPosition=(p:Point,port:Port)=>({x:p.x+W,y:p.y+portY(port)});
export const wireKey=(edge:Wire)=>edge.from+':'+edge.port+':'+edge.to;
export function bezier(a:Point,b:Point){
  const dx=Math.max(44,Math.min(240,Math.abs(b.x-a.x)*.5));
  if(b.x<a.x&&Math.abs(a.y-b.y)<H){
    const middle=(a.x+b.x)/2,top=Math.min(a.y,b.y)-H;
    return 'M'+a.x+','+a.y+' C'+(a.x+dx)+','+a.y+' '+(a.x+dx)+','+top+' '+middle+','+top+
      ' S'+(b.x-dx)+','+b.y+' '+b.x+','+b.y;
  }
  return 'M'+a.x+','+a.y+' C'+(a.x+dx)+','+a.y+' '+(b.x-dx)+','+b.y+' '+b.x+','+b.y;
}
export function layout(d:any,reset=false):Positions{
  const vertices=blocks(d);
  const positions:Positions={}, levels=new Map<string,number>(), rows:string[][]=[];
  try{
    const g=logic().graph(d.tasks,d.world.taskFlow);
    for(const id of g.order){
      const parents:Wire[]=g.incoming.get(id);
      const level=Math.max(0,...parents.map(p=>(levels.get(p.from)??0)+1));
      levels.set(id,level);
      (rows[level]??=[]).push(id);
    }
    // Keep "yes" above "no" and parallel lanes in parent order.
    for(let level=1;level<rows.length;level++){
      const rank=(id:string)=>Math.min(...g.incoming.get(id).map((l:Wire)=>rows[level-1].indexOf(l.from)*3+['yes','out','no'].indexOf(l.port)));
      rows[level].sort((a,b)=>rank(a)-rank(b));
    }
  }catch{rows.length=0;rows.push(vertices.map(v=>v.id))}
  const longest=Math.max(1,...rows.map(row=>row.length));
  rows.forEach((row,x)=>row.forEach((id,y)=>{
    const saved=!reset&&Object.hasOwnProperty.call(d.taskLayout??{},id)&&d.taskLayout[id];
    positions[id]=saved||{x:x*(W+GAP),y:(y+(longest-row.length)/2)*(H+66)};
  }));
  return positions;
}
export function connect(d:any,edge:Wire){
  if(edge.from===edge.to)throw Error('不能连接到节点自身');
  if(wires(d).some(l=>l.from===edge.from&&l.to===edge.to))throw Error('这两个节点已有连线，先断开再更改出口');
  const target=d.tasks.find((t:any)=>t.id===edge.to);
  if(target&&d.tasks.some((t:any)=>t.id===edge.from))target.dependsOn.push(edge.from);
  else {
    if(d.world.taskFlow.links.length>=500)throw Error('控制连线已达到 500 条上限');
    d.world.taskFlow.links.push(edge);
  }
  logic().graph(d.tasks,d.world.taskFlow);
}
export function unlink(d:any,l:Wire) {
  const task=d.tasks.find((t:any)=>t.id===l.to);
  if(task)task.dependsOn=task.dependsOn.filter((id:string)=>id!==l.from);
  const f=d.world.taskFlow;
  if(f)f.links=f.links.filter((e:Wire)=>wireKey(e)!==wireKey(l));
}
export function deleteBlock(d:any,id:string){
  for(const edge of wires(d))if(edge.from===id||edge.to===id)unlink(d,edge);
  d.tasks=d.tasks.filter((t:any)=>t.id!==id);
  const f=d.world.taskFlow;
  if(f){
    f.nodes=f.nodes.filter((n:any)=>n.id!==id);
    if(!f.nodes.length)delete d.world.taskFlow;
  }
  if(d.taskLayout)delete d.taskLayout[id];
}
export function nextCondition(d:any,kind:Condition,agentId?:string){
  const device=agentId??d.entities.find((e:any)=>e.kind==='agent')?.id??'';
  if(kind==='device')return {kind,agentId:device,state:'idle'};
  if(kind==='near'){
    const target=d.entities.find((e:any)=>e.kind==='waypoint'||e.kind==='site');
    return {kind,agentId:device,...(target?{targetEntityId:target.id}:{x:d.world.worldSize/2,z:d.world.worldSize/2}),radius:5};
  }
  if(kind==='battery')return {kind,agentId:device,op:'gte',value:60};
  return {kind,op:'gte',value:kind==='tick'?10:1};
}
export function makeTask(d:any,id=uid('task')){
  const agent=d.entities.find((e:any)=>e.kind==='agent'),target=d.entities.find((e:any)=>e.kind==='waypoint'||e.kind==='site');
  return {id,name:uniqueName(d,'新任务'),behavior:'survey',role:agent?.config.role??'rover',capability:agent?.config.capabilities?.[0]??'survey',
    ...(target?{targetEntityId:target.id}:{target:[75,75]}),duration:10,dependsOn:[]};
}
export function addBlock(d:any,type:Kind,clone?:Block):string{
  const id=uid(type);
  if(type==='task'){
    if(d.tasks.length>=100)throw Error('场景最多容纳 100 项任务');
    d.tasks.push(clone?{...Core.clone(clone.data),id,name:clone.name.slice(0,95)+' 副本',dependsOn:[]}:makeTask(d,id));
  }else{
    const f=d.world.taskFlow??={version:1,nodes:[],links:[]};
    if(f.nodes.length>=100)throw Error('场景最多容纳 100 个控制节点');
    const hasAgent=d.entities.some((e:any)=>e.kind==='agent');
    const settings=type==='delay'?{steps:5}:type==='join'?{match:'any'}:{
      match:'all',conditions:[nextCondition(d,type==='branch'&&hasAgent?'battery':'tick')],...(type==='wait'?{timeout:100}:{})
    };
    f.nodes.push(clone?{...Core.clone(clone.data),id,name:clone.name.slice(0,95)+' 副本'}:{id,name:uniqueName(d,kinds[type]),type,...settings});
  }
  return id;
}
export function example(d:any){
  if(d.tasks.length||d.world.taskFlow?.nodes.length)throw Error('巡检示例仅可添加到空白流程');
  let agent=d.entities.find((e:any)=>e.kind==='agent');
  if(!agent){
    if(d.entities.length>=1000)throw Error('场景对象已满，请先腾出设备位置');
    const size=[2,1.5,2];
    agent=Core.entity(uid('e'),'agent','巡检车',freePosition(d,size),size,{role:'rover',label:'巡检车',capabilities:['survey'],speed:1.2,mobility:'ground'});
    d.entities.push(agent);
  }
  const [x,,z]=agent.position;
  const point=(v:number)=>Math.max(3,Math.min(d.world.worldSize-3,v));
  const task=(name:string,target:number[])=>{
    const id=addBlock(d,'task'), data=d.tasks[d.tasks.length-1];
    delete data.targetEntityId; Object.assign(data,{name,target,duration:5});
    return id;
  };
  const wait=addBlock(d,'wait'),check=addBlock(d,'branch');
  const [start,branch]=d.world.taskFlow.nodes;
  start.name='定时出发';branch.name='电量充足？';
  const sign=x>d.world.worldSize/2?-1:1;
  const first=task('巡检入口',[point(x+8*sign),point(z)]),second=task('继续巡检',[point(x+16*sign),point(z)]),home=task('返回起点',[point(x),point(z)]);
  connect(d,{from:wait,port:'yes',to:first});connect(d,{from:first,port:'out',to:check});
  connect(d,{from:check,port:'yes',to:second});connect(d,{from:check,port:'no',to:home});
  return check;
}
export function summary(v:Block,d:any){
  const n=v.data;
  if(v.type==='task'){
    const target=n.targetEntityId?d.entities.find((e:any)=>e.id===n.targetEntityId)?.name:'('+n.target?.join(', ')+')';
    return (target||'待选目标')+' · '+n.duration+' 步';
  }
  if(v.type==='delay')return '等待 '+n.steps+' 步后继续';
  if(v.type==='join')return n.match==='any'?'任一路到达即继续':'所有路径到达后继续';
  const c=n.conditions[0], prefix=rules[c.kind as Condition];
  const detail=c.kind==='device'?devices[c.state]:c.kind==='near'?c.radius+' m 内':operators[c.op]+' '+c.value+(c.kind==='battery'?'%':'');
  if(n.conditions.length>1)return (c.kind==='battery'?'电量':prefix)+' '+detail+' · 共 '+n.conditions.length+' 条';
  return prefix+' '+detail;
}
export function status(v:Block,world:any){
  if(!world)return null;
  const state=world.taskFlowState?.nodes[v.id];
  if(state?.outcome==='skipped'||world.taskFlowState?.skipped.includes(v.id))return 'skipped';
  if(v.type==='task'){
    if(world.failed&&world.events?.some((e:any)=>e.kind==='run_failed'&&e.taskId===v.id))return 'blocked';
    const t=world.tasks.find((item:any)=>item.id===v.id);
    if(t?.status!=='pending')return t?.status;
    if(t.dependsOn.every((id:string)=>world.tasks.some((a:any)=>a.id===id&&a.status==='done'))&&logic().enabled(world,v.id))return 'ready';
  }
  return state?.outcome?'done':state?'waiting':'pending';
}
