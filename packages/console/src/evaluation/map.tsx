import Core from '../../../scene-core/src/index.js';
import {describe,locationOf,zoneOf,type Draft,type Library,type Issue} from './model';

type Props={d:Draft;lib:Library;world?:any;point?:[number,number];conflicts?:Issue[];hint?:string;set?:(point:[number,number])=>void};
export function TargetMap({d,lib,world,point,set,conflicts=[],hint="点图改用坐标 · X 向右，Z 向下"}:Props){
  const {width}=lib;
  const {jobs}=describe(d,lib);
  const zone=zoneOf(d,lib);
  const r=width/65;
  return <div className="ev-map">
    <svg viewBox={`0 0 ${width} ${width}`} role="img" aria-label="场景俯视图，横向为 X，纵向为 Z"
      style={{cursor:set?'crosshair':'default'}} onClick={e=>{
        if(!set)return;
        const box=e.currentTarget.getBoundingClientRect();
        const position=(v:number)=>Math.min(width,Math.max(0,Math.round(10*v*width/box.width)/10));
        set([position(e.clientX-box.left),position(e.clientY-box.top)]);
      }}>
      {[1,2,3,4].map(i=><path key={i} d={`M 0 ${i*width/5} h ${width} M ${i*width/5} 0 v ${width}`} stroke="#273549" strokeWidth={r/5}/>)}
      {lib.targets.filter(e=>e.kind==='obstacle').map(e=>{
        const {x,y,w,h}=Core.bounds(e);
        return <rect key={e.id} x={x} y={y} width={w} height={h} fill="#687c94"><title>{e.name}</title></rect>;
      })}
      {zone&&<circle cx={zone.center[0]} cy={zone.center[1]} r={Math.max(0,zone.radius)} fill="#ff785b42" stroke="#ff977c" strokeWidth={r/2}/>}
      {jobs.filter(t=>d.jobs.includes(t.id)).map(t=>{
        const p=locationOf(lib,t.target_entity_id,t.target);
        return p&&<circle key={t.id} cx={p[0]} cy={p[1]} r={r} fill={conflicts.some(i=>i.jobId===t.id)?'#ff826b':'#d4c1ff'}><title>{t.name}</title></circle>;
      })}
      {lib.devices.filter(a=>d.devices.includes(a.id)).map(a=>
        <rect key={a.id} x={(world?.agents.find((v:any)=>v.id===a.id)?.x??a.position[0])-r} y={(world?.agents.find((v:any)=>v.id===a.id)?.y??a.position[2])-r} width={2*r} height={2*r} fill={conflicts.some(i=>i.entityId===a.id)?'#ff826b':'#5ee2bc'}><title>{a.name}</title></rect>)}
      {point&&<g transform={`translate(${point[0]} ${point[1]})`} stroke="#fff" fill="none" strokeWidth={r/2}>
        <circle r={2*r}/><path d={`M 0 ${-3*r} v ${6*r} M ${-3*r} 0 h ${6*r}`}/>
      </g>}
    </svg>
    {hint&&<small>{hint}</small>}
    <small><span>■</span> 授权设备　<span>●</span> 作业　灰色为障碍物{conflicts.some(e=>e.jobId||e.entityId)&&'　红色为冲突'}</small>
  </div>;
}
