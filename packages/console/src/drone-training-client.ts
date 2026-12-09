const errorNames:Record<string,string>={
 attempt_in_use:'所选记录仍被训练会话使用，请关闭对应训练窗口并刷新列表。',invalid_history_batch:'请选择 1–50 条有效记录后重试。',history_export_too_large:'所选回放超过 32 MiB，请减少选择并分批导出。',
 world_worker_limit:'运行进程已满，请在训练历史的运行管理中关闭不用的训练，或结束其他场景。',world_process_exited:'训练进程已退出。已保存的进度可从训练历史恢复。',world_worker_timeout:'训练进程响应超时，其他场景仍可使用；可从历史恢复最近检查点。',
 invalid_leaderboard_query:'成绩查询条件无效，请重新选择分组。',leaderboard_group_not_found:'该成绩分组已没有完成记录，请重新读取现有成绩。',
 course_deleted:'服务器课程已删除。当前配置仍可另存副本，已有训练和回放保留。',invalid_history_filter:'筛选条件无效，请检查课程名称和筛选项。',
 baseline_engine_mismatch:'该记录的引擎版本与当前服务不同，无法生成同版本基准；仍可正常回放与慢放。',baseline_course_mismatch:'记录的课程指纹不匹配，无法生成基准对比。',invalid_replay_course:'记录的课程配置无法生成基准对比。',
 training_session_limit:'训练会话已满，请关闭其他训练窗口后重试。',training_session_not_found:'训练会话已过期，请重新载入课程。',session_expired:'训练会话已过期，请重新载入课程。',unauthorized:'训练凭据已失效，请重新载入课程。',state_conflict:'训练状态已变化，请重试操作。',stale_episode:'本轮训练已重置，请重试操作。',
 login_required:'请先登录 Console，再保存或读取服务器课程。本地草稿仍可编辑、导出和试飞。',operator_required:'课程管理凭据不可用，请重新登录后重试。',course_storage_unconfigured:'服务器尚未配置课程存储；可先导出到本地。',course_revision_conflict:'服务器课程已被其他窗口更新。请重新打开服务器版本，或另存课程副本。',course_not_found:'服务器课程不存在，请重新读取课程列表。',course_version_not_found:'该课程版本不存在，请重新打开课程。',course_limit:'服务器课程数量已达上限，请先导出课程。',course_version_limit:'服务器课程版本已达上限，请先导出并整理课程。',baseline_unavailable:'当前配置的基准航线无法完整通过，请手动训练或调整路线。',request_id_conflict:'保存请求内容发生变化，请重试保存。'
 ,history_unconfigured:'服务器尚未配置训练历史目录，请先导出记录。',history_save_failed:'保存失败，最新进度仍保留在当前会话。请重试保存或导出记录。',history_full:'训练历史已满。请删除旧记录后重试保存，或导出当前记录。',history_save_pending:'请先重试保存，成功后继续训练。',attempt_not_found:'这条训练记录已删除或不存在。',attempt_active:'这条记录仍在训练窗口中使用，请先返回工作台后删除。',history_revision_conflict:'训练记录已更新，请刷新历史列表后重试删除。',history_cursor_changed:'历史列表已变化，请返回最新记录。',attempt_finished:'这次练习已结束，可查看回放或开始新练习。',attempt_runtime_mismatch:'运行版本已更新，这次练习可回放，但无法继续。',history_record_invalid:'训练记录校验失败，请选择其他记录或使用已导出的文件。',recovery_superseded:'练习已在其他窗口恢复，请重新恢复以接管操控。'
};
export class TrainingRequestError extends Error{constructor(message:string,public code:string,public status:number){super(message)}}
export async function trainingRequest(path:string,init:RequestInit={},token?:string,managed=false){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
 try{
  const response=await fetch((managed?'/console-api':'')+'/training/v1/'+path,{...init,signal:controller.signal,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...init.headers}});
  const value=await response.json().catch(()=>({error:'invalid_response'}));
  if(!response.ok){const raw=String(value.error||'');throw new TrainingRequestError(errorNames[raw]||(/[\u4e00-\u9fff]/.test(raw)?raw.slice(0,300):'训练服务暂时不可用，请确认 World 服务已更新后重试。'),raw,response.status)}return value;
 }catch(error){if(error instanceof TypeError||error instanceof DOMException)throw Error('无法连接训练服务，请检查网络并重试。');throw error}finally{clearTimeout(timer)}
}
