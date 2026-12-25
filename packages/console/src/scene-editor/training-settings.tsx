import {fieldStyle,setFieldStyle} from './field-settings';
import React from 'react';
import {ArrowUp,ArrowDown,Trash,Plus,Play,DownloadSimple} from '@phosphor-icons/react';
import {DroneTrainingOptions} from '../drone-training-options';
import {normalizeOptions} from '../../../scene-core/src/training-options';
import styles from './training-settings.css';
import Core from '../../../scene-core/src/index';
import Route from './training-route';
import Routes from '../../../scene-core/src/training-routes';
import {shapes,validShape,polygonSides} from '../../../scene-core/src/training-gates';
import hall from '../../../world/src/drone-training/hall.json';
import {gatePose} from '../../../world/src/drone-training/scene-course';
import {draftFromScene} from '../../../world/src/drone-training/scene-course';
import {compileDraft} from '../../../world/src/drone-training/course';

type Props={children?:React.ReactNode;onRoute?:(fn:(d:any)=>void)=>void;placing?:string;onPlace?:(role:string)=>void;onNew?:()=>void;onHistory?:()=>void;issues?:any[];document:any;selected?:string;disabled?:boolean;onChange:(document:any)=>void;onSelect?:(id:string)=>void;onFocus?:(id:string)=>void;onLaunch?:()=>void;onExport?:()=>void};
function Numeric({label,value,onChange,min,max,step=.1}:{label:string;value:number;onChange:(n:number)=>void;min:number;max:number;step?:number}){return <label>{label}<input type="number" value={Number.isFinite(value)?value:''} min={min} max={max} step={step} onChange={e=>{if(Number.isFinite(e.target.valueAsNumber))onChange(e.target.valueAsNumber)}}/></label>}
export function SceneTrainingSettings({children,document:d,onRoute,placing,onPlace,onNew,onHistory,issues,selected,disabled,onChange,onSelect,onFocus,onLaunch,onExport}:Props){
 const t=d.droneTraining;
 function update(fn:(next:any)=>void){const next=Core.clone(d);fn(next);if(next.droneTraining)next.droneTraining=normalizeOptions(next.droneTraining);onChange(next)}
 function patch(values:any){update(next=>Object.assign(next.droneTraining,values))}
 function initialize(){update(next=>Route.initialize(next))}
 function add(shape:string){
  let id='';
  const last=t.gates.at(-1);
  const source=d.entities.find((e:any)=>e.id===(last?.entityId||t.startEntityId));
  const from=last&&source?gatePose(source,last).center:source?.position;
  const to=d.entities.find((e:any)=>e.id===t.finishEntityId)?.position;
  const c=d.world.worldSize/2;
  const at=from&&to?[0,1,2].map(i=>Math.max(0,Math.min(c*2,(from[i]+to[i])/2))):[c,0,c];
  update(next=>{id=Route.place(next,shape,at)});
  (onSelect||onFocus)?.(id);
 }
 function pose(id:string,label:string){const entity=d.entities.find((e:any)=>e.id===id);if(!entity)return null;const locked=Core.isLocked(d,id)||Core.descendants(d,id).some((child:string)=>Core.isLocked(d,child));return <details><summary>{label}位置与朝向</summary><fieldset disabled={disabled||locked}>{['东向 X / m','底部高度 / m','南向 Z / m'].map((axis,i)=><Numeric key={axis} label={label+' '+axis} min={0} max={i===1?t.ceiling:d.world.worldSize} value={entity.position[i]} onChange={value=>update(next=>Core.transformEntity(next,id,{position:entity.position.map((x:number,j:number)=>j===i?value:x)}))}/>)}<Numeric label={label+' 朝向 / 度'} min={-360} max={360} step={5} value={entity.rotation*180/Math.PI} onChange={value=>update(next=>Core.transformEntity(next,id,{rotation:value*Math.PI/180}))}/></fieldset></details>}
 const hierarchy=React.useMemo(()=>Core.buildHierarchyIndex(d),[d]);
 const available=d.entities.filter((e:any)=>!hierarchy.isHidden(e.id)&&!hierarchy.drivingAgent(e.id));
 const current=available.find((e:any)=>e.id===selected);
 let validation=issues?.find(issue=>issue.severity==='error')?.message||'';
 if(t&&!issues)try{compileDraft(draftFromScene(d))}catch(e){validation=(e as Error).message}
 function move(index:number,to:number){update(next=>Route.reorder(next,index,to))}
 const palette=[...Object.entries(shapes),['obstacle','障碍'],['start','移起点'],['finish','移终点']];
 return <section className="se-training-settings" aria-label="场景训练配置"><style>{styles}</style>
 <h2>飞行路线</h2>
 {onNew&&<div className="se-course-new">
  <button disabled={disabled} onClick={onNew}>新建空白训练场</button>
  {onHistory&&<button disabled={disabled} onClick={onHistory}>试飞记录</button>}
 </div>}
 {children}
 {!t?<><p className="se-hint">在当前工程添加起点、单环和独立终点。已有场景对象会保留。</p>
 <button disabled={disabled} className="se-primary" onClick={initialize}>初始化训练路线</button></>:<>
 <fieldset disabled={disabled}>
 {onRoute&&<RoutePicker key={t.courseId} doc={d} commit={onRoute}/>}
 {onPlace&&<label>训练场环境<select aria-label="训练场环境" disabled={!hierarchy.byId.has(t.startEntityId)||hierarchy.isLocked(t.startEntityId)}
  value={fieldStyle(d)} onChange={e=>update(next=>setFieldStyle(next,e.target.value))}>
  <option value="plain">原场景</option><option value="track">标线跑道</option>
  <option value="valley">山谷草地</option><option value="airfield">山谷跑道 · 灯旗</option>
 </select></label>}
 {onPlace&&<>
  <h3>画布放置</h3>
  <div className="se-route-palette">{palette.map(([key,name])=>
   <button key={key} draggable={!disabled} aria-pressed={placing===key}
    disabled={validShape(key)&&t.gates.length>=64}
    onDragStart={e=>{e.dataTransfer.setData('application/3dbox-training',key);e.dataTransfer.effectAllowed='copy';onPlace(key)}}
    onDragEnd={()=>onPlace('')} onClick={()=>onPlace(placing===key?'':key)}>{name}</button>)}</div>
  <p className="se-hint">拖到画布，或选中工具后连续点击放置。Esc 退出。</p>
  {d.assets[hall.source.assetSha256]&&<p className="se-hint">简化碰撞场馆 · 入口开放，穿环后飞入终点球。</p>}
 </>}
 <h3>穿越顺序 · {t.gates.length} / 64</h3>
 {!t.gates.length&&<p className="se-hint">请放置第一件器材，或将已有静态对象加入路线。</p>}
 <ol className={'se-training-route'+(onPlace?' se-compact-route':'')}>
 {t.gates.map((g:any,i:number)=>{
  const e=hierarchy.byId.get(g.entityId);
  return <li key={g.entityId} data-selected={selected===g.entityId} draggable={!!onPlace&&!disabled}
   onDragStart={ev=>ev.dataTransfer.setData('application/3dbox-gate-id',g.entityId)}
   onDragOver={ev=>{if(ev.dataTransfer.types.includes('application/3dbox-gate-id'))ev.preventDefault()}}
   onDrop={ev=>{ev.preventDefault();if(!disabled)move(t.gates.findIndex((row:any)=>row.entityId===ev.dataTransfer.getData('application/3dbox-gate-id')),i)}}>
   <button aria-pressed={selected===g.entityId} onClick={()=>(onSelect||onFocus)?.(g.entityId)}>{i+1}. {e?.name||'对象已丢失'}</button>
   <div className="se-inline">
    <button aria-label={'上移训练器材 '+(i+1)} disabled={i===0} onClick={()=>move(i,i-1)}><ArrowUp size={14}/></button>
    <button aria-label={'下移训练器材 '+(i+1)} disabled={i===t.gates.length-1} onClick={()=>move(i,i+1)}><ArrowDown size={14}/></button>
    <button title="移出路线，保留原对象" aria-label={'解除器材引用 '+(i+1)} onClick={()=>patch({gates:t.gates.filter((_:any,j:number)=>j!==i)})}><Trash size={14}/></button>
   </div>
   {!onPlace&&<><GateFields gate={g} index={i} change={values=>update(n=>Object.assign(n.droneTraining.gates[i],values))}/>{pose(g.entityId,'器材 '+(i+1))}</>}
  </li>
 })}</ol>
 {onSelect&&<button disabled={!current||[t.startEntityId,t.finishEntityId].includes(selected)||t.gates.some((g:any)=>g.entityId===selected)||t.gates.length>=64} onClick={()=>patch({gates:[...t.gates,{entityId:selected,shape:'circle',clearance:[2.4,2.4]}]})}>将选中对象加入路线</button>}
 <div className="se-inline se-quick-gates">{Object.keys(shapes).map(role=><button key={role} disabled={t.gates.length>=64} onClick={()=>add(role)}><Plus size={14}/>{'添加训练'+shapes[role as keyof typeof shapes]}</button>)}</div>
 <p className="se-hint">训练用标准边框替代原器材和子模型。移出路线会恢复原对象。装饰不参与碰撞。</p>
 <details open={!onPlace}><summary>起点和终点</summary>
 {(['start','finish'] as const).map(role=><label key={role}>{role==='start'?'起点对象':'终点对象'}<select aria-label={role==='start'?'起点对象':'终点对象'} value={t[role+'EntityId']} onChange={e=>patch({[role+'EntityId']:e.target.value})}><option value="">请选择静态对象</option>{available.map((e:any)=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label>)}
 {pose(t.startEntityId,'起点')}{pose(t.finishEntityId,'终点')}
 <p className="se-hint">起点使用对象底部；器材与终点使用对象包围盒中心。对象朝向决定穿越方向：0° 为 −Z，90° 为 −X。</p>
 </details>
 <details><summary>边界与飞行参数</summary><Numeric label="训练边界高度 / m" min={2} max={100} value={t.ceiling} onChange={v=>patch({ceiling:v})}/><Numeric label="终点半径 / m" min={.5} max={5} value={t.finishRadius} onChange={v=>patch({finishRadius:v})}/><Numeric label="起飞高度 / m" min={.5} max={10} value={t.takeoffHeight} onChange={v=>patch({takeoffHeight:v})}/><Numeric label="训练时限 / 秒" min={10} max={240} step={10} value={t.timeLimitSeconds} onChange={v=>patch({timeLimitSeconds:v})}/><Numeric label="倒计时 / 秒" min={0} max={10} step={1} value={t.countdownSeconds} onChange={v=>patch({countdownSeconds:v})}/>{[['radius','机体半径 / m',.1,.6],['maxSpeed','最大速度 / m/s',.5,10],['maxAcceleration','加速度 / m/s²',1,20],['maxYawRate','偏航速度 / rad/s',.2,4]].map(([key,label,min,max])=><Numeric key={key} label={String(label)} min={Number(min)} max={Number(max)} value={t.drone[key]} onChange={v=>patch({drone:{...t.drone,[key]:v}})}/>)}</details>
 </fieldset>
 <DroneTrainingOptions value={t} disabled={disabled} onChange={settings=>update(next=>{next.droneTraining=settings})}/>
 {validation?<p className="se-training-error" role="alert">{validation}</p>:<p className="se-hint" role="status">配置检查通过 · {t.gates.length} 个器材与独立终点</p>}
 <div className="se-inline">{onLaunch&&<button className="se-primary" disabled={disabled||!!validation} onClick={onLaunch}><Play size={15}/>进入场景训练</button>}{onExport&&<button disabled={disabled||!!validation} onClick={onExport}><DownloadSimple size={15}/>导出训练工程包</button>}</div>
 </>}
 </section>;
}

function GateFields({gate:g,index,change}:{gate:any;index:number;change:(values:any)=>void}){
 const label='器材 '+(index+1);
 const [w,h]=g.clearance;
 return <>
  <label>器材形状<select aria-label="器材形状" value={g.shape} onChange={ev=>change({shape:ev.target.value,clearance:[w,ev.target.value==='square'?h:w]})}>
   {Object.entries(shapes).map(([key,name])=><option key={key} value={key}>{name}</option>)}
  </select></label>
  <Numeric label={label+' 净空宽度 / m'} min={.8} max={6} value={w} onChange={v=>change({clearance:[v,g.shape==='square'?h:v]})}/>
  {!!polygonSides(g.shape)&&<p className="se-hint">净空宽度为两条相对边之间的垂直距离。</p>}
  {g.shape==='square'&&<Numeric label={label+' 净空高度 / m'} min={.8} max={6} value={h} onChange={v=>change({clearance:[w,v]})}/>}
  <details><summary>器材中心偏移</summary><p className="se-hint">带悬杆的模型可沿局部轴校准通行中心，单位米。</p>
   {['X','Y','Z'].map((axis,k)=><Numeric key={axis} label={label+' 中心偏移 '+axis} min={-1000} max={1000} value={g.centerOffset?.[k]||0}
    onChange={v=>change({centerOffset:(g.centerOffset||[0,0,0]).map((n:number,l:number)=>l===k?v:n)})}/>)}
  </details>
 </>
}

export function GateInspector({doc,entity,commit,select,disabled}:{doc:any;entity:any;commit:(fn:(d:any)=>void)=>boolean;select:(id:string|null)=>void;disabled:boolean}){
 const t=doc.droneTraining;
 const i=t?.gates.findIndex((g:any)=>g.entityId===entity.id);
 if(i===undefined||i<0)return null;
 const gate=t.gates[i],id=entity.id;
 const shared=(doc.trainingRoutes||[]).filter((t:any)=>t.gates.some((g:any)=>g.entityId===id));
 const height=gatePose(entity,gate).center[1];
 function copy(){let next='';if(commit(d=>{next=Route.copyGate(d,id)}))select(next)}
 function remove(){if(commit(d=>Route.deleteGate(d,id)))select(null)}
 return <fieldset className="se-gate-inspector" disabled={disabled}>
  <h3>路线器材 {i+1} / {t.gates.length}</h3>
  {shared.length>0&&<p className="se-hint">与 {shared.map(Routes.routeName).join('、')} 共用位置和朝向。形状和净空仅影响当前路线。</p>}
  <p className="se-hint">净空决定通行尺寸，缩放底层模型不会改变开口。</p>
  <Numeric label="通行中心高度 / m" min={0} max={t.ceiling} value={Number(height.toFixed(4))}
   onChange={v=>commit(d=>Core.transformEntity(d,id,{position:[entity.position[0],entity.position[1]+v-height,entity.position[2]]}))}/>
  <GateFields gate={gate} index={i} change={values=>commit(d=>Object.assign(d.droneTraining.gates[i],values))}/>
  <details>
   <summary>{gate.suspensionHeight!==undefined?'吊点高度 · '+gate.suspensionHeight+' m':'悬吊设置'}</summary>
   <label className="se-check"><input type="checkbox" checked={gate.suspensionHeight!==undefined}
    onChange={event=>commit(d=>{
     const row=d.droneTraining.gates[i];
     if(event.target.checked)row.suspensionHeight=Number((t.ceiling-.3).toFixed(2));
     else delete row.suspensionHeight;
    })}/>安装吊杆和顶托</label>
   {gate.suspensionHeight!==undefined&&<>
    <Numeric label="吊点高度 / m" min={0} max={t.ceiling-.09} step={.01} value={gate.suspensionHeight}
     onChange={v=>commit(d=>{d.droneTraining.gates[i].suspensionHeight=v})}/>
    <p className="se-hint">吊点高度从地面算起。吊杆与顶托会参与当前路线的碰撞检测。</p>
   </>}
  </details>
  <div className="se-inline">
   <button onClick={()=>commit(d=>Route.flipGate(d,id))}>翻转穿越方向</button>
   <button disabled={t.gates.length>=64} onClick={copy}>复制到下一位</button>
   <button onClick={()=>commit(d=>d.droneTraining.gates.splice(i,1))}>移出路线</button>
   <button disabled={!!shared.length} title={shared.length?'其他路线仍在使用，请移出路线':undefined} onClick={remove}>删除器材</button>
  </div>
  <p className="se-hint">移出路线保留模型。删除器材会同时删除子对象，可撤销。</p>
 </fieldset>
}

function RoutePicker({doc,commit}:{doc:any;commit:(fn:(d:any)=>void)=>void}){
 const [action,setAction]=React.useState('');
 const current=doc.droneTraining,all=Routes.routes(doc);
 const [name,setName]=React.useState('');
 const used=new Set([current.startEntityId,current.finishEntityId,...current.gates.map((g:any)=>g.entityId)]);
 const choices=new Map<string,any>();
 for(const t of doc.trainingRoutes||[])for(const g of t.gates){
  if(!used.has(g.entityId)&&!choices.has(g.entityId))choices.set(g.entityId,g);
 }
 const invalid=!name.trim()||all.some((t:any)=>t!==current&&Routes.routeName(t)===name.trim());
 return <div className="se-route-switcher">
  <label>当前路线<select aria-label="当前路线" value={current.courseId} onChange={e=>commit(d=>Routes.activate(d,e.target.value))}>
   {all.map((t:any)=><option key={t.courseId} value={t.courseId}>{Routes.routeName(t)} · {t.gates.length} 件</option>)}
  </select></label>
  <div className="se-route-actions">
   <button aria-label="新建路线" onClick={()=>commit(d=>Routes.add(d,false))}>新建</button>
   <button aria-label="复制路线" onClick={()=>commit(d=>Routes.add(d,true))}>复制</button>
   <button aria-label="重命名路线" onClick={()=>{setName(Routes.routeName(current));setAction('rename')}}>改名</button>
   <button aria-label="删除路线" disabled={all.length<2} onClick={()=>setAction('delete')}>删除</button>
  </div>
  {action==='rename'&&<>
   <label>路线名称<input autoFocus maxLength={40} value={name} onChange={e=>setName(e.target.value)}/></label>
   {invalid&&<p role="alert">请使用非空且不重复的路线名。</p>}
   <button disabled={invalid} onClick={()=>{commit(d=>Routes.rename(d,name));setAction('')}}>保存路线名</button>
  </>}
  {action==='delete'&&<><p>删除「{Routes.routeName(current)}」的路线设置？场景对象与已保存版本会保留。</p>
   <button onClick={()=>commit(Routes.remove)}>确认删除路线</button></>}
  {action&&<button onClick={()=>setAction('')}>取消</button>}
  {all.length>1&&<p className="se-hint">共用场地和对象位置。每条路线分别保存顺序、净空、飞行和计分设置。</p>}
  {choices.size>0&&<label>复用其他路线器材<select aria-label="复用其他路线器材" value="" disabled={current.gates.length>=64} onChange={e=>{
   const row=choices.get(e.target.value);
   if(row)commit(d=>d.droneTraining.gates.push(Core.clone(row)));
  }}>
   <option value="">选择器材追加到路线</option>
   {[...choices].map(([id,g])=>{
    const e=doc.entities.find((v:any)=>v.id===id);
    return <option key={id} value={id}>{e?.name} · {shapes[g.shape as keyof typeof shapes]} · {e?.position.map((n:number)=>Number(n.toFixed(1))).join(', ')}</option>
   })}
  </select></label>}
 </div>
}
