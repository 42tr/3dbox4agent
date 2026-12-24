# 用一次运输中断比较两个 Agent 版本

本文使用园区运输中断试题。若要在自建场景中可视化设置触发条件、测试巡检决策或多车调度，请用[场景编辑器的 Agent 试题](agent-evaluation/guide.md)。`npm run eval:survey -- --example courtyard` 可直接运行庭院对照。

## 第一次体验

登录 Console 后打开 **实验 → Agent 任务 → 运行两种策略**。系统先检查 World，再创建两个独立的运行。点击「车辆退出」和「车辆接单」，新标签页会打开对应的快照，原工作台保持连接。两次运行即使总步数相同，重新派车也可能相差一步。

控制台服务在内存中保留最近一次示例的进度。同一服务的重复点击共用正在执行的示例。服务重启后从「任务运行」查找已归档记录。临时 Agent 凭据只用于园区 v1 示例，最多同时运行一个世界，单次限时 300 秒，结束后撤销，最迟在签发 10 分钟后过期。示例无需模型、积分或外部账号。

| 现象 | 处理 |
| --- | --- |
| 无法启动 | 检查 Console 是否已配置登录，确认 `/control/world/health` 返回 `ok: true`，检查服务端管理凭据是否一致 |
| 没有空闲 World | 等待现有运行释放名额，或检查部署的会话上限 |
| 归档未就绪 | 在「任务运行」查看进度，归档完成前不提供事件回放。失败的归档不能补造快照 |
| 事件快照已截断 | 仍可查看保留的回放区间，报告跳过缺少快照的差值。检查持久化日志和归档容量 |
| 版本不可用 | 使用生成试题的同一构建，或在新构建中重新发布并创建新批次 |

已有 Agent 接入凭据时，可通过命令行运行入门对照。单容器和多容器部署在宿主机上均可通过 Console 代理访问。分开的本地开发服务可用 Control 的 `http://127.0.0.1:8789/mcp/control` 和 Console 的 `http://127.0.0.1:8780`。令牌取自「Agent 任务 → Agent 接入配置」，仅放入本机环境变量。

```sh
export BOX_MCP_URL=http://127.0.0.1:8787/control/mcp/control
export BOX_CONSOLE_URL=http://127.0.0.1:8787
# 事先通过环境配置 BOX_CONTROL_TOKEN
npm run eval:compare -- --demo --out .3dbox/demo
```

示例超时、报错或收到中断信号时，命令会另用最多 10 秒检查本次创建的运行，取消未完成项并等待释放名额。错误报告的 `cleanup.runs` 记录状态。若服务不可达，按 `unresolved_run_ids` 或 `unresolved_request_ids` 到任务运行记录核对。正式评测批次保留断线续跑能力。

## 本地回归

准备 Node.js 22.13+、Python 3.11+ 和 Rust，在仓库根目录运行以下命令。无需登录已部署的环境，临时 World 与 Control 仅监听本机，使用独立数据目录，结束后清理。

```sh
npm ci
npm run build:backend
npm run eval:compare -- --local --candidate examples/evaluation/nearest.js --repetitions 2 --gate --out .3dbox/check
```

默认基线为参考外部 Agent，默认候选为 [nearest.js](../examples/evaluation/nearest.js)。指定 `--baseline ./old.js --candidate ./new.js` 可比较两个适配器。适配器以当前用户身份在本地的 Node 工作线程中执行，只加载自己信任的代码。示例中的 `selectAgent(task, observation)` 返回设备 ID。需要模型或其他动作时使用[完整适配器协议](leaderboard.md#执行参考策略)和正式批次，准确登记模型与用量。

使用默认配置时省略相应参数。显式传入空字符串或纯空白值（例如脚本中未赋值的 `--candidate "$NEW_AGENT"`）会在创建临时服务前指出参数名并返回 2。可以显式指定相同适配器来核对确定性。

内置套件 `transport-interruption-v2` 运行 42、43、44 三个种子，每个种子默认 1 次，最多 5 次。第 50 步结束时，World 让正在执行 deliver 的车辆退出。若此时未派车，或没有后续重新分配，无法通过中断验收。每次运行固定为运动学、最多 1000 步和 1800 秒。整个命令的默认超时为 600 秒，可用 `--timeout 900` 调整。快速验证可指定 `--suite transport-interruption-v1`，它只运行种子 42，并固定对 vehicle-4 注入故障。

以下负对照会故意让候选策略晚 7 个仿真步接单，预期退出码为 1。

```sh
npm run eval:compare -- --local --suite transport-interruption-v1 --candidate examples/evaluation/delayed.js --gate --out .3dbox/slow
```

每次使用独立的 `--out` 目录，避免覆盖旧报告。目录内 `comparison.md` 用于人工审阅，`comparison.json` 使用 `3dbox-comparison-v1` 格式。本地模式将每次运行的完整可用归档写入 `replays/`。将 JSON 归档导入 Console，在事件列表选择报告中的事件序号，查看对应设备与快照。在线模式的报告使用 Console 链接，打开归档需要登录。

## 自定义运输路线

1. 打开 **场景编辑器 → 本地 → 新建运输中断试题**。这会从内置园区生成一份独立草稿。
2. 修改工程名称，移动仓储点或作业点，也可在右侧输入 X、Z 坐标。初次可把仓储点改为 `[70,102]`。确认、运输、维修和复核任务绑定同一作业点。车辆实际路径由 World 自动规划。
3. 点击 **发布为固定试题**。服务端检查设备、任务、依赖、地图、端点和地面通行。端点间距至少 8 米。当前模板只支持更改名称及这两个端点。校验验证静态通路，实际能否按时派车和完成任务仍由运行结果决定。
4. 发布后，名称、端点和摘要在排行榜公开。选择 **在排行榜创建批次** 可直接选中该版本。相同内容重复发布返回相同 ID，改动后生成新版本。既有批次保留当时的试题、预算和评分指纹。
5. 用 **下载固定试题** 保存可移植 JSON。另一台机器在相同代码版本上可以执行以下命令。CLI 会在隔离服务中重新校验并核对摘要。试题文件不包含 Agent 代码、模型密钥和私有草稿。

```sh
npm run eval:compare -- --local --manifest /path/to/transport-route-xxx.json --candidate examples/evaluation/nearest.js --gate
```

## 已部署服务上的正式批次

登录后在「Agent 任务」签发接入凭据，在 **实验 → 排行榜** 分别登记组合，选择套件、两个版本、重复次数并创建批次。「让 Agent 领取本批次试题」列出批次和组合 ID。先点击的组合是比较基线，可在差异报告中互换。模型与配置由登记人声明，平台不会自动启动外部进程。

每个组合运行一个 Worker。设置 `BOX_CONTROL_TOKEN` 为相应身份的 Agent 令牌，按实际情况设置 `BOX_MCP_URL`。同一身份可按顺序执行两个组合。

```sh
export BOX_EVALUATION_BATCH='替换为批次 ID'
export BOX_EVALUATION_CANDIDATE='替换为旧版组合 ID'
node scripts/leaderboard-worker.js examples/evaluation/nearest.js
export BOX_EVALUATION_CANDIDATE='替换为新版组合 ID'
node scripts/leaderboard-worker.js examples/evaluation/delayed.js
```

输出包含种子、重复序号、尝试次数、待完成数和运行链接。断线后重复原命令，Worker 优先执行该批次正在运行的试题，跳过已结束项。参考适配器恢复时检查已分配设备是否已有待执行或已接受的动作。自定义适配器需自行恢复内部状态。若 World 进程丢失，管理员可在组合详情中补跑平台故障，原成绩记录保留。任务失败、取消和超时不允许通过补跑抹去。

选择两个组合，点击 **按相同种子对比**。也可以读取公开批次导出报告，以下命令无需管理凭据。

```sh
export BOX_CONTROL_URL=http://127.0.0.1:8787/control
export BOX_CONSOLE_URL=http://127.0.0.1:8787
npm run eval:compare -- --batch "$BOX_EVALUATION_BATCH" --baseline "$OLD_ID" --candidate "$NEW_ID" --out .3dbox/board
```

`OLD_ID` 和 `NEW_ID` 分别为基线与候选组合 ID。分开部署时将 `BOX_CONTROL_URL` 改为 Control 根地址。

## 读懂报告与 CI 结果

按种子和重复序号一一配对。差值为候选减基线。重新派车步数取接单事件与故障事件的步数差，同一步内通过事件序号区分先后。总步数单独比较，任一指标增加或验收由通过变为失败都会标记退化。缺少事件、运行未完成、快照截断、环境不一致时给出原因，差值记为 `null`。有明确验收失败的候选仍可能在缺失接单事件时判为退化。报告给出有效样本数、最小值、中位数、P95、最大值和均值。固定样本不支持推断模型的普遍优劣。

| 退出码 | 解释 |
| --- | --- |
| 0 | 对照完成且通过，或仅作观察的退化 |
| 1 | 显式启用 `--gate` 的确定性对照出现退化 |
| 2 | 服务、参数、预算或证据问题，不能据此判断策略优劣 |

只给确定性回归用例传入 `--gate`。远程批次只要一方登记了模型，就只报告波动。CLI 的本地适配器按无模型策略登记。CI 的 `agent-evaluation` 作业验证 12 次运行、断线恢复和负对照，保存隔离环境中的示例报告及回放 7 天。故意退化和服务不可用是测试样例，作业检查各自是否返回预期退出码。实际项目可把自己的 `--local --gate` 命令作为独立检查。

## 无人机穿环

用[无人机评测](drone-agent-training.md)分别生成两个 JSON，保持课程、种子、重复次数、飞行模型和预算一致。

```sh
npm run eval:compare -- --flights --baseline old-flight.json --candidate new-flight.json --out .3dbox/flights
```

飞行报告独立比较漏环、碰撞和完成秒数。JSON 按课程摘要保留起点、穿环顺序、环门几何和时限，每个样本还包含内核指纹、机体与动力学参数。使用命令行评测自定义脚本时也会记录策略入口文件的 SHA-256。与园区报告共用配对和统计格式，不合并分数。原无人机报告的重复序号从 0 开始，对照报告统一从第 1 次显示。

新生成的飞行报告在 `plan` 中固定课程数、种子列表和每个种子的重复次数。缺少任一计划项、重复或超出计划、完成状态矛盾、汇总与明细冲突时，检查返回 2。比较对象时忽略字段排列，数组仍按顺序比较。旧报告缺少计划时，`plans_available` 为 `false`，只能核对已有的汇总、明细及可见轮次，无法排除双方同时省略且汇总中也没有体现的整组试题。
