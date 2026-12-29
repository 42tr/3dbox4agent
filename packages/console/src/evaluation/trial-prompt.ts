import {protocol} from './model';

export function trialPrompt(candidateId:string,batchId:string,claim=true){
  return [
    '使用已配置的 3DBox MCP '+(claim?'领取本批次试题。':'只恢复本批次进行中的轮次，不领取新题。')+'请勿调用 box_create_run。',
    '先调用 box_list_evaluation_trials，参数为 '+JSON.stringify({candidate_id:candidateId,batch_id:batchId})+
      '。按 next_cursor 翻页。'+(claim?'优先恢复 running，再逐个领取 pending。':'只处理 running。')+'没有授权或没有匹配项时停止并说明。',
    '对每一轮调用 box_start_evaluation_trial，传 trial_id 和 protocol="'+protocol+'"。把 console_url 发给我，若未返回链接则用 '+location.origin+'/#run= 加 run_id。',
    '按 run.objective 执行。用 box_observe 读取 coordinator 视角，按候选设备调用 box_assign_task。遇到 action_required 时调用 box_submit_action 提交 execute_task。分段调用 box_advance，每次重新观察，使用最新修订号和 control_epoch。',
    '每条新命令使用独立请求 ID，重试保留原 ID。运行结束后停止推进并报告执行情况。验收结果由操作员查看。'
  ].join('\n');
}
