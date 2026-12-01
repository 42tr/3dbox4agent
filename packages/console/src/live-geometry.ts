import Edits from '../../world/src/scene-edits.js';
export type Obstacle={id:string;x:number;y:number;w:number;h:number;height:number};
export type GeometryRequest={requestId:string;expectedRevision:number;expectedGeometryRevision:number;operations:({op:'remove';id:string}|{op:'add'|'replace';id:string;obstacle:Obstacle})[]};
export type GeometryContext={key:string;observer:boolean;imported:boolean;focused:boolean;latest:boolean;failed:boolean;done:boolean;busy:boolean;running:boolean;supported:boolean;profile:boolean;revision:number;geometryRevision:number;tick:number;size:number;obstacles:Obstacle[];agents:{id:string;x:number;y:number}[];edits:Record<string,unknown>[]};
export type GeometryResult={ok:boolean;reason?:string;uncertain?:boolean;obstacles?:Obstacle[];replanned?:number;geometryRevision?:number};
export function geometryBlock(c:GeometryContext){if(c.observer)return 'read_only';if(c.imported)return 'imported_replay';if(c.focused)return 'agent_view';if(!c.latest)return 'history_view';if(c.failed)return 'session_stopped';if(c.done)return 'world_finished';if(c.busy)return 'busy';if(c.running)return 'world_running';if(!c.supported)return 'geometry_backend_unsupported';if(!c.profile)return 'geometry_profile_unsupported';return null}
const messages:Record<string,string>=Object.assign(Object.create(null),{
 read_only:'当前为只读观察，不能编辑障碍。',imported_replay:'导入回放不可修改，请在新运行中编辑。',agent_view:'请返回全局视图后编辑障碍。',history_view:'请返回实时视图后编辑障碍。',session_stopped:'会话已停止控制，请重新连接。',world_finished:'本次运行已结束，请新建运行后编辑。',busy:'正在处理其他操作，请稍候。',world_running:'请先暂停世界，再预览障碍编辑。',geometry_backend_unsupported:'当前后端未提供静态障碍编辑，请连接已更新的世界服务。',geometry_profile_unsupported:'本场景暂不支持运行时编辑；首批支持平地静态矩形障碍。',invalid_geometry_edit:'请输入有效标识及范围内的矩形；宽、长、高至少为 0.1 米。',geometry_agent_occupied:'障碍覆盖设备或其安全留距，请调整范围后重新预览。',geometry_blocks_target:'障碍覆盖任务、充电或资源点，请调整范围后重新预览。',geometry_obstacle_referenced:'该障碍包含任务或资源点，当前不能修改或删除。',geometry_route_unreachable:'编辑会使设备的当前目的地不可达，请调整范围。',geometry_blocks_work:'编辑会阻断正在进行的作业，请完成作业后再编辑。',geometry_action_in_progress:'当前仍有设备动作、在途调度或等待通行，请先处理完再编辑。',geometry_unchanged:'障碍没有变化，请调整后重新预览。',obstacle_id_exists:'该标识已存在，请选择修改，或使用新标识。',unknown_obstacle:'该障碍已不存在，请重新选择。',obstacle_limit:'最多保留 64 个静态障碍，请先删除不需要的障碍。',geometry_edit_limit:'本次运行已达 64 次编辑，请导出记录并新建运行。',world_revision_changed:'世界快照已变化，请重新预览后再应用。',geometry_revision_changed:'障碍版本已变化，请重新预览后再应用。',geometry_request_conflict:'该提交标识与已有记录冲突，请重新预览。',context_changed:'运行或视图已切换，请在当前世界重新预览。',geometry_transaction_failed:'编辑失败，世界已回到提交前状态；可检查范围后重试。',journal_write_failed:'记录写入失败，世界已回滚并停止接受修改，请检查世界服务。',unauthorized:'管理员凭据已失效，请重新连接。',forbidden:'当前凭据没有编辑世界的权限。',request_failed:'未能确认提交结果；请使用同一提交重试核对。',preview_failed:'预览失败，请检查连接后重试。',
});
export const geometryMessage=(reason?:string)=>messages[reason??'']||messages.request_failed;
export const validGeometryRequest=(q:GeometryRequest,size:number)=>Edits.validRequest(q,size);
type Environment={read:()=>GeometryContext;setBusy:(busy:boolean)=>void;send:(mode:'preview'|'apply',q:GeometryRequest)=>Promise<GeometryResult>;refresh:()=>Promise<void>};
export function createGeometryController(env:Environment){
 let pending=false;
 return async(key:string,mode:'preview'|'apply',q:GeometryRequest):Promise<GeometryResult>=>{
  const c=env.read();if(c.key!==key)return {ok:false,reason:'context_changed'};if(pending)return {ok:false,reason:'busy'};
  const committed=()=>{const now=env.read();if(now.key!==key)return null;const edit=now.edits.find(e=>e.requestId===q.requestId);if(!edit)return null;const {tick,...request}=edit;return Edits.same(request,q)?{ok:true,geometryRevision:now.edits.indexOf(edit)+1}:{ok:false,reason:'geometry_request_conflict'}};
  if(mode==='apply'){const known=committed();if(known)return known}
  const block=geometryBlock(c);if(block)return {ok:false,reason:block};if(!validGeometryRequest(q,c.size))return {ok:false,reason:'invalid_geometry_edit'};
  if(mode==='preview'&&(q.expectedRevision!==c.revision||q.expectedGeometryRevision!==c.geometryRevision))return {ok:false,reason:'world_revision_changed'};
  pending=true;env.setBusy(true);
  try{const result=await env.send(mode,q);if(env.read().key!==key)return {ok:false,reason:'context_changed'};if(mode==='apply')try{await env.refresh()}catch{}return result}
  catch(error){if(env.read().key!==key)return {ok:false,reason:'context_changed'};if(mode==='apply'){try{await env.refresh()}catch{}if(env.read().key!==key)return {ok:false,reason:'context_changed'};const known=committed();if(known)return known}const e=error as {message?:string;status?:number};return {ok:false,reason:messages[e.message??'']?e.message:mode==='preview'?'preview_failed':'request_failed',uncertain:mode==='apply'&&(!e.status||e.status>=500)&&!['geometry_transaction_failed','journal_write_failed'].includes(e.message??'')}}
  finally{pending=false;if(env.read().key===key)env.setBusy(false)}
 };
}
