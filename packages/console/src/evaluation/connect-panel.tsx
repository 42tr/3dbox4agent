import {useEffect,useRef,useState} from 'react';
import {ArrowRight,CheckCircle,Code,PlugsConnected,Play,Robot} from '@phosphor-icons/react';
import {TokenField} from '../agent-connect';
import {AccessPanel,type Access} from './access';
import {api} from './api';
import {eligible,type Owner} from './batches';
import {Commands} from './connections';
import type {Setup,Transport,useLaunch} from './launch';
import {cases,type Draft} from './model';

const modes=[
  {id:'demo',name:'体验一下',icon:Robot,detail:'浏览器运行内置策略，无需密钥'},
  {id:'mcp',name:'接入我的 Agent',icon:PlugsConnected,detail:'复制 MCP 配置与领题指令'},
  {id:'local',name:'本地代码接入',icon:Code,detail:'用 Worker 启动自己的适配器'},
] as const;
type Launch=ReturnType<typeof useLaunch>;
type Props={launch:Launch;d:Draft;config:Setup;change:(s:Setup)=>void;history:()=>void};
export function defaults(mode:Transport):Setup{
  const local=mode==='local';
  return {mode,name:local?'本地巡检 Agent':'我的 Agent',path:'',owner:'',version:'v1',
    provider:local?'local':'mcp',model:local?'none':'unspecified',modelVersion:local?'none':'unspecified',
    adapter:local?'local-v1':'mcp-v1'};
}

export function TokenNotice({launch}:{launch:Launch}){
  return launch.issued?<section className="ev-help wb-token">
    <TokenField issued={launch.issued} clear={launch.hide} evaluation/>
  </section>:null;
}

export function ConnectPanel({launch,d,config,change,history}:Props){
  const {mode}=config;
  const forms=useRef<Partial<Record<Transport,Setup>>>({});
  function switchMode(id:Transport){
    if(id===mode)return;
    launch.dismiss();
    forms.current[mode]=config;
    change({...(forms.current[id]??defaults(id)),owner:config.owner});
  }
  const [access,configure]=useState<Access>();
  const [owners,setOwners]=useState<Owner[]>([]),[error,fail]=useState('');
  const [version,refresh]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    void api('/runs/v1/integrations',undefined,abort.signal).then(v=>{
      if(abort.signal.aborted)return;
      setOwners(v.integrations.filter((o:Owner)=>eligible(o)&&o.max_wall_seconds>=d.wall));fail('');
    }).catch(e=>{if(!abort.signal.aborted)fail(e.message)});
    return ()=>abort.abort();
  },[version,d.wall,launch.issued]);
  const sample=mode==='demo';
  const count=cases(d).length*(d.mode==='decision'?2:1);
  const update=(next:Partial<Setup>)=>change({...config,...next});
  const fields=[config.name,config.version,config.provider,config.model,config.modelVersion,config.adapter].map(s=>s.trim());
  const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
  const invalidLength=fields.some(t=>bytes(t)>160)||bytes(fields[0]+' · 单次测试')>160;
  const invalidPath=mode==='local'&&/^[-]|[\n\r\0]/.test(config.path.trim());
  const missing=!!config.owner&&!launch.issued&&!owners.some(o=>o.id===config.owner);
  const valid=sample||(!missing&&!invalidLength&&!invalidPath&&fields.every(Boolean)&&(mode!=='local'||!!config.path.trim()));
  const locked=launch.busy||launch.playing;
  return <>
    <div className="wb-scroll">
      <div className="ev-line ev-wrap"><h2>连接 Agent</h2><span className="ev-grow"/><button className="ev-text" onClick={history} disabled={locked||!!launch.issued}>专业评测</button></div>
      <p className="ev-good"><CheckCircle/>已发布 · {d.name}</p>
      <div className="wb-modes" aria-label="接入方式">
        {modes.map(({id,name,detail,icon:Icon})=><button key={id} aria-pressed={id===mode} disabled={locked||!!launch.issued}
          aria-label={name} onClick={()=>switchMode(id)}>
          <Icon weight="duotone"/><span><strong>{name}</strong><small>{detail}</small></span>
          {id===mode?<CheckCircle weight="fill"/>:<span className="wb-radio"/>}
        </button>)}
      </div>
      {sample?<p>示例通过 MCP 领取试题并自主派工，不调用模型。请保持页面打开，结束后自动撤销临时凭据。</p>:<>
        {mode==='local'&&<>
          <label>适配器路径<input placeholder="./my-adapter.cjs" value={config.path} disabled={locked} onChange={e=>update({path:e.target.value})}/></label>
          {invalidPath&&<p role="alert">请输入相对或绝对文件路径，不能以短横线开头。</p>}
          <p>路径相对于仓库根目录，代码留在本机。
            <button className="ev-text" disabled={locked} onClick={()=>update({path:'./examples/evaluation/survey.js',adapter:'survey-js-v1',name:'示例适配器'})}>填入示例路径</button>
          </p>
        </>}
        {(owners.length>0||config.owner)&&!launch.issued?<label>接入凭据<select value={config.owner} disabled={locked} onChange={e=>update({owner:e.target.value})}>
          <option value="">新建专用评测凭据</option>
          {missing&&<option disabled value={config.owner}>请重新选择有效凭据</option>}
          {owners.map(o=><option key={o.id} value={o.id}>{o.label} · {o.id.slice(0,6)}</option>)}
        </select></label>:!launch.issued&&<p>将签发专用评测凭据，令牌只显示一次。</p>}
        {error&&<p role="alert">{error}<button onClick={()=>refresh(v=>v+1)}>重试读取接入</button></p>}
        <details className="wb-more"><summary>名称与版本 · {config.name} </summary>
          <div className="ev-stack">
            {([['name','Agent 名称'],['version','Agent 版本'],['adapter',mode==='local'?'适配器和提示配置版本':'MCP 客户端和提示配置版本'],
              ['provider','提供方'],['model','模型'],['modelVersion','模型版本']] as const).map(([k,label])=>
              <label key={k}>{label}<input value={config[k]} disabled={locked} maxLength={80}
                onChange={e=>update({[k]:e.target.value})}/></label>)}
            <small>使用模型时请填写实际信息，更换策略后更新版本。密钥留在本地。</small>
          </div>
        </details>
        {invalidLength&&<p role="alert">名称或版本过长，请缩短后重试。</p>}
        <TokenNotice launch={launch}/>
      </>}
      <AccessPanel onChange={configure}/>
      {access&&(!access.claim||!access.reports)&&<p className="ev-warning">请先在工作区启用批次领取和成绩展示，或转到专业评测。</p>}
      {launch.error&&<p className="ev-alert" role="alert">{launch.error}</p>}
    </div>
    <footer className="wb-next">
      <small>{count} 个用例 · 各运行一次 · 每轮最多 {d.ticks} 步</small>
      <button className="ev-primary" onClick={()=>void launch.start(config)} disabled={locked||!access?.claim||!access.reports||!valid}>
        {sample?<Play weight="fill"/>:<ArrowRight/>}{locked?'正在准备…':sample?'运行示例 Agent':mode==='mcp'?'生成 MCP 配置和领题指令':'生成启动命令'}
      </button>
    </footer>
  </>;
}

export function Instructions({launch}:{launch:Launch}){
  const session=launch.active;
  if(!session||session.config.mode==='demo')return null;
  return <div className="wb-instructions ev-connect">
    <TokenNotice launch={launch}/>
    <Commands key={session.id} candidate={session.candidate} batchId={session.id} initialPath={session.config.path} onPath={launch.updatePath}/>
  </div>;
}
