'use strict';

// 反馈控制示例。只读当前目标和遥测，不调用内置基准控制器。
// 评测器逐条路线串行执行。每次换场时清空上次的路径状态。
let lastRun, lastGate, points;
const offset = (gate, distance) =>
  gate.center.map((v, i) => v + distance * gate.normal[i]);

module.exports = function act(state, {course, runId = course}) {
  const {drone} = course;
  if (runId !== lastRun) {
    lastRun = runId;
    lastGate = null;
    points = [];
  }
  const {nextGate: gate, position, velocity, yaw} = state;
  if (!gate) return {forward: 0, right: 0, up: 0, yaw: 0, slow: false};
  if (lastGate?.id !== gate.id) {
    // 穿过上一扇门后留出转向距离，再从下一扇门的入口侧对准。
    points = lastGate ? [offset(lastGate, 1.35)] : [];
    if (gate.id === 'finish') points.push(gate.center);
    else points.push(offset(gate, -1.35), offset(gate, 1.35));
    lastGate = gate;
  }

  const error = () => points[0].map((v, i) => v - position[i]);
  if (points.length > 1 && Math.hypot(...error()) < 0.22) points.shift();
  const wish = error().map((d, i) => 1.6 * d - 0.15 * velocity[i]);
  const speed = Math.min(2.6, drone.maxSpeed);
  const scale = speed / Math.max(speed, Math.hypot(...wish)) / drone.maxSpeed;
  const [x, y, z] = wish.map(v => v * scale);
  const s = Math.sin(yaw), c = Math.cos(yaw);
  return {forward: s*x - c*z, right: c*x + s*z, up: y, yaw: 0, slow: false};
};
