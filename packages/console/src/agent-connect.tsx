import {useEffect, useRef, useState} from 'react';
import {ArrowRight, CaretRight, Check, CopySimple, Eye, EyeSlash, Key, PlugsConnected} from '@phosphor-icons/react';
import {loginUrl, runRequest, useConsoleSession} from './console-session';

const origin = /^https?:$/.test(location.protocol) ? location.origin : '';
const mcpPath = '/control/mcp/control';
const endpoint = origin && origin + mcpPath;
const tokenPlaceholder = '<接入令牌>';
const authorization = 'Bearer ' + tokenPlaceholder;
const task = '使用 3DBox MCP，先调用 box_get_capabilities 确认支持 industrial-park-v2。创建独立运行，把 Console 链接发给我。调度设备完成巡检、异常确认、备件运输、维修和复核，分段推进仿真并报告验收结果。';

function CopyButton({value, label, compact, onFailure}:{
  value:string; label:string; compact?:boolean; onFailure?:()=>string | void;
}) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 3000);
    return () => clearTimeout(timer);
  }, [message]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage('已复制');
    } catch {
      setMessage(onFailure?.() || '请手动复制');
    }
  }
  return <button type="button" className="mc-connect-copy" aria-label={label} title={label}
    data-copied={message==='已复制'} onClick={copy}>
    {message==='已复制'?<Check size={16} aria-hidden="true"/>:<CopySimple size={16} aria-hidden="true"/>}
    <span role="status">{message || (!compact && label)}</span>
  </button>;
}

function Endpoint() {
  if (!endpoint) return <p>请通过 HTTP 或 HTTPS 打开 Console，获取 MCP 地址。</p>;
  return <div className="mc-connect-endpoint">
    <code aria-label="MCP 地址">{origin}<wbr/>{mcpPath}</code>
    <CopyButton compact label="复制 MCP 地址" value={endpoint}/>
  </div>;
}

export function AgentConnectHint({open}:{open:()=>void}) {
  return <section className="mc-connect-hint" aria-label="Agent 接入步骤">
    <button type="button" aria-haspopup="dialog" onClick={open} aria-labelledby="mc-connect-title mc-connect-start" aria-describedby="mc-connect-path">
      <span className="mc-connect-title">
        <strong id="mc-connect-title"><PlugsConnected size={20} weight="duotone" aria-hidden="true"/>接入你的 Agent</strong>
        <span id="mc-connect-start">开始配置 <ArrowRight size={15} aria-hidden="true"/></span>
      </span>
      <span id="mc-connect-path" className="mc-connect-path">
        <span>获取令牌</span><CaretRight size={13} aria-hidden="true"/>
        <span>配置 MCP</span><CaretRight size={13} aria-hidden="true"/>
        <span>发送任务</span>
      </span>
    </button>
    <Endpoint/>
  </section>;
}

type Integration = {transport_demo?:boolean; id:string; label:string; expires_at:number; revoked:boolean};
type Issued = {token:string; integration:Integration};

function TokenField({issued, clear}:{issued:Issued; clear:()=>void}) {
  const [visible, setVisible] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return <>
    <p role="status">已为「{issued.integration.label}」签发令牌。仅本次显示，请在关闭前保存到客户端的凭据设置。</p>
    <div className="mc-connect-line">
      <div className="mc-connect-endpoint">
        <input ref={input} aria-label="接入令牌" autoComplete="off" type={visible?'text':'password'}
          readOnly value={issued.token} onFocus={e=>e.target.select()}/>
        <button className="mc-connect-copy" type="button" aria-label={visible?'隐藏令牌':'显示令牌'}
          onClick={()=>setVisible(!visible)}>{visible?<EyeSlash size={18}/>:<Eye size={18}/>}</button>
      </div>
      <CopyButton key={String(visible)} label="复制令牌" value={issued.token} onFailure={()=>{
        if (!visible) return '请先显示令牌再复制';
        input.current?.select();
      }}/>
      <button type="button" className="mc-connect-link" onClick={clear}>已保存</button>
    </div>
  </>;
}

function Credentials() {
  const [label, setLabel] = useState('我的 Agent');
  const [issued, setIssued] = useState<Issued>();
  const [rows, setRows] = useState<Integration[]>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tooLong = new TextEncoder().encode(label.trim()).length > 100;
  useEffect(() => {
    const abort = new AbortController();
    setFailed(false);
    runRequest<{integrations:Integration[]}>('/integrations', {signal:abort.signal}).then(result=>{
      if (!abort.signal.aborted) setRows(result.integrations.filter(row=>!row.transport_demo));
    }).catch(()=>{if (!abort.signal.aborted) setFailed(true)});
    return () => abort.abort();
  }, [refresh]);

  async function change(row?:Integration) {
    if (busy || (!row && (!label.trim() || tooLong))) return;
    if (row && !confirm('撤销「'+row.label+'」的接入？该令牌将失效，正在执行的任务也会停止。')) return;
    setBusy(true);
    setError('');
    try {
      if (row) {
        await runRequest('/integrations/'+row.id, {method:'DELETE'});
        if (issued?.integration.id===row.id) setIssued(undefined);
      } else {
        setIssued(await runRequest<Issued>('/integrations', {method:'POST', body:JSON.stringify({label:label.trim()})}));
      }
    } catch (e) {
      if (e instanceof Error && e.message==='integration_limit') setError('接入数量已达上限，请使用已有的有效令牌或联系管理员。');
      else setError(row?'未能确认撤销结果，请检查接入状态。':'未能确认令牌签发结果，请检查已签发的凭据。');
    } finally {
      setRefresh(n=>n+1);
      setBusy(false);
    }
  }

  return <>
    {issued ? <TokenField issued={issued} clear={()=>setIssued(undefined)}/> :
      <form className="mc-connect-line" onSubmit={e=>{e.preventDefault();void change()}}>
        <label>Agent 名称<input value={label} disabled={busy} required maxLength={100} aria-invalid={tooLong}
          onChange={e=>{setLabel(e.target.value);setError('')}}/></label>
        <button className="mc-connect-action" disabled={busy||!label.trim()||tooLong}><Key size={16} aria-hidden="true"/>签发接入凭据</button>
      </form>}
    {tooLong&&<p role="alert">名称不能超过 100 字节，约 33 个汉字。请缩短名称。</p>}
    {error&&<p role="alert">{error}</p>}
    {failed?<p role="alert">无法读取接入列表。<button className="mc-connect-link" onClick={()=>setRefresh(n=>n+1)}>重新加载</button></p> :
      !!rows?.length&&<details className="mc-connect-credentials">
        <summary>管理已签发的凭据（{rows.length}）</summary>
        <ul>{rows.map(row=><li key={row.id}>
          <span>{row.label}<small>{row.revoked?'已撤销':row.expires_at*1000<=Date.now()?'已过期':'有效至 '+new Date(row.expires_at*1000).toLocaleDateString()}</small></span>
          {!row.revoked&&<button className="mc-connect-link" type="button" disabled={busy} onClick={()=>void change(row)}>撤销接入</button>}
        </li>)}</ul>
      </details>}
  </>;
}

function Configuration() {
  const [stdio, setStdio] = useState(false);
  const [expanded, setExpanded] = useState(false);
  if (!endpoint) return <><h3>配置 MCP 客户端</h3><Endpoint/></>;
  // Templates must remain safe to share, even immediately after issuing a token.
  const server = stdio ? {
    command:'/absolute/path/threebox-mcp-stdio',
    env:{BOX_CONTROL_URL:origin+'/control', BOX_CONTROL_TOKEN:tokenPlaceholder}
  } : {type:'http', url:endpoint, headers:{Authorization:authorization}};
  const template = JSON.stringify({mcpServers:{'3dbox':server}}, null, 2);
  return <>
    <div className="mc-connect-line">
      <h3>配置 MCP 客户端</h3>
      <div className="mc-connect-transport" role="group" aria-label="MCP 传输方式">
        <button type="button" aria-pressed={!stdio} onClick={()=>setStdio(false)}>Streamable HTTP</button>
        <button type="button" aria-pressed={stdio} onClick={()=>setStdio(true)}>stdio</button>
      </div>
    </div>
    {stdio ? <p>在仓库根目录运行 <code>cargo build --locked --manifest-path packages/control-server/Cargo.toml --bin threebox-mcp-stdio</code>。将 command 改为生成的适配器绝对路径，并替换令牌占位符。</p> :
      <p>在 Agent 的 MCP 设置中添加 3dbox 服务，将 <code>{tokenPlaceholder}</code> 换成你的令牌。</p>}
    <div className="mc-connect-config">
      {!stdio&&<>
        <div className="mc-connect-field"><span>服务地址</span><Endpoint/></div>
        <div className="mc-connect-field"><span>请求头</span><code>Authorization: {authorization}</code></div>
      </>}
      <div className="mc-connect-config-bar">
        {stdio ? <span>stdio 配置示例</span> :
          <button className="mc-connect-link" type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
            <CaretRight size={14} aria-hidden="true"/> {expanded?'收起':'查看'} JSON 模板
          </button>}
        <CopyButton key={String(stdio)} label="复制配置模板" value={template} onFailure={()=>setExpanded(true)}/>
      </div>
      {(stdio||expanded)&&<pre>{template}</pre>}
    </div>
  </>;
}

export function AgentConnectGuide({openRuns}:{openRuns:()=>void}) {
  const session = useConsoleSession();
  return <section className="mc-connect-guide" aria-label="Agent 接入指南">
    <p>外部 Agent 通过 MCP 创建独立运行、调度设备。你可以在 3DBox 查看进度和回放。</p>
    <ol>
      <li>
        <h3>获取接入令牌</h3>
        {session.loading ? <p role="status">正在检查登录状态…</p> : session.authenticated ? <Credentials/> :
          session.configured ? <div className="mc-connect-line">
            <p>请登录管理员账号签发令牌，或向管理员索取。已有令牌可直接进行第 2 步。</p>
            <a className="mc-connect-action" href={loginUrl()}><Key size={16} aria-hidden="true"/>登录后签发</a>
          </div> : <p>{session.error||'当前 Console 尚未配置登录，请联系管理员配置账号并签发令牌。'}{endpoint&&'已有令牌可直接配置。'}</p>}
      </li>
      <li><Configuration/></li>
      <li>
        <div className="mc-connect-line">
          <h3>向 Agent 发送任务</h3>
          <CopyButton label="复制示例任务" value={task}/>
        </div>
        <blockquote>{task}</blockquote>
        <div className="mc-connect-line">
          <p>{!session.authenticated&&'登录后'}打开 Agent 返回的链接，查看进度和验收结果。</p>
          {session.authenticated&&<button type="button" className="mc-connect-link" onClick={openRuns}>查看 Agent 任务 <ArrowRight size={15}/></button>}
        </div>
      </li>
    </ol>
  </section>;
}
