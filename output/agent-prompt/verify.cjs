'use strict';
// Only the reference policy is automated. No LLM or user installation is used.
// The test consumes the actual copied text without touching the OS clipboard.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {driveRun,mcpClient}=require('../../packages/control/src/transport-agent');
const {withLab,gateway,tasks}=require('./lab.cjs');

async function prepare(page,url){
  page.setDefaultTimeout(15000);
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
    if(window.denyCopy)throw Error('denied');
    window.copied=text;
  }}}));
  await page.goto(url);
}
async function copy(page){
  await page.evaluate(()=>window.copied=null);
  await page.click('#copy');
  await page.waitForFunction(()=>!!window.copied);
  return page.evaluate(()=>window.copied);
}
async function post(url,token,body,expected=200){
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(35000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await res.json();
  assert.equal(res.status,expected,data.code||'unexpected response');
  return data;
}
async function finish(call,run,aux=false){
  const duel=run.scene_id===tasks.get('orders').scene_id;
  const result=await driveRun(call,run,tasks=>duel?
    tasks.filter(t=>['inspect','confirm'].includes(t.id)||t.id.endsWith('-aux')===aux):tasks);
  const final=await call('get_run',{run_id:result.run_id});
  assert.equal(final.archive_status,'ready');
  assert.equal(final.result.success,!aux);
  assert.equal(final.result.reason,aux?'spare_part_exhausted':'objective_satisfied');
  console.log('  '+final.scene_id+' · T+'+final.tick+' · '+final.result.reason+' · archive ready');
  return final;
}
function invitation(text,api){
  const url=text.match(/^POST (\S+)$/m)?.[1];
  const code=text.match(/^Authorization: Bearer (\S+)$/m)?.[1];
  assert.equal(url,api.base+'/control/runs/v1/invitations/claim');
  assert(code&&code.length===43&&!text.includes('DEMO-')&&!text.includes('示例'));
  return {url,code};
}
async function checkStatic(page,server){
  assert.equal(await page.evaluate(()=>typeof window.testLab),'undefined');
  for(const [width,height] of [[1440,900],[820,700],[390,844],[320,640]]){
    await page.setViewportSize({width,height});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const bounds=await page.locator('#copy').boundingBox();
    assert(bounds&&bounds.y+bounds.height<=height,'Copy action must be visible');
  }
  await page.keyboard.press('Escape');
  assert(await page.isHidden('#guide'));
  await page.click('#entry');
  await page.click('#guest');
  assert.match(await page.innerText('#copy'),/登录/);
  await page.click('#guest');
  const preview=await copy(page);
  assert.match(preview,/example\.invalid/);
  assert.match(preview,/DEMO-/);
  await page.click('#expire');
  assert.match(await page.innerText('#statusName'),/已过期/);
  await page.click('#retry');
  await page.click('#advance');await page.click('#failure');
  assert.match(await page.innerText('#statusName'),/未通过/);
  await page.click('#reset');
  await page.selectOption('#scene','yard');
  assert(await page.isHidden('#copy'));
  await page.click('#route');
  const assignment=await copy(page);
  assert.match(assignment,/box_list_evaluation_trials[\s\S]*box_start_evaluation_trial/);
  assert.match(assignment,/不要调用 box_create_run/);
  const demo=await server.request('/runs/v1/integrations',server.operator,{label:'受限演示',transport_demo:true});
  const limited=mcpClient(server.consoleBase+'/control/mcp/control',demo.token,AbortSignal.timeout(15000));
  for(const [scene,id] of [['lunar','lunar-sampling-v1'],['shore','shore-surface-v1']]){
    await page.selectOption('#scene',scene);
    assert(await page.isHidden('#copy'));
    await assert.rejects(limited('get_capabilities',{scene_id:id}),{code:'scene_not_supported'});
  }
  console.log('Responsive layout, guest, unsupported scenes, private assignment and simulated failures OK');
  const {token}=await server.request('/runs/v1/integrations',server.operator,{label:'预配置验证'});
  const mcp=mcpClient(server.consoleBase+'/control/mcp/control',token,AbortSignal.timeout(150000));
  for(const [key,task] of tasks){
    await page.selectOption('#scene',key);
    await page.click('#mcp');
    const value=await copy(page);
    assert(!value.includes(token)&&!value.includes('Bearer')&&!value.includes('DEMO-'));
    const input=JSON.parse(value.split('\n').find(s=>s.startsWith('{"request_id"')));
    assert.equal(input.scene_id,task.scene_id);
    assert.deepEqual(input.objective,task.objective);
    assert.equal(input.config.seed,42);
    assert.equal(await copy(page),value);
    const caps=await mcp('get_capabilities',{scene_id:input.scene_id});
    assert.deepEqual(caps.scenes.map(s=>s.id),[task.scene_id]);
    const run=await mcp('create_run',input);
    assert.equal((await mcp('create_run',input)).run_id,run.run_id);
    await finish(mcp,run);
    await page.click('#mcpAgain');
    const other=await copy(page);
    assert(!other.includes(input.request_id));
    if(key==='orders'){
      const aux=await mcp('create_run',JSON.parse(other.split('\n').find(s=>s.startsWith('{"request_id"'))));
      await finish(mcp,aux,true);
    }
  }
  await page.evaluate(()=>window.denyCopy=true);
  await page.click('#copy');
  assert(await page.locator('#fallback').evaluate(f=>f.value.length>100&&f.selectionEnd===f.value.length&&f.selectionStart===0));
}
async function checkLive({page,api,pageUrl,context,server}){
  await prepare(page,pageUrl);
  assert.equal(await page.locator('#scene option').count(),2);
  assert.throws(()=>api.issue('lunar'),{code:'unsupported_scene'});
  await page.evaluate(()=>window.denyCopy=true);
  await page.click('#copy');
  await page.locator('#fallback').waitFor();
  const blocked=invitation(await page.locator('#fallback').inputValue(),api);
  await page.evaluate(()=>window.denyCopy=false);
  await page.selectOption('#scene','park');
  assert(await page.isHidden('#fallback'));
  assert(!await page.evaluate(()=>document.querySelector('#fallback').value));
  await page.selectOption('#scene','orders');
  assert(invitation(await copy(page),api).code===blocked.code);
  await page.click('#retry');
  await page.getByText('邀请已撤销',{exact:true}).waitFor();
  await post(blocked.url,blocked.code,{request_id:randomUUID()},410);
  await page.click('#retry');
  let t=Date.now();
  const timed=await gateway(server,()=>t);
  try{
    const expired=timed.issue('orders');
    assert.equal(expired.until-t,600000);
    t=expired.until;
    await post(expired.url,expired.code,{request_id:randomUUID()},410);
  }finally{await timed.close()}
  assert.equal((await server.request('/runs/v1/runs')).runs.length,0);
  console.log('Expired and revoked invitations rejected before creating a world');
  let previousId;
  for(const [key,task,aux] of [...tasks,['orders',tasks.get('orders'),true]]){
    await page.selectOption('#scene',key);
    if(aux)await page.click('#retry');
    const text=await copy(page);
    assert(!text.includes(server.operator));
    const {url,code}=invitation(text,api);
    assert(await copy(page)===text,'Recopy must not rotate a pending invitation');
    assert(!await page.evaluate(code=>JSON.stringify([localStorage,sessionStorage,location.href,document.body.textContent]).includes(code),code));
    const id={request_id:randomUUID()};
    await post(url,code,{...id,scene_id:'lunar-sampling-v1'},400);
    const [claim,retry]=await Promise.all([post(url,code,id),post(url,code,id)]);
    assert.equal(claim.run.run_id,retry.run.run_id);
    assert(claim.access_token===retry.access_token&&claim.access_token!==code);
    await post(url,code,{request_id:randomUUID()},409);
    assert.equal(claim.run.scene_id,task.scene_id);
    assert.deepEqual(claim.run.objective.type,task.objective.type);
    assert.equal(claim.run.console_url,server.consoleBase+'/#run='+claim.run.run_id);
    assert.equal(claim.tools_url,api.base+'/control/runs/v1/tools/');
    assert.deepEqual(claim.tools.find(t=>t.name==='box_submit_action').inputSchema.properties.action.oneOf
      .flatMap(a=>a.properties.type.enum),['execute_task']);
    const call=(name,args,status)=>post(claim.tools_url+'box_'+name,claim.access_token,args,status);
    await call('create_run',{run_id:claim.run.run_id},403);
    await call('get_run',{run_id:previousId||randomUUID()},403);
    await call('submit_action',{run_id:claim.run.run_id,action:{type:'move'}},403);
    await post(claim.tools_url+'box_get_run',code,{run_id:claim.run.run_id},401);
    previousId=claim.run.run_id;
    await page.locator('#observe').waitFor();
    if(key==='park'){
      const next=context.waitForEvent('page');
      await page.click('#observe');
      const observer=await next;
      await observer.locator('.mc-source').filter({hasText:/^只读世界服务$/}).waitFor({timeout:25000});
      assert.equal(observer.url(),claim.run.console_url);
      await observer.close();
    }
    const final=await finish(call,claim.run,aux);
    await page.getByText((aux?'验收未通过':'验收通过')+' · 第 '+final.tick+' 步',{exact:true}).waitFor();
    if(aux)assert.match(await page.innerText('#statusBody'),/耗尽/);
    if(key==='orders'&&!aux){
      const next=context.waitForEvent('page');
      await page.click('#observe');
      const replay=await next;
      await replay.waitForURL(claim.run.console_url);
      await replay.waitForFunction(()=>typeof importedArchive!=='undefined'&&!!importedArchive,null,{timeout:25000});
      await replay.close();
    }
    await call('advance',{run_id:claim.run.run_id},403);
    await post(url,code,id,410);
  }
  assert.equal((await server.request('/runs/v1/runs')).runs.length,3);
  console.log('One claim per invitation, scoped HTTP tools, observer and terminal state OK');
}
withLab(async lab=>{
  const errors=[];
  const staticPage=await lab.context.newPage();
  for(const p of [staticPage,lab.page])p.on('pageerror',e=>errors.push(e.message));
  await checkLive(lab);
  await prepare(staticPage,lab.pageUrl);
  await checkStatic(staticPage,lab.server);
  assert.deepEqual(errors,[]);
  console.log('All prompt checks passed.');
}).catch(e=>{console.error(e);process.exitCode=1});
