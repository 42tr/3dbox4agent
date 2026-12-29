import {useState} from 'react';
import {ArrowSquareOut,CheckCircle,PlugsConnected} from '@phosphor-icons/react';
import {Configuration,CopyButton} from '../agent-connect';
import {identity} from './results';
import {policies} from './api';
import {protocol} from './model';

export type Candidate={
  id:string; integration_id:string; agent_name:string; agent_version:string; provider:string; model:string;
  settings:{evaluation_protocol:string;policy?:string;transport?:string;example?:boolean};
};

const quote=(value:string)=>"'"+value.replace(/'/g,"'\\''")+"'";
export function Commands({candidate,batchId,initialPath,onPath}:{candidate:Candidate;batchId:string;initialPath?:string;onPath?:(p:string)=>void}){
  const {policy,transport,example}=candidate.settings;
  const [path,setPath]=useState(initialPath??'./my-adapter.cjs');
  const [checking,toggle]=useState(true);
  if(transport==='mcp'){
    const task=[
      '使用 3DBox MCP 领取本批次试题。请勿调用 box_create_run。',
      '先调用 box_list_evaluation_trials，参数为 '+JSON.stringify({candidate_id:candidate.id,batch_id:batchId})+'。按 next_cursor 翻页。优先恢复 running，再逐个领取 pending。',
      '对每一轮调用 box_start_evaluation_trial，传 trial_id 和 protocol="'+protocol+'"。把 console_url 发给我。',
      '按 run.objective 执行。用 box_observe 读取 coordinator 视角，按候选设备调用 box_assign_task。遇到 action_required 时调用 box_submit_action 提交 execute_task。分段调用 box_advance，每次重新观察，使用最新修订号和 control_epoch。',
      '每条新命令使用独立请求 ID，重试保留原 ID。运行结束后停止推进并报告执行情况。验收结果由操作员查看。'
    ].join('\n');
    return <div className="ev-stack">
      <Configuration/>
      <div className="ev-line ev-wrap"><h3>发给外部 Agent</h3><span className="ev-grow"/><CopyButton value={task} label="复制领题指令"/></div>
      <pre>{task}</pre>
      <p>只在客户端配置令牌。断开后重新发送同一指令，优先恢复未结束轮次。</p>
    </div>;
  }
  const adapter=policy?'':example?'./examples/evaluation/survey.js':/^[-]|[\n\r\0]/.test(path.trim())?'':path.trim();
  const command=(check:boolean)=>[
    'export BOX_MCP_URL='+quote(location.origin+'/control/mcp/control'),
    'export BOX_EVALUATION_CANDIDATE='+quote(candidate.id),
    'export BOX_EVALUATION_BATCH='+quote(batchId),
    'node scripts/leaderboard-worker.js'+(check?' --check':'')+(adapter?' '+quote(adapter):''),
  ].join('\n');
  return <div className="ev-stack">
    {policy?<p>参考策略 · {policies[policy]}。通过 MCP 控制仿真，不调用模型。</p>
    :example?<p>示例适配器 · 本地脚本运行，不调用模型。接入真实模型时，请另登记「我的适配器」。</p>
    :<><label>适配器路径<input value={path} onChange={e=>{setPath(e.target.value);onPath?.(e.target.value)}} placeholder="./my-adapter.cjs"/></label>
      <p>可从 <code>examples/evaluation/survey.js</code> 复制并替换 choose 函数。导出异步函数并声明 supportedProtocols 包含 {protocol}。</p></>}
    <p>在仓库根目录运行。先在当前终端私下设置 <code>BOX_CONTROL_TOKEN</code>，使用所选版本的接入令牌。命令不含令牌。</p>
    {initialPath!==undefined&&<details><summary>如何设置令牌</summary>
      <p>在 Bash 或 zsh 中单独执行第一行，粘贴接入令牌并回车，再执行第二行。输入时令牌不会显示。</p>
      <pre>{'read -rs BOX_CONTROL_TOKEN\nexport BOX_CONTROL_TOKEN'}</pre>
      <p>测试结束执行 <code>unset BOX_CONTROL_TOKEN</code>。</p>
    </details>}
    <div className="ev-line ev-wrap">
      <div className="ev-switch">
        <button aria-pressed={checking} onClick={()=>toggle(true)}>1　检查接入</button>
        <button aria-pressed={!checking} onClick={()=>toggle(false)}>2　启动测试</button>
      </div>
      <span className="ev-grow"/>
      {(policy||adapter)&&<CopyButton key={String(checking)+adapter} value={command(checking)} label={checking?'复制预检命令':'复制启动命令'}/>}
    </div>
    {policy||adapter?<pre>{command(checking)}</pre>:<p role="alert">请填写有效的适配器路径。</p>}
    <p>{checking?'预检只读取任务分配，不领取试题。请只加载可信的适配器。通过后切换到「启动测试」。':
      '每个版本启动一个 Worker。断开后用同一凭据重跑启动命令，优先恢复进行中的轮次，计时不会暂停。'}</p>
  </div>;
}

export function Connections({items,batchId,board,claim}:{items:Candidate[];batchId:string;board:any;claim:boolean}){
  const [selected,choose]=useState('');
  const candidate=items.find(c=>c.id===selected)||items[0];
  if(!candidate)return null;
  const running=board?.trials.some((t:any)=>t.status==='running');
  const pending=board?.trials.some((t:any)=>t.status==='pending');
  const done=board&&board.finished===board.expected;
  return <>
    {board&&<section className="ev-card ev-progress" aria-label="接入进度">
      <div className="ev-line ev-wrap"><h3 role="status">{done?board.valid===board.expected?'已完成验收':'存在无效或取消的轮次':running?'Agent 执行中':!claim?'已暂停领取':'等待 Agent 领取'}</h3>
        <span className="ev-grow"/><span className="ev-good"><CheckCircle/>试题已发布 · 已分配 {items.length} 个版本</span></div>
      {items.map(c=>{
        const trials=board.trials.filter((t:any)=>t.candidate_id===c.id);
        const active=trials.filter((t:any)=>t.status==='running');
        const waiting=trials.filter((t:any)=>t.status==='pending').length;
        const finished=trials.filter((t:any)=>t.verdict);
        return <div className="ev-line ev-wrap" key={c.id}>
          <strong>{identity(c)}</strong><span className="ev-grow"/>
          <span>待领取 {waiting} · 执行中 {active.length} · 已结束 {finished.length} · 未通过或异常 {finished.filter((t:any)=>t.verdict!=='pass').length}</span>
          {active.map((t:any)=>t.run_id&&<a key={t.id} target="_blank" rel="noopener noreferrer" href={'/#run='+t.run_id}>查看运行 {t.tick!=null&&'T+'+t.tick}{t.task_total!=null&&' · 已满足 '+t.task_completed+' / '+t.task_total+' 项'} <ArrowSquareOut/></a>)}
        </div>;
      })}
    </section>}
    <details className="ev-card ev-connect" open={!done&&(!board||pending&&!running)}>
      <summary><PlugsConnected/> 让外部 Agent 领取试题</summary>
      <label>接入版本<select value={candidate.id} onChange={e=>choose(e.target.value)}>{items.map(t=>
        <option key={t.id} value={t.id}>{identity(t)}</option>)}</select></label>
      <Commands key={candidate.id} candidate={candidate} batchId={batchId}/>
    </details>
  </>;
}
