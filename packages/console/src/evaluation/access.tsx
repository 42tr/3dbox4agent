import React,{useEffect,useState} from 'react';
import {LockSimple} from '@phosphor-icons/react';
import {api} from './api';

export type Access={publish:boolean;claim:boolean;reports:boolean};
const route='/evaluations/v1/access';
const labels={publish:'发布新题',claim:'创建批次与领取',reports:'成绩展示'};
const enabled={publish:true,claim:true,reports:true};

export function AccessPanel({onChange}:{onChange:(v:Access)=>void}){
  const [v,set]=useState<Access>();
  const [requested,request]=useState<Access>();
  const [error,fail]=useState(''),[busy,pending]=useState(false);
  async function change(data?:Access,signal?:AbortSignal){
    pending(true);fail('');request(data);
    try{
      const current=await api<Access>(route,data,signal);
      if(!signal?.aborted){set(current);onChange(current)}
    }catch(e:any){if(!signal?.aborted)fail(e.message)}
    finally{if(!signal?.aborted){pending(false);request(undefined)}}
  }
  useEffect(()=>{
    const controller=new AbortController();
    void change(undefined,controller.signal);
    return()=>controller.abort();
  },[]);
  const unopened=v&&!v.publish&&!v.claim&&!v.reports;
  return <div className="ev-access">
    {unopened&&<div className="ev-help">
      <strong>此工作区尚未启用私有评测</strong>
      <p>启用后可发布试题、向指定接入分配批次、查看私有成绩。不会启动外部进程或向公开榜单发布数据。</p>
      <button disabled={busy} onClick={()=>void change(enabled)}><LockSimple/>启用私有评测</button>
    </div>}
    {v&&<details>
      <summary>工作区权限 · {busy?'正在保存…':Object.values(v).filter(Boolean).length+' / 3 已开启'}</summary>
      <div className="ev-line ev-wrap">{(Object.keys(labels) as (keyof Access)[]).map(k=>
        <label className="ev-check" key={k}><input type="checkbox" disabled={busy} checked={(requested??v)[k]}
          onChange={e=>void change({...v,[k]:e.target.checked})}/>{labels[k]}</label>)}</div>
      <p>变更对当前控制服务生效。暂停领取不影响已开始的轮次，关闭成绩展示仍保留操作员的原始证据。</p>
    </details>}
    {error&&<div role="alert" className="ev-inline-error">{error}<button onClick={()=>void change()}>重新加载</button></div>}
  </div>;
}
