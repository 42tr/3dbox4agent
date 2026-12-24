import React,{useState} from 'react';
import {ArrowDown,ArrowsDownUp,Check,CheckCircle,ClipboardText,Crosshair,Eye,GitBranch,Hourglass,MapPin,Plus,Robot,TreeStructure,WarningCircle} from '@phosphor-icons/react';
import {bind,describe,jobIndex,jobPin,rule,selection,survey,type Draft,type Entity,type Issue,type Library,type Modify,type Pin,type Survey} from './model';

export type EditorProps={
  d:Draft;lib:Library;pin:Pin;select:(pin:Pin)=>void;modify:Modify;
  errors:Issue[];locate:(id:string)=>void;selected?:string;
  addDevice?:()=>void;
};

function slot(d:Draft,pin:Pin){
  if(d.mode==='goals')return d.jobs.length;
  const active=jobIndex(pin);
  return active>=0?active:[0,1,2].find(i=>!d.jobs[i])??-1;
}
export function Sources({lib,d,pin,select,modify,locate,selected}:EditorProps){
  const [query,setQuery]=useState('');
  const [objects,setObjects]=useState(false);
  const [pending,replace]=useState('');
  const list=objects?lib.targets:[...lib.tasks,...d.extra];
  const matches=list.filter(t=>!query.trim()||t.name.includes(query.trim())||t.id.includes(query.trim()));
  const index=slot(d,pin);
  const decision=d.mode==='decision';
  const replacement=index===-1&&!objects&&!d.jobs.includes(pending)?[...lib.tasks,...d.extra].find(t=>t.id===pending):undefined;
  const slots=['前置','满足','其余'];
  const full=d.extra.length>=100;
  function add(target?:Entity){
    if(full)return;
    replace('');
    const job=survey(d,lib,target);
    modify(v=>{
      v.extra.push(job);
      if(decision?index>=0&&!v.jobs[index]:index<12)bind(v,index,job.id);
    });
    select(`edit-${job.id}`);
  }
  function choose(t:Survey){
    replace('');
    const current=d.jobs.indexOf(t.id);
    if(current!==-1){
      if(!decision)modify(v=>bind(v,current,''));
      select(decision?jobPin(current):'pool');return;
    }
    if(index<0){replace(t.id);return}
    modify(v=>bind(v,index,t.id));
    select(decision?jobPin([0,1,2].find(i=>i!==index&&!d.jobs[i])??index):'pool');
  }
  const target=lib.targets.find(e=>e.id===selected);
  return <aside className="ev-sources" aria-label="试题素材">
    <div className="ev-line"><h3>场景引用</h3><span className="ev-grow"/><span className="ev-muted">{list.length} 项</span></div>
    <div className="ev-switch"><button aria-pressed={!objects} onClick={()=>setObjects(false)}>巡检作业</button><button aria-pressed={objects} onClick={()=>setObjects(true)}>静态对象</button></div>
    <input type="search" placeholder="按名称或 ID 查找" aria-label="查找试题素材" value={query} onChange={e=>setQuery(e.target.value)}/>
    <p>{objects?'点击对象，创建只在试题中使用的作业。':!decision?'点选作业加入候选池，再点一次移除。':
      index<0?'三个作业都已绑定。选新作业后指定替换位置，或直接拖到目标节点。':'拖到节点或点选绑定至'+slots[index]+'作业。'}</p>
    {replacement&&<div className="ev-help">
      <strong>用「{replacement.name}」替换</strong>
      <div className="ev-line ev-wrap">{slots.map((title,i)=><button key={title} onClick={()=>{
        modify(v=>bind(v,i,replacement.id));replace('');select(jobPin(i));
      }}>{title}作业</button>)}<button onClick={()=>replace('')}>取消</button></div>
    </div>}
    <div className="ev-items">
      {!matches.length&&<p className="ev-help">{query?'无匹配结果。':'这里还没有可引用的'+(objects?'固定对象。':'巡检作业。可从下方新建。')}</p>}
      {matches.map(item=>{
        if('kind' in item)return <div className="ev-item" key={item.id}>
          <button disabled={full} onClick={()=>add(item)}><MapPin size={16}/><span>{item.name}<small>X {item.position[0].toFixed(1)} · Z {item.position[2].toFixed(1)}</small></span><Plus size={14}/></button>
          <button className="ev-icon" aria-label={'定位'+item.name} onClick={()=>locate(item.id)}><Crosshair size={15}/></button></div>;
        const on=d.jobs.includes(item.id);
        return <div className="ev-item" key={item.id}>
          <button draggable onDragStart={e=>e.dataTransfer.setData('application/x-survey-job',item.id)}
            disabled={!decision&&!on&&index>=12} aria-pressed={on} onClick={()=>choose(item)}>
            <ClipboardText size={17}/><span>{item.name}<small>{d.extra.includes(item)?'题内':'场景'} · {item.role} · {item.duration} 步</small></span>{on?<Check size={15}/>:<Plus size={14}/>}
          </button>
          {d.extra.includes(item)&&<button className="ev-text" aria-label={'编辑'+item.name} onClick={()=>select(`edit-${item.id}`)}>编辑</button>}
        </div>;
      })}
    </div>
    {target&&<button disabled={full} onClick={()=>add(target)}><Crosshair/>以所选对象为目标</button>}
    <button disabled={full} onClick={()=>add()}><Plus size={16}/>新增题内作业</button>
    {full&&<p>已达 100 项。删除闲置的题内作业后可再添加。</p>}
    <button className="ev-quiet" onClick={()=>select('public')}><Eye size={16}/>预览 Agent 视角</button>
  </aside>;
}

export function Graph({d,lib,pin,select,modify,errors}:EditorProps){
  const {name,jobs}=describe(d,lib);
  const decision=d.mode==='decision';
  const gate=lib.gates.find(g=>g.id===d.gate);
  const chosen=lib.devices.filter(a=>d.devices.includes(a.id)).map(e=>e.name);
  const reasons=(key:Pin)=>errors.filter(e=>e.pin===key);
  function node(key:Pin,kind:string,icon:React.ReactNode,label:string,title:string,sub?:string,group?:React.ReactNode){
    const warning=reasons(key)[0];
    const target=jobIndex(key);
    const droppable=target>=0||key==='pool';
    return <button className="ev-node" data-tone={kind} data-node={key} aria-pressed={pin===key}
        title={warning?.text||title} onClick={()=>select(key)}
        onDragOver={e=>{if(droppable&&e.dataTransfer.types.includes('application/x-survey-job'))e.preventDefault()}}
        onDrop={e=>{
          e.preventDefault();
          const id=e.dataTransfer.getData('application/x-survey-job');
          if(!droppable||!jobs.some(t=>t.id===id)||(key==='pool'&&d.jobs.length>=12))return;
          modify(v=>bind(v,key==='pool'?v.jobs.length:target,id));select(key);
        }}>
        <span className="ev-line">{icon}{label}{warning&&<WarningCircle size={15} weight="fill"/>}</span>
        <strong>{title}</strong>{sub&&<small>{sub}</small>}{group}
      </button>;
  }
  const arrow=<div className="ev-stem" aria-hidden="true"><ArrowDown size={17}/></div>;
  const job=(i:number)=>{
    const t=jobs.find(t=>t.id===d.jobs[i]);
    return node(jobPin(i),['work','yes','no'][i],<ClipboardText size={16}/>,
      ['Agent · 前置作业','满足条件','其余情况'][i],t?.name||'选择作业',t?t.role+' · '+t.duration+' 步':'从左侧拖入或选择');
  };
  return <main className="ev-graph" aria-label="试题节点图">
    <div className="ev-canvas">
      {node('start','start',<Hourglass size={16}/>,'平台 · 开放作业',d.when?d.when.conditions.length+' 条条件 · '+(d.when.match==='all'?'全部满足':'任一满足'):d.gate?gate?.name||'出发条件已失效':d.start?'第 '+d.start+' 步':'立即开放',
        chosen.join('、')||'尚未授权设备')}
      {arrow}
      {decision?<>{job(0)}{arrow}
        {node('rule','choice',<GitBranch size={18}/>,'Agent · 二选一',rule(d),'前置完成时采样 · 限 '+d.timeout+' 秒')}
        <div className="ev-fork" aria-hidden="true"><span/><span/></div>
        <div className="ev-duo">{job(1)}{job(2)}</div>
        <button className="ev-text" onClick={()=>modify(v=>{[v.jobs[1],v.jobs[2]]=[v.jobs[2]||'',v.jobs[1]||'']})}><ArrowsDownUp/>交换去向</button>
      </>:<>
        {node('pool','work',<Robot size={18}/>,'Agent · 自主分工',selection(d).length+' 个候选作业','可自主安排顺序和等待时间',
          <span className="ev-pool">{d.jobs.map(id=><span key={id}>{name(id)}</span>)}</span>)}
        {arrow}
        {node('rule','choice',<TreeStructure size={17}/>,'约束 · 派发与协作',
          d.last?'收尾 · '+name(d.last):'自由选择完成顺序',(d.pair.length?'同时作业至少 '+d.overlap+' 步':'允许单车或多车执行')
            +(d.exclusion?' · 禁区半径 '+d.exclusion.radius+' 米':''))}
      </>}
      <div className="ev-proof-divider"><span>独立验收</span></div>
      {node('proof','verify',<CheckCircle size={17}/>,'平台 · 核对证据',decision?'判断正确且完成所选作业':'完成至少 '+d.minimum+' 个不同作业',d.ticks+' 步内 · '+d.wall+' 秒内')}
    </div>
  </main>;
}
