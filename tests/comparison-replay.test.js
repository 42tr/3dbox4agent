'use strict';
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const test = require('node:test');
const engine = require('../src/engine');
const replay = require('../src/replay');

// Export both the full window and a truncated one, before and after advancing
// past a device fault. Enter Python only once per scene.
const exportWindows = `
import json, sys
from comparison import retained_history
data = json.load(sys.stdin)
results = []
for first, last in data['ranges']:
    frames = data['frames'][first:last + 1]
    history = {'frames': frames, 'revision': last, 'truncated': first > 0}
    results.append(retained_history(history, data['config'], frames[-1]['world']))
json.dump(results, sys.stdout)
`;

for (const sceneId of engine.sceneIds) {
  test('Python comparison archives preserve the same-tick fault in ' + sceneId, () => {
    const config = {seed: 42, policy: 'nearest', sceneId, scene: engine.getScene(sceneId)};
    const world = engine.create(config.seed, config.policy, config.scene);
    const frames = [];
    const record = () => frames.push({revision: frames.length, world: engine.snapshot(world)});
    try {
      record();
      while (world.tick < 5 && !world.done) engine.step(world);
      record();
      assert(engine.fault(world));
      record();
      while (world.tick < 350 && !world.done) engine.step(world);
      record();
    } finally {
      engine.disposeWorld(world);
    }
    assert.equal(frames[1].world.tick, frames[2].world.tick);
    const fault = frames[2].world.events.findIndex((event, i) =>
      i >= frames[1].world.events.length && event.kind === 'device_fault');
    assert(fault >= 0);

    const ranges = [[0, 2], [0, 3], [1, 2], [1, 3]];
    const result = spawnSync('python3', ['-c', exportWindows], {
      env: {...process.env, PYTHONPATH: 'sdk/python'},
      input: JSON.stringify({config, frames, ranges}), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const windows = JSON.parse(result.stdout);
    assert.equal(windows.length, ranges.length);
    for (const [index, [first, last]] of ranges.entries()) {
      const {archive, historyTruncated} = windows[index];
      assert.equal(historyTruncated, first > 0);
      assert.deepEqual(archive.coverage, {
        start: first ? 'partial' : 'complete',
        end: frames[last].world.done ? 'finished' : 'unfinished',
        revisionRange: [first, last],
      });
      replay.validateArchive(archive, {createWorld: null}); // Browser reader.
      const loaded = replay.unwrapArchive(archive);
      assert.equal(loaded.truncated, historyTruncated);
      assert.equal(loaded.archive.frames.length, last - first + 1);
      const target = replay.locateEvent(loaded.archive.frames, fault).index;
      assert.equal(target, 2 - first);
      const event = loaded.archive.frames[target].events[fault];
      assert.equal(event.kind, 'device_fault');
      assert.equal(event.agentId, frames[2].world.events[fault].agentId);
    }
  });
}
