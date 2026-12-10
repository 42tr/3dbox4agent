# 架构与运行边界

外部 Agent 的任务级 MCP 已提供首期实现，配置与当前范围见[接入指南](mcp-agent-guide.md)，总体演进见[实现方案](mcp-agent-execution-design.md)。

Agent × 模型排行榜在 Control 的任务运行之上增加不可变组合、固定评测套件和批次，复用 World 验收、工具事件与回放。使用流程、指标口径及 MCP 领取方式见[排行榜](leaderboard.md)。

| 目录 | 职责 |
| --- | --- |
| [packages/world](../packages/world) | 仿真内核、会话、物理、HTTP/WebSocket、日志、实验目录与回放。Supervisor 为每个会话启动独立 Worker。 |
| [packages/control-server](../packages/control-server) | Rust HTTP 与 MCP 服务，管理 Runner 注册、运行队列、租约和回放。转发仿真请求，由 World 校验并执行命令。可选 Python gRPC 网关位于 `gateways/grpc/`。 |
| [packages/agent](../packages/agent) | JS Agent 运行时、LLM 适配器，以及独立运行的 Python 设备策略、协调器和实验 Runner Web 服务。 |
| [packages/console](../packages/console) | React/Three.js 控制台、资源及同源入口。离线预览在浏览器里运行 World 的 JS 内核。 |
| [packages/scene-service](../packages/scene-service) | GLB 资产处理、场景草稿、不可变版本、对象模板库和工程包；使用独立 SQLite 与文件目录。 |
| [packages/scene-core](../packages/scene-core) | 浏览器与服务端共享的工程校验、确定性编译和工程包格式。 |
| [packages/control](../packages/control) | [版本化 JSON 信封](../packages/control/schemas)、[Protobuf 定义](../packages/control/proto)及 JS 校验与传输适配。 |
| [sdk/python](../sdk/python) | 可独立安装的 `box_agent` 客户端。 |

World、Control、Agent、Console 和 Scene 各有 Dockerfile。仓库根目录管理 npm 工作区、Compose 和跨项目测试。根目录的旧脚本与导入路径仍可用，新代码放在对应的项目内。

## 请求和凭据

- 在线 Console 将同源 `/control/*` 发给 Control，将 `/stream` 的 WebSocket 升级转发给 World。在 Docker 中，宿主机的 8787 由 Console 提供，World 使用内部服务地址。
- 内置和外部 Runner 都通过 Control 领取运行。Control 创建独立会话并保管管理员凭据，Runner 按租约推进仿真，设备和协调器用各自的凭据提交操作。World 校验并执行动作。停止或失联时，Control 先冻结写入，再归档保留历史并关闭会话。
- 外部 Agent 通过 `/mcp/control` 或 stdio 创建独立任务运行，按观察、分配、动作与有界推进循环完成目标。Control 保存幂等命令和验收结果；Console 使用 World WebSocket 显示三维状态，使用 `/runs/v1` 的 SSE 显示执行事件。接入令牌与 World 内部凭据分离。
- 管理员负责配置、推进和签发凭据。观察者读取授权的全局快照与实时流，设备和协调器使用各自范围的观察和操作。导入回放时，Console 使用本地文件中的快照。
- JS 策略实现 `policy.decide(observation, context)`。LLM 适配器通过注入的 `complete()` 获取 `{actions: [...]}`，再检查输出大小、超时和动作数量。具体动作仍由 World 校验。
- 仿真摄像头由 World 根据场景中的设备 `camera` 配置生成确定性的 SVG 帧。帧作为会话的派生旁路数据随状态、历史和实时流传给 Console，每个摄像头默认每 10 个仿真步（2 FPS）更新一次；它们不进入权威世界摘要或事件日志哈希。`GET /sessions/:id/agents/:agentId/camera` 支持带凭据读取当前或保留版本，并可用 `yaw`、`pitch` 调整视角。导出会话历史时附带已生成帧，读取持久日志时按快照重新生成，不依赖浏览器 WebGL。

## 后端与本地配置

`physicsMode` 是会话配置，可选 `kinematic` 或 `rapier`。World 的后端由进程环境决定。在本地构建原生模块并启用原生物理、任务、通信和寻路时运行：

```sh
npm run build:rust-physics
BOX_PHYSICS_BACKEND=rust BOX_TASK_BACKEND=rust BOX_COMM_BACKEND=rust BOX_NAV_BACKEND=rust \
  BOX_WORLD_API_ONLY=1 npm start --workspace @42tr/3dbox4agent-world
```

- World 使用 `WORLD_BIND`、`WORLD_PORT` 和 `BOX_WORLD_WORKERS`。默认最多 4 个并发 Worker。空闲且无实时订阅的会话默认 1 小时过期并释放 Worker，可用 `BOX_SESSION_TTL_MS` 调整。持久日志默认保留 7 天，可用 `BOX_JOURNAL_RETENTION_MS` 调整。
- Console 使用 `CONSOLE_BIND`、`CONSOLE_PORT`、`BOX_CONTROL_URL` 和 `BOX_WORLD_URL`。如果修改上游端口，更新 Console 对应的 URL。Control 的设置见[接口指南](../packages/control-server/README.md)。
- HTTP 服务默认接受 localhost 和 IP 形式的 Host。使用域名访问时，必须把域名加入逗号分隔的 `BOX_ALLOWED_HOSTS`，防止 DNS rebinding；Origin 仍必须与 Host 同源。

## 数据与回放

World 活动会话和凭据存在内存中，World 重启会结束这些会话。Control 使用 `control.sqlite3` 持久化 Runner 状态、外部 Agent 运行、凭据哈希、命令回执及事件；Control 重启可重新连接仍存活的 World 会话。Compose 将事件日志和实验目录 SQLite 存在 `world-data` 卷中，Runner 运行记录和回放存放在 `control-data` 卷。源码 Compose 可用 `BOX_REPLAY_JOURNAL=0` 只写事件。本地运行 World 时可用 `BOX_EVENT_JOURNAL_DIR` 启用日志，再设置 `BOX_REPLAY_JOURNAL=1` 保存可分支的快照。

事件日志以 64 MiB 为单段预算自动轮转，旧单文件仍可读取；读取验证跨段哈希链，保留期清理按整组日志及最新段时间处理。真正的存储耗尽和单记录过大仍会使会话安全停机，HTTP 保留 `journal_write_failed` 并附带 `journalFailure` 原因。详见 [分段日志](event-journal-segments.md)。

恢复能力明确分为历史读取、显式快照分支、原任务续跑：前两者可用，World 重启后的原任务自动续跑尚不支持。Control 在首次创建请求发送前持久化尝试标记；之后的创建重试仅允许取回 World 的已有回执（`x-3dbox-creation-replay-only: 1`）。World 重启、回执丢失或旧 Control 记录缺少尝试标记时，不会静默创建新世界，而是返回 `creation_receipt_unavailable`。这是保守保护：发送前崩溃也可能无法继续，需要显式新建任务；不能将它宣传为恢复原会话。已有运行任务失联仍按 `world_session_lost` 进入失败收尾，命令不能跨新世界重放。

实时历史是有限窗口，预算包含相机帧。`/sessions/:id/history` 支持 `after`、`limit`、`through` 分页，`camera=0` 省略派生画面。MCP 任务归档优先读取持久快照，Console 可根据快照渲染相机画面。日志快照不可用，或完整回放超过 v1 格式的 5000 帧或 50 MiB 上限时，归档使用实时历史窗口，并标记实际覆盖范围。新版可以读取受支持格式的旧回放。从持久快照创建可继续推进的分支时，World 会核对运行时指纹，包括源码、依赖和后端。升级后需要继续旧实验时，保留原镜像或对应的运行时版本及日志访问凭据。

Control 归档额外记录来源、回退原因及 `historyTruncated`；Console 明示完整历史、窗口或完整性未知，实验结束不等于历史完整。消费完整结果可调用 `requireCompleteArchive`，拒绝窗口、未知或未结束记录。详见 [归档完整性契约](archive-integrity.md)。

资产 GET 使用 64 KiB 高水位流式读取，处理背压和客户端断连；HEAD 仅获取文件元信息。每个场景服务默认同时允许 8 个资产 GET，超限返回 `503 asset_download_busy` 和 `Retry-After: 1`；可用 `createSceneServer({maxAssetDownloads})` 设置正整数预算。该预算限制应用层在途文件流，不是整个服务的全局内存上限。
