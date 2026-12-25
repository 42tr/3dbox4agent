import Runtime from '../../../scene-core/src/runtime.js';
import {consoleFetch} from '../console-session';
import {loadTaskRelease} from './task-scenes';

export const releaseErrors:Record<string,string>={runner_scene_release_invalid:'场景版本摘要或格式无效，请重新发布。',runner_scene_release_not_found:'该场景版本不存在，请刷新版本列表。',runner_scene_service_unavailable:'Control 无法读取场景版本，请检查 Scene 服务和服务端令牌。',runner_world_features_unsupported:'World 不支持该版本所需的场景特性，请更新服务。',runner_unsupported_config:'所选 Runner 不支持该版本或运行配置。',runner_offline:'所选 Runner 已离线，请刷新后重试。',runner_request_id_conflict:'这次启动请求已用于另一配置，请修改配置后重试。',runner_queue_full:'运行队列已满，请等待已有实验结束。'};
export async function runnerRequest(route:string,options:RequestInit={}){const response=await consoleFetch('/runners/v1'+route,{...options,cache:'no-store'});const body=await response.json().catch(()=>({}));if(!response.ok)throw Error(releaseErrors[body.error]??body.error??'Runner 服务暂不可用');return body}
export function supportsRelease(runner:any,required:string[]=['explicit-agent-spawns']){
 const caps=runner.capabilities;
 return runner.online&&caps?.sceneReleaseFormats?.includes('3dbox-scene-release-v1')&&caps.strategies?.includes('planner')&&
  required.every(feature=>caps.worldFeatures?.includes(feature));
}
(window as any).SandboxSceneReleases={loadTaskRelease,verify:(packet:any)=>Runtime.verifyRuntime(packet,(window as any).SandboxEngine,{staticOnly:true})};
