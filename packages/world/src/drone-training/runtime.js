'use strict';
const G=require('./geometry');
const {validateCourse,validatePresentation}=require('./course');
const DT=.05,MAX_FRAMES=6000;
const zero=()=>({forward:0,right:0,up:0,yaw:0,slow:false});
function create(course){
 const config=validateCourse(course),geometry=G.compileGeometry(config);
 const run={config,geometry,state:{revision:0,status:'ready',episode:1,tick:0,activeTicks:0,countdown:config.countdownSeconds,position:[...config.spawn],velocity:[0,0,0],yaw:config.spawnYaw||0,next:0,collisions:0,misses:0,wrongDirection:0,wrongOrder:0,baseline:false},input:zero(),pending:new Set(),events:[],frames:[],commands:[],controlAt:-100,contact:null,baselineGate:null,baselineApproach:false,baselineExit:null};
 record(run);return run;
}
function event(run,type,data={}){if(run.events.length<2000)run.events.push({tick:run.state.tick,time:run.state.activeTicks*DT,type,...data})}
function snapshot(run){const s=run.state,g=run.config.gates.find(g=>g.id===run.config.sequence[s.next])||(run.config.finish&&s.status!=='completed'?{id:'finish',name:'终点',normal:[0,0,-1],center:run.config.finish.center}:null);return {...s,position:[...s.position],velocity:[...s.velocity],elapsed:Number((s.activeTicks*DT).toFixed(2)),speed:G.length(s.velocity),progress:run.config.sequence.length,nextGate:g?{id:g.id,name:g.name,center:g.center,normal:g.normal,distance:G.length(G.sub(g.center,s.position)),heightError:g.center[1]-s.position[1]}:null}}
function record(run){if(run.frames.length<MAX_FRAMES)run.frames.push(snapshot(run))}
function command(run,cmd,now=run.state.tick){
 const s=run.state;
 switch(cmd.type){
  case 'start':if(s.status!=='ready')throw Error('state_conflict');s.status='countdown';break;
  case 'pause':if(!['running','countdown'].includes(s.status))throw Error('state_conflict');s.resumeStatus=s.status;s.status='paused';run.input=zero();s.velocity=[0,0,0];break;
  case 'resume':if(s.status!=='paused')throw Error('state_conflict');s.status=s.resumeStatus;delete s.resumeStatus;break;
  case 'reset':{const fresh=create(run.config),episode=s.episode+1;Object.assign(run,fresh);run.state.episode=episode;run.frames=[];record(run);return}
  case 'hover':run.input=zero();s.velocity=[0,0,0];s.baseline=false;break;
  case 'baseline':if(!['ready','running','paused'].includes(s.status))throw Error('state_conflict');s.baseline=!!cmd.enabled;run.input=zero();s.velocity=[0,0,0];break;
  case 'control':
   if(s.status!=='running')throw Error('state_conflict');
   if(!cmd.input||['forward','right','up','yaw'].some(k=>typeof cmd.input[k]!=='number'||!Number.isFinite(cmd.input[k])||Math.abs(cmd.input[k])>1)||typeof cmd.input.slow!=='boolean')throw Error('invalid_control');
   s.baseline=false;run.input=Object.fromEntries(['forward','right','up','yaw','slow'].map(k=>[k,cmd.input[k]]));run.controlAt=now;break;
  default:throw Error('unknown_command');
 }
 s.revision++;
 if(cmd.type!=='control')event(run,cmd.type==='baseline'?'baseline':cmd.type,{...(cmd.type==='baseline'?{enabled:s.baseline}:{})});
 if(run.commands.length<10000)run.commands.push({tick:s.tick,...JSON.parse(JSON.stringify(cmd))});
}
function judge(run,a,b){
 const s=run.state,r=run.config.drone.radius,transitions=[];
 for(const g of run.config.gates){
  const index=run.config.sequence.indexOf(g.id);if(index<0)continue;
  const d0=G.dot(G.sub(a,g.center),g.normal),d1=G.dot(G.sub(b,g.center),g.normal),clear=r+g.thickness/2;
  if(d0<0&&d1>=0)transitions.push({t:-d0/(d1-d0),type:'enter',g,index});
  if(d0>0&&d1<=0)transitions.push({t:d0/(d0-d1),type:'reverse',g,index});
  if(d1>d0&&d0<clear&&d1>=clear)transitions.push({t:(clear-d0)/(d1-d0),type:'clear',g,index});
 }
 // Physical crossing order, independent of object enumeration or course order.
 transitions.sort((x,y)=>x.t-y.t||({enter:0,reverse:1,clear:2}[x.type]-{enter:0,reverse:1,clear:2}[y.type]));
 for(const {t,type,g,index} of transitions){
  if(index<s.next)continue;
  const point=G.lerp(a,b,t),fits=G.gateClear(g,point,r);
  if(type==='enter'){
   if(fits){if(index===s.next)run.pending.add(g.id);else{s.wrongOrder++;event(run,'wrong_order',{gateId:g.id})}}
   else if(index===s.next){s.misses++;event(run,'miss',{gateId:g.id})}
  }else if(type==='reverse'){
   run.pending.delete(g.id);if(fits){s.wrongDirection++;event(run,'wrong_direction',{gateId:g.id})}
  }else if(index===s.next&&run.pending.has(g.id)&&fits){
   run.pending.delete(g.id);s.next++;event(run,'gate_passed',{gateId:g.id,index:s.next});
   if(run.config.baselinePolicy==='waypoints-v2')run.baselineExit=G.add(g.center,G.mul(g.normal,1.5));
   if(s.next===run.config.sequence.length&&!run.config.finish){s.status='completed';s.velocity=[0,0,0];event(run,'completed');return}
  }
 }
 for(const g of run.config.gates)if(G.dot(G.sub(b,g.center),g.normal)<0)run.pending.delete(g.id);
}
function baselineInput(run){
 const s=run.state,g=run.config.gates.find(g=>g.id===run.config.sequence[s.next]);if(!g){if(!run.config.finish)return zero();const target=run.baselineExit||run.config.finish.center;if(run.baselineExit&&G.length(G.sub(target,s.position))<.25)run.baselineExit=null;const v=G.mul(G.sub(target,s.position),.8),scale=Math.max(1,G.length(v)/1.8)*run.config.drone.maxSpeed;return {forward:G.dot(v,[Math.sin(s.yaw),0,-Math.cos(s.yaw)])/scale,right:G.dot(v,[Math.cos(s.yaw),0,Math.sin(s.yaw)])/scale,up:v[1]/scale,yaw:0,slow:false}}
 // A short approach point prevents cutting across the first gate's plane.
 if(run.baselineGate!==g.id){run.baselineGate=g.id;run.baselineApproach=false}
 const approach=G.add(g.center,G.mul(g.normal,-2));
 if(G.length(G.sub(approach,s.position))<.25)run.baselineApproach=true;
 if(run.baselineExit&&G.length(G.sub(run.baselineExit,s.position))<.25)run.baselineExit=null;
 const target=run.baselineExit||(run.baselineApproach?G.add(g.center,G.mul(g.normal,1.5)):approach);
 const v=G.mul(G.sub(target,s.position),.8),speed=1.8,f=[Math.sin(s.yaw),0,-Math.cos(s.yaw)],right=[Math.cos(s.yaw),0,Math.sin(s.yaw)];
 const max=Math.max(1,G.length(v)/speed),scaled=G.mul(v,1/max);
 return {forward:G.dot(scaled,f)/run.config.drone.maxSpeed,right:G.dot(scaled,right)/run.config.drone.maxSpeed,up:scaled[1]/run.config.drone.maxSpeed,yaw:0,slow:false};
}
function step(run){
 const s=run.state,c=run.config;if(!['countdown','running'].includes(s.status))return snapshot(run);
 s.tick++;s.revision++;
 if(s.status==='countdown'){
  s.countdown=Math.max(0,c.countdownSeconds-s.tick*DT);
  if(s.countdown===0){s.position[1]=c.takeoffHeight;s.status='running';event(run,'takeoff')}
  record(run);return snapshot(run);
 }
 s.activeTicks++;
 const input=s.baseline?baselineInput(run):(s.tick-run.controlAt<=8?run.input:zero());
 s.yaw+=input.yaw*c.drone.maxYawRate*DT;
 const f=[Math.sin(s.yaw),0,-Math.cos(s.yaw)],right=[Math.cos(s.yaw),0,Math.sin(s.yaw)];
 let wish=G.add(G.add(G.mul(f,input.forward),G.mul(right,input.right)),[0,input.up,0]);
 wish=G.mul(wish,c.drone.maxSpeed*(input.slow?.25:1)/Math.max(1,G.length(wish)));
 const delta=G.sub(wish,s.velocity),limit=c.drone.maxAcceleration*DT;
 s.velocity=G.add(s.velocity,G.mul(delta,Math.min(1,limit/Math.max(1e-12,G.length(delta)))));
 const from=s.position,to=G.add(from,G.mul(s.velocity,DT)),hit=G.sweep(from,to,c.drone.radius,run.geometry);
 if(hit){
  s.position=G.lerp(from,to,Math.max(0,hit.t-.001/Math.max(.001,G.length(G.sub(to,from)))));s.velocity=[0,0,0];
  if(run.contact!==hit.id){s.collisions++;event(run,'collision',{colliderId:hit.id,position:[...s.position]})}run.contact=hit.id;
 }else{s.position=to;if(G.length(G.sub(to,from))>.001)run.contact=null}
 judge(run,from,s.position);
 if(s.status==='running'&&c.finish&&s.next===c.sequence.length&&G.capsuleHit(from,s.position,{a:c.finish.center,b:c.finish.center,radius:c.finish.radius-c.drone.radius},0)!==null){s.status='completed';s.velocity=[0,0,0];event(run,'finish_reached');event(run,'completed')}
 if(s.status==='running'&&s.activeTicks*DT>=c.timeLimitSeconds){s.status='failed';s.velocity=[0,0,0];event(run,'time_limit')}
 record(run);return snapshot(run);
}
function observation(run){
 const s=snapshot(run),f=[Math.sin(s.yaw),0,-Math.cos(s.yaw)],right=[Math.cos(s.yaw),0,Math.sin(s.yaw)];
 return {...s,clearance:{forward:ray(f),back:ray(G.mul(f,-1)),right:ray(right),left:ray(G.mul(right,-1)),up:ray([0,1,0]),down:ray([0,-1,0])}};
 function ray(direction){const hit=G.sweep(s.position,G.add(s.position,G.mul(direction,50)),0,run.geometry);return hit?Number((hit.t*50).toFixed(3)):50}
}
function report(run,courseHash){return {format:'3dbox-drone-training-report-v1',physics:'kinematic-3d-v1',courseHash,course:run.config,result:snapshot(run),events:run.events,frames:run.frames,commands:run.commands}}
function validateReport(value){
 if(!value||value.format!=='3dbox-drone-training-report-v1'||value.physics!=='kinematic-3d-v1'||typeof value.courseHash!=='string'||!/^[0-9a-f]{64}$/.test(value.courseHash)||!Array.isArray(value.frames)||!value.frames.length||value.frames.length>MAX_FRAMES||!Array.isArray(value.events)||value.events.length>2000)throw Error('invalid_training_report');
 const course=validatePresentation(value.course);
 let tick=-1;
 const vector=v=>Array.isArray(v)&&v.length===3&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<10000);
 for(const f of value.frames){
  if(!Number.isInteger(f.tick)||f.tick<tick||f.tick>5000||!Number.isInteger(f.revision)||f.revision<0||!Number.isInteger(f.episode)||f.episode<1||!['ready','countdown','running','paused','completed','failed'].includes(f.status)||!vector(f.position)||!vector(f.velocity)||!Number.isFinite(f.yaw)||!Number.isFinite(f.elapsed)||f.elapsed<0||f.elapsed>240||!Number.isFinite(f.speed)||f.speed<0||!Number.isFinite(f.countdown)||typeof f.baseline!=='boolean'||!Number.isInteger(f.next)||f.next<0||f.next>course.sequence.length||['collisions','misses','wrongDirection','wrongOrder'].some(k=>!Number.isInteger(f[k])||f[k]<0||f[k]>10000))throw Error('invalid_training_frame');
  tick=f.tick;
  const g=course.gates.find(g=>g.id===course.sequence[f.next])||(course.finish&&f.status!=='completed'?{id:'finish',name:'终点',center:course.finish.center,normal:[0,0,-1]}:null);
  f.progress=course.sequence.length;f.nextGate=g?{id:g.id,name:g.name,center:g.center,normal:g.normal,distance:G.length(G.sub(g.center,f.position)),heightError:g.center[1]-f.position[1]}:null;
 }
 for(const e of value.events)if(!Number.isInteger(e.tick)||e.tick<0||e.tick>tick||!Number.isFinite(e.time)||e.time<0||e.time>240||typeof e.type!=='string'||e.type.length>80||(e.gateId!==undefined&&!course.gates.some(g=>g.id===e.gateId)))throw Error('invalid_training_event');
 return value;
}
function checkpoint(run){
 return JSON.parse(JSON.stringify({config:run.config,state:run.state,frames:run.frames,events:run.events,commands:run.commands,
  pending:[...run.pending],baselineGate:run.baselineGate,baselineApproach:run.baselineApproach,baselineExit:run.baselineExit}));
}
function checkpointReport(saved,courseHash){return {format:'3dbox-drone-training-report-v1',physics:'kinematic-3d-v1',courseHash,course:saved.config,result:snapshot(saved),frames:saved.frames,events:saved.events,commands:saved.commands}}
function recover(saved){
 if(!saved||!saved.state||!Array.isArray(saved.frames)||!Array.isArray(saved.events)||!Array.isArray(saved.pending)||!Array.isArray(saved.commands)||saved.commands.length>10000)throw Error('invalid_training_checkpoint');
 const s=saved.state,vector=v=>Array.isArray(v)&&v.length===3&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<10000);
 if(!['paused','running','countdown'].includes(s.status)||!Number.isInteger(s.activeTicks)||s.activeTicks<0||s.activeTicks>4800||!Number.isSafeInteger(s.revision)||s.revision<0||!Number.isSafeInteger(s.episode)||s.episode<1||!vector(s.velocity)||!vector(s.position)||!['running','countdown',undefined].includes(s.resumeStatus)||!['boolean'].includes(typeof saved.baselineApproach)||(saved.baselineExit!==null&&!vector(saved.baselineExit)))throw Error('invalid_training_checkpoint');
 const copy=JSON.parse(JSON.stringify(saved)),run=create(copy.config);
 const frames=[...copy.frames,snapshot(copy)];if(frames.length>MAX_FRAMES)throw Error('invalid_training_checkpoint');
 validateReport({...checkpointReport(copy,'0'.repeat(64)),frames});
 if(copy.pending.length>copy.config.sequence.length||copy.pending.some(id=>!copy.config.sequence.includes(id))||(copy.baselineGate!==null&&!copy.config.gates.some(g=>g.id===copy.baselineGate)))throw Error('invalid_training_checkpoint');
 Object.assign(run,{frames:copy.frames,events:copy.events,commands:copy.commands,pending:new Set(copy.pending),baselineGate:copy.baselineGate,baselineApproach:copy.baselineApproach,baselineExit:copy.baselineExit});
 run.state=copy.state;run.state.resumeStatus=s.status==='paused'?(s.resumeStatus||'running'):s.status;run.state.status='paused';run.state.velocity=[0,0,0];run.state.episode++;run.state.revision++;
 run.input=zero();run.controlAt=-100;run.contact=null;event(run,'recovered');return run;
}
module.exports={DT,create,command,step,judge,snapshot,observation,report,validateReport,checkpoint,checkpointReport,recover};
