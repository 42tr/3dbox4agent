'use strict';
// Against the real Console boundary. No external images, providers or user data.
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http');
const { chromium } = require('playwright');
const { hashPassword } = require('../packages/console/server/console-auth');
const { createConsoleServer, createSceneServer, createServer } = require('./service-fixtures');
const { importBundle } = require('../packages/scene-core/src/bundle');
const { inspectGLB, readGLB } = require('../packages/scene-core/src/glb');
const { backendPath } = require('../scripts/lib/backend');
process.env.BOX_BACKEND_BIN = backendPath();
const listen = (s) =>
  new Promise((resolve, reject) => {
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + s.address().port));
  });
const stop = (s) =>
  new Promise((resolve) => {
    s.closeAllConnections();
    s.close(resolve);
  });
const calls = [];
let nextReply;
const provider = http.createServer(async (req, res) => {
  const pieces = [];
  for await (const b of req) pieces.push(b);
  const payload = JSON.parse(Buffer.concat(pieces));
  const content = payload.messages[1].content;
  calls.push({ content, headers: req.headers, model: payload.model });
  if (nextReply) {
    const reply = nextReply;
    nextReply = undefined;
    return reply(res);
  }
  const answer = Array.isArray(content)
    ? {
        template: 'cabinet',
        name: '园区配电柜',
        size: [1.2, 1.8, 0.6],
        parts: ['body', 'door', 'panel', 'handle', 'vents', 'base'].map((id) => ({ id })),
      }
    : { id: 'vents', changes: { count: 12, anchor: 'bottom' } };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
});
async function test() {
  const running = [];
  async function start(s) {
    running.push(s);
    return listen(s);
  }
  let browser, page;
  async function shot(name) {
    if (!process.env.BOX_PHOTO_SCREENSHOTS) return;
    fs.mkdirSync(process.env.BOX_PHOTO_SCREENSHOTS, { recursive: true });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await page.screenshot({ path: path.join(process.env.BOX_PHOTO_SCREENSHOTS, name + '.png') });
  }
  try {
    const photoUrl = await start(provider),
      worldUrl = await start(createServer({})),
      sceneUrl = await start(createSceneServer({ token: 'test-photo' }));
    const origin = await start(
      createConsoleServer({
        photoUrl: photoUrl + '/generate',
        photoModel: 'mock-vision',
        photoKey: 'fake-provider-credential',
        worldUrl,
        controlUrl: worldUrl,
        sceneUrl,
        sceneToken: 'test-photo',
        htmlPath: path.resolve('packages/console/dist/index.html'),
        auth: {
          username: 'admin',
          passwordHash: await hashPassword('photo-test-password'),
          operatorToken: 'local-test',
        },
      })
    );
    browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const api = origin + '/console-api/photo-modeling';
    assert.equal((await context.request.get(api)).status(), 401);
    assert.equal(
      (
        await context.request.post(origin + '/auth/login', {
          headers: { origin },
          data: { username: 'admin', password: 'photo-test-password' },
        })
      ).status(),
      200
    );
    assert.equal((await context.request.post(api, { data: {} })).status(), 403);
    assert.equal(
      (
        await context.request.post(api, {
          headers: { origin },
          data: { action: 'analyze', image: 'https://example.org/img' },
        })
      ).status(),
      400
    );
    assert.ok(!(await (await context.request.get(api)).text()).includes('fake-provider-credential'));
    page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.error('Browser error:', e.message);
    });
    page.setDefaultTimeout(12000);
    await page.route('**/control/world/health', async (route) =>
      route.fulfill({ response: await context.request.get(worldUrl + '/health') })
    );
    await page.goto(origin);
    const button = (name, root = page) => root.getByRole('button', { name, exact: true });
    const dialog = page.locator('dialog.pm'),
      editor = page.locator('.scene-editor');
    const press = async (name) => button(name, dialog).click();
    const field = (name) => dialog.getByLabel(name, { exact: true });
    await button('场景编辑器').click();
    await editor.getByText('已保存到此浏览器', { exact: true }).waitFor();
    await require('./fixtures/scene-editor').openInspectionScene(editor);
    await shot('entry');
    await button('照片建模', editor).click();
    await shot('start');
    const png = Buffer.from(
      await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 540;
        c.height = 720;
        const g = c.getContext('2d');
        g.fillStyle = '#b0bbc2';
        g.fillRect(0, 0, 540, 720);
        g.fillStyle = '#e99138';
        g.fillRect(65, 40, 410, 640);
        g.fillStyle = '#1c2433';
        g.fillRect(116, 142, 230, 100);
        g.fillRect(403, 320, 25, 110);
        for (let i = 0; i < 8; i++) g.fillRect(130, 485 + i * 15, 280, 6);
        return c.toDataURL().split(',')[1];
      }),
      'base64'
    );
    const upload = { name: 'private.png', mimeType: 'image/png', buffer: png };
    await dialog.locator('input[data-photo]').setInputFiles({ ...upload, buffer: Buffer.from('not an image') });
    await dialog
      .getByRole('alert')
      .filter({ hasText: /图片头无效/ })
      .waitFor();
    await dialog.locator('input[data-photo]').setInputFiles(upload);
    await field('处理方式').waitFor();
    await dialog.locator('option[value=ai]').waitFor({ state: 'attached' });
    assert.equal(await field('处理方式').inputValue(), 'local', 'provider discovery must not opt the user in');
    await field('处理方式').selectOption('ai');
    await press('遮盖信息');
    const rect = await dialog.locator('.pm-region').boundingBox();
    async function drag(x, y, u, v) {
      await page.mouse.move(rect.x + rect.width * x, rect.y + rect.height * y);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width * u, rect.y + rect.height * v, { steps: 5 });
      await page.mouse.up();
    }
    await drag(0.26, 0.22, 0.58, 0.3);
    await press('完成遮盖');
    const corner = await dialog.locator('[data-handle=tl]').boundingBox();
    await page.mouse.move(corner.x + corner.width / 2 + 3, corner.y + corner.height / 2 + 3);
    await page.mouse.down();
    await page.mouse.move(rect.x + 0.09 * rect.width, rect.y + 0.04 * rect.height, { steps: 4 });
    await page.mouse.up();
    await shot('crop');
    assert.equal(calls.length, 0);
    await press('分析选区');
    await button('生成可编辑模型', dialog).waitFor();
    await shot('identify');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.authorization, 'Bearer fake-provider-credential');
    assert.equal(calls[0].headers.cookie, undefined);
    assert.equal(calls[0].model, 'mock-vision');
    const raster = calls[0].content[1].image_url.url;
    assert.match(raster, /^data:image\/jpeg;base64,/);
    const sample = await page.evaluate(async (url) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [img.width, ...ctx.getImageData(160, 155, 1, 1).data];
    }, raster);
    assert.ok(
      sample[0] < 540 && sample[1] < 35 && sample[2] < 40 && sample[3] < 55,
      'only cropped, masked image transmitted'
    );
    await press('生成可编辑模型');
    await dialog.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    await field('修改指令').fill('改成 12 条，保持间距，向上增加');
    await shot('edit');
    await press('预览修改');
    await button('接受修改', dialog).waitFor();
    await shot('review');
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[1].content).part.id, 'vents');
    assert.ok(!calls[1].content.includes('base64'));
    await press('接受修改');
    assert.equal(await field('数量').inputValue(), '12');
    await press('撤销部件修改');
    assert.equal(await field('数量').inputValue(), '8');
    await press('重做部件修改');
    await press('放入场景');
    await field('建模仿真类型').selectOption('obstacle');
    assert.ok(await button('应用到草稿', dialog).isDisabled());
    await dialog.getByRole('checkbox').check();
    await field('朝向').fill('45');
    await field('朝向').press('Enter');
    assert.ok(await button('应用到草稿', dialog).isDisabled());
    await dialog.getByRole('checkbox').check();
    await shot('place');
    await press('3D');
    await shot('placement3d');
    await press('俯视');
    await press('应用到草稿');
    await dialog.waitFor({ state: 'hidden' });
    await button('编辑部件', editor).waitFor();
    await page.waitForFunction(
      () => document.querySelector('.se-canvas-wrap canvas').dataset.sceneAssets === 'ready'
    );
    await shot('applied');
    const request = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/control/sessions'));
    await button('试运行', editor).click();
    const { scene } = (await request).postDataJSON();
    const obstacle = scene.obstacles.find((item) => item.id.startsWith('photo-'));
    assert.ok(Math.abs(obstacle.w - 1.8 / Math.sqrt(2)) < 1e-5, 'World receives rotated footprint');
    await editor
      .locator('.se-trial')
      .getByText(/T\+[1-9]/)
      .waitFor();
    assert.equal(await button('照片建模', editor).isDisabled(), true);
    await button('返回编辑', editor).click();
    await button('试运行', editor).waitFor();
    await button('保存工程到服务器', editor).click();
    await editor.getByText('工程已保存到服务器', { exact: true }).waitFor();
    const downloaded = page.waitForEvent('download');
    await button('导出工程包', editor).click();
    const bundlePath = await (await downloaded).path();
    const bundle = await importBundle(fs.readFileSync(bundlePath));
    const obj = bundle.document.entities.find((e) => e.name === '园区配电柜');
    assert.equal(obj.kind, 'obstacle');
    assert.equal(obj.rotation, Math.PI / 4);
    const bytes = bundle.assets[obj.assetId];
    assert.ok(inspectGLB(bytes).meshes > 0);
    const data = readGLB(bytes).json;
    assert.equal(data.scenes[0].extras.threeboxPhoto.parts.find((p) => p.id === 'vents').count, 12);
    assert.ok(!JSON.stringify(data).includes('private.png'));
    const glbDownload = page.waitForEvent('download');
    await button('导出模型 GLB', editor).click();
    const glbFile = await (await glbDownload).path();
    assert.deepEqual(fs.readFileSync(glbFile), Buffer.from(bytes));
    if (process.env.BOX_PHOTO_SCREENSHOTS)
      fs.copyFileSync(glbFile, path.join(process.env.BOX_PHOTO_SCREENSHOTS, 'cabinet.glb'));
    await button('编辑部件', editor).click();
    await dialog.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    await field('数量').fill('9');
    await field('数量').press('Enter');
    await press('返回场景编辑器');
    await press('保存草稿并退出');
    await button('照片建模', editor).click();
    await press('继续编辑');
    assert.equal(await field('数量').inputValue(), '9');
    await press('放入场景');
    await dialog.getByRole('checkbox').check();
    await press('更新当前对象');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await editor.locator('.se-object-name').filter({ hasText: '园区配电柜' }).count(), 1);
    await button('撤销', editor).click();
    await button('编辑部件', editor).click();
    await dialog.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    assert.equal(await field('数量').inputValue(), '12');
    await press('返回场景编辑器');
    // An interrupted request must neither leave the editor locked nor install
    // a late result into a new model. Retain the crop on a provider error.
    await button('照片建模', editor).click();
    await dialog.locator('input[data-photo]').setInputFiles(upload);
    await field('处理方式').selectOption('ai');
    const received = new Promise((resolve) => {
      nextReply = resolve;
    });
    await press('分析选区');
    const late = await received;
    await press('取消处理');
    await button('分析选区', dialog).waitFor();
    late.end(JSON.stringify({ choices: [{ message: { content: '{"template":"unknown"}' } }] }));
    nextReply = (res) => {
      res.writeHead(500);
      res.end('private provider error');
    };
    await press('分析选区');
    await dialog.getByRole('status').filter({ hasText: '建模服务未返回有效结果' }).waitFor();
    assert.ok(!(await dialog.innerText()).includes('private provider error'));
    await field('处理方式').selectOption('local');
    await field('参考模板').selectOption('container');
    await press('本机匹配');
    await press('采用模板长边 6.06 m');
    assert.equal(await field('宽度').inputValue(), '6.06');
    await press('生成可编辑模型');
    await dialog.locator('.pm-list button').filter({ hasText: '波纹板' }).waitFor();
    await shot('container');
    await press('返回场景编辑器');
    await press('放弃更改');
    assert.equal(calls.length, 4);
    // Retry an ambiguous crop as a single object without losing the redactions.
    const replyWith = (answer) => {
      nextReply = (res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
      };
    };
    const chairPhoto = Buffer.from(
      await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 540;
        c.height = 720;
        const g = c.getContext('2d');
        g.fillStyle = '#eaecef';
        g.fillRect(0, 0, 540, 720);
        g.fillStyle = '#68402c';
        for (const x of [100, 402]) g.fillRect(x, 55, 38, 590);
        g.fillStyle = '#328187';
        g.fillRect(100, 55, 340, 156);
        g.fillStyle = '#bb7942';
        g.fillRect(80, 315, 380, 49);
        return c.toDataURL().split(',')[1];
      }),
      'base64'
    );
    await button('照片建模', editor).click();
    await dialog.locator('input[data-photo]').setInputFiles({ ...upload, buffer: chairPhoto });
    await field('处理方式').selectOption('ai');
    await press('遮盖信息');
    await drag(0.04, 0.89, 0.21, 0.96);
    await press('完成遮盖');
    replyWith({ template: 'unknown', reason: 'multiple' });
    await press('分析选区');
    await dialog.getByRole('status').filter({ hasText: '框选其中一个' }).waitFor();
    assert.deepEqual(JSON.parse(calls[4].content[0].text), { mode: 'auto', subject: '' });
    await field('建模方式').selectOption('assembly');
    await field('主体名称').fill('  靠窗的椅子  ');
    assert.equal(await dialog.locator('footer .pm-error').count(), 0);
    await button('撤销遮盖', dialog).waitFor();
    await shot('assembly-crop');
    replyWith({
      template: 'assembly',
      name: '木椅',
      size: [0.5, 1, 0.5],
      parts: [
        {
          name: '座板',
          shape: 'rounded',
          size: [1, 0.08, 1],
          center: [0.5, 0.5, 0.5],
          color: '#bb7942',
          pin: [0.53, 0.47],
        },
        {
          name: '靠背',
          shape: 'box',
          size: [0.9, 0.46, 0.08],
          center: [0.5, 0.77, 0.04],
          color: '#328187',
          pin: [0.54, 0.17],
        },
        ...['左前腿', '右前腿', '左后腿', '右后腿'].map((name, i) => ({
          name,
          shape: 'box',
          size: [0.1, 0.46, 0.1],
          center: [i % 2 ? 0.9 : 0.1, 0.23, i < 2 ? 0.9 : 0.1],
          pin: [i % 2 ? 0.8 : 0.2, i < 2 ? 0.82 : 0.6],
          color: '#68402c',
        })),
      ],
    });
    await press('分析选区');
    await button('生成可编辑模型', dialog).waitFor();
    assert.deepEqual(JSON.parse(calls[5].content[0].text), { mode: 'assembly', subject: '靠窗的椅子' });
    assert.equal(calls[5].content[1].image_url.url, calls[4].content[1].image_url.url);
    assert.equal(await dialog.locator('.pm-pin').count(), 6);
    await press('标注 左前腿');
    await shot('assembly-identify');
    await press('生成可编辑模型');
    assert.equal(await field('中心 X').inputValue(), '-200');
    await field('部件形状').selectOption('cylinder');
    await field('部件朝向').selectOption('y');
    for (const [label, value] of [
      ['部件深度', '45'],
      ['中心 Z', '180'],
      ['绕 Z 轴', '-5'],
    ]) {
      await field(label).fill(value);
      await field(label).press('Enter');
      assert.equal(await field(label).inputValue(), value);
    }
    // The position is valid alone but would make the assembly wider than 100 m.
    await field('中心 X').fill('100000');
    await field('中心 X').press('Enter');
    await dialog.getByRole('status').filter({ hasText: '整体尺寸超出' }).waitFor();
    assert.equal(await field('中心 X').inputValue(), '-200');
    await press('撤销部件修改');
    assert.equal(await field('绕 Z 轴').inputValue(), '0');
    await press('重做部件修改');
    assert.equal(await field('绕 Z 轴').inputValue(), '-5');
    await shot('assembly-edit');
    await field('修改指令').fill('向前移动 20 毫米');
    await press('复制部件');
    assert.equal(await field('部件名称').inputValue(), '左前腿 副本');
    assert.equal(await field('修改指令').inputValue(), '');
    await press('删除部件');
    await press('撤销部件修改');
    assert.equal(await dialog.locator('.pm-list>div').count(), 7);
    await press('重做部件修改');
    await press('添加部件');
    await press('撤销部件修改');
    assert.equal(await dialog.locator('.pm-list>div').count(), 6);
    await press('忽略靠背');
    await press('恢复靠背');
    await dialog.locator('.pm-list button').filter({ hasText: '左前腿' }).click();
    await field('修改指令').fill('向前移动 10 毫米，绕 Z 轴转到 0 度');
    replyWith({ id: 'piece-3', changes: { z: 190, rz: 0 } });
    await press('预览修改');
    await button('接受修改', dialog).waitFor();
    const current = JSON.parse(calls[6].content).part;
    assert.equal(current.id, 'piece-3');
    assert.equal(current.values.z, 180);
    assert.equal(current.values.rz, -5);
    assert.equal(current.values.shape, 'cylinder');
    assert.ok(!calls[6].content.includes('base64') && !calls[6].content.includes('右前腿'));
    await press('接受修改');
    assert.equal(await field('中心 Z').inputValue(), '190');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('assembly-mobile');
    assert.ok(await dialog.locator('.pm-params').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.setViewportSize({ width: 1440, height: 900 });
    await press('放入场景');
    await press('应用到草稿');
    await dialog.waitFor({ state: 'hidden' });
    await button('编辑部件', editor).waitFor();
    const chairDownload = page.waitForEvent('download');
    await button('导出模型 GLB', editor).click();
    const chairBytes = fs.readFileSync(await (await chairDownload).path());
    const chairGLB = readGLB(chairBytes).json;
    const savedChair = chairGLB.scenes[0].extras.threeboxPhoto;
    assert.equal(savedChair.version, 2);
    assert.equal(savedChair.parts.length, 6);
    assert.equal(savedChair.parts[2].shape, 'cylinder');
    assert.ok(Math.abs(savedChair.parts[2].z - 0.19) < 1e-6);
    assert.equal(savedChair.parts[3].shape, 'box');
    assert.equal(chairGLB.nodes.filter((n) => n.extras?.partId).length, 6);
    assert.doesNotMatch(JSON.stringify(chairGLB), /private.png|靠窗的椅子|base64/);
    await page.setViewportSize({ width: 390, height: 844 });
    await editor.locator('.se-file-toggle').click();
    await shot('mobile-menu');
    await button('照片建模', editor.locator('.se-project-actions')).click();
    await shot('mobile-start');
    await press('从参数模板开始');
    await press('圆柱罐体');
    await press('开始编辑');
    await shot('mobile-edit');
    await press('放入场景');
    await press('应用到草稿');
    await dialog.waitFor({ state: 'hidden' });
    // A separate profile has no cached asset, saved draft or login. Restore
    // the project and keep editing with the model service disconnected.
    const isolated = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    page = await isolated.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(origin);
    await button('场景编辑器').click();
    const other = page.locator('.scene-editor'),
      popup = other.locator('.pm');
    const tap = (name) => button(name, popup).click();
    await other.getByText('已保存到此浏览器', { exact: true }).waitFor();
    await page.context().setOffline(true);
    await other
      .locator('input[data-import=asset]')
      .setInputFiles({ name: 'import.3dbox', mimeType: 'application/zip', buffer: fs.readFileSync(bundlePath) });
    await button('园区配电柜', other).click();
    await button('编辑部件', other).waitFor();
    await button('复制所选对象', other).click();
    await button('编辑部件', other).click();
    await popup.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    const quantity = popup.getByLabel('数量', { exact: true });
    assert.equal(await quantity.inputValue(), '12');
    const prompt = popup.getByLabel('修改指令');
    await prompt.fill('改成 40 条');
    await tap('预览修改');
    assert.ok(await button('接受修改', popup).isDisabled());
    await popup.getByText(/保持当前间距还差/).waitFor();
    await shot('conflict');
    await popup.getByRole('button', { name: /预览间距/ }).click();
    assert.ok(await button('接受修改', popup).isEnabled());
    await tap('放弃修改');
    await prompt.fill('改成 10 条');
    await tap('预览修改');
    await tap('接受修改');
    await tap('放入场景');
    await popup.getByRole('checkbox').check();
    await tap('更新当前对象');
    await popup.waitFor({ state: 'hidden' });
    await button('园区配电柜', other).click();
    await button('编辑部件', other).click();
    await popup.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    assert.equal(await quantity.inputValue(), '12', 'duplicate edit must not change source');
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
    const transfer = await page.evaluateHandle((content) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File([Uint8Array.from(atob(content), (c) => c.charCodeAt(0))], 'test.png', { type: 'image/png' })
      );
      return dt;
    }, png.toString('base64'));
    const map = other.locator('.se-canvas-wrap'),
      box = await map.boundingBox();
    await map.dispatchEvent('drop', {
      dataTransfer: transfer,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
    await tap('本机匹配');
    await popup.getByText(/检测到控制面板、把手、前散热栅 8 条/).waitFor();
    await shot('offline-identify');
    await tap('框选补充面板');
    await tap('添加选区面板');
    assert.equal(await popup.getByLabel('所选部件名称', { exact: true }).inputValue(), '附加面板 1');
    await tap('生成可编辑模型');
    await popup.locator('.pm-list button').filter({ hasText: '前散热栅' }).click();
    assert.equal(await quantity.inputValue(), '8');
    await shot('offline');
    await tap('上一步');
    await tap('上一步');
    await tap('返回场景编辑器');
    await tap('保存草稿并退出');
    await button('照片建模', other).click();
    await tap('继续编辑');
    await tap('返回场景编辑器');
    await tap('放弃更改');
    // A plain enclosure should be usable without a fictional control panel.
    await button('照片建模', other).click();
    await tap('新建模型');
    const blank = Buffer.from(
      await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 360;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#eeccbb';
        ctx.fillRect(0, 0, 240, 360);
        return c.toDataURL('image/jpeg').split(',')[1];
      }),
      'base64'
    );
    await popup
      .locator('input[data-photo]')
      .setInputFiles({ name: 'enclosure.jpg', mimeType: 'image/jpeg', buffer: blank });
    await tap('本机匹配');
    await tap('隐藏未匹配的正面附件');
    assert.equal(await popup.locator('.pm-list [data-removed=true]').count(), 3);
    await tap('恢复未匹配的正面附件');
    assert.equal(await popup.locator('.pm-list [data-removed=true]').count(), 0);
    await tap('返回场景编辑器');
    await tap('保存草稿并退出');
    await tap('确认替换');
    await button('照片建模', other).click();
    await tap('继续编辑');
    await popup.getByText(/已恢复参数/).waitFor();
    assert.equal(await popup.locator('.pm-image').count(), 0, 'photo is absent from the resumed draft');
    await tap('返回场景编辑器');
    await tap('放弃更改');
    // Ship a small, photo-free example and verify the hand-off in a real
    // disconnected session, including all three model families.
    await other
      .locator('input[data-import=asset]')
      .setInputFiles(path.resolve('docs/photo-modeling/examples.3dbox'));
    for (const [name, part] of [
      ['配电柜', '前散热栅'],
      ['货运集装箱', '波纹板'],
      ['储水罐', '加强环'],
    ]) {
      await button(name, other).click();
      await button('编辑部件', other).click();
      await popup.locator('.pm-list button').filter({ hasText: part }).click();
      if (name === '配电柜') {
        assert.equal(await quantity.inputValue(), '8');
        await prompt.fill('改成十二条，保持间距，向上增加');
        await tap('预览修改');
        await popup.getByText(/上沿提高 160 mm/).waitFor();
        await shot('sample-cabinet');
        await tap('放弃修改');
      } else await shot(name === '货运集装箱' ? 'sample-container' : 'sample-tank');
      await tap('返回场景编辑器');
    }
    await other.locator('input[data-import=asset]').setInputFiles({
      name: '椅子副本.glb',
      mimeType: 'model/gltf-binary',
      buffer: chairBytes,
    });
    await button('椅子副本', other).waitFor();
    await button('编辑部件', other).click();
    await popup.locator('.pm-list button').filter({ hasText: '左前腿' }).click();
    assert.equal(await popup.getByLabel('部件深度').inputValue(), '45');
    assert.equal(await popup.getByLabel('部件形状').inputValue(), 'cylinder');
    await prompt.fill('向后移动 5 毫米，绕 Y 轴旋转 15 度');
    await tap('预览修改');
    await tap('接受修改');
    assert.equal(await popup.getByLabel('中心 Z').inputValue(), '185');
    assert.equal(await popup.getByLabel('绕 Y 轴').inputValue(), '15');
    await tap('返回场景编辑器');
    await tap('放弃更改');
    await button('照片建模', other).click();
    await tap('从参数模板开始');
    await tap('通用物体');
    await tap('开始编辑');
    assert.equal(await popup.getByLabel('部件形状').inputValue(), 'box');
    assert.ok(await button('忽略主体', popup).isDisabled());
    assert.ok(await button('删除部件', popup).isDisabled());
    await tap('添加部件');
    await popup.getByLabel('部件形状').selectOption('ring');
    await popup.getByLabel('部件朝向').selectOption('x');
    assert.equal(await popup.locator('.pm-list>div').count(), 2);
    await tap('返回场景编辑器');
    await tap('放弃更改');
    assert.equal(calls.length, 7, 'local mode did not call the provider');
    await isolated.close();
    assert.deepEqual(errors, []);
    console.log(
      'Photo modeling passed: provider isolation, cancellation, retry, crop and redaction, editable assemblies, part edits, offline GLB round trip, World trial, re-edit, history, server save, mobile, offline bundle restore, copy isolation and image drop'
    );
  } catch (e) {
    if (page && !page.isClosed()) {
      console.error((await page.locator('.pm').allInnerTexts()).join('').slice(0, 720));
      await shot('failure');
    }
    throw e;
  } finally {
    await browser?.close();
    for (const s of running.reverse()) await stop(s);
  }
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
