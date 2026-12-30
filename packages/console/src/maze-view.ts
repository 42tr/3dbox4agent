import {mazeLevels,mazePitch} from './maze-levels';

type Position={x:number;y:number};
type Wall=Position & {id:string;w:number;h:number};
type Move={
  agentId:string;type:string;status:string;
  direction?:{start:Position;bearingDeg:number;distanceM:number};
  result?:{position?:Position;completedM?:number};
};
type Frame={
  sceneId:string;tasks:{id:string}[];obstacles:Wall[];agents:(Position & {id:string;speed?:number})[];
  actions?:Move[];done:boolean;
};
type Segment=Position & {w:number;h:number;repeated:boolean};
const directions=['北','东','南','西'];
const deltas=[[0,-1],[1,0],[0,1],[-1,0]];
// Replays carry the rover speed even without the original run config.
// A full move always lasts four ticks. Older recordings used the first level.
function frameLevel(s:Frame){
  const speed=s.agents.find(a=>a.id==='rover-1')?.speed;
  return mazeLevels.find(level=>mazePitch(level)/4===speed)??mazeLevels[0];
}
export const trailColor=(repeated:boolean)=>repeated?'#df661b':'#008b85';

export function isExploration(s:Frame){
  return s.sceneId==='garden-maze-v1'&&s.tasks.length===1&&s.tasks[0].id==='exit'
    &&s.obstacles.some(o=>o.id.startsWith('maze-hedge-'));
}

// Build only from positions already reached at the displayed tick. This also
// works on a cold replay, a backwards seek and a truncated history window.
export function explorationTrail(s:Frame){
  const stride=mazePitch(frameLevel(s))/4;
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
  // Keep scoring at tick resolution but draw each continuous, same-colour
  // straight just once. A dense run can otherwise require over 1,500 shapes.
  const lines:Segment[]=[];
  for(const s of segments.values()){
    const horizontal=s.w>s.h;
    const dx=horizontal?stride:0,dy=horizontal?0:stride;
    const continues=(n:number)=>{
      const next=segments.get((s.x+n*dx)+','+(s.y+n*dy));
      return next&&next.repeated===s.repeated&&(next.w>next.h)===horizontal;
    };
    if(continues(-1))continue;
    let extra=0;
    while(continues(extra+1))extra++;
    lines.push({x:s.x+dx*extra/2,y:s.y+dy*extra/2,w:s.w+dx*extra,h:s.h+dy*extra,repeated:s.repeated});
  }
  return {segments:lines,distance,repeated:distance-segments.size*stride};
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
  const level=frameLevel(s),pitch=mazePitch(level),half=pitch/2;
  const junction=(v:number)=>(v-8)%pitch===0;
  const whole=junction(x)&&junction(y);
  const options=active||atExit||s.done?[]:deltas.flatMap(([dx,dy],dir)=>{
    const mx=x+dx*half,my=y+dy*half;
    if(mx<8||mx>248||my<8||my>248)return [];
    if(!whole&&(!junction(mx)||!junction(my)))return [];
    if(s.obstacles.some(o=>mx>=o.x&&mx<=o.x+o.w&&my>=o.y&&my<=o.y+o.h))return [];
    return [{name:directions[dir],x:mx,y:my}];
  });
  const status=active?.direction?'向'+directions[active.direction.bearingDeg/90]+'移动 '+active.direction.distanceM+' 米':
    atExit?(s.done?'已走出北门':'到达北门，等待确认'):s.done?'本轮已结束':options.length===1?'死胡同，需原路返回':
    whole?'可走 '+half+' 或 '+pitch+' 米':'通道中段，可走 '+half+' 米';
  return {x,y,status,options,level,pitch,...explorationTrail(s)};
}
export type MazeView=NonNullable<ReturnType<typeof explorationView>>;
