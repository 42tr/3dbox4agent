import React,{useState} from 'react';
import {ArrowRight,CheckCircle,Copy,LinkBreak,MapPin,Plus,Trash,X} from '@phosphor-icons/react';
import Core from '../../../scene-core/src/index.js';
import {behaviorHint,behaviors,devices,kinds,nextCondition,operators,portName,rules,wireKey,type Block,type Condition,type Kind,type Pin,type Port,type Wire} from './task-flow-model';

type Patch=(mutate:(item:any)=>void)=>void;
function Numeric({label,value,set,min=0,max=10000,step=1}:{label:string;value:number;set:(value:number)=>void;min?:number;max?:number;step?:number}){
  const [raw,edit]=useState<string|null>(null);
  const normalize=(n:number)=>Math.min(max,Math.max(min,step===1?Math.round(n):n));
  return <label>{label}<input aria-label={label} type="number" min={min} max={max} step={step===1?1:'any'} value={raw??value??''}
    onChange={e=>{const v=e.target.valueAsNumber;edit(e.target.value);if(Number.isFinite(v)&&normalize(v)===v)set(v)}}
    onBlur={e=>{const v=e.target.valueAsNumber;if(Number.isFinite(v)&&normalize(v)!==value)set(normalize(v));edit(null)}}
    onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur()}}/></label>;
}
function Choices({items,value,set,label}:{items:Record<string,string>;value:string;set:(value:string)=>void;label:string}){
  return <label>{label}<select aria-label={label} value={value} onChange={e=>set(e.target.value)}>
    {!Object.prototype.hasOwnProperty.call(items,value)&&<option value={value}>{value||'请选择'}</option>}
    {Object.entries(items).map(([k,v])=><option key={k} value={k}>{v}</option>)}
  </select></label>;
}
function Target({d,point,patch,condition=false,locate}:{d:any;point:any;patch:Patch;condition?:boolean;locate:(id:string)=>void}){
  const hierarchy=Core.buildHierarchyIndex(d);
  const choices=d.entities.filter((e:any)=>!hierarchy.drivingAgent(e.id)).sort((a:any,b:any)=>Number(b.kind==='waypoint')-Number(a.kind==='waypoint'));
  const target=choices.find((e:any)=>e.id===point.targetEntityId);
  const label=condition?'区域中心':'作业目标';
  return <>
    <div className="tf-target">
      <label>{label}<select aria-label={label} value={point.targetEntityId??''} onChange={e=>{
        const id=e.target.value;
        patch(c=>{
          if(id){c.targetEntityId=id;delete c.x;delete c.z;delete c.target}
          else {
            delete c.targetEntityId;
            const x=target?.position[0]??d.world.worldSize/2,z=target?.position[2]??d.world.worldSize/2;
            if(condition){c.x=x;c.z=z}else c.target=[x,z];
          }
        });
      }}>
        <option value="">使用坐标</option>
        {point.targetEntityId&&!target&&<option value={point.targetEntityId}>目标已失效</option>}
        {choices.map((e:any)=><option key={e.id} value={e.id}>{e.name}</option>)}
      </select></label>
      {target&&<button aria-label={'定位'+label} title="回到场景定位对象" onClick={()=>locate(target.id)}><MapPin size={16}/></button>}
    </div>
    {!point.targetEntityId&&<div className="tf-pair">{['东向 X','南向 Z'].map((name,i)=>{
      const key=i===0?'x':'z';
      return <Numeric key={name} label={name} value={condition?point[key]:point.target?.[i]??75} max={d.world.worldSize} step={.1}
        set={v=>patch(t=>{if(condition)t[key]=v;else{t.target??=[75,75];t.target[i]=v}})}/>;
    })}</div>}
    {condition&&<Numeric label="半径（米）" value={point.radius} min={.01} max={d.world.worldSize*2} step={.1} set={v=>patch(c=>c.radius=v)}/>}
  </>;
}
function TaskFields({d,task,patch,locate}:{d:any;task:any;patch:Patch;locate:(id:string)=>void}){
  const agents=d.entities.filter((e:any)=>e.kind==='agent');
  const roles=Object.fromEntries(agents.map((e:any)=>[e.config.role,(e.config.label||e.name)+' · '+e.config.role]));
  const skills:string[]=agents.find((a:any)=>a.config.role===task.role)?.config.capabilities??[];
  return <>
    <Choices label="任务行为" items={behaviors} value={task.behavior} set={v=>patch(t=>{
      t.behavior=v;
      if(v==='sample'||v==='deploy'||v==='build')t.capability=v==='deploy'?'relay':v;
      else if(skills.includes(v))t.capability=v;
      else if(!skills.includes(t.capability)&&skills.length)t.capability=skills[0];
      if(v!=='build')delete t.buildSite;
    })}/>
    <p className="tf-hint">{behaviorHint(task.behavior)}</p>
    <div className="tf-pair">
      <Choices label="设备类型" value={task.role} items={roles} set={v=>patch(t=>{
        t.role=v;const caps=agents.find((a:any)=>a.config.role===v)?.config.capabilities;
        if(caps?.length&&!caps.includes(t.capability))t.capability=caps[0];
      })}/>
      <Choices label="所需能力" value={task.capability} items={Object.fromEntries(skills.map(c=>[c,c]))} set={v=>patch(t=>t.capability=v)}/>
    </div>
    {task.behavior==='build'&&<Choices label="建设点" items={Object.fromEntries((d.world.constructionSites??[]).map((s:any)=>[s.id,s.name||s.id]))} value={task.buildSite??''} set={v=>patch(t=>t.buildSite=v)}/>}
    <Target d={d} point={task} patch={patch} locate={locate}/>
    <div className="tf-pair">
      <Numeric label="作业耗时（步）" value={task.duration} min={1} set={v=>patch(t=>t.duration=v)}/>
      <Numeric label="优先级" value={task.priority??0} max={100} set={v=>patch(t=>t.priority=v)}/>
    </div>
    <p className="tf-hint">同一时刻有多项任务就绪时，优先派发数值较大的任务。设备需具备所选能力。</p>
  </>;
}
function reading(kind:string,value:number|string){
  if(kind==='device')return devices[String(value)];
  if(kind==='near')return Number(Number(value).toFixed(2))+' 米';
  if(kind==='battery')return Number(Number(value).toFixed(2))+'%';
  return String(value)+(kind==='tick'?' 步':'');
}
export function Conditions({d,n,patch,locate,step,opening=false}:{d:any;n:any;patch:Patch;locate:(id:string)=>void;step?:any;opening?:boolean}){
  const agents=d.entities.filter((e:any)=>e.kind==='agent');
  const names=Object.fromEntries(agents.map((e:any)=>[e.id,e.name]));
  const multiple=n.conditions.length>1;
  return <>
    <div className="tf-segment" aria-label="匹配方式">
      {['all','any'].map((mode,i)=><button key={mode} aria-pressed={n.match===mode} onClick={()=>patch(t=>t.match=mode)}>{i?'任一满足':'全部满足'}</button>)}
    </div>
    {n.conditions.map((rule:any,i:number)=>{
      const change:Patch=mutate=>patch(t=>mutate(t.conditions[i]));
      const device=['near','device','battery'].includes(rule.kind), checked=step?.checks?.[i];
      return <div className="tf-rule" key={i+rule.kind} role="group" aria-label={'条件 '+(i+1)}>
        <div className="tf-row">
          <strong>{i>0?(n.match==='all'?'并且':'或者')+' · ':''}条件 {i+1}</strong>
          {checked!==undefined&&<span className="tf-check" data-yes={checked}>{checked?<CheckCircle size={15}/>:<X size={15}/>}{reading(rule.kind,step.readings[i])} · {checked?'已满足':'未满足'}</span>}
          {multiple&&<button className="tf-icon" aria-label={'移除条件 '+(i+1)} onClick={()=>patch(t=>t.conditions.splice(i,1))}><X size={15}/></button>}
        </div>
        <Choices label="触发条件" items={opening?Object.fromEntries(Object.entries(rules).filter(([k])=>k!=='completed')):rules} value={rule.kind} set={v=>patch(t=>t.conditions[i]=nextCondition(d,v as Condition,rule.agentId))}/>
        {device&&<Choices label="监听设备" value={rule.agentId??''} items={names} set={v=>change(c=>c.agentId=v)}/>}
        {device&&!agents.length&&rule.agentId===''&&<p className="tf-hint">添加首台设备后，这条条件会自动监听它。</p>}
        {rule.kind==='device'?<Choices label="设备状态" value={rule.state} items={devices} set={v=>change(c=>c.state=v)}/>:
          rule.kind==='near'?<Target d={d} point={rule} patch={change} condition locate={locate}/>:<div className="tf-pair">
            <Choices label="比较" items={operators} value={rule.op} set={v=>change(c=>c.op=v)}/>
            <Numeric label={rule.kind==='battery'?'电量（%）':rule.kind==='tick'?'步数':'数量'} value={rule.value} max={rule.kind==='tick'?10000000:100} step={rule.kind==='battery'?.1:1} set={v=>change(c=>c.value=v)}/>
          </div>}
      </div>;
    })}
    <button className="tf-add" disabled={n.conditions.length>=16} onClick={()=>patch(t=>t.conditions.push(nextCondition(d,'tick')))}><Plus size={14}/>添加条件</button>
    {n.type==='wait'&&<Numeric label="超时（步）" value={n.timeout} min={1} max={opening?500:10000} set={v=>patch(t=>t.timeout=v)}/>}
    <p className="tf-hint">{opening?'出发前每步检查，首次满足时开放作业。校题期间有用例超时未开放，就不能发布。':n.type==='wait'?'进入后每步检查。条件满足即继续，超时仍未满足则走超时出口。':'进入时判断一次。只走命中的出口，另一条路径会被跳过。'}</p>
  </>;
}

type Props={
  doc:any; node?:Block; edge?:Wire; nodes:Block[]; links:Wire[]; world:any; locked:boolean;
  patch:Patch; insert:(kind:Kind)=>void; locate:(id:string)=>void;
  remove:()=>void; duplicate:()=>void; disconnect:(l:Wire)=>void;
  jump:(tick:number)=>void; focusNode:(id:string)=>void; arm:(p:Pin)=>void; armed:Pin|null;
};
export function FlowInspector({doc,node,edge,nodes,links,world,locked,patch,insert,locate,remove,duplicate,disconnect,focusNode,arm,armed,jump}:Props){
  const byId=(id:string)=>nodes.find(v=>v.id===id);
  const label=(l:Wire)=>portName(byId(l.from)?.type??'task',l.port);
  if(edge)return <div className="tf-inspector" aria-label="连线设置" role="region">
    <div className="tf-row"><strong>连线设置</strong></div>
    <div className="tf-wire-name"><span>{byId(edge.from)?.name} · {label(edge)}</span><ArrowRight size={16}/><span>{byId(edge.to)?.name}</span></div>
    {!locked&&<>
      <h3>在连线上插入</h3>
      <p className="tf-hint">新节点会自动接回下游。分支默认连接“是”，等待默认连接“满足”。</p>
      {(['branch','wait','delay','task'] as Kind[]).map(k=><button className="tf-add" key={k} onClick={()=>insert(k)}><Plus size={14}/>插入{kinds[k]}</button>)}
      <button className="tf-danger" onClick={()=>disconnect(edge)}><LinkBreak size={16}/>断开连线</button>
    </>}
  </div>;
  if(!node)return <div className="tf-inspector tf-guide">
    <strong>如何编排任务</strong>
    <p>1. 在工具栏点选节点，或将它拖到画布。</p>
    <p>2. 从右侧圆点拖到下游节点。也可以先点出口，再点目标或新增节点。</p>
    <p>3. 选择连线可以在中间插入条件。未连入的节点会从第 1 步开始。</p>
    <p>4. 点试运行观察路径，暂停后可单步调试或拖动时间轴查看记录。</p>
    {!!nodes.length&&<><h3>定位节点</h3>{nodes.map(n=><button className="tf-jump" key={n.id} onClick={()=>focusNode(n.id)}>{n.name}<ArrowRight size={14}/></button>)}</>}
  </div>;
  const data=node.data,step=world?.taskFlowState?.nodes[node.id];
  const inputs=links.filter(l=>l.to===node.id), outputs=links.filter(l=>l.from===node.id);
  const task=node.type==='task', binary=node.type==='wait'||node.type==='branch', join=node.type==='join';
  const ports:Port[]=binary?['yes','no']:['out'];
  function connection(l:Wire,id:string){
    return <div className="tf-link-item" key={wireKey(l)}>
      <button className="tf-jump" onClick={()=>focusNode(id)} title="定位节点"><span>{byId(id)?.name}</span><ArrowRight size={14}/></button>
      {!locked&&<button className="tf-icon" title="断开连线" aria-label={'断开与'+byId(id)?.name+'的连线'} onClick={()=>disconnect(l)}><LinkBreak size={14}/></button>}
    </div>;
  }
  return <div className="tf-inspector" aria-label="节点设置" role="region">
    <div className="tf-row"><strong>{kinds[node.type]}设置</strong>
      {!locked&&<div><button className="tf-icon" title="复制节点，不复制连线" aria-label="复制节点" onClick={duplicate}><Copy size={16}/></button>
        <button className="tf-icon tf-danger" title="删除节点及其连线" aria-label="删除节点" onClick={remove}><Trash size={16}/></button></div>}
    </div>
    {step&&<button className="tf-result" title="查看触发时的记录" onClick={()=>jump(step.at??step.since)}>
      第 {step.at??step.since} 步 · {step.outcome==='skipped'?'已跳过':step.outcome?(binary?'走“'+portName(node.type,step.outcome)+'”':'放行'):'开始等待'}<span>定位此步</span>
    </button>}
    <fieldset disabled={locked}>
      <label>{task?'任务名称':'节点名称'}<input value={node.name} maxLength={100} onChange={e=>patch(t=>t.name=e.target.value)}/></label>
      {task&&!locked&&<div className="tf-prepend">
        <span>在任务前插入</span>
        <div>{(['wait','delay','branch'] as Kind[]).map(k=><button key={k} aria-label={'前置'+kinds[k]} title={'保留输入连线，插入'+kinds[k]} onClick={()=>insert(k)}><Plus size={13}/>{k==='wait'?'等待':k==='branch'?'分支':'延时'}</button>)}</div>
      </div>}
      {task&&<TaskFields d={doc} task={data} patch={patch} locate={locate}/>}
      {binary&&<Conditions d={doc} n={data} patch={patch} locate={locate} step={step}/>}
      {node.type==='delay'&&<Numeric label="延时（步）" value={data.steps} min={1} set={v=>patch(t=>t.steps=v)}/>}
      {join&&<>
        <Choices label="合流方式" items={{any:'任一路到达',all:'所有路径到达'}} value={data.match} set={v=>patch(t=>t.match=v)}/>
        <p className="tf-hint">{data.match==='any'?'第一路到达后继续，其他已启动的任务仍会完成。适合合并互斥分支。':'等待所有输入。任一路被跳过，下游也会跳过。适合并行任务同步。'}</p>
      </>}
    </fieldset>
    <div className="tf-connections">
      <h3>输入 · {inputs.length}</h3>
      {!inputs.length?<p className="tf-hint">{join?'请从两个或更多节点连入。':'流程开始时触发。'}</p>:inputs.map(l=>connection(l,l.from))}
      {inputs.length>1&&!join&&<p className="tf-hint">所有输入都到达才会执行。若只需一路到达，请使用合流节点。</p>}
      {ports.map(port=><div key={port} data-port={port}>
        <div className="tf-row"><h3>{portName(node.type,port)} · {outputs.filter(l=>l.port===port).length}</h3>
          {!locked&&<button className="tf-icon" aria-pressed={armed?.from===node.id&&armed.port===port} aria-label={'从'+portName(node.type,port)+'出口连接'} onClick={()=>arm({from:node.id,port})}><Plus size={15}/>连线</button>}
        </div>
        {outputs.filter(l=>l.port===port).map(l=>connection(l,l.to))}
        {binary&&!outputs.some(l=>l.port===port)&&<p className="tf-hint">此出口不再执行后续任务。</p>}
      </div>)}
    </div>
  </div>;
}
