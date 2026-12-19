'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const {startFixture} = require('../fixtures/leaderboard-server');

(async()=>{
  const server = await startFixture();
  const base = server.consoleBase;
  let browser, page;
  const captures = '.impeccable/review';
  await fs.mkdir(captures,{recursive:true});
  try {
    assert.equal((await fetch(base+'/console-api/transport-demo')).status,401);
    browser = await chromium.launch({executablePath:process.env.BOX_CHROME_EXECUTABLE||undefined,
      headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
    const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
    const login=await context.request.post(base+'/auth/login',{headers:{origin:base},
      data:{username:'admin',password:'leaderboard-test-password'}});
    assert(login.ok());
    page=await context.newPage();
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    page.setDefaultTimeout(15000);
    await page.goto(base);
    await page.locator('summary[aria-label="实验"]').click();
    await page.getByRole('button',{name:'Agent 任务',exact:true}).click();
    const demo=page.getByRole('region',{name:'运输中断入门'});
    const endpoint=base+'/console-api/transport-demo';
    const deny=route=>route.request().method()==='POST'
      ? route.fulfill({status:403,contentType:'application/json',body:'{}'}) : route.continue();
    await page.route(endpoint,deny);
    await demo.getByRole('button',{name:'运行两种策略'}).click();
    await demo.getByRole('alert').filter({hasText:'管理权限'}).waitFor();
    await page.unroute(endpoint,deny);
    const start=Date.now();
    await demo.getByRole('button',{name:'运行两种策略'}).click();
    await demo.getByRole('button',{name:'正在运行对照…'}).waitFor();
    const duplicate=await context.request.post(base+'/console-api/transport-demo',{headers:{origin:base},data:{}});
    assert.equal(duplicate.status(),202);
    const id=(await duplicate.json()).started_at;
    await demo.getByRole('button',{name:'重新运行对照'}).waitFor({timeout:120000});
    const job=await (await context.request.get(base+'/console-api/transport-demo')).json();
    assert.equal(job.started_at,id);
    assert.equal(job.status,'finished',JSON.stringify(job));
    assert.equal(job.runs.length,2);
    assert(job.runs.every(r=>r.result.success && r.archive_status==='ready'));
    assert(!JSON.stringify(job).includes('token'));
    const agents=(await server.request('/runs/v1/integrations')).integrations;
    assert.equal(agents.length,1);assert(agents[0].revoked);
    const marks=demo.getByRole('link',{name:/车辆接单/});
    assert.equal(await marks.count(),2);
    assert.equal(await demo.getByRole('alert').count(),0);
    await page.screenshot({path:captures+'/transport-demo.png'});
    const [replay]=await Promise.all([context.waitForEvent('page'),marks.last().click()]);
    const target=job.runs[1].experiment_score.reassignment;
    await replay.waitForURL(base+'/#run='+job.runs[1].run_id+'&event='+target.seq,{waitUntil:'commit'});
    await replay.waitForFunction(tick=>document.querySelector('.mc-source')?.textContent.includes('导入回放') &&
      document.querySelector('.mc-tick')?.textContent==='T+'+String(tick).padStart(4,'0'),target.tick,{timeout:45000,polling:100})
      .catch(async e=>{console.error((await replay.locator('body').innerText()).slice(0,700));throw e;});
    console.log('First comparison to event replay:', Date.now()-start, 'ms');
    await replay.close();
    await page.getByRole('button',{name:'关闭实验工具'}).click();
    await page.getByRole('button',{name:'场景编辑器',exact:true}).click();
    const editor=page.getByRole('region',{name:'场景搭建'});
    await editor.getByRole('tab',{name:'本地',exact:true}).click();
    await editor.getByRole('button',{name:'新建运输中断试题'}).click();
    const panel=editor.getByRole('region',{name:'运输中断试题'});
    const x=panel.getByLabel('仓储点 X'), publish=panel.getByRole('button',{name:'发布为固定试题'});
    await x.fill('65');
    await panel.getByLabel('仓储点 Z').fill('65');
    await publish.click();
    await panel.getByText(/路线被建筑/).waitFor();
    await panel.getByLabel('仓储点 Z').fill('102');
    await publish.click();
    await panel.getByText(/已发布版本/).waitFor();
    await page.screenshot({path:captures+'/transport-publish.png'});
    const [download]=await Promise.all([page.waitForEvent('download'),panel.getByRole('button',{name:'下载固定试题'}).click()]);
    const manifest=JSON.parse(await fs.readFile(await download.path(),'utf8'));
    assert.deepEqual(manifest.scene.resource.warehouse,[65,102]);
    if (process.env.BOX_TEST_MANIFEST) await fs.writeFile(process.env.BOX_TEST_MANIFEST,JSON.stringify(manifest));
    const link=await panel.getByRole('link',{name:/在排行榜创建批次/}).getAttribute('href');
    await x.fill('75');
    assert.equal(await panel.getByText(/已发布版本/).count(),0);
    const published=(await server.request('/leaderboard/v1/suites')).suites.find(s=>s.id===manifest.id);
    assert.equal(published.digest,manifest.digest);
    assert.deepEqual(published.config.transport_route.warehouse,[65,102]);
    await page.goto(base+link);
    await page.waitForFunction(id=>document.querySelector('[aria-label="评测套件"]')?.value===id,manifest.id);
    assert.deepEqual(errors,[]);
    console.log('Console demo, credential cleanup, event replay, route validation and fixed suite publication passed');
  } catch(e) {
    if(page) {
      await page.screenshot({path:captures+'/transport-failure.png'}).catch(()=>{});
      console.error((await page.locator('[role="alert"]:visible').allTextContents()).slice(-6));
    }
    throw e;
  } finally { await browser?.close();await server.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
