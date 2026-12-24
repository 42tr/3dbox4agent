import React,{useState} from 'react';
import {ArrowRight} from '@phosphor-icons/react';
import {type Draft,type Library,uniq} from './model';

type Kind='device'|'task'|'gate'|'target'|'watch';
type Row={kind:Kind;id:string;name:string;detail?:string};
const tags={device:'授权设备',task:'作业',gate:'开放条件',target:'目标',watch:'监听设备'};
const key=(kind:Kind,id:string)=>kind+'_'+id;
const source=(lib:Library)=>({
  device:lib.devices,task:lib.tasks,gate:lib.gates,target:lib.targets,
  watch:lib.document.entities.filter((e:any)=>e.kind==='agent'),
});
function detail(kind:Kind,item:any,lib:Library){
  if(!item)return '';
  if(kind==='gate')return JSON.stringify(item.conditions);
  const point=item.target_entity_id?lib.targets.find(e=>e.id===item.target_entity_id)?.position:item.position;
  const pos=point?[point[0],point[2]]:item.target;
  const location=pos?'('+pos.map((n:number)=>Number(n.toFixed(2))).join(', ')+')':'';
  return [location,item.role||item.config?.role,item.duration&&item.duration+' 步',item.config?.speed&&'速度 '+item.config.speed].filter(Boolean).join(' · ');
}
export function refs(d:Draft,lib:Library):Row[]{
  const rows=source(lib),conditions=d.when?.conditions||[];
  const ids:Record<Kind,string[]>={
    device:d.devices,task:d.jobs.filter(id=>!d.extra.some(t=>t.id===id)),gate:[d.gate],
    target:[...d.extra.map(t=>t.target_entity_id||''),...conditions.map(c=>c.targetEntityId),d.exclusion?.target_entity_id||''],
    watch:conditions.map(c=>c.agentId),
  };
  return (Object.keys(tags) as Kind[]).flatMap(kind=>uniq(ids[kind]).map(id=>{
    const item=rows[kind].find((t:any)=>t.id===id);
    return {id,kind,name:item?.name||'引用失效',detail:detail(kind,item,lib)};
  }));
}
export type Incoming={draft:Draft;labels:Row[];same:boolean};
export function privateFile(draft:Draft,lib:Library,sceneId:string){
  return {format:'survey-author-draft-v1',private:true,scene_id:sceneId,draft,labels:refs(draft,lib)};
}
export function Bindings({incoming,lib,accept,cancel}:{incoming:Incoming;lib:Library;accept:(d:Draft)=>void;cancel:()=>void}){
  const {draft:d,labels,same}=incoming;
  const items=source(lib);
  const rows=refs(d,lib);
  const [mapping,set]=useState<Record<string,string>>(()=>Object.fromEntries(rows.map(({kind,id})=>
    [key(kind,id),items[kind].some((item:any)=>item.id===id)?id:''])));
  const mapped=(kind:Kind,id:string)=>mapping[key(kind,id)]||id;
  const incomplete=rows.some(r=>!mapping[key(r.kind,r.id)]);
  const duplicate=(['device','task'] as Kind[]).some(kind=>{
    const ids=rows.filter(row=>row.kind===kind).map(row=>mapping[key(kind,row.id)]).filter(Boolean);
    return uniq(ids).length!==ids.length;
  });
  function apply(){
    const next=structuredClone(d);
    next.devices=d.devices.map(id=>mapped('device',id));
    next.jobs=d.jobs.map(id=>mapped('task',id));
    next.pair=d.pair.map(id=>mapped('task',id));
    next.last=mapped('task',d.last);next.gate=mapped('gate',d.gate);
    for(const t of next.extra)if(t.target_entity_id)t.target_entity_id=mapped('target',t.target_entity_id);
    if(next.exclusion?.target_entity_id)next.exclusion.target_entity_id=mapped('target',next.exclusion.target_entity_id);
    for(const c of next.when?.conditions||[]){
      if(c.agentId)c.agentId=mapped('watch',c.agentId);
      if(c.targetEntityId)c.targetEntityId=mapped('target',c.targetEntityId);
    }
    accept(next);
  }
  return <div className="ev-content">
    <section className="ev-card ev-width">
      <h2>{same?'核对场景引用':'将试题绑定到当前工程'}</h2>
      <p>仅保留 ID 相同的引用。请为其他项手动选择，并核对坐标、设备类型和作业时长。不会按名称替换对象。</p>
      {rows.map(r=>{
        const {id,kind}=r,k=key(kind,id);
        const old=labels.find(t=>t.id===id&&(!t.kind||t.kind===kind));
        const chosen=items[kind].find((t:any)=>t.id===mapping[k]);
        return <div className="ev-bind" key={k}>
          <div><b>{tags[kind]} · {old?.name||id}</b><small>{old?.detail}</small></div>
          <ArrowRight size={16}/>
          <label>{tags[kind]} · 当前工程<select value={mapping[k]} onChange={e=>set({...mapping,[k]:e.target.value})}>
            <option value="">待绑定</option>
            {items[kind].map((item:any)=><option key={item.id} value={item.id}>{item.name} · {item.id.slice(0,10)}</option>)}
          </select>{chosen&&<small>{detail(kind,chosen,lib)}</small>}</label>
        </div>;
      })}
      {incomplete&&<p>缺少对应对象时，可先保存到本机，补齐引用后再校题。</p>}
      {duplicate&&<p role="alert">同一设备或作业不能重复绑定。</p>}
      <div className="ev-line"><button onClick={cancel}>取消</button><span className="ev-grow"/>
        <button className="ev-primary" disabled={duplicate} onClick={apply}>{incomplete?'保留未绑定草稿':'确认绑定'}</button></div>
    </section>
  </div>;
}
