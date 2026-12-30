import {useEffect, useEffectEvent, useLayoutEffect, useRef, useState} from 'react';
import {ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CaretRight, Check, CheckCircle, CopySimple, Eye, EyeSlash, Key, ListChecks, PlugsConnected, X} from '@phosphor-icons/react';
import {loginUrl, runRequest, useConsoleSession} from './console-session';
import {QuickTest, type QuickContext} from './agent-quick-test';
import {settingsOptions} from './world-settings';

const origin = /^https?:$/.test(location.protocol) ? location.origin : '';
const mcpPath = '/control/mcp/control';
const endpoint = origin && origin + mcpPath;
const tokenPlaceholder = '<接入令牌>';
const authorization = 'Bearer ' + tokenPlaceholder;
const buildCommand = 'cargo build --locked --manifest-path packages/control-server/Cargo.toml --bin threebox-mcp-stdio';
export type Integration = {transport_demo?:boolean; evaluation_demo?:boolean; evaluation_only?:boolean; scenes?:string[]; scene_snapshots?:boolean; id:string; label:string; expires_at:number; revoked:boolean};
export type Issued = {token:string; integration:Integration};
type Registration = {onChange:(integration:Integration)=>void; selected:boolean};

function accessScope(row:Integration){
  if(row.evaluation_only)return '仅限评测';
  const count=settingsOptions.scenario.filter(([id])=>row.scenes?.includes(id)).length;
  if(count===settingsOptions.scenario.length&&row.scene_snapshots)return '全部内置场景与自建任务';
  return '已授权 '+count+' 个内置场景，测试其他场景请签发新令牌。';
}

export function CopyButton({value, label, compact, onFailure}:{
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
  return <button type="button" className={compact?'mc-connect-icon':'mc-connect-link'} aria-label={label} title={label}
    data-copied={message==='已复制'} onClick={copy}>
    {message==='已复制'?<Check size={16} aria-hidden="true"/>:<CopySimple size={16} aria-hidden="true"/>}
    <span role="status">{message || (!compact && label)}</span>
  </button>;
}

export function TokenField({issued, clear, evaluation=false}:{issued:Issued; clear:()=>void; evaluation?:boolean}) {
  const [visible, setVisible] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return <>
    <p className="mc-connect-success" role="status"><CheckCircle size={16} weight="fill" aria-hidden="true"/>已签发，令牌仅显示一次。请先保存。</p>
    <div className="mc-connect-line">
      <div className="mc-connect-code">
        <input ref={input} aria-label={evaluation?'一次性显示的接入令牌':'接入令牌'} autoComplete="off" type={visible?'text':'password'}
          readOnly value={issued.token} onFocus={e=>e.target.select()}/>
        <button className="mc-connect-icon" type="button" aria-label={visible?'隐藏令牌':'显示令牌'}
          onClick={()=>setVisible(!visible)}>{visible?<EyeSlash size={18}/>:<Eye size={18}/>}</button>
        <CopyButton compact key={String(visible)} label="复制令牌" value={issued.token} onFailure={()=>{
          if (!visible) return '请先显示令牌再复制';
          input.current?.select();
        }}/>
      </div>
      <button type="button" className="mc-connect-action is-secondary" onClick={clear}>{evaluation?'已保存，隐藏令牌':'已保存'}</button>
    </div>
  </>;
}

function Credentials({session, registration, close, skip}:{
  session:ReturnType<typeof useConsoleSession>; registration?:Registration; close:()=>void; skip:()=>void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [label, setLabel] = useState('我的 Agent');
  const [issued, setIssued] = useState<Issued>();
  const [rows, setRows] = useState<Integration[]>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tooLong = new TextEncoder().encode(label.trim()).length > 100;
  useEffect(() => {
    if (!session.authenticated) return;
    const abort = new AbortController();
    setFailed(false);
    runRequest<{integrations:Integration[]}>('/integrations', {signal:abort.signal}).then(result=>{
      if (!abort.signal.aborted) setRows(result.integrations.filter(row=>!row.transport_demo&&!row.evaluation_demo));
    }).catch(()=>{if (!abort.signal.aborted) setFailed(true)});
    return () => abort.abort();
  }, [session.authenticated, refresh]);

  async function change(row?:Integration) {
    if (busy || (!row && (!label.trim() || tooLong))) return;
    if (row && !confirm('撤销「'+row.label+'」的接入？该令牌将失效，正在执行的任务也会停止。')) return;
    setBusy(true);
    setError('');
    try {
      if (row) {
        await runRequest('/integrations/'+row.id, {method:'DELETE'});
        if (issued?.integration.id===row.id) setIssued(undefined);
        registration?.onChange({...row, revoked:true});
      } else {
        const result = await runRequest<Issued>('/integrations', {method:'POST', body:JSON.stringify({label:label.trim()})});
        setIssued(result);
        registration?.onChange(result.integration);
      }
    } catch (e) {
      if (e instanceof Error && e.message==='integration_limit') setError('接入数量已达上限，请使用已有的有效令牌或联系管理员。');
      else setError(row?'未能确认撤销结果，请检查接入状态。':'未能确认令牌签发结果，请检查已签发的凭据。');
    } finally {
      setRefresh(n=>n+1);
      setBusy(false);
    }
  }

  const heading = <div className="mc-connect-row">
    <h3><span>1</span>获取接入令牌</h3>
    {endpoint&&!registration&&!issued&&!busy&&<button type="button" className="mc-connect-link" aria-expanded={!collapsed}
      onClick={()=>{setCollapsed(!collapsed);if(!collapsed)skip()}}>
      {collapsed?<>展开 <ArrowUp size={14}/></>:<>已有令牌，跳过 <ArrowDown size={14}/></>}
    </button>}
  </div>;
  if (collapsed) return <li>{heading}</li>;
  if (session.loading) return <li>{heading}<p role="status">正在检查登录状态…</p></li>;
  if (!session.authenticated) return <li>
    {heading}
    {session.configured?<div className="mc-connect-guest">
      <p>向管理员索取令牌，或登录管理员账号自行签发。</p>
      <a className="mc-connect-action" href={loginUrl()}><Key size={16} aria-hidden="true"/>登录后签发</a>
    </div>:<p>{session.error||'当前 Console 尚未配置登录，请联系管理员配置账号并签发令牌。'}{endpoint&&'已有令牌可直接配置。'}</p>}
  </li>;

  return <li>
    {heading}
    {issued ? <TokenField issued={issued} clear={()=>{setIssued(undefined);if(registration)close()}}/> :
      <form onSubmit={e=>{e.preventDefault();void change()}}>
        <label htmlFor="mc-connect-name">Agent 名称</label>
        <div className="mc-connect-line">
          <input id="mc-connect-name" value={label} autoComplete="off" disabled={busy} required maxLength={100} aria-invalid={tooLong}
            onChange={e=>{setLabel(e.target.value);setError('')}}/>
          <button className="mc-connect-action" disabled={busy||!label.trim()||tooLong}><Key size={16} aria-hidden="true"/>签发令牌</button>
        </div>
      </form>}
    {tooLong&&<p role="alert">名称不能超过 100 字节，约 33 个汉字。请缩短名称。</p>}
    {error&&<p role="alert">{error}</p>}
    {failed?<p role="alert">无法读取接入列表。<button className="mc-connect-link" onClick={()=>setRefresh(n=>n+1)}>重新加载</button></p> :
      !!rows?.length&&<details className="mc-connect-credentials">
        <summary><CaretRight size={14} aria-hidden="true"/>管理已签发的凭据（{rows.length}）</summary>
        <ul>{rows.map(row=><li key={row.id}>
          <span>{row.label}<small>{row.revoked?'已撤销':row.expires_at*1000<=Date.now()?'已过期':'有效至 '+new Date(row.expires_at*1000).toLocaleDateString()}</small>
            {!row.revoked&&row.expires_at*1000>Date.now()&&<small>{accessScope(row)}</small>}</span>
          {!row.revoked&&<button className="mc-connect-link" type="button" disabled={busy} onClick={()=>void change(row)}>撤销接入</button>}
        </li>)}</ul>
      </details>}
  </li>;
}

export function Configuration({selected}:{selected?:React.Ref<HTMLButtonElement>}) {
  const [stdio, setStdio] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // Templates must remain safe to share, even immediately after issuing a token.
  const server = stdio ? {
    command:'/absolute/path/threebox-mcp-stdio',
    env:{BOX_CONTROL_URL:origin+'/control', BOX_CONTROL_TOKEN:tokenPlaceholder}
  } : {type:'http', url:endpoint, headers:{Authorization:authorization}};
  const template = JSON.stringify({mcpServers:{'3dbox':server}}, null, 2);
  return <>
    <div className="mc-connect-row">
      <h3>{selected&&<span>2</span>}配置 MCP</h3>
      {endpoint&&<div className="mc-connect-transport" role="group" aria-label="MCP 传输方式">
        <button ref={stdio?null:selected} type="button" aria-pressed={!stdio} onClick={()=>setStdio(false)}>Streamable HTTP</button>
        <button ref={stdio?selected:null} type="button" aria-pressed={stdio} onClick={()=>setStdio(true)}>stdio</button>
      </div>}
    </div>
    {!endpoint?<p>请通过 HTTP 或 HTTPS 打开 Console，获取 MCP 地址。</p>:<>
      {stdio ? <>
        <p>在仓库根目录构建 stdio 适配器，再将模板中的路径和令牌替换为实际值。</p>
        <div className="mc-connect-code">
          <code>{buildCommand}</code>
          <CopyButton compact label="复制命令" value={buildCommand}/>
        </div>
      </>:<>
        <div className="mc-connect-label">服务地址</div>
        <div className="mc-connect-code">
          <code aria-label="MCP 地址">{origin}<wbr/>{mcpPath}</code>
          <CopyButton compact label="复制 MCP 地址" value={endpoint}/>
        </div>
        <div className="mc-connect-label">请求头</div>
        <div className="mc-connect-code">
          <code>Authorization: Bearer <em>{tokenPlaceholder}</em></code>
          <CopyButton compact label="复制请求头" value={'Authorization: '+authorization}/>
        </div>
        <p>在客户端添加 3dbox 服务，填入自己的令牌。</p>
      </>}
      <div className="mc-connect-row mc-connect-config-bar">
        <button className="mc-connect-link" type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
          <CaretRight size={14} aria-hidden="true"/>{expanded?'收起':'查看'} JSON
        </button>
        <CopyButton key={String(stdio)} label="复制配置模板" value={template} onFailure={()=>setExpanded(true)}/>
      </div>
      {expanded&&<pre>{template}</pre>}
    </>}
  </>;
}

type GuideProps = {close:()=>void} & (
  {modal:boolean; openRuns:()=>void; context:QuickContext; registration?:never} |
  {modal:true; registration:Registration; openRuns?:never; context?:never}
);

export function AgentConnectGuide({modal, close, openRuns, registration, context}:GuideProps) {
  const session = useConsoleSession();
  const panel = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const transport = useRef<HTMLButtonElement>(null);
  const registering = !!registration;
  const [advanced,showAdvanced]=useState(false);
  const configuration=<ol className="mc-connect-steps">
    <Credentials session={session} registration={registration} close={close} skip={()=>transport.current?.focus()}/>
    <li><Configuration selected={transport}/></li>
    <li><h3><span>3</span>{registering?'返回登记组合':'发送任务'}</h3>
      <p>{registering?'保存令牌后，返回排行榜为这个接入登记 Agent 与模型。':'配置完成后，在上方选择「已配置 MCP」，将当前场景的测试提示词发给 Agent。'}</p>
    </li>
  </ol>;
  useLayoutEffect(()=>{
    const dialog = panel.current!;
    if (modal) dialog.showModal();
    else dialog.show();
    const target = registering ? dialog.querySelector<HTMLInputElement>('#mc-connect-name') : heading.current;
    target?.focus({preventScroll:true});
    return ()=>dialog.close();
  },[modal,registering]);

  // The desktop panel shares the workspace. Native cancel handles modal panels.
  const escape = useEffectEvent((event:KeyboardEvent)=>{
    if (event.key==='Escape'&&!event.defaultPrevented&&!document.querySelector('dialog:modal')) close();
  });
  useEffect(()=>{
    if (modal) return;
    window.addEventListener('keydown',escape);
    return ()=>window.removeEventListener('keydown',escape);
  },[modal]);

  return <dialog id="mc-connect-panel" ref={panel} className="mc-connect-panel" aria-label="Agent 接入"
    onClickCapture={event=>{
      if (!context||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey) return;
      const link=(event.target as Element).closest('a');
      if(link?.pathname==='/login')context.beforeLogin();
    }}
    onCancel={e=>{e.preventDefault();e.stopPropagation();close()}}>
    <section className="mc-connect-guide" aria-label="Agent 接入指南">
      <header>
        <div className="mc-connect-row">
          <h2 ref={heading} tabIndex={-1}><PlugsConnected size={21} aria-hidden="true"/>接入外部 Agent</h2>
          <button className="mc-connect-icon" type="button" title="关闭面板（Esc）" aria-label="关闭接入面板" onClick={close}><X size={20}/></button>
        </div>
        {registering&&<p>通过 MCP 创建独立任务，不影响当前仿真。</p>}
      </header>
      <div className="mc-connect-scroll">
        {context?<><QuickTest key={context.settings?.key} ctx={context} session={session}/>
          <details className="mc-connect-advanced" onToggle={e=>{if(e.currentTarget.open)showAdvanced(true)}}>
            <summary><CaretRight size={15}/>长期接入与手动配置</summary>
            {advanced&&configuration}
          </details></>:configuration}
      </div>
      <footer>
        {registration?<button type="button" onClick={close}>
          <span><ArrowLeft size={16}/>返回登记组合</span>{registration.selected&&<small>已选择新凭据</small>}
        </button>:<button type="button" onClick={openRuns} disabled={!session.configured}>
          <span><ListChecks size={18}/>查看 Agent 任务</span><ArrowRight size={16}/>
        </button>}
      </footer>
    </section>
  </dialog>;
}
