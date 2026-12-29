import {reasonLabels,statuses as grades} from '../../../control/src/survey-report';
import {consoleFetch} from '../console-session';
import {sceneRequest,uploadAsset} from '../scene-editor/storage';
import {type Source} from './model';

export const messages:Record<string,string>={
  ...reasonLabels,
  forbidden:'当前身份无权管理试题。请使用操作员账号。',
  integration_not_found:'接入已过期或撤销，请更换接入凭据。',
  session_limit:'仿真会话已满。请结束其他仿真或请管理员调高 BOX_WORLD_WORKERS，等有空闲名额后再试。',
  evaluation_scope_mismatch:'接入的运行预算不足，需提高凭据允许的总时限。',
  evaluation_protocol_required:'请选择已声明支持巡检试题协议的接入版本。',
  evaluation_scene_unavailable:'Control 尚未连接场景服务，请先配置 BOX_SCENE_URL 和场景凭据。',
  evaluation_publication_disabled:'服务端未开放新试题发布。',
  evaluation_claims_disabled:'服务端已暂停新试题领取。',
  evaluation_reports_disabled:'服务端已暂停私有成绩展示。',
  evaluation_release_blocked:'此版本存在无效用例，已停止新批次和新领取。请修复后重新校题发布。',
  evaluation_confirm_changes:'请先核对派生变更和题面。',
  evaluation_preflight_stale:'试题内容或运行环境已变更，请重新校题。',
  evaluation_calibration_busy:'已有校题在执行。稍后可重试。',
  evaluation_calibration_interrupted:'校题服务已重启，请重新校题。',
  evaluation_calibration_timeout:'校题超时，请减少用例或每轮步数。',
  evaluation_not_two_choices:'决策时没有同时开放两项合法作业，请检查授权、目标与设备。',
  evaluation_unbalanced_cases:'试题只覆盖一种选择。请对照下方电量调整阈值，或更换种子。',
  evaluation_unreachable:'至少有一个去向无法在预算内完成，请检查路径、体力与预算。',
  evaluation_reference_failed:'参考策略未能全部通过。请检查触发条件、作业目标与时间预算。',
  evaluation_calibration_required:'需要使用当前版本通过校题。',
  evaluation_task_incompatible:'设备与作业所需的能力不匹配。',
  evaluation_target_blocked:'作业目标位于障碍物内，请调整点位或重新绑定目标。',
  evaluation_exclusion_invalid:'请检查禁区中心和半径。',
  evaluation_exclusion_spawn:'有授权设备在禁区内出生，请移动起点或调整禁区。',
  evaluation_device_missing:'设备不可用。请检查固定出生点、地面移动方式和巡检能力。',
  evaluation_task_reference:'引用的作业已不存在，或与场景作业重复。',
  evaluation_overlap_impossible:'无法分配两台独立设备或重叠时间超过作业时长。',
  evaluation_runtime_mismatch:'运行环境在校题期间发生变化，请稳定环境后重校。',
  evaluation_version_unavailable:'此题使用了不同版本的评测程序。历史记录仍可复盘。请用当前程序重新校题并发布新版本。',
  evaluation_retry_not_allowed:'仅平台故障可补跑，其他情况请新建对照批次。',
  request_id_conflict:'操作标识与提交内容不符，请刷新后重试。',
};
export const explain=(message?:string)=>message?messages[message]||message:'';
export const statuses:Record<string,string>=grades;
export const policies:Record<string,string>={
  adaptive:'按题面决策',read:'读取电量',first:'总选第一项',always_true:'始终选满足项',always_false:'始终选其余项',
  plan:'协调到达',immediate:'立即派发',serial:'逐项完成',serial_reverse:'逆序逐项完成',early:'提前收尾'
};

export async function api<T=any>(route:string,body?:unknown,signal?:AbortSignal):Promise<T>{
  const response=await consoleFetch(route,{signal,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
  const result=await response.json().catch(()=>null);
  if(!response.ok||!result)throw Error(explain(result?.code||result?.error)||'服务暂时不可用，请检查 Console 和 Control 连接。');
  return result;
}
export function saveFile(name:string,value:unknown){
  const link=document.createElement('a');
  link.href=URL.createObjectURL(value instanceof Blob?value:new Blob([typeof value==='string'?value:JSON.stringify(value,null,2)],{type:typeof value==='string'?'text/markdown':'application/json'}));
  link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1500);
}
export async function alreadyPublished(s:Source,signal:AbortSignal){
  try{
    const v=await sceneRequest('/scenes/'+s.document.id+'/releases',{signal});
    return v.releases.some((r:any)=>r.id===s.release);
  }catch(e:any){if(e.status===404)return false;throw e}
}
export async function publishCopy(s:Pick<Source,'document'>,signal:AbortSignal){
  const doc=s.document;
  for(const id of Object.keys(doc.assets))await uploadAsset(id,doc.assets[id].name,signal);
  const saved=await sceneRequest('/scenes',{method:'POST',body:JSON.stringify(doc),signal});
  const pinned=await sceneRequest('/scenes/'+doc.id+'/releases',{method:'POST',body:JSON.stringify({revision:saved.revision}),signal});
  return pinned.release.id;
}
