'use strict';
const assert=require('node:assert/strict');
const {mkdirSync}=require('node:fs');
const {readFile}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require(process.env.BOX_PLAYWRIGHT_MODULE||'playwright');
const {startFixture}=require('../fixtures/leaderboard-server');
const {mcpClient}=require('../../scripts/run-transport-experiment');
const {runWorker,referenceAdapter}=require('../../scripts/leaderboard-worker');
const {compareBoard,markdown}=require('../../packages/control/src/evaluation-report');
const delayed=require('../../examples/evaluation/delayed');

async function checkRegression({fixture,call,baseline,candidate,page,screenshots}){
  const batch=await fixture.request('/leaderboard/v1/batches',fixture.operator,{
    request_id:'browser-delay',name:'延迟派车回归',candidate_ids:[baseline.id,candidate.id],
    suite_id:'transport-interruption-v1',repetitions:1,
  });
  for(const [id,adapter] of [[baseline.id,referenceAdapter],[candidate.id,delayed]]){
    const result=await runWorker({call,adapter,candidateId:id,batchId:batch.id,log:()=>{}});
    assert.equal(result.executed,1);
  }
  const board=await fixture.request('/leaderboard/v1/batches/'+batch.id);
  const ref=compareBoard(board,baseline.id,candidate.id,fixture.consoleBase+'/');
  assert.equal(ref.cases[0].deltas.reassignment_delay,7);
  await page.goto(fixture.consoleBase+'/#leaderboard');
  await page.getByLabel('评测批次',{exact:true}).selectOption(batch.id);
  for(const c of [baseline,candidate])await page.getByRole('checkbox',{name:new RegExp('对比 .*'+c.model_version)}).check();
  await page.getByRole('button',{name:'按相同种子对比'}).click();
  const diff=page.getByRole('region',{name:'运输中断差异'});
  await diff.getByText(/退化 1 对/).waitFor();
  assert.match(await diff.innerText(),/reference-v1.*→.*reference-v2/);
  assert.match(await diff.innerText(),/0 → 7（\+7）/);
  assert.match(await diff.innerText(),/149 → 156（\+7）/);
  await diff.screenshot({path:path.join(screenshots,'transport-regression.png')});
  for(const ext of ['JSON','Markdown']){
    const [download]=await Promise.all([page.waitForEvent('download'),diff.getByRole('button',{name:'导出 '+ext}).click()]);
    const output=await readFile(await download.path(),'utf8');
    if(ext==='JSON')assert.deepEqual(JSON.parse(output),JSON.parse(JSON.stringify(ref)));
    else assert.equal(output,markdown(ref));
  }
  const [event]=await Promise.all([page.context().waitForEvent('page'),diff.getByRole('link',{name:'派车 T+57'}).click()]);
  try{
    await event.waitForFunction(()=>document.querySelector('.mc-source')?.textContent.includes('导入回放') &&
      document.querySelector('.mc-tick')?.textContent==='T+0057',null,{polling:150,timeout:60000});
    assert.equal(event.url(),ref.cases[0].candidate.replay.reassignment.href);
  }finally{await event.close()}
  await diff.getByRole('button',{name:'互换基线'}).click();
  await diff.getByText(/退化 0 对/).waitFor();
  assert.match(await diff.innerText(),/reference-v2.*→.*reference-v1/);
  assert.match(await diff.innerText(),/7 → 0（-7）/);
  assert.match(await diff.innerText(),/156 → 149（-7）/);
}

(async()=>{
  const fixture=await startFixture();let browser,page;
  const screenshots=path.resolve(__dirname,'../../.impeccable/review');mkdirSync(screenshots,{recursive:true});
  try{
    const enrollment=await fixture.request('/runs/v1/integrations',fixture.operator,{label:'浏览器评测 Agent'});
    browser=await chromium.launch({executablePath:process.env.BOX_CHROME_EXECUTABLE||undefined,headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
    const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
    const login=await context.request.post(fixture.consoleBase+'/auth/login',{headers:{origin:fixture.consoleBase},data:{username:'admin',password:'leaderboard-test-password'}});assert(login.ok());
    page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.goto(fixture.consoleBase+'/#leaderboard');
    const panel=page.getByRole('region',{name:'排行榜',exact:true});await panel.waitFor();
    await panel.getByRole('heading',{name:'让组合在同一套任务上比较'}).waitFor();
    await page.screenshot({path:path.join(screenshots,'leaderboard-empty.png'),fullPage:true});
    for(const version of ['reference-v1','reference-v2']){
      await panel.getByRole('button',{name:'登记组合',exact:true}).click();
      await panel.getByLabel('Agent 接入凭据',{exact:true}).selectOption(enrollment.integration.id);
      await panel.getByLabel('Agent 名称',{exact:true}).fill('园区调度 Agent');
      await panel.getByLabel('Agent 版本',{exact:true}).fill('planner-v1');
      await panel.getByLabel('模型提供方',{exact:true}).fill('builtin');
      await panel.getByLabel('模型名称',{exact:true}).fill('none');
      await panel.getByLabel('模型版本',{exact:true}).fill(version);
      await panel.getByRole('button',{name:'保存组合',exact:true}).click();
      await panel.getByText('组合已登记，版本和执行配置已固定。',{exact:true}).waitFor();
    }
    const candidates=(await fixture.request('/leaderboard/v1/candidates')).candidates;
    await panel.getByLabel('评测套件',{exact:true}).selectOption('transport-interruption-v1');
    await panel.getByRole('button',{name:'新建评测',exact:true}).click();
    await panel.getByLabel('批次名称',{exact:true}).fill('运输中断 · 组合执行对比');
    await panel.locator('.lb-participants input').nth(1).waitFor();
    assert.equal(await panel.locator('.lb-participants input:checked').count(),2);
    await panel.getByRole('button',{name:'创建批次',exact:true}).click();
    await panel.getByText('评测进行中，暂不排名',{exact:true}).waitFor();
    const call=mcpClient(fixture.controlBase+'/mcp/control',enrollment.token);
    const cancelled=candidates.find(c=>c.model_version==='reference-v2'),winner=candidates.find(c=>c.model_version==='reference-v1');
    const work=await call('list_evaluation_trials',{candidate_id:cancelled.id});
    const run=await call('start_evaluation_trial',{trial_id:work.trials[0].id});
    await call('cancel_run',{run_id:run.run_id,control_epoch:run.control_epoch,request_id:'browser-cancel'});
    await runWorker({call,candidateId:winner.id,adapter:referenceAdapter,reference:true,log:()=>{}});
    await panel.getByText('评测已完成',{exact:true}).waitFor({timeout:20000});
    const scored=await fixture.request('/leaderboard/v1/batches/'+await panel.getByLabel('评测批次',{exact:true}).inputValue());
    assert.deepEqual(await panel.locator('.lb-total-score strong').allTextContents(),scored.entries.map(e=>e.score.total.toFixed(2)));
    await panel.locator('.lb-scoring summary').click();
    assert.equal(await panel.locator('.lb-formula tbody tr').count(),5);
    assert(await panel.getByText(scored.scoring_policy.formula,{exact:true}).isVisible());
    assert(await panel.getByText('15 × S × max(0, 1 − t / T)',{exact:true}).isVisible());
    await page.screenshot({path:path.join(screenshots,'leaderboard-formula.png'),fullPage:true});
    await panel.locator('.lb-scoring summary').click();
    await page.screenshot({path:path.join(screenshots,'desktop.png'),fullPage:true});
    const checkboxes=panel.locator('.lb-ranking tbody input[type=checkbox]');await checkboxes.nth(0).check();await checkboxes.nth(1).check();
    await panel.getByRole('button',{name:'按相同种子对比',exact:true}).click();
    await panel.getByRole('region',{name:'逐次运行对比',exact:true}).waitFor();
    assert.equal(await panel.getByRole('region',{name:'逐次运行对比',exact:true}).getByRole('link',{name:/打开回放|查看运行/}).count(),2);
    const diff=panel.getByRole('region',{name:'运输中断差异'});
    await diff.getByText(/不完整 1 对/).waitFor();
    const exportComparison=async()=>{
      const [download]=await Promise.all([page.waitForEvent('download'),diff.getByRole('button',{name:'导出 JSON'}).click()]);
      return JSON.parse(await readFile(await download.path(),'utf8'));
    };
    const original=await exportComparison();
    assert.equal(original.baseline.id,winner.id);
    assert.equal(original.cases[0].deltas.reassignment_delay,null);
    assert(original.cases[0].baseline.replay.reassignment.href.includes('&event='));
    await diff.getByRole('button',{name:'互换基线'}).click();
    assert.equal((await exportComparison()).baseline.id,cancelled.id);
    await diff.scrollIntoViewIfNeeded();
    await page.screenshot({path:path.join(screenshots,'transport-comparison.png')});
    await panel.getByRole('tab',{name:'Agent × 模型矩阵',exact:true}).click();
    await panel.locator('.lb-matrix-cell').first().waitFor();
    assert.equal(await panel.locator('.lb-matrix tbody tr').count(),1,'same Agent settings form one matrix row');
    assert.equal(await panel.locator('.lb-matrix-cell').count(),2);
    await page.locator('.mc-leaderboard-tools').evaluate(element=>element.scrollTop=0);
    await page.screenshot({path:path.join(screenshots,'leaderboard-matrix.png'),fullPage:true});
    await panel.locator('.lb-matrix-cell').first().click();
    await panel.getByRole('region',{name:'组合详情',exact:true}).waitFor();
    await panel.getByRole('region',{name:'组合详情',exact:true}).getByText('固定执行配置与评测指纹',{exact:true}).click();
    assert(await panel.getByRole('region',{name:'组合详情',exact:true}).locator('pre').isVisible());
    await panel.getByRole('tab',{name:'组合榜',exact:true}).click();
    await panel.getByLabel('Agent',{exact:true}).selectOption('园区调度 Agent · planner-v1');
    await panel.getByLabel('排序',{exact:true}).selectOption('completion_ticks');
    await panel.getByRole('tab',{name:'评测批次',exact:true}).focus();await page.keyboard.press('ArrowRight');
    assert.equal(await panel.getByRole('tab',{name:'组合榜',exact:true}).getAttribute('aria-selected'),'true');
    await page.setViewportSize({width:390,height:844});
    assert.equal(await panel.getByLabel('Agent',{exact:true}).isVisible(),false);
    await panel.getByRole('button',{name:'筛选与排序',exact:true}).click();
    assert.equal(await panel.getByLabel('Agent',{exact:true}).isVisible(),true);
    await panel.getByRole('button',{name:'筛选与排序',exact:true}).click();
    await page.locator('.mc-leaderboard-tools').evaluate(element=>element.scrollTop=0);
    await page.screenshot({path:path.join(screenshots,'mobile.png')});
    const widths=await panel.evaluate(element=>{const host=element.closest('.mc-leaderboard-tools');return {width:element.getBoundingClientRect().width,screen:innerWidth,scroll:host.scrollWidth,client:host.clientWidth}});
    assert(widths.width<=widths.screen,JSON.stringify(widths));assert(widths.scroll<=widths.client,JSON.stringify(widths));
    await panel.locator('.lb-ranking').scrollIntoViewIfNeeded();
    await page.screenshot({path:path.join(screenshots,'leaderboard-mobile-table.png')});
    await page.setViewportSize({width:1440,height:1000});
    await panel.getByRole('button',{name:'查看详情',exact:true}).first().click();
    const replay=panel.getByRole('region',{name:'组合详情',exact:true}).getByRole('link',{name:'打开回放',exact:false}).first();
    await replay.click();
    await page.waitForFunction(()=>location.hash.startsWith('#run=')&&Number(document.getElementById('timeline')?.max)>0,null,{timeout:30000});
    assert.equal(await panel.isVisible(),false,'opening run evidence closes the leaderboard');
    assert.deepEqual(errors,[]);
    const visitor=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
    try{
      const publicPage=await visitor.newPage(),privateReads=[],visitorErrors=[];
      publicPage.on('request',request=>{if(request.url().includes('/console-api/'))privateReads.push(request.url())});
      publicPage.on('pageerror',error=>visitorErrors.push(error.message));
      await publicPage.goto(fixture.consoleBase+'/#leaderboard');
      const publicPanel=publicPage.getByRole('region',{name:'排行榜',exact:true});
      await publicPanel.getByText('评测已完成',{exact:true}).waitFor();
      assert(!publicPage.url().includes('/login'));
      assert.equal(await publicPanel.getByLabel('评测套件',{exact:true}).inputValue(),'transport-interruption-v1','opens the latest suite with results');
      assert.equal(await publicPanel.locator('.lb-ranking tbody tr').count(),2);
      assert.equal(await publicPanel.getByRole('button',{name:'登记组合',exact:true}).count(),0);
      assert.equal(await publicPanel.getByRole('button',{name:'新建评测',exact:true}).count(),0);
      assert(await publicPanel.getByRole('link',{name:'登录管理',exact:true}).isVisible());
      assert.deepEqual(await publicPanel.locator('.lb-total-score strong').allTextContents(),scored.entries.map(e=>e.score.total.toFixed(2)));
      const publicChecks=publicPanel.locator('.lb-ranking tbody input[type=checkbox]');
      await publicChecks.nth(0).check();await publicChecks.nth(1).check();
      await publicPanel.getByRole('button',{name:'按相同种子对比',exact:true}).click();
      const comparison=publicPanel.getByRole('region',{name:'逐次运行对比',exact:true});await comparison.waitFor();
      assert.equal(await comparison.getByRole('link',{name:'登录查看回放',exact:false}).count(),2);
      await publicPanel.getByRole('tab',{name:'Agent × 模型矩阵',exact:true}).click();
      assert.equal(await publicPanel.locator('.lb-matrix-cell').count(),2);
      assert.equal(await publicPanel.locator('.lb-matrix tbody tr').count(),1);
      await publicPanel.locator('.lb-matrix-cell').first().click();
      const publicDetail=publicPanel.getByRole('region',{name:'组合详情',exact:true});await publicDetail.waitFor();
      assert.equal(await publicDetail.locator('.lb-score-breakdown tbody td').count(),6);
      await publicDetail.getByText('固定执行配置与评测指纹',{exact:true}).click();
      const json=await publicDetail.locator('pre').textContent();assert(!json.includes('integration_id'));assert(!json.includes('settings'));
      await publicPanel.getByRole('tab',{name:'组合榜',exact:true}).click();
      await publicPage.locator('.mc-leaderboard-tools').evaluate(element=>element.scrollTop=0);
      await publicPage.screenshot({path:path.join(screenshots,'leaderboard-public-desktop.png'),fullPage:true});
      await publicPage.setViewportSize({width:390,height:844});
      await publicPage.screenshot({path:path.join(screenshots,'leaderboard-public-mobile.png')});
      assert.deepEqual(privateReads,[],'anonymous leaderboard never requests admin routes');
      await publicPanel.getByRole('link',{name:'登录管理',exact:true}).click();await publicPage.waitForURL('**/login?**');
      assert.equal(new URL(publicPage.url()).searchParams.get('returnTo'),'/#leaderboard');
      await publicPage.getByLabel('账号',{exact:true}).fill('admin');
      await publicPage.getByLabel('密码',{exact:true}).fill('leaderboard-test-password');
      await publicPage.getByRole('button',{name:'登录',exact:true}).click();await publicPage.waitForURL('**/#leaderboard');
      await publicPage.getByRole('region',{name:'排行榜',exact:true}).getByRole('button',{name:'新建评测',exact:true}).waitFor();
      const adminPanel=publicPage.getByRole('region',{name:'排行榜',exact:true});
      await adminPanel.getByRole('button',{name:'查看详情',exact:true}).first().click();
      await adminPanel.getByRole('region',{name:'组合详情',exact:true}).getByText('固定执行配置与评测指纹',{exact:true}).click();
      await publicPage.waitForFunction(()=>document.querySelector('.lb-detail pre')?.textContent?.includes('\"settings\"'));
      assert.deepEqual(visitorErrors,[]);
      await fixture.request('/leaderboard/v1/trials/'+work.trials[0].id+'/execution-report',fixture.operator,{run_id:run.run_id,outcome:'unsupported_protocol',evidence_sha256:'b'.repeat(64)});
      await publicPanel.getByRole('button',{name:'刷新排行榜',exact:true}).click();
      await publicPanel.locator('.lb-ranking').getByText(/协议不兼容/).waitFor();
      assert.equal(await publicPanel.locator('.lb-ranking .lb-rank').last().textContent(),'—');
    }finally{await visitor.close()}
    await page.close();
    page=await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    await checkRegression({fixture,call,baseline:winner,candidate:cancelled,page,screenshots});
    assert.deepEqual(errors,[]);
    console.log('leaderboard browser: empty state, registration, batch creation, live results, comparison, matrix, keyboard navigation, mobile layout and replay passed');
  }catch(error){if(page)await page.screenshot({path:path.join(screenshots,'leaderboard-failure.png'),fullPage:true}).catch(()=>{});throw error;}
  finally{if(browser)await browser.close();await fixture.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
