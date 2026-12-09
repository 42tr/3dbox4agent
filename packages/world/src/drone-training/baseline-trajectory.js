'use strict';
const Runtime=require('./flight-runtime');
// A read-only reference simulation. Keep it outside the checkpoint engine
// fingerprint: collecting coordinates does not change flight or gate judging.
function buildBaselineTrajectory(course){
 const run=Runtime.create(course);if(course.navigation){const route=require('./navigation').planRoute(course);if(!route.available)return {available:false,reason:route.reason};run.route=route}Runtime.command(run,{type:'baseline',enabled:true});Runtime.command(run,{type:'start'});
 while(['countdown','running'].includes(run.state.status)){
  Runtime.step(run);
  if(run.state.collisions||run.state.misses||run.state.wrongDirection||run.state.wrongOrder)return {available:false,reason:'基准航线遇到障碍或未按顺序穿越，无法提供完整对比'};
 }
 if(run.state.status!=='completed')return {available:false,reason:'基准航线未在时限内完成，无法提供完整对比'};
 return {available:true,elapsed:Runtime.snapshot(run).elapsed,frames:run.frames.filter(f=>f.status==='running'||f.status==='completed').map(f=>({elapsed:f.elapsed,position:[...f.position]}))};
}
module.exports={buildBaselineTrajectory};
