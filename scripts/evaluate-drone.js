'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{DroneClient}=require('../packages/agent/src/drone-client'),Courses=require('../packages/world/src/drone-training/course'),{planRoute}=require('../packages/world/src/drone-training/navigation'),G=require('../packages/world/src/drone-training/geometry'),{sensorDefaults}=require('../packages/scene-core/src/training-extensions');
function distance(p,a,b){const v=G.sub(b,a),t=Math.max(0,Math.min(1,G.dot(G.sub(p,a),v)/(G.dot(v,v)||1)));return G.length(G.sub(p,G.add(a,G.mul(v,t))))}
function routeError(report){const route=planRoute(report.course);if(!route.available)return null;const points=[[report.course.spawn[0],report.course.takeoffHeight,report.course.spawn[2]],...route.points],frames=report.frames.filter(f=>f.status==='running'||f.status==='completed');return Math.sqrt(frames.reduce((sum,f)=>sum+Math.min(...points.slice(1).map((b,i)=>distance(f.position,points[i],b)))**2,0)/(frames.length||1))}
async function evaluate({baseUrl='http://127.0.0.1:8789',courses=[{presetId:'hall-basic-v1'}],seeds=[1],repeats=1,policy='baseline',observations=false,stepTicks=4,maxTicks=5000,operatorToken,record=false}={}){
 if(policy!=='baseline'&&typeof policy!=='function')throw Error('policy must be baseline or a function');
 if(!Array.isArray(courses)||!courses.length||courses.length>32||!Array.isArray(seeds)||!seeds.length||seeds.length>32||seeds.some(n=>!Number.isInteger(n)||n<0||n>4294967295)||!Number.isInteger(repeats)||repeats<1||repeats>10||courses.length*seeds.length*repeats>256||!Number.isInteger(stepTicks)||stepTicks<1||stepTicks>8||!Number.isInteger(maxTicks)||maxTicks<1||maxTicks>5000)throw Error('invalid bounded evaluation configuration');
 const results=[],courseDetails={};
 for(const [courseIndex,source] of courses.entries())for(const seed of seeds)for(let repeat=0;repeat<repeats;repeat++){
  let client;try{
   let configuration={...source};if(observations){if(source.courseRef)throw Error('sensor evaluation needs a portable draft or preset');const draft=source.draft?structuredClone(source.draft):Courses.draftFromCourse(Courses.preset(source.presetId));draft.id='custom-'+crypto.createHash('sha256').update(JSON.stringify([source,seed])).digest('hex').slice(0,32);const settings=draft.scene?draft.scene.droneTraining:draft;settings.sensors={...sensorDefaults(),...settings.sensors,seed};configuration={draft}}
   const opened=await DroneClient.create({baseUrl,operatorToken,...configuration,record,clock:'manual'});client=opened.client;if(policy==='baseline')await client.command('baseline',{enabled:true});await client.start();await client.step(1);let ticks=1;
   while(['running','countdown'].includes(client.state.status)&&ticks<maxTicks){if(observations||policy!=='baseline'){const observation=await client.observe();if(typeof policy==='function'&&client.state.status==='running')await client.action(await policy(observation,{seed,repeat,course:opened.session.course}))}await client.step(Math.min(stepTicks,maxTicks-ticks));ticks+=stepTicks}
   const report=await client.report();
   // Store each course once. Obstacles are covered by the course hash.
   const {id,version,name,hall,gates,sequence,spawn,timeLimitSeconds,countdownSeconds,takeoffHeight,flightModel}=report.course;
   courseDetails[report.courseHash]??={id,version,name,hall,gates,sequence,spawn,timeLimitSeconds,countdownSeconds,takeoffHeight,flightModel};
   results.push({courseIndex,drone:report.course.drone,dynamicsProfile:report.dynamicsProfile||null,courseHash:report.courseHash,engineHash:report.engineHash,physics:report.physics,courseName:report.course.name,seed,repeat,completed:report.result.status==='completed',outcome:report.result.status,seconds:report.result.elapsed,collisions:report.result.collisions,misses:report.result.misses,wrongDirection:report.result.wrongDirection,routeRmseMetres:routeError(report),observationCost:report.observationCost||null});
  }catch(error){results.push({courseIndex,seed,repeat,completed:false,outcome:'error',error:error.code||error.message})}finally{if(client)await client.close()}
 }
 const completed=results.filter(r=>r.completed),values=key=>results.map(r=>r[key]).filter(Number.isFinite),mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
 return {format:'3dbox-drone-evaluation-v1',courseDetails,budget:{stepTicks,maxTicks,observations},policy:typeof policy==='function'?'custom-agent':'baseline',createdAt:new Date().toISOString(),results,summary:{attempts:results.length,completed:completed.length,completionRate:completed.length/results.length,meanCompletedSeconds:mean(completed.map(r=>r.seconds)),meanCollisions:mean(values('collisions')),meanMisses:mean(values('misses')),meanRouteRmseMetres:mean(values('routeRmseMetres')),observationRays:results.reduce((n,r)=>n+(r.observationCost?.rays||0),0),observationBytes:results.reduce((n,r)=>n+(r.observationCost?.bytes||0),0)}};
}
if(require.main===module){
 (async()=>{
  const config=JSON.parse(fs.readFileSync(process.argv[2]||'', 'utf8'));
  let policySha256;
  if(config.policy&&config.policy!=='baseline'){
   const source=require.resolve(path.resolve(config.policy));
   policySha256=crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
   config.policy=require(source);
  }
  config.operatorToken=process.env.BOX_RUNNER_OPERATOR_TOKEN;
  const result=await evaluate(config);
  if(policySha256)result.policySha256=policySha256;
  const output=process.argv[3]||'drone-evaluation.json';
  fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result.summary));
  if(result.results.some(r=>r.outcome==='error'))process.exitCode=1;
 })().catch(e=>{console.error(e.message);process.exitCode=1});
}
module.exports={evaluate,routeError};
