type Position={x:number;y:number};
type Wall=Position & {id:string;w:number;h:number};
type Move={
  agentId:string;type:string;status:string;
  direction?:{start:Position;bearingDeg:number;distanceM:number};
  result?:{position?:Position;completedM?:number};
};
type Frame={
  sceneId:string;tasks:{id:string}[];obstacles:Wall[];agents:(Position & {id:string})[];
  actions?:Move[];done:boolean;
};
type Segment=Position & {w:number;h:number;repeated:boolean};
const directions=['北','东','南','西'];
const deltas=[[0,-1],[1,0],[0,1],[-1,0]];
const stride=7.5;
export const trailColor=(repeated:boolean)=>repeated?'#df661b':'#008b85';

export function isExploration(s:Frame){
  return s.sceneId==='garden-maze-v1'&&s.tasks.length===1&&s.tasks[0].id==='exit'
    &&s.obstacles.some(o=>o.id.startsWith('maze-hedge-'));
}

// Build only from positions already reached at the displayed tick. This also
// works on a cold replay, a backwards seek and a truncated history window.
export function explorationTrail(s:Frame){
  const segments=new Map<string,Segment>();
  let distance=0;
  for(const a of s.actions||[]){
    const start=a.direction?.start, end=a.result?.position;
    if(!start||!end||a.agentId!=='rover-1'||a.type!=='move')continue;
    const dx=end.x-start.x,dy=end.y-start.y;
    const n=Math.min(4,Math.round(Math.hypot(dx,dy)/stride));
    for(let i=0;i<n;i++){
      const x=Math.round((start.x+dx*(i+.5)/n)*4)/4, y=Math.round((start.y+dy*(i+.5)/n)*4)/4;
      const key=x+','+y;
      segments.set(key,{x,y,w:Math.abs(dx)>1?stride:1.7,h:Math.abs(dy)>1?stride:1.7,repeated:segments.has(key)});
      distance+=stride;
    }
  }
  return {segments:[...segments.values()],distance,repeated:distance-segments.size*stride};
}

// Operator-only reconstruction of the local view from a recorded World frame.
// No state or map from the observer is ever passed back to the controller.
export function explorationView(s:Frame){
  if(!isExploration(s))return;
  const rover=s.agents.find(a=>a.id==='rover-1');
  if(!rover)return;
  // A westward movement can leave y a few ulps from the junction.
  const x=Math.round(rover.x*100)/100,y=Math.round(rover.y*100)/100,atExit=x===128&&y===8;
  const active=s.actions?.find(a=>a.agentId===rover.id&&['accepted','pending'].includes(a.status));
  const junction=(v:number)=>(v-8)%30===0;
  const whole=junction(x)&&junction(y);
  const options=active||atExit||s.done?[]:deltas.flatMap(([dx,dy],dir)=>{
    const mx=x+dx*15,my=y+dy*15;
    if(mx<8||mx>248||my<8||my>248)return [];
    if(!whole&&(!junction(mx)||!junction(my)))return [];
    if(s.obstacles.some(o=>mx>=o.x&&mx<=o.x+o.w&&my>=o.y&&my<=o.y+o.h))return [];
    return [{name:directions[dir],x:mx,y:my}];
  });
  const status=active?.direction?'向'+directions[active.direction.bearingDeg/90]+'移动 '+active.direction.distanceM+' 米':
    atExit?(s.done?'已走出北门':'到达北门，等待确认'):s.done?'本轮已结束':options.length===1?'死胡同，需原路返回':
    whole?'可走 15 或 30 米':'通道中段，可走 15 米';
  return {x,y,status,options,...explorationTrail(s)};
}
export type MazeView=NonNullable<ReturnType<typeof explorationView>>;
