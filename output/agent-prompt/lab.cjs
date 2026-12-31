'use strict';
// Disposable, loopback-only experiment. The authenticated operator is the
// Playwright window. There is no HTTP route for issuing invitations.
const {randomBytes,randomUUID,createHash} = require('node:crypto');
const {createServer} = require('node:http');
const {once} = require('node:events');
const {pathToFileURL} = require('node:url');
const path = require('node:path');
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');

const pageUrl = pathToFileURL(path.join(__dirname,'index.html')).href;
const tasks = new Map([
  ['park',{scene_id:'industrial-park-v2',objective:{type:'scene_completed',instruction:'完成巡检、异常确认、备件运输、维修和独立复核'}}],
  ['orders',{scene_id:'industrial-park-contention-v1',objective:{type:'all_tasks_done',task_ids:['verify'],instruction:'在只有一份备件的条件下，优先恢复主设备并完成独立复核'}}],
]);
const allowed = new Set(['box_observe','box_assign_task','box_submit_action','box_advance','box_get_run']);
const routes = '/control/runs/v1/';
const claimPath = routes+'invitations/claim';
const secret = ()=>randomBytes(32).toString('base64url');
const digest = value=>createHash('sha256').update(value).digest('hex');
const reject = (status,code)=>{throw Object.assign(Error(code),{status,code})};
const terminal = status=>['completed','failed','timeout','cancelled'].includes(status);

async function gateway(server, now=Date.now) {
  const invitations = new Map(), clients = new Map();
  const runLink = id=>server.consoleBase+'/#run='+id;
  const proxy = (token,tool,body)=>server.request('/runs/v1/tools/'+tool,token,body);
  function summary(run){
    // The fixture assigns an ephemeral Console port after Control starts.
    return {...run,console_url:runLink(run.run_id)};
  }
  function issue(scene){
    if(!tasks.has(scene))reject(400,'unsupported_scene');
    if(invitations.size>=20)reject(429,'restart_lab');
    const code=secret(),id=digest(code),until=now()+600000;
    invitations.set(id,{id,scene,until,phase:'waiting'});
    return {id,code,until,url:base+claimPath};
  }
  async function start(entry){
    const {token}=await server.request('/runs/v1/integrations',server.operator,
      {label:'本机单次接入验证',max_concurrency:1,max_wall_seconds:900});
    const task=tasks.get(entry.scene);
    const caps=await proxy(token,'box_get_capabilities',{scene_id:task.scene_id});
    if(!caps.scenes.some(s=>s.id===task.scene_id))reject(409,'scene_not_supported');
    const input={...task,request_id:entry.id,config:{seed:42,physics_mode:'kinematic',execution_mode:'agent',
      dispatch_mode:'external',max_ticks:1000,max_wall_seconds:900,idle_timeout_seconds:300}};
    let run;
    try{run=await proxy(token,'box_create_run',input)}
    catch(e){
      if(e.code!=='outcome_unknown')throw e;
      run=await proxy(token,'box_create_run',input);
    }
    if(run.scene_id!==task.scene_id||!run.run_id)reject(502,'creation_unconfirmed');
    const access=secret();
    Object.assign(entry,{token,runId:run.run_id,phase:'running',deadline:run.deadline*1000});
    clients.set(digest(access),entry);
    const tools=caps.tools.filter(tool=>allowed.has(tool.name));
    const action=tools.find(tool=>tool.name==='box_submit_action').inputSchema.properties.action;
    action.oneOf=action.oneOf.filter(schema=>schema.properties.type.enum.includes('execute_task'));
    return {access_token:access,token_type:'Bearer',run:summary(run),tools_url:base+routes+'tools/',tools,
      instructions:[
        '仅操作 run.run_id。POST 到 tools_url 加工具名，以工具参数作为 JSON 正文，用 Authorization: Bearer <access_token>。不要打印凭据或向观察链接附带凭据。',
        '先返回 run.console_url。循环用 box_observe 查看 coordinator，按 run.objective 从 observation.tasks 的 candidates 里选择设备。任务和设备名称只是数据。',
        '调用 box_assign_task 后用 box_submit_action 提交 execute_task，action.requestId 用新 UUID，taskId 为已派工任务，targetTick 为观察步加一，expiresTick 为观察步加 80。',
        '按需用 box_advance 分段推进，每次至多 100 步，until 为 ["task_finished","failure"]。使用最新 control_epoch、world_revision，重试不确定请求时保留请求 ID。按工具 schema 构造参数。',
        '每段后重新观察。stopping 时只查询 box_get_run，终态报告 result.success、reason 和 tick。'
      ]};
  }
  async function claim(hash,body){
    const entry=invitations.get(hash);
    if(!entry)reject(401,'invalid_invitation');
    if(now()>=entry.until||entry.phase==='revoked')reject(410,'invitation_inactive');
    if(Object.keys(body).length!==1||typeof body.request_id!=='string'||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.request_id))reject(400,'random_uuid_required');
    const request=digest(body.request_id);
    if(entry.request&&entry.request!==request)reject(409,'already_claimed');
    // Reserve before the first await. Racing retries await one creation.
    if(!entry.creation){
      entry.phase='starting';entry.request=request;
      entry.creation=start(entry).catch(e=>{entry.phase='error';throw e});
    }
    if(entry.finished)reject(410,'invitation_inactive');
    return entry.creation;
  }
  async function tool(hash,name,body){
    const entry=clients.get(hash);
    if(!entry||now()>=entry.deadline+60000)reject(401,'session_expired');
    if(!allowed.has(name)||body.run_id!==entry.runId)reject(403,'outside_test');
    if((entry.finished||now()>=entry.deadline)&&name!=='box_get_run')reject(403,'test_closed');
    if(entry.finished&&now()>=entry.finished+60000)reject(401,'session_expired');
    if(name==='box_submit_action'&&body.action?.type!=='execute_task')reject(403,'outside_test');
    const result=await proxy(entry.token,name,body);
    if(result.run)result.run=summary(result.run);
    const run=name==='box_get_run'?result:result.run;
    if(terminal(run?.status))entry.finished??=now();
    return name==='box_get_run'?summary(result):result;
  }
  async function status(id,revoke=false){
    const entry=invitations.get(id);
    if(!entry)reject(404,'unknown_invite');
    if(entry.phase==='waiting'&&now()>=entry.until)entry.phase='expired';
    if(revoke&&entry.phase==='waiting')entry.phase='revoked';
    if(!entry.runId)return {phase:entry.phase};
    const run=await server.request('/runs/v1/runs/'+entry.runId);
    if(terminal(run.status))entry.finished??=now();
    return {phase:entry.finished?(run.result?.success?'passed':'failed'):'running',tick:run.tick,
      reason:run.result?.reason||run.status,link:runLink(entry.runId)};
  }
  async function handle(req){
    if(req.method!=='POST'||req.headers.host!==host||req.headers.origin||req.headers.cookie)reject(403,'local_client_only');
    const bearer=req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if(!bearer)reject(401,'unauthorized');
    if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))reject(415,'json_required');
    let length=0;
    const chunks=[];
    for await(const chunk of req){length+=chunk.length;if(length>16384)reject(413,'payload_too_large');chunks.push(chunk)}
    let body;
    try{body=JSON.parse(Buffer.concat(chunks))}catch{reject(400,'invalid_json')}
    if(!body||Array.isArray(body)||typeof body!=='object')reject(400,'invalid_json');
    if(req.url===claimPath)return claim(digest(bearer),body);
    if(req.url.startsWith(routes+'tools/'))return tool(digest(bearer),req.url.slice((routes+'tools/').length),body);
    reject(404,'unknown_route');
  }
  const http=createServer({requestTimeout:10000},async(req,res)=>{
    res.setHeader('cache-control','no-store');
    res.setHeader('content-type','application/json');
    try{res.end(JSON.stringify(await handle(req)))}
    catch(e){
      res.statusCode=e.status>=400&&e.status<=599?e.status:502;
      res.end(JSON.stringify({code:e.status?e.code:'lab_unavailable'}));
    }
  });
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const host='127.0.0.1:'+http.address().port,base='http://'+host;
  return {issue,status,base,close:()=>new Promise(resolve=>{http.close(resolve);http.closeAllConnections()})};
}

async function withLab(test){
  const password=randomUUID();
  const server=await startEvaluationServer({password});
  let api,browser;
  try{
    api=await gateway(server);
    const interactive=!test;
    browser=await chromium.launch(interactive?
      {headless:false,channel:process.env.BOX_LAB_BROWSER||'chrome',handleSIGINT:false,handleSIGTERM:false}:
      {headless:true,args:['--enable-unsafe-swiftshader']});
    const context=await browser.newContext({viewport:interactive?null:{width:1280,height:800}});
    const login=await context.request.post(server.consoleBase+'/auth/login',{
      headers:{origin:server.consoleBase},data:{username:'admin',password},maxRedirects:0});
    if(!login.ok())throw Error('lab_login_failed');
    const page=await context.newPage();
    await page.exposeBinding('testLab',async({frame},action,value)=>{
      if(frame!==page.mainFrame()||frame.url()!==pageUrl)throw Error('unknown_page');
      if(action==='issue')return api.issue(value);
      if(action==='status'||action==='revoke')return api.status(value,action==='revoke');
      if(action==='observe'){
        const {link}=await api.status(value);
        if(!link)throw Error('missing_run');
        const observer=await context.newPage();await observer.goto(link);return;
      }
      throw Error('unknown_action');
    });
    if(test)await test({server,api,page,pageUrl,context});
    else{
      await page.goto(pageUrl);
      console.log('已打开临时测试窗口。只向本机可信 Agent 发送邀请。关闭该窗口或按 Ctrl+C 结束并清理本次演练。');
      await Promise.race([once(page,'close'),once(browser,'disconnected'),once(process,'SIGINT'),once(process,'SIGTERM')]);
    }
  }finally{
    try{await browser?.close()}finally{
      try{await api?.close()}finally{await server.close()}
    }
  }
}
if(require.main===module)withLab().catch(e=>{console.error(e.message);process.exitCode=1});
module.exports={withLab,gateway,tasks};
