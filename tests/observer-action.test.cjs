'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {test} = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const html = readFileSync('packages/console/src/app.html', 'utf8');
const mission = readFileSync('packages/console/src/mission-control.tsx', 'utf8');
const adapter = html.match(/openRunnerObserver:([^\n]+),\n/)[1];
const join = html.slice(html.indexOf('async function joinObserver('), html.indexOf("$('observerfile').onchange"));
const linked = mission.slice(mission.indexOf('async function openLinkedRun('), mission.indexOf('\n}', mission.indexOf('async function openLinkedRun(')) + 2);

function fixture() {
  const elements = new Map();
  const calls = {verify: [], streams: [], stops: 0};
  const scene = {id: 'scene', name: 'Scene'};
  const history = {sessionId: 'B', revision: 0, frames: [{revision: 0, world: {seed: 1}}]};
  const noop = () => {};
  const context = vm.createContext({
    remoteId: null, remoteObserver: false, busy: false, catalogBusy: false, epoch: 1,
    timer: null, pollTimer: null, replayLoadEpoch: 0, worldConfig: {}, park: null,
    render: noop, $: id => {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
    window: {SandboxSceneReleases: {verify: async packet => {calls.verify.push(packet); return packet;}}},
    SandboxObserverAccess: {validate: value => value}, E: {normalizeScene: value => value},
    SandboxRecordingContext: {fromSession: () => null}, SandboxReplay: {validateArchive: noop},
    request: async () => ({role: 'observer', sessionId: 'B', scene}),
    readServerHistory: async () => history,
    clearInterval: noop, clearTimeout: noop, stopReplayPlayback: noop,
    stopStream: () => calls.stops++, resetJournal: noop, clearScheduleAudit: noop,
    useRecordingContext: noop, updateViews: noop, applyRemote: noop, schedulePoll: noop,
    startStream: id => calls.streams.push(id),
    snapshot: {remoteSession: false, selected: 'global'},
  });
  vm.runInContext(join, context);
  context.actions = {openRunnerObserver: vm.runInContext(`(${adapter})`, context)};
  vm.runInContext(ts.transpile(linked, {target: ts.ScriptTarget.ES2022}), context);
  return {context, calls, access: {sessionId: 'B', observerToken: 'read-only'}};
}

test('run link forwards signal and runId without treating the signal as a scene release', async () => {
  const {context: c, calls, access} = fixture();
  const signal = new AbortController().signal;
  let requestSignal, historySignal;
  const request = c.request, history = c.readServerHistory;
  c.request = (...args) => {requestSignal = args[4]; return request(...args);};
  c.readServerHistory = (...args) => {historySignal = args[2]; return history(...args);};
  await c.openLinkedRun('observer', async () => access, signal, 'run-B');
  assert.equal(requestSignal, signal);
  assert.equal(historySignal, signal);
  assert.equal(c.observerRunId, 'run-B');
  assert.deepEqual(calls.verify, []);
  assert.deepEqual(calls.streams, ['B']);
});

test('Runner accepts plain access and verifies actual published scene packets', async () => {
  for (const published of [false, true]) {
    const {context: c, calls, access} = fixture();
    const packet = {document: {id: 'scene'}};
    await c.actions.openRunnerObserver(access, published ? {sceneRuntime: packet} : undefined);
    assert.deepEqual(calls.verify, published ? [packet] : []);
    assert.equal(c.observerRunId, undefined);
    assert.equal(c.activeSceneRuntime, published ? packet : null);
  }
});

test('panel callbacks preserve Runner scene packets and Agent run identity', async () => {
  for (const [panel, value] of [['RunnerPanel', {document: {id: 'scene'}}], ['AgentRunPanel', 'run-B']]) {
    const {context: c, calls, access} = fixture();
    c.closeTools = () => {};
    let selectedPane;
    c.selectTrace = pane => { selectedPane = pane; };
    const line = mission.split('\n').find(line => line.includes(`<${panel} `));
    const callback = line.match(/openObserver=\{(async .*?)\}\//)[1];
    await vm.runInContext(ts.transpile(`(${callback})`, {target: ts.ScriptTarget.ES2022}), c)(access, value);
    assert.equal(c.observerRunId, panel === 'AgentRunPanel' ? value : undefined);
    assert.equal(selectedPane, panel === 'AgentRunPanel' ? 'agent' : undefined);
    assert.deepEqual(calls.verify, panel === 'RunnerPanel' ? [value] : []);
  }
});

test('mismatched published scene does not replace a session or start a stream', async () => {
  const {context: c, calls, access} = fixture();
  await assert.rejects(c.actions.openRunnerObserver(access, {sceneRuntime: {document: {id: 'other'}}}), /发布版本不匹配/);
  assert.equal(c.remoteId, null);
  assert.equal(calls.stops, 0);
  assert.deepEqual(calls.streams, []);
});

test('linked observer can switch A to B, but cannot replace a writable session', async () => {
  for (const observer of [true, false]) {
    const {context: c, calls, access} = fixture();
    c.remoteId = 'A'; c.remoteObserver = observer;
    c.snapshot.remoteSession = true; c.snapshot.observer = observer;
    const operation = c.openLinkedRun('observer', async () => access, new AbortController().signal, 'run-B');
    if (observer) {
      await operation;
      assert.equal(c.remoteId, 'B');
      assert.equal(c.observerRunId, 'run-B');
      assert.equal(calls.stops, 1);
    } else {
      await assert.rejects(operation, /请先断开/);
      assert.equal(c.remoteId, 'A');
      assert.equal(calls.stops, 0);
    }
  }
});

test('aborted or superseded history read cannot commit or start a stale stream', async () => {
  for (const cancel of [true, false]) {
    const {context: c, calls, access} = fixture();
    c.remoteId = 'A'; c.remoteObserver = true;
    const controller = new AbortController();
    const original = c.readServerHistory;
    let release, started;
    const ready = new Promise(resolve => {started = resolve;});
    c.readServerHistory = async () => {started(); await new Promise(resolve => {release = resolve;}); return original();};
    const operation = c.actions.openRunnerObserver(access, {signal: controller.signal, runId: 'run-B'});
    await ready;
    if (cancel) controller.abort();
    else {c.epoch++; c.remoteId = 'C';}
    release();
    await assert.rejects(operation, cancel ? /aborted/ : /已切换/);
    assert.equal(c.remoteId, cancel ? 'A' : 'C');
    assert.equal(calls.stops, 0);
    assert.deepEqual(calls.streams, []);
  }
});

test('manual import still joins directly and cannot replace an existing session', async () => {
  const {context: c, calls, access} = fixture();
  await c.joinObserver(access);
  assert.equal(c.remoteId, 'B');
  assert.equal(c.observerRunId, undefined);
  await assert.rejects(c.joinObserver(access), /请先退出/);
  assert.deepEqual(calls.verify, []);
});
