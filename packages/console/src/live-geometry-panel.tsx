import React,{useRef,useState,useEffect} from 'react';
import {BoundingBox} from '@phosphor-icons/react';
import {geometryBlock,geometryMessage,validGeometryRequest,type GeometryContext,type GeometryRequest,type GeometryResult,type Obstacle} from './live-geometry';
type Props={context?:GeometryContext;submit:(key:string,mode:'preview'|'apply',q:GeometryRequest)=>Promise<GeometryResult>;live:()=>void;global:()=>void;pause:()=>void};
const values=(o?:Obstacle)=>({id:o?.id??'obstacle-live',x:String(o?.x??40),y:String(o?.y??40),w:String(o?.w??6),h:String(o?.h??6),height:String(o?.height??4)});
export function LiveGeometryPanel({context:c,submit,live,global,pause}:Props){
 const [op,setOp]=useState<'add'|'replace'|'remove'>('add'),[draft,setDraft]=useState(values()),[stage,setStage]=useState<{input:GeometryRequest;obstacles:Obstacle[];replanned:number}|null>(null),[pending,setPending]=useState(false),[feedback,setFeedback]=useState(''),[error,setError]=useState(false),[uncertain,setUncertain]=useState(false);
 const alive=useRef(true);useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);if(!c)return null;
 const block=geometryBlock(c),disabled=pending||!!block,hidden=['read_only','imported_replay','agent_view'].includes(block??''),stale=stage&&(stage.input.expectedRevision!==c.revision||stage.input.expectedGeometryRevision!==c.geometryRevision),chosen=c.obstacles.find(o=>o.id===draft.id);
 const change=(v:Partial<typeof draft>)=>{setDraft(d=>({...d,...v}));setStage(null);setFeedback('');setUncertain(false)};
 function request():GeometryRequest{const id=draft.id,obstacle={id,...Object.fromEntries(['x','y','w','h','height'].map(k=>[k,draft[k as keyof typeof draft].trim()?Number(draft[k as keyof typeof draft]):NaN]))} as Obstacle;return {requestId:'geometry-'+(typeof crypto.randomUUID==='function'?crypto.randomUUID():Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('')),expectedRevision:c!.revision,expectedGeometryRevision:c!.geometryRevision,operations:[op==='remove'?{op,id}:{op,id,obstacle}]}}
 async function send(mode:'preview'|'apply'){
  if(!c||disabled||mode==='apply'&&!stage)return;const input=mode==='apply'?stage!.input:request();if(!validGeometryRequest(input,c.size)){setError(true);setFeedback(geometryMessage('invalid_geometry_edit'));return}
  setPending(true);setError(false);setFeedback(mode==='preview'?'正在检查占用与路线…':'正在提交障碍编辑…');
  try{const result=await submit(c.key,mode,input);if(!alive.current)return;setError(!result.ok);setUncertain(!!result.uncertain);if(result.ok){if(mode==='preview'){setStage({input,obstacles:result.obstacles!,replanned:result.replanned??0});setFeedback('预览检查通过，请核对范围后应用。')}else{setStage(null);setFeedback(`障碍编辑已应用 · 几何版本 ${result.geometryRevision??c.geometryRevision+1}。`)}}else{setFeedback(geometryMessage(result.reason));if(mode==='preview')setStage(null)}}catch{if(alive.current){setError(true);setFeedback(geometryMessage(mode==='preview'?'preview_failed':'request_failed'));setUncertain(mode==='apply')}}finally{if(alive.current)setPending(false)}
 }
 const proposed=stage?.obstacles??c.obstacles,changed=stage?.input.operations[0],display=proposed.find(o=>o.id===changed?.id);
 return <section className="mc-live-geometry" aria-label="静态障碍编辑">
  <div className="mc-assignment-heading"><BoundingBox size={18}/><h2 tabIndex={-1}>静态障碍编辑</h2><span>T+{c.tick} · 几何版本 {c.geometryRevision}</span></div>
  <p>暂停后添加、移动、调整或删除矩形障碍。先预览占用与绕行检查，再应用到当前世界。</p>
  {block&&!(block==='busy'&&pending)&&<p className="mc-geometry-notice">{geometryMessage(block)} {block==='world_running'&&<button type="button" className="mc-pill" onClick={pause}>暂停世界</button>}{block==='history_view'&&<button type="button" className="mc-pill" onClick={live}>返回实时视图</button>}{block==='agent_view'&&<button type="button" className="mc-pill" onClick={global}>返回全局视图</button>}</p>}
  {!hidden&&<div className="mc-geometry-layout">
   <form onSubmit={e=>{e.preventDefault();void send('preview')}}><fieldset disabled={disabled||uncertain}>
    <label>编辑操作<select aria-label="编辑操作" value={op} onChange={e=>{const value=e.target.value as typeof op;setOp(value);setDraft(values(value==='add'?undefined:c.obstacles[0]));setStage(null);setFeedback('')}}><option value="add">添加障碍</option><option value="replace" disabled={!c.obstacles.length}>修改障碍</option><option value="remove" disabled={!c.obstacles.length}>删除障碍</option></select></label>
    {op==='add'?<label>障碍标识<input aria-label="障碍标识" value={draft.id} maxLength={64} onChange={e=>change({id:e.target.value})} autoComplete="off" spellCheck={false}/></label>:<label>选择障碍<select aria-label="选择障碍" value={chosen?.id??''} onChange={e=>change(values(c.obstacles.find(o=>o.id===e.target.value)))}><option value="" disabled>请选择障碍</option>{c.obstacles.map(o=><option key={o.id} value={o.id}>{o.id}</option>)}</select></label>}
    {op!=='remove'&&<div className="mc-geometry-fields">{(['x','y','w','h','height'] as const).map((key,i)=><label key={key}>{['X 坐标（米）','Y 坐标（米）','宽度（米）','长度（米）','高度（米）'][i]}<input type="number" min={i<2?0:.1} max={key==='height'?1000:c.size} step="any" value={draft[key]} onChange={e=>change({[key]:e.target.value})}/></label>)}</div>}
    <button type="submit" className="mc-pill" disabled={pending}>{pending?'处理中…':'预览编辑'}</button>
   </fieldset>
   {stage&&<div className="mc-geometry-confirm"><p>{op==='remove'?`将删除 ${draft.id}`:`${op==='add'?'将添加':'将修改'} ${draft.id}`} · {stage.replanned} 台设备需要重新规划路线。</p><p>同步更新碰撞、导航和观测，并写入运行记录。{op==='replace'&&'尺寸变化时，导入模型将显示为碰撞代理。'}</p>
    {stale&&!uncertain&&<p className="mc-geometry-notice">快照已变化，请重新预览后再应用。</p>}
    <button type="button" className="mc-pill violet" disabled={disabled||!!stale&&!uncertain} onClick={()=>void send('apply')}>{uncertain?'重试核对同一提交':'应用到当前世界'}</button>
    {uncertain&&<button type="button" className="mc-pill" disabled={pending} onClick={()=>{setStage(null);setUncertain(false);setFeedback('请先核对当前障碍与事件，再开始新编辑。');setError(false)}}>结束核对</button>}
   </div>}
   <p className={'mc-geometry-feedback'+(error?' is-error':'')} role={error?'alert':'status'} aria-live="polite">{feedback}</p>
   </form>
   <figure className="mc-geometry-map"><svg viewBox={`-3 -3 ${c.size+6} ${c.size+6}`} role="img" aria-label={stage?'障碍编辑预览图':'当前静态障碍平面图'}><rect className="map-boundary" width={c.size} height={c.size}/>{c.obstacles.map(o=><rect key={o.id} className={changed?.id===o.id?'map-previous':'map-obstacle'} x={o.x} y={o.y} width={o.w} height={o.h}/>)}{display&&<rect className="map-proposed" x={display.x} y={display.y} width={display.w} height={display.h}/>} {c.agents.map(a=><circle key={a.id} className="map-agent" cx={a.x} cy={a.y} r={1.1}><title>{a.id}</title></circle>)}</svg><figcaption>俯视图 · 范围 0–{c.size} 米<br/>灰色：当前障碍 · 紫色：预览范围 · 蓝色：设备</figcaption></figure>
  </div>}
  <p className="mc-geometry-footnote">每次编辑会保留历史快照。首批支持平地静态矩形；建设设施、高度场和水域场景暂不支持。</p>
 </section>;
}
