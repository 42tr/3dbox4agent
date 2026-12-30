# 场景、实验与回放

新打开的 Console 工作台默认载入[日晷花园迷宫](../output/garden-maze-workbench.png)。点击 **开始运行** 只会派工，巡游车在南门等待方向和距离指令。可以用右侧的 **定向移动** 逐段驾驶，到站后在 **已分配任务** 中点 **提交当前位置作业**。

刷新工作台会自动恢复当前标签页的会话。遇到短暂的连接故障，工作台会自动重试。如果刷新时还没收到创建结果，工作台会用原请求找回会话。若世界服务确认原会话已结束，工作台会按保存的配置新建一个暂停的世界，从 T+0 开始。主动选择 **断开连接** 后，刷新仍会保持断开。

在 **运行设置 → 任务场景** 中可选择其他场景、种子和执行方式。点击 **应用并重新开始** 后，World 服务会创建新世界，推进仿真并提供快照。

要把搭建好的场景加入下拉列表，在场景编辑器点 **文件 → 保存为任务场景**。可在 **我的任务场景** 中切换已保存的世界任务和无人机训练场。详见[保存和切换任务场景](scene-builder.md#保存和切换任务场景)。

要让外部 Agent 测试当前世界，打开 [**Agent 接入**](mcp-agent-guide.md)，选择一次性邀请或已配置的 MCP。所有内置场景以及本机保存的世界都能独立测试。选择无人机训练场时，在路线预览下方复制独立练习提示词。

## 场景入口

| 想验证的行为 | 场景或配置 |
| --- | --- |
| 从南门出发，依次探访五个地标并走出北门 | [日晷花园迷宫](scene-builder.md#日晷花园迷宫) · `garden-maze-v1`（工作台和内置 Runner 实验默认，256 × 256 米） |
| 北侧巡检、西侧领取备件、东侧维修 | 现代工业园区 · `industrial-park-v2`（224 × 224 米） |
| 两张维修工单同时争用一辆运输车和最后一件备件 | [园区双工单争用](industrial-park-domain.md#双工单争用) · `industrial-park-contention-v1` |
| 从缺件记录补入一件备件，比较两张工单的等待和验收 | [缺件后补货续跑](industrial-park-domain.md#缺件后补货续跑) · 同一场景的补货分支 |
| 旧园区及并行任务 | `industrial-park-v1`、`industrial-park-parallel-v1` |
| 月面设施协作与采样复勘 | `lunar-outpost-v1`、`lunar-sampling-v1` |
| 建设、耗材、热控、运行耗电和中继 | [月面场景配置](../packages/world/scenes)，例如 [设施建设](../packages/world/scenes/lunar-construction.json)、[基础耗电](../packages/world/scenes/lunar-power.json) |
| 水陆空通行、海况扰动、梯队和驻留中继救援 | [水陆空协同](../packages/world/scenes/shore-surface.json)、[海况](../packages/world/scenes/shore-sea-state.json)、[梯队](../packages/world/scenes/shore-echelons.json)、[海岸救援](../packages/world/scenes/shore-rescue.json) |

平坦场景可通过 `worldSize` 指定正方形世界边长（100–256 的整数），坐标原点仍在西北角。省略时为 100；带高度场或水域的场景继续使用原尺寸。回放保留原场景 ID 和尺寸，旧版园区的会话和回放无需迁移。

从工作台顶部进入 **场景搭建**，可以导入 Blender GLB 单模型或整场景、预览并合并 Blender 更新、摆放对象、配置任务并试运行。保存、工程包与服务启动方式见[场景搭建使用说明](scene-builder.md)，后续规划见[用户场景搭建方案](scene-builder-design.md)。

自定义场景可在页面导入 JSON 或 YAML。CLI 可以检查文件并直接运行一次无头运动学仿真：

```sh
node scripts/check-scene.js packages/world/scenes/shore-surface.json
node scripts/run-scene.js packages/world/scenes/shore-surface.json 42 1000 none > shore-run.json
```

`run-scene.js` 的后三个参数依次为种子、最大步数和故障注入步，`none` 表示禁用故障。海岸任务观察可同时提供物理任务点 `waypoint` 和合法接近点 `approachPoint`。到达接近点后，World 仍按实际任务点检查作业距离。

## 多进程与定时实验

启动 World 与 Control 后，可用独立设备和协调器进程运行场景。会话管理、观察和动作的 HTTP 请求都通过 Control：

```sh
python3 packages/agent/python/multi_agent_demo.py \
  --control-url http://127.0.0.1:8789 \
  --scene industrial-park-parallel-v1 --fault none --archive > agent-run.json
```

启用 `--observe-stream` 时，可用 `--url` 或 `BOX_WORLD_URL` 指定 WebSocket 观察流的服务地址。

运行迷宫时，将上面的场景参数改成 `--scene garden-maze-v1` 并保留 `--fault none`。迷宫只有一台巡游车，无法由其他设备接替。示例 Agent 根据局部观察选择方向、记录来路并在死路折返，小车每次只执行一段直线移动。请使用 HTTP 发送方向指令，省略 `--agent-grpc-target`。

使用 Compose 时，打开 Console 的 **实验 → Runner 实验** 选择 Runner 和实验参数，启动后可查看进度、停止或打开回放。命令行也可以直接运行迷宫。

```sh
docker compose run --rm -T runner \
  python3 packages/agent/python/multi_agent_demo.py --scene garden-maze-v1 --fault none --physics rapier --archive > agent-run.json
```

- 使用 `--scene-file` 运行文件场景。使用 `--schedule-plan` 时，由计划提供场景、种子、物理模式、步数上限和扰动，并使用固定步推进。可从[园区扰动计划](../examples/experiments/park-disturbances.json)或[海岸恢复计划](../examples/experiments/shore-sea-recovery.json)开始。
- 可用 `--coordinators 2 --coordinator-fault-tick 50` 测试分片接管，或用 `--coordinator-policy` 加载单协调器策略。完整选项见 runner 的 `--help`。
- 可用 `--auto-rescue --rescue-search` 启用空闲设备的本机巡查救援。驻留中继故障用 `--fault resident`，runner 会分别判断任务是否完成和故障是否恢复。需要原生射线感知时，在原生 World 上同时传入 `--physics rapier --sensor-mode rapier`。

## 人工指挥与回放

- **指挥节点**按当前快照展示指令与分配来源。管理员可在凭据面板签发、轮换或撤销具名节点凭据。
- **任务计划审阅**用于暂停状态下的外部指挥。草稿最多 8 项，确认后逐条提交。世界版本变化、明确拒绝或响应未确认时停止后续请求，已接受的分配可以在任务指挥面板撤回。
- 在 Console 用 **导入回放** 打开浏览器导出文件或带 `--archive` 的 runner 报告，可按帧、步或事件定位。查看报告的历史覆盖范围时，注意保留的第一帧可能晚于会话创建。
- 对有持久快照的会话，可在同一 World 运行时中从指定版本创建分支。日志权限和升级兼容方式见[数据与回放](architecture.md#数据与回放)。
