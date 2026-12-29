'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright');
const data = require('../examples/warehouse/replays.json');
const draft = require('../docs/agent-evaluation/example/warehouse.draft.json');
const home = pathToFileURL('.3dbox/demo/index.html').href;

test('all 13 recordings match the public task, including the two README examples', () => {
  assert.deepEqual(Object.keys(data).sort(), ['racks', 'release', 'runs', 'seed']);
  assert.equal(data.release, draft.release_id);
  assert.deepEqual([data.seed], draft.seeds);
  assert.equal(data.runs.length, 13);
  const path = (run, i) => [...new Set(run.positions.map(p => p.slice(i, i+2).join(',')))];
  for (const [delay, run] of data.runs.entries()) {
    assert.deepEqual(Object.keys(run).sort(), ['assigned', 'delay', 'overlap', 'passed', 'positions', 'ticks', 'work']);
    assert.equal(run.delay, delay);
    assert.equal(run.assigned[1] - run.assigned[0], delay);
    assert.equal(run.positions.length, run.ticks + 1);
    assert(run.positions.every(p => p.length === 4 && p.every(Number.isFinite)));
    for (const i of [0, 2]) assert.deepEqual(path(run, i), path(data.runs[0], i));
    const [west, east, dock] = run.work;
    assert.deepEqual(run.work.map(t => t.length), [6,4,4]);
    assert.equal(run.assigned[2], Math.max(west.at(-1), east.at(-1)));
    assert.equal(dock.at(-1), run.ticks);
    assert.equal(run.overlap, west.filter(t => east.includes(t)).length);
    assert.equal(run.passed, run.overlap >= draft.goals.min_overlap_ticks);
    assert.deepEqual([run.ticks, run.overlap], [43 + Math.max(0,delay - 8), [0,0,0,1,2,3,4,4,4,3,2,1,0][delay]]);
  }
});

test('both entry points include a preview and canonical links without runtime dependencies', () => {
  for (const prefix of ['', 'zh/']) {
    const html = readFileSync('.3dbox/demo/' + prefix + 'index.html','utf8');
    assert(html.includes('rel="canonical" href="https://42tr.github.io/3dbox4agent/' + prefix + '"'));
    assert(html.includes('property="og:image" content="https://42tr.github.io/3dbox4agent/warehouse.png"'));
    assert(html.includes('npm run demo'));
    assert.doesNotMatch(html, /<script[^>]*\bsrc=|<link[^>]*rel="stylesheet"|\.private\.json|dispatch_request|operator\.token/);
    assert(html.length < 950000);
  }
  const png = readFileSync('.3dbox/demo/warehouse.png');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280,640]);
  assert(png.length < 1000000);
});

async function browserTest(gl, fn) {
  const browser = await chromium.launch({
    args: gl ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-webgl']
  });
  try {
    const page = await browser.newPage({viewport:{width:1280,height:800}, reducedMotion:'reduce'});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {if (/^https?:/.test(req.url())) errors.push(req.url());});
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {value:{
      writeText: async text => {if (window.deny) throw Error('denied'); window.copied = text;}
    }}));
    await fn(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

test('3D view draws, toggles camera and survives loss of its WebGL context', async () => {
  await browserTest(true, async page => {
    await page.goto(home + '?delay=6&tick=20');
    assert.equal(await page.locator('#view').isVisible(), true);
    assert.equal(await page.locator('.rover.east span').innerText(), 'Scanning');
    const left = () => page.locator('.rover.west').evaluate(el => el.style.left);
    const before = await left();
    await page.click('#view');
    assert.notEqual(await left(), before);
    assert.equal(await page.locator('#view').getAttribute('aria-pressed'), 'true');
    await page.locator('canvas').evaluate(el => el.dispatchEvent(new Event('webglcontextlost')));
    assert(await page.locator('canvas').evaluate(el => !!el.getContext('2d')));
    await page.click('[data-delay="0"]');
    assert.equal(await page.locator('#overlap').innerText(), '0');
  });
});

test('offline playback, all timings, keyboard controls, sharing and language round trips', async () => {
  await browserTest(false, async page => {
    const text = selector => page.locator(selector).innerText();
    await page.goto(home + '?delay=-8&tick=bad');
    assert.equal(await text('#current'), '20');
    assert(await page.locator('#view').isHidden());
    for (const {delay, passed, overlap, ticks} of data.runs) {
      await page.locator('#delay').evaluate((input, n) => {
        input.value = n;
        input.dispatchEvent(new Event('input'));
      }, delay);
      assert.equal(await text('#overlap'), String(overlap));
      assert.equal(await text('#total'), String(ticks));
      assert.equal(await page.locator('#verdict').getAttribute('data-pass'), String(passed));
    }
    await page.click('#evidence');
    assert.equal(await text('#current'), '26');
    await page.click('[data-delay="6"]');
    await page.click('#evidence');
    assert.equal(await text('#current'), '20');
    await page.press('#time', 'ArrowRight');
    assert.equal(await text('#current'), '21');
    await page.click('#share');
    const copied = await page.evaluate(() => window.copied);
    assert.equal(copied, 'https://42tr.github.io/3dbox4agent/?delay=6&tick=21&view=top');
    await page.click('#lang');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.equal(await text('#current'), '21');
    assert.equal(await text('#delay-value'), '6 步');
    for (const width of [320,375,768,820,900,1280]) {
      await page.setViewportSize({width, height:800});
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow at ' + width);
    }
    await page.click('#lang');
    assert.equal(await text('#current'), '21');
    await page.click('#copy');
    assert.match(await page.evaluate(() => window.copied), /npm ci\nnpm run demo$/);
    await page.evaluate(() => {window.deny = true;});
    await page.click('#share');
    assert.equal(await page.locator('textarea').inputValue(), copied);
    await page.keyboard.press('Escape');
    await page.click('#restart');
    await page.waitForFunction(() => Number(document.querySelector('#time').value) > 0);
    await page.click('#play');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Play');
    await page.press('#time', 'End');
    assert.equal(await text('#current'), '43');
    assert.match(await text('#caption'), /Dock verified/);
  });
});
