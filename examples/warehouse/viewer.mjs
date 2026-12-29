import {runs, racks} from './replays.json';
import {createScene} from './scene.mjs';

const $ = selector => document.querySelector(selector);
const t = (en, cn) => document.documentElement.lang === 'en' ? en : cn;
const params = new URLSearchParams(location.search);
function parameter(key, fallback, max) {
  const raw = params.get(key);
  return /^\d+$/.test(raw) && Number(raw) <= max ? Number(raw) : fallback;
}
let run = runs[parameter('delay', 0, runs.length - 1)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const autoplay = !params.has('tick') && !params.has('delay') && !reduced.matches;
const firstScanTick = 12, scanSpan = 20;
let cursor = parameter('tick', autoplay ? 5 : 20, run.ticks);
let top = params.get('view') === 'top';
const time = $('#time'), delay = $('#delay'), play = $('#play'), view = $('#view');
const labels = [$('.rover.west'), $('.rover.east')];
const lang = $('#lang');
const alt = new URL(lang.href, location.href);
if (location.protocol === 'file:') {
  alt.pathname += 'index.html';
  $('#garden').href += 'index.html';
}

// A top-down view of exactly the same samples for browsers without WebGL 2.
function plan(canvas) {
  const ctx = canvas.getContext('2d');
  let scale, x, z;
  function resize() {
    const {clientWidth: w, clientHeight: h} = canvas;
    const pixel = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * pixel;
    canvas.height = h * pixel;
    scale = Math.min(w / 48, h / 38);
    x = w / 2 - 50 * scale;
    z = h / 2 - 50 * scale;
    ctx.setTransform(scale * pixel, 0, 0, scale * pixel, x * pixel, z * pixel);
  }
  function draw(frame, headings) {
    ctx.fillStyle = '#dae4ed';
    ctx.fillRect(28, 33.5, 44, 33);
    ctx.fillStyle = '#879bb1';
    for (const [cx, cz, w, d] of racks) {
      ctx.fillRect(cx - w / 2, cz - d / 2, w, d);
      for (let k = 0; k < 4; k++) {
        ctx.fillStyle = '#e2b47a';
        ctx.fillRect(cx - w / 2 + .3, cz - d / 2 + k * d / 4 + .3, w - .6, d / 4 - .6);
      }
      ctx.fillStyle = '#879bb1';
    }
    ctx.fillRect(46.5, 53, 7, 6);
    return [0, 2].map((k, i) => {
      const tint = i ? '#eb5d19' : '#2962de';
      ctx.beginPath();
      for (const row of run.positions) ctx.lineTo(row[k], row[k+1]);
      ctx.strokeStyle = tint;
      ctx.lineWidth = .24;
      ctx.stroke();
      ctx.save();
      ctx.translate(frame[k], frame[k+1]);
      ctx.rotate(-headings[i]);
      ctx.fillStyle = tint;
      ctx.fillRect(-1.9, -1.2, 3.8, 2.4);
      ctx.fillStyle = '#fff';
      ctx.fillRect(.7, -.9, .7, 1.8);
      ctx.restore();
      return [x + frame[k] * scale, z + (frame[k+1] - 2.4) * scale];
    });
  }
  return {resize, draw};
}

let scene;
function usePlan() {
  // A canvas with an existing GL context cannot also own a 2D context.
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  $('#world canvas').replaceWith(canvas);
  view.hidden = true;
  top = true;
  scene = plan(canvas);
  resize();
}
const canvas = $('#world canvas');
if (canvas.getContext('webgl2', {antialias:true, alpha:true})) {
  try {
    scene = createScene(canvas);
    canvas.addEventListener('webglcontextlost', usePlan, {once:true});
  } catch (error) {
    console.warn('Switching to floor plan', error);
    usePlan();
  }
} else usePlan();

function resize() {
  scene.resize(top);
  view.setAttribute('aria-pressed', String(top));
  $('#view span').textContent = top ? t('3D view', '三维图') : t('Top view', '俯视图');
  draw();
}
function shareURL(base) {
  const url = new URL(base);
  url.searchParams.set('delay', run.delay);
  url.searchParams.set('tick', Math.floor(cursor));
  if (top) url.searchParams.set('view', 'top');
  return url.href;
}
function fill(range, value) {
  range.value = value;
  range.style.setProperty('--pct', (100 * value / range.max) + '%');
}
function heading(tick, offset) {
  for (let i = Math.min(tick + 1, run.ticks); i > 0; i--) {
    const a = run.positions[i - 1], b = run.positions[i];
    const dx = b[offset] - a[offset], dz = b[offset + 1] - a[offset + 1];
    if (dx || dz) return -Math.atan2(dz, dx);
  }
  return Math.PI / 2;
}

function activity(i, tick) {
  const [,, dock] = run.work;
  if (run.work[i].includes(tick)) return t('Scanning', '清点中');
  if (tick < run.assigned[i]) return t('Waiting', '等待');
  if (tick < run.work[i][0]) return t('Moving', '行驶中');
  if (i === 1 && tick >= run.assigned[2] && tick < dock[0]) return t('To dock', '前往发货台');
  if (i === 1 && dock.includes(tick)) return t('Verifying', '复查中');
  return t('Done', '完成');
}
function caption(tick) {
  const [west, east, dock] = run.work;
  if (tick === run.ticks) return t('Dock verified. Both routes complete.', '发货台复查完毕，任务结束。');
  if (dock.includes(tick)) return t('East verifies the loading dock.', '东车正在复查发货台。');
  if (tick > run.assigned[2]) return t('Both scans finished. East heads to the dock.', '两区清点完毕，东车前往发货台。');
  if (west.includes(tick) && east.includes(tick)) return t('Both rovers are scanning together.', '两车正在同时清点。');
  if (west.includes(tick)) return t('Only the west rover is scanning.', '此时只有西车在清点。');
  if (east.includes(tick)) return t('Only the east rover is scanning.', '此时只有东车在清点。');
  if (tick < run.assigned[0]) return t('Waiting for the dispatch gate.', '等待派工条件满足。');
  if (tick < run.assigned[1]) return t('West starts first. East waits.', '西车先出发，东车等待。');
  return t('Travel time does not count toward overlap.', '行驶时间不计入共同作业。');
}
function draw() {
  const tick = Math.floor(cursor);
  // Interpolate only the display position. All labels and scores use whole ticks.
  const next = run.positions[Math.min(tick + 1, run.ticks)];
  const frame = run.positions[tick].map((v, i) => v + (next[i] - v) * (cursor - tick));
  const coords = scene.draw(frame, [heading(tick, 0), heading(tick, 2)]);
  labels.forEach((label, i) => {
    label.style.left = coords[i][0] + 'px';
    label.style.top = (coords[i][1] - (top && !view.hidden ? Math.min(canvas.clientHeight * .06, 29) + 4 : 0)) + 'px';
    label.lastElementChild.textContent = activity(i, tick);
  });
  $('#current').textContent = String(tick).padStart(2, '0');
  $('#caption').textContent = caption(tick);
  const clock = $('.scan-clock');
  clock.hidden = tick < firstScanTick || tick >= firstScanTick + scanSpan;
  clock.style.setProperty('--tick', (tick - firstScanTick + .5) / scanSpan * 100 + '%');
  fill(time, tick);
  lang.href = shareURL(alt);
}
function showResult() {
  const {passed, overlap, work, ticks} = run;
  const [west, east] = work;
  const together = west.filter(tick => east.includes(tick));
  $('#verdict').textContent = passed ? t('✓ Passed', '✓ 通过') : t('× Missed', '× 未通过');
  $('#verdict').dataset.pass = passed;
  $('#overlap').textContent = overlap;
  $('#unit').textContent = t(overlap === 1 ? 'tick' : 'ticks', '步');
  $('#finish').textContent = t(`Finish at tick ${ticks}`, `第 ${ticks} 步结束`);
  $('#delay-value').textContent = t(`${run.delay} ${run.delay === 1 ? 'tick' : 'ticks'}`, `${run.delay} 步`);
  $('#total').textContent = ticks;
  time.max = ticks;
  fill(delay, run.delay);
  for (const button of document.querySelectorAll('[data-delay]')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.delay) === run.delay));
  }
  // One cell per inclusive work tick, on the same scale for both tracks.
  for (const [i, key] of ['.west', '.east'].entries()) {
    const track = $('.track' + key);
    const steps = work[i];
    track.querySelector('span').textContent = steps[0] + '–' + steps.at(-1);
    const bar = track.querySelector('i');
    bar.style.left = (steps[0] - firstScanTick) / scanSpan * 100 + '%';
    bar.style.width = steps.length / scanSpan * 100 + '%';
  }
  if (passed) {
    const interval = together.length === 1 ? t(`tick ${together[0]}`, `第 ${together[0]} 步`)
      : t(`ticks ${together[0]}–${together.at(-1)}`, `第 ${together[0]} 至 ${together.at(-1)} 步`);
    $('#result').textContent = t(`Both scan at ${interval}. `, `${interval}同时清点。`) +
      (ticks === runs[0].ticks ? t('Same finish time as starting together.', '总用时与同时发车相同。') :
        t(`The dock check ends ${ticks - runs[0].ticks} ${ticks === runs[0].ticks + 1 ? 'tick' : 'ticks'} later than with no delay.`, `比同时发车晚 ${ticks - runs[0].ticks} 步结束。`));
  } else {
    $('#result').textContent = east[0] < west[0]
      ? t('East finishes before West starts scanning. Try a longer delay.', '西车开始清点时，东车已经做完了。试试让东车晚点出发。')
      : t('West finishes before East starts scanning. Try a shorter delay.', '东车开始清点时，西车已经做完了。试试让东车早点出发。');
  }
  draw();
}

let animation;
function pause() {
  cancelAnimationFrame(animation);
  animation = undefined;
  play.setAttribute('aria-label', t('Play', '播放'));
  $('#play path').setAttribute('d', 'M6 3 21 12 6 21Z');
}
function start(end = run.ticks) {
  pause();
  if (cursor >= end) cursor = 0;
  play.setAttribute('aria-label', t('Pause', '暂停'));
  $('#play path').setAttribute('d', 'M5 4h5v16H5zM14 4h5v16h-5z');
  let previous = performance.now();
  function step(now) {
    cursor = Math.min(end, cursor + Math.max(0, Math.min(150, now - previous)) / 245);
    previous = now;
    draw();
    if (cursor >= end) pause();
    else animation = requestAnimationFrame(step);
  }
  animation = requestAnimationFrame(step);
}
function select(value) {
  pause();
  run = runs[value];
  cursor = Math.min(run.ticks, Math.floor(cursor));
  showResult();
}
delay.oninput = () => select(delay.valueAsNumber);
for (const button of document.querySelectorAll('[data-delay]')) {
  button.onclick = () => select(Number(button.dataset.delay));
}
time.oninput = () => {pause(); cursor = time.valueAsNumber; draw();};
play.onclick = () => animation === undefined ? start() : pause();
view.onclick = () => {top = !top; resize();};
$('#restart').onclick = () => {cursor = 0; start();};
$('#evidence').onclick = () => {
  pause();
  const [west, east] = run.work;
  const meeting = Math.max(west[0], east[0]);
  cursor = reduced.matches ? meeting : Math.min(west[0], east[0]) - 2;
  draw();
  if (!reduced.matches) start(meeting);
};
document.addEventListener('visibilitychange', () => {if (document.hidden) pause();});

let timer;
async function copy(text) {
  const feedback = $('#feedback');
  clearTimeout(timer);
  feedback.hidden = false;
  try {
    await navigator.clipboard.writeText(text);
    feedback.textContent = t('Copied to clipboard', '已复制到剪贴板');
    timer = setTimeout(() => {feedback.hidden = true;}, 2500);
  } catch {
    feedback.textContent = t('Select and copy manually', '请手动复制');
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.setAttribute('aria-label', feedback.textContent);
    feedback.append(field);
    field.onblur = () => {feedback.hidden = true;};
    field.onkeydown = e => {if (e.key === 'Escape') field.blur();};
    field.focus();
    field.select();
  }
}
$('#copy').onclick = () => copy($('code').textContent);
$('#share').onclick = () => copy(shareURL($('link[rel=canonical]').href));
resize();
showResult();
new ResizeObserver(resize).observe($('#world'));
if (autoplay) start(21);
