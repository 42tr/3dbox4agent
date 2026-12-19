import React,{useEffect,useState} from 'react';
import {consoleFetch} from './console-session';
import {eventEvidence,reasonText} from '../../control/src/evaluation-report';

type DemoRun = {
  controller:'nearest'|'external'; run_id:string; status:string; tick:number;
  result?:{success:boolean}; runtime_digest?:string; archive_status:string;
};
type Job = {status:'idle'|'running'|'failed'|'finished'; runs:DemoRun[]; error?:string; cleanup_warning?:boolean};
const errors:Record<string,string> = {
  permission_denied:'请检查 Console 的管理权限和 Control 配置。',
  service_unavailable:'暂时无法连接 Control 或 World。请检查服务状态，再重试。',
  integration_limit:'当前接入凭据已达上限，请联系管理员。',
  session_limit:'World 的运行名额已满，稍后再试。',
  world_session_lost:'World 会话中断，请重新运行示例。',
  budget_exhausted:'运行超出时间预算，请检查 World 负载。',
  trial_failed:'本次运行未通过，请在任务记录中查看结束原因。',
};
export function TransportDemo({active}:{active:boolean}) {
  const [job,setJob]=useState<Job>({status:'idle',runs:[]});
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  const [readError,setReadError]=useState('');
  const running=job.status==='running';
  useEffect(()=>{
    if (!active || pending) return;
    const controller=new AbortController(), signal=controller.signal;
    let timer:ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response=await consoleFetch('/transport-demo',{signal});
        if (!response.ok) throw Error();
        const value:Job=await response.json();
        if (signal.aborted) return;
        setJob(value);setReadError('');
        if (value.status==='running') setError('');
        if (value.status==='running') timer=setTimeout(refresh,1000);
      } catch {
        if (!signal.aborted) {
          setReadError('暂时无法读取示例进度，正在重试。');
          timer=setTimeout(refresh,4000);
        }
      }
    }
    void refresh();
    return ()=>{controller.abort();clearTimeout(timer)};
  },[active,pending]);
  async function start() {
    setPending(true);setError('');setReadError('');
    try {
      const response=await consoleFetch('/transport-demo',{method:'POST',body:'{}'});
      if (!response.ok) {
        setError(response.status===403?errors.permission_denied:'启动失败，请检查登录状态和服务连接。');
        return;
      }
      setJob(await response.json());
    } catch { setError('启动失败，请检查登录状态和服务连接。'); }
    finally { setPending(false); }
  }
  const [a,b]=job.runs;
  return <section className="mc-transport-results mc-transport-demo" aria-label="运输中断入门">
    <div className="mc-demo-intro"><h3>第一次评测 · 运输中断</h3>
    <p>先运行内置策略，再运行外部示例 Agent。第 50 步车辆退出，观察备车何时接单。</p>
    <button className="mc-pill violet" type="button" disabled={pending||running} onClick={start}>
      {pending?'正在启动…':running?'正在运行对照…':job.status==='idle'?'运行两种策略':'重新运行对照'}
    </button>
    <small>自动签发并撤销临时凭据，无需模型。结果保留在任务记录中。</small>
    {running&&<p role="status">{job.runs.length?'第 '+job.runs.length+' / 2 次 · T+'+job.runs[job.runs.length-1].tick:'正在检查服务…'}</p>}
    </div>
    {job.runs.map(row=>{
      const evidence=eventEvidence(row);
      return <div className="mc-demo-run" key={row.run_id}>
        <b>{row.controller==='nearest'?'内置策略':'外部示例'}</b>
        <span>{row.status==='completed'&&row.result?.success?'通过':row.status==='stopping'?'正在归档':row.status==='running'?'执行中':'未通过'} · {row.tick} 步</span>
        {row.result&&<><p>重新派车 <strong>{evidence.delay==null?'—':evidence.delay+' 步'}</strong></p>
          {!!evidence.issues.length&&<small>{evidence.issues.map(reasonText).join(' · ')}</small>}</>}
        {evidence.run&&<div><a target="_blank" rel="noopener" href={evidence.run}>完整回放</a>
          {evidence.fault?.href&&<a target="_blank" rel="noopener" href={evidence.fault.href}>车辆退出 T+{evidence.fault.tick}</a>}
          {evidence.reassignment?.href&&<a target="_blank" rel="noopener" href={evidence.reassignment.href}>车辆接单 T+{evidence.reassignment.tick}</a>}</div>}
      </div>;
    })}
    {job.status==='finished'&&a?.runtime_digest&&a.runtime_digest===b?.runtime_digest&&<small>点击车辆退出或接单，在新标签页查看事件发生时的三维回放。</small>}
    {job.status==='finished'&&(!a?.runtime_digest||a.runtime_digest!==b?.runtime_digest)&&<p role="alert">无法确认两次运行环境一致，请检查服务版本。</p>}
    {(error||readError||job.error)&&<p role="alert">{error||readError||errors[job.error!]||'示例运行失败。'}</p>}
    {job.cleanup_warning&&<p role="alert">临时凭据撤销未确认，将在签发 10 分钟后过期。</p>}
  </section>;
}
