'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');

const root = pathToFileURL('.3dbox/demo/').href;
const origin = 'https://42tr.github.io/3dbox4agent/';
const project = readFileSync('output/garden-maze.3dbox');

test('both garden pages embed only the built-in project and are discoverable', () => {
  const sitemap = readFileSync('.3dbox/demo/sitemap.xml', 'utf8');
  for (const prefix of ['', 'zh/']) {
    const url = origin + prefix + 'garden/';
    const html = readFileSync('.3dbox/demo/' + prefix + 'garden/index.html', 'utf8');
    assert(sitemap.includes('<loc>' + url + '</loc>'));
    assert(html.includes('rel="canonical" href="' + url + '"'));
    assert(html.includes('property="og:image" content="' + origin + 'garden.jpg"'));
    assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]*rel="stylesheet"/);
    const encoded = html.match(/id="project">([A-Za-z0-9+/=]+)<\/script>/)[1];
    assert.deepEqual(Buffer.from(encoded, 'base64'), project);
    assert(Buffer.byteLength(html) < 2100000);
  }
  assert(readFileSync('.3dbox/demo/garden.jpg').equals(readFileSync('docs/images/garden.jpg')));
});

async function offline(gl, run) {
  const browser = await chromium.launch({args:gl
    ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-webgl']});
  try {
    const page = await browser.newPage({viewport:{width:1024,height:700}, reducedMotion:'reduce'});
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('request', req => {if (/^https?:/.test(req.url())) errors.push(req.url());});
    await page.context().setOffline(true);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test('walk the 3D garden, reveal the route, pause and resume', async () => {
  await offline(true, async page => {
    await page.goto(root + 'garden/index.html');
    await page.waitForSelector('#south', {timeout:60000});
    await page.click('#over');
    assert.equal(await page.getAttribute('#over', 'aria-pressed'), 'true');
    await page.click('#hint');
    assert.equal(await page.getAttribute('#hint', 'aria-pressed'), 'true');
    await page.click('#enter');
    await page.waitForSelector('#map');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#you');
    assert.equal(await page.innerText('#enter'), 'Resume');
    await page.click('#enter');
    await page.click('#start');
    assert.equal(await page.innerText('#notice'), 'Back at the south gate');
  });
});

test('without WebGL visitors can inspect the route, download and switch demos', async () => {
  await offline(false, async page => {
    await page.goto(root + 'index.html');
    await page.click('#garden');
    await page.waitForSelector('.floor-plan');
    assert.equal(page.url(), root + 'garden/index.html');
    assert(await page.isHidden('#enter'));
    const route = () => page.locator('#view').evaluate(canvas => canvas.toDataURL());
    const before = await route();
    await page.click('#hint');
    assert.notEqual(await route(), before);
    await page.click('#hint');
    assert.equal(await route(), before);
    await page.click('#lang');
    await page.waitForSelector('.floor-plan');
    assert.equal(page.url(), root + 'zh/garden/index.html');
    assert.equal(await page.innerText('h1'), '日晷花园迷宫');
    const [file] = await Promise.all([page.waitForEvent('download'), page.click('#download')]);
    assert.deepEqual(readFileSync(await file.path()), project);
    for (const [width,height] of [[320,640], [390,844], [568,320], [740,360], [1280,800]]) {
      await page.setViewportSize({width,height});
      assert(await page.evaluate(() => {
        const box = sel => document.querySelector(sel).getBoundingClientRect();
        const elements = ['header', '#site', '#tools', '#view', '#welcome', 'nav'].map(box);
        const separated = (a, b) => a.right + 4 <= b.left || b.right + 4 <= a.left ||
          a.bottom + 4 <= b.top || b.bottom + 4 <= a.top;
        return document.documentElement.scrollWidth <= innerWidth &&
          elements.every((a, i) => elements.slice(i + 1).every(b => separated(a, b)));
      }), 'Map overlaps another control at ' + width);
    }
    await page.click('#warehouse');
    assert.equal(page.url(), root + 'zh/index.html');
    await page.click('[data-delay="6"]');
    assert.equal(await page.innerText('#overlap'), '4');
  });
});
