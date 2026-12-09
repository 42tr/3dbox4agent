'use strict';
const Runtime=require('./flight-runtime');
function verifyBaseline(course){
 const run=Runtime.create(course);if(course.navigation){const route=require('./navigation').planRoute(course);if(!route.available)return {available:false,reason:route.reason};run.route=route}Runtime.command(run,{type:'baseline',enabled:true});Runtime.command(run,{type:'start'});
 while(['countdown','running'].includes(run.state.status)){
  Runtime.step(run);
  if(run.state.collisions||run.state.misses||run.state.wrongDirection||run.state.wrongOrder)return {available:false,reason:'基准航线遇到障碍或未按顺序穿越，可手动训练或调整器材顺序与位置',gateId:course.sequence[run.state.next]};
 }
 return run.state.status==='completed'?{available:true,elapsed:Runtime.snapshot(run).elapsed}:{available:false,reason:'基准飞行未在时限内完成，可延长时限或手动训练'};
}
module.exports={verifyBaseline};
