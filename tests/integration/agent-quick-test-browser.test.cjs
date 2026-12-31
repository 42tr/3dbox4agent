'use strict';

const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {chromium}=require(process.env.BOX_PLAYWRIGHT_MODULE||'playwright');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');
const {driveRun,mcpClient}=require('../../packages/control/src/transport-agent');
const {exploreGarden}=require('../fixtures/maze-explorer.cjs');
const {prepare,publish,register,batch,protocol}=require('../../scripts/lib/survey-examples');

const park='industrial-park-v2',orders='industrial-park-contention-v1';
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const click=(root,name)=>button(root,name).click();
const copy=async(page,name)=>{
  await page.evaluate(()=>window.copied=null);
  await click(page,name);
  await page.waitForFunction(()=>!!window.copied);
  return page.evaluate(()=>window.copied);
};
async function post(url,token,body,expected=200){
  const payload=JSON.stringify(body);
  for(let attempt=0;;attempt++){
    const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(35000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:payload});
    const data=await res.json();
    if(expected===200&&res.status===429&&data.code==='rate_limited'&&attempt<3){
      assert.equal(res.headers.get('Retry-After'),'1');
      assert.equal(data.retry_after_ms,1000);
      await new Promise(resolve=>setTimeout(resolve,data.retry_after_ms));
      continue;
    }
    assert.equal(res.status,expected,data.code||'unexpected response');
    return data;
  }
}
async function finish(call,run,aux=false){
  const result=await driveRun(call,run,tasks=>run.scene_id===orders?
    tasks.filter(t=>['inspect','confirm'].includes(t.id)||t.id.endsWith('-aux')===aux):tasks);
  assert.equal(result.archive_status,'ready');
  assert.equal(result.result.success,!aux);
  assert.equal(result.result.reason,aux?'spare_part_exhausted':'objective_satisfied');
  return result;
}
function invitation(value,server,resume=false){
  const url=value.match(/^POST (\S+)$/m)?.[1];
  const code=value.match(/^Authorization: Bearer (\S+)$/m)?.[1];
  assert.equal(url,server.consoleBase+'/control/runs/v1/invitations/claim');
  assert(code?.startsWith(resume?'box_resume_':'box_invite_')&&!value.includes(server.operator));
  return {url,code};
}
const inputOf=text=>JSON.parse(text.split('\n').find(line=>line.startsWith('{"request_id"')));
const capture=async(page,name)=>{
  if(process.env.BOX_AGENT_SCREENSHOTS)await page.screenshot({path:process.env.BOX_AGENT_SCREENSHOTS+'/'+name+'.png'});
};
async function check(page,server,password){
  const base=server.consoleBase;
  const guide=page.getByRole('dialog',{name:'Agent 接入'});
  const settings=page.getByRole('dialog',{name:'场景与世界设置'});
  const open=async()=>{await click(page,'Agent 接入');await guide.waitFor()};
  const close=async()=>{await click(guide,'关闭接入面板');await guide.waitFor({state:'hidden'});await page.waitForURL(base+'/')};
  const live=()=>page.evaluate(()=>[remoteId,state.sceneId,state.seed,state.tick]);
  async function choose(id,seed=42,apply=true){
    await click(page,'运行设置');
    const select=settings.locator('select[name=scenario]');
    await select.selectOption(id);
    await page.waitForFunction(id=>document.querySelector('select[name=scenario]')?.value===id,id);
    await settings.getByLabel('随机种子').fill(String(seed));
    if(apply){
      const old=await page.evaluate(()=>remoteId);
      await click(settings,'应用并重新开始');
      await page.waitForFunction(({old,id})=>remoteId!==old&&state.sceneId===id&&!busy,{old,id});
    }
    await click(settings,'关闭实验工具');await page.waitForURL(base+'/');
  }
  let issued=0;
  page.on('request',r=>{
    if(r.url()===base+'/console-api/runs/v1/invitations'&&r.method()==='POST')issued++;
  });
  await page.goto(base);
  await page.waitForFunction(()=>remoteId&&!busy);
  // Both transports use the default maze, with no implicit park substitution.
  await open();
  await guide.getByText('日晷花园迷宫',{exact:true}).waitFor();
  assert(await button(guide,'复制接入提示词').isEnabled());
  assert.match(await guide.innerText(),/巡游车.*南门.*北门/);
  await capture(page,'maze-invitation');
  await page.setViewportSize({width:320,height:640});
  await page.waitForFunction(()=>document.querySelector('#mc-connect-panel').matches(':modal'));
  assert(await guide.locator('.mc-connect-scroll').evaluate(el=>el.clientWidth>=el.scrollWidth-1));
  const mazeCopy=await button(guide,'复制接入提示词').boundingBox();
  assert(mazeCopy&&mazeCopy.y+mazeCopy.height<=640);
  await capture(page,'maze-mobile');
  await page.setViewportSize({width:1280,height:800});
  await click(guide,'已配置 MCP');
  const maze=inputOf(await copy(page,'复制测试提示词'));
  assert.equal(maze.scene_id,'garden-maze-v1');
  assert.equal(maze.config.execution_mode,'primitive');
  assert.equal(maze.objective.type,'scene_completed');
  assert.equal(issued,0);
  await close();
  await choose(park);
  const original=await live();
  await open();
  await guide.getByText('现代工业园区',{exact:true}).waitFor();
  for(const [width,height] of [[1440,900],[820,680],[390,844],[320,640]]){
    await page.setViewportSize({width,height});
    await page.waitForFunction(w=>document.querySelector('#mc-connect-panel').matches(':modal')===(w<=760),width);
    const bounds=await button(guide,'复制接入提示词').boundingBox();
    assert(bounds&&bounds.y+bounds.height<=height&&bounds.x+bounds.width<=width+1,'visible at '+width);
    assert(await guide.locator('.mc-connect-scroll').evaluate(el=>el.clientWidth>=el.scrollWidth-1));
  }
  await page.setViewportSize({width:1280,height:800});
  await guide.getByText('展开完整提示词',{exact:true}).click();
  assert.match(await guide.innerText(),/复制时自动填入/);
  assert.equal(issued,0);
  await guide.getByText('收起完整提示词',{exact:true}).click();
  await page.evaluate(()=>window.denyCopy=true);
  await click(guide,'复制接入提示词');
  const manual=guide.getByLabel('手动复制提示词');
  await manual.waitFor();
  assert(await manual.evaluate(el=>el.selectionStart===0&&el.selectionEnd===el.value.length));
  const fallback=await manual.inputValue();
  const blocked=invitation(fallback,server);
  await page.evaluate(()=>window.denyCopy=false);
  assert(await copy(page,'再次复制同一邀请')===fallback);
  assert.equal(await manual.count(),0);
  await close();
  await open();
  assert(await copy(page,'再次复制同一邀请')===fallback);
  assert.equal(issued,1);
  await page.reload();
  await page.waitForFunction(()=>remoteId&&!busy);
  await guide.getByText(/当前页面没有保留邀请码/).waitFor();
  assert.equal(await button(guide,'再次复制同一邀请').count(),0);
  assert.equal(issued,1);
  await click(guide,'撤销邀请');
  await guide.getByText('邀请已撤销',{exact:true}).waitFor();
  await post(blocked.url,blocked.code,{request_id:randomUUID()},410);
  await click(guide,'准备新邀请');
  assert.deepEqual(await live(),original);
  assert.equal((await server.request('/runs/v1/runs')).runs.length,0);

  // Closing the panel before issuance completes must neither copy a stale
  // prompt nor abandon a usable code. The browser cleans up the unused grant.
  const delayed=Promise.withResolvers(),release=Promise.withResolvers();
  await page.route('**/console-api/runs/v1/invitations',async route=>{
    const response=await route.fetch();
    delayed.resolve(await response.json());
    await release.promise;
    await route.fulfill({response});
  },{times:1});
  await page.evaluate(()=>window.copied=null);
  await click(guide,'复制接入提示词');
  const late=await delayed.promise;
  assert.equal(late.status,'waiting');
  assert(late.id&&late.code);
  const path='/runs/v1/invitations/'+late.id;
  let interrupted=false;
  await page.route(base+'/console-api'+path,route=>{
    assert.equal(route.request().method(),'DELETE');
    interrupted=true;
    return route.fulfill({status:503,headers:{'Retry-After':'1'},contentType:'text/html',body:'Unavailable'});
  },{times:1});
  const documentStart=await page.evaluate(()=>performance.timeOrigin);
  await close();
  assert.equal(await page.evaluate(()=>performance.timeOrigin),documentStart,'closing a reloaded panel must preserve in-flight requests');
  release.resolve();
  // Assert the durable result. A keepalive fetch can outlive its initiating
  // component and a single DELETE response need not be the successful one.
  let status='waiting';
  const cleanupStarted=performance.now();
  for(let i=0;i<60&&status==='waiting';i++){
    await new Promise(resolve=>setTimeout(resolve,100));
    status=(await server.request(path)).status;
  }
  assert(interrupted,'simulate an unavailable gateway during cleanup');
  assert.equal(status,'revoked');
  assert(performance.now()-cleanupStarted>=950,'respect Retry-After on cleanup');
  await post(base+'/control/runs/v1/invitations/claim',late.code,{request_id:randomUUID()},410);
  assert.equal(await page.evaluate(()=>window.copied),null);
  console.log('Preview, fallback, pending copy reuse, revocation and stale response passed');

  await choose(orders,77,false);
  await open();
  assert.match(await guide.innerText(),/未应用.*园区双工单争用/);
  await click(guide,'已配置 MCP');
  const current=inputOf(await copy(page,'复制测试提示词'));
  assert.equal(current.scene_id,park);assert.equal(current.config.seed,42);
  await click(guide,'改用下次设置');
  await click(guide,'已配置 MCP');
  const staged=inputOf(await copy(page,'复制测试提示词'));
  assert.equal(staged.scene_id,orders);assert.equal(staged.config.seed,77);
  assert.deepEqual(staged.objective.task_ids,['verify']);
  await close();
  assert.deepEqual(await live(),original);
  await choose(orders,77);
  const {token}=await server.request('/runs/v1/integrations',server.operator,{label:'预配置 MCP'});
  const mcp=mcpClient(base+'/control/mcp/control',token,AbortSignal.timeout(300000));
  await open();
  await guide.getByText('园区双工单争用',{exact:true}).waitFor();
  await capture(page,'quick-test');
  await click(guide,'已配置 MCP');
  const text=await copy(page,'复制测试提示词');
  assert(!text.includes(token)&&!text.includes('Bearer'));
  const input=inputOf(text);
  assert.deepEqual(input,staged);
  assert.equal((await mcp('get_capabilities',{scene_id:orders})).scenes[0].id,orders);
  const run=await mcp('create_run',input);
  assert.equal((await mcp('create_run',input)).run_id,run.run_id);
  await guide.getByText('Agent 已接入 · 第 0 步',{exact:true}).waitFor();
  assert.equal(await guide.getByRole('link',{name:'查看运行'}).getAttribute('href'),'/'+new URL(run.console_url).hash);
  await guide.getByText(/持有链接的人无需登录/).waitFor();
  const mcpPass=await finish(mcp,run);
  await guide.getByText('验收通过 · 第 '+mcpPass.tick+' 步',{exact:true}).waitFor();
  await click(guide,'再测一次');
  const next=inputOf(await copy(page,'复制测试提示词'));
  assert.notEqual(next.request_id,input.request_id);
  const mcpFail=await finish(mcp,await mcp('create_run',next),true);
  await guide.getByText('验收未通过 · 第 '+mcpFail.tick+' 步',{exact:true}).waitFor();
  await click(guide,'一次性邀请');
  for(const aux of [false,true]){
    const before=await live();
    if(aux)await click(guide,'再测一次');
    const text=await copy(page,'复制接入提示词');
    const {url,code}=invitation(text,server);
    assert(text.includes(orders)&&text.includes('77')&&!text.includes(token));
    assert(!await page.evaluate(code=>JSON.stringify([location.href,sessionStorage,localStorage,document.body.textContent]).includes(code),code));
    await guide.getByText('等待 Agent 领取',{exact:true}).waitFor();
    const claim=await post(url,code,{request_id:randomUUID()});
    assert.equal(claim.run.scene_id,orders);
    assert.equal(claim.run.config.seed,77);
    assert.deepEqual(claim.run.objective.task_ids,['verify']);
    assert.equal(claim.run.tick,0);
    const call=(name,body)=>post(claim.tools_url+'box_'+name,claim.access_token,body);
    await guide.getByText('Agent 已接入 · 第 0 步',{exact:true}).waitFor();
    if(!aux){
      await guide.getByText('已领取，等待首次观察或操作').waitFor();
      await guide.getByText(/本轮剩余 .* 步 .* 次动作/).waitFor();
      await guide.getByText(/连续 10 分钟没有观察或操作/).waitFor();
      await capture(page,'quick-running');
      // A gateway can return HTML during a restart. A subsequent SSE gap
      // must reconnect at the last complete cursor, without skipping events.
      const watch=base+'/control/runs/v1/watch/'+claim.run.run_id;
      const context=page.context(),cursors=[];
      const {events}=await server.request('/runs/v1/runs/'+claim.run.run_id+'/events?after=0&limit=3');
      assert.equal(events[0].seq,1);
      let panelFailures=0;
      const breakPanel=route=>{
        panelFailures++;
        return route.fulfill({status:502,contentType:'text/html',body:'<h1>Bad Gateway</h1>'});
      };
      const breakStream=route=>{
        const after=Number(new URL(route.request().url()).searchParams.get('after'));
        cursors.push(after);
        if(cursors.length>2)return route.continue();
        const event=cursors.length===1?events[0]:{...events[0],seq:after+2};
        return route.fulfill({status:200,contentType:'text/event-stream',body:'data: '+JSON.stringify(event)+'\n\n'});
      };
      await context.route(watch,breakPanel,{times:1});
      const matchesStream=url=>url.href.startsWith(watch+'/events/stream?');
      await context.route(matchesStream,breakStream);
      const openTab=page.context().waitForEvent('page');
      await guide.getByRole('link',{name:'查看运行'}).click();
      const observer=await openTab;
      await observer.locator('.mc-source').filter({hasText:/^只读世界服务$/}).waitFor();
      assert.equal(observer.url(),claim.run.console_url);
      assert.equal(panelFailures,1);
      for(let i=0;i<150&&cursors.length<3;i++)await new Promise(resolve=>setTimeout(resolve,100));
      assert.deepEqual(cursors.slice(0,3),[0,1,1]);
      await context.unroute(matchesStream,breakStream);
      await click(observer,'Agent 接入');
      await observer.getByText(/当前是只读观察或历史画面/).waitFor();
      assert.equal(await button(observer,'复制接入提示词').count(),0);
      await observer.close();
    }
    const final=await finish(call,claim.run,aux);
    await guide.getByText((aux?'验收未通过':'验收通过')+' · 第 '+final.tick+' 步',{exact:true}).waitFor();
    if(aux)assert.match(await guide.innerText(),/备件已经耗尽/);
    else{
      await capture(page,'quick-passed');
      const openTab=page.context().waitForEvent('page');
      await guide.getByRole('link',{name:'查看回放'}).click();
      const replay=await openTab;
      await replay.waitForURL(claim.run.console_url);
      await replay.waitForFunction(()=>typeof importedArchive!=='undefined'&&!!importedArchive);
      await replay.close();
    }
    assert.deepEqual(await live(),before);
    console.log('Contention · T+'+final.tick+' · '+final.result.reason+' · independent World');
  }
  await close();
  // A non-default communication profile requires explicit opt-in, including
  // after the new World is applied. It must not be reported as a clone.
  await click(page,'运行设置');
  await settings.locator('select[name=scenario]').selectOption(park);
  await settings.getByLabel('随机种子').fill('123');
  await settings.locator('.mc-settings-advanced > summary').click();
  await settings.locator('select[name=linkProfile]').selectOption('long');
  await click(settings,'应用并重新开始');
  await page.waitForFunction(()=>state.sceneId==='industrial-park-v2'&&state.seed===123&&!busy);
  await click(settings,'关闭实验工具');await page.waitForURL(base+'/');
  await open();
  assert.match(await guide.innerText(),/不保留通信/);
  assert.doesNotMatch(await guide.innerText(),/未应用/);
  assert(await button(guide,'复制接入提示词').isDisabled());
  await guide.getByLabel('按标准模板测试').check();
  assert(await button(guide,'复制接入提示词').isEnabled());
  await close();
  await click(page,'运行设置');
  await settings.locator('.mc-settings-advanced > summary').click();
  await settings.locator('select[name=linkProfile]').selectOption('default');
  await click(settings,'关闭实验工具');await page.waitForURL(base+'/');
  await choose('lunar-sampling-v1');
  await open();
  await guide.getByText('月球基地勘察采样',{exact:true}).waitFor();
  assert(await button(guide,'复制接入提示词').isEnabled());
  assert(await button(guide,'已配置 MCP').isEnabled());
  assert(!/验收未通过|已领取/.test(await guide.innerText()));
  const lunar=invitation(await copy(page,'复制接入提示词'),server);
  const mission=await post(lunar.url,lunar.code,{request_id:randomUUID()});
  assert.equal(mission.run.scene_id,'lunar-sampling-v1');
  assert(mission.run.objective.task_ids.includes('sample'));
  assert(mission.run.agents.some(agent=>agent.role==='rover'));
  const lunarResult=await finish((name,body)=>post(mission.tools_url+'box_'+name,mission.access_token,body),mission.run);
  await guide.getByText('验收通过 · 第 '+lunarResult.tick+' 步',{exact:true}).waitFor();
  await close();

  await choose('garden-maze-v1');
  const originalMaze=await live();
  await open();
  await guide.getByText(/最多 2,000 步或 15 分钟/).waitFor();
  const garden=invitation(await copy(page,'复制接入提示词'),server);
  const start=await post(garden.url,garden.code,{request_id:randomUUID()});
  assert.equal(start.run.scene_id,maze.scene_id);
  assert.equal(start.run.objective.instruction,maze.objective.instruction);
  assert.equal(start.run.objective.task_ids.length,6);
  assert.equal(start.run.config.max_ticks,2000);
  // Lose the controller after the very first successful assignment. Exercise
  // both operator entry points, including a tab with no invitation receipt.
  const {run_id,control_epoch,world_revision}=start.run;
  const roseReceipt=await post(start.tools_url+'box_assign_task',start.access_token,{
    run_id,control_epoch,request_id:randomUUID(),expected_revision:world_revision,task_id:'rose',agent_id:'rover-1',
  });
  assert.equal(roseReceipt.decision.status,'accepted');
  assert.equal(roseReceipt.run.tick,0);
  const invitationsBefore=issued;
  await button(guide,'复制续接提示词').waitFor();
  assert.match(await guide.getByLabel('距离运行超时').innerText(),/^[0-5]:\d{2}$/);
  await capture(page,'maze-resume');
  await page.evaluate(()=>window.denyCopy=true);
  await click(guide,'复制续接提示词');
  await manual.waitFor();
  const superseded=invitation(await manual.inputValue(),server,true);
  await click(guide,'已复制，收起');
  await page.evaluate(()=>window.denyCopy=false);
  await manual.waitFor({state:'hidden'});
  const manager=await page.context().newPage();
  await manager.goto(base);
  await manager.locator('summary[aria-label="实验"]').click();
  await click(manager,'Agent 任务');
  const panel=manager.getByRole('region',{name:'Agent 任务',exact:true});
  await click(panel.getByRole('listitem').filter({hasText:run_id.slice(0,8)}),'选择运行');
  await button(panel,'复制续接提示词').waitFor();
  await button(panel,'复制续接提示词').scrollIntoViewIfNeeded();
  await capture(manager,'maze-resume-run');
  const handoff=await copy(manager,'复制续接提示词');
  const resume=invitation(handoff,server,true);
  assert(handoff.includes(run_id)&&handoff.includes('observation.active'));
  assert(!handoff.includes(start.access_token)&&!handoff.includes(garden.code));
  assert(!await manager.evaluate(code=>JSON.stringify([location.href,sessionStorage,localStorage,document.body.textContent]).includes(code),resume.code));
  await manager.close();
  await post(superseded.url,superseded.code,{request_id:randomUUID()},401);
  const continued=await post(resume.url,resume.code,{request_id:randomUUID()});
  assert.equal(continued.run.run_id,run_id);
  assert.equal(continued.run.world_revision,roseReceipt.world_revision);
  await post(start.tools_url+'box_get_run',start.access_token,{run_id},401);
  const reached=await finish((name,body)=>{
    assert(!(name==='assign_task'&&body.task_id==='rose'),'must not reassign rose');
    return post(continued.tools_url+'box_'+name,continued.access_token,body);
  },continued.run);
  assert.equal(reached.run_id,run_id);
  assert.equal(reached.config.execution_mode,'primitive');
  assert.equal(reached.conditions.filter(c=>c.done).length,6);
  const report=await server.request('/runs/v1/runs/'+run_id+'/report');
  const {unwrapArchive}=require('../../packages/world/src/replay');
  const playback=unwrapArchive(report).archive;
  assert(report.frames.some(f=>f.logPrefix));
  assert(playback.frames.every(f=>!f.logPrefix&&f.actions.every(a=>(a.updatedTick??a.submittedTick)<=f.tick)));
  const badFrame={...report.frames[1],logPrefix:{events:10001,actions:0}};
  assert.throws(()=>unwrapArchive({...report,frames:[report.frames[0],badFrame,report.frames.at(-1)]}));
  assert.equal(playback.frames[0].tick,0);
  assert.equal(playback.frames.at(-1).tick,reached.tick);
  assert.equal(playback.historyTruncated,false);
  assert(playback.frames.every(f=>f.agents[0].route.length<=1));
  assert(playback.frames.at(-1).actions.every(a=>a.type==='work_task'||a.type==='move'&&a.direction));
  assert.equal(issued,invitationsBefore);
  await guide.getByText('验收通过 · 第 '+reached.tick+' 步',{exact:true}).waitFor();
  assert.equal(await button(guide,'复制续接提示词').count(),0);
  await guide.getByRole('link',{name:'查看回放'}).waitFor();
  assert.deepEqual(await live(),originalMaze);
  await capture(page,'maze-result');
  // Switching modes must not copy or resume the six-stop invitation.
  await click(guide,'自主探索');
  const levels=guide.getByRole('group',{name:'探索难度'});
  const levelButton=name=>levels.getByRole('button',{name});
  assert.equal(await levelButton(/标准.*13×13/).getAttribute('aria-pressed'),'true');
  await guide.getByText(/最多 1,500 步或 15 分钟/).waitFor();
  await levelButton(/困难.*21×21/).click();
  await guide.getByText(/440 个可达格/).waitFor();
  await guide.getByText(/最多 3,600 步或 15 分钟/).waitFor();
  await capture(page,'maze-levels');
  await click(guide,'换个种子');
  const altSeed=Number((await guide.locator('.mc-maze-seed span').innerText()).match(/\d+/)[0]);
  assert.notEqual(altSeed,originalMaze[2]);
  await click(guide,'已配置 MCP');
  const explorationInput=inputOf(await copy(page,'复制测试提示词'));
  assert.equal(explorationInput.config.seed,altSeed);
  assert.equal(explorationInput.config.maze_mode,'explore');
  assert.equal(explorationInput.config.maze_difficulty,'hard');
  assert.equal(explorationInput.config.execution_mode,'primitive');
  await levelButton(/标准/).click();
  const regularInput=inputOf(await copy(page,'复制测试提示词'));
  assert.equal(regularInput.config.maze_difficulty,'normal');
  assert.equal(regularInput.config.seed,altSeed);
  assert.notEqual(regularInput.request_id,explorationInput.request_id);
  await levelButton(/困难/).click();
  assert.deepEqual(inputOf(await copy(page,'复制测试提示词')),explorationInput);
  await click(guide,'再测一次');
  await levelButton(/入门.*9×9/).click();
  await click(guide,'恢复原值');
  await click(guide,'一次性邀请');
  await guide.getByText(/最多 1,000 步或 15 分钟/).waitFor();
  const trialPrompt=await copy(page,'复制接入提示词');
  assert(!trialPrompt.includes('execute_task')&&trialPrompt.includes('explore'));
  const trialCode=invitation(trialPrompt,server);
  const explorationGrant=await post(trialCode.url,trialCode.code,{request_id:randomUUID()});
  assert.equal(explorationGrant.run.config.seed,originalMaze[2]);
  assert.equal(explorationGrant.run.config.maze_difficulty,'easy');
  // An invitation's link works in a separate browser context without the
  // operator cookie, from the live maze through the complete archived replay.
  const viewer=await page.context().browser().newPage({viewport:{width:1280,height:800}});
  const guestRequests=[],guestErrors=[];
  viewer.on('pageerror',error=>guestErrors.push(error.message));
  viewer.on('request',r=>guestRequests.push(r.url()));
  try{
    await viewer.goto(explorationGrant.run.console_url);
    await viewer.waitForFunction(()=>remoteObserver&&!busy);
    assert.equal(viewer.url(),explorationGrant.run.console_url);
    assert.deepEqual(await viewer.context().cookies(),[]);
    const trace=viewer.getByRole('region',{name:'探索轨迹'});
    await trace.getByText('北 · 东 · 西').waitFor();
    let parked=false;
    const bar=viewer.getByRole('slider',{name:'回放时间'});
    const feed=viewer.locator('.mc-feed');
    const {run:result}=await exploreGarden(async(name,body)=>{
      const response=await post(explorationGrant.tools_url+'box_'+name,explorationGrant.access_token,body);
      if(name==='advance'&&!parked){
        await viewer.waitForFunction(()=>frames[viewIndex].tick>0);
        await bar.press('Home');
        await viewer.waitForFunction(()=>frames[viewIndex].tick===0&&replayTimer===null);
        parked=true;
      }
      return response;
    },explorationGrant.run);
    await guide.getByLabel('迷宫探索成绩').getByText('66.9%').waitFor();
    assert.equal(result.maze_score.repeated_distance_m,120);
    assert.deepEqual(await live(),originalMaze);
    await button(feed,'查看最后一步').waitFor();
    assert.equal(await viewer.evaluate(()=>frames[viewIndex].tick),0);
    assert.doesNotMatch(await feed.innerText(),/已完成|验收通过|World 已确认|目标完成|路线效率/);
    await click(feed,'查看最后一步');
    await feed.locator('.mc-agent-success').waitFor();
    await trace.getByText('已走出北门').waitFor();
    await viewer.reload();
    await viewer.waitForFunction(()=>importedArchive&&!busy);
    assert.equal(await viewer.evaluate(()=>frames[viewIndex].tick),100);
    await trace.getByText('已走出北门').waitFor();
    assert.match(await trace.innerText(),/已行驶 726 m/);
    await feed.locator('.mc-agent-success').waitFor();
    await bar.press('Home');
    await button(feed,'查看最后一步').waitFor();
    assert.doesNotMatch(await feed.innerText(),/已完成|验收通过|World 已确认|目标完成|路线效率/);
    assert.equal(await viewer.locator('.mc-task-insight').getByText('任务完成',{exact:true}).count(),0);
    for(let i=0;i<5;i++)await bar.press('ArrowRight');
    await trace.getByText('死胡同，需原路返回').waitFor();
    assert.match(await trace.innerText(),/已行驶 30 m/);
    assert.match(await trace.innerText(),/重复 0 m/);
    assert.equal(viewer.url(),explorationGrant.run.console_url);
    assert(!guestRequests.some(url=>/\/(login|console-api|scene-api)\b/.test(url)));
    assert(guestRequests.some(url=>url.endsWith('/watch/'+explorationGrant.run.run_id+'/report')));
    assert.deepEqual(guestErrors,[]);
    await capture(viewer,'maze-dead-end');
  }finally{await viewer.close()}
  await click(guide,'六站巡游');
  await guide.getByText('验收通过 · 第 '+reached.tick+' 步',{exact:true}).waitFor();
  await close();

  // Fixed published version and candidate binding, including already running
  // trials when new claims are paused. No grading criteria enter the prompt.
  const {draft,document,release:source}=await prepare(server);
  await page.evaluate(doc=>new Promise((resolve,reject)=>{
    const open=indexedDB.open('3dbox-scene-builder');
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result,tx=db.transaction('taskScenes','readwrite');
      tx.objectStore('taskScenes').put({id:doc.id,name:doc.name,kind:'world',document:doc,updatedAt:new Date().toISOString()});
      tx.oncomplete=()=>{db.close();resolve()};
      tx.onabort=()=>reject(tx.error);
    };
  }),document);
  // A sign-in redirect must preserve both the live maze and the exact pending
  // task scene in IndexedDB, without including the project in the return URL.
  await page.context().clearCookies();
  await page.reload();
  await page.waitForFunction(()=>remoteId&&!busy);
  const beforeLogin=await live();
  await choose(document.id,51,false);
  await open();
  await click(guide,'改用下次设置');
  await guide.getByText(document.name,{exact:true}).waitFor();
  await guide.getByRole('link',{name:'登录后接入'}).click();
  assert(!page.url().includes(document.id));
  await page.getByLabel('账号').fill('admin');
  await page.getByLabel('密码').fill(password);
  await click(page,'登录');
  await page.waitForURL(base+'/#agent-connect');
  await page.waitForFunction(()=>remoteId&&!busy);
  assert.deepEqual(await live(),beforeLogin);
  await click(guide,'改用下次设置');
  await guide.getByText(document.name,{exact:true}).waitFor();
  assert.match(await guide.innerText(),/种子 51/);
  assert(await button(guide,'复制接入提示词').isEnabled());
  await close();
  await choose(document.id);
  const uploads=[];
  page.on('request',request=>{
    if(request.method()==='POST'&&request.url().startsWith(base+'/console-api/runs/v1/')&&request.postData()?.includes('scene_json')){
      uploads.push(request.postDataJSON());
    }
  });
  await open();
  await guide.getByText(/当前版本还没有发布试题/).waitFor();
  assert.equal(uploads.length,0,'opening the panel must not upload a project');
  const originalCustom=await live();
  const local=invitation(await copy(page,'复制接入提示词'),server);
  assert.equal(uploads.length,1);
  assert.deepEqual(Object.keys(uploads[0]).sort(),['physics_mode','scene_id','scene_json','seed']);
  assert(!uploads[0].scene_json.includes('3dbox-scene-document'));
  const claimed=await post(local.url,local.code,{request_id:randomUUID()});
  assert.equal(claimed.run.scene_id,document.id);
  assert.equal(claimed.run.scene_sha256.length,64);
  assert.equal(claimed.run.objective.task_ids.length,document.tasks.length);
  const customResult=await finish((name,body)=>post(claimed.tools_url+'box_'+name,claimed.access_token,body),claimed.run);
  await guide.getByText('验收通过 · 第 '+customResult.tick+' 步',{exact:true}).waitFor();
  await click(guide,'已配置 MCP');
  assert.equal(uploads.length,1);
  const customPrompt=await copy(page,'复制测试提示词');
  const customInput=inputOf(customPrompt);
  assert.equal(uploads.length,2);
  assert(!customPrompt.includes(document.name)&&!customPrompt.includes('scene_json'));
  assert.equal(customInput.scene_sha256,claimed.run.scene_sha256);
  const customCaps=JSON.parse(customPrompt.match(/box_get_capabilities\((\{.*\})\)/)[1]);
  assert.equal((await mcp('get_capabilities',customCaps)).scenes[0].scene_sha256,customInput.scene_sha256);
  const customRun=await mcp('create_run',customInput);
  assert.equal(customRun.scene_id,document.id);
  const customPass=await finish(mcp,customRun);
  await guide.getByText('验收通过 · 第 '+customPass.tick+' 步',{exact:true}).waitFor();
  assert.deepEqual(await live(),originalCustom);
  console.log('Saved scene completed through both transports before publishing a private test');
  await click(guide,'测试我的 Agent');
  const editor=page.getByRole('dialog',{name:'Agent 试题'});
  await editor.waitFor();
  await page.keyboard.press('Escape');await editor.waitFor({state:'hidden'});
  await guide.waitFor();
  await close();
  const access=claim=>server.request('/evaluations/v1/access',server.operator,{publish:true,claim,reports:false});
  await access(true);
  const {published}=await publish(server,draft);
  const owner=await register(server,'私有 MCP',{evaluation_protocol:protocol,transport:'mcp'},'v1',true);
  const assigned=await batch(server,published,[owner]);
  const route='/evaluations/v1/assignments/'+source.id;
  await server.request(route,owner.owner.token,undefined,403);
  const list=await server.request(route);
  assert.equal(list.assignments.length,1);
  await open();
  const command=await copy(page,'复制领题指令');
  assert(command.includes('box_list_evaluation_trials')&&command.includes(assigned.id)&&command.includes(owner.candidate.id));
  assert(!command.includes(owner.owner.token)&&!command.includes(draft.release_id)&&!command.includes('threshold')&&!command.includes('case_id'));
  await close();
  const more=await batch(server,published,[owner]);
  await open();
  const choice=guide.getByRole('combobox');
  await choice.waitFor();
  assert.equal(await button(guide,'复制领题指令').count(),0);
  await choice.selectOption(more.id+'/'+owner.candidate.id);
  assert((await copy(page,'复制领题指令')).includes(more.id));
  const trial=(await owner.call('list_evaluation_trials',{batch_id:more.id,candidate_id:owner.candidate.id})).trials[0];
  await owner.call('start_evaluation_trial',{trial_id:trial.id,protocol});
  await access(false);
  await click(guide,'复制领题指令');
  await guide.getByText(/领取状态已变化/).waitFor();
  assert.match(await copy(page,'复制领题指令'),/只恢复本批次进行中的轮次/);
  assert.equal((await server.request(route)).assignments.length,1);
  await close();
  const disconnected=await page.context().newPage();
  try{
    await disconnected.goto(base+'/#agent-connect');
    const dialog=disconnected.getByRole('dialog',{name:'Agent 接入'});
    await click(dialog,'打开场景设置');
    const draft=disconnected.getByRole('dialog',{name:'场景与世界设置'});
    await draft.locator('select[name=scenario]').selectOption(park);
    await click(draft,'关闭实验工具');
    await disconnected.waitForURL(base+'/');
    await click(disconnected,'Agent 接入');
    await dialog.getByLabel('按下次设置测试').waitFor();
    assert(await button(dialog,'复制接入提示词').isDisabled());
    await dialog.getByLabel('按下次设置测试').check();
    assert(await button(dialog,'复制接入提示词').isEnabled());
  }finally{await disconnected.close()}
  console.log('No silent fallback; unpublished, single, multiple and paused private assignments passed');
}
(async()=>{
  const password=randomUUID(),server=await startEvaluationServer({password,includeScene:true});
  let browser;
  try{
    browser=await chromium.launch({args:['--disable-webgl']});
    const context=await browser.newContext({viewport:{width:1280,height:800}});
    assert((await context.request.post(server.consoleBase+'/auth/login',{headers:{origin:server.consoleBase},data:{username:'admin',password}})).ok());
    await context.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{
      if(window.denyCopy)throw Error('denied');
      window.copied=text;
    }}}));
    const page=await context.newPage(),errors=[];
    context.on('page',p=>p.on('pageerror',e=>errors.push(e.message)));
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(20000);
    try{await check(page,server,password)}
    catch(e){
      const panel=page.locator('#mc-connect-panel');
      if(await panel.count())console.error((await panel.innerText()).replace(/box_(invite|resume|test)_[a-f0-9]+/g,'[redacted]').slice(0,650));
      console.error(errors);
      throw e;
    }
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();await server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
