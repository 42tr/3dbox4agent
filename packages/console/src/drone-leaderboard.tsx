import React,{useEffect,useRef,useState} from 'react';
import {ArrowClockwise,Play} from '@phosphor-icons/react';
import {loginUrl} from './console-session';
import {trainingRequest} from './drone-training-client';
import styles from './drone-leaderboard.css';
type Entry={id:string;rank:number;createdAt:string;seconds:number;rawSeconds:number;collisions:number;penaltySeconds:number;deltaBestSeconds:number;deltaPreviousSeconds:number|null;deltaPreviousBestSeconds:number|null;previousAttemptId:string|null;isBest:boolean;newBest:boolean};
type Group={id:string;courseName:string;courseHash:string;engineHash:string;courseReference:{id:string;version:number}|null;courseSource:string;mode:string;metric:string;collisionPenaltySeconds:number|null;total:number;bestSeconds:number;latestAt:string};
type Board={groups:Group[];selection:string|null;group:(Group&{configuration:{drone:{radius:number;maxSpeed:number;maxAcceleration:number;maxYawRate:number};timeLimitSeconds:number};offset:number;limit:number;hasMore:boolean;entries:Entry[];comparison:Entry|null})|null};
const modeNames:Record<string,string>={manual:'手动训练',baseline:'基准演示',mixed:'混合操控'};
const version=(g:Group)=>g.courseReference?'v'+g.courseReference.version:g.courseSource==='draft'?'草稿':'内置课程';
const rule=(g:Group)=>g.metric==='elapsed-v1'?'原用时':'碰撞加时 '+g.collisionPenaltySeconds+' 秒';
const delta=(n:number|null)=>n===null?'暂无前次记录':n===0?'持平':(n<0?'快 ':'慢 ')+Math.abs(n).toFixed(2)+' 秒';
export function DroneLeaderboard({authenticated,active=true,initialAttemptId=null,onReplay}:{authenticated:boolean;active?:boolean;initialAttemptId?:string|null;onReplay:(id:string)=>Promise<boolean>}){
 const [board,setBoard]=useState<Board|null>(null),[groupId,setGroupId]=useState(''),[targetId,setTargetId]=useState(initialAttemptId||''),[offset,setOffset]=useState(0),[refresh,setRefresh]=useState(0),[loading,setLoading]=useState(false),[error,setError]=useState(''),[pending,setPending]=useState('');
 const heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(active)heading.current?.focus({preventScroll:true})},[active]);
 const generation=useRef(0),comparison=useRef<HTMLElement>(null),focusComparison=useRef(false);
 useEffect(()=>{setTargetId(initialAttemptId||'');setGroupId('');setOffset(0)},[initialAttemptId]);
 useEffect(()=>{
  const epoch=++generation.current;if(!authenticated){setBoard(null);setError('');setLoading(false);return}if(!active)return;setLoading(true);setError('');
  const params=new URLSearchParams({limit:'20',offset:String(offset)});if(groupId)params.set('groupId',groupId);if(targetId)params.set('attemptId',targetId);
  void trainingRequest('leaderboard?'+params,{},undefined,true).then(value=>{if(generation.current!==epoch)return;setBoard(value);if(focusComparison.current){focusComparison.current=false;requestAnimationFrame(()=>comparison.current?.focus())}}).catch(e=>{if(generation.current===epoch)setError((e as Error).message)}).finally(()=>{if(generation.current===epoch)setLoading(false)});
  return ()=>{generation.current++};
 },[active,authenticated,groupId,targetId,offset,refresh]);
 async function replay(id:string){setPending(id);setError('');try{if(!await onReplay(id))setError('无法打开训练回放，请重试。')}catch(e){setError((e as Error).message)}finally{setPending('')}}
 const group=board?.group,selected=group?.comparison;
 return <section className="dt-leaderboard" aria-label="训练成绩排行" aria-busy={loading}>
  <style>{styles}</style>
  <div className="dt-results-heading"><div><h2 ref={heading} tabIndex={-1}>训练成绩排行</h2><p>按完成用时升序排列，查看个人最佳和复练变化。</p></div><button aria-label="刷新训练成绩" disabled={!authenticated||loading||!!pending} onClick={()=>setRefresh(x=>x+1)}><ArrowClockwise size={15}/><span>刷新</span></button></div>
  <p>仅统计服务端已保存的完成记录。同课程版本与配置、同飞行内核、同操控方式分别排名；相同用时并列。所有记录归当前管理员共享，不区分训练者。</p>
  {!authenticated&&<p role="status"><a href={loginUrl()}>登录查看训练成绩</a>。临时练习和本地导入回放不参与排名。</p>}
  {error&&<div className="dt-results-error" role="alert"><p>{error}</p><button onClick={()=>{setGroupId('');setTargetId('');setOffset(0);setRefresh(x=>x+1)}}>重新读取现有成绩</button></div>}
  {loading&&<p role="status">正在读取训练成绩…</p>}
  {authenticated&&!loading&&!error&&board&&!board.groups.length&&<p role="status">暂无完成成绩。完成一次自动保存的训练后，可在这里查看排名；未完成、超时和重置记录仍在训练历史中。</p>}
  {authenticated&&board&&board.groups.length>0&&<label className="dt-results-select">成绩分组<select aria-label="成绩分组" value={groupId||board.selection||''} disabled={loading||!!pending} onChange={e=>{setGroupId(e.target.value);setOffset(0)}}>{board.groups.map(g=><option key={g.id} value={g.id}>{g.courseName} · {version(g)} · {modeNames[g.mode]} · {rule(g)} · 内核 {g.engineHash.slice(0,8)}</option>)}</select></label>}
  {!loading&&!error&&group&&<>
   <div className="dt-results-summary"><h3>{group.courseName}</h3><p>{version(group)} · {modeNames[group.mode]} · {rule(group)}</p><p>共 {group.total} 次完成 · 本组最佳 {group.bestSeconds.toFixed(2)} 秒</p><p>{group.metric==='elapsed-v1'?'按原用时排名，不给旧记录补算碰撞加时。':'计分用时＝原用时＋碰撞次数×'+group.collisionPenaltySeconds+' 秒。加时不改变飞行时限。'}</p></div>
   <details className="dt-results-config"><summary>本组固定配置</summary><p>机体半径 {group.configuration.drone.radius} m · 限速 {group.configuration.drone.maxSpeed} m/s · 加速度 {group.configuration.drone.maxAcceleration} m/s² · 偏航 {group.configuration.drone.maxYawRate} rad/s · 时限 {group.configuration.timeLimitSeconds} 秒</p><p>课程指纹 <code>{group.courseHash}</code></p><p>飞行内核 <code>{group.engineHash}</code></p></details>
   {targetId&&<section ref={comparison} tabIndex={-1} className="dt-results-comparison" aria-label="本次成绩对比"><h3>本次成绩对比</h3>{selected?<><p>{new Date(selected.createdAt).toLocaleString('zh-CN')} · 第 {selected.rank} 名{selected.isBest?' · 本组最佳':''}{selected.newBest?' · 当时刷新最佳':''}</p><dl><div><dt>本次用时</dt><dd>{selected.seconds.toFixed(2)} 秒</dd></div><div><dt>距本组最佳</dt><dd>{selected.deltaBestSeconds===0?'持平':selected.deltaBestSeconds.toFixed(2)+' 秒'}</dd></div><div><dt>较上一次完成</dt><dd>{delta(selected.deltaPreviousSeconds)}</dd></div><div><dt>较此前最佳</dt><dd>{selected.deltaPreviousBestSeconds===null?'首次完成':delta(selected.deltaPreviousBestSeconds)}</dd></div></dl></>:<p>当前记录尚未完成，或不属于所选分组。可选择下面的完成记录进行对比。</p>}</section>}
   <ol className="dt-results-list" aria-label="完成成绩"><li className="dt-results-list-heading" aria-hidden="true"><span>名次</span><span>成绩与记录</span><span>操作</span></li>{group.entries.map(item=><li key={item.id} data-attempt-id={item.id} aria-current={item.id===targetId?'true':undefined}><strong className="dt-results-rank">{item.rank}</strong><div><strong>{item.seconds.toFixed(2)} 秒{item.isBest?' · 最佳':''}</strong><p>{new Date(item.createdAt).toLocaleString('zh-CN')}</p><p>原用时 {item.rawSeconds.toFixed(2)} 秒 · 碰撞 {item.collisions} 次{group.metric!=='elapsed-v1'?' · 加时 '+item.penaltySeconds.toFixed(2)+' 秒':''}</p><p>较上次：{delta(item.deltaPreviousSeconds)}</p></div><div className="dt-results-row-actions"><button disabled={!!pending} onClick={()=>{focusComparison.current=true;setGroupId(group.id);setOffset(0);setTargetId(item.id);setRefresh(x=>x+1)}}>对比</button><button disabled={!!pending} onClick={()=>void replay(item.id)}><Play size={13}/>回放</button></div></li>)}</ol>
   <div className="dt-results-pages"><span>第 {Math.min(group.offset+1,group.total)}–{Math.min(group.offset+group.entries.length,group.total)} / {group.total} 条</span><button disabled={group.offset===0||!!pending} onClick={()=>setOffset(Math.max(0,group.offset-20))}>上一页</button><button disabled={!group.hasMore||!!pending} onClick={()=>setOffset(group.offset+20)}>下一页</button></div>
   <p>排名随历史记录增删重新计算。旧课程被删除后，保留的完成记录仍可比较和回放。</p>
  </>}
 </section>;
}
