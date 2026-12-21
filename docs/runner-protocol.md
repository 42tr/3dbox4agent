# Runner 接入协议 v1

单进程和 Compose 部署默认启用内置 Runner。Runner 的 `/health` 返回注册状态、活动数量 `active` 和所有运行编号 `runIds`，同时保留首个运行编号 `runId`。Runner 主动向 Control 的 `/runners/v1` 请求任务。已登录的浏览器通过 Console 的同源 `/console-api/runners/v1` 管理实验。

## 注册和领取任务

1. 单进程部署首次启动会自动保存管理令牌。多容器或独立部署需为 Console 和 Control 配置同一个 `BOX_RUNNER_OPERATOR_TOKEN`。缺少令牌时 Control 的管理接口返回 `runner_operator_token_required`。按 [Console 登录指南](console-login.md) 配置账号并登录后，在 **Runner 实验 → 外部 Runner 接入** 签发 `runnerId` 和 `runnerToken`。
2. 外部进程持 Runner Token 调用 `POST /runners/{runnerId}/register`，提交 `protocolVersion: 1` 和 `capabilities`。能力包括场景、物理模式、故障模式、策略标识、协调器上限和并发数。重连时重新注册。
3. 调用 `POST /runners/{runnerId}/claim` 领取任务。无任务时返回 `{"job":null}`。有任务时返回 `job`，内含 `runId`、`leaseToken`、`leaseSeconds` 和 `config`。空闲 Runner 应定期领取以更新在线状态。内置 Runner 使用可选的 `Prefer: wait=5` 请求头，队列为空时最多等待 5 秒。有可用任务或凭据被撤销时会提前返回。未携带请求头的外部客户端仍会立即收到响应，旧版 Control 忽略该请求头时内置 Runner 每 0.5 秒重试一次。
4. 使用 Lease Token 调用 `POST /runs/{runId}/heartbeat` 续约。当前租约为 15 秒，建议每 2 秒续约。租约失效时停止本地执行，Control 会回收这次运行及会话。重新执行时由 Console 提交新的运行。
5. 结束时调用 `POST /runs/{runId}/finish`，提交 `status` 为 `completed`、`failed` 或 `timeout`，可带简短的 `reason` 代码。Control 会核验 World 是否完成，保存可用回放并关闭会话。停止由 Console 发起，Runner 从租约拒绝响应获知。

请求用 JSON，凭据使用 `Authorization: Bearer <token>`。请求结构见 [Runner v1 JSON Schema](../packages/control/schemas/runner.v1.schema.json)。

### 园区设备工单

Runner 可在注册时用 `capabilities.equipmentCommandScenes` 声明能按设备工单执行的场景。这些场景也须列入 `capabilities.scenes`。内置 Runner 支持 `industrial-park-v2` 和 `industrial-park-contention-v1`。创建运行时传 `config.equipmentCommands: true` 即可启用，省略时使用通用任务动作。Control 会在入队和领取时核对 Runner 当前声明的能力。

在 Console 的 **实验 → Runner 实验** 中选择 **现代工业园区**，将 **设备执行方式** 设为 **设备工单**，**故障模式** 设为 **运输设备故障**，然后点击 **启动实验**。运行结束后，点击 **打开回放**，在任务链的维修工单中可查看掉件、接班取件、交接和验收记录。下载的回放在 `maintenance_order` 中提供工单、证据和请求回执。

选择 **园区双工单争用** 并将故障模式设为 **无**，可以观察两张工单争用一件备件。运行以 `failed` 和 `part_unavailable` 结束，回放的 `maintenance_contention.orders` 分别保留已验收工单和等待补货的工单。

在这条缺件记录上点击 **补货续跑**，同一个 Runner 会领取一条新的运行，从缺件时刻给仓库补入一件备件。新记录标明来源，单独计算步数和时间预算，并以无新增故障的配置运行。

在新记录归档后展开 **补货前后对照**，可查看补给哪张工单、补货批次，以及两张工单在缺件时和续跑归档时各消耗了几件备件。表中列出独立复核的设备和步数。对原先已验收的工单，Control 逐条核对两份归档中的验收证据和设备命令回执。提前停止或超时的续跑按实际归档进度展示。打开回放可查看各工序的完整时间线。

点击 **缺件事件** 可打开原运行发生缺件时的快照。**查看复核快照** 根据 `verification.seq` 定位到该步首个包含这条复核事件的快照。原工单的入口在「缺件时」一栏，续跑中新验收的工单则在「续跑归档时」一栏。旧证据没有事件序号时仅展示复核信息。若当前已连接可操作的世界，链接会在新标签页打开。该页使用 Console 登录会话读取归档，原页保留展开的对照表，可继续操作世界。

该入口使用 World 的事件快照日志。Compose 默认启用。单独部署时需在源实验开始前设置 `BOX_EVENT_JOURNAL_DIR` 和 `BOX_REPLAY_JOURNAL=1`。Control 在缺件归档时保存日志版本和分支所需的凭据。升级前已归档的记录可继续回放，新的缺件记录可从这里续跑。日志过期或 World 运行版本不匹配时，续跑记录会给出失败原因。

## 运行会话

内置 Runner 申请会话时，如果 World 暂时没有名额，会保持续租并重试。等待计入实验的 `timeoutSeconds`。重试仅适用于创建会话收到的明确容量拒绝，包括 `429 session_limit`、`server_busy`、`session_busy` 和 `creation_registry_full`。重试间隔从 250 毫秒增长到 1 秒。该机制不会自动重发推进指令。等待期间可以取消运行。

使用 Lease Token 调用 `POST /runs/{runId}/session`。Control 根据已验证的运行配置创建独立 World 会话，重复调用返回同一个会话。响应包含 `sessionId`、场景和初始快照。World 管理员凭据由 Control 保管且不会直接返回给 Runner；但 Runner 属于半可信执行者，其 Lease Token 可通过 Control 读取本运行的权威全局快照并注入故障，不能访问其他运行或会话。

仿真请求使用 `/runs/{runId}/world/sessions/{sessionId}` 下的路径。World 继续使用现有的动作和观察定义，Runner 可以用任意语言实现策略。

| 路径相对于会话 | 方法 | 凭据 |
| --- | --- | --- |
| 根路径 | GET | Lease Token |
| `/step`，请求体 `{"count":1}` | POST | Lease Token |
| `/fault` | POST | Lease Token |
| `/coordinator/credentials` 或 `/coordinators/{nodeId}/credentials` | POST | Lease Token |
| `/agents/{agentId}/credentials` | POST | Lease Token |
| `/coordinator/observation` | GET | Coordinator Token |
| `/coordinator/decisions`、`/coordinator/revocations`、`/coordinator/proposals` | POST | Coordinator Token |
| `/observations/{agentId}` | GET | 对应 Agent Token |
| `/agents/{agentId}/equipment-commands` | GET、POST | 对应 Agent Token |
| `/agents/{agentId}/actions`、`/actions/cancel`、`/messages`、`/lidar`、`/sample-reports` | POST | 对应 Agent Token |

运行凭据只对该运行和会话生效。收到 `runner_lease_inactive` 时停止本地执行。v1 使用固定步长，推进前应等待协调器分配和设备动作提交。Progress 来自 World 的推进结果，回放由 World 的实验目录生成，格式为 `3dbox-prototype-v1`。

## Console 管理接口

| 路径 | 用途 |
| --- | --- |
| `GET /runners`、`POST /runners` | 查看注册和在线状态，签发外部 Runner 凭据。 |
| `DELETE /runners/{runnerId}` | 撤销外部 Runner 的接入凭据和运行租约。 |
| `GET /runs`、`GET /runs/{runId}` | 查看运行状态、进度、错误和回放是否可用。 |
| `POST /runs` | 提交 `requestId`、`runnerId` 和 `config`。相同 UUID 和相同参数返回原运行。 |
| `POST /runs/{runId}/restock` | 对带 `canRestock: true` 的记录提交 `{"requestId":"<UUID>"}`。首次返回 202，重试同一请求返回 200 和同一子运行。新记录的 `restockFromRunId` 指向原运行。 |
| `GET /runs/{runId}/restock-comparison` | 使用续跑的 ID，按工单 ID 对齐两份归档，返回 `restockComparison` 摘要。普通运行或尚无归档的续跑返回 409。 |
| `POST /runs/{runId}/cancel` | 撤销租约并进入收尾。 |
| `POST /runs/{runId}/observer` | 获取运行中会话的只读观察凭据。 |
| `GET /runs/{runId}/report` | 读取归档的回放 JSON。 |

终态包括 `completed`、`cancelled`、`failed` 和 `timeout`。在会话创建前停止的运行没有回放。已产生快照的运行会在停止时尝试归档。Control 重启后保留历史和排队任务，仍有效的运行租约可以继续续约。

对照使用 Control 保存的两份回放，先校验各自的 SHA-256 和分支记录的来源会话、版本，再提取工单。两份回放齐备时，即使原 World 日志已过期，仍可读取对照。响应中的 `evidenceMatches` 和 `commandsMatch` 分别表示两侧证据和命令回执的内容与顺序完全一致。

## 在外部主机运行参考实现

在项目根目录编译 Rust 程序。填入 Control 的 HTTPS 地址和 Console 签发的凭据。凭据也可通过 `BOX_RUNNER_TOKEN_FILE` 指向私有文件，Runner 重新注册会重读该文件。

```sh
export BOX_CONTROL_URL=https://control.example.com
export BOX_RUNNER_ID=已签发的RunnerID
export BOX_RUNNER_TOKEN=已签发的RunnerToken
export BOX_RUNNER_CONCURRENCY=4
cargo run --release --locked --manifest-path packages/backend/Cargo.toml -- runner
```

Runner 默认同时执行最多 4 份租约，可设置 `BOX_RUNNER_CONCURRENCY` 为 1 至 4。注册时的并发数取此配置和 `BOX_WORLD_WORKERS` 中较小的值。单独运行时健康端口为 `127.0.0.1:8790`，可设置 `BOX_RUNNER_PORT`。已部署 Rust 二进制的主机可直接运行 `threebox-backend runner`。

替换策略或语言时，可参照 [Runner HTTP 客户端](../packages/agent/python/runner_client.py) 实现同一协议。使用 `npm run test:control-server` 验证内置 Runner、独立协议客户端、租约边界和回放。
