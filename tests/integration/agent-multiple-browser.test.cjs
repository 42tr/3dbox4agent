'use strict';

const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {chromium}=require(process.env.BOX_PLAYWRIGHT_MODULE||'playwright');
const {startEvaluationServer}=require('../../scripts/lib/evaluation-server');
const {mcpClient}=require('../../packages/control/src/transport-agent');

const button=(root,name)=>root.getByRole('button',{name,exact:true});
const click=(root,name)=>button(root,name).click();

async function check(page,server){
  const dialog=page.getByRole('dialog',{name:'Agent 接入'});
  const card=id=>dialog.getByRole('group',{name:'接入 '+id.slice(0,8),exact:true});
  const copy=async(root,name)=>{
    await page.evaluate(()=>window.copied=null);
    await click(root,name);
    await page.waitForFunction(()=>!!window.copied);
    return page.evaluate(()=>window.copied);
  };
  const issued=[];
  const stopRequests=[];
  page.on('request',request=>{
    if(request.url().endsWith('/commands/cancel_run'))stopRequests.push(request.url());
  });
  const issue=async()=>{
    const response=page.waitForResponse(r=>r.url().endsWith('/runs/v1/invitations')&&r.request().method()==='POST');
    const prompt=await copy(dialog,'复制接入提示词');
    const {id,code}=await (await response).json();
    assert(prompt.includes(code));
    issued.push(code);
    await card(id).getByText('等待 Agent 领取',{exact:true}).waitFor();
    return {id,code,prompt};
  };
  const claim=({code})=>server.request('/runs/v1/invitations/claim',code,{request_id:randomUUID()});
  const live=()=>page.evaluate(()=>[remoteId,state.sceneId,state.seed,state.tick]);
  const status=id=>server.request('/runs/v1/invitations/'+id);
  const run=id=>server.request('/runs/v1/runs/'+id);
  const running=(id,tick=0)=>card(id).getByText('Agent 已接入 · 第 '+tick+' 步',{exact:true}).waitFor();
  const cancelled=(id,tick=0)=>card(id).getByText('测试已取消 · 第 '+tick+' 步',{exact:true}).waitFor();
  const stop=async(id,tick=0)=>{
    await click(card(id),'结束接入');
    await click(card(id),'确认结束');
    await cancelled(id,tick);
    assert.equal(await button(card(id),'结束接入').count(),0);
    assert.equal(await button(card(id),'复制续接提示词').count(),0);
  };

  await page.goto(server.consoleBase);
  await page.waitForFunction(()=>remoteId&&!busy);
  const original=await live();
  await click(page,'Agent 接入');
  const first=await issue();
  // Preserve a single receipt from a Console version before lists existed.
  await click(dialog,'关闭接入面板');
  await page.evaluate(id=>{
    const key=Object.keys(sessionStorage).find(k=>k.startsWith('3dbox:invitation:'));
    if(!key)throw Error('missing receipt');
    sessionStorage.setItem(key,id);
  },first.id);
  await click(page,'Agent 接入');
  assert(await copy(card(first.id),'再次复制同一邀请')===first.prompt);
  await click(dialog,'新增接入');
  await click(dialog,'取消新增');
  assert.equal(await button(dialog,'复制接入提示词').count(),0);
  await click(dialog,'新增接入');
  const second=await issue();
  assert.notEqual(first.id,second.id);
  assert(first.code!==second.code);
  assert(await copy(card(first.id),'再次复制同一邀请')===first.prompt);
  await click(dialog,'关闭接入面板');
  await click(page,'Agent 接入');
  assert(await copy(card(second.id),'再次复制同一邀请')===second.prompt);
  // Hold a re-copy response until another card has already copied its code.
  const release=Promise.withResolvers();
  const firstUrl=server.consoleBase+'/console-api/runs/v1/invitations/'+first.id;
  await page.route(firstUrl,async route=>{
    const response=await route.fetch();
    await release.promise;
    await route.fulfill({response});
  });
  try{
    await Promise.all([page.waitForRequest(firstUrl),click(card(first.id),'再次复制同一邀请')]);
    assert(await copy(card(second.id),'再次复制同一邀请')===second.prompt);
  }finally{release.resolve()}
  await card(first.id).locator('button:enabled').first().waitFor();
  await page.unroute(firstUrl);
  assert(await page.evaluate(value=>window.copied===value,second.prompt),'stale response replaced the latest prompt');
  await click(dialog,'新增接入');
  const third=await issue();
  await click(card(third.id),'撤销邀请');
  await card(third.id).getByText('邀请已撤销',{exact:true}).waitFor();
  await click(card(third.id),'移除记录');
  assert.equal((await status(third.id)).status,'revoked');
  assert.equal((await status(first.id)).status,'waiting');
  assert.equal((await status(second.id)).status,'waiting');
  assert(!await page.evaluate(codes=>codes.some(code=>JSON.stringify([localStorage,sessionStorage,location.href,document.body.textContent]).includes(code)),issued));
  await page.reload();
  await page.waitForFunction(()=>remoteId&&!busy);
  await Promise.all([first,second].map(({id})=>card(id).getByText(/当前页面没有保留邀请码/).waitFor()));
  assert.equal(await button(dialog,'再次复制同一邀请').count(),0);
  assert.equal(await card(third.id).count(),0);
  const [a,b]=await Promise.all([claim(first),claim(second)]);
  await Promise.all([first,second].map(({id})=>running(id)));
  const advance=grant=>server.request('/runs/v1/invitations/tools/box_advance',grant.access_token,{
    run_id:grant.run.run_id,control_epoch:grant.run.control_epoch,expected_revision:grant.run.world_revision,
    request_id:randomUUID(),max_ticks:4
  });
  const progress=await advance(a);
  assert.equal(progress.tick,4);
  await running(first.id,4);
  await running(second.id,0);
  const watchPath=run=>{
    const {hash}=new URL(run.console_url);
    assert.match(hash,new RegExp('^#run='+run.run_id+'&watch=[a-f0-9]{64}$'));
    return '/'+hash;
  };
  for(const [id,grant] of [[first.id,a],[second.id,b]]){
    assert.equal(await card(id).getByRole('link',{name:'查看运行'}).getAttribute('href'),watchPath(grant.run));
    await button(card(id),'复制续接提示词').waitFor();
  }
  const capture=async name=>{
    if(process.env.BOX_AGENT_SCREENSHOTS)await dialog.screenshot({path:process.env.BOX_AGENT_SCREENSHOTS+'/'+name+'.png'});
  };
  await capture('parallel');
  await page.setViewportSize({width:320,height:640});
  await page.waitForFunction(()=>document.querySelector('#mc-connect-panel').matches(':modal'));
  await click(card(first.id),'结束接入');
  assert(await dialog.locator('.mc-connect-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert(await button(card(first.id),'保留运行').evaluate(el=>el===document.activeElement));
  assert(await button(card(first.id),'确认结束').evaluate(el=>{
    const view=el.closest('.mc-connect-scroll').getBoundingClientRect(),rect=el.getBoundingClientRect();
    return rect.top>=view.top&&rect.bottom<=view.bottom;
  }),'confirmation was hidden below the mobile panel');
  await capture('parallel-mobile');
  await click(card(first.id),'保留运行');
  assert.equal(stopRequests.length,0);
  await stop(first.id,4);
  assert.deepEqual(stopRequests,[server.consoleBase+'/console-api/runs/v1/runs/'+a.run.run_id+'/commands/cancel_run']);
  assert.equal((await run(a.run.run_id)).status,'cancelled');
  assert.equal((await run(b.run.run_id)).status,'running');
  assert.equal((await advance(b)).tick,4);
  await server.request('/runs/v1/invitations/tools/box_advance',a.access_token,{run_id:a.run.run_id},403);
  assert.equal(await card(first.id).getByRole('link',{name:'查看回放'}).getAttribute('href'),watchPath(a.run));
  assert((await copy(card(second.id),'复制续接提示词')).includes(b.run.run_id));
  // The second run can still be controlled, including after another tab pauses it.
  await server.request('/runs/v1/runs/'+b.run.run_id+'/commands/pause_run',server.operator,
    {control_epoch:b.run.control_epoch,request_id:randomUUID()});
  await card(second.id).getByText('测试已暂停 · 第 4 步',{exact:true}).waitFor();
  await stop(second.id,4);
  assert.deepEqual(await live(),original);
  console.log('Parallel invitations, independent revocation, refresh, confirmation, pause, stop and replay passed');

  await page.setViewportSize({width:1280,height:800});
  await click(dialog,'已配置 MCP');
  const input=async()=>JSON.parse((await copy(dialog,'复制测试提示词')).split('\n').find(line=>line.startsWith('{"request_id"')));
  const alpha=await input();
  await click(dialog,'新增接入');
  const beta=await input();
  assert.notEqual(alpha.request_id,beta.request_id);
  const {token}=await server.request('/runs/v1/integrations',server.operator,{label:'并行测试'});
  const mcp=mcpClient(server.consoleBase+'/control/mcp/control',token,AbortSignal.timeout(60000));
  const one=await mcp('create_run',alpha),two=await mcp('create_run',beta);
  await Promise.all([alpha,beta].map(({request_id})=>running(request_id)));
  for(const [id,run] of [[alpha.request_id,one],[beta.request_id,two]]){
    assert.equal(await card(id).getByRole('link',{name:'查看运行'}).getAttribute('href'),watchPath(run));
  }
  // An inconclusive response must leave the other card usable and a retry
  // must have exactly the same identity and target.
  const attempts=[];
  await page.route('**/runs/'+two.run_id+'/commands/cancel_run',route=>{
    attempts.push(route.request().postDataJSON());
    return attempts.length===1?route.fulfill({status:502,json:{code:'outcome_unknown'}}):route.continue();
  });
  await click(card(beta.request_id),'结束接入');
  await click(card(beta.request_id),'确认结束');
  await card(beta.request_id).getByRole('alert').waitFor();
  assert.equal((await run(two.run_id)).status,'running');
  assert(await button(card(alpha.request_id),'结束接入').isEnabled());
  await click(card(beta.request_id),'确认结束');
  await cancelled(beta.request_id);
  assert.equal(attempts.length,2);
  assert.deepEqual(attempts[0],attempts[1]);
  assert.equal((await run(two.run_id)).status,'cancelled');
  assert.equal((await run(one.run_id)).status,'running');
  assert.equal((await mcp('get_run',{run_id:one.run_id})).status,'running');
  await click(dialog,'一次性邀请');
  await cancelled(second.id,4);
  await click(dialog,'已配置 MCP');
  await cancelled(beta.request_id);
  await stop(alpha.request_id);
  assert.deepEqual(await live(),original);
  console.log('Independent requests with the same MCP identity, switching transports and stopping one run passed');

  // A reused prompt can match two owners, even after one of them finishes.
  // Neither run may be inferred from an ambiguous request ID.
  const other=await server.request('/runs/v1/integrations',server.operator,{label:'另一身份'});
  const active=await server.request('/runs/v1/tools/box_create_run',other.token,alpha);
  await page.reload();
  await page.waitForFunction(()=>remoteId&&!busy);
  await click(dialog,'已配置 MCP');
  await card(alpha.request_id).getByText(/无法唯一确定本次运行/).waitFor();
  assert.equal(await button(card(alpha.request_id),'结束接入').count(),0);
  assert.equal(await card(alpha.request_id).getByRole('link',{name:/查看运行|查看回放/}).count(),0);
  assert.equal((await run(active.run_id)).status,'running');
  await cancelled(beta.request_id);
  console.log('An ambiguous MCP request never selects a target for cancellation');
}

(async()=>{
  const password=randomUUID(),server=await startEvaluationServer({password});
  let browser;
  try{
    browser=await chromium.launch({args:['--disable-webgl']});
    const page=await browser.newPage({viewport:{width:1280,height:800}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(15000);
    assert((await page.request.post(server.consoleBase+'/auth/login',{headers:{origin:server.consoleBase},data:{username:'admin',password}})).ok());
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}}));
    await check(page,server);
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();await server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
