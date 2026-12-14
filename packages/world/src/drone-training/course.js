'use strict';
const hall=require('./hall.json');
const G=require('./geometry');
const Frames=require('../../../scene-core/src/training-gates');
const {validateOptions}=require('../../../scene-core/src/training-options');
const {dot,length,compileGeometry,sweep}=G;
const clone=x=>JSON.parse(JSON.stringify(x));
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
function validateCourse(value){
 const fail=message=>{throw Error('invalid_course: '+message)};
 const vector=(v,n=3)=>Array.isArray(v)&&v.length===n&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=10000);
 const id=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
 const positive=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
 if(!value||value.format!=='3dbox-drone-course-v1'||!id(value.id)||!Number.isSafeInteger(value.version)||value.version<1||typeof value.name!=='string'||!value.name.trim()||value.name.length>80)fail('identity');
 if(!['drone-training-hall-v1','scene-document-v1'].includes(value.source?.asset)||!/^[0-9a-f]{64}$/.test(value.source.assetSha256)||value.source.coordinates!=='east-up-south')fail('source');
 if(!vector(value.hall?.min)||!vector(value.hall?.max)||value.hall.min.some((x,i)=>x>=value.hall.max[i]))fail('hall');
 if(!vector(value.spawn)||value.spawn.some((x,i)=>x<=value.hall.min[i]||x>=value.hall.max[i]))fail('spawn');
 if(!positive(value.drone?.radius,.1,.6)||!positive(value.drone.maxSpeed,.5,10)||!positive(value.drone.maxAcceleration,1,20)||!positive(value.drone.maxYawRate,.2,4))fail('drone');
 if(!positive(value.timeLimitSeconds,10,240)||!positive(value.countdownSeconds,0,10)||!positive(value.takeoffHeight,.5,10))fail('timing');
 validateOptions(value);
 if(value.spawnYaw!==undefined&&(typeof value.spawnYaw!=='number'||!Number.isFinite(value.spawnYaw)||Math.abs(value.spawnYaw)>Math.PI+1e-6))fail('heading');
 if(!Array.isArray(value.boxes)||value.boxes.length>600)fail('boxes');
 const ids=new Set();
 for(const b of value.boxes){
  if(!id(b.id)||ids.has(b.id)||!vector(b.center)||!vector(b.half)||b.half.some(x=>x<=0)||!Array.isArray(b.axes)||b.axes.length!==3||b.axes.some(a=>!vector(a)||Math.abs(length(a)-1)>1e-5)||b.axes.some((a,i)=>b.axes.some((c,j)=>i!==j&&Math.abs(dot(a,c))>1e-5)))fail('box');
  ids.add(b.id);
 }
 if(!Array.isArray(value.gates)||!value.gates.length||value.gates.length>64)fail('gates');
 ids.clear();
 for(const g of value.gates){
  if(!id(g.id)||ids.has(g.id)||g.entityId!==g.id||typeof g.name!=='string'||g.name.length>80||!Frames.validShape(g.shape)||!vector(g.center)||!vector(g.normal)||Math.abs(length(g.normal)-1)>1e-5||!vector(g.inner,2)||g.inner.some(x=>!positive(x,.4,5))||!positive(g.band,.02,.5)||!positive(g.thickness,.02,.5))fail('gate');
  if(g.shape!=='square'&&g.inner[0]!==g.inner[1])fail('circular opening');
  ids.add(g.id);
 }
 if(!Array.isArray(value.sequence)||!value.sequence.length||value.sequence.length>64||value.sequence.some(x=>!ids.has(x))||new Set(value.sequence).size!==value.sequence.length)fail('sequence');
 const copy=clone(value),geometry=compileGeometry(copy);
 if(copy.finish&&(!vector(copy.finish.center)||!positive(copy.finish.radius,.5,5)||copy.finish.radius<=copy.drone.radius+.1))fail('finish');
 if(copy.takeoffHeight<=copy.spawn[1]||copy.takeoffHeight>=copy.hall.max[1]-copy.drone.radius)fail('takeoff');
 if(sweep(copy.spawn,copy.spawn,copy.drone.radius,geometry))fail('blocked spawn');
 if(sweep(copy.spawn,[copy.spawn[0],copy.takeoffHeight,copy.spawn[2]],copy.drone.radius,geometry))fail('blocked takeoff');
 return copy;
}
const PRESETS=[validateCourse(hall),validateCourse({...hall,id:'hall-rings-v1',name:'室内五环进阶',sequence:hall.gates.filter(g=>g.shape==='circle').map(g=>g.id)})];
for(const [id,name,sequence] of [
 ['hall-squares-v1','八方框往返',hall.gates.filter(g=>g.shape==='square').map(g=>g.id)],
 ['hall-complete-v1','十三器材全程',hall.gates.map(g=>g.id)]
])PRESETS.push(validateCourse({...hall,id,name,baselinePolicy:'waypoints-v2',sequence}));
function presets(){return PRESETS.map(c=>({id:c.id,name:c.name,version:c.version,gates:c.sequence.length,totalEquipment:c.gates.length,timeLimitSeconds:c.timeLimitSeconds}))}
function preset(id){const c=PRESETS.find(c=>c.id===id);if(!c)throw Error('unknown_preset');return clone(c)}

function draftFromCourse(course,id=course.id){
 if(course.editableDraft)return {...clone(course.editableDraft),id};
 return {format:'3dbox-drone-course-draft-v1',id,name:course.name,sourceAssetSha256:course.source.assetSha256,
  drone:clone(course.drone),spawn:[course.spawn[0],course.spawn[2]],headingDegrees:(course.spawnYaw||0)*180/Math.PI,
  takeoffHeight:course.takeoffHeight,timeLimitSeconds:course.timeLimitSeconds,countdownSeconds:course.countdownSeconds,
  sequence:[...course.sequence],gates:course.gates.map(g=>({id:g.id,center:[...g.center],yawDegrees:Math.atan2(g.normal[0],-g.normal[2])*180/Math.PI,clearance:g.inner.map(x=>x*2)})),...validateOptions(course)};
}
function compileDraft(draft,version=1){
 if(draft?.format==='3dbox-drone-course-draft-v2')return require('./scene-course').compileSceneDraft(draft,version,validateCourse);
 const fail=message=>{throw Error(message)};
 const finite=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
 const keys=(v,list)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>list.includes(k));
 if(!keys(draft,['format','id','name','sourceAssetSha256','drone','spawn','headingDegrees','takeoffHeight','timeLimitSeconds','countdownSeconds','sequence','gates','difficulty','scoring','navigation','flightModel','sensors'])||draft.format!=='3dbox-drone-course-draft-v1')fail('请选择有效的课程草稿文件');
 if(!/^custom-[a-f0-9-]{32,40}$/.test(draft.id||'')&&!PRESETS.some(c=>c.id===draft.id))fail('课程标识无效，请另存课程副本');
 if(typeof draft.name!=='string'||!draft.name.trim()||draft.name.length>80)fail('课程名称需要 1–80 个字符');
 if(draft.sourceAssetSha256!==hall.source.assetSha256)fail('场馆模型版本不匹配，请从当前场馆重新创建课程');
 if(!keys(draft.drone,['radius','maxSpeed','maxAcceleration','maxYawRate'])||!finite(draft.drone.radius,.1,.6)||!finite(draft.drone.maxSpeed,.5,10)||!finite(draft.drone.maxAcceleration,1,20)||!finite(draft.drone.maxYawRate,.2,4))fail('机体参数超出范围：半径 0.1–0.6 m、速度 0.5–10 m/s、加速度 1–20 m/s²、转速 0.2–4 rad/s');
 if(!Array.isArray(draft.spawn)||draft.spawn.length!==2||draft.spawn.some(x=>!finite(x,20,80))||!finite(draft.headingDegrees,-180,180))fail('起点或机头方向无效');
 if(!finite(draft.takeoffHeight,.5,10)||draft.takeoffHeight<=hall.hall.min[1]+draft.drone.radius+.05||!finite(draft.timeLimitSeconds,10,240)||!finite(draft.countdownSeconds,0,10))fail('请检查起飞高度（需高于机体半径）、时限（10–240 秒）和倒计时（0–10 秒）');
 if(!Array.isArray(draft.gates)||draft.gates.length!==hall.gates.length||new Set(draft.gates.map(g=>g?.id)).size!==hall.gates.length)fail('须保留场馆全部 13 个器材的稳定标识');
 const gates=hall.gates.map(original=>{
  const g=draft.gates.find(g=>g?.id===original.id);
  if(!keys(g,['id','center','yawDegrees','clearance'])||!Array.isArray(g.center)||g.center.length!==3||g.center.some(x=>!finite(x,0,100))||!finite(g.yawDegrees,-180,180)||!Array.isArray(g.clearance)||g.clearance.length!==2||g.clearance.some(x=>!finite(x,.8,6)))fail(original.name+'：位置、方向或净空无效');
  if(original.shape==='circle'&&g.clearance[0]!==g.clearance[1])fail(original.name+'：圆环的宽高必须相同');
  if(Math.min(...g.clearance)<=2*(draft.drone.radius+.1))fail(original.name+'：开口需要比机体直径至少大 0.2 m');
  const angle=g.yawDegrees*Math.PI/180,n=[Math.sin(angle),0,-Math.cos(angle)],outer=[g.clearance[0]/2+original.band,g.clearance[1]/2+original.band];
  const extent=[Math.abs(Math.cos(angle))*outer[0]+Math.abs(Math.sin(angle))*original.thickness/2,outer[1],Math.abs(Math.sin(angle))*outer[0]+Math.abs(Math.cos(angle))*original.thickness/2];
  if(g.center.some((x,i)=>x-extent[i]<hall.hall.min[i]+.05||x+extent[i]>hall.hall.max[i]-.05)||g.center[1]+outer[1]>12.7)fail(original.name+'：器材边框须位于围网内，顶部低于 12.7 m');
  return {...clone(original),center:[...g.center],normal:n,inner:g.clearance.map(x=>x/2)};
 });
 if(!Array.isArray(draft.sequence)||!draft.sequence.length||draft.sequence.length>13||new Set(draft.sequence).size!==draft.sequence.length||draft.sequence.some(id=>!gates.some(g=>g.id===id)))fail('路线需要 1–13 个不重复的场馆器材');
 for(let i=0;i<gates.length;i++)for(let j=0;j<i;j++)if(G.length(G.sub(gates[i].center,gates[j].center))<1)fail(gates[i].name+' 与 '+gates[j].name+' 的中心至少需要间隔 1 m');
 const config={...clone(hall),id:draft.id,name:draft.name.trim(),version,gates,sequence:[...draft.sequence],
  boxes:hall.boxes.filter(b=>!hall.gates.some(g=>b.id.startsWith(g.id+'-'))),
  drone:clone(draft.drone),spawn:[draft.spawn[0],hall.hall.min[1]+draft.drone.radius+.02,draft.spawn[1]],
  spawnYaw:draft.headingDegrees*Math.PI/180,takeoffHeight:draft.takeoffHeight,timeLimitSeconds:draft.timeLimitSeconds,countdownSeconds:draft.countdownSeconds,
  layout:'editable-hall-v1',gateSupports:'procedural-v1',baselinePolicy:'waypoints-v2',...validateOptions(draft),editableDraft:clone(draft)};
 let result;try{result=validateCourse(config)}catch(e){if(e.message.includes('spawn')||e.message.includes('takeoff'))fail('起点或起飞通道被结构遮挡，请移动起点或降低起飞高度');throw e}
 const geometry=compileGeometry(result);
 for(const id of result.sequence){
  const g=gates.find(g=>g.id===id),a=G.add(g.center,G.mul(g.normal,-1.2)),b=G.add(g.center,G.mul(g.normal,1.2));
  if(sweep(a,b,result.drone.radius+.02,geometry))fail(g.name+'：开口或前后通道受阻，请调整位置、方向或净空');
 }
 return result;
}
function validatePresentation(course){
 const result=validateCourse(course);
 if(['editable-hall-v1','scene-project-v1'].includes(result.layout)){
  if(!same(result,compileDraft(result.editableDraft,result.version)))throw Error('unsupported_training_layout');
 }else if(!PRESETS.some(c=>same(result,c)))throw Error('unsupported_training_layout');
 return result;
}
module.exports={validateCourse,presets,preset,draftFromCourse,compileDraft,validatePresentation,canonical};
