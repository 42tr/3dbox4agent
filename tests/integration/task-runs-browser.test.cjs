'use strict';

// Browser smoke test. Install Chromium with `npx playwright install chromium`.
const {chromium} = require(process.env.BOX_PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {createServer, createConsoleServer} = require('../service-fixtures');
const {runMaintenanceContention} = require('../../scripts/compare-maintenance-orders');
const {runTransportExperiment,mcpClient} = require('../../scripts/run-transport-experiment');
const {locateEvent} = require('../../packages/world/src/replay');
const {hashPassword} = require('../../packages/console/server/console-auth');

const root = path.resolve(__dirname, '../..');
const target = process.env.CARGO_TARGET_DIR || path.join(root, 'packages/control-server/target');
const operator = 'browser-test-operator';
const deviceCamera = id => `.mc-device-content canvas[data-device-camera="${id}"]`;
const cameraSelector = deviceCamera('drone-1');

async function dragCamera(page, camera) {
  const {x, y, width, height} = await camera.boundingBox();
  await page.mouse.move(x + width / 3, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width * 2 / 3, y + height / 3, {steps: 5});
  await page.mouse.up();
}

async function waitForCenteredAgent(page, agentId, name) {
  await page.waitForFunction(id => {
    const marker = document.querySelector('.mc-stage-agent');
    if (marker?.dataset.stageAgent !== id || getComputedStyle(marker).visibility !== 'visible') return false;
    const agent = marker.getBoundingClientRect();
    const map = document.querySelector('#map3d').getBoundingClientRect();
    return Math.abs(agent.left - map.left - map.width / 2) < 35 &&
      Math.abs(agent.top - map.top - map.height / 2) < 95;
  }, agentId);
  assert.equal(await page.locator('.mc-stage-agent').textContent(), name);
}

async function openDeviceList(page) {
  await page.getByRole('button', {name: /^展开全部 \d+ 台设备$/}).click();
  const list = page.getByRole('list', {name: '设备列表', exact: true});
  await list.waitFor();
  return list;
}

async function selectDeviceView(page, name) {
  const button = page.getByRole('group', {name: '设备详情视图'}).getByRole('button', {name, exact: true});
  await button.click();
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
}

async function verifyCompletedReplay(page) {
  const replay = page.getByRole('button', {name: '从头回放', exact: true});
  const results = page.getByRole('button', {name: '查看结果', exact: true});
  const pause = page.getByRole('button', {name: '暂停回放', exact: true});
  const timeline = page.getByRole('slider', {name: '回放时间'});
  await replay.waitFor({timeout: 45000});
  const finalFrame = Number(await timeline.inputValue());
  assert(finalFrame > 2);
  const summary = page.getByRole('region', {name:'任务概览'});
  await summary.locator('.mc-result-counts').waitFor();
  assert(await summary.locator('progress').evaluate(el => el.value === el.max));
  await page.getByRole('button', {name:'查看事件回放', exact:true}).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看事件回放');
  await page.getByRole('region', {name:'事件与快照回放'}).waitFor();
  const previous = page.getByRole('button', {name:'上一个快照',exact:true});
  assert(await previous.evaluate(el => {
    const box = el.getBoundingClientRect();
    const minimum = matchMedia('(max-width: 760px)').matches ? 44 : 32;
    return box.top >= 0 && box.bottom <= innerHeight && box.height >= minimum;
  }));
  await previous.click();
  assert.equal(await summary.locator('.mc-result-counts').count(),0);
  await results.click();
  assert.equal(Number(await timeline.inputValue()), finalFrame);
  if (page.viewportSize().width <= 760) {
    await page.getByRole('button',{name:'设备',exact:true}).click();
  }
  await openDeviceList(page);
  await page.getByRole('button', {name:'收起设备列表'}).click();
  await replay.click();
  await pause.click();
  const pausedFrame = Number(await timeline.inputValue());
  assert(pausedFrame < finalFrame, 'replay starts before the finished frame');
  await page.waitForTimeout(350);
  assert.equal(Number(await timeline.inputValue()), pausedFrame);

  await timeline.fill(String(finalFrame - 1));
  await page.getByRole('button', {name:'播放回放',exact:true}).click();
  await page.waitForFunction(() => {
    const slider = document.getElementById('timeline');
    return slider.value === slider.max;
  });
  assert(await replay.isEnabled(), 'replay remains available after playback ends');

  await replay.click();
  await pause.waitFor();
  await results.click();
  await replay.waitFor();
  assert.equal(Number(await timeline.inputValue()), finalFrame);
}

async function verifyIdleViewport(page) {
  await page.evaluate(()=>{
    const probe = window.idleDrawProbe = {count:0,last:0};
    for (const name of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced']) {
      const original = WebGL2RenderingContext.prototype[name];
      WebGL2RenderingContext.prototype[name] = function(...args) {
        if (this.canvas.id==='map3d') {
          probe.count++;
          probe.last=performance.now();
        }
        return original.apply(this,args);
      };
    }
  });
  await page.locator('#map3d').hover();
  await page.mouse.wheel(0,-180);
  await page.waitForFunction(()=>window.idleDrawProbe.count>0 &&
    performance.now()-window.idleDrawProbe.last>1000,null,{timeout:15000});
  const quietCount = await page.evaluate(()=>window.idleDrawProbe.count);
  await page.mouse.wheel(0,180);
  await page.waitForFunction(count=>window.idleDrawProbe.count>count,quietCount,{timeout:5000});
}

async function verifyRunnerEquipmentForm(context, url, base) {
  const page = await context.newPage();
  let worker;
  try {
    await page.goto(url+'/#runner');
    const registry = base + '/runners/v1/runners';
    const issued = await context.request.post(registry, {
      headers: {Authorization:'Bearer '+operator}, data:{label:'工单测试 Runner'},
    });
    assert.equal(issued.status(),201);
    const {runnerId,runnerToken} = await issued.json();
    const register = () => context.request.post(registry+'/'+runnerId+'/register', {
      headers: {Authorization:'Bearer '+runnerToken}, data:{protocolVersion:1,capabilities:{
        scenes:['industrial-park-v2','lunar-base-v1'],equipmentCommandScenes:['industrial-park-v2'],
        physics:['kinematic'],faults:['none'],strategies:['planner'],maxCoordinators:1,concurrency:1,
      }},
    });
    assert((await register()).ok());
    await page.reload();
    const panel = page.getByRole('region',{name:'Runner 实验',exact:true});
    const mode = panel.getByRole('combobox',{name:/设备执行方式/});
    const scene = panel.getByRole('combobox',{name:/场景/});
    await mode.selectOption('equipment');
    await scene.selectOption('lunar-base-v1');
    assert.equal(await mode.count(),0);
    await scene.selectOption('industrial-park-v2');
    assert.equal(await mode.inputValue(),'task');
    await mode.selectOption('equipment');
    // This fixture has no worker refreshing its presence until after the form checks.
    assert((await register()).ok());
    const [response] = await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/runners/v1/runs') && r.request().method()==='POST'),
      panel.getByRole('button',{name:'启动实验'}).click(),
    ]);
    assert.equal(response.status(),202);
    assert.equal((await response.json()).config.equipmentCommands,true);
    await panel.getByRole('button',{name:'停止',exact:true}).click();
    await panel.getByText('已停止',{exact:true}).waitFor();
    worker = spawn(process.env.BOX_BACKEND_BIN || path.join(root,'packages/backend/target/debug/threebox-backend'),['runner'],{cwd:root,stdio:'ignore',
      env:{...process.env,BOX_CONTROL_URL:base,BOX_RUNNER_ID:runnerId,BOX_RUNNER_TOKEN:runnerToken,
        BOX_RUNNER_TOKEN_FILE:'',BOX_RUNNER_PORT:'0'}});
    await scene.selectOption('industrial-park-contention-v1');
    await mode.selectOption('equipment');
    await panel.getByLabel(/时间上限/).fill('90');
    await panel.getByRole('button',{name:'启动实验'}).click();
    const restock = panel.getByRole('button',{name:'补货续跑',exact:true});
    await restock.waitFor({timeout:105000});
    const [queued] = await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/restock') && r.request().method()==='POST'),
      restock.click(),
    ]);
    assert.equal(queued.status(),202);
    const {restockFromRunId,runId} = await queued.json();
    const row = panel.getByRole('listitem').filter({hasText:'从 '+restockFromRunId.slice(0,8)+' 补货续跑'});
    await row.getByText('已完成',{exact:true}).waitFor({timeout:105000});
    const comparison = row.locator('details').filter({has:page.getByText('补货前后对照',{exact:true})});
    const toggle = comparison.locator('summary');
    const route = '**/runs/'+runId+'/restock-comparison';
    let requests = 0;
    await page.route(route, async intercepted => {
      requests++;
      if (requests === 1) return intercepted.fulfill({status:503,contentType:'application/json',
        body:JSON.stringify({error:'runner_storage_failed'})});
      await intercepted.continue();
    });
    await toggle.focus();
    await toggle.press('Enter');
    await comparison.getByRole('alert').waitFor();
    const [loaded] = await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/restock-comparison') && r.ok()),
      comparison.getByRole('button',{name:'重试'}).click(),
    ]);
    const summary = await loaded.json();
    const target = summary.orders.find(order=>order.id===summary.replenishment.orderId);
    const targetTable = comparison.getByRole('table',{name:new RegExp(target.id)});
    await targetTable.getByRole('cell',{name:/等待备件 · 消耗 0 件/}).waitFor();
    await targetTable.getByRole('cell',{name:/已验收 · 消耗 1 件/}).waitFor();
    await targetTable.getByText('T+'+target.after.verification.tick+' · '+target.after.verification.agentName+' 独立复核').waitFor();
    await comparison.getByText(summary.replenishment.batchId,{exact:true}).waitFor();
    await comparison.getByText('验收证据一致 · 命令回执一致').waitFor();
    if (process.env.BOX_RESTOCK_SCREENSHOT) await comparison.screenshot({path:process.env.BOX_RESTOCK_SCREENSHOT});
    const desktop = page.viewportSize();
    await page.setViewportSize({width:390,height:844});
    const box = await comparison.boundingBox();
    assert(box.x>=0 && box.x+box.width<=391, JSON.stringify(box));
    assert(await comparison.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if (process.env.BOX_RESTOCK_SCREENSHOT) await comparison.screenshot({path:process.env.BOX_RESTOCK_SCREENSHOT.replace(/\.png$/,'-mobile.png')});
    await toggle.press('Space');
    await targetTable.waitFor({state:'hidden'});
    await toggle.press('Enter');
    await targetTable.waitFor();
    assert.equal(requests,2);
    await page.setViewportSize(desktop);
    async function reopenComparison() {
      await panel.waitFor({state:'hidden'});
      await page.locator('summary[aria-label="实验"]').click();
      await page.getByRole('button',{name:'Runner 实验',exact:true}).click();
      await toggle.waitFor();
      if (!await comparison.evaluate(el=>el.open)) await toggle.click();
    }
    async function verifyJump(button, id, seq, popup=false) {
      await button.focus();
      const [opened, archived] = await Promise.all([
        popup ? context.waitForEvent('page') : page,
        context.waitForEvent('response',r=>r.url().endsWith('/runs/'+id+'/report') && r.ok()),
        button.press('Enter'),
      ]);
      assert.equal(archived.frame().page(),opened);
      if (popup) assert(await opened.evaluate(()=>window.opener===null));
      const {frames} = await archived.json();
      const events = frames.at(-1).events;
      const eventIndex = events.findIndex(event=>event.seq===seq);
      const index = locateEvent(frames,eventIndex).index;
      await opened.waitForFunction(({index,eventIndex,tick})=>
        document.querySelector('.mc-source')?.textContent.includes('导入回放') &&
        Number(document.querySelector('#timeline')?.value)===index &&
        document.querySelector('#replayeventselect')?.value===String(eventIndex) &&
        document.querySelector('.mc-tick')?.textContent==='T+'+String(tick).padStart(4,'0'),
        {index,eventIndex,tick:events[eventIndex].tick},{timeout:45000});
      return opened;
    }
    const original = summary.orders.find(order=>order.id!==target.id);
    const originalTable = comparison.getByRole('table',{name:new RegExp(original.id)});
    const jump = {name:'查看复核快照',exact:true};
    await originalTable.getByText('沿用缺件时的复核').waitFor();
    assert.equal(await originalTable.getByRole('button',jump).count(),1);
    await verifyJump(originalTable.getByRole('button',jump),restockFromRunId,original.before.verification.seq);
    await reopenComparison();
    await verifyJump(targetTable.getByRole('button',jump),runId,target.after.verification.seq);
    await reopenComparison();
    await row.getByRole('button',{name:'打开回放'}).click();
    await page.locator('.mc-source').filter({hasText:'导入回放'}).waitFor();
    await page.locator('summary[aria-label="记录视图"]').click();
    await page.getByRole('button',{name:'任务链',exact:true}).click();
    const timeline = page.getByRole('slider',{name:'回放时间'});
    await timeline.fill(await timeline.getAttribute('max'));
    await page.locator('.mc-maintenance-record summary').filter({hasText:'主设备维修工单 · 已验收'}).waitFor();
    await page.locator('.mc-maintenance-record summary').filter({hasText:'辅助设备维修工单 · 已验收'}).waitFor();
    await page.getByRole('button',{name:'运行设置',exact:true}).click();
    const settings = page.getByRole('dialog',{name:'场景与世界设置'});
    await settings.getByRole('button',{name:'连接世界服务',exact:true}).click();
    await page.getByRole('button',{name:'确认切换',exact:true}).click();
    await page.locator('.mc-source').filter({hasText:/^世界服务$/}).waitFor();
    assert.equal(await page.evaluate(()=>remoteObserver), false);
    await settings.getByRole('button',{name:'关闭实验工具'}).click();
    const liveSession = await page.evaluate(()=>remoteId);
    assert(liveSession);
    await reopenComparison();
    const shortageSeq = summary.replenishment.stockoutSeq;
    const evidence = comparison.getByRole('link',{name:'缺件事件 #'+shortageSeq+'（新标签页）'});
    // Close one tab while its own archive request is still in flight.
    const reportRoute = '**/runs/'+restockFromRunId+'/report';
    const hold = () => {};
    await context.route(reportRoute,hold,{times:1});
    const [loadingTab, pendingReport] = await Promise.all([
      context.waitForEvent('page'),
      context.waitForEvent('request',req=>req.url().endsWith('/runs/'+restockFromRunId+'/report')),
      evidence.click(),
    ]);
    assert.equal(pendingReport.frame().page(),loadingTab);
    await loadingTab.close();
    await context.unroute(reportRoute,hold);
    await page.bringToFront();
    const evidencePage = await verifyJump(evidence,restockFromRunId,shortageSeq,true);
    await evidencePage.close();
    await page.bringToFront();
    await evidence.waitFor();
    assert.equal(await page.evaluate(()=>remoteId),liveSession);
    await page.getByRole('button',{name:'关闭实验工具'}).click();
    await page.locator('.mc-source').filter({hasText:/^世界服务$/}).waitFor();
    await page.locator('summary[aria-label="运行选项"]').click();
    await page.getByRole('button',{name:'断开连接',exact:true}).click();
    await page.locator('.mc-source').filter({hasText:/^世界服务未连接$/}).waitFor();
    assert.equal(await page.evaluate(()=>remoteId),null);
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const closed = once(worker,'close');
      worker.kill();
      await closed;
    }
    await page.close();
  }
}

async function verifyTransportResults(resultsPage,url,base,token,api) {
  const client = mcpClient(base+'/mcp/control', token);
  const baseline = await runTransportExperiment(client, 'nearest');
  const candidate = await runTransportExperiment(client, 'external');
  const context = resultsPage.context();
  await resultsPage.setViewportSize({width:1440,height:1000});
  await resultsPage.goto(url+'/#run='+candidate.run_id);
  const results = resultsPage.locator('.mc-feed').getByRole('region',{name:'运输中断评测'});
  await results.getByRole('rowheader',{name:'内置最近设备策略'}).waitFor();
  await results.getByRole('rowheader',{name:'外部 Agent'}).waitFor();
  for (const [row, role, label, mark] of [
    [baseline,'内置最近设备策略','车辆退出',baseline.experiment_score.fault],
    [candidate,'外部 Agent','车辆接单',candidate.experiment_score.reassignment],
  ]) {
    const opened = context.waitForEvent('page');
    await results.getByRole('link',{name:role+' '+label+' T+'+mark.tick+'（新标签页）'}).click();
    const linked = await opened;
    const expected = url+'/#run='+row.run_id+'&event='+mark.seq;
    await linked.waitForURL(expected,{waitUntil:'commit'});
    const {frames} = await api('/runs/'+row.run_id+'/report',operator);
    const index = locateEvent(frames,frames.at(-1).events.findIndex(e=>e.seq===mark.seq)).index;
    await linked.waitForFunction(({tick,index}) =>
      document.querySelector('.mc-source')?.textContent.includes('导入回放') &&
      Number(document.querySelector('#timeline')?.value) === index &&
      document.querySelector('.mc-tick')?.textContent === 'T+'+String(tick).padStart(4,'0'),
    {tick:mark.tick,index}, {timeout:45000,polling:100});
    await linked.close();
  }
  await resultsPage.setViewportSize({width:390,height:844});
  assert(await results.evaluate(el=>el.scrollWidth<=el.clientWidth));
  if(process.env.BOX_TRANSPORT_SCREENSHOT)await results.screenshot({path:process.env.BOX_TRANSPORT_SCREENSHOT});
  await resultsPage.locator('summary[aria-label="记录视图"]').click();
  await resultsPage.getByRole('button',{name:'任务链',exact:true}).click();
  const order=resultsPage.locator('.mc-maintenance-record');
  const timeline=resultsPage.getByRole('slider',{name:'回放时间'});
  await timeline.fill(await timeline.getAttribute('max'));
  await order.getByText('主设备维修工单 · 已验收').click();
  await order.getByText('备件交接 · 运输车 2').waitFor();
  await order.getByText('独立复核通过 · 无人机 4').waitFor();
  const test=candidate.maintenance_order.evidence.find(e=>e.stage==='self_test');
  const testLink=order.getByRole('button',{name:'定位自检通过 T+'+test.tick});
  assert(await testLink.evaluate(el=>el.offsetHeight>=(matchMedia('(pointer: coarse)').matches?44:28)));
  await testLink.click();
  await order.getByText('主设备维修工单 · 待独立复核').waitFor();
  assert.equal(await order.getByText('独立复核通过 · 无人机 4').count(),0);
  assert(await order.evaluate(el=>el.scrollWidth<=el.clientWidth));
  if(process.env.BOX_MAINTENANCE_SCREENSHOT)await order.screenshot({path:process.env.BOX_MAINTENANCE_SCREENSHOT});
}

async function verifyContentionResults(page,url,base,token) {
  const run=await runMaintenanceContention(mcpClient(base+'/mcp/control',token),'aux');
  await page.goto(url+'/#run='+run.run_id);
  await page.locator('.mc-feed').getByText('优先恢复主设备，并独立复核',{exact:true}).first().waitFor();
  await page.locator('.mc-feed').getByText('验收：备件已耗尽，目标工单未全部完成').waitFor();
  await page.locator('summary[aria-label="记录视图"]').click();
  await page.getByRole('button',{name:'任务链',exact:true}).click();
  const section=page.getByRole('region',{name:'两张工单的备件分配'});
  await section.waitFor();
  const timeline=page.getByRole('slider',{name:'回放时间'});
  await timeline.fill(await timeline.getAttribute('max'));
  await section.getByText('共享备件 · 可分配 0 件 · 已消耗 1 件').waitFor();
  await section.locator('summary').filter({hasText:'主设备维修工单 · 等待备件'}).click();
  await section.locator('summary').filter({hasText:'辅助设备维修工单 · 已验收'}).click();
  assert(await section.evaluate(el=>el.scrollWidth<=el.clientWidth));
  if(process.env.BOX_CONTENTION_SCREENSHOT)await section.screenshot({path:process.env.BOX_CONTENTION_SCREENSHOT});
  const installed=run.maintenance_contention.orders[1].evidence.find(e=>e.stage==='installed');
  await section.getByRole('button',{name:'定位安装备件 T+'+installed.tick}).click();
  await section.locator('summary').filter({hasText:'辅助设备维修工单 · 待独立复核'}).waitFor();
}

(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'box-task-browser-'));
  const world = createServer({catalogPath: path.join(dir, 'catalog.sqlite3'),
    journalDir: path.join(dir, 'journal'), replayJournal: true});
  await once(world.listen(0, '127.0.0.1'), 'listening');
  const worldUrl = 'http://127.0.0.1:' + world.address().port;
  let control, controlExit, browser, consoleServer;
  try {
    const native = process.env.BOX_BACKEND_BIN;
    control = spawn(native || path.join(target, 'debug/threebox-control-server'), native ? ['control'] : [], {
      cwd: root,
      env: {...process.env, WORLD_URL: worldUrl, CONTROL_BIND: '127.0.0.1:0',
        BOX_CONTROL_DATA_DIR: dir, BOX_RUNNER_DATA_DIR: dir,
        BOX_RUNNER_OPERATOR_TOKEN: operator, RUST_LOG: 'info'},
      stdio: native ? ['ignore', 'inherit', 'pipe'] : ['ignore', 'pipe', 'inherit'],
    });
    controlExit = once(control, 'close');
    const lines = createInterface({input: native ? control.stderr : control.stdout});
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Control startup timed out')), 15000);
      control.once('close', () => {clearTimeout(timer); reject(Error('Control exited'));});
      lines.on('line', line => {
        const match = /address=(127\.0\.0\.1:\d+)/.exec(line);
        if (match) {clearTimeout(timer); resolve('http://' + match[1]);}
      });
    });
    consoleServer = createConsoleServer({controlUrl: base, worldUrl, auth: {
      username:'admin',passwordHash:await hashPassword('browser-test-password'),operatorToken:operator,
      dataDir:path.join(dir,'console'),secure:false,
    }});
    await once(consoleServer.listen(0, '127.0.0.1'), 'listening');
    const url = 'http://127.0.0.1:' + consoleServer.address().port;
    async function api(route, token, body) {
      const response = await fetch(base + '/runs/v1' + route, {
        method: body ? 'POST' : 'GET',
        headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      const value = await response.json();
      assert(response.ok, JSON.stringify(value));
      return value;
    }
    const {token} = await api('/integrations', operator, {label: '园区运维 Agent'});
    let rpcId = 0;
    async function mcpTool(name, args, error) {
      const protocol = '2026-07-28';
      const id = ++rpcId;
      const response = await fetch(base + '/mcp/control', {
        method: 'POST',
        headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', 'mcp-protocol-version': protocol,
          'mcp-method': 'tools/call', 'mcp-name': name},
        body: JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {
          name, arguments: args, _meta: {'io.modelcontextprotocol/protocolVersion': protocol,
            'io.modelcontextprotocol/clientInfo': {name: 'observer-browser-test', version: '1'},
            'io.modelcontextprotocol/clientCapabilities': {}},
        }}),
        signal: AbortSignal.timeout(20000),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const message = response.headers.get('content-type').includes('text/event-stream')
        ? body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(message => message.id === id)
        : JSON.parse(body);
      assert(message?.result, body);
      const result = message.result;
      if (error) {
        assert.equal(result.isError, true, body);
        assert.equal(result.structuredContent.code, error);
      } else {
        assert(!result.isError, body);
      }
      return result.structuredContent;
    }
    const run = await api('/tools/box_create_run', token, {
      request_id: 'browser-demo', scene_id: 'industrial-park-v2',
      objective: {type: 'scene_completed', instruction: '完成园区巡检、备件运输、维修和复核'},
      config: {speed: 1},
    });
    const observationLink = new URL(run.console_url);
    const observationPath = '/#run=' + run.run_id;
    const watch = new URLSearchParams(observationLink.hash.slice(1)).get('watch');
    assert.match(watch,/^[a-f0-9]{64}$/);
    assert.equal(observationLink.pathname + observationLink.search + observationLink.hash, observationPath+'&watch='+watch);
    const guestUrl = new URL(observationLink.hash,url).href;
    const observationUrl = new URL(observationPath, url).href;
    const args = {run_id: run.run_id, control_epoch: run.control_epoch};
    const note = '先由无人机巡检北侧设备区，再安排备件运输和维修，最后复核设备状态。';
    await api('/tools/box_record_note', token, {...args, request_id: 'plan', kind: 'plan', text: note});

    browser = await chromium.launch({
      executablePath: process.env.BOX_CHROME_EXECUTABLE || undefined,
      headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    });
    const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
    const page = await context.newPage();
    const errors = [];
    const browserRequests = [];
    page.on('request',request=>{if(request.url().includes('/console-api/'))browserRequests.push(request);});
    page.on('pageerror', error => errors.push(error.message));
    // The complete Agent link opens the read-only viewer. An ID on its own
    // still takes the operator through the normal login and return flow.
    await page.goto(guestUrl);
    const guestSource=page.locator('.mc-source').filter({hasText:/^只读世界服务$/});
    await guestSource.waitFor();
    await page.locator('.mc-feed').getByText(note,{exact:true}).waitFor();
    assert.equal(page.url(),guestUrl);
    assert.equal(await page.evaluate(()=>observerRunId),run.run_id);
    assert.equal(await page.getByRole('button',{name:'停止运行',exact:true}).count(),0);
    assert.equal(await page.evaluate(key=>JSON.stringify([sessionStorage,localStorage]).includes(key),watch),false);
    assert(!(await page.getByRole('link',{name:'登录',exact:true}).first().getAttribute('href')).includes(watch));
    await page.reload();
    await guestSource.waitFor();
    assert.equal(page.url(),guestUrl);
    assert.deepEqual(await context.cookies(),[]);
    assert.equal(browserRequests.length,0);
    const badUrl=guestUrl.slice(0,-1)+(guestUrl.endsWith('0')?'1':'0');
    await page.goto(badUrl);
    await page.locator('.mc-feed').getByRole('alert').filter({hasText:'观察链接无效'}).waitFor();
    assert.equal(page.url(),badUrl);
    assert.equal(browserRequests.length,0);
    await page.goto(observationUrl);
    await page.waitForURL('**/login?**');
    assert.equal(new URL(page.url()).searchParams.get('returnTo'),observationPath);
    await page.getByLabel('账号',{exact:true}).fill('admin');
    await page.getByLabel('密码',{exact:true}).fill('wrong-password');
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('alert').getByText('账号或密码不正确。').waitFor();
    await page.getByLabel('密码',{exact:true}).fill('browser-test-password');
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.waitForURL(observationUrl);
    const liveSource = page.locator('.mc-source').filter({hasText: /^只读世界服务$/});
    await liveSource.waitFor();
    await page.locator('#map3d').waitFor();
    assert.equal(await page.getByLabel('实验与世界设置', {exact: true}).evaluate(dialog => dialog.open), false);
    assert.equal(await page.getByLabel('管理令牌').count(),0);
    await page.reload();
    await liveSource.waitFor({state:'attached'});
    assert.equal(page.url(),observationUrl);
    assert.equal(await page.evaluate(()=>document.cookie.includes('threebox_console_session')),false);
    await page.locator('.mc-feed').getByText(note, {exact: true}).waitFor();
    const camera = page.locator(cameraSelector);
    await page.locator(`${cameraSelector}[data-rendered-tick="0"]`).waitFor();
    assert.equal(await page.locator('.mc-scene-camera span').textContent(), '无人机 1');
    const observerControls = page.locator('.mc-inline-device-actions');
    await observerControls.getByText('当前为只读观察，不能发送设备意图。').waitFor();
    assert.equal(await observerControls.count(), 1);
    assert(await observerControls.getByRole('button', {name:'扫描周边',exact:true}).isDisabled());
    await selectDeviceView(page, '观测');
    await page.getByRole('region', {name:'观测数据',exact:true}).waitFor();
    await selectDeviceView(page, '概览');
    await page.getByRole('button', {name:'取消固定',exact:true}).click();
    const stageView = page.locator('.mc-view-toggle');
    await stageView.getByText('全局观察', {exact: true}).waitFor();

    const feed = page.locator('.mc-feed');
    const view = await mcpTool('box_observe', {run_id: run.run_id, view: 'coordinator'});
    await feed.getByText('协调器视图', {exact: true}).first().waitFor();
    const task = view.observation.tasks.find(task => task.candidates.length);
    const agent = task.candidates[0];
    const agentName = '无人机 ' + agent.id.split('-').at(-1);
    await mcpTool('box_assign_task', {...args, request_id: 'assign',
      expected_revision: view.world_revision, task_id: task.id, agent_id: agent.id});
    const firstFollow = stageView.getByText('跟随 ' + agentName, {exact: true});
    await firstFollow.waitFor();
    await waitForCenteredAgent(page, agent.id, agentName);
    const action = await api('/tools/box_submit_action', token, {...args, agent_id: agent.id,
      action: {requestId: 'execute', type: 'execute_task', taskId: task.id,
        targetTick: view.observation.tick + 1, expiresTick: view.observation.tick + 40}});
    // Record the transient UI before starting the call. On a busy renderer
    // the progress bar can disappear between two Playwright round trips.
    await feed.evaluate(panel => {
      const clock = document.getElementById('clock');
      window.displayedTicks = [Number(clock.textContent.slice(2))];
      window.trackPlayback = new MutationObserver(() => {
        const tick = Number(clock.textContent.slice(2));
        if (tick !== window.displayedTicks.at(-1)) window.displayedTicks.push(tick);
      });
      window.trackPlayback.observe(clock, {subtree:true, childList:true, characterData:true});
      const observer = new MutationObserver(() => {
        const bar = panel.querySelector('progress');
        if (bar?.value > 0 && bar.checkVisibility({visibilityProperty: true})) {
          window.observedAdvance = {value: bar.value, max: bar.max};
          observer.disconnect();
        }
      });
      observer.observe(panel, {subtree: true, childList: true, attributes: true, attributeFilter: ['value']});
    });
    const observerRate = page.getByLabel('回放速度', {exact:true});
    await observerRate.selectOption('0.5');
    const progress = feed.getByRole('progressbar');
    let advance = await mcpTool('box_advance', {...args, request_id: 'advance',
      expected_revision: action.world_revision, max_ticks: 25, until: []});
    await progress.waitFor({state: 'detached'});
    await feed.getByText(new RegExp(`^已推进 ${advance.executed} 步`)).waitFor();
    const observed = await page.evaluate(() => window.observedAdvance);
    assert.equal(observed?.max, 25, 'expected a visible, advancing progress bar');
    assert(observed.value > 0 && observed.value <= advance.executed);
    assert.doesNotMatch(await feed.locator('.mc-agent-run-heading').innerText(), /世界正在推进/);
    assert.match(await feed.locator('.mc-agent-events li').first().innerText(), /推进世界/);
    // Control may return early after two seconds. Complete the same 25-tick
    // interval before checking the task count and the final camera frame.
    let remaining = 25 - advance.executed;
    while (remaining > 0) {
      assert.equal(advance.stop_reason, 'wall_budget');
      advance = await mcpTool('box_advance', {...args, request_id: 'advance-' + remaining,
        expected_revision: advance.world_revision, max_ticks: remaining, until: []});
      assert(advance.executed > 0 && advance.executed <= remaining);
      remaining -= advance.executed;
    }
    await page.waitForFunction(() => document.querySelector('.mc-feed .mc-agent-meta')?.textContent.includes('1/5'));
    await page.locator('.mc-feed').getByText('World 变化', {exact: true}).first().waitFor();
    await page.getByRole('button', {name:'暂停画面', exact:true}).click();
    const clock = page.locator('#clock');
    const pausedAt = await clock.textContent();
    await page.locator('.mc-mission-state').filter({hasText:'画面已暂停'}).waitFor();
    await firstFollow.waitFor();
    await observerRate.selectOption('2');
    assert.equal(await clock.textContent(),pausedAt,'changing the local speed does not resume the observer');
    await page.getByRole('button', {name:'继续播放', exact:true}).click();
    const latestCamera = `${cameraSelector}[data-rendered-tick="${advance.end_tick}"]`;
    await page.waitForFunction(selector => {
      const card = document.querySelector(selector);
      const inset = document.querySelector('.mc-scene-camera canvas');
      return card && card.dataset.renderedTick === inset?.dataset.renderedTick && card.toDataURL() === inset.toDataURL();
    }, latestCamera);
    const shown = await page.evaluate(() => {
      window.trackPlayback.disconnect();
      return window.displayedTicks;
    });
    assert.deepEqual(shown, Array.from({length:26}, (_, i) => view.observation.tick + i),
      'when the Agent advances in batches the observer must show each tick, in order');
    await observerRate.selectOption('1');
    await waitForCenteredAgent(page, agent.id, agentName);
    if (process.env.BOX_BROWSER_SCREENSHOT) {
      await page.screenshot({path: process.env.BOX_BROWSER_SCREENSHOT, fullPage: true});
    }
    const defaultImage = await camera.evaluate(canvas => canvas.toDataURL());
    const cameraRequests = [];
    page.on('request', request => {if (new URL(request.url()).pathname.endsWith('/camera')) cameraRequests.push(request);});
    await dragCamera(page, camera);
    await page.waitForFunction(({selector, before}) => {
      const canvas = document.querySelector(selector);
      return canvas?.dataset.cameraYaw && canvas.toDataURL() !== before;
    }, {selector: latestCamera, before: defaultImage});
    assert.equal(cameraRequests.length, 0);
    await page.getByRole('slider', {name: '回放时间'}).fill('0');
    await page.locator(`${cameraSelector}[data-rendered-tick="0"]`).waitFor();
    await stageView.getByText('全局观察', {exact: true}).waitFor();
    await page.getByRole('button', {name: '返回最新',exact:true}).click();
    await page.locator(latestCamera).waitFor();
    await firstFollow.waitFor();

    const otherAgentId = 'vehicle-1';
    await mcpTool('box_observe', {run_id: run.run_id, view: 'agent', agent_id: otherAgentId});
    await mcpTool('box_cancel_action', {...args, agent_id: otherAgentId,
      request_id: 'cancel-missing', action_request_id: 'missing'}, 'action_not_found');
    await feed.getByText(`${otherAgentId} · 找不到设备动作`, {exact: true}).waitFor();
    assert.equal(await firstFollow.count(), 1);
    await mcpTool('box_submit_action', {...args, agent_id: otherAgentId,
      action: {requestId: 'follow-scan', type: 'scan', targetTick: advance.end_tick + 1, expiresTick: advance.end_tick + 4}});
    const otherAgentName = '运输车 1';
    const vehicleCamera = page.locator(`${deviceCamera(otherAgentId)}[data-rendered-tick="${advance.end_tick}"]`);
    const secondFollow = stageView.getByText('跟随 ' + otherAgentName, {exact: true});
    await secondFollow.waitFor();
    await waitForCenteredAgent(page, otherAgentId, otherAgentName);
    await vehicleCamera.waitFor();
    assert.equal(await page.locator('.mc-scene-camera span').textContent(), otherAgentName);
    assert.equal(await page.getByRole('button', {name: '返回全局观察'}).count(), 0);

    const map = page.locator('#map3d');
    await page.getByRole('button',{name:'显示视图工具'}).click();
    const followToggle = page.getByRole('button', {name: '自动跟随 Agent', exact: true});
    assert.equal(await followToggle.getAttribute('aria-pressed'), 'true');
    const followingImage = await map.screenshot();
    await followToggle.click();
    await stageView.getByText('全局观察', {exact: true}).waitFor();
    assert.equal(await followToggle.getAttribute('aria-pressed'), 'false');
    assert.notDeepEqual(await map.screenshot(), followingImage);
    await followToggle.click();
    await secondFollow.waitFor();
    await page.setViewportSize({width: 390, height: 844});
    const toggleBox = await followToggle.boundingBox();
    assert(toggleBox && toggleBox.x >= 0 && toggleBox.x + toggleBox.width <= 390);
    assert(await feed.evaluate(element => element.scrollWidth <= element.clientWidth));
    await page.setViewportSize({width: 1440, height: 1000});
    await page.getByRole('button',{name:'隐藏视图工具'}).click();

    const other = await api('/tools/box_create_run', token, {
      request_id: 'browser-other-run', scene_id: 'industrial-park-v2',
      objective: {type: 'scene_completed', instruction: '查看另一轮园区运行'},
    });
    await page.goto(new URL(new URL(other.console_url).hash, url).href);
    await page.locator('.mc-feed').getByText(other.objective.instruction,{exact:true}).waitFor();
    await page.locator(`${cameraSelector}[data-rendered-tick="0"]`).waitFor();
    await stageView.getByText('全局观察', {exact: true}).waitFor();
    assert.equal(await page.evaluate(()=>observerRunId),other.run_id);
    const otherSession = await page.evaluate(()=>remoteId);
    await page.goto(observationUrl);
    await secondFollow.waitFor();
    await vehicleCamera.waitFor();
    const originalSession = await page.evaluate(()=>remoteId);
    assert.notEqual(originalSession,otherSession);
    assert.equal(await page.evaluate(()=>observerRunId),run.run_id);
    // Hold a real history response, then cancel this navigation before it can commit.
    let historyHeld, releaseHistory, historyFinished;
    const heldHistory = new Promise(resolve=>{historyHeld=resolve});
    const releasedHistory = new Promise(resolve=>{releaseHistory=resolve});
    const finishedHistory = new Promise(resolve=>{historyFinished=resolve});
    const waitForHistory = async (operation,label)=>{
      let timeout;
      try {
        await Promise.race([operation,new Promise((_,reject)=>{
          timeout=setTimeout(()=>reject(new Error('Timed out: '+label)),30000);
        })]);
      } finally {clearTimeout(timeout)}
    };
    const historyRoute = '**/control/sessions/'+otherSession+'/history?**';
    const holdHistory = async route=>{
      const response = await route.fetch();
      historyHeld();
      await releasedHistory;
      try {await route.fulfill({response})} catch { /* navigation aborted the request */ }
      finally {historyFinished()}
    };
    const staleStreams = [];
    const trackStream = socket=>{if(socket.url().includes(otherSession))staleStreams.push(socket.url())};
    page.on('websocket',trackStream);
    await page.route(historyRoute,holdHistory);
    try {
      await page.goto(new URL(new URL(other.console_url).hash,url).href);
      await waitForHistory(heldHistory,'hold observer history');
      assert.equal(await page.evaluate(()=>remoteId),originalSession);
      await page.goto(observationUrl);
      releaseHistory();
      await waitForHistory(finishedHistory,'release cancelled observer history');
      await page.locator('.mc-feed').getByText(note,{exact:true}).waitFor();
      await vehicleCamera.waitFor();
      assert.equal(await page.evaluate(()=>observerRunId),run.run_id);
      assert.equal(await page.evaluate(()=>remoteId),originalSession);
      assert.deepEqual(staleStreams,[]);
    } finally {
      releaseHistory();
      await page.unroute(historyRoute,holdHistory);
      page.off('websocket',trackStream);
    }
    await api('/tools/box_cancel_run', token, {
      run_id: other.run_id, control_epoch: other.control_epoch, request_id: 'cleanup-other',
    });

    const fallback = await context.newPage();
    fallback.on('pageerror', error => errors.push(error.message));
    await fallback.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...options) {
        return type === 'webgl2' ? null : getContext.call(this, type, ...options);
      };
    });
    await fallback.goto(observationUrl);
    const fallbackImage = fallback.getByRole('img', {name: '无人机 1 仿真摄像头画面', exact: true});
    await fallbackImage.waitFor();
    assert.match(await fallbackImage.getAttribute('src'), /^data:image\/svg\+xml/);
    assert.equal(await fallback.locator('.mc-camera > span').count(), 0);
    const [rotation] = await Promise.all([
      fallback.waitForResponse(response => new URL(response.url()).pathname.endsWith('/drone-1/camera')),
      dragCamera(fallback, fallbackImage),
    ]);
    assert(rotation.ok());
    await fallback.locator('.mc-camera img[alt="无人机 1 仿真摄像头画面"][src^="blob:"]').waitFor();
    await fallback.getByRole('slider', {name: '回放时间'}).fill('0');
    await fallback.locator('.mc-camera img[alt="无人机 1 仿真摄像头画面"][src^="data:"]').waitFor();
    await fallback.close();

    await api('/tools/box_cancel_run', token, {...args, request_id: 'cleanup'});
    for(let i=0;i<40;i++){
      const saved=await api('/runs/'+run.run_id,operator);
      if(saved.archive_status==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    // The same observation link opens the archived 3D replay in a signed-in tab.
    const replayPage=await page.context().newPage();
    replayPage.on('pageerror',error=>errors.push(error.message));
    await replayPage.goto(observationUrl);
    await replayPage.locator('.mc-source').filter({hasText: /^导入回放$/}).waitFor({state:'attached'});
    await replayPage.locator('#map3d').waitFor();
    assert.equal(await replayPage.getByLabel('实验与世界设置', {exact: true}).evaluate(dialog => dialog.open), false);
    await replayPage.locator('.mc-feed').getByText(note,{exact:true}).waitFor();
    await replayPage.setViewportSize({width:390,height:844});
    await replayPage.getByRole('button',{name:'设备',exact:true}).click();
    await replayPage.locator(cameraSelector).scrollIntoViewIfNeeded();
    await replayPage.locator(`${cameraSelector}[data-ready]`).waitFor();
    const replayFallback = await context.newPage();
    await replayFallback.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...options) {
        return type === 'webgl2' ? null : getContext.call(this, type, ...options);
      };
    });
    await replayFallback.goto(observationUrl);
    const replayImage = replayFallback.getByRole('img', {name:'无人机 1 仿真摄像头画面', exact: true});
    await replayImage.waitFor();
    assert.match(await replayImage.getAttribute('src'), /^data:image\/svg\+xml/);
    await replayFallback.close();
    await verifyTransportResults(replayPage,url,base,token,api);
    await verifyContentionResults(replayPage,url,base,token);
    await verifyRunnerEquipmentForm(context,url,base);
    await replayPage.bringToFront();
    const cookies=await page.context().cookies();
    const sessionCookie=cookies.find(cookie=>cookie.name==='threebox_console_session');
    assert(sessionCookie.httpOnly&&sessionCookie.sameSite==='Lax');
    assert(browserRequests.length>0);
    for(const request of browserRequests)assert.equal(request.headers().authorization,undefined);
    const sharedReplay=await context.newPage();
    sharedReplay.on('pageerror',error=>errors.push(error.message));
    const reportRequest=sharedReplay.waitForRequest(r=>r.url()===url+'/control/runs/v1/watch/'+run.run_id+'/report');
    await sharedReplay.goto(guestUrl);
    await sharedReplay.locator('.mc-source').filter({hasText:/^导入回放$/}).waitFor();
    const headers=await (await reportRequest).allHeaders();
    assert.equal(headers.authorization,'Bearer '+watch);
    assert.equal(headers.cookie,undefined);
    await sharedReplay.getByRole('button',{name:'admin · 退出登录',exact:true}).waitFor();
    await replayPage.getByRole('button',{name:'admin · 退出登录',exact:true}).click();
    await replayPage.waitForURL('**/login?**');
    // The original tab must detect logout even if its run has stopped polling.
    await page.waitForURL('**/login?**');
    // The shared tab loses the administrator session but keeps its own replay access.
    await sharedReplay.getByRole('link',{name:'登录',exact:true}).first().waitFor();
    assert.equal(sharedReplay.url(),guestUrl);
    await sharedReplay.reload();
    await sharedReplay.locator('.mc-source').filter({hasText:/^导入回放$/}).waitFor();
    await sharedReplay.locator('.mc-feed').getByText(note,{exact:true}).waitFor();
    await sharedReplay.close();
    await page.close();
    const denied=await fetch(url+'/console-api/runs/v1/runs/'+run.run_id+'/report',{
      headers:{cookie:'threebox_console_session='+sessionCookie.value},
    });
    assert.equal(denied.status,401);
    // Login cannot redirect to a remote site, even with a crafted returnTo.
    await replayPage.goto(url+'/login?returnTo='+encodeURIComponent('//attacker.example/'));
    await replayPage.getByLabel('账号',{exact:true}).fill('admin');
    await replayPage.getByLabel('密码',{exact:true}).fill('browser-test-password');
    await replayPage.getByRole('button',{name:'登录',exact:true}).click();
    await replayPage.waitForURL(url+'/');
    await replayPage.waitForFunction(()=>remoteId&&!busy);
    await replayPage.getByRole('button', {name: '运行设置', exact: true}).click();
    const settings = replayPage.getByRole('dialog', {name: '场景与世界设置'});
    assert.equal(await settings.locator('select[name=scenario]').inputValue(), 'garden-maze-v1');
    await settings.locator('select[name=scenario]').selectOption('industrial-park-v2');
    await settings.getByLabel('随机种子').fill('77');
    const [receipt] = await Promise.all([
      replayPage.waitForResponse(response => response.request().method()==='POST' &&
        new URL(response.url()).pathname==='/control/sessions'),
      settings.getByRole('button', {name: '应用并重新开始', exact: true}).click(),
    ]);
    assert.equal(receipt.status(), 201);
    const editableSession = await receipt.json();
    assert.equal(receipt.request().postDataJSON().seed, 77);
    assert.equal(receipt.request().postDataJSON().sceneId, 'industrial-park-v2');
    // POST succeeds before history is loaded and the old world is replaced.
    // Both worlds have the same heading and source badge.
    const attached = () => replayPage.waitForFunction(id => remoteId === id && !busy, editableSession.sessionId);
    await attached();
    await settings.getByRole('heading', {name: '当前查看的世界', exact: true}).waitFor();
    await replayPage.locator('.mc-source').filter({hasText:/^世界服务$/}).waitFor();
    const currentWorld = settings.locator('.mc-settings-current');
    await currentWorld.getByText('77', {exact:true}).waitFor();
    assert.match(await currentWorld.innerText(), /种子\s+77/);
    await settings.getByRole('button', {name: '关闭实验工具'}).click();
    await replayPage.locator('.mc-header .mc-source').getByText('世界服务', {exact: true}).waitFor();
    await replayPage.reload();
    await attached();
    await replayPage.locator('.mc-header .mc-source').getByText('世界服务', {exact: true}).waitFor();
    await replayPage.setViewportSize({width:1536,height:1028});

    await replayPage.getByText('无人机 1 · 仿真相机',{exact:true}).waitFor();
    const roster = await openDeviceList(replayPage);
    const droneRow=roster.getByRole('button',{name:/^无人机 1\b/});
    assert.equal(await droneRow.getAttribute('aria-pressed'),'true');
    assert.equal(await droneRow.getByText('无人机 1',{exact:true}).getAttribute('title'),'drone-1');
    await replayPage.getByRole('button', {name:'收起设备列表'}).click();
    const operations = replayPage.getByRole('region', {name:'设备操作',exact:true});
    const observations = replayPage.getByRole('region', {name:'观测数据',exact:true});
    await operations.getByRole('button', {name:'定向移动',exact:true}).click();
    await operations.getByLabel('方位角（°）').waitFor();
    await operations.getByRole('button', {name:'飞行控制',exact:true}).click();
    await operations.getByLabel('飞行操作').waitFor();
    await operations.getByRole('button', {name:'移动目标',exact:true}).click();
    await operations.getByLabel('移动目标 X').waitFor();
    const scan = operations.getByRole('button', {name:'扫描周边',exact:true});
    const [submittedResponse] = await Promise.all([
      replayPage.waitForResponse(response => response.request().method()==='POST' &&
        new URL(response.url()).pathname.endsWith(`/sessions/${editableSession.sessionId}/agents/drone-1/actions`)),
      scan.click(),
    ]);
    assert(submittedResponse.ok());
    const {action:scanAction}=await submittedResponse.json();
    assert.equal(scanAction.type,'scan');
    await operations.getByText('扫描周边 · 已完成',{exact:true}).waitFor();
    await replayPage.getByRole('button',{name:'开始运行',exact:true}).waitFor();
    const sessionRoute=`${worldUrl}/sessions/${editableSession.sessionId}`;
    const worldHeaders={authorization:`Bearer ${editableSession.adminToken}`,'content-type':'application/json'};
    const read=await fetch(sessionRoute+'/observations/drone-1?include=device',{headers:worldHeaders});
    assert(read.ok);
    const latestScan=(await read.json()).device.actions.find(action=>action.requestId===scanAction.requestId);
    assert.equal(latestScan.status,'completed');
    const sessionState=await (await fetch(sessionRoute,{headers:worldHeaders})).json();
    assert.equal(sessionState.running,false);
    assert.equal(sessionState.world.tick,latestScan.result.observedTick);
    const activeTask=sessionState.world.tasks.find(task=>task.status==='active');
    const executingAgent=sessionState.world.agents.find(device=>device.id===activeTask?.assignee);
    assert(executingAgent && executingAgent.id!=='drone-1');
    await openDeviceList(replayPage);
    const executingRow=roster.getByRole('button').filter({has:replayPage.getByText(executingAgent.name,{exact:true})});
    await executingRow.waitFor({state:'attached'});
    assert.equal(await executingRow.getAttribute('aria-pressed'),'false');
    assert.equal(await droneRow.getAttribute('aria-pressed'),'true');
    await replayPage.getByRole('button', {name:'收起设备列表'}).click();
    assert(await scan.isEnabled());
    await selectDeviceView(replayPage, '观测');
    const scanRow=observations.getByRole('row').filter({hasText:'主动扫描'});
    await scanRow.getByText(`T+${latestScan.result.observedTick}`,{exact:true}).waitFor();
    assert.match(await scanRow.innerText(),new RegExp(({anomaly:'发现异常',normal:'状态正常',not_detected:'未探测到目标'})[latestScan.result.kind]));
    assert(await observations.getByRole('button',{name:'查看全部'}).isVisible());
    const previewCount=await observations.getByRole('row').count();
    await observations.getByRole('button',{name:'查看全部'}).click();
    assert((await observations.getByRole('row').count())>previewCount);
    await observations.getByRole('button',{name:'收起记录'}).click();
    if(process.env.BOX_BROWSER_SCREENSHOT){
      await replayPage.locator('.mc-device-content').evaluate(element=>element.scrollTop=0);
      await replayPage.screenshot({path:process.env.BOX_BROWSER_SCREENSHOT.replace(/\.png$/,'-editable.png'),fullPage:true});
    }
    await replayPage.getByRole('slider',{name:'回放时间'}).fill('0');
    await selectDeviceView(replayPage, '观测');
    await observations.waitFor();
    await scanRow.waitFor({state:'detached'});
    assert(await replayPage.locator('.mc-inline-device-actions button').filter({hasText:'扫描周边'}).isDisabled());
    assert.equal(await replayPage.getByRole('button',{name:'控制',exact:true}).count(),0);
    await replayPage.getByRole('button',{name:'返回最新',exact:true}).click();
    await selectDeviceView(replayPage, '观测');
    await scanRow.waitFor();
    await openDeviceList(replayPage);
    await roster.getByRole('button',{name:/^运输车 1\b/}).click();
    await replayPage.getByRole('region',{name:'运输车 1 详情',exact:true}).waitFor();
    await operations.waitFor();
    assert.equal(await operations.getByRole('button',{name:'飞行控制',exact:true}).count(),0);
    await selectDeviceView(replayPage, '观测');
    await observations.waitFor();
    await scanRow.waitFor({state:'detached'});
    await replayPage.setViewportSize({width:390,height:844});
    await replayPage.getByRole('button',{name:'设备',exact:true}).click();
    await observations.scrollIntoViewIfNeeded();
    assert(await observations.evaluate(element=>element.scrollWidth<=element.clientWidth));

    const completedResponse=await fetch(sessionRoute+'/step',{method:'POST',headers:worldHeaders,body:JSON.stringify({count:600})});
    assert(completedResponse.ok);
    const completedSession=await completedResponse.json();
    assert(completedSession.world.done&&!completedSession.world.failed);
    const replayWrites=[];
    replayPage.on('request',request=>{
      if(request.method()==='POST'&&new URL(request.url()).pathname.startsWith(`/control/sessions/${editableSession.sessionId}/`)) replayWrites.push(request.url());
    });
    await verifyCompletedReplay(replayPage);
    const afterPlayback=await (await fetch(sessionRoute,{headers:worldHeaders})).json();
    assert.equal(afterPlayback.revision,completedSession.revision);
    assert.equal(afterPlayback.running,false);
    assert.deepEqual(replayWrites,[]);
    await replayPage.close();

    const local=await browser.newPage({viewport:{width:1440,height:1000}});
    local.on('pageerror',error=>errors.push(error.message));
    await local.goto(url+'/');
    await local.locator('.mc-source').filter({hasText:/^世界服务$/}).waitFor();
    assert.equal(await local.evaluate(()=>running),false);
    await verifyIdleViewport(local);
    await require('../fixtures/task-scenes').openIndustrialPark(local);
    await local.getByRole('region',{name:'无人机 1 详情',exact:true}).waitFor();
    const localDrone=(await openDeviceList(local)).getByRole('button',{name:/^无人机 1\b/});
    assert.equal(await localDrone.getAttribute('aria-pressed'),'true');
    await local.getByRole('button', {name:'收起设备列表'}).click();
    const localControls=local.getByRole('region',{name:'设备操作',exact:true});
    await localControls.getByRole('button',{name:'扫描周边',exact:true}).click();
    await localControls.getByText('扫描周边 · 已完成',{exact:true}).waitFor();
    await selectDeviceView(local, '观测');
    await local.getByRole('region',{name:'观测数据',exact:true}).getByText('主动扫描',{exact:true}).waitFor();
    await selectDeviceView(local, '控制');
    await localControls.getByRole('button',{name:'定向移动',exact:true}).click();
    await localControls.getByLabel('距离（m）').fill('1');
    await localControls.getByRole('button',{name:'提交定向移动',exact:true}).click();
    await localControls.getByText('定向移动 · 已完成',{exact:true}).waitFor();
    await openDeviceList(local);
    assert.equal(await localDrone.getAttribute('aria-pressed'),'true');
    await local.getByRole('button', {name:'收起设备列表'}).click();
    await localControls.locator('.mc-inline-action-history summary').click();
    await localControls.getByText(/已移动 1\.0 \/ 1 m/).waitFor();
    await localControls.locator('.mc-inline-action-history summary').click();
    await localControls.getByRole('button',{name:'飞行控制',exact:true}).click();
    await localControls.getByLabel('飞行操作').selectOption('hover');
    await localControls.getByLabel('悬停时长（步）').fill('30');
    await localControls.getByRole('button',{name:'提交悬停',exact:true}).click();
    await local.getByRole('button',{name:'暂停操作',exact:true}).click();
    await localControls.getByText('手动操作已暂停。开始运行可继续执行。',{exact:true}).waitFor();
    const pausedTick=await local.locator('.mc-tick').innerText();
    await localControls.locator('.mc-inline-action-history summary').click();
    await localControls.getByRole('button',{name:/取消动作 panel-/}).click();
    await localControls.getByText('悬停 · 已取消',{exact:true}).waitFor();
    assert.equal(await local.locator('.mc-tick').innerText(),pausedTick);
    await local.evaluate(()=>{
      const speed=document.getElementById('speed');
      speed.value='5';
      speed.dispatchEvent(new Event('change'));
    });
    await local.getByRole('button',{name:'开始运行',exact:true}).click();
    await verifyCompletedReplay(local);
    await local.close();
    assert.deepEqual(errors, []);
    console.log('Task browser: login, MCP camera follow, readonly observer, direct device execution in both worlds, pause, replay and scoped observations passed.');
  } finally {
    if (browser) await browser.close();
    if (control) {control.kill(); await controlExit;}
    if (consoleServer) {consoleServer.closeAllConnections(); await new Promise(resolve => consoleServer.close(resolve));}
    await new Promise(resolve => world.close(resolve));
    rmSync(dir, {recursive: true, force: true});
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
