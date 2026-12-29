'use strict';
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {mcpClient, driveRun} = require('../../scripts/run-transport-experiment');

(async()=>{
  const password = randomUUID();
  const server = await startEvaluationServer({password});
  const base = server.consoleBase;
  let browser;
  try {
    browser = await chromium.launch({args:['--disable-webgl']});
    const page = await browser.newPage({viewport:{width:1280,height:800}});
    page.setDefaultTimeout(15000);
    const errors = [], privateRequests = [];
    page.on('pageerror', e=>errors.push(e.message));
    page.on('request', r=>{
      if (r.url().startsWith(base+'/console-api/runs/')) privateRequests.push(r.url());
    });
    // Do not put any test credentials on the system clipboard.
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
        if (window.denyCopy) throw Error('denied');
        window.copied = text;
      }}});
    });
    const button = name=>page.getByRole('button',{name,exact:true});
    const copy = async (scope,name)=>{
      await page.evaluate(()=>window.copied=null);
      await scope.getByRole('button',{name,exact:true}).click();
      await page.waitForFunction(()=>!!window.copied);
      return page.evaluate(()=>window.copied);
    };
    const guide = page.getByRole('dialog',{name:'Agent 接入'}).getByRole('region',{name:'Agent 接入指南'});
    const entry = button('Agent 接入');
    const stage = page.locator('.mc-stage');
    const inspector = page.locator('.mc-devices');
    await page.goto(base);
    await button('开始运行').waitFor();
    assert.equal(await page.locator('.mc-connect-hint').count(),0);
    await button('搜索设备').click();
    const filter = page.getByLabel('筛选设备');
    await filter.fill('无人机');
    for (const [width,height] of [[1280,800],[820,680],[600,360],[390,844],[320,640]]) {
      await page.setViewportSize({width,height});
      const desktop = width>760;
      const location = desktop ? '.mc-header-actions > .mc-connect-nav + .mc-header-account' : '.mc-navigation > .mc-connect-nav:last-child';
      await page.locator(location).waitFor();
      assert.equal(await entry.count(),1);
      const bounds = await entry.boundingBox();
      assert(bounds && bounds.x>=0 && bounds.x+bounds.width<=width && bounds.y+bounds.height<=height,'entry is visible at '+width);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'header fits at '+width);
      const before = await stage.boundingBox();
      await entry.click();
      await guide.waitFor();
      assert.equal(page.url(),base+'/#agent-connect');
      assert.equal(await entry.getAttribute('aria-expanded'),'true');
      assert.equal(await guide.evaluate(el=>el.closest('dialog').matches(':modal')),!desktop);
      assert(await guide.locator('ol').evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.clientHeight>0));
      assert.deepEqual(await stage.boundingBox(),before);
      assert(!await inspector.isVisible());
      const panel = await guide.boundingBox();
      assert(panel && Math.abs(panel.x+panel.width-width)<1 && panel.y+panel.height<=height+1);
      if (desktop) {
        assert(panel.x>=before.x+before.width);
        await entry.click();
      } else {
        assert.deepEqual(panel,{x:0,y:0,width,height});
        await button('关闭接入面板').click();
      }
      await page.waitForURL(base+'/');
      await guide.waitFor({state:'hidden'});
      assert.equal(await filter.inputValue(),'无人机');
    }
    await page.setViewportSize({width:1280,height:800});
    await page.locator('.mc-header-actions .mc-connect-nav').click();
    await guide.waitFor();
    assert.match(await guide.innerText(),/获取接入令牌[\s\S]*配置 MCP[\s\S]*发送任务/);
    await button('已有令牌，跳过').click();
    assert(!await guide.getByRole('link',{name:'登录后签发'}).isVisible());
    assert(await button('Streamable HTTP').evaluate(el=>document.activeElement===el));
    await button('展开').click();
    const endpoint = await copy(guide,'复制 MCP 地址');
    assert.equal(endpoint,base+'/control/mcp/control');
    assert.equal(await copy(guide,'复制请求头'),'Authorization: Bearer <接入令牌>');
    const config = JSON.parse(await copy(guide,'复制配置模板')).mcpServers['3dbox'];
    assert.deepEqual(config,{type:'http',url:endpoint,headers:{Authorization:'Bearer <接入令牌>'}});
    assert.match(await copy(guide,'复制示例任务'),/box_get_capabilities.*industrial-park-v2/);
    await button('stdio').click();
    assert.match(await copy(guide,'复制命令'),/cargo build .*--bin threebox-mcp-stdio/);
    const stdio = JSON.parse(await copy(guide,'复制配置模板')).mcpServers['3dbox'];
    assert.equal(stdio.env.BOX_CONTROL_URL,base+'/control');
    assert.equal(stdio.env.BOX_CONTROL_TOKEN,'<接入令牌>');
    await button('Streamable HTTP').click();
    await page.evaluate(()=>window.denyCopy=true);
    await button('复制配置模板').click();
    await guide.getByText('请手动复制').waitFor();
    assert.deepEqual(JSON.parse(await guide.locator('pre').textContent()).mcpServers['3dbox'],config);
    assert.deepEqual(privateRequests,[]);
    await page.goBack();
    await guide.waitFor({state:'hidden'});
    assert(await entry.evaluate(el=>document.activeElement===el));
    await page.setViewportSize({width:390,height:844});
    await page.locator('.mc-navigation > .mc-connect-nav').click();
    await page.keyboard.press('Escape');
    await page.waitForURL(base+'/');
    await guide.waitFor({state:'hidden'});
    await button('Agent 接入').click();
    await guide.getByRole('link',{name:'登录后签发'}).click();
    await page.getByLabel('账号').fill('admin');
    await page.getByLabel('密码').fill(password);
    await button('登录').click();
    await page.waitForURL(base+'/#agent-connect');
    await guide.getByLabel('Agent 名称').fill('园'.repeat(34));
    await guide.getByText(/名称不能超过/).waitFor();
    assert(await button('签发令牌').isDisabled());
    await page.setViewportSize({width:1280,height:800});
    await guide.getByLabel('Agent 名称').fill('园区接入测试');
    await button('签发令牌').click();
    const token = await copy(guide,'复制令牌');
    assert(token && token!==server.operator);
    const tokenField = guide.getByLabel('接入令牌',{exact:true});
    assert.equal(await tokenField.getAttribute('type'),'password');
    await page.evaluate(()=>window.denyCopy=true);
    await button('复制令牌').click();
    await guide.getByText('请先显示令牌再复制').waitFor();
    assert.equal(await tokenField.getAttribute('type'),'password');
    await button('显示令牌').click();
    await button('复制令牌').click();
    await guide.getByText('请手动复制').waitFor();
    assert(await tokenField.evaluate(el=>el.type==='text' && el.selectionStart===0 && el.selectionEnd===el.value.length));
    await button('隐藏令牌').click();
    await page.evaluate(()=>window.denyCopy=false);
    assert(!page.url().includes(token));
    assert(!(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).includes(token));
    assert.deepEqual(JSON.parse(await copy(guide,'复制配置模板')).mcpServers['3dbox'],config);
    assert(!(await copy(guide,'复制示例任务')).includes(token));

    // Exercise the actual Console proxy with the credential and endpoint supplied by the UI.
    const call = mcpClient(config.url,token,AbortSignal.timeout(60000));
    const caps = await call('get_capabilities',{});
    assert(caps.scenes.some(scene=>scene.id==='industrial-park-v2'));
    const run = await call('create_run',{request_id:randomUUID(),scene_id:'industrial-park-v2',
      objective:{type:'scene_completed',instruction:'接入测试 · 园区维修'}});
    const result = await driveRun(call,run,tasks=>tasks);
    assert.equal(result.result.success,true);
    await button('查看 Agent 任务').click();
    await page.getByText('接入测试 · 园区维修',{exact:true}).waitFor();
    assert.equal(await button('Agent 接入配置').count(),0);
    await page.keyboard.press('Escape');
    await page.waitForURL(base+'/');
    await entry.click();
    await guide.waitFor();
    assert.equal(await guide.getByLabel('接入令牌',{exact:true}).count(),0);
    await guide.getByText(/管理已签发的凭据/).click();
    page.once('dialog',dialog=>dialog.accept());
    await button('撤销接入').click();
    await guide.getByText('已撤销',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await guide.waitFor({state:'hidden'});
    await page.waitForURL(base+'/');

    // A registration stays mounted while the same guide issues a missing credential.
    await page.locator('summary[aria-label="实验"]').click();
    await button('排行榜').click();
    const pending = Promise.withResolvers();
    await page.route('**/console-api/runs/v1/integrations',route=>pending.resolve(route),{times:1});
    await button('登记组合').click();
    const form = page.locator('form.lb-form');
    const credential = form.getByLabel('Agent 接入凭据',{exact:true});
    const draft = form.getByLabel('Agent 名称',{exact:true});
    const settings = form.locator('textarea');
    await draft.fill('待登记的 Agent');
    await settings.fill('{"context":1024}');
    assert.equal(await credential.locator('option:checked').innerText(),'正在加载凭据…');
    assert.equal(await button('签发新凭据').count(),0);
    await (await pending.promise).fulfill({status:503,json:{}});
    await page.getByText(/无法读取 Agent 接入凭据/).waitFor();
    assert.equal(await button('签发新凭据').count(),0);
    await button('重新加载').click();
    await button('签发新凭据').waitFor();
    assert(await credential.isDisabled());
    await button('签发新凭据').click();
    await guide.waitFor();
    assert.equal(page.url(),base+'/#leaderboard');
    assert(await guide.evaluate(el=>el.closest('dialog').matches(':modal')));
    assert(await guide.getByLabel('Agent 名称').evaluate(el=>document.activeElement===el));
    await page.keyboard.press('Escape');
    await guide.waitFor({state:'hidden'});
    assert.equal(await draft.inputValue(),'待登记的 Agent');
    await page.setViewportSize({width:390,height:844});
    await button('签发新凭据').click();
    assert.deepEqual(await guide.boundingBox(),{x:0,y:0,width:390,height:844});
    await guide.getByLabel('Agent 名称').fill('新凭据');
    await button('签发令牌').click();
    await button('已保存').click();
    await guide.waitFor({state:'hidden'});
    assert.equal(await draft.inputValue(),'待登记的 Agent');
    assert.equal(await settings.inputValue(),'{"context":1024}');
    assert.match(await credential.locator('option:checked').innerText(),/^新凭据 · /);
    assert.equal(await button('签发新凭据').count(),0);
    assert.equal(await page.locator('input[aria-label="接入令牌"]').count(),0);
    for (const [field,value] of [['Agent 版本','v1'],['模型提供方','local'],['模型名称','test'],['模型版本','v1']]) {
      await form.getByLabel(field,{exact:true}).fill(value);
    }
    await button('保存组合').click();
    await page.getByText('组合已登记，版本和执行配置已固定。',{exact:true}).waitFor();
    await button('登记组合').click();
    await credential.locator('option:checked').filter({hasText:/^新凭据 · /}).waitFor({state:'attached'});
    assert.equal(await button('签发新凭据').count(),0);
    await page.keyboard.press('Escape');
    await page.waitForURL(base+'/');
    await page.setViewportSize({width:600,height:360});
    await page.goto(base);
    await button('开始运行').waitFor();
    assert((await page.locator('.mc-header').boundingBox()).height<=46);
    await button('开始运行').click();
    await entry.click();
    await guide.waitFor();
    assert.deepEqual(errors,[]);
    console.log('Agent setup: responsive entry, inspector state, templates, sign-in, MCP execution, revocation and leaderboard registration passed.');
  } finally {
    await browser?.close();
    await server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1});
