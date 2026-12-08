'use strict';
const hall=require('./hall.json');
const {dot,length,sub,compileGeometry,sweep}=require('./geometry');
const clone=x=>JSON.parse(JSON.stringify(x));
function validateCourse(value){
 const fail=message=>{throw Error('invalid_course: '+message)};
 const vector=(v,n=3)=>Array.isArray(v)&&v.length===n&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=10000);
 const id=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
 const positive=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
 if(!value||value.format!=='3dbox-drone-course-v1'||!id(value.id)||!Number.isInteger(value.version)||value.version<1||typeof value.name!=='string'||value.name.length>80)fail('identity');
 if(value.source?.asset!=='drone-training-hall-v1'||!/^[0-9a-f]{64}$/.test(value.source.assetSha256)||value.source.coordinates!=='east-up-south')fail('source');
 if(!vector(value.hall?.min)||!vector(value.hall?.max)||value.hall.min.some((x,i)=>x>=value.hall.max[i]))fail('hall');
 if(!vector(value.spawn)||value.spawn.some((x,i)=>x<=value.hall.min[i]||x>=value.hall.max[i]))fail('spawn');
 if(!positive(value.drone?.radius,.1,.6)||!positive(value.drone.maxSpeed,.5,10)||!positive(value.drone.maxAcceleration,1,20)||!positive(value.drone.maxYawRate,.2,4))fail('drone');
 if(!positive(value.timeLimitSeconds,10,240)||!positive(value.countdownSeconds,0,10)||!positive(value.takeoffHeight,.5,10))fail('timing');
 if(!Array.isArray(value.boxes)||value.boxes.length>600)fail('boxes');
 const ids=new Set();
 for(const b of value.boxes){
  if(!id(b.id)||ids.has(b.id)||!vector(b.center)||!vector(b.half)||b.half.some(x=>x<=0)||!Array.isArray(b.axes)||b.axes.length!==3||b.axes.some(a=>!vector(a)||Math.abs(length(a)-1)>1e-5)||b.axes.some((a,i)=>b.axes.some((c,j)=>i!==j&&Math.abs(dot(a,c))>1e-5)))fail('box');
  ids.add(b.id);
 }
 if(!Array.isArray(value.gates)||!value.gates.length||value.gates.length>64)fail('gates');
 ids.clear();
 for(const g of value.gates){
  if(!id(g.id)||ids.has(g.id)||g.entityId!==g.id||typeof g.name!=='string'||g.name.length>80||!['circle','square'].includes(g.shape)||!vector(g.center)||!vector(g.normal)||Math.abs(length(g.normal)-1)>1e-5||!vector(g.inner,2)||g.inner.some(x=>!positive(x,.4,5))||!positive(g.band,.02,.5)||!positive(g.thickness,.02,.5))fail('gate');
  if(g.shape==='circle'&&g.inner[0]!==g.inner[1])fail('circular opening');
  ids.add(g.id);
 }
 if(!Array.isArray(value.sequence)||!value.sequence.length||value.sequence.length>64||value.sequence.some(x=>!ids.has(x))||new Set(value.sequence).size!==value.sequence.length)fail('sequence');
 const copy=clone(value),geometry=compileGeometry(copy);
 if(sweep(copy.spawn,copy.spawn,copy.drone.radius,geometry))fail('blocked spawn');
 if(sweep(copy.spawn,[copy.spawn[0],copy.takeoffHeight,copy.spawn[2]],copy.drone.radius,geometry))fail('blocked takeoff');
 return copy;
}
const PRESETS=[validateCourse(hall),validateCourse({...hall,id:'hall-rings-v1',name:'室内五环进阶',sequence:hall.gates.filter(g=>g.shape==='circle').map(g=>g.id)})];
function presets(){return PRESETS.map(c=>({id:c.id,name:c.name,version:c.version,gates:c.sequence.length,totalEquipment:c.gates.length,timeLimitSeconds:c.timeLimitSeconds}))}
function preset(id){const c=PRESETS.find(c=>c.id===id);if(!c)throw Error('unknown_preset');return clone(c)}
module.exports={validateCourse,presets,preset};
