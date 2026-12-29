import {useEffect,useMemo,useRef,useState} from 'react';
import {api} from './api';
import type {Assignment} from './launch';

type Access={sessionId:string;observerToken:string};
type Shot={tick:number;revision:number;agents:any[];tasks:any[];terrainEffects?:{zoneId:string}[];eventSeq:number};
type Film={id:string;frames:Shot[];proof?:any;metrics?:any;archive?:any;errors:string[];partial:boolean;events:any[]};
const empty:Film={id:'',frames:[],errors:[],partial:false,events:[]};

function shot(world:any,revision:number):Shot{
  // Keep only the fields needed for the viewport, not sensor images or journals.
  if(!Number.isSafeInteger(world?.tick)||!Array.isArray(world.agents)||!Array.isArray(world.tasks))
    throw Error('无法识别仿真快照。');
  const terrainEffects=world.terrainEffects?.map(({zoneId}:{zoneId:string})=>({zoneId}));
  return {tick:world.tick,revision,agents:world.agents,tasks:world.tasks,terrainEffects,eventSeq:world.events?.[world.events.length-1]?.seq??0};
}

async function history(access:Access,after:number,signal:AbortSignal){
  const result:Shot[]=[];
  let cursor=after,through:number|undefined,partial=false;
  const fail=()=>Error('快照记录不连续，正在重新同步。');
  do{
    const url='/control/sessions/'+encodeURIComponent(access.sessionId)+'/history?limit=64&after='+cursor+
      (through===undefined?'':'&through='+through);
    const response=await fetch(url,{cache:'no-store',credentials:'omit',redirect:'error',signal,
      headers:{authorization:'Bearer '+access.observerToken}});
    if(!response.ok)throw Error('实时快照暂不可用，正在等待同步或归档。');
    const page=await response.json();
    through??=page.through??page.revision;
    if(page.sessionId!==access.sessionId||through===undefined||!Number.isSafeInteger(through)||through<0||
      (page.through??page.revision)!==through||!Array.isArray(page.frames))throw fail();
    if(!result.length&&page.truncated&&page.frames.length&&page.frames[0].revision>cursor+1){
      partial=true;cursor=page.frames[0].revision-1;
    }
    for(const f of page.frames){
      if(f.revision!==cursor+1||f.revision>through)throw fail();
      result.push(shot(f.world,f.revision));cursor=f.revision;
    }
    if(cursor<through&&(!page.frames.length||page.nextAfter!==cursor))throw fail();
  }while(cursor<through);
  return {frames:result,partial};
}

export function useBoard(assignment?:Assignment){
  const [board,show]=useState<any>(),[error,fail]=useState('');
  const [chosen,select]=useState('');
  const id=assignment?.id;
  useEffect(()=>{
    show(undefined);select('');fail('');
    if(!id)return;
    const controller=new AbortController(),signal=controller.signal;
    let timer:number;
    async function poll(){
      try{
        const next=await api('/leaderboard/v1/batches/'+id,undefined,signal);
        if(signal.aborted)return;
        if(next.batch.id!==id||next.trials.some((t:any)=>t.candidate_id!==assignment?.candidate.id))
          throw Error('接入版本与批次不匹配。');
        fail('');show(next);
        if(next.finished!==next.expected||next.trials.some((t:any)=>t.archive_status==='pending')){
          const active=next.trials.some((t:any)=>t.status==='running');
          timer=window.setTimeout(poll,active?500:850);
        }
      }catch(e:any){
        if(!signal.aborted){fail(e.message+' 正在重试。');timer=window.setTimeout(poll,3000)}
      }
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer)};
  },[id]);
  const data=id&&id===board?.batch.id?board:undefined;
  const all:any[]=data?.trials||[];
  const live=all.find(t=>t.status==='running');
  const trial=all.find(t=>t.id===chosen)??live??all.filter(t=>t.verdict).slice(-1)[0]??all[0];
  return {data,error,trial,all,live,chosen,select};
}

function useRecording(trial:any){
  const id:string|undefined=trial?.run_id;
  const terminal=!!trial?.verdict,ready=trial?.archive_status==='ready';
  const [film,show]=useState(empty),[attempt,retry]=useState(0);
  useEffect(()=>{
    if(!id){show(empty);return}
    const controller=new AbortController(),signal=controller.signal;
    let timer:number,access:Access|undefined;
    let stream:Film={...empty,id};
    let cursor=0;
    const root='/runs/v1/runs/'+id;
    const started=performance.now();
    async function poll(){
      stream={...stream};
      const errors:string[]=[];
      const saveError=(e:Error)=>{errors.push(e.message)};
      async function snapshot(){
        if(terminal){
          if(!ready)return;
          const report=await api(root+'/report',undefined,signal);
          const archive=report.report?.archive??report.report??report.archive??report;
          const from=archive.coverage?.revisionRange?.[0]??0;
          if(!Array.isArray(archive.frames)||!archive.frames.length)throw Error('归档中没有快照。');
          stream.frames=archive.frames.map((world:any,i:number)=>shot(world,from+i));
          stream.partial=!!from||archive.coverage?.start==='partial';
          stream.metrics=archive.metrics;stream.archive=report;
        }else{
          // A trial is visible before its World session and observer token are ready.
          // Cache the credentials only after they have produced a valid history page.
          const credentials:Access=access??await api(root+'/observer',{},signal);
          if(!credentials.sessionId||!credentials.observerToken){
            if(performance.now()-started<8000)return;
            throw Error('尚未取得只读凭据，正在自动重试。');
          }
          access=undefined;
          const result=await history(credentials,stream.frames[stream.frames.length-1]?.revision??-1,signal);
          access=credentials;
          if(result.partial){stream.frames=result.frames;stream.partial=true}
          else if(result.frames.length)stream.frames=stream.frames.concat(result.frames);
        }
      }
      async function evidence(){
        const proof=await api('/evaluations/v1/runs/'+id+'/evidence',undefined,signal);
        if(proof.run_id!==id||proof.trial_id!==trial.id)throw Error('运行与证据不匹配。');
        stream.proof=proof;
      }
      async function operations(){
        do{
          const next=await api(root+'/events?after='+cursor+'&limit=100',undefined,signal);
          if(!next.events?.length||next.next_cursor<=cursor)return;
          stream.events=stream.events.concat(next.events.filter((e:any)=>e.kind==='tool.observed'||e.kind==='tool.failed'));
          cursor=next.next_cursor;
          if(cursor>=next.event_cursor)return;
        }while(!signal.aborted);
      }
      await Promise.all([snapshot().catch(saveError),evidence().catch(saveError),operations().catch(saveError)]);
      if(signal.aborted)return;
      stream={...stream,errors};
      show(stream);
      if(!terminal)timer=window.setTimeout(poll,errors.length?1100:450);
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer)};
  },[id,terminal,ready,attempt]);
  return {film:film.id===id?film:empty,reload:()=>retry(n=>n+1)};
}

export function usePlayback(trial:any){
  const {film,reload}=useRecording(trial);
  const [speed,rate]=useState(1),[playing,play]=useState(true);
  const [cursor,seek]=useState(0);
  const last=film.frames.length-1;
  const index=Math.min(last,cursor);
  const world=film.frames[index];
  const complete=!!trial?.verdict&&!!film.archive;
  const atEnd=index===last&&complete;
  const following=useRef(false);
  const nextAt=useRef(0);
  const trail=useMemo(()=>film.frames.slice(0,index+1),[film.frames,index]);
  useEffect(()=>{seek(0);play(true);following.current=false;nextAt.current=0},[trial?.run_id]);
  useEffect(()=>{nextAt.current=0},[speed,playing]);
  useEffect(()=>{
    if(following.current&&playing&&last>=0){seek(last);return}
    if(!playing||index>=last){nextAt.current=0;return}
    // Use the clock, not React render cadence, to play archived snapshots.
    // A slow GPU can skip display frames. Stepping always moves one revision.
    const interval=125/speed,now=performance.now();
    if(!nextAt.current)nextAt.current=now+interval;
    const next=window.setTimeout(()=>{
      const count=1+Math.max(0,Math.floor((performance.now()-nextAt.current)/interval));
      nextAt.current+=interval*count;
      seek(i=>Math.min(last,i+count));
    },Math.max(0,nextAt.current-now));
    return ()=>clearTimeout(next);
  },[last,index,speed,playing]);
  function jump(i:number){
    if(last<0)return;
    following.current=false;nextAt.current=0;play(false);seek(Math.max(0,Math.min(last,i)));
  }
  function toggle(){
    following.current=false;
    if(atEnd){seek(0);play(true)}
    else play(!playing);
  }
  function live(){following.current=true;play(true);seek(last)}
  function replay(){following.current=false;nextAt.current=0;seek(0);rate(1);play(true)}
  return {film,world,trail,last,index,speed,rate,atEnd,playing:playing&&!atEnd,jump,toggle,live,reload,replay};
}
