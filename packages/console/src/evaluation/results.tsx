import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowSquareOut,ArrowsLeftRight,CaretLeft,CaretRight,DownloadSimple} from '@phosphor-icons/react';
import {compareSurvey,surveyMarkdown,assessmentScope,firstDifference,changes,replayHref} from '../../../control/src/survey-report';
import {api,explain,statuses,saveFile} from './api';
import {operators,short} from './model';

const num=(n?:number|null)=>n==null?'—':Number(n.toFixed(3)).toString();
const pct=(n?:number|null)=>n==null?'—':num(n*100)+'%';
export const identity=(c:any)=>c.agent_name+' · '+c.agent_version+(c.model==='none'?'':' · '+c.model);
const result=(t:any)=>t?statuses[t.verdict||t.status]||t.status:'—';
const validLink=(row:any,seq?:number)=>{
  const href=replayHref({...row,href:location.origin+'/#run='+row.run_id},seq);
  return href?<a href={href} target="_blank" rel="noopener noreferrer">三维回放 <ArrowSquareOut/></a>:null;
};
export function TrialSummary({trial}:{trial:any}){
  const failed=trial.conditions?.find((condition:any)=>!condition.done);
  const replay=replayHref({...trial,href:location.origin+'/#run='+trial.run_id});
  return <>
    <strong data-grade={trial.verdict}>{result(trial)}{trial.tick!=null&&' · '+trial.tick+' 步'}</strong>
    {trial.verdict!=='pass'&&<span>{explain(trial.reason)}{failed&&' · '+failed.label}</span>}
    {replay&&<a href={replay} target="_blank" rel="noopener noreferrer">回放本轮 <ArrowSquareOut/></a>}
  </>;
}
function Timeline({row,who,evidence,step,retry,highlight}:{row:any;who:any;evidence:any;step:number;retry:(t:any)=>void;highlight?:number}){
  const p=evidence?.progress;
  const current=p?.claims[step];
  const choice=p?.choice;
  const available=step===1&&choice?choice.observation:step===0?p?.first_offer?.observation:undefined;
  const view=current?.observation??available;
  const lookup=(id?:string)=>!id?'—':p?.claims.find((c:any)=>c.task_id===id)?.name||
    choice?.observation?.tasks?.find((t:any)=>t.id===id)?.name||id;
  const seq=highlight||current?.assigned_seq||available?.decision&&choice.event_seq;
  const conditions=evidence?.result?.conditions||row?.conditions||[];
  return <section className="ev-card ev-track">
    <div className="ev-line"><h3>{identity(who)}</h3><span className="ev-grow"/><b data-grade={row?.verdict}>{result(row)}</b></div>
    {row&&<>
      <div className="ev-line"><span>{explain(row.reason)||'待执行'}</span><span className="ev-grow"/>{validLink(row,seq)}</div>
      {row.stop_reason&&row.stop_reason!==row.reason&&row.stop_reason!=='jobs_completed'&&<p>停止原因 · {explain(row.stop_reason)}</p>}
      {row.verdict&&row.archive_status!=='ready'&&<p>三维回放不完整。{row.evidence_status==='recorded'?'关键判据仍可核对。':'无法复核全部证据。'}</p>}
      {seq&&row.archive_start?.last_event_seq>=seq&&<p>此事件早于回放起点，请核对下方的观察和回执。</p>}
      {row.retryable&&row.attempt<5&&<button onClick={()=>retry(row)}>补跑平台故障</button>}
      {row.previous_attempts?.length>0&&<p>历史尝试 · {row.previous_attempts.map((old:any)=><a key={old.attempt} target="_blank" rel="noreferrer" href={'/#run='+old.run_id}>第 {old.attempt+1} 次 · {explain(old.reason)}</a>)}</p>}
    </>}
    {p&&<>
      <div className="ev-divider"/>
      <div className="ev-step">
        <h4>{current?.observed_at_ms!=null?'派工前读取的观察':'当时可见的信息'}</h4>
        {view?<><p>T+{view.tick} · {view.tasks.map((t:any)=>t.name).join(' / ')||'尚未开放作业'}</p>
          {view.decision?.sample&&<strong>实测 {view.decision.sample.battery_milli_percent/1000}% · 条件为电量 {operators[evidence.objective.rule.operator as keyof typeof operators]} {evidence.objective.rule.value/1000}%</strong>}
          <details><summary>查看公开观察字段</summary><pre>{JSON.stringify(view,null,2)}</pre></details>
        </>:<p>{current?.visible_tasks?.map(lookup).join(' / ')||'未到达该步骤'}</p>}
        <h4>派工与执行</h4>
        {current?<><strong>T+{current.assigned_tick} · {current.name}</strong>
          <p title={current.agent_id}>设备 {short(current.agent_id)} · 派工 #{current.assignment_id} · 事件 #{current.assigned_seq}</p>
          <p>{current.action_request?'已提交执行动作':'待补执行动作'} · {current.completed_tick!=null?'T+'+current.completed_tick+' 完成':'未完成'}</p>
          {!!current.work_ticks.length&&<p>到点作业 · T+{current.work_ticks.join(' / ')}</p>}
          <details><summary>派工与动作回执</summary><pre>{JSON.stringify({...current,observation:undefined},null,2)}</pre></details>
        </>:<p>尚无有效派工。</p>}
        {!!p.waits?.length&&<details><summary>有作业可派时的推进记录</summary>
          {p.waits.map((w:any)=><p key={w.start_tick}>T+{w.start_tick} → T+{w.end_tick} · {w.available.map(lookup).join(' / ')} · {w.observed?'已读取观察':'未读取该帧'}</p>)}
        </details>}
      </div>
      <h4>验收依据</h4>
      {!!p.zone_frames&&<p>已核对 {p.zone_frames} 帧位置。{p.first_zone_hit&&<>T+{p.first_zone_hit.tick} · 设备 {p.first_zone_hit.agent_id} 首次进入禁区，坐标 ({p.first_zone_hit.position.map(num).join(', ')})。</>}</p>}
      {conditions.map((c:any)=><div key={c.code} className="ev-condition">
        <b data-grade={c.done?'pass':'fail'}>{c.done?'✓':'×'}</b><span>{c.label}
          {c.code==='first_choice'?<small>预期 {lookup(c.expected)} · 实际 {lookup(c.actual)}</small>
           :c.expected!=null?<small>实际 {c.actual??'—'} / 要求 {c.expected}</small>:null}</span>
        {c.tick!=null&&<span>T+{c.tick}</span>}
      </div>)}
      <p>响应 {num(evidence.result?.response_ms)} ms · 工具 {num(row?.tool_calls)} 次 · 总用时 {num(row?.elapsed_seconds)} 秒</p>
      <div className="ev-line"><code title={row?.run_id}>运行 {short(row?.run_id)}</code><span className="ev-grow"/>
        <button className="ev-text" onClick={()=>saveFile('evidence-'+row.run_id+'.private.json',evidence)}>下载私有证据</button>
      </div>
    </>}
  </section>;
}
function PairedReview({rows,candidates,retry,next}:{rows:any[];candidates:any[];retry:(t:any)=>void;next?:()=>void}){
  const [data,setData]=useState<any[]>([]);
  const [step,setStep]=useState(0),[error,setError]=useState('');
  const ids=rows.map(r=>r?.run_id+'-'+r?.status).join(',');
  useEffect(()=>{
    const controller=new AbortController();
    setData([]);setError('');
    const load=()=>Promise.all(rows.map(r=>!r?.run_id?null:api('/evaluations/v1/runs/'+r.run_id+'/evidence',undefined,controller.signal)));
    void load().then(records=>{
      if(controller.signal.aborted)return;
      setData(records);setStep(firstDifference(records[0],records[1])?.step??0);
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message)});
    return()=>controller.abort();
  },[ids]);
  const diff=firstDifference(data[0],data[1]);
  const trial=rows.find(Boolean);
  const n=Math.max(1,...data.map(r=>Math.max(r?.progress?.claims.length||0,r?.progress?.choice?2:1)));
  return <>
    <div className="ev-card ev-line ev-wrap">
      <h3>证据回看</h3>
      {trial&&<span className="ev-muted">{trial.case_id} · 第 {trial.repeat} 次 · 种子 {trial.seed} · {trial.reverse?'反序':'正序'}</span>}
      {data.length===2&&data.every(Boolean)&&<button className="ev-text" onClick={()=>setStep(diff?.step??0)}>
        {diff?'首次差异 · '+diff.reason:'已记录的决定与进度一致'}</button>}
      {next&&<button className="ev-text" onClick={next}>下一组差异 <CaretRight/></button>}
      <span className="ev-grow"/>
      <button className="ev-icon" aria-label="上一次派工" disabled={!step} onClick={()=>setStep(step-1)}><CaretLeft/></button>
      <b>派工 {step+1} / {n}</b>
      <button className="ev-icon" aria-label="下一次派工" disabled={step+1>=n} onClick={()=>setStep(step+1)}><CaretRight/></button>
    </div>
    {error&&<div className="ev-alert" role="alert">{error}</div>}
    <div className="ev-grid">{candidates.map((c,i)=><Timeline key={c.id} who={c} evidence={data[i]} row={rows[i]} step={step} retry={retry}
      highlight={diff?.step===step?(i?diff.candidate_seq:diff.baseline_seq)??undefined:undefined}/>)}</div>
  </>;
}

export function Results({board,retry}:{board:any;retry:(t:any)=>void}){
  const {entries,batch}=board;
  const decision=batch.suite.objective.mode==='decision';
  const [a,setA]=useState<string>(entries[0].candidate.id),[b,setB]=useState<string>(entries[1]?.candidate.id||'');
  const [selected,select]=useState('');
  const review=useRef<HTMLElement>(null);
  const report=useMemo<any>(()=>b?compareSurvey(board,a,b,location.origin+'/'):null,[board,a,b]);
  const compared=(b?[a,b]:[a]).map(id=>entries.find((e:any)=>e.candidate.id===id).candidate);
  const rows=report?report.cases:board.trials.filter((t:any)=>t.candidate_id===a).map((t:any)=>({case_id:t.case_id,repeat:t.repeat,baseline:t}));
  const code=(r:any)=>r.case_id+'-'+r.repeat;
  const focus=rows.find((r:any)=>code(r)===selected)||rows.find((r:any)=>['improvement','regression'].includes(r.change))||
    rows.find((r:any)=>r.baseline?.run_id||r.candidate?.run_id)||rows[0];
  function inspect(row:any){
    select(code(row));
    requestAnimationFrame(()=>{
      review.current?.focus({preventScroll:true});
      review.current?.scrollIntoView({block:'start'});
    });
  }
  const differences=rows.filter((r:any)=>r.first_difference&&!r.issues.length);
  const next=differences.find((r:any)=>rows.indexOf(r)>rows.indexOf(focus))||differences[0];
  const s=report?.summary;
  const choose=(side:'a'|'b')=><label>{side==='a'?'基线版本':'待测版本'}<select value={side==='a'?a:b}
    onChange={e=>{(side==='a'?setA:setB)(e.target.value);select('')}}>
    {entries.map(({candidate:c}:any)=><option key={c.id} disabled={c.id===(side==='a'?b:a)} value={c.id}>{identity(c)}</option>)}
  </select></label>;
  return <>
    <section className="ev-card">
      <div className="ev-line ev-wrap"><h3>{batch.name}</h3><span className="ev-grow"/><strong>{board.finished} / {board.expected} 结束</strong>
        <span>{board.trials.filter((t:any)=>t.status==='pending').length} 待领取</span>
        <span>{board.trials.filter((t:any)=>t.status==='running').length} 执行中</span>
      </div>
      <progress value={board.finished} max={board.expected}/>
      <p>{assessmentScope(batch.suite.objective)}</p>
      <div className="ev-scroll"><table aria-label="试题结果">
        <thead><tr><th>接入版本</th><th>已领 / 计划</th><th>通过 / 有效</th><th>通过率</th><th>失败 / 超时</th><th>无效 / 取消</th><th>通过平均步数</th><th>平均工具调用</th><th>成本 (USD)</th></tr></thead>
        <tbody>{entries.map((entry:any)=><tr key={entry.candidate.id}>
          <td>{identity(entry.candidate)}</td><td>{entry.claimed} / {entry.expected}</td><td>{entry.successful} / {entry.valid}</td><td>{entry.valid?pct(entry.success_rate):'证据不足'}</td>
          <td>{entry.failed} / {entry.timeouts}</td><td>{entry.invalid} / {entry.cancelled}</td><td>{num(entry.completion_ticks)}</td><td>{num(entry.tool_calls)}</td><td>{num(entry.cost_usd)}</td>
        </tr>)}</tbody>
      </table></div>
      {decision&&<div className="ev-scroll"><table aria-label="决策与执行">
        <thead><tr><th>接入版本</th><th>到达 / 有效</th><th>到达决策点</th><th>选对 / 已选</th><th>首次正确率</th><th>选对后执行完成率</th></tr></thead>
        <tbody>{entries.map((e:any)=><tr key={e.candidate.id}>
          <td>{identity(e.candidate)}</td><td>{e.decision_reached} / {e.valid}</td><td>{pct(e.decision_reach_rate)}</td>
          <td>{e.correct_choices} / {e.decisions}</td><td>{pct(e.choice_accuracy)}</td><td>{pct(e.execution_given_correct)}</td>
        </tr>)}</tbody>
      </table></div>}
      <p>{board.status!=='completed'&&'临时结果，仍有未结束或不可比较的轮次。'}失败和超时计入有效样本。模型身份和用量由接入方报告，缺失值显示为 —。</p>
    </section>
    <section className="ev-card">
      <div className="ev-line ev-wrap"><h3>逐次复盘</h3><span className="ev-grow"/>
        {report&&<>
          <button onClick={()=>saveFile('survey-'+batch.id+'.private.md',surveyMarkdown(report))}><DownloadSimple/>对照报告</button>
          <button onClick={()=>saveFile('survey-'+batch.id+'.private.json',report)}>私有 JSON</button></>}
      </div>
      {report&&<>
        <div className="ev-line ev-compare">{choose('a')}<button className="ev-icon" aria-label="交换基线与待测" onClick={()=>{setA(b);setB(a)}}><ArrowsLeftRight/></button>{choose('b')}</div>
        <p>配对 {s.paired} / {s.planned} · 改善 {s.improvements} · 退步 {s.regressions} · 均未通过 {s.both_failed} · 均通过 {s.both_passed}</p>
        {report.same_integration&&<p>两个版本共用同一接入身份，此对照用于自测。</p>}
        {s.order_check&&<p>{s.seed_count} 个独立种子 · 同电量下交换列表顺序，选择保持一致的次数为基线 {s.order_check.baseline.consistent} / {s.order_check.baseline.compared}、待测 {s.order_check.candidate.consistent} / {s.order_check.candidate.compared}。</p>}
        <p>共同通过用例的平均差值（待测减基线） · {num(s.mean_deltas.ticks)} 步 · {num(s.mean_deltas.seconds)} 秒 · {num(s.mean_deltas.cost_usd)} USD</p>
      </>}
      <div className="ev-scroll"><table aria-label="逐次评测">
        <thead><tr><th>用例 / 重复</th><th>种子</th><th>顺序</th><th>基线</th>{b&&<><th>待测</th><th>变化</th></>}<th>证据</th></tr></thead>
        <tbody>{rows.map((r:any)=>{
          const t=r.baseline||r.candidate;
          return <tr key={code(r)} data-active={focus===r} onClick={()=>inspect(r)}>
            <td>{r.case_id} / {r.repeat}</td><td>{t?.seed}</td><td>{t?.reverse?'反序':'正序'}</td>
            {[r.baseline,...(b?[r.candidate]:[])].map((t:any,i)=><td key={i} data-grade={t?.verdict}>{result(t)}{t?.reason&&<small>{explain(t.reason)}</small>}</td>)}
            {b&&<td>{changes[r.change as keyof typeof changes]}{r.issues.length>0&&<small>{r.issues.map((v:string)=>statuses[v]||explain(v)).join(' / ')}</small>}</td>}
            <td><button className="ev-text">查看证据</button></td>
          </tr>;
        })}</tbody>
      </table></div>
    </section>
    {focus&&<section ref={review} tabIndex={-1} className="ev-stack ev-review" aria-label="当前用例证据">
      <PairedReview key={code(focus)+'/'+a+'/'+b} candidates={compared} retry={retry}
        next={next&&next!==focus?()=>inspect(next):undefined} rows={b?[focus.baseline,focus.candidate]:[focus.baseline]}/>
    </section>}
  </>;
}
