# 用自己的 Agent 飞训练场

在仓库根目录运行。当前工作区已构建后端。新环境请按[仓库说明](../../README.md)准备依赖，并运行 `npm run build:backend`。脚本启动临时仿真服务，结束时关闭。它不需要登录，成绩保存在本地，不会写入个人训练历史。

## 先验证接入

```sh
node output/drone-agent/run.cjs --route 室内三环入门
```

默认读取[教程训练工程](../indoor-drone-hall.3dtraining)，先飞内置基准，再飞[示例反馈控制器](pilot.cjs)。每次会在终端打印结果目录，打开其中的 `comparison.md` 看每条路线的对照。`baseline.json` 和 `candidate.json` 保留课程指纹、用时、碰撞、漏环、逆向和轨迹偏差等数据。

要用编辑器里的最新布局，在教程结尾点 **下载训练工程**，或在训练模式点 **文件 → 导出训练场**。把文件路径传给 `--bundle`。省略 `--route` 和 `--all` 时使用导出时的当前路线。`--all` 会依次测试工程里的全部路线。

## 接自己的 HTTP Agent

先在一个终端启动[本地示例服务](http-agent.cjs)。它用 [pilot.cjs](pilot.cjs) 生成动作。自己的服务已就绪时可以直接使用自己的地址。

```sh
node output/drone-agent/http-agent.cjs 9000
```

在另一个终端运行以下命令。测试完可在第一个终端用 Ctrl+C 关闭示例服务。

```sh
node output/drone-agent/run.cjs --url http://127.0.0.1:9000/act --route 室内三环入门
node output/drone-agent/run.cjs --url http://127.0.0.1:9000/act --bundle output/indoor-drone-hall.3dtraining --all
```

评测器每 4 步向指定地址 POST 一份 JSON 并等待动作。每步 0.05 仿真秒，单次请求超时 30 秒。请求使用以下字段。

| 字段 | 含义 |
|---|---|
| `runId` | 每轮独立的标识，变化时重置 Agent 内部状态 |
| `stepSeconds` | 本轮动作间隔为 0.2 仿真秒 |
| `course.drone`、`course.timeLimitSeconds` | 机体参数及本轮时限 |
| `state.position`、`state.velocity`、`state.yaw` | 位置、速度、偏航弧度。Y 轴向上，偏航为 0 时朝向负 Z 轴 |
| `state.next`、`state.progress` | 已通过的器材数和器材总数 |
| `state.nextGate` | 目标的中心 `center` 和通过方向 `normal` 等。`id` 为 `finish` 时飞入终点 |
| `state.clearance`、`state.collisions`、`state.misses` | 六向净空、碰撞及漏环次数 |

服务直接返回一个动作 JSON 对象。四个数值轴均在 -1 到 1 之间，分别对应前进、右移、上升、偏航。`slow` 表示慢速。以下示例只展示格式。

```json
{"forward":0.45,"right":0.1,"up":0.2,"yaw":0,"slow":false}
```

这个 URL 需要提供上述动作协议。若使用聊天模型，可在自己的服务里让模型选择目标或纠偏策略，由本地控制器持续计算动作。三环示例请求了 92 次动作，四条路线共 979 次。用时按仿真时钟计算，模型响应延迟需另行记录。

本地 JavaScript 策略也可直接运行。`--policy` 加载受信任的 CommonJS 模块，函数签名为 `async (observation, {course, seed, repeat, runId}) => action`。本地策略能看到完整课程。

```sh
node output/drone-agent/run.cjs --policy output/drone-agent/pilot.cjs --all
```

## 选择要测的能力

- **控制与纠偏**。默认 HTTP 输入包含精确位置和下一目标。先跑三环，再用八方框和十三器材测试转向与连续穿越。移动一个环、改变高度后重新导出，可以检查策略是否依赖固定坐标。
- **视觉感知**。将 `--vision` 加到自己的 HTTP Agent 命令。此时 `state` 只有 `tick` 和 `sensor`，内含采集步、分辨率、相机内参、RGB 与深度。没有可用帧时 `sensor` 为 `null`。不传位置、目标中心、相机世界位姿或器材标注。图像只渲染碰撞几何，详见[传感器格式和 SDK](../../docs/drone-agent-training.md)。示例控制器需要遥测，不能用于视觉模式。内置基准仍使用真值。
- **稳定性**。加 `--repeats 3` 可在相同配置和种子下复测。先看完成率和碰撞、漏环、逆向，再比较已完成轮次的用时。对视觉与遥测策略分别记录结果。

[四条路线的实际对照报告](example/comparison.md)来自本地 HTTP 示例，每条跑一轮。可用[基准数据](example/baseline.json)和[示例数据](example/candidate.json)重新生成。

```sh
npm run eval:compare -- --flights --baseline output/drone-agent/example/baseline.json --candidate output/drone-agent/example/candidate.json --out .3dbox/drone-example-check
```
