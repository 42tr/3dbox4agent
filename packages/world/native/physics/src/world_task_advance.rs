//! One ordered task-frame batch from bound native participants. Activity, task
//! starts, travel, work, collision recovery and terminal failures share a commit.
use super::*;
use crate::{PhysicsWorld,world_motion::WorldMotion,world_environment::WorldEnvironment,world_tasks::{WorldTasks,Task,Status as TaskStatus,Behavior,Phase},world_actions::WorldActions,world_resources::WorldResources,world_peer::WorldPeer,world_reports::WorldReports,world_perceptions::WorldPerceptions,world_dispatch::WorldDispatch,world_requests::WorldRequests,world_execution::Status};
use serde_json::json;

fn value(s:String)->Result<Value>{serde_json::from_str(&s).map_err(|_|invalid())}
fn same_box(c: &rapier3d::prelude::Collider, b: &crate::world_perceptions::Block, field: Option<&crate::heightfield::Heightfield>) -> bool {
    let Some(shape) = c.shape().as_cuboid() else { return false };
    let expected = crate::Block::from_box(b, None).geometry(field);
    let p = c.translation();
    let e = shape.half_extents;
    let actual = [p.x, p.y, p.z, e.x, e.y, e.z];
    c.rotation().angle() < 1e-6 && actual.iter().zip(expected).all(|(a,b)| (*a-b).abs() < 1e-5)
}
pub(super) fn validate_physics(physics:&PhysicsWorld,motion:&WorldMotion,environment:&WorldEnvironment)->Result<u64>{
 if physics.closed{return Err(invalid())}
 let actors=motion.lifecycle_agents()?;
 if physics.world_size!=environment.world_size(){return Err(invalid())}
 let field=environment.heightfield()?;if physics.heightfield.as_ref()!=field{return Err(invalid())}
 let domain=environment.surface_domain()?;if physics.surface_domain.as_ref()!=domain{return Err(invalid())}
 let mut expected_domains=0;
 if let Some(profile)=domain{for water_forbidden in [false,true]{
  let expected=profile.partition(!water_forbidden).into_iter().chain(crate::surface_domain::world_bounds()).collect::<Vec<_>>();expected_domains+=expected.len();
  let actual=physics.domain_colliders.iter().filter(|(_,kind)|**kind==water_forbidden).map(|(h,_)|physics.colliders.get(*h).ok_or_else(invalid)).collect::<Result<Vec<_>>>()?;
  if actual.len()!=expected.len(){return Err(invalid())}let mut used=vec![false;actual.len()];
  for r in expected{let found=actual.iter().enumerate().position(|(i,c)|!used[i]&&c.shape().as_cuboid().is_some_and(|shape|{let p=c.translation();let e=shape.half_extents;let x=[p.x,p.y,p.z,e.x,e.y,e.z];let y=[(r.x+r.w/2.0)as f32,1.0,(r.y+r.h/2.0)as f32,r.w as f32/2.0,2.0,r.h as f32/2.0];c.rotation().angle()<1e-6&&x.iter().zip(y).all(|(a,b)|(*a-b).abs()<1e-5)})).ok_or_else(invalid)?;used[found]=true;}
 }}
 if physics.domain_colliders.len()!=expected_domains{return Err(invalid())}

 if let Some(h)=field{let handle=physics.terrain_handle.ok_or_else(invalid)?;let shape=physics.colliders.get(handle).and_then(|c|c.shape().as_trimesh()).ok_or_else(invalid)?;let(v,i)=h.mesh();if shape.indices()!=i.as_slice()||shape.vertices().iter().map(|p|[p.x,p.y,p.z]).ne(v){return Err(invalid())}}else if physics.terrain_handle.is_some(){return Err(invalid())}
 let fixed=environment.obstacle_boxes();let roads=environment.roadblock_boxes();
 if physics.agents.len()!=actors.len()||physics.roadblocks.len()!=roads.len()||physics.colliders.len()!=actors.len()+fixed.len()+roads.len()+expected_domains+usize::from(field.is_some()){return Err(invalid())}
 for(_,a,e)in actors{
  let h=physics.agents.get(&a.id).ok_or_else(invalid)?;let c=physics.colliders.get(*h).ok_or_else(invalid)?;
  let air=e.mobility.as_deref().map_or(e.role=="drone",|m|m=="air");if physics.air.contains(&a.id)!=air||physics.water.contains(&a.id)!=(e.mobility.as_deref()==Some("water")){return Err(invalid())}if let Some(p)=domain{if !p.body_free(if air{"air"}else if e.mobility.as_deref()==Some("water"){"water"}else{"ground"},[a.x,a.y],0.8)?{return Err(invalid())}}let p=c.translation();
  if c.shape().as_ball().is_none_or(|b|(b.radius-0.8).abs()>1e-6)||(p.x as f64-a.x).hypot(p.z as f64-a.y)>0.001||(p.y-if air{16.0}else{field.map_or(1.0,|h|h.proxy_height(a.x,a.y)as f32)}).abs()>0.001{return Err(invalid())}
 }
 for (id, b) in roads {
    let h = physics.roadblocks.get(id).ok_or_else(invalid)?;
    if !same_box(physics.colliders.get(*h).ok_or_else(invalid)?, &b, field) { return Err(invalid()) }
 }
 if fixed.len() != physics.static_obstacles.len() { return Err(invalid()) }
 let mut used = vec![false; fixed.len()];
 for b in fixed {
    let index = physics.static_obstacles.iter().enumerate().position(|(i, h)|
        !used[i] && physics.colliders.get(*h).is_some_and(|c| same_box(c, &b, field))
    ).ok_or_else(invalid)?;
    used[index] = true;
 }
 Ok(physics.checkpoint_id)
}

impl WorldControl{
 pub(super) fn task_advance_context(&self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger,physics:Option<&PhysicsWorld>)->Result<[u64;12]>{
  let base=self.coordinator_context(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger)?.binding;
  if self.coordinator_binding!=Some(base)||matches!(self.state.physics_mode,Physics::Rapier)!=physics.is_some(){return Err(invalid())}
  let mut binding=[0;12];binding[..11].copy_from_slice(&base);binding[11]=physics.map(|p|validate_physics(p,motion,environment)).transpose()?.unwrap_or(0);Ok(binding)
 }
 pub(crate) fn bind_task_advance(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger,physics:Option<&PhysicsWorld>)->Result<()>{
  let binding=self.task_advance_context(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,physics)?;
  if self.task_advance_binding.is_some_and(|old|old!=binding){return Err(invalid())}self.task_advance_binding=Some(binding);Ok(())
 }
 fn task_route_failure(&mut self,task:&Task,blocked:bool,now:u32,motion:&mut WorldMotion,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,ledger:&mut WorldLedger)->Result<()>{
  let actor=task.assignee.as_deref().ok_or_else(invalid)?;let(index,a,mut e,_)=motion.activation_components(actor)?;let reason=if blocked{"collision_blocked"}else{"energy_depleted"};
  if let Some(i)=actions.fail_work(&task.id,actor,now,reason)?{self.task_event(ledger,WorldTasks::action_event(actions,i,&e.name,"failed",Some(reason))?)?}
  let released=value(resources.command(json!({"kind":"abort","taskId":task.id,"agentId":actor,"assignmentId":task.assignment_id,"position":[a.x,a.y]}).to_string(),now as f64)?)?;
  if released["dropped"]==true{self.task_event(ledger,json!({"message":"运输中断，备件留在当前位置","type":"warning","kind":"part_dropped","agentId":actor,"taskId":task.id}))?}
  if released["released"]==true{tasks.command(json!({"kind":"phase","taskId":task.id,"assignmentId":task.assignment_id,"phase":null}).to_string())?}
  e.route.clear();e.status=if blocked{Status::Idle}else{Status::Fault};if !blocked{e.disabled=true;e.work=0}let name=e.name.clone();motion.commit_stationary(index,a,e)?;
  tasks.command(json!({"kind":"requeue","taskId":task.id,"assignmentId":task.assignment_id,"clearPhase":false}).to_string())?;
  if blocked{ledger.finish(true)?;self.task_event(ledger,json!({"message":"设备持续受阻，实验终止","type":"warning","kind":"run_failed","reason":"collision_blocked","agentId":actor,"taskId":task.id}))?}
  else{self.task_event(ledger,json!({"message":format!("{name} 电量耗尽，任务重新分配"),"type":"warning","kind":"energy_depleted","agentId":actor,"taskId":task.id}))?}Ok(())
 }
 pub(super) fn advance_tasks(&mut self,now:u64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,ledger:&mut WorldLedger,mut physics:Option<&mut PhysicsWorld>)->Result<()>{
  let expected=now as f64;
  for(index,a,mut e)in motion.lifecycle_agents()?{let waiting=actions.waiting_charge(&a.id)?;e.sample_task_frame(waiting)?;motion.commit_stationary(index,a,e)?}
  let catalog=tasks.observation_tasks()?.to_vec();
  let automatic=matches!(self.state.execution_mode,None|Some(Execution::Auto));
  if automatic {
   for (index,a,e) in motion.lifecycle_agents()? {
    if e.status!=Status::Idle||e.disabled||e.lifecycle_waiting()||e.route.is_empty()||
       !catalog.iter().any(|t|t.behavior==Behavior::Deliver&&t.status==TaskStatus::Done&&t.assignee.as_deref()==Some(&a.id)){continue}
    if a.battery>5.0 {
     motion.route_events_phase(index as f64,expected,environment,resources,tasks,actions,self,ledger,physics.as_deref_mut())?;
    }
    let (_,a,mut e,_)=motion.activation_components(&a.id)?;
    if e.collision_active==Some(true)||a.battery<=5.0 {
     e.route.clear();e.collision_active=Some(false);e.blocked_ticks=Some(0);e.progress_waypoint=Some(String::new());
     motion.commit_stationary(index,a,e)?;
    }
   }
  }
  for id in catalog.iter().filter(|t|t.status==TaskStatus::Active).map(|t|&t.id){
   let t=tasks.observation_tasks()?.iter().find(|t|&t.id==id).cloned().ok_or_else(invalid)?;let actor=t.assignee.as_deref().ok_or_else(invalid)?;
   let(index,a,mut e,_)=motion.activation_components(actor)?;if e.status!=Status::Working||e.lifecycle_waiting(){continue}
   tasks.start_events(id.clone(),expected,motion,environment,resources,actions,self,ledger)?;
   if physics.is_some(){
    let reach=match (t.behavior,t.phase.flatten()) {
     (Behavior::Repair,_) | (Behavior::Deliver,Some(Phase::ToSite))=>Some(t.target),
     (Behavior::Deliver,Some(Phase::ToPickup)) if resources.part_on_ground()=>Some(resources.part_position().ok_or_else(invalid)?),
     _=>None,
    };
    if reach.map(|goal|environment.activation_reachable([a.x,a.y],goal,false)).transpose()?.unwrap_or(false){e.route.clear();motion.commit_stationary(index,a,e)?}
   }
   let (_,a,mut e,_)=motion.activation_components(actor)?;
   let ground=|e:&crate::world_execution::Execution|e.mobility.as_deref().map_or(e.role!="drone",|m|m!="air");
   if t.behavior==Behavior::Repair&&ground(&e)&&!e.route.is_empty(){
    let actors=motion.lifecycle_agents()?;
    let end=e.route.last().unwrap();
    if actors.iter().any(|(_,b,state)|b.id!=a.id&&ground(state)&&crate::navigation::blocks_task_target([b.x,b.y],*end)){
     if let Some(route)=environment.collision_route(actor,[a.x,a.y],t.target,true,3.7,&actors,physics.is_some())?{
      e.route=route;e.blocked_ticks=Some(0);e.progress_waypoint=Some(String::new());
      motion.commit_stationary(index,a,e.clone())?;
     }
    }
   }
   if !e.route.is_empty(){motion.route_events_phase(index as f64,expected,environment,resources,tasks,actions,self,ledger,physics.as_deref_mut())?;}
   else{
    #[cfg(feature="native")]
    let explicit=tasks.advance_operation(id,now as u32,motion,environment,resources,actions,self,ledger)?;
    #[cfg(not(feature="native"))]
    let explicit=false;
    if !explicit{tasks.advance_work_events(id.clone(),json!({"tick":now}).to_string(),motion,environment,resources,actions,self,ledger)?;}}
   let(_,a,e,_)=motion.activation_components(actor)?;
   if e.collision_replan_due(){motion.replan_collision_events(index as f64,expected,environment,resources,tasks,actions,self,ledger)?;}
   let current=tasks.observation_tasks()?.iter().find(|t|&t.id==id).cloned().ok_or_else(invalid)?;let(_,_,e,_)=motion.activation_components(actor)?;
   if automatic&&current.status==TaskStatus::Done&&t.behavior==Behavior::Deliver&&ground(&e)&&a.battery>5.0&&
      catalog.iter().any(|other|other.behavior==Behavior::Repair&&other.status!=TaskStatus::Done&&other.target==t.target){
    let actors=motion.lifecycle_agents()?;
    let [x,y]=t.target;
    let mut points=[[x+5.0,y],[x-5.0,y],[x,y+5.0],[x,y-5.0]];
    points.sort_by(|p,q|{
     let distance=|v:&[f64;2]|crate::world_perceptions::sensor_distance(v[0]-a.x,v[1]-a.y);
     distance(p).total_cmp(&distance(q))
    });
    for point in points {
     if point.iter().any(|&v|v<0.0||v>environment.world_size()){continue}
     let Some(route)=environment.collision_route(actor,[a.x,a.y],point,false,3.7,&actors,physics.is_some())?else{continue};
     if route.len()!=1{continue}
     let mut state=e.clone();state.route=route;state.blocked_ticks=Some(0);state.progress_waypoint=Some(String::new());
     motion.commit_stationary(index,a.clone(),state)?;
     self.task_event(ledger,json!({"message":format!("{} 正在让出维修点",e.name),"type":"info","kind":"delivery_yield","agentId":actor,"taskId":t.id}))?;
     break
    }
   }
   if e.blocked_ticks.unwrap_or(0)>=60&&current.status==TaskStatus::Active{self.task_route_failure(&current,true,now as u32,motion,tasks,actions,resources,ledger)?;break}
   if ledger.done()?{break}
   if a.battery<=0.0&&current.status==TaskStatus::Active{self.task_route_failure(&current,false,now as u32,motion,tasks,actions,resources,ledger)?;}
  }
  Ok(())
 }
}

#[cfg_attr(not(feature = "node"), allow(dead_code))]
#[napi]
impl WorldControl{
 #[napi]
 pub fn working_tasks_bound(&self)->Result<bool>{self.active()?;Ok(self.task_advance_binding.is_some())}
 #[napi]
 pub fn bind_working_tasks(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger)->Result<()>{self.bind_task_advance(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,None)}
 #[napi]
 pub fn bind_working_tasks_rapier(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger,physics:&PhysicsWorld)->Result<()>{self.bind_task_advance(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,Some(physics))}
 #[napi]
 pub fn advance_working_tasks(&mut self,expected:f64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&mut WorldLedger)->Result<()>{self.isolated_batch(Batch::Tasks,expected,motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,None)}
 #[napi]
 pub fn advance_working_tasks_rapier(&mut self,expected:f64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&mut WorldLedger,physics:&mut PhysicsWorld)->Result<()>{self.isolated_batch(Batch::Tasks,expected,motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,Some(physics))}
}
