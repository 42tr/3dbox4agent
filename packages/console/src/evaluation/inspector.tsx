import React,{useState} from 'react';
import {ArrowLeft,Check,Eye,LockSimple,Trash} from '@phosphor-icons/react';
import {rules,devices as states,operators as comparators,type Condition} from '../scene-editor/task-flow-model';
import {bind,cases,describe,jobIndex,locationOf,operators,setMode,uniq,zoneOf,type Mode,type Pin,type Survey} from './model';
import {TargetMap} from './map';
import type {EditorProps} from './graph';
import {Conditions as WaitConditions} from '../scene-editor/task-flow-inspector';

function Field({name,n,min=0,max,step=1,set}:{name:string;n:number;min?:number;max:number;step?:number;set:(n:number)=>void}){
  const [empty,edit]=useState(false);
  return <label>{name}<input type="number" value={empty?'':n} min={min} max={max} step={step}
    onChange={e=>{const value=e.target.valueAsNumber;edit(!Number.isFinite(value));if(Number.isFinite(value))set(value)}}
    onBlur={()=>edit(false)}/></label>;
}
function Choice({name,id,options,empty,onChange}:{name:string;id?:string;options:{id:string;name:string}[];empty:string;onChange:(id:string)=>void}){
  return <label>{name}<select value={id||''} onChange={e=>onChange(e.target.value)}><option value="">{empty}</option>
    {id&&!options.some(t=>t.id===id)&&<option value={id}>引用失效 · {id.slice(0,12)}</option>}
    {options.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
  </select></label>;
}
function Conditions({d,lib}:EditorProps){
  const gate=lib.gates.find(g=>g.id===d.gate);
  if(!gate)return null;
  return <div className="ev-help"><strong>{gate.match==='all'?'全部满足':'满足任一项'} · 最多等 {gate.timeout} 步</strong>
    {gate.conditions.map((c,i)=><p key={i}>{lib.devices.find(e=>e.id===c.agentId)?.name} {rules[c.kind as Condition]} {comparators[c.op]}
      {c.kind==='near'?' '+(lib.targets.find(e=>e.id===c.targetEntityId)?.name||'指定位置')+' '+c.radius+' 米':c.kind==='device'?states[c.state]:c.value}
      {c.kind==='battery'?'%':''}</p>)}</div>;
}

export function PublicView({props,objective}:{props:EditorProps;objective?:any}){
  const {d,lib}=props;
  return <>
    <h4><Eye size={15}/> 领题可见</h4>
    <div className="ev-brief"><strong>{d.name}</strong><p>{objective?.instruction||describe(d,lib).instruction}</p></div>
    <p>授权设备 · {lib.devices.filter(e=>d.devices.includes(e.id)).map(e=>e.name).join('、')||'未选择'}</p>
    <p>协调视角 · 自主派发和 execute_task，平台自动导航。</p>
    <h4><Eye size={15}/> 触发后可见</h4>
    <p>{d.mode==='decision'?'前置作业完成后同时显示两项选择、设备电量和剩余决策时间。':'候选作业、空闲设备、位置、速度、电量与已确认的执行进度。'}</p>
    <h4><LockSimple size={15}/> 仅操作员</h4>
    <p>用例种子、顺序、校题记录、预期选择和验收证据。请勿在题名或背景中写入这些信息。</p>
  </>;
}

export function Inspector(props:EditorProps){
  const {d,lib,pin,select,modify,errors,locate}=props;
  const {name,jobs}=describe(d,lib);
  const decision=d.mode==='decision',index=jobIndex(pin);
  const edit=d.extra.find(t=>pin==='edit-'+t.id);
  const used=d.jobs.map(id=>({id,name:name(id)}));
  const at=(change:(t:Survey)=>void)=>modify(v=>{const target=v.extra.find(t=>t.id===edit?.id);if(target)change(target)});
  const current=jobs.find(t=>t.id===d.jobs[index]);
  const title:Partial<Record<Pin,string>>={overview:'题面与设备',cases:'用例与预算',public:'Agent 视角',rule:decision?'决策条件':'派发约束',start:'开放条件',proof:'验收规则',pool:'候选作业'};
  const held=lib.devices.filter(a=>d.devices.includes(a.id));
  const zone=zoneOf(d,lib);
  const assignment=()=>{
    if(decision)return <>
      <p>检查时机 · 指定设备刚完成前置作业时，只读取一次电量。</p>
      <div className="ev-inline"><label>比较<select value={d.operator} onChange={e=>modify(v=>v.operator=e.target.value as typeof v.operator)}>
        {Object.entries(operators).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
        <Field name="电量阈值 (%)" n={d.threshold} max={100} step={0.001} set={n=>modify(v=>v.threshold=n)}/></div>
      <Field name="等待决策 (秒)" n={d.timeout} min={1} max={d.wall} set={n=>modify(v=>v.timeout=n)}/>
      <p>两个去向同时公开。仿真停在触发帧，首次有效派工锁定选择。超时未选不能通过。</p>
      <button onClick={()=>select('job-1')}>满足 → {name(d.jobs[1])}</button>
      <button onClick={()=>select('job-2')}>其余 → {name(d.jobs[2])}</button>
    </>;
    return <>
      <Field name="至少完成作业数" n={d.minimum} min={1} max={Math.max(d.jobs.length,1)} set={n=>modify(v=>v.minimum=n)}/>
      <Choice name="指定收尾作业" empty="不限制" id={d.last} options={used} onChange={id=>modify(v=>v.last=id)}/>
      {d.last&&<p>必须先完成另外 {Math.max(1,d.minimum-1)} 项才能派发此作业。提前派发会在验收时失败。</p>}
      <label className="ev-check"><input type="checkbox" checked={!!d.pair.length} onChange={e=>modify(v=>{
        const items=v.jobs.filter(id=>id!==v.last);v.pair=e.target.checked?[items[0]||'',items[1]||'']:[];
      })}/>要求两台设备同时作业</label>
      {!!d.pair.length&&<>
        {[0,1].map(i=><Choice key={i} name={'并行作业 '+(i+1)} empty="选择作业" id={d.pair[i]} options={used.filter(t=>t.id!==d.last)}
          onChange={id=>modify(v=>v.pair[i]=id)}/>)}
        <Field name="最少重叠步数" n={d.overlap} min={1} max={120} set={n=>modify(v=>v.overlap=n)}/>
        <p>按设备到点后的有效工作进度计数。只提前派发或同时行驶都不计。</p>
      </>}
      <label className="ev-check"><input type="checkbox" checked={!!d.exclusion} onChange={e=>modify(v=>{
        if(e.target.checked)v.exclusion={center:[lib.width/2,lib.width/2],radius:2};
        else delete v.exclusion;
      })}/>限制设备进入禁区</label>
      {d.exclusion&&<>
        <Choice name="禁区中心" empty="坐标定位" id={d.exclusion.target_entity_id} options={lib.targets} onChange={id=>modify(v=>{
          v.exclusion=id?{target_entity_id:id,radius:v.exclusion!.radius}
            :{center:zone?.center||[lib.width/2,lib.width/2],radius:v.exclusion!.radius};
        })}/>
        {d.exclusion.center&&<div className="ev-inline">{[0,1].map(i=><Field key={i} name={i?'中心 Z':'中心 X'} n={d.exclusion!.center![i]}
          max={lib.width} step={0.1} set={n=>modify(v=>v.exclusion!.center![i]=n)}/>)}</div>}
        <Field name="禁区半径 (米)" n={d.exclusion.radius} min={0.1} max={256} step={0.1} set={n=>modify(v=>v.exclusion!.radius=n)}/>
        <TargetMap d={d} lib={lib} point={zone?.center} set={center=>modify(v=>{v.exclusion={center,radius:v.exclusion!.radius}})}/>
        <p>从初始帧起每步检查所有授权设备的中心位置。进入红色圆内或触及边界均判失败。自动导航不会主动绕行禁区。</p>
      </>}
    </>;
  };
  return <aside className="ev-inspector" aria-label="试题属性">
    <div className="ev-line">{pin!=='overview'&&<button className="ev-icon" aria-label="返回题面与设备" onClick={()=>select('overview')}><ArrowLeft size={16}/></button>}
      <h3>{title[pin]||(edit?'题内作业':['前置作业','满足条件的作业','其余情况的作业'][index])}</h3>
    </div>
    {errors.filter(e=>e.pin===pin).map((e,i)=><div className="ev-inline-error" key={i}>{e.text}</div>)}
    {pin==='overview'&&<>
      <label>试题名称<input value={d.name} maxLength={60} onChange={e=>modify(v=>v.name=e.target.value)}/></label>
      <div className="ev-switch">{(['goals','decision'] as Mode[]).map(m=><button key={m} aria-pressed={m===d.mode} onClick={()=>modify(v=>setMode(v,m))}>{m==='goals'?'目标调度':'条件决策'}</button>)}</div>
      <p>{decision?'完成前置作业后，Agent 根据电量二选一。':'给出可选作业和验收目标，Agent 决定如何分工。'}</p>
      <label>公开背景 · 可选<textarea value={d.context} rows={3} maxLength={500} placeholder="补充场景与目的，具体规则自动生成" onChange={e=>modify(v=>v.context=e.target.value)}/></label>
      <h4>授权设备 · {held.length} / {decision?1:8}</h4>
      {lib.devices.map(a=><label className="ev-check" key={a.id}>
        <input type={decision?'radio':'checkbox'} name="ev-device" checked={d.devices.includes(a.id)}
          disabled={!decision&&d.devices.length>=8&&!d.devices.includes(a.id)} onChange={e=>modify(v=>{
          v.devices=decision?[a.id]:e.target.checked?uniq([...v.devices,a.id]):v.devices.filter(id=>id!==a.id);
        })}/>{a.name}<small>{a.config.role}</small>
      </label>)}
      {d.devices.filter(id=>!lib.devices.some(a=>a.id===id)).map(id=><button key={id} className="ev-text" onClick={()=>modify(v=>v.devices=v.devices.filter(i=>i!==id))}>移除失效引用 · {id.slice(0,10)}</button>)}
      {!lib.devices.length&&<div className="ev-help">
        <p>需要一台有固定出生点的地面巡检车。添加后再打开试题，勾选要授权的设备。</p>
        {props.addDevice&&<button onClick={props.addDevice}>返回场景并添加巡检车</button>}
      </div>}
      <p>只开放已选设备的巡检能力。平台负责导航，Agent 负责派工和发起动作。</p>
      <button onClick={()=>select('cases')}>配置 {cases(d).length} 个种子与预算</button>
    </>}

    {pin==='start'&&<>
      <Choice name="出发方式" id={d.when?'@custom':d.gate} options={[{id:'@custom',name:'自定义条件'},...lib.gates]} empty="指定仿真步"
        onChange={id=>modify(v=>{
          if(id==='@custom'){
            v.gate='';v.when={type:'wait',match:'all',conditions:[{kind:'tick',op:'gte',value:5}],timeout:Math.min(v.ticks,50)};
          }else {delete v.when;v.gate=id}
        })}/>
      {d.when?<WaitConditions opening d={lib.document} n={d.when} patch={action=>modify(v=>action(v.when))} locate={locate}/>
        :d.gate?<Conditions {...props}/>:<Field name="开放步数 · 0 为立即" n={d.start} max={d.ticks-1} set={n=>modify(v=>v.start=n)}/>}
      {!d.when&&<p>可复用自动流程中没有输入的等待节点。只保留选定的出发条件，后续作业由 Agent 控制。</p>}
    </>}
    {index>=0&&<>
      <Choice name="绑定作业" empty="未绑定" id={d.jobs[index]} options={jobs} onChange={id=>modify(v=>bind(v,index,id))}/>
      {current&&<>
        <p>巡检 · {current.role} · {current.duration} 步</p>
        {current.target_entity_id?<button onClick={()=>locate(current.target_entity_id!)}>返回场景定位目标</button>:<p>目标坐标 · {current.target?.join('，')}</p>}
        {d.extra.includes(current)&&<button onClick={()=>select(`edit-${current.id}`)}>编辑题内作业</button>}
      </>}
      <p>如果已用于另一出口，选择该作业会交换两个位置。</p>
    </>}
    {pin==='pool'&&<>
      <p>选入 {d.jobs.length} / 12 项。每项只计一次，所有候选同时开放。</p>
      {used.map((t,i)=><div className="ev-line" key={i}><Choice name={'候选 '+(i+1)} id={t.id}
        options={jobs.filter(s=>s.id===t.id||!d.jobs.includes(s.id))} empty="移除作业" onChange={id=>modify(v=>bind(v,i,id))}/>
        <button className="ev-icon" aria-label={'移除'+t.name} onClick={()=>modify(v=>bind(v,i,''))}><Trash/></button></div>)}
      <button onClick={()=>select('rule')}>设置派发约束</button>
    </>}
    {pin==='rule'&&assignment()}
    {pin==='proof'&&<>
      <p>每条判据均须满足。验收只读取已发生的事实，不参与派发。</p>
      {(decision?['授权设备完成前置作业','以触发帧电量核对首次有效派工','选定去向有外部动作和完成证据']:
        ['至少完成 '+d.minimum+' 项不同作业',d.last&&'收尾前已完成其他 '+(d.minimum-1)+' 项',d.pair.length>0&&'实际工作重叠至少 '+d.overlap+' 步',
          zone&&'所有设备与禁区中心距离大于 '+zone.radius+' 米'])
        .filter(Boolean).map((s,i)=><button key={i} className="ev-rule" onClick={()=>select(decision&&i===0?'job-0':'rule')}><Check size={15}/>{s}</button>)}
      <button className="ev-rule" onClick={()=>select('cases')}><Check size={15}/>{d.ticks} 步与 {d.wall} 秒内完成</button>
      <button onClick={()=>select('public')}>核对公开题面</button>
    </>}
    {pin==='cases'&&<>
      <label>用例种子<input value={d.seeds} maxLength={200} placeholder="用逗号分隔" onChange={e=>modify(v=>v.seeds=e.target.value)}/></label>
      <p>{decision?'每个种子分别以正序和反序出题。必须覆盖两种正确选择。':'每个种子生成一条用例。'}种子仅操作员可见。</p>
      <Field name="仿真上限 (步)" n={d.ticks} min={5} max={500} set={n=>modify(v=>v.ticks=n)}/>
      <Field name="总时限 (秒)" n={d.wall} min={10} max={1800} set={n=>modify(v=>v.wall=n)}/>
      <p>从就绪开始计时，等待领取不计。暂停与重连不重置时限。</p>
    </>}
    {pin==='public'&&<PublicView props={props}/>}
    {edit&&<>
      <label>作业名称<input value={edit.name} maxLength={48} onChange={e=>at(t=>t.name=e.target.value)}/></label>
      <Choice name="作业目标" empty="坐标定位" id={edit.target_entity_id} options={lib.targets} onChange={id=>at(t=>{
        if(id){delete t.target;t.target_entity_id=id;}else{delete t.target_entity_id;t.target=[lib.width/2,lib.width/2];}
      })}/>
      {edit.target&&<div className="ev-inline">{[0,1].map(i=><Field key={i} name={i?'Z 坐标':'X 坐标'} n={edit.target![i]} max={lib.width} step={0.1} set={n=>at(t=>t.target![i]=n)}/>)}</div>}
      <Choice name="设备类型" empty="选择类型" id={edit.role} options={uniq(lib.devices.map(a=>a.config.role)).map(id=>({id,name:id}))} onChange={id=>at(t=>t.role=id)}/>
      <Field name="作业耗时 (步)" n={edit.duration} min={1} max={120} set={n=>at(t=>t.duration=n)}/>
      <TargetMap d={d} lib={lib} point={locationOf(lib,edit.target_entity_id,edit.target)} set={point=>at(t=>{delete t.target_entity_id;t.target=point})}/>
      <p>此作业仅存于本题，未绑定时不参与发布。</p>
      {decision?<Choice name="绑定至" empty="暂不使用" id={d.jobs.includes(edit.id)?String(d.jobs.indexOf(edit.id)+1):''}
        options={['前置作业','满足条件','其余情况'].map((name,i)=>({id:String(i+1),name}))} onChange={id=>modify(v=>{
          if(id)bind(v,Number(id)-1,edit.id);else bind(v,v.jobs.indexOf(edit.id),'');
        })}/>:<label className="ev-check"><input type="checkbox" checked={d.jobs.includes(edit.id)} disabled={d.jobs.length>=12&&!d.jobs.includes(edit.id)}
          onChange={e=>modify(v=>bind(v,e.target.checked?v.jobs.length:v.jobs.indexOf(edit.id),e.target.checked?edit.id:''))}/>加入候选池{d.jobs.length>=12&&!d.jobs.includes(edit.id)&&'（已满 12 项）'}</label>}
      <button onClick={()=>{modify(v=>{const i=v.jobs.indexOf(edit.id);if(i!==-1)bind(v,i,'');v.extra=v.extra.filter(t=>t.id!==edit.id)});select('overview')}}><Trash/>删除题内作业</button>
    </>}
  </aside>;
}
