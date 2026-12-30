//! Ordered accepted-action execution from the same bound native world as the
//! working-task batch. No host decisions, routes or sensing proofs enter here.
use super::*;
use crate::{PhysicsWorld,world_motion::WorldMotion,world_environment::WorldEnvironment,world_tasks::{WorldTasks,Status as TaskStatus},world_actions::{WorldActions,FrameKind},world_resources::WorldResources,world_peer::WorldPeer,world_reports::WorldReports,world_perceptions::WorldPerceptions,world_dispatch::WorldDispatch,world_requests::WorldRequests};

impl WorldControl{
 pub(crate) fn bind_action_advance(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger,physics:Option<&PhysicsWorld>)->Result<()>{
  let binding=self.task_advance_context(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,physics)?;
  if self.task_advance_binding!=Some(binding)||self.action_advance_binding.is_some_and(|old|old!=binding)||matches!(self.state.sensor_model,Some(Sensor::Ray))&&physics.is_none(){return Err(invalid())}
  if self.action_advance_binding.is_none(){self.action_advance_tick=Some(self.linked(ledger)?)}self.action_advance_binding=Some(binding);Ok(())
 }
 pub(super) fn advance_actions(&mut self,now:u64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,ledger:&mut WorldLedger,mut physics:Option<&mut PhysicsWorld>)->Result<()>{
  let expected=now as f64;
  let ray=matches!(self.state.sensor_model,Some(Sensor::Ray));
  for row in actions.accepted_frame()?{
   let(index,a,mut e,_)=motion.activation_components(&row.agent)?;let action_index=row.index as f64;
   if e.disabled{actions.settle_travel_events(action_index,expected,motion,environment,resources,tasks,self,ledger)?;continue}
   if e.lifecycle_waiting(){continue}
   match row.kind{
    FrameKind::Task=>continue,
    FrameKind::Charge{travel}=>{
     if travel{
      let station=environment.activation_station()?;
      if crate::world_perceptions::sensor_distance(a.x-station[0],a.y-station[1])<=3.0&&environment.activation_reachable([a.x,a.y],station,false)?{e.route.clear();motion.commit_stationary(index,a,e)?}
      let(_,_,e,_)=motion.activation_components(&row.agent)?;
      if !e.route.is_empty(){motion.route_events_phase(index as f64,expected,environment,resources,tasks,actions,self,ledger,physics.as_deref_mut())?;}
      let(_,a,e,_)=motion.activation_components(&row.agent)?;
      if a.battery>0.0&&e.collision_replan_due(){motion.replan_collision_events(index as f64,expected,environment,resources,tasks,actions,self,ledger)?;}
      actions.settle_travel_events(action_index,expected,motion,environment,resources,tasks,self,ledger)?;
     }
     if !matches!(actions.frame_action(row.index)?.map(|r|r.kind),Some(FrameKind::Charge{travel:false})){continue}
    },
    FrameKind::Scan|FrameKind::Rescue=>{},
    FrameKind::Move{target,resume}=>{
     #[cfg(feature="native")]
     if actions.advance_flight(row.index,now as u32,motion,environment,resources,tasks,self,ledger)?{continue}
     #[cfg(feature="native")]
     let directional=actions.refresh_direction(row.index,motion,environment)?;
     #[cfg(not(feature="native"))]
     let directional=false;
     let task=tasks.observation_tasks()?.iter().find(|t|t.status==TaskStatus::Active&&t.assignee.as_deref()==Some(row.agent.as_str())&&Some(t.id.as_str())==resume.as_deref());
     if let Some(task)=task{
      let(_,goal)=resources.work_owner(task,&a,&e,now as u32)?;let air=e.mobility.as_deref().map_or(e.role=="drone",|m|m=="air");
      if !directional&&physics.is_some()&&target==goal&&environment.activation_reachable([a.x,a.y],goal,air)?{e.route.clear();motion.commit_stationary(index,a,e)?}
      tasks.start_events(task.id.clone(),expected,motion,environment,resources,actions,self,ledger)?;
     }
     motion.route_events_phase(index as f64,expected,environment,resources,tasks,actions,self,ledger,physics.as_deref_mut())?;
     let(_,_,e,_)=motion.activation_components(&row.agent)?;
     if !directional&&e.collision_replan_due(){motion.replan_collision_events(index as f64,expected,environment,resources,tasks,actions,self,ledger)?;}
     actions.settle_travel_events(action_index,expected,motion,environment,resources,tasks,self,ledger)?;continue
    },
   }
   let sensor=if ray{Some(physics.as_deref().ok_or_else(invalid)?)}else{None};
   actions.stationary_events(action_index,expected,motion,environment,resources,tasks,self,ledger,sensor)?;
  }
  Ok(())
 }
}

#[cfg_attr(not(feature = "node"), allow(dead_code))]
#[napi]
impl WorldControl{
 #[napi]
 pub fn accepted_actions_bound(&self)->Result<bool>{self.active()?;Ok(self.action_advance_binding.is_some())}
 #[napi]
 pub fn bind_accepted_actions(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger)->Result<()>{self.bind_action_advance(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,None)}
 #[napi]
 pub fn bind_accepted_actions_rapier(&mut self,motion:&WorldMotion,environment:&WorldEnvironment,tasks:&WorldTasks,actions:&WorldActions,resources:&WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&WorldLedger,physics:&PhysicsWorld)->Result<()>{self.bind_action_advance(motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,Some(physics))}
 #[napi]
 pub fn advance_accepted_actions(&mut self,expected:f64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&mut WorldLedger)->Result<()>{self.isolated_batch(Batch::Actions,expected,motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,None)}
 #[napi]
 pub fn advance_accepted_actions_rapier(&mut self,expected:f64,motion:&mut WorldMotion,environment:&WorldEnvironment,tasks:&mut WorldTasks,actions:&mut WorldActions,resources:&mut WorldResources,peer:&WorldPeer,reports:&WorldReports,perceptions:&WorldPerceptions,dispatch:&WorldDispatch,requests:&WorldRequests,ledger:&mut WorldLedger,physics:&mut PhysicsWorld)->Result<()>{self.isolated_batch(Batch::Actions,expected,motion,environment,tasks,actions,resources,peer,reports,perceptions,dispatch,requests,ledger,Some(physics))}
}
