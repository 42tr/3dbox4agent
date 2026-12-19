import React,{useState} from 'react';
import {consoleFetch,useConsoleSession,loginUrl} from '../console-session';

const messages:Record<string,string>={
  invalid_transport_route:'仓储点与作业点应相距至少 8 米，并位于园区内。',
  transport_route_blocked:'路线被建筑或边界挡住。请移动仓储点或作业点，预留车辆通行空间。',
  invalid_transport_devices:'请保留模板中的全部设备、能力与随机出生区。',
  invalid_transport_tasks:'请保留巡检任务和任务依赖，确认、运输、维修和复核均应指向作业点。',
  invalid_transport_template:'此模板只支持移动仓储点和作业点，请保留原园区地图和环境配置。',
  invalid_evaluation_field:'请输入有效的试题名称，最多 160 字节。',
  transport_validation_unavailable:'World 尚不支持运输路线校验，请检查服务版本。',
  forbidden:'没有发布权限，请检查 Console 管理配置。',
};
type Props={
  doc:any; world:any; blocked:boolean; disabled:boolean;
  change:(update:(draft:any)=>void)=>void;
  perform:(fn:(signal:AbortSignal)=>Promise<void>)=>Promise<void>;
};
export function TransportPublication({doc,world,blocked,disabled,change,perform}:Props){
  const session=useConsoleSession();
  const [saved,setSaved]=useState<{doc:any;manifest:any}|null>(null);
  const [error,setError]=useState<{doc:any;message:string}|null>(null);
  const endpoints=['warehouse','site'].map(kind=>doc.entities.find((e:any)=>e.id==='resource-'+kind && e.kind===kind));
  const manifest=saved&&saved.doc===doc?saved.manifest:null;
  const missing=endpoints.some(e=>!e);
  async function publish(signal:AbortSignal){
    setError(null);
    try {
      const park=(window as any).SandboxEngine.getScene('industrial-park-v2');
      const scene={...world,id:park.id,name:park.name};
      const name=doc.name.trim();
      const response=await consoleFetch('/leaderboard/v1/suites',{method:'POST',body:JSON.stringify({name,scene}),signal});
      const result=await response.json();
      if(!response.ok)throw Error(messages[result.code]||'发布失败，请检查 World 和 Control 服务。');
      setSaved({doc,manifest:{format:'3dbox-transport-suite-v1',name,scene,id:result.id,digest:result.digest}});
    }catch(e){if(!signal.aborted)setError({doc,message:e instanceof Error?e.message:'发布失败。'})}
  }
  function download(){
    const url=URL.createObjectURL(new Blob([JSON.stringify(manifest,null,2)],{type:'application/json'}));
    const a=document.createElement('a');a.href=url;a.download=manifest.id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <section className="se-transport" aria-label="运输中断试题">
    <h2>运输中断试题</h2>
    <p className="se-hint">调整两个端点，World 自动规划路线。种子 42、43、44，第 50 步承运车退出。每轮需完成维修和复核。</p>
    <fieldset disabled={disabled}>
      {endpoints.map((e,i)=>e&&<div className="se-launch-limits" key={e.id}>{[0,2].map((axis,j)=>{
        const label=(i?'作业点':'仓储点')+(j?' Z':' X');
        return <label key={axis}>{label}<input aria-label={label} type="number" step="0.5" min="0" max="224" value={e.position[axis]} onChange={event=>{
          const n=event.target.valueAsNumber;
          if(Number.isFinite(n))change(d=>{d.entities.find((v:any)=>v.id===e.id).position[axis]=n});
        }}/></label>;
      })}</div>)}
      <p className="se-hint">发布后，试题名称和路线坐标在排行榜公开。旧版本保留，草稿改动需重新发布。</p>
      {session.authenticated?<button className="se-primary" type="button" disabled={missing||blocked||!!manifest} onClick={()=>void perform(publish)}>发布为固定试题</button>:
        session.configured?<a href={loginUrl()}>登录后发布</a>:<p className="se-hint">发布需要配置 Console 登录。</p>}
    </fieldset>
    {missing&&<p role="alert" className="se-import-error">仓储点或作业点引用失效，请撤销删除或重新打开模板。</p>}
    {!missing&&blocked&&<p role="alert" className="se-import-error">请先处理场景检查中的阻断项。</p>}
    {error&&error.doc===doc&&<p role="alert" className="se-import-error">{error.message}</p>}
    {manifest&&<><p role="status" className="se-hint">已发布版本 {manifest.digest.slice(0,8)}</p>
      <button type="button" onClick={download}>下载固定试题</button>
      <a href={'/?evaluationSuite='+manifest.id+'#leaderboard'} target="_blank" rel="noopener">在排行榜创建批次 ↗</a></>}
  </section>;
}
