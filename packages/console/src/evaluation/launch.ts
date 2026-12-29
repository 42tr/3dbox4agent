import {useEffect,useRef,useState} from 'react';
import {randomUUID} from '../../../scene-core/src/browser-crypto.js';
import {mcpClient} from '../../../control/src/mcp-client.js';
import {driveSurvey} from '../../../control/src/survey-agent.js';
import {runRequest} from '../console-session';
import type {Issued} from '../agent-connect';
import {api,explain} from './api';
import {protocol} from './model';
import type {Candidate} from './connections';

export type Transport='demo'|'mcp'|'local';
export type Setup={
  mode:Transport;name:string;path:string;owner:string;version:string;adapter:string;
  provider:string;model:string;modelVersion:string;
};
export type Assignment={id:string;candidate:Candidate;config:Setup;release:string};
const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function demo(assignment:Assignment,credential:Issued,signal:AbortSignal){
  // Like an external Worker, only use the integration's public MCP view.
  const call=mcpClient(location.origin+'/control/mcp/control',credential.token,signal,randomUUID);
  const filter={candidate_id:assignment.candidate.id,batch_id:assignment.id};
  for(;;){
    const {trials}=await call('list_evaluation_trials',filter);
    const trial=trials.find((v:any)=>v.status==='running')??trials.find((v:any)=>v.status==='pending');
    if(!trial)return;
    if(trial.batch_id!==filter.batch_id||trial.candidate_id!==filter.candidate_id||trial.protocol!==protocol)
      throw Error('evaluation_scope_mismatch');
    let run=await call('start_evaluation_trial',{trial_id:trial.id,protocol});
    while(run.status==='starting'){
      await delay(300);
      run=await call('get_run',{run_id:run.run_id});
    }
    if(run.status==='running'){
      await driveSurvey(call,run,'adaptive',randomUUID);
    }
    do{
      await delay(250);
      run=await call('get_run',{run_id:run.run_id});
    }while(run.status==='stopping');
    if(run.status==='running')throw Error('示例未完成，请查看当前轮次。');
    await call('report_evaluation_usage',{
      trial_id:trial.id,attempt:trial.attempt,run_id:run.run_id,input_tokens:0,output_tokens:0,cost_usd:0,
    });
  }
}

async function revoke(id:string){
  await runRequest('/integrations/'+id,{method:'DELETE',keepalive:true});
}

export function useLaunch(release:string,onStarted:()=>void,onIssued:(id:string)=>void){
  const [session,setSession]=useState<Assignment>();
  const [issued,store]=useState<Issued>();
  const [error,fail]=useState('');
  const [busy,working]=useState(false),[playing,running]=useState(false);
  const request=useRef({key:'',id:''});
  const current=useRef<AbortController|null>(null);
  const temporary=useRef('');
  const active=session?.release===release?session:undefined;
  useEffect(()=>{
    function leave(){
      current.current?.abort();
      if(temporary.current)void revoke(temporary.current).catch(()=>{});
      temporary.current='';
    }
    window.addEventListener('pagehide',leave);
    return ()=>{leave();window.removeEventListener('pagehide',leave)};
  },[]);
  useEffect(()=>{if(!release){setSession(undefined);store(undefined);fail('')}},[release]);
  async function start(input:Setup,existing?:Candidate){
    if(current.current||!release)return;
    const controller=new AbortController(),signal=controller.signal;
    current.current=controller;
    fail('');working(true);
    const config={...input};
    const sample=config.mode==='demo',direct=config.mode==='mcp';
    let credential:Issued|undefined;
    try{
      if(sample||(!existing&&!config.owner)){
        credential=issued&&!sample?issued:await api<Issued>('/runs/v1/integrations',{
          label:sample?'内置示例 · 临时接入':config.name.trim().slice(0,30),evaluation_only:true,...(sample?{evaluation_demo:true}:{}),
        });
        if(signal.aborted){await revoke(credential.integration.id);return}
        config.owner=credential.integration.id;
        if(sample)temporary.current=config.owner;
        else{store(credential);onIssued(config.owner)}
      }
      const candidate=existing??await api<Candidate>('/leaderboard/v1/candidates',{
        integration_id:config.owner,agent_name:sample?'内置示例 Agent':config.name.trim(),
        agent_version:sample?'v1':config.version.trim(),provider:sample?'builtin':config.provider.trim(),
        model:sample?'none':config.model.trim(),model_version:sample?'none':config.modelVersion.trim(),
        settings:{evaluation_protocol:protocol,...(sample?{policy:'adaptive'}:{adapter:config.adapter.trim(),...(direct?{transport:'mcp'}:{})})},
      },signal);
      const body={name:candidate.agent_name+' · 单次测试',evaluation_release_id:release,candidate_ids:[candidate.id],repetitions:1};
      const key=JSON.stringify(body);
      if(request.current.key!==key)request.current={key,id:randomUUID()};
      const batch=await api('/leaderboard/v1/batches',{...body,request_id:request.current.id},signal);
      signal.throwIfAborted();
      request.current={key:'',id:''};
      const next={id:batch.id,candidate,config,release};
      setSession(next);onStarted();
      if(sample&&credential){
        running(true);working(false);
        await demo(next,credential,signal);
      }
    }catch(e:any){
      if(!signal.aborted)fail(e.status?'MCP 请求未完成，请检查服务与令牌状态。':explain(e.code||e.message));
    }finally{
      if(temporary.current){
        try{await revoke(temporary.current)}
        catch{if(!signal.aborted)fail(v=>v+' 临时凭据撤销未确认，签发 1 小时后过期。')}
        temporary.current='';
      }
      // pagehide can be followed by pageshow on a restored browser tab.
      if(current.current===controller){current.current=null;working(false);running(false)}
    }
  }
  function updatePath(path:string){
    setSession(s=>s&&{...s,config:{...s.config,path}});
  }
  function again(){
    if(active)void start(active.config,active.config.mode==='demo'?undefined:active.candidate);
  }
  return {active,busy,playing,error,issued,hide:()=>store(undefined),start,again,updatePath,dismiss:()=>fail('')};
}
