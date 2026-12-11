'use strict';
const assert = require('node:assert/strict');
const E = require('../src/engine');
const P = require('../server/rust-physics');
const Replay = require('../src/replay');
const { bind } = require('./native-task-frame-support');

module.exports = function runAdvanceScenarios({ bindings, bound, manualActions = false, syncRoadblocks = false }) {
  const caseFilter = process.env.BOX_TASK_FRAME_CASE;
  let frames = 0,
    scenarios = 0;
  const outcomes = [],
    events = new Set();
  function fixture(metric) {
    const s = E.getScene('lunar-outpost-v1');
    s.obstacles = [{ id: 'shed', x: 40, y: 35, w: 5, h: 15, height: 8 }];
    s.navigation = metric;
    s.riskNavigation = 'avoid';
    s.riskZones = [{ id: 'risk', name: 'Risk', x: 50, y: 0, w: 4, h: 15 }];
    s.terrain = [{ id: 'soil', name: 'Soil', x: 20, y: 20, w: 40, h: 40, speedFactor: 0.7, energyFactor: 1.4 }];
    s.agents = [
      {
        role: 'worker',
        label: 'Worker',
        count: 3,
        mobility: 'ground',
        capabilities: ['inspect', 'confirm', 'sample', 'deliver', 'repair', 'verify'],
        speed: 3,
      },
      { role: 'scout', label: 'Scout', count: 1, mobility: 'air', capabilities: ['inspect'], speed: 4 },
    ];
    s.resource = { warehouse: [20, 80], site: [75, 50] };
    s.chargingStation = [90, 90];
    s.tasks = [
      ['inspect', 'detect', 'inspect', [], [75, 50]],
      ['sample', 'sample', 'sample', ['inspect'], [80, 70]],
      ['confirm', 'confirm', 'confirm', ['inspect'], [75, 50]],
      ['deliver', 'deliver', 'deliver', ['confirm'], [75, 50]],
      ['repair', 'repair', 'repair', ['deliver'], [75, 50]],
      ['verify', 'verify', 'verify', ['repair'], [75, 50]],
    ].map(([id, behavior, capability, dependsOn, target]) => ({
      id,
      name: id,
      role: 'worker',
      behavior,
      capability,
      dependsOn,
      target,
      duration: 3,
    }));
    Object.assign(s.communication, { range: 500, delay: 3, ttl: 40, lossRate: 0, bytesPerTick: 4096 });
    return s;
  }
  function pair(scene, options, prepare = () => {}) {
    const worlds = [E.create(42, 'nearest', scene, options), E.create(42, 'nearest', scene, options)];
    worlds.forEach(prepare);
    const physics = worlds.map((w) => (w.physicsMode === 'rapier' ? P.createPhysics(w) : null));
    for (let i = 0; i < 2; i++) if (physics[i] && options.ray) E.bindRaySensors(worlds[i], physics[i]);
    const stores = worlds.map((w, i) => bind(w, physics[i], bindings(i)));
    return {
      worlds,
      physics,
      stores,
      close() {
        worlds.forEach(E.disposeWorld);
        physics.forEach((p) => p?.free());
      },
    };
  }
  function compare(v) {
    const [a, b] = v.worlds;
    assert.deepEqual(
      E.snapshot(b),
      E.snapshot(a),
      `${b.sceneId}/${b.dispatchMode}/${b.executionMode}/${b.physicsMode}/${b.tick}`,
    );
    for (const actor of a.agents) assert.deepEqual(E.observe(b, actor.id), E.observe(a, actor.id));
    assert.deepEqual(E.coordinatorObservation(b), E.coordinatorObservation(a));
    if (v.physics[0])
      assert.deepEqual(
        a.agents.map((x) => v.physics[0].lidar(x, 1.5, 8, 100)),
        b.agents.map((x) => v.physics[1].lidar(x, 1.5, 8, 100)),
      );
  }
  function both(v, operation) {
    const a = operation(v.worlds[0]),
      b = operation(v.worlds[1]);
    assert.deepEqual(b, a);
    assert(a.ok, JSON.stringify(a));
    if (syncRoadblocks) v.physics[0]?.syncRoadblocks(v.worlds[0].roadblocks || []);
    compare(v);
  }
  function bot(w) {
    for (const a of w.agents) {
      if (
        a.status !== 'assigned' ||
        a.disabled ||
        w.actions.some((x) => x.agentId === a.id && ['pending', 'accepted'].includes(x.status))
      )
        continue;
      const t = E.observe(w, a.id).assignedTasks.find((t) => t.status === 'active');
      if (!t) continue;
      const primitive = w.executionMode === 'primitive';
      let type = primitive ? (t.withinReach ? 'work_task' : 'move') : 'execute_task';
      assert(
        E.submitAction(w, a.id, {
          requestId: `bot-${a.id}-${w.tick}`,
          type,
          targetTick: w.tick + 1,
          expiresTick: w.tick + 100,
          ...(type === 'move' ? { target: { x: t.waypoint[0], y: t.waypoint[1] } } : { taskId: t.id }),
        }).ok,
      );
    }
  }
  function allocate(w) {
    if (!['external', 'networked_external', 'networked_reported'].includes(w.dispatchMode)) return;
    for (const task of E.coordinatorObservation(w).tasks) {
      const fresh = E.coordinatorObservation(w).tasks.find((t) => t.id === task.id),
        a = fresh?.candidates[0];
      if (a)
        assert(
          E.submitExternalDecision(w, {
            requestId: `dispatch-${task.id}-${w.tick}`,
            taskId: task.id,
            agentId: a.id,
            observedTick: w.tick,
          }).ok,
        );
    }
  }
  function step(v) {
    E.step(v.worlds[0], v.physics[0]);
    E.step(v.worlds[1], v.physics[1]);
    compare(v);
    frames++;
    for (const e of v.worlds[1].events) events.add(e.kind);
  }
  for (const metric of ['distance', 'time', 'energy'])
    for (const executionMode of ['auto', 'agent', 'primitive'])
      for (const dispatchMode of ['rule', 'networked', 'external', 'networked_external', 'networked_reported'])
        for (const physicsMode of ['kinematic', 'rapier']) {
          if (manualActions && process.env.BOX_ACTION_FRAME_SUITE === 'manual') continue;
          if (caseFilter && caseFilter !== `${metric}/${executionMode}/${dispatchMode}/${physicsMode}`) continue;
          const scene = fixture(metric),
            v = pair(scene, {
              executionMode,
              dispatchMode,
              physicsMode,
              ray: physicsMode === 'rapier' && metric === 'energy',
            }),
            w = v.worlds[1],
            history = [E.snapshot(w)];
          try {
            compare(v);
            for (let i = 0; i < 650 && !w.done; i++) {
              if (i === 5)
                both(v, (s) => {
                  const prior = s.dispatchMode;
                  E.setDispatchMode(s, 'external');
                  const r = E.proposeSurvey(s, {
                    requestId: 'extra',
                    observedTick: s.tick,
                    task: {
                      id: 'extra',
                      name: 'Extra',
                      role: 'worker',
                      target: [60, 70],
                      duration: 2,
                      dependsOn: ['inspect'],
                      priority: 10,
                    },
                  });
                  E.setDispatchMode(s, prior);
                  return r;
                });
              if (i === 8) both(v, (s) => E.injectTerrainEffect(s, 'soil', 7));
              if (i === 12) both(v, (s) => E.interruptCommunication(s, 'worker-2', 5));
              if (i === 20) both(v, (s) => E.injectRoadblock(s, { x: 92, y: 0, w: 4, h: 10 }, 5));
              for (const s of v.worlds) {
                allocate(s);
                if (executionMode !== 'auto') bot(s);
              }
              compare(v);
              step(v);
              history.push(E.snapshot(w));
            }
            if (!w.done || w.failed)
              console.error(
                JSON.stringify({
                  case: `${metric}/${executionMode}/${dispatchMode}/${physicsMode}`,
                  legacy: { tick: v.worlds[0].tick, done: v.worlds[0].done, failed: v.worlds[0].failed },
                  tick: w.tick,
                  done: w.done,
                  failed: w.failed,
                  tasks: w.tasks,
                  actors: w.agents,
                  actions: w.actions.slice(-15),
                  events: w.events.slice(-30),
                }),
              );
            assert(w.done && !w.failed, `${metric}/${executionMode}/${dispatchMode}/${physicsMode} must complete`);
            assert.equal(w.tasks.filter((t) => t.status === 'done').length, 7);
            assert(
              Replay.validateArchive({
                format: '3dbox-prototype-v1',
                config: { seed: 42, policy: 'nearest', sceneId: scene.id, scene },
                frames: history,
              }),
            );
            assert.equal(v.stores[0].control[bound](), false);
            assert.equal(v.stores[1].control[bound](), true);
            outcomes.push({ metric, executionMode, dispatchMode, physicsMode, tick: w.tick });
            scenarios++;
          } finally {
            v.close();
          }
        }
  if (!caseFilter) {
    if (manualActions)
      for (const physical of ['kinematic', 'geometry', 'rapier'])
        for (const metric of ['distance', 'time', 'energy'])
          for (const blocked of [false, true]) {
            const scene = fixture(metric);
            scene.obstacles = blocked ? [{ id: 'scan-wall', x: 58, y: 48, w: 1, h: 4, height: 8 }] : [];
            scene.terrain = [];
            scene.riskZones = [];
            scene.resource = { warehouse: [20, 30], site: [60, 50] };
            scene.agents = Array.from({ length: 5 }, (_, i) => ({
              role: 'actor' + i,
              label: 'Actor' + i,
              count: 1,
              mobility: 'ground',
              capabilities: ['inspect'],
              speed: 3,
              ...(i === 2 ? { moveEnergyPerUnit: 1.1 } : {}),
              ...(i === 3 ? { workEnergyPerTick: 5 } : {}),
            }));
            scene.tasks = [
              {
                id: 'work',
                name: 'Work',
                role: 'actor0',
                capability: 'inspect',
                behavior: 'survey',
                target: [24, 34],
                duration: 2,
                dependsOn: [],
              },
            ];
            const v = pair(
              scene,
              {
                physicsMode: physical === 'kinematic' ? 'kinematic' : 'rapier',
                dispatchMode: 'external',
                ray: physical === 'rapier',
              },
              (w) => {
                const data = [
                  [20, 30, 76],
                  [20, 32.5, 78],
                  [16, 44, 6],
                  [52, 55, 6],
                  [55, 50, 90],
                ];
                w.agents.forEach((a, i) => Object.assign(a, { x: data[i][0], y: data[i][1], battery: data[i][2] }));
              },
            );
            try {
              for (let i = 0; i < 5; i++)
                both(v, (w) =>
                  E.submitAction(w, w.agents[i].id, {
                    requestId: 'manual-' + i,
                    type: i < 2 ? 'charge' : i === 2 ? 'move' : 'scan',
                    targetTick: 1,
                    expiresTick: 100,
                    ...(i === 2 ? { target: { x: 80, y: 44 } } : {}),
                  }),
                );
              const h = [E.snapshot(v.worlds[1])];
              for (let i = 0; i < 5; i++) {
                step(v);
                h.push(E.snapshot(v.worlds[1]));
              }
              const w = v.worlds[1];
              assert.equal(w.actions[0].status, 'completed');
              assert.equal(w.actions[1].status, 'completed');
              assert.equal(w.agents[1].activity.chargeWaiting, 1);
              assert.equal(w.actions[2].reason, 'energy_depleted');
              assert.equal(w.actions[3].reason, 'energy_depleted');
              assert.equal(w.actions[4].status, 'completed');
              assert.equal(w.actions[4].result.kind, blocked ? 'not_detected' : 'anomaly');
              const complete = w.events.filter(
                (e) => e.kind === 'action_completed' && ['manual-0', 'manual-1'].includes(e.requestId),
              );
              assert.deepEqual(
                complete.map((e) => [e.requestId, e.tick]),
                [
                  ['manual-0', 2],
                  ['manual-1', 2],
                ],
              );
              both(v, (w) => E.setDispatchMode(w, 'rule'));
              for (let i = 0; i < 100 && !w.done; i++) {
                step(v);
                h.push(E.snapshot(w));
              }
              assert(w.done && !w.failed);
              assert(
                Replay.validateArchive({
                  format: '3dbox-prototype-v1',
                  config: { seed: 42, policy: 'nearest', sceneId: scene.id, scene },
                  frames: h,
                }),
              );
              scenarios++;
            } finally {
              v.close();
            }
          }
    for (const id of [
      'industrial-park-v1',
      'industrial-park-fixed-sensor-v1',
      'lunar-outpost-v1',
      'shore-coordination-v1',
    ])
      for (const physicsMode of ['kinematic', 'rapier']) {
        const v = pair(E.getScene(id), { dispatchMode: 'rule', physicsMode, ray: physicsMode === 'rapier' });
        try {
          for (let i = 0; i < 1000 && !v.worlds[1].done; i++) step(v);
          assert(v.worlds[1].done);
          scenarios++;
        } finally {
          v.close();
        }
      }
    // Actual route depletion and persistent physical obstruction exercise the batch's
    // terminal branches; these are controlled initial states, not replay fixtures.
    for (const physicsMode of ['kinematic', 'rapier']) {
      const scene = fixture('distance');
      scene.obstacles = [];
      scene.terrain = [];
      scene.riskZones = [];
      scene.agents = [
        {
          role: 'worker',
          label: 'Worker',
          count: 1,
          mobility: 'ground',
          capabilities: ['inspect'],
          speed: 3,
          moveEnergyPerUnit: 1,
        },
      ];
      scene.tasks = [
        {
          id: 'work',
          name: 'Work',
          behavior: 'survey',
          role: 'worker',
          capability: 'inspect',
          target: [90, 24],
          duration: 1,
          dependsOn: [],
        },
      ];
      const v = pair(scene, { physicsMode, dispatchMode: 'external' }, (w) =>
        Object.assign(w.agents[0], { x: 16, y: 24, battery: 6 }),
      );
      try {
        both(v, (w) => E.assign(w, 'work', 'worker-1'));
        for (let i = 0; i < 100 && !v.worlds[1].done; i++) step(v);
        assert(v.worlds[1].events.some((e) => e.kind === 'energy_depleted'));
        assert(v.worlds[1].agents[0].disabled);
        scenarios++;
      } finally {
        v.close();
      }
    }
    {
      const scene = fixture('distance');
      scene.obstacles = [
        { id: 'lower', x: 0, y: 0, w: 100, h: 47.8, height: 8 },
        { id: 'upper', x: 0, y: 52.2, w: 100, h: 47.8, height: 8 },
      ];
      scene.terrain = [];
      scene.riskZones = [];
      scene.agents = [
        { role: 'worker', label: 'Worker', count: 1, mobility: 'ground', capabilities: ['inspect'], speed: 3 },
        { role: 'park', label: 'Parked', count: 1, mobility: 'ground', capabilities: ['park'], speed: 1 },
      ];
      scene.tasks = [
        {
          id: 'work',
          name: 'Work',
          behavior: 'survey',
          role: 'worker',
          capability: 'inspect',
          target: [90, 50],
          duration: 1,
          dependsOn: [],
        },
      ];
      const v = pair(scene, { physicsMode: 'rapier', dispatchMode: 'external' }, (w) => {
        Object.assign(w.agents[0], { x: 10, y: 50 });
        Object.assign(w.agents[1], { x: 45, y: 50 });
      });
      try {
        both(v, (w) => E.assign(w, 'work', 'worker-1'));
        for (let i = 0; i < 200 && !v.worlds[1].done; i++) step(v);
        assert(v.worlds[1].failed);
        assert(v.worlds[1].events.some((e) => e.kind === 'run_failed' && e.reason === 'collision_blocked'));
        scenarios++;
      } finally {
        v.close();
      }
    }
  }
  return { frames, scenarios, outcomes, events };
};
