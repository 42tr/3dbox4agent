import {useLayoutEffect,useState} from 'react';
import {createPortal} from 'react-dom';
import {CaretLineLeft,CaretLineRight,Pause,Play,SkipForward} from '@phosphor-icons/react';
import {eventTone,formatTick,replayMarkers,type ReplayView,type ReplayRequest} from './event-replay';

export type ReplayControls={
  playing:boolean;
  playable:boolean;
  agent?:boolean;
  agentPaused?:boolean;
  agentRunId?:string;
  revision?:number;
  resumeTick?:number;
  rate:number;
  unit:'frame'|'tick';
  exitLabel?:string;
};

type Props={
  view:ReplayView;
  controls:ReplayControls;
  showResults:boolean;
  play:()=>void;
  changeRate:(rate:number)=>void;
  seek:(request:ReplayRequest)=>void;
  review:(request:ReplayRequest,group?:Set<number>)=>void;
};

// The World bridge owns the native range and clock. Mount the other controls
// beside them so pointer scrubbing and keyboard navigation share its position.
export function ReplayBar({view,controls,showResults,play,changeRate,seek,review}:Props) {
  const marks=document.getElementById('mc-marks');
  const timeline=marks?.closest('.timeline');
  const [track,setTrack]=useState({width:0,size:26});
  useLayoutEffect(()=>{
    if(!marks)return;
    const observer=new ResizeObserver(([entry])=>{
      const {width,height}=entry.contentRect;
      if(height>0)setTrack({width,size:height});
    });
    observer.observe(marks);
    return ()=>observer.disconnect();
  },[marks]);
  if(!marks||!timeline||view.frames<2)return null;
  const {playing,playable,agent,unit,rate}=controls;
  const {key,base,scope,busy,pending,frame,frames}=view;
  const origin={key,base,scope};
  const disabled=busy||pending;
  const last=frame===frames-1;
  const waiting=agent&&last&&!view.offline;
  const label=controls.resumeTick!==undefined?'从 '+formatTick(controls.resumeTick)+' 继续播放':
    agent?(waiting?'等待新快照':playing?'暂停画面':last?'从头回放':'继续播放'):
    playing?'暂停回放':last?'从头回放':'播放回放';
  const end=showResults?'查看结果':playable?(view.imported?'跳至末尾':'查看结果'):'返回最新';
  const step=(direction:1|-1)=>seek({...origin,kind:'step',direction,mode:unit});
  const unitName=unit==='frame'?'快照':'仿真步';
  return <>
    {createPortal(replayMarkers(view,track.width,track.size).map(({event,entries,left})=>{
      const summary=entries.slice(0,8).map(e=>formatTick(e.tick)+' '+e.message).join('\n')+(entries.length>8?'\n共 '+entries.length+' 条事件':'');
      return <button key={entries[0].id} type="button" className={eventTone(event.level,event.kind)}
        style={{left}} data-count={entries.length} data-current={entries.some(e=>e.frame===frame)} title={summary}
        aria-label={'定位事件 '+formatTick(event.tick)+' '+event.message+(entries.length>1?' · 共 '+entries.length+' 条':'')}
        disabled={disabled} onClick={()=>review({...origin,kind:'event',id:event.id},
          entries.length>1?new Set(entries.map(e=>e.id)):undefined)}/>;
    }),marks)}
    {createPortal(<>
      <div className="mc-transport" role="group" aria-label="快照导航">
        <button type="button" title={'上一个'+unitName} aria-label={'上一个'+unitName} disabled={disabled||frame===0}
          onClick={()=>step(-1)}><CaretLineLeft size={17}/></button>
        {(playable||agent)&&<button type="button" className="mc-playback" title={agent?label+'（仅影响本地画面）':label} aria-label={label}
          disabled={disabled||waiting} onClick={play}>{playing&&!waiting?<Pause size={16} weight="fill"/>:<Play size={16} weight="fill"/>}</button>}
        <button type="button" title={'下一个'+unitName} aria-label={'下一个'+unitName} disabled={disabled||last}
          onClick={()=>step(1)}><CaretLineRight size={17}/></button>
        {(playable||agent)&&<select aria-label="回放速度" title={agent?'画面播放速度（不影响 Agent）':'回放速度'} value={rate} disabled={disabled}
          onChange={e=>changeRate(Number(e.target.value))}>
          {[.5,1,2,5].map(value=><option key={value} value={value}>{value}×</option>)}
        </select>}
      </div>
      {(playable||agent||!last||showResults)&&<button type="button" className="mc-latest" disabled={disabled||(last&&!showResults)}
        onClick={()=>seek({...origin,kind:'latest'})} title={end+' '+formatTick(view.lastTick)} aria-label={end}>
        <SkipForward size={16}/><span>{end}</span></button>}
    </>,timeline)}
  </>;
}
