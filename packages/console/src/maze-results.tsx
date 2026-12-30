import type {MazeView} from './maze-view';

export function MazeTrace({view}:{view:MazeView}){
  const {distance,repeated,x,y,options,status,segments,pitch,level}=view;
  const {side}=level;
  const radius=Math.min(8,pitch/3);
  return <section className="mc-maze-trace" aria-label="探索轨迹">
    <div className="mc-connect-row"><b>探索轨迹 · {level.name}</b><span>已行驶 {distance} m</span></div>
    <svg viewBox="-8 -8 272 272" role="img" aria-label={'已走 '+distance+' 米，其中重复 '+repeated+' 米'}>
      {Array.from({length:side*side},(_,i)=>i===Math.floor(side*side/2)?null:
        <circle key={i} cx={8+i%side*pitch} cy={8+Math.floor(i/side)*pitch} r={Math.min(1.8,pitch/10)} fill="#3d4c5a"/>)}
      {segments.map(s=><rect key={(s.w>s.h?'x':'y')+s.x+','+s.y} x={s.x-s.w/2} y={s.y-s.h/2} width={s.w} height={s.h}
        strokeWidth="2.5" strokeLinejoin="round" fill={s.repeated?'#ffa66b':'#58c9b9'} stroke={s.repeated?'#ffa66b':'#58c9b9'}/>)}
      {options.map(o=><g key={o.name}>
        <line x1={x} y1={y} x2={o.x} y2={o.y} strokeWidth="2" strokeDasharray="2 2" stroke="#fff"/>
        <circle cx={o.x} cy={o.y} r={Math.min(3,pitch/6)} fill="#fff"/>
      </g>)}
      <circle cx={x} cy={y} r={radius} fill="#ffffff" stroke="#a7b4ff" strokeWidth="2"/>
      <circle cx={x} cy={y} r={radius*.4} fill="#2e3871"/>
    </svg>
    <div className="mc-maze-legend"><span>首次经过</span><span>重复 {repeated} m</span><span>当前位置</span></div>
    <div className="mc-connect-row"><b>Agent 可选方向</b><strong>{options.map(o=>o.name).join(' · ')||'—'}</strong></div>
    <p>{status}</p>
  </section>;
}

export type MazeScore={
  wrong_turns:number; backtracks:number; dead_ends:number; efficiency:number;
  distance_m:number; shortest_distance_m:number; repeated_distance_m:number;
  elapsed_ticks:number; elapsed_seconds:number;
};

export function MazeResults({score:s}:{score:MazeScore}){
  const stats=[
    ['路线效率',(s.efficiency*100).toFixed(1)+'%'],
    ['错误转向',s.wrong_turns+' 次'],
    ['原路折返',s.backtracks+' 次'],
    ['行驶距离',s.distance_m+' m'],
    ['最短距离',s.shortest_distance_m+' m'],
    ['重复路段',s.repeated_distance_m+' m'],
  ];
  return <div className="mc-maze-results" role="group" aria-label="迷宫探索成绩">
    <dl>{stats.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <small>探到 {s.dead_ends} 个死胡同 · {s.elapsed_ticks} 步 · 用时 {s.elapsed_seconds} 秒</small>
    <details><summary>评分说明</summary>
      <p>在起点或岔路口第一次走入偏离出口的支路，计一次错误转向。沿刚走过的路掉头，计一次折返。同一路段双向合计，只扣除首次经过的距离。</p>
      <p>完成后用最短距离除以实际行驶距离计算路线效率。未完成时效率为零。用时包含 Agent 思考时间。</p>
    </details>
  </div>;
}
