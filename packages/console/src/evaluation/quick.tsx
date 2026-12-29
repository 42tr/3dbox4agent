import {useState} from 'react';
import {ArrowRight,CheckCircle,Crosshair,Plus,SlidersHorizontal,WarningCircle,X} from '@phosphor-icons/react';
import Core from '../../../scene-core/src/index.js';
import {bind,describe,locationOf,survey,type Entity,type Library} from './model';
import type {EditorProps} from './graph';

const coordinates=(p?:number[])=>p?p.map(n=>Number(n.toFixed(1))).join(', '):'目标已失效';

// A building's centre is impassable. Choose an outside face toward the rover and
// keep that coordinate explicit. Calibration will still check reachability.
function approach(lib:Library,building:Entity,vehicle:Entity){
  const b=Core.bounds(building);
  const x=b.x+b.w/2,z=b.y+b.h/2;
  const obstacles=lib.targets.filter(t=>t.kind==='obstacle').map(t=>Core.bounds(t));
  const distance=([px,pz]:number[])=>Math.hypot(px-vehicle.position[0],pz-vehicle.position[2]);
  return [[b.x-1.5,z],[b.x+b.w+1.5,z],[x,b.y-1.5],[x,b.y+b.h+1.5]]
    .map(([px,pz])=>[Math.round(10*px)/10,Math.round(10*pz)/10] as [number,number])
    .filter(([px,pz])=>px>=0&&pz>=0&&px<=lib.width&&pz<=lib.width&&
      !obstacles.some(o=>px>=o.x&&px<=o.x+o.w&&pz>=o.y&&pz<=o.y+o.h))
    .sort((a,b)=>distance(a)-distance(b))[0];
}

export function useAuthoring(editor:EditorProps){
  const {lib,d,modify}=editor;
  const {instruction,jobs}=describe(d,lib);
  const simple=d.mode==='goals'&&!d.pair.length&&!d.last&&!d.exclusion&&!d.when&&!d.gate&&!d.start;
  const devices=lib.devices.filter(a=>d.devices.includes(a.id));
  const selectedJobs=d.jobs.map(id=>jobs.find(t=>t.id===id));
  const available=lib.targets.filter(t=>!selectedJobs.some(j=>j?.target_entity_id===t.id));
  const [enterPoint,showPoint]=useState(false);
  const [message,tell]=useState('');
  const canAdd=simple&&devices.length>0&&d.jobs.length<12&&d.extra.length<100;
  function toggle(id:string){
    if(!simple)return;
    const remove=d.devices.includes(id);
    if(!remove&&d.devices.length>=8)return tell('最多可授权 8 台设备。');
    modify(v=>{v.devices=remove?v.devices.filter(key=>key!==id):[...v.devices,id]});
    tell(remove?'已取消授权。':'已授权，可在场景中添加目标。');
  }
  function add(object?:Entity,point?:[number,number]){
    if(!simple)return;
    if(!canAdd)return tell(devices.length?'已达上限，请在高级设置中调整。':'请先选择一台巡检车。');
    if(object&&selectedJobs.some(t=>t?.target_entity_id===object.id))return tell('该对象已加入目标，可在右侧编辑或移除。');
    const item=survey(d,lib,object);
    if(object?.kind==='obstacle'){
      point=approach(lib,object,devices[0]);
      if(!point)return tell('建筑四周无法放置巡检点，请直接在空地上选点。');
      delete item.target_entity_id;
      item.name=item.name.slice(0,42)+' · 外侧';
    }
    if(point){
      if(point.some(n=>n<0||n>lib.width))return tell('请在场景边界内选择巡检点。');
      if(selectedJobs.some(t=>t&&locationOf(lib,t.target_entity_id,t.target)?.every((n,i)=>n===point![i])))return tell('这个坐标已加入目标。');
      item.target=point;
    }
    const names=new Set(jobs.map(j=>j.name));
    for(let i=2;names.has(item.name);i++)item.name=item.name.slice(0,40).replace(/ · \d+$/,'')+' · '+i;
    modify(v=>{v.extra.push(item);bind(v,v.jobs.length,item.id)});
    showPoint(false);
    tell(object?.kind==='obstacle'?'已在建筑外侧添加固定坐标 '+coordinates(point)+'，移动建筑后请复查。':'已添加「'+item.name+'」。');
  }
  function pick(id:string|null,point?:[number,number]){
    if(!simple)return;
    if(!id){if(point)add(undefined,point);return}
    const driver=Core.buildHierarchyIndex(lib.document).drivingAgent(id);
    if(driver){
      if(lib.devices.some(a=>a.id===driver.id))toggle(driver.id);
      else tell('该设备不满足巡检条件，请在设备列表中查看原因。');
      return;
    }
    const target=lib.targets.find(t=>t.id===id);
    if(target)add(target);
  }
  return {instruction,jobs,selectedJobs,simple,devices,available,enterPoint,showPoint,message,tell,canAdd,toggle,add,pick};
}

type Props={
  editor:EditorProps; author:ReturnType<typeof useAuthoring>; insertVehicle?:()=>string|undefined;
  advanced:()=>void; check:()=>void; start:()=>void; focus:(point:number[])=>void;
};
export function QuickTest({editor,author,insertVehicle,advanced,check,start,focus}:Props){
  const {d,lib,errors,modify,select,locate,selected}=editor;
  const {instruction,jobs,selectedJobs,simple,available,enterPoint,showPoint,tell,canAdd,toggle,add}=author;
  const others=(lib.document.entities as Entity[]).filter(e=>e.kind==='agent'&&!lib.devices.includes(e));
  const [target,choose]=useState(selected);
  const choice=available.find(t=>t.id===target)||available[0];
  function addDevice(){
    const id=insertVehicle?.();
    if(!id)return tell('无法新增设备，请返回场景检查对象数量和编辑状态。');
    modify(v=>{v.devices=[id]});
    tell('巡检车已加入场景并授权。点击建筑或地面添加目标。');
  }
  return <>
    <div className="wb-scroll ev-quick">
      <div className="ev-line ev-wrap"><h2>{simple?'定义任务':'核对任务'}</h2><span className="ev-grow"/>
        <button className="ev-text" onClick={advanced}><SlidersHorizontal/>高级设置</button></div>
      {!simple&&<p>已保留原有规则，可进入高级设置修改，或<button className="ev-text" onClick={start}>另建简单题</button>。</p>}
      <label>试题名称<input maxLength={60} value={d.name} onChange={e=>modify(v=>{v.name=e.target.value})}/></label>
      <div className="ev-line"><h3>授权设备</h3><span className="ev-grow"/><small>已选 {author.devices.length} 台</small></div>
      <div className="ev-stack ev-pickers">
        {lib.devices.map(a=><label className="ev-check" key={a.id}>
          <input type="checkbox" checked={d.devices.includes(a.id)}
            disabled={!simple||(!d.devices.includes(a.id)&&d.devices.length>=8)} onChange={()=>toggle(a.id)}/>
          {a.name}<small>{a.config.role} · {coordinates([a.position[0],a.position[2]])}</small></label>)}
        {others.map(a=><div className="ev-line ev-wrap" key={a.id}><span>{a.name}</span><small>
          {a.config?.mobility!=='ground'?'非地面设备':!a.config?.capabilities?.includes('survey')?'缺少巡检能力':'出生点随机'}</small>
          <button className="ev-text" onClick={()=>locate(a.id)}><Crosshair/>定位设备</button></div>)}
      </div>
      {!lib.devices.length&&simple&&<button className="wb-add" disabled={!insertVehicle} onClick={addDevice}><Plus/>在场景添加巡检车</button>}
      <div className="ev-line"><h3>巡检目标</h3><span className="ev-grow"/><small>已选 {d.jobs.length} 项</small></div>
      {!!d.jobs.length&&<div className="ev-stack ev-pickers">{selectedJobs.map((t,i)=>{
        const point=t&&locationOf(lib,t.target_entity_id,t.target);
        const conflict=t&&errors.some(e=>e.jobId===t.id);
        return <div key={i} className="ev-line ev-point" data-conflict={conflict}>
          <button className="ev-text wb-index" disabled={!point} aria-label={'定位目标 '+(i+1)} onClick={()=>point&&focus(point)}>{i+1}</button>
          <span className="ev-grow">{t?.name||'引用失效'}<small>{coordinates(point)}{t&&' · 作业 '+t.duration+' 步'}</small></span>
          {t&&d.extra.includes(t)&&<button className="ev-text" onClick={()=>select(`edit-${t.id}`)}>编辑</button>}
          {simple&&<button className="ev-icon" aria-label={'移除目标 '+(i+1)} onClick={()=>{modify(v=>bind(v,i,''));tell('')}}><X/></button>}
        </div>;
      })}</div>}
      {simple&&<>
        {available.length>0&&<div className="ev-line">
          <select aria-label="目标对象" value={choice.id} onChange={e=>choose(e.target.value)}>{available.map(t=>
            <option key={t.id} value={t.id}>{t.name} · {coordinates([t.position[0],t.position[2]])}</option>)}</select>
          <button disabled={!canAdd} onClick={()=>add(choice)}><Plus/>加入目标</button></div>}
        {enterPoint&&canAdd?<form className="ev-stack" onSubmit={e=>{
          e.preventDefault();
          const values=new FormData(e.currentTarget);
          add(undefined,[Number(values.get('x')),Number(values.get('z'))]);
        }}>
          <div className="ev-line">
            <label>东向 X（米）<input autoFocus name="x" type="number" required min={0} max={lib.width} step={0.1}/></label>
            <label>南向 Z（米）<input name="z" type="number" required min={0} max={lib.width} step={0.1}/></label>
          </div>
          <div className="ev-line ev-wrap"><small>范围 0 至 {lib.width} 米</small><span className="ev-grow"/>
            <button type="button" onClick={()=>showPoint(false)}>取消</button>
            <button type="submit"><Plus/>确认添加</button></div>
        </form>:<div className="ev-line ev-wrap">
          <button className="ev-text" disabled={!canAdd} onClick={()=>showPoint(true)}><Plus/>添加坐标点</button>
          {jobs.some(t=>!d.jobs.includes(t.id))&&<details><summary>从已有作业选择</summary>
            {jobs.filter(t=>!d.jobs.includes(t.id)).map(t=><button key={t.id} disabled={!canAdd}
              onClick={()=>modify(v=>bind(v,v.jobs.length,t.id))}>{t.name}</button>)}</details>}
        </div>}
      </>}
      {simple&&!!d.jobs.length&&<label>验收条件<select value={d.minimum} onChange={e=>modify(v=>{v.minimum=Number(e.target.value)})}>
        {d.jobs.map((_,i)=><option key={i} value={i+1}>{i+1===d.jobs.length?'完成全部 '+d.jobs.length+' 项':'至少完成 '+(i+1)+' 项'}</option>)}
      </select></label>}
      <label>任务说明（Agent 可见）<textarea rows={2} maxLength={500} value={d.context} placeholder="可选，补充执行偏好。评分依据上方验收条件。"
        onChange={e=>modify(v=>{v.context=e.target.value})}/></label>
      {errors.map((e,i)=><button className="ev-rule" key={i} onClick={()=>e.entityId?locate(e.entityId):select(e.pin)}>
        {e.entityId?<Crosshair/>:<ArrowRight/>}{e.text}{e.entityId&&' 定位对象'}</button>)}
      <details className="wb-more"><summary>Agent 将看到的任务</summary><p>{d.jobs.length?instruction:'添加巡检目标后自动生成题面。'}</p></details>
    </div>
    <footer className="wb-next ev-line ev-wrap">
      {errors.length?<span className="ev-warning"><WarningCircle/> {errors.length} 项待处理</span>:<span className="ev-good"><CheckCircle/>本地检查通过</span>}
      <span className="ev-grow"/>
      <button className="ev-primary" disabled={!!errors.length} onClick={check}>去校题 <ArrowRight/></button>
    </footer>
  </>;
}
