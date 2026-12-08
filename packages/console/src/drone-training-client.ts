const errorNames:Record<string,string>={
 training_session_limit:'训练会话已满，请关闭其他训练窗口后重试。',training_session_not_found:'训练会话已过期，请重新载入课程。',session_expired:'训练会话已过期，请重新载入课程。',unauthorized:'训练凭据已失效，请重新载入课程。',state_conflict:'训练状态已变化，请重试操作。',stale_episode:'本轮训练已重置，请重试操作。',
 login_required:'请先登录 Console，再保存或读取服务器课程。本地草稿仍可编辑、导出和试飞。',operator_required:'课程管理凭据不可用，请重新登录后重试。',course_storage_unconfigured:'服务器尚未配置课程存储；可先导出到本地。',course_revision_conflict:'服务器课程已被其他窗口更新。请重新打开服务器版本，或另存课程副本。',course_not_found:'服务器课程不存在，请重新读取课程列表。',course_version_not_found:'该课程版本不存在，请重新打开课程。',course_limit:'服务器课程数量已达上限，请先导出课程。',course_version_limit:'服务器课程版本已达上限，请先导出并整理课程。',baseline_unavailable:'当前配置的基准航线无法完整通过，请手动训练或调整路线。',request_id_conflict:'保存请求内容发生变化，请重试保存。'
};
export async function trainingRequest(path:string,init:RequestInit={},token?:string,managed=false){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
 try{
  const response=await fetch((managed?'/console-api':'')+'/training/v1/'+path,{...init,signal:controller.signal,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...init.headers}});
  const value=await response.json().catch(()=>({error:'invalid_response'}));
  if(!response.ok){const raw=String(value.error||'');throw Error(errorNames[raw]||(/[\u4e00-\u9fff]/.test(raw)?raw.slice(0,300):'训练服务暂时不可用，请确认 World 服务已更新后重试。'))}return value;
 }catch(error){if(error instanceof TypeError||error instanceof DOMException)throw Error('无法连接训练服务，请检查网络并重试。');throw error}finally{clearTimeout(timer)}
}
