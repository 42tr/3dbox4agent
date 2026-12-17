import React,{useState} from 'react';
import {Cube,TreeStructure,Truck,Broadcast,MapPin,Warehouse,Wrench,Warning,Mountains,Wall,SidebarSimple,ArrowsClockwise,Crosshair} from '@phosphor-icons/react';

const groups=[
 ['设备','agent','sensor'],['设施','obstacle','decoration','group','waypoint'],
 ['区域','risk','terrain'],['资源','warehouse','site']
];
const icons:Record<string,typeof Cube>={group:TreeStructure,agent:Truck,sensor:Broadcast,waypoint:MapPin,warehouse:Warehouse,site:Wrench,risk:Warning,terrain:Mountains,obstacle:Wall};
export function Palette({labels,disabled,add}:{labels:Record<string,string>;disabled:boolean;add:(kind:string)=>void}){
 return <div className="se-palette">{groups.map(([name,...kinds])=>
  <div key={name} role="group" aria-label={name}><small>{name}</small>
   {kinds.map(kind=>{
    const Icon=icons[kind]??Cube;
    return <button type="button" key={kind} disabled={disabled} draggable={!disabled}
     onDragStart={e=>e.dataTransfer.setData('application/3dbox-object',JSON.stringify({kind}))}
     onClick={()=>add(kind)}><Icon size={15}/>{labels[kind]}</button>;
   })}
  </div>)}</div>;
}

export function usePanels(){
 const [sizes,setSizes]=useState<Record<string,number>>({});
 const [hidden,setHidden]=useState<Record<string,boolean>>({});
 function divider(side:'left'|'right'){
  const left=side==='left',name=left?'资源栏':'属性栏';
  const resize=(value:number)=>setSizes(prev=>({...prev,[side]:Math.max(210,Math.min(420,Math.round(value)))}));
  return <div className={'se-divider se-'+side} role="separator" aria-orientation="vertical" aria-label={'调整'+name}
   tabIndex={0} aria-valuemin={210} aria-valuemax={420} aria-valuenow={sizes[side]??(left?250:285)}
   onKeyDown={e=>{
    if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;
    e.preventDefault();resize((sizes[side]??(left?250:285))+((e.key==='ArrowRight')===left?12:-12));
   }}
   onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
   onPointerMove={e=>{
    if(!e.currentTarget.hasPointerCapture(e.pointerId))return;
    const rect=e.currentTarget.parentElement!.getBoundingClientRect();
    resize(left?e.clientX-rect.left:rect.right-e.clientX);
   }}/>;
 }
 function toggle(side:'left'|'right'){
  const label=(hidden[side]?'展开':'收起')+(side==='left'?'资源栏':'属性栏');
  return <button className="se-panel-toggle" title={label} aria-label={label} aria-expanded={!hidden[side]}
   onClick={()=>setHidden(prev=>({...prev,[side]:!prev[side]}))}><SidebarSimple size={17} style={{transform:side==='right'?'scaleX(-1)':undefined}}/></button>;
 }
 const style={'--left':hidden.left?'0px':(sizes.left??250)+'px','--right':hidden.right?'0px':(sizes.right??285)+'px'} as React.CSSProperties;
 return {style,hidden,divider,toggle,reveal:(side='right')=>setHidden(prev=>({...prev,[side]:false}))};
}

export function ViewActions({viewport,id}:{viewport:React.RefObject<any>;id?:string}){
 return <div className="se-view-actions">
  <svg viewBox="-34 -34 68 68" width="64" height="64" aria-label="坐标方向" role="img">
   {['X','Y','Z'].map((axis,i)=><g key={axis} stroke={['#ff908d','#71ebbb','#89baff'][i]}>
    <line strokeWidth="2.5"/><text fontSize="12" textAnchor="middle" dominantBaseline="middle">{axis}</text>
   </g>)}
  </svg>
  <button title="视角复位" aria-label="视角复位" onClick={()=>viewport.current?.reset()}><ArrowsClockwise size={17}/></button>
  <button title={id?'聚焦选中对象':'请先选择对象'} aria-label="聚焦选中对象" disabled={!id} onClick={()=>viewport.current?.focus(id)}><Crosshair size={17}/></button>
 </div>;
}

export function ActionMenu({label,primary,children}:{label:string;primary:React.ReactNode;children:React.ReactNode}){
 const [open,setOpen]=useState(false);
 const trigger=React.useRef<HTMLButtonElement>(null);
 function close(){setOpen(false);trigger.current?.focus()}
 return <div className="se-split" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setOpen(false)}}
  onKeyDown={e=>{if(e.key==='Escape'&&open){e.stopPropagation();close()}}}>
  {primary}
  <button aria-label={label+'选项'} aria-expanded={open} ref={trigger} onClick={()=>setOpen(!open)}>▾</button>
  {open&&<div className="se-options" onClick={close}>{children}</div>}
 </div>;
}
