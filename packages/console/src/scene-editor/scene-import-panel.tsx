import React,{useRef,useState} from 'react';
import {UploadSimple,Check,X,Crosshair} from '@phosphor-icons/react';

const kinds:Record<string,string>={group:'对象组',decoration:'装饰模型',obstacle:'障碍设施',agent:'移动设备',warehouse:'仓储资源点',site:'维修资源点',sensor:'固定传感器',risk:'风险区域',terrain:'地表区域',waypoint:'作业锚点'};
export function SceneImportPanel({pending,preview,sources,busy,onChoice,onLayout,onSource,onMapping,onFocus,onCancel,onApply}:{pending:any;preview:any;sources:any;busy:boolean;onChoice:(key:string,value:any)=>void;onLayout:(layout:any)=>void;onSource:(id:string)=>void;onMapping:(file:File)=>void;onFocus:(id:string)=>void;onCancel:()=>void;onApply:()=>void}){
 const input=useRef<HTMLInputElement>(null),[search,setSearch]=useState('');
 const rows=preview.changes.filter((row:any)=>!search||row.name.toLowerCase().includes(search.toLowerCase())||row.key.toLowerCase().includes(search.toLowerCase()));
 const count=(status:string)=>preview.changes.filter((row:any)=>row.status===status).length;
 return <section className="se-scene-import" aria-label="整场景导入预览">
  <div className="se-section-head"><h2>整场景导入预览 <span>{pending.analysis.name}</span></h2><button type="button" onClick={onCancel}><X size={15}/>取消导入</button><button type="button" className="se-primary" disabled={busy||preview.issues.some((i:any)=>i.severity==='error')} onClick={onApply}><Check size={15}/>应用到草稿</button></div>
  <p className="se-hint">画布正在预览导入结果，当前草稿尚未修改。新增 {count('新增')} · 更新 {count('更新')} · 冲突 {count('存在冲突')} · 源已移除 {count('源已移除')}</p>
  <fieldset disabled={busy} className="se-import-settings">
   <label>导入方式<select aria-label="整场景导入方式" value={pending.plan.source?'existing:'+pending.plan.sourceId:'new'} onChange={e=>onSource(e.target.value==='new'?'new':e.target.value.slice(9))}><option value="new">作为新的导入来源</option>{Object.entries(sources??{}).map(([id,source]:any)=><option key={id} value={'existing:'+id}>更新 {source.label} · {id.slice(-6)}</option>)}</select></label>
   <label>整体比例<input type="number" value={pending.layout.scale} min={.000001} max={1000} step={.01} onChange={e=>{if(Number.isFinite(e.target.valueAsNumber))onLayout({...pending.layout,scale:e.target.valueAsNumber})}}/></label>
   {['放置 X','放置高度','放置 Z'].map((label,i)=><label key={label}>{label}<input type="number" value={Number(pending.layout.offset[i].toFixed(4))} step={1} onChange={e=>{if(Number.isFinite(e.target.valueAsNumber)){const offset=[...pending.layout.offset];offset[i]=e.target.valueAsNumber;onLayout({...pending.layout,offset})}}}/></label>)}
   <button type="button" onClick={()=>input.current?.click()}><UploadSimple size={14}/>载入场景映射</button>
   <input hidden type="file" ref={input} data-import="mapping" accept=".json" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)onMapping(file)}}/>
  </fieldset>
  <div className="se-import-search"><label>筛选节点<input value={search} placeholder="节点名称或稳定标识" onChange={e=>setSearch(e.target.value)}/></label><span>位置和模型按来源更新；网页中的任务、类型和参数默认保留。</span></div>
  {pending.analysis.warnings.map((message:string,i:number)=><p className="se-import-warning" key={i}>{message}</p>)}
  {preview.issues.map((issue:any,i:number)=><p className="se-import-error" role="alert" key={i}>{issue.message}</p>)}
  <div className="se-import-rows" role="list" aria-label="待导入节点">
   {rows.map((row:any)=><div role="listitem" className={'se-import-row'+(row.removed?' removed':'')} key={row.key} data-node-key={row.key}>
    <label className="se-import-node" style={{paddingLeft:Math.min(row.depth,8)*10}}><input type="checkbox" checked={row.included} disabled={busy||row.removed} aria-label={'导入 '+row.name} onChange={e=>onChoice(row.key,{include:e.target.checked})}/><span><b>{row.name}</b><small>{row.identity==='stable'?'稳定标识 · '+row.key:'无稳定标识 · 更新时需映射'}</small></span></label>
    <span className={'se-import-status'+(row.status==='存在冲突'?' conflict':'')}>{row.status}</span>
    {row.removed?<label className="se-import-resolution">源删除处理<select value={pending.choices[row.key]?.remove?'delete':'keep'} disabled={busy} aria-label={row.name+'的源删除处理'} onChange={e=>onChoice(row.key,{remove:e.target.value==='delete'})}><option value="keep">保留网页对象</option><option value="delete">删除（需无引用）</option></select></label>:<label className="se-import-kind">仿真类型<select value={row.kind} disabled={busy||!row.included} aria-label={row.name+'的导入类型'} onChange={e=>onChoice(row.key,{kind:e.target.value})}>{Object.entries(kinds).map(([kind,name])=><option key={kind} value={kind}>{name}</option>)}</select></label>}
    {!row.removed&&row.status==='存在冲突'&&<label className="se-import-resolution">{row.conflicts.join('、')}冲突<select value={pending.choices[row.key]?.resolve??'local'} disabled={busy} aria-label={row.name+'的冲突处理'} onChange={e=>onChoice(row.key,{resolve:e.target.value})}><option value="local">保留网页改动</option><option value="source">采用 Blender 改动</option></select></label>}
    {!row.removed&&pending.plan.source&&<label className="se-check se-import-config"><input type="checkbox" checked={pending.choices[row.key]?.sourceConfig??false} disabled={busy||!row.included} aria-label={row.name+'采用源参数'} onChange={e=>onChoice(row.key,{sourceConfig:e.target.checked})}/>采用源参数</label>}
    <button type="button" className="se-import-focus" title={'定位 '+row.name} aria-label={'定位导入节点 '+row.name} onClick={()=>onFocus(row.entityId)}><Crosshair size={15}/></button>
   </div>)}
   {!rows.length&&<p className="se-hint">没有匹配的节点。</p>}
  </div>
 </section>;
}
