import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {
  ArrowClockwise,ArrowCounterClockwise,ArrowLeft,ArrowsOut,CheckCircle,ClipboardText,
  ClockCountdown,FlowArrow,GitBranch,GitMerge,Hourglass,Minus,Pause,Play,Plus,
  SidebarSimple,SkipForward,Stop,TreeStructure,WarningCircle,X,
} from '@phosphor-icons/react';
import {trialLimit} from './world-trial';
import {assignmentMessage} from '../manual-assignment';
import {
  W,H,GAP,addBlock,bezier,blocks,connect,deleteBlock,example,kinds,layout,pinPosition,portName,portY,
  split,status,summary,unlink,wireKey,wires,type Block,type Change,type Kind,type Pin,type Point,type Positions,type Port,type Wire
} from './task-flow-model';
import {FlowInspector} from './task-flow-inspector';
import css from './task-flow.css';

const icons={task:ClipboardText,branch:GitBranch,wait:Hourglass,delay:ClockCountdown,join:GitMerge};
const help:Record<Kind,string>={
  task:'选择作业目标、行为、设备能力和耗时',branch:'进入时判断一次，分别连接“是”和“否”',
  wait:'逐步检查，直到条件满足或超时',delay:'经过指定步数后放行',join:'等待任一或全部路径到达'
};
const states:Record<string,string>={blocked:'未能执行',active:'执行中',done:'已完成',pending:'待触发',skipped:'已跳过',ready:'就绪',waiting:'等待中'};
type View=Point&{scale:number};
type Drag={type:'move'|'pan'|'wire';pointer:number;start:Point;origin:Point;node?:string;pin?:Pin;moved:boolean};
type Props={
  evaluate:()=>void;
  doc:any; initialId:string|null; change:Change; close:(taskId?:string)=>void;
  locate:(id:string)=>void; addDevice:()=>void; saved:string; notice:string; issues:any[]; busy:boolean;
  undo:()=>void; redo:()=>void; canUndo:boolean; canRedo:boolean; trial:any; playing:boolean;
  start:(play:boolean)=>void; pause:(running:boolean)=>void; stop:()=>void; step:()=>void;
};
const clamp=(v:number,min:number,max:number)=>Math.max(min,Math.min(max,v));
const round=(v:number)=>Math.round(clamp(v,-99000,99000)/4)*4;
const coords=(a:Point)=>({x:round(a.x),y:round(a.y)});
function camera(points:Positions,rect:DOMRect):View{
  const values=Object.values(points);
  if(!values.length)return {x:0,y:0,scale:1};
  const left=Math.min(...values.map(p=>p.x)),top=Math.min(...values.map(p=>p.y));
  const width=Math.max(...values.map(p=>p.x))-left+W,height=Math.max(...values.map(p=>p.y))-top+H;
  const scale=clamp(Math.min((rect.width-100)/width,(rect.height-136)/height),.12,1.14);
  return {scale,x:(rect.width-width*scale)/2-left*scale,y:(rect.height-height*scale)/2-top*scale-12};
}
function wireStatus(w:Wire,world:any,byId:Map<string,Block>){
  const from=byId.get(w.from),to=byId.get(w.to);
  if(!from||!to||!world)return '';
  const result=world.taskFlowState?.nodes[w.from]?.outcome;
  if(status(from,world)==='skipped'||result&&result!==w.port)return 'off';
  if(result||status(from,world)==='done')return 'hit';
  return '';
}
export function TaskFlowEditor(props:Props){
  const {doc,change,trial,playing,busy,issues}=props;
  const locked=busy||!!trial, dialog=useRef<HTMLDialogElement>(null),stage=useRef<HTMLDivElement>(null);
  const [view,setView]=useState<View>({x:60,y:90,scale:1});
  const [selected,setSelected]=useState<string|null>(props.initialId), [line,setLine]=useState<Wire|null>(null);
  const [armed,setArmed]=useState<Pin|null>(null),[pointer,setPointer]=useState<Point|null>(null);
  const [moving,setMoving]=useState<{id:string;pos:Point}|null>(null);
  const [showInspector,setInspector]=useState(true);
  const [frame,review]=useState<number|null>(null);
  const drag=useRef<Drag|null>(null),fitNext=useRef(true);
  const nodes=useMemo(()=>blocks(doc),[doc]), links=useMemo(()=>wires(doc),[doc]);
  const byId=useMemo(()=>new Map(nodes.map(n=>[n.id,n])),[nodes]);
  const positions=useMemo(()=>layout(doc),[doc]);
  const currentPositions=useRef(positions);currentPositions.current=positions;
  const points=moving?{...positions,[moving.id]:moving.pos}:positions;
  const node=selected?byId.get(selected):undefined;
  const edge=line?links.find(e=>wireKey(e)===wireKey(line)):undefined;
  const world=frame!==null&&!playing&&trial?.frames[frame]||trial?.world;
  const last=trial?.frames.length-1, reached=trial&&(trial.world.done||trialLimit(trial));
  const hasAgent=doc.entities.some((e:any)=>e.kind==='agent');
  const issue=issues.find((i:any)=>i.severity==='error'),warning=issues.find((i:any)=>i.severity==='warning');
  const problem=!hasAgent?'先添加一台设备，用于执行任务':!doc.tasks.length?'添加至少一项作业任务':issue?.message;
  const source=armed?byId.get(armed.from):undefined;
  function fit(){if(stage.current)setView(camera(positions,stage.current.getBoundingClientRect()))}
  useLayoutEffect(()=>{
    const el=dialog.current!;el.showModal();
    const observer=new ResizeObserver(()=>{
      if(stage.current)setView(camera(currentPositions.current,stage.current.getBoundingClientRect()));
    });
    observer.observe(stage.current!);
    return ()=>{observer.disconnect();el.close()};
  },[]);
  useLayoutEffect(()=>{
    if(fitNext.current){fitNext.current=false;fit()}
  },[doc,showInspector]);
  useEffect(()=>{
    if(!trial||playing)review(null);
    if(trial)cancel();
  },[!!trial,playing]);
  function cancel(){setArmed(null);setPointer(null);setMoving(null);drag.current=null}
  function dismiss(){props.close(node?.type==='task'?node.id:undefined)}
  function select(id:string|null,open=true){
    setSelected(id);setLine(null);
    if(open)setInspector(true);
  }
  function focusNode(id:string){
    cancel();select(id);
    const p=points[id];
    if(!p||!stage.current)return;
    const scale=clamp(view.scale,.8,1.35);
    const rect=stage.current.getBoundingClientRect();
    setView({x:rect.width/2-(p.x+W/2)*scale,y:rect.height/2-(p.y+H/2)*scale,scale});
  }
  function edit(mutate:(d:any)=>void){
    if(locked)return false;
    return change(mutate);
  }
  function wire(pin:Pin,to:string){
    cancel();
    if(edit(d=>{d.taskLayout=positions;connect(d,{from:pin.from,port:pin.port,to})}))select(to);
  }
  function arm(pin:Pin){
    if(locked)return;
    if(armed?.from===pin.from&&armed.port===pin.port){cancel();return}
    setPointer(null);setArmed(pin);select(pin.from);
  }
  function disconnect(l:Wire){
    cancel();
    if(edit(d=>{d.taskLayout=positions;unlink(d,l)}))setLine(null);
  }
  function remove(){
    cancel();
    if(edge){disconnect(edge);return}
    if(node&&edit(d=>{d.taskLayout={...positions};deleteBlock(d,node.id)}))select(null);
  }
  function rearrange(){
    cancel();fitNext.current=true;
    if(!edit(d=>{delete d.taskLayout})){fitNext.current=false;fit()}
  }
  function add(kind:Kind,options:{at?:Point;clone?:Block;between?:Wire;before?:string}={}){
    const {at,clone,between,before}=options;
    let id='';
    const pin=clone||between||before?null:armed;
    const ok=edit(d=>{
      id=addBlock(d,kind,clone);
      const destination=between?.to??before;
      if(destination){
        // An insertion on an edge redirects just that edge. A new trigger
        // on a task must wait for all of the task's existing predecessors.
        for(const l of between?[between]:links.filter(l=>l.to===destination)){
          unlink(d,l);
          connect(d,{...l,to:id});
        }
        connect(d,{from:id,to:destination,port:split(kind)?'yes':'out'});
        if(d.taskLayout){
          const at=positions[destination];
          d.taskLayout={[id]:at};
          for(const [key,p] of Object.entries(positions)){
            d.taskLayout[key]=p.x>=at.x?coords({x:p.x+W+GAP,y:p.y}):p;
          }
        }
      }else{
        if(pin)connect(d,{from:pin.from,port:pin.port,to:id});
        let pos=at;
        if(!pos){
          const ref=pin?.from??clone?.id??node?.id??nodes[nodes.length-1]?.id;
          const base=ref?positions[ref]:undefined;
          pos=base?{x:base.x+(clone?0:W+GAP),y:base.y+(clone?H+48:pin?.port==='no'?H+44:0)}:{x:0,y:0};
          while(Object.values(positions).some(p=>Math.abs(p.x-pos!.x)<W+35&&Math.abs(p.y-pos!.y)<H+40))pos.y+=H+54;
        }
        d.taskLayout={...positions,[id]:coords(pos)};
      }
    });
    if(ok){fitNext.current=!at;cancel();select(id)}
  }
  function history(action:()=>void){cancel();action()}
  function local(clientX:number,clientY:number){
    const r=stage.current!.getBoundingClientRect();
    return {x:(clientX-r.left-view.x)/view.scale,y:(clientY-r.top-view.y)/view.scale};
  }
  function zoom(factor:number,center?:Point){
    const r=stage.current!.getBoundingClientRect();
    const point=center??{x:r.width/2,y:r.height/2},scale=clamp(view.scale*factor,.12,2);
    setView({x:point.x-(point.x-view.x)*scale/view.scale,y:point.y-(point.y-view.y)*scale/view.scale,scale});
  }
  function begin(e:React.PointerEvent,op:Drag['type'],v?:Block,port?:Port){
    if(e.button!==0&&e.button!==1)return;
    e.stopPropagation();
    if(drag.current)return;
    if(armed&&v&&op==='move'){wire(armed,v.id);return}
    if(v&&op!=='wire')select(v.id);
    if(locked&&op!=='pan')return;
    if(op==='pan'){cancel();select(null,false)}
    const pin=v&&port?{from:v.id,port}:undefined;
    if(pin)arm(pin);
    const position=v?positions[v.id]:view;
    drag.current={pointer:e.pointerId,start:{x:e.clientX,y:e.clientY},origin:position,type:op,node:v?.id,pin,moved:false};
    stage.current!.setPointerCapture(e.pointerId);
  }
  function move(e:React.PointerEvent){
    const a=drag.current;
    if(armed)setPointer(local(e.clientX,e.clientY));
    if(!a||a.pointer!==e.pointerId)return;
    const dx=e.clientX-a.start.x,dy=e.clientY-a.start.y;
    if(!a.moved&&Math.hypot(dx,dy)<3)return;
    a.moved=true;
    if(a.type==='pan')setView({...view,x:a.origin.x+dx,y:a.origin.y+dy});
    else if(a.type==='move'&&a.node)setMoving({id:a.node,pos:coords({x:a.origin.x+dx/view.scale,y:a.origin.y+dy/view.scale})});
    else if(a.type==='wire'&&a.pin)setArmed(a.pin);
  }
  function end(e:React.PointerEvent){
    const a=drag.current;if(!a||a.pointer!==e.pointerId)return;
    drag.current=null;setMoving(null);
    if(a.type==='move'&&moving&&a.moved)edit(d=>{d.taskLayout={...positions,[moving.id]:moving.pos}});
    if(a.type==='wire'&&a.pin&&a.moved){
      const target=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
      if(target)wire(a.pin,target);
    }
  }
  function keys(e:React.KeyboardEvent){
    e.stopPropagation();
    if(e.key==='Escape'){e.preventDefault();if(armed||moving)cancel();else dismiss();return}
    if((e.target as HTMLElement).closest('input,textarea,select')||locked)return;
    const mod=e.metaKey||e.ctrlKey;
    if(mod&&e.key.toLowerCase()==='z'){e.preventDefault();history(e.shiftKey?props.redo:props.undo)}
    if(mod&&e.key.toLowerCase()==='d'&&node){e.preventDefault();add(node.type,{clone:node})}
    if(e.key==='Delete'||e.key==='Backspace'){e.preventDefault();remove()}
  }
  const from=armed&&points[armed.from]?pinPosition(points[armed.from],armed.port):null;
  const transform='translate('+view.x+'px,'+view.y+'px) scale('+view.scale+')';
  const pendingText=source&&armed?'从“'+source.name+'”的“'+portName(source.type,armed.port)+'”出口连接 · 点选下游节点，或从工具栏添加节点':'';
  const failure=world?.failed&&world.events.find((e:any)=>e.kind==='run_failed');
  const failedTask=failure&&byId.get(failure.taskId);
  const explanation=failure&&(['repair_required','anomaly_unconfirmed','part_unavailable','materials_unavailable'].includes(failure.reason)
    ?assignmentMessage(failure.reason):failure.message);
  const alert=(failure?(failedTask?'「'+failedTask.name+'」':'')+explanation:'')||(!busy&&props.notice&&props.notice!==''&&!props.notice.startsWith('已打开')&&!props.notice.includes('世界服务正在试运行')?props.notice:'');
  return <dialog className="tf-dialog" ref={dialog} aria-label="任务编排" onKeyDown={keys} onCancel={e=>{e.preventDefault();if(armed)cancel();else dismiss()}}>
    <style>{css}</style>
    <div className="tf-header">
      <button type="button" onClick={dismiss} aria-label="返回场景"><ArrowLeft size={16}/><span>返回场景</span></button>
      <div className="tf-name"><FlowArrow size={21} weight="duotone"/><strong>任务编排</strong><span>{doc.name}</span></div>
      <span className="tf-spacer"/>
      {!trial?<><span className="tf-saved">{props.saved}</span>
        <button disabled={busy} onClick={props.evaluate} title="提取为独立试题，交给接入的 Agent 决策">Agent 试题</button>
        <button disabled={busy||!!problem} title={problem||'创建独立会话并暂停在第 0 步'} onClick={()=>props.start(false)}><SkipForward size={15}/>单步调试</button>
        <button disabled={busy||!!problem} className="se-primary" title={problem} onClick={()=>props.start(true)}><Play size={15} weight="fill"/>试运行</button>
      </>:<>
        <button disabled={busy||!!reached} onClick={()=>{review(null);props.pause(!playing)}}>{playing?<Pause size={15}/>:<Play size={15}/>}{playing?'暂停':'继续'}</button>
        <button disabled={busy||!!reached||playing} onClick={()=>{review(null);props.step()}}><SkipForward size={15}/>单步</button>
        <button className="se-primary" disabled={busy} onClick={props.stop}><Stop size={15}/>返回编辑</button>
      </>}
    </div>
    <div className="tf-toolbar">
      {!trial?<><div className="tf-palette">
        {(Object.keys(kinds) as Kind[]).map(k=>{
          const Icon=icons[k];
          return <button key={k} data-kind={k} title={help[k]} disabled={busy} draggable={!busy}
            onDragStart={e=>{e.dataTransfer.setData('application/x-3dbox-flow',k);e.dataTransfer.effectAllowed='copy'}}
            onClick={()=>add(k)}><Icon size={17} weight="duotone"/>{kinds[k]}</button>;
        })}
      </div>
      <span className="tf-spacer"/>
      <button className="tf-icon" disabled={busy||!props.canUndo} title="撤销" aria-label="撤销" onClick={()=>history(props.undo)}><ArrowCounterClockwise size={16}/></button>
      <button className="tf-icon" disabled={busy||!props.canRedo} title="重做" aria-label="重做" onClick={()=>history(props.redo)}><ArrowClockwise size={16}/></button>
      <button disabled={locked||!nodes.length} onClick={rearrange}><TreeStructure size={16}/>自动布局</button>
      </>:<>
        <strong className="tf-time" data-failed={world.failed}>{world.failed?'运行失败':world.done?'流程结束':frame!==null?'回看记录':playing?'运行中':'已暂停'} · T+{world.tick}</strong>
        <input id="tf-timeline" type="range" min={0} max={last} step={1} value={frame??last} aria-label="回看试运行" onChange={e=>{props.pause(false);review(Number(e.target.value))}}/>
        <button disabled={frame===null} onClick={()=>review(null)}>最新帧</button>
        <span className="tf-stats">{world.tasks.filter((t:any)=>t.status==='done').length} 完成 · {world.taskFlowState?.skipped.length??0} 跳过</span>
      </>}
      <button className="tf-icon" aria-label="节点属性面板" title="节点属性面板" aria-pressed={showInspector} onClick={()=>{fitNext.current=true;setInspector(!showInspector)}}><SidebarSimple size={17}/></button>
    </div>
    <div className="tf-body" data-inspect={showInspector}>
      <div className="tf-stage" role="region" aria-label="任务流程画布" ref={stage} data-wiring={!!armed}
        style={{backgroundSize:24*view.scale+'px '+24*view.scale+'px',backgroundPosition:view.x+'px '+view.y+'px'}}
        onPointerDown={e=>begin(e,'pan')} onPointerMove={move} onPointerUp={end} onPointerCancel={cancel}
        onWheel={e=>{e.stopPropagation();const r=e.currentTarget.getBoundingClientRect();zoom(Math.exp(-clamp(e.deltaY,-150,150)*.0018),{x:e.clientX-r.left,y:e.clientY-r.top})}}
        onDragOver={e=>{if(e.dataTransfer.types.includes('application/x-3dbox-flow'))e.preventDefault()}}
        onDrop={e=>{e.preventDefault();const k=e.dataTransfer.getData('application/x-3dbox-flow') as Kind;
          if(!Object.prototype.hasOwnProperty.call(kinds,k))return;
          const p=local(e.clientX,e.clientY);add(k,{at:{x:p.x-W/2,y:p.y-H/2}});
        }}>
        {!nodes.length&&!trial&&<div className="tf-empty" onPointerDown={e=>e.stopPropagation()}>
          <FlowArrow size={38} weight="duotone"/>
          <strong>从第一个节点开始</strong>
          <p>先放任务，或用等待条件指定何时出发。<br/>没有输入的节点会在流程开始时触发。</p>
          <div><button disabled={busy} className="se-primary" onClick={()=>add('task')}><Plus size={15}/>新增任务</button>
            <button disabled={busy} title={hasAgent?'添加定时出发和电量分支':'同时添加一台巡检车'} onClick={()=>{
              let id='';if(edit(d=>{id=example(d)})){fitNext.current=true;select(id)}
            }}><GitBranch size={16}/>添加巡检示例</button></div>
          {!hasAgent&&<small>示例会同时添加一台巡检车</small>}
        </div>}
        <div className="tf-plane" style={{transform}}>
          <svg className="tf-wires" aria-label="流程连线">
            {links.map(l=>{
              const a=points[l.from],b=points[l.to];if(!a||!b)return null;
              const curve=bezier(pinPosition(a,l.port),{x:b.x,y:b.y+H/2});
              const isSelected=edge&&wireKey(edge)===wireKey(l);
              const pick=()=>{cancel();select(null);setLine(l)};
              return <g key={wireKey(l)} data-port={l.port} data-state={wireStatus(l,world,byId)} data-selected={!!isSelected}
                data-linked={l.from===selected||l.to===selected} aria-label={byId.get(l.from)?.name+' 到 '+byId.get(l.to)?.name} role="button" tabIndex={0}
                onPointerDown={e=>{e.stopPropagation();pick()}} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();pick()}}}>
                <path d={curve} className="tf-hit"/>
                <path d={curve} className="tf-stroke"/>
                <path className="tf-tip" d={'M'+(b.x-8)+' '+(b.y+H/2)+' l-8 -4.5 v9Z'}/>
              </g>;
            })}
            {from&&pointer&&<path d={bezier(from,pointer)} className="tf-preview"/>}
          </svg>
          {nodes.map(v=>{
            const pos=points[v.id],Icon=icons[v.type],state=status(v,world),entry=!links.some(l=>l.to===v.id);
            const ports:Port[]=split(v.type)?['yes','no']:['out'];
            const outcome=world?.taskFlowState?.nodes[v.id]?.outcome;
            return <div key={v.id} className="tf-block" data-kind={v.type} data-block-id={v.id} data-state={state}
              data-selected={selected===v.id} data-origin={armed?.from===v.id} style={{left:pos.x,top:pos.y,width:W,height:H}}
              onPointerDown={e=>begin(e,'move',v)}>
              <button className="tf-card" title={v.name+' · '+summary(v,doc)} aria-label={'选择节点 '+v.name}
                onClick={e=>{if(!e.detail){if(armed)wire(armed,v.id);else select(v.id)}}}>
                <span className="tf-type"><Icon weight="duotone" size={18}/>{kinds[v.type]}</span>
                <strong>{v.name||'未命名'}</strong><span className="tf-detail">{summary(v,doc)}</span>
                {state?<span className="tf-state">{state==='done'&&split(v.type)?'走“'+portName(v.type,outcome)+'”':states[state]}</span>:
                  entry&&<span className="tf-state">开始</span>}
              </button>
              <button className="tf-port tf-in" aria-label={v.name+' 输入'} disabled={!armed} onClick={e=>{if(!e.detail&&armed)wire(armed,v.id)}}/>
              {ports.map(port=><button key={port} aria-label={v.name+' '+portName(v.type,port)+'出口'} title={'拖到下游节点，或先点此处再选目标'}
                className="tf-port tf-out" data-port={port} data-hit={port===outcome} style={{top:portY(port)}} disabled={locked}
                onPointerDown={e=>begin(e,'wire',v,port)} onClick={e=>{if(!e.detail)arm({from:v.id,port})}}>
                {port!=='out'&&<span>{portName(v.type,port)}</span>}
              </button>)}
            </div>;
          })}
        </div>
        {pendingText&&<div className="tf-connect-note" onPointerDown={e=>e.stopPropagation()}>{pendingText}<button className="tf-icon" aria-label="取消连线" onClick={cancel}><X size={14}/></button></div>}
        <div className="tf-zoom" onPointerDown={e=>e.stopPropagation()}>
          <button className="tf-icon" aria-label="缩小" onClick={()=>zoom(.8)}><Minus size={15}/></button>
          <button className="tf-icon" aria-label="原始比例" onClick={()=>zoom(1/view.scale)}>{Math.round(view.scale*100)}%</button>
          <button className="tf-icon" aria-label="放大" onClick={()=>zoom(1.25)}><Plus size={15}/></button>
          <button className="tf-icon" aria-label="适应画布" title="适应画布" onClick={fit}><ArrowsOut size={15}/></button>
        </div>
        <span className="tf-count">{doc.tasks.length} 项任务 · {nodes.length-doc.tasks.length} 个控制节点 · {links.length} 条连线</span>
      </div>
      {showInspector&&<FlowInspector key={node?.id??(edge?wireKey(edge):'guide')} doc={doc} node={node} edge={edge} nodes={nodes} links={links}
        world={world} locked={locked} jump={tick=>{
          const index=trial?.frames.findIndex((f:any)=>f.tick===tick);
          if(index>=0){props.pause(false);review(index)}
        }} locate={props.locate} focusNode={focusNode} disconnect={disconnect} arm={arm} armed={armed}
        patch={mutate=>edit(d=>{const data=blocks(d).find(v=>v.id===node?.id)?.data;if(data)mutate(data)})}
        remove={remove} duplicate={()=>{if(node)add(node.type,{clone:node})}} insert={kind=>add(kind,edge?{between:edge}:{before:node?.id})}/>}
    </div>
    <div className="tf-footer" role="status" data-alert={!!(alert||problem||warning)}>
      {alert||problem||warning?<WarningCircle size={16}/>:<CheckCircle size={16}/>}
      <span>{busy?'正在处理…':alert||problem||warning?.message||(trial?'拖动时间轴回看，选择节点查看条件结果。':'流程检查通过 · 拖动圆点连接节点，点击连线可插入条件。')}</span>
      {failedTask&&<button onClick={()=>focusNode(failedTask.id)}>定位作业</button>}
      {!hasAgent&&!locked&&<button onClick={props.addDevice}>添加首台设备</button>}
      <span className="tf-spacer"/>
      <span className="tf-tips">{trial?'试运行期间只读':'滚轮缩放 · 拖空白处平移 · Delete 删除'}</span>
    </div>
  </dialog>;
}
