'use strict';
const {checkpoints, guard, freeze, expose} = require('./native-components');
const {WorldResources}=require('../native/physics/target/release/box_physics.node');
const guarded = guard('worldResourcesFailure');
function task(t){return {id:t.id,behavior:t.behavior,role:t.role,capability:t.capability,target:t.target,status:t.status,assignee:t.assignee,...(t.assignmentId!==undefined?{assignmentId:t.assignmentId}:{}),...(t.buildSite!==undefined?{buildSite:t.buildSite}:{}),...(t.materialCost!==undefined?{materialCost:t.materialCost}:{})}}
function create(world){
 const native=new WorldResources(JSON.stringify({...(world.sceneId==='industrial-park-contention-v1'?{sceneId:world.sceneId}:{}),tick:world.tick,state:{asset:world.asset,part:world.part,...(world.construction!==undefined?{construction:world.construction}:{}),...(world.materials!==undefined?{materials:world.materials}:{})},warehouse:world.chargingStation,agents:world.agents.map(a=>({id:a.id,role:a.role,capabilities:a.capabilities})),tasks:world.tasks.map(task)}));let cache=freeze(JSON.parse(native.snapshot())),closed=false;
 function read(group,key){return guarded(()=>{if(closed)throw Error('closed');return cache[group][key]})}
 function view(group){const result={};for(const key of Object.keys(cache[group]))Object.defineProperty(result,key,{enumerable:true,get:()=>read(group,key)});return Object.freeze(result)}
 const asset=view('asset'),part=view('part');
 function commit(fn){return guarded(()=>{if(closed)throw Error('closed');const result=fn();refreshCache();return result})}
 function refreshCache() { cache=freeze(JSON.parse(native.snapshot())); }
 return expose({
  ...checkpoints(native, guarded, refreshCache),
  readConstruction(){return guarded(()=>{if(closed)throw Error('closed');return cache.construction})},
  readMaterials(){return guarded(()=>{if(closed)throw Error('closed');return cache.materials})},
  asset,part,
  command(kind,t,a,tick){return commit(()=>JSON.parse(native.command(JSON.stringify({kind,taskId:t.id,agentId:a.id,assignmentId:t.assignmentId,...(!['assign','finish'].includes(kind)?{position:[a.x,a.y]}:{})}),tick)))},
  register(t,tick){commit(()=>native.register(JSON.stringify(task(t)),tick))},
  snapshot(){return guarded(()=>JSON.parse(native.snapshot()))},
  free(){native.free();closed=true;cache=null}
 },'resources',native,refreshCache);
}
module.exports={create};
