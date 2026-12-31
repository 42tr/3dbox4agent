import {mazeLevels,mazePitch} from './maze-levels';

type Position={x:number;y:number};
type Wall=Position & {id:string;w:number;h:number};
type Move={
  agentId:string;type:string;status:string;
  direction?:{start:Position;bearingDeg:number;distanceM:number};
  result?:{position?:Position;completedM?:number};
};
type Frame={
  sceneId:string;tasks:{id:string;target?:number[];status?:string}[];obstacles:Wall[];agents:(Position & {id:string;speed?:number})[];
  actions?:Move[];done:boolean;failed?:boolean;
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
  // The one-way lane beyond the last junction is not a grid interval.
  // Use its actual end point, including the short last tick on normal.
  let crossing:Segment|undefined;
  let distance=0;
  for(const a of s.actions||[]){
    const start=a.direction?.start, end=a.result?.position;
    if(!start||!end||a.agentId!=='rover-1'||a.type!=='move')continue;
    const dx=end.x-start.x,dy=end.y-start.y;
    if(end.y<8-1e-5&&Math.abs(start.y-8)<1e-5&&a.direction?.bearingDeg===0){
      const h=Math.round(-dy*100)/100;
      crossing={x:Math.round(start.x),y:8-h/2,w:1.7,h,repeated:false};
      continue;
    }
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
  if(crossing)lines.push(crossing);
  return {segments:lines,distance:distance+(crossing?.h??0),repeated:distance-segments.size*stride};
}

// A replay can be opened without its Control verdict. Check the recorded
// displacement before calling a pose on the outside pad a successful exit.
function completedCrossing(s:Frame,x:number,y:number){
  if(x!==128||y!==2)return false;
  const near=(v:number|undefined,target:number)=>v!==undefined&&Math.abs(v-target)<1e-5;
  const moves=s.actions??[];
  for(let i=moves.length-1;i>=0;i--){
    const a=moves[i],d=a.direction,r=a.result;
    if(a.type!=='move'||a.agentId!=='rover-1')continue;
    return a.status==='completed'&&near(d?.start?.x,x)&&near(d?.start?.y,8)
      &&near(d?.bearingDeg,0)&&near(d?.distanceM,8-y)&&near(r?.completedM,8-y)
      &&near(r?.position?.x,x)&&near(r?.position?.y,y);
  }
  return false;
}

// Operator-only reconstruction of the local view from a recorded World frame.
// No state or map from the observer is ever passed back to the controller.
export function explorationView(s:Frame){
  if(!isExploration(s))return;
  const rover=s.agents.find(a=>a.id==='rover-1');
  if(!rover)return;
  // A westward movement can leave y a few ulps from the junction.
  const x=Math.round(rover.x*100)/100,y=Math.round(rover.y*100)/100;
  // Read the actual task from the recording. Old runs ended inside the gate.
  const [exitX,exitY]=s.tasks[0].target??[128,8];
  const legacy=exitY===8,approach=!legacy&&x===exitX&&y===8;
  const atTarget=Math.abs(rover.x-exitX)<1e-5&&Math.abs(rover.y-exitY)<1e-5;
  const atExit=atTarget&&(legacy||completedCrossing(s,exitX,exitY));
  const active=s.actions?.find(a=>a.agentId===rover.id&&['accepted','pending'].includes(a.status));
  const level=frameLevel(s),pitch=mazePitch(level),half=pitch/2;
  const junction=(v:number)=>(v-8)%pitch===0;
  const whole=junction(x)&&junction(y);
  const options=active||atExit||s.done||y<8?[]:approach?[{name:'北',x:exitX,y:exitY}]:deltas.flatMap(([dx,dy],dir)=>{
    const mx=x+dx*half,my=y+dy*half;
    if(mx<8||mx>248||my<8||my>248)return [];
    if(!whole&&(!junction(mx)||!junction(my)))return [];
    if(s.obstacles.some(o=>mx>=o.x&&mx<=o.x+o.w&&my>=o.y&&my<=o.y+o.h))return [];
    return [{name:directions[dir],x:mx,y:my}];
  });
  const confirmed=atExit&&s.done&&!s.failed&&s.tasks[0].status==='done';
  const status=confirmed?(legacy?'旧规则 · 已在门内确认出口':'已走出北门'):
    atTarget&&!atExit?'缺少完整的穿门记录':
    s.done?'本轮已结束':atExit?(legacy?'到达旧版确认点':'已穿过北门，等待出口确认'):
    approach||y<8?(active?'正在穿过北门':'北门内侧，向北行驶 '+(y-exitY)+' 米出门'):
    active?.direction?'向'+directions[active.direction.bearingDeg/90]+'移动 '+active.direction.distanceM+' 米':
    options.length===1?'死胡同，需原路返回':
    whole?'可走 '+half+' 或 '+pitch+' 米':'通道中段，可走 '+half+' 米';
  return {x,y,status,options,level,pitch,confirmed,legacy,...explorationTrail(s)};
}
export type MazeView=NonNullable<ReturnType<typeof explorationView>>;
