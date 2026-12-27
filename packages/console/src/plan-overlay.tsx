import type {TaskNode} from './task-chain';

declare global {
  interface Window { SandboxAgentVisual:{color:(role:string)=>string} }
}

type MapAgent={id:string;name:string;role:string;x:number;y:number;disabled:boolean;route?:[number,number][]};
type Props={
  agents:MapAgent[];
  tasks:TaskNode[];
  selected?:MapAgent;
  size:number;
  inspect:(id:string)=>void;
};

// The base canvas retains terrain, structures and network links. Interactive
// markers use CSS pixels so zoom and small screens do not shrink the hit area.
export function PlanOverlay({agents,tasks,selected,size,inspect}:Props) {
  const palette=window.SandboxAgentVisual;
  const place=(x:number,y:number)=>({left:100*x/size+'%',top:100*y/size+'%'});
  const route=selected?.route?.length?[[selected.x,selected.y],...selected.route].map(p=>p.join(',')).join(' '):null;
  return <div className="mc-plan-overlay" role="group" aria-label="俯视图设备">
    {route&&<svg viewBox={'0 0 '+size+' '+size} preserveAspectRatio="none" aria-hidden="true" fill="none">
      <polyline points={route} vectorEffect="non-scaling-stroke" stroke="#18444a" strokeWidth="5"/>
      <polyline points={route} vectorEffect="non-scaling-stroke" stroke="#71fadd" strokeWidth="2.5" strokeDasharray="6 4"/>
    </svg>}
    {tasks.map(task=>task.target&&<span className="mc-plan-target" key={task.id} data-task={task.id}
      style={place(...task.target)} aria-hidden="true"/>)}
    {agents.map(agent=>{
      const name=agent.name+(agent.disabled?' · 已退出':'');
      return <button type="button" key={agent.id} aria-pressed={selected?.id===agent.id}
        aria-label={'检查'+name} style={place(agent.x,agent.y)} onClick={()=>inspect(agent.id)}
        data-right={agent.x>.75*size} data-top={agent.y<.18*size}>
        <i style={{background:agent.disabled?'#8a9893':palette.color(agent.role)}}/><span>{name}</span>
      </button>;
    })}
  </div>;
}
