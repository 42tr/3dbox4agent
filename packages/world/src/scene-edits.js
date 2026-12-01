(function(root){
'use strict';
const FORMAT='3dbox-live-geometry-v1',MAX_EDITS=64;
const clone=v=>JSON.parse(JSON.stringify(v));
function canonical(v){if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));return v}
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const token=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(s)&&!['__proto__','constructor','prototype'].includes(s);
function obstacle(o,size){return o&&Object.keys(o).sort().join(',')==='h,height,id,w,x,y'&&token(o.id)&&[o.x,o.y,o.w,o.h,o.height].every(Number.isFinite)&&o.x>=0&&o.y>=0&&o.w>=.1&&o.h>=.1&&o.height>=.1&&o.height<=1000&&o.x+o.w<=size&&o.y+o.h<=size}
function validRequest(q,size=256){return !!q&&Object.keys(q).sort().join(',')==='expectedGeometryRevision,expectedRevision,operations,requestId'&&token(q.requestId)&&Number.isSafeInteger(q.expectedRevision)&&q.expectedRevision>=0&&Number.isSafeInteger(q.expectedGeometryRevision)&&q.expectedGeometryRevision>=0&&Array.isArray(q.operations)&&q.operations.length>=1&&q.operations.length<=8&&q.operations.every(o=>o&&['add','replace','remove'].includes(o.op)&&token(o.id)&&Object.keys(o).sort().join(',')===(o.op==='remove'?'id,op':'id,obstacle,op')&&(o.op==='remove'||obstacle(o.obstacle,size)&&o.obstacle.id===o.id))&&new Set(q.operations.map(o=>o.id)).size===q.operations.length}
function apply(obstacles,operations,size){const next=clone(obstacles);for(const o of operations){const i=next.findIndex(b=>b.id===o.id);if(o.op==='add'){if(i>=0)throw Error('obstacle_id_exists');next.push(clone(o.obstacle))}else{if(i<0)throw Error('unknown_obstacle');if(o.op==='remove')next.splice(i,1);else next[i]=clone(o.obstacle)}}if(next.length>64)throw Error('obstacle_limit');if(next.some(o=>!obstacle(o,size)))throw Error('invalid_geometry_edit');return next}
function prepare(world,input){
 if(!validRequest(input,world.worldSize??100))return {ok:false,reason:'invalid_geometry_edit'};
 const state=world.geometryEdits,prior=state?.edits.find(e=>e.requestId===input.requestId);if(prior)return same({...input,tick:prior.tick},prior)?{ok:true,duplicate:true,geometryRevision:state.edits.indexOf(prior)+1}:{ok:false,reason:'geometry_request_conflict'};
 if(world.done)return {ok:false,reason:'world_finished'};
 if(input.expectedGeometryRevision!==(state?.revision??0))return {ok:false,reason:'geometry_revision_changed'};
 if((state?.revision??0)>=MAX_EDITS)return {ok:false,reason:'geometry_edit_limit'};
 if(world.heightfield||world.surfaceDomain||world.construction||world.sceneId==='industrial-park-v2'||world.sceneId==='industrial-park-contention-v1')return {ok:false,reason:'geometry_profile_unsupported'};
 if(world.actions?.some(a=>['pending','accepted'].includes(a.status))||world.communication?.dispatchQueue?.some(d=>d.status===undefined||d.status==='pending')||world.agents.some(a=>a.roadblockWait||a.taskNeedsRoute||['assigned','working','manual'].includes(a.status)&&(a.mobility==='air'||a.role==='drone'||a.mobility==='water')))return {ok:false,reason:'geometry_action_in_progress'};
 let next;try{next=apply(world.obstacles,input.operations,world.worldSize??100)}catch(e){return {ok:false,reason:e.message}}
 if(same(next,world.obstacles))return {ok:false,reason:'geometry_unchanged'};
 return {ok:true,duplicate:false,obstacles:next,geometryEdits:{format:FORMAT,revision:(state?.revision??0)+1,edits:[...(state?.edits??[]),{...clone(input),tick:world.tick}]}};
}
// Replay metadata is cumulative so truncated histories and journal forks can
// still reconstruct geometry from the immutable initial scene.
function validateHistory(state,baseline,events,tick,size){
 if(!state||Object.keys(state).sort().join(',')!=='edits,format,revision'||state.format!==FORMAT||!Number.isInteger(state.revision)||state.revision<1||state.revision>MAX_EDITS||!Array.isArray(state.edits)||state.edits.length!==state.revision)throw Error('invalid geometry history');let current=clone(baseline),previousTick=-1;const ids=new Set(),eventByRequest=new Map(events.filter(e=>e.kind==='scene_geometry_edited').map(e=>[e.requestId,e]));
 for(const [index,entry]of state.edits.entries()){const {tick:at,...request}=entry;if(!validRequest(request,size)||ids.has(request.requestId)||request.expectedGeometryRevision!==index||!Number.isSafeInteger(at)||at<previousTick||at>tick)throw Error('invalid geometry history');ids.add(request.requestId);previousTick=at;current=apply(current,request.operations,size);const event=eventByRequest.get(request.requestId);if(!event||event.tick!==at||event.expectedRevision!==request.expectedRevision||event.geometryRevision!==index+1||!same(event.operations,request.operations))throw Error('geometry event mismatch')}
 return current;
}
const api={FORMAT,MAX_EDITS,canonical,clone,same,validRequest,obstacle,apply,prepare,validateHistory};if(typeof module!=='undefined')module.exports=api;else root.SandboxSceneEdits=api;
})(typeof globalThis!=='undefined'?globalThis:this);
