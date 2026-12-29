import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,Check,CheckCircle,ClockCounterClockwise,Robot} from '@phosphor-icons/react';
import {QuickTest,useAuthoring} from './quick';
import {Publication} from './publish';
import {ConnectPanel,defaults} from './connect-panel';
import {useLaunch} from './launch';
import {useBoard,usePlayback} from './observation';
import {Monitor,PlaybackBar} from './monitor';
import {SurveyStage} from './stage';
import type {EditorProps} from './graph';
import styles from './workbench.css';

type Page='quick'|'check'|'runs';
// Keep the assignment in memory when switching to advanced editing or history.
// Only the draft is persisted. A release change invalidates its assignment.
export function useWorkbenchSession(release:string){
  const [config,configure]=useState(()=>defaults('demo'));
  const [calibration,remember]=useState<any>();
  const [editing,edit]=useState(false);
  const launch=useLaunch(release,()=>edit(false),owner=>configure(s=>({...s,owner})));
  useEffect(()=>{if(!release){edit(false);remember(undefined)}},[release]);
  return {config,configure,calibration,remember,editing,edit,launch};
}

type Props={
  session:ReturnType<typeof useWorkbenchSession>;
  editor:EditorProps;insertVehicle?:()=>string|undefined;release:string;page:Page;
  back:()=>void;open:(p:Page)=>void;advanced:()=>void;start:()=>void;history:()=>void;
  save:(signal:AbortSignal)=>Promise<string>;published:(id:string)=>void;
  busy:boolean;setBusy:(b:boolean)=>void;saved:string;
};

export function Workbench({session,editor,insertVehicle,release,page,back,open,advanced,start,history,save,published,busy,setBusy,saved}:Props){
  const {lib,d}=editor;
  const author=useAuthoring(editor);
  const {config,configure,calibration,remember,editing,edit,launch}=session;
  const observing=page==='runs'&&!!launch.active&&!editing;
  const board=useBoard(observing?launch.active:undefined);
  const player=usePlayback(board.trial);
  const focus=useRef<(point:number[])=>void>(()=>{});
  const locked=launch.busy||launch.playing||!!launch.issued;
  useEffect(()=>{
    if(!locked)return;
    setBusy(true);
    return ()=>setBusy(false);
  },[locked,setBusy]);
  const claimed=!!board.trial?.run_id||!!board.data?.finished||launch.playing;
  const step=observing&&claimed?3:page==='runs'?2:1;
  const tasks=()=>open('quick');
  const check=()=>open('check');
  const editAgent=()=>{
    if(launch.active)configure({...launch.active.config,owner:launch.active.config.mode==='demo'?'':launch.active.candidate.integration_id});
    launch.dismiss();edit(true);open('runs');
  };
  const hint=page==='quick'?author.simple?'点击车辆授权，点建筑或地面添加目标 · 拖动旋转，滚轮缩放':'编号为作业标识，虚线箭头表示依赖。高级设置可修改规则。'
    :page==='check'?'校题使用参考策略验证场景。正式测试将在连接 Agent 后开始。'
    :!observing?'选择接入方式，任务将沿用当前场景和授权。'
    :player.world?'青色为已行驶路线，橙色虚线为当前行驶计划。'
    :board.trial?.verdict?'本轮已结束，可核对验收证据。'
    :board.trial?.run_id?'Agent 已领取试题，正在连接实时画面…'
    :launch.playing?'正在运行内置示例…':'本轮使用独立仿真，领取后自动展示执行记录。';
  const status=player.world?(player.film.archive?'归档回放':!player.playing?'画面已暂停':player.index<player.last?'回看':'实时观察')+' · T+'+player.world.tick
    :page==='quick'?author.message:'';
  return <>
    <style>{styles}</style>
    <div className="ev-head wb-header">
      <button className="ev-quiet" aria-label="返回场景" title="返回场景" disabled={busy} onClick={back}><ArrowLeft/></button>
      <div className="ev-title"><Robot weight="duotone"/><strong>测试我的 Agent</strong></div>
      <nav className="ev-steps" aria-label="测试步骤">
        {['搭建场景','定义任务','连接 Agent','观察执行'].map((name,i)=>
          <button key={name} aria-current={step===i?'step':undefined} data-complete={step>i}
            disabled={busy||i===3&&!launch.active||i===2&&!release&&!!editor.errors.length}
            onClick={()=>{
              if(i===0)back();
              else if(i===1)tasks();
              else if(i===2&&observing)editAgent();
              else if(i===3){edit(false);open('runs')}
              else open(release?'runs':'check');
            }}><span aria-hidden="true">{step>i?<Check/>:i+1}</span>{name}</button>)}
      </nav>
      <div className="wb-right">
        <span className="ev-saved">{saved?'未保存':<><CheckCircle/>本机已保存</>}</span>
        <button className="ev-quiet" aria-label="查看已发布试题" title="已发布试题、批次与复盘" disabled={busy} onClick={history}><ClockCounterClockwise/>历史</button>
      </div>
    </div>
    <div className="wb-layout ev-content" data-observing={observing}>
      <div className="wb-scene">
        <SurveyStage editor={editor} author={author} editing={page==='quick'} world={player.world} trail={player.trail}
          focusRef={focus} hint={page==='quick'&&status?'':hint} status={status}/>
        {observing&&<PlaybackBar player={player} live={board.trial?.status==='running'}/>}
      </div>
      <aside className="wb-panel" key={page+'-'+(launch.active?.id||'')} aria-label="任务与测试">
        {page==='quick'&&<QuickTest editor={editor} author={author} insertVehicle={insertVehicle}
          focus={point=>focus.current(point)} advanced={advanced} check={check} start={start}/>}
        {page==='check'&&<>
          <div className="wb-subhead ev-line"><button className="ev-text" disabled={busy} onClick={tasks}><ArrowLeft/>返回任务</button>
            <span className="ev-grow"/><strong>校题与发布</strong></div>
          <Publication compact editor={editor} doc={lib.document} save={save} setBusy={setBusy}
            published={(id,job)=>{remember(job);published(id)}}/>
        </>}
        {page==='runs'&&!observing&&<ConnectPanel launch={launch} d={d} config={config} change={configure} history={history}/>}
        {observing&&<Monitor launch={launch} board={board} player={player} calibration={calibration}
          back={back} change={editAgent} history={history}/>}
      </aside>
    </div>
  </>;
}
