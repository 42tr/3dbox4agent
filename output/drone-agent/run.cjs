'use strict';

// Run from the repository root. No persistent deployment, login or model API key needed.
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {parseArgs} = require('node:util');
const {startEvaluationServer} = require('../../scripts/lib/evaluation-server');
const {evaluate} = require('../../scripts/evaluate-drone');
const {compareFlights, markdown} = require('../../packages/control/src/evaluation-report');
const {importTrainingBundle} = require('../../packages/scene-core/src/training-bundle');
const {activate, routes, routeName} = require('../../packages/scene-core/src/training-routes');
const {activeDraft} = require('../../packages/world/src/drone-training/scene-course');

const stepTicks = 4;
const text = {type: 'string'}, flag = {type: 'boolean'};
const usage = 'node output/drone-agent/run.cjs [--bundle FILE.3dtraining] [--route 名称 | --all] [--policy FILE.cjs | --url URL [--vision]] [--repeats 1..10] [--out 新目录]';

async function loadCourses(opts) {
  const file = opts.bundle || path.join(__dirname, '../indoor-drone-hall.3dtraining');
  const {draft: {scene}} = await importTrainingBundle(fs.readFileSync(file));
  const all = routes(scene);
  const chosen = opts.all ? all.slice().sort((a,b) => a.gates.length - b.gates.length)
    : opts.route !== undefined ? all.filter(t => routeName(t) === opts.route) : all.slice(0,1);
  if (!chosen.length) throw Error('找不到路线。可选路线有 ' + all.map(routeName).join('、'));
  return chosen.map(t => {
    activate(scene, t.courseId);
    return {draft: activeDraft(scene)};
  });
}

function checkAction(action) {
  const valid = (k,v) => k === 'slow' ? typeof v === 'boolean' :
    ['forward','right','up','yaw'].includes(k) && Number.isFinite(v) && Math.abs(v) <= 1;
  if (!action || typeof action !== 'object' || !Object.keys(action).length ||
      !Object.entries(action).every(([k,v]) => valid(k,v))) {
    throw Error('Agent 应直接返回动作对象，四个轴范围为 [-1, 1]，slow 为布尔值');
  }
  return action;
}

// Only forward selected fields. World credentials, course files and annotations stay local.
function httpPolicy(endpoint, vision) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw Error('请使用 HTTP(S) 动作接口地址');
  return async (obs, {course, runId}) => {
    const {drone, timeLimitSeconds} = course;
    const message = {runId, stepSeconds: stepTicks / 20, course: {drone, timeLimitSeconds}};
    if (vision) {
      const s = obs.sensor;
      message.state = {tick: obs.tick, sensor: s ? {resolution: s.resolution,
        intrinsics: s.intrinsics, capturedTick: s.capturedTick, rgb: s.rgb, depth: s.depth} : null};
    } else {
      const {tick, elapsed, position, velocity, yaw, next, progress, nextGate,
        clearance, collisions, misses, wrongDirection, wrongOrder} = obs;
      message.state = {tick, elapsed, position, velocity, yaw, next, progress, nextGate,
        clearance, collisions, misses, wrongDirection, wrongOrder};
    }
    const response = await fetch(url, {method: 'POST', redirect: 'error',
      headers: {'content-type': 'application/json'}, body: JSON.stringify(message),
      signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw Error('Agent HTTP ' + response.status);
    return response.json();
  };
}

async function main() {
  const {values: opts} = parseArgs({options: {help: flag, bundle: text, route: text, all: flag,
    url: text, policy: text, vision: flag, repeats: text, out: text}});
  if (opts.help) return console.log(usage);
  if ((opts.all && opts.route !== undefined) || (opts.url && opts.policy) ||
      (opts.vision && !opts.url) || Object.values(opts).includes('')) throw Error(usage);
  const courses = await loadCourses(opts);
  const repeats = Number(opts.repeats ?? 1);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10 || courses.length * repeats > 256)
    throw Error('每条路线可重复 1 到 10 次，总次数不能超过 256');
  const source = opts.url ? null : require.resolve(opts.policy ? path.resolve(opts.policy) : './pilot.cjs');
  const decide = source ? require(source) : httpPolicy(opts.url, opts.vision);
  if (typeof decide !== 'function') throw Error('策略模块需要导出一个函数');
  const folder = opts.out || path.join('.3dbox', 'drone-agent-' + randomUUID().slice(0,8));
  if (fs.existsSync(folder)) throw Error('报告目录已存在，请换一个新目录');
  fs.mkdirSync(path.dirname(folder), {recursive: true});
  fs.mkdirSync(folder);
  console.log('报告目录', folder);
  const save = (file, data) => fs.writeFileSync(path.join(folder, file),
    typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
  const service = await startEvaluationServer();
  try {
    const config = {baseUrl: service.world.base, courses, record: false, seeds: [1], repeats,
      stepTicks, maxTicks: 5000, observations: Boolean(opts.vision)};
    const runIds = new WeakMap();
    let calls = 0;
    const policy = async (obs, ctx) => {
      if (!runIds.has(ctx.course)) {
        runIds.set(ctx.course, randomUUID());
        console.log('正在测试', ctx.course.name, ctx.repeat + 1, '/', repeats);
      }
      calls++;
      return checkAction(await decide(obs, {...ctx, runId: runIds.get(ctx.course)}));
    };
    console.log('正在运行内置基准，共', courses.length, '条路线');
    const baseline = await evaluate(config);
    save('baseline.json', baseline);
    const check = result => {
      const failed = result.results.find(row => row.outcome === 'error');
      if (failed) throw Error(courses[failed.courseIndex].draft.name + ' · ' + failed.error);
    };
    check(baseline);
    const candidate = await evaluate({...config, policy});
    if (source) candidate.policySha256 = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    candidate.adapter = {mode: source ? 'local' : opts.vision ? 'http-rgbd' : 'http-telemetry', calls};
    save('candidate.json', candidate);
    const report = compareFlights(baseline, candidate);
    save('comparison.json', report);
    save('comparison.md', markdown(report));
    check(candidate);
    console.table(candidate.results.map((r,i) => ({路线: r.courseName, 轮次: r.repeat + 1, 结果: r.outcome,
      基准秒: baseline.results[i].seconds, 实际秒: r.seconds, 碰撞: r.collisions, 漏环: r.misses, 逆向: r.wrongDirection})));
    console.log('完成', candidate.summary.completed, '/', candidate.summary.attempts, '，请求动作', calls, '次');
    if (['incomplete','error'].includes(report.status)) throw Error('对照不完整，请检查 comparison.md');
  } finally { await service.close(); }
}

main().catch(error => {
  console.error(error.message === 'control_build_required' ? '请先执行 npm run build:backend' : error.message);
  process.exitCode = 1;
});
