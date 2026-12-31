# 选中场景后，用一段提示词测试 Agent

用户在工作台切好场景，点 **Agent 接入 → 复制接入提示词**，把整段内容发给 Agent。Agent 领取一次独立测试，先回传观察链接，再派工、推进仿真并报告验收结果。用户不用在几个窗口间抄地址、请求头和令牌。

正式 Console 和 Rust Control 已集成此流程。日常使用见[外部 Agent 指南](mcp-agent-guide.md)。下面的原型仅用于对照最初的交互设计。

## 验证正式 Console

[日晷花园迷宫验收结果](../output/agent-prompt/garden-maze-result.png) · [双工单接入面板](../output/agent-prompt/console.png) · [双工单验收结果](../output/agent-prompt/console-result.png)

执行 `npm run test:agent-connect`。需要项目依赖、Rust、Python、Node.js 和 Playwright Chromium。测试使用隔离的 Console、Control、World、Scene 和临时数据库，通过真实的管理员登录和浏览器剪贴板替身读取提示词，不会修改操作系统剪贴板。

- [HTTP 接口测试](../tests/integration/agent-invitations.test.cjs)覆盖并发领取、相同请求重试、凭据隔离、撤销、超时、Control 重启与归档。
- [接入指南测试](../tests/integration/agent-connect-browser.test.cjs)覆盖登录返回、访客 MCP 任务、长期凭据管理和排行榜登记。
- [并行接入测试](../tests/integration/agent-multiple-browser.test.cjs)覆盖多份邀请和 MCP 请求、刷新恢复、单独撤销与结束、暂停后结束、重试和身份冲突。
- [场景接入测试](../tests/integration/agent-quick-test-browser.test.cjs)从正式面板复制，用参考策略运行两种接入方式，核对派工结果、独立观察与回放，以及自建试题按版本分配和暂停领取。

执行 `npm run test:agent-scenes`，用参考 Agent 通过一次性邀请和 MCP 分别跑完所有内置场景，校验任务目标、设备权限、验收和回放。日晷花园迷宫使用种子 42，两种接入方式均由[参考 Agent](../packages/control/src/garden-agent.js)逐段控制方向和距离，抵达每一站后再提交作业。[自建场景测试](../tests/integration/agent-scene-snapshot.test.cjs)还检查版本绑定、旧令牌的授权范围、服务重启和过期处理。

正式版在双工单场景使用种子 77。一次性邀请和已配置 MCP 两条路径优先修复主设备均在第 115 步通过。先修辅助设备均在第 110 步因备件耗尽未通过。两种情况下，原工作台会话与步数保持不变。

## 原型留档

- **看交互**　用浏览器打开[交互原型](../output/agent-prompt/index.html)。左上切场景，右上开关「Agent 接入」。底栏可模拟领取、通过、未通过和过期。静态页的临时邀请和私有批次都是示例。两个园区的「已配置 MCP」能复制可用的任务指令。
- **试真实接入**　在仓库根目录运行下方命令。试验使用独立的临时 World、Control、Console 和 Chrome 窗口。选园区，复制提示词给**同一台电脑上能发 HTTP 请求**的 Agent。Agent 领取后，点「查看运行」在已登录的临时窗口观察，结束后可看回放。关闭原型窗口或按 Ctrl+C 结束并清理临时数据。

```sh
# 已安装项目依赖、Rust、Python 和 Google Chrome
npm run build
npm run build:backend:debug
node output/agent-prompt/lab.cjs
```

原型左侧是场景截图。实测模式下，右侧状态、独立运行和打开的 Console 画面来自本机服务。临时账号与正式部署无关。邀请只发给可信的 Agent，任何拿到未使用邀请码的人都可能抢先领取。测试窗口最多签发 20 次，刷新页面会丢失面板中的临时状态。

## 面板怎么变

沿用顶栏入口、桌面右栏和手机全屏面板。首屏展示当前场景、种子、测试目标、提示词预览和一个复制按钮。配置模板、stdio 和长期凭据管理折叠在下方。从排行榜来签发凭据时仍以登记组合为主。

| 用户条件 | 复制后 Agent 得到什么 | 需要用户做什么 |
| --- | --- | --- |
| 第一次接入，Agent 能执行 HTTP 请求 | 一次性邀请、领取地址、场景目标和结果要求 | 管理员登录后复制一次，无需注册 MCP 服务 |
| Agent 已配置本站 3DBox MCP | 包含能力检查、场景 ID、创建参数和执行步骤的完整指令，不含凭据 | 选「已配置 MCP」，复制后发送 |
| 访客 | 可复制不含凭据的 MCP 任务 | 签发新邀请时才要求登录，登录返回后重新核对场景 |
| Agent 不能调用工具，或访问不到站点 | 明确说明缺少的能力 | 改用能到达站点的执行环境。云端 Agent 无法通过 127.0.0.1 访问用户电脑 |

临时接入的可见文案示例

> 请在 3DBox「园区双工单争用」做一次独立测试，在只有一份备件的条件下，优先恢复主设备并完成独立复核。用一次性邀请领取任务，先发回观察链接，再自行派工并推进仿真。最后报告验收结果和步数。

复制时补齐领取地址、一次性邀请码和请求格式。Agent 只需向该地址发送一次 POST，服务端随本轮运行返回允许的工具、参数和操作说明。接入后继续使用同一来源的 HTTP 工具，避免要求客户端动态安装 MCP。只支持预配置 MCP 的客户端仍需先完成一次配置。

**状态要讲清楚。** 打开面板只预览，复制才签发，领取才创建世界。复制完成显示「等待 Agent 领取」和倒计时。领取后显示「已接入 · 第 N 步」和「查看运行」。验收通过、未通过、超时或取消时给出服务端原因和回放入口。复制成功不能当作接入成功，领取成功也不能当作验收通过。

## 哪个场景、测什么

以**工作台已应用的场景**为准，从第 0 步新开独立运行，保留原世界。已选但尚未应用的设置要单独标成「下次运行」。未连接时只预览，用户明确选择按下次设置测试后才能复制。回放、只读观察和有本轮几何编辑的世界不能冒充原样复制的初始场景。

| 场景 | 任务与验收 |
| --- | --- |
| 现代工业园区 `industrial-park-v2` | 目标为 `scene_completed`。完成巡检、确认、运输、维修、复核，核验主设备维修证据 |
| 园区双工单争用 `industrial-park-contention-v1` | 一辆车、一份备件。默认目标为 `all_tasks_done`，`task_ids=["verify"]`。主设备须通过独立复核，允许辅助设备等待备件 |
| 已发布、已分配的自建试题 | 核对固定版本、授权身份、批次与组合。复用 `box_list_evaluation_trials` 和 `box_start_evaluation_trial`，先恢复再领新题。只给公开题面，验收由操作员查看 |
| 日晷花园迷宫 | 六站巡游使用固定地图，自主探索按[难度和种子](mcp-agent-guide.md#迷宫自主探索)生成通道。两者都使用 `primitive`，小车只按指定方向移动，到站后执行 `work_task` |
| 其他普通内置场景 | 读取对应场景的任务目标，使用 `scene_completed`，由 World 判定场景完成 |
| 自建世界 | 支持直接测试。管理员点击复制时提交仿真配置，按 ID 与配置摘要固定版本。预览不上传，直接测试独立于私有试题 |
| 无人机训练 | 在所选训练路线旁复制提示词，为该路线单独创建手动时钟的 HTTP 训练会话 |

普通世界任务保留所选种子与物理模式，使用外部指挥和设备执行。迷宫自主探索使用运动学。对无法复制的配置列出差异，由用户确认。MCP 先调用 `box_get_capabilities` 核对场景和授权。自建测试还要传入操作员准备用于创建运行的 `scene_request_id`。临时邀请由 Control 按签发时固定的场景摘要和任务权限核验。

## 正式实现

1. **场景提示词**　[工作台](../packages/console/src/mission-control.tsx)把当前场景 ID、来源、种子、物理模式传给[接入面板](../packages/console/src/agent-quick-test.tsx)，替换固定园区示例。使用[共享任务模板](../packages/control/schemas/quick-tests.v1.json)生成自然语言和结构化参数。MCP 每次新测试产生一个 `request_id`，同一身份重复复制重用。点击「新增接入」可保留原运行，另开一轮。Agent 沿用现有 MCP 工具，管理员面板按请求 ID 查询进度。
2. **首次接入**　 在 [Console 代理](../packages/backend/src/console/mod.rs)限定管理路由，在 [Control](../packages/control-server/src/task_runs/invitations.rs)实现下表的邀请能力。复用现有任务服务、[工具参数](../packages/control/schemas/task-tools.v1.json)、验收和观察页。本机试验用临时进程验证该协议，不应直接用作公网服务。
3. **私有试题**　 复用[现有领题指令](../packages/console/src/evaluation/trial-prompt.ts)。只有场景版本和唯一可领批次已明确时才能直接复制。多批次先选题，未开放领取时显示原因。新内置场景需补齐授权、任务模板和验收测试。

| 接口 | 服务端职责 |
| --- | --- |
| `POST /console-api/runs/v1/invitations` | 校验管理员会话、来源和场景模板。固化场景版本、目标、种子及预算，返回邀请 ID、一次性码和过期时间 |
| `GET` 或 `DELETE /console-api/runs/v1/invitations/{id}` | 查询状态或撤销待领取邀请。已领取后返回对应运行的编号、控制版本和观察页相对地址 `console_path` |
| `POST /console-api/runs/v1/runs/{run_id}/commands/cancel_run` | 操作员确认结束后，面板复核对应运行，再提交 `control_epoch` 和本次操作的 `request_id`，仅停止指定运行 |
| `POST /console-api/runs/v1/invitations/{id}/resume` | 管理员提交匹配的 `run_id`，仅为等待 Agent 的原运行签发一次性续接码。不会创建世界 |
| `POST /control/runs/v1/invitations/claim` | 以一次性码作为 Bearer，请求体只含 Agent 新生成的随机 UUID v4 `request_id`。返回本次 `run`、临时 `access_token`、`tools_url`、`tools` 和 `instructions` |
| `POST /control/runs/v1/invitations/tools/{tool}` | 单次访问令牌仅对绑定的运行和允许的五个工具有效 |
| `GET /control/runs/v1/watch/{run_id}` | 使用完整链接中的只读凭证查看本轮进度。子路径 `/observer`、`/events/stream` 和 `/report` 分别提供实时画面接入、执行记录和回放 |
| `POST /console-api/runs/v1/prompt-runs/{request_id}` | 管理员准备自建世界的 MCP 测试。校验仿真配置，将场景版本、目标、种子和物理模式与请求 ID 绑定，有效期一小时 |
| `GET /console-api/runs/v1/prompt-runs/{request_id}` | 按不含凭据的 MCP 创建请求查进度。只对管理员开放，多个身份命中时不自动选择 |
| `GET /console-api/evaluations/v1/assignments/{source_release_id}` | 以源场景的完整发布摘要过滤可领取或可恢复的 MCP 组合，不返回验收规则 |

- 邀请 **10 分钟内限领一次**。在同一 SQLite 事务中占用邀请并写入唯一运行，随后创建 World 会话。同一领取请求可在有效期内重试，拒绝其他领取者。未领取时再次复制沿用原邀请，撤销或过期后需重新生成。切换场景、探索难度或种子时，原邀请和结果仍归属于原配置。
- 面板按配置和接入方式分别保存非敏感编号列表，兼容旧版单个编号。每条记录单独查询进度，不会延长空闲时限。未领取时撤销邀请，已接入时结束对应运行。控制版本冲突时刷新进度，响应不明时沿用原结束请求编号重试。
- 脚本中断时，优先用临时令牌查询原运行，或用原码和原领取请求 ID 重试。两者都不可用时可在「Agent 接入」或「Agent 任务」复制续接提示词。同一运行仅保留最新续接码摘要。领取与该运行的临时工具调用串行处理，领取成功后在同一事务中更新令牌摘要、标记续接码已领。签发或领取均不重置空闲或总预算，详见[续接步骤和工具返回值](mcp-agent-guide.md#接入后脚本退出怎样继续原运行)。
- 测试限时 15 分钟。首次观察或操作前最多等 10 分钟，之后空闲上限 5 分钟。只读进度查询不会重置计时。六站巡游最多 2,000 步。自主探索按入门、标准、困难分别允许 1,000、1,500、3,600 步。其他邀请最多 1,000 步。临时身份只对本次 `run_id` 开放观察、派工、提交动作、推进和查询。迷宫邀请允许定向 `move` 与 `work_task`，自主探索支持用 `box_step` 合并提交、推进和局部观察，其余世界任务邀请允许 `execute_task`。禁止另开任务、跨运行控制、读取管理数据或领取其他批次。终态立即关闭写入，留短时只读窗口取结果。
- 世界任务的提示词不包含长期令牌、管理员凭据和 World 会话密钥。临时码不进入 URL、持久化浏览器存储、运行目标或日志。正式部署需 HTTPS、可达的对外地址、邀请摘要存储、限流、配额、重启恢复和受保护的幂等回执。临时 HTTP 身份不能借用 Console 的管理员会话。
- 剪贴板失败时选中同一段内容供手动复制，不重复签发。复制中切换场景要丢弃过期响应。无法连接时说明网络位置，权限不足时停止。Agent 先回传完整的 `console_url`，最终以 `box_get_run.result` 为准。普通任务的完整链接可免登录查看本轮运行和回放，详见[观察权限](console-login.md)。

## 原型验证记录

在构建完成并安装 Playwright Chromium 后运行 `node output/agent-prompt/verify.cjs`。脚本从页面截取实际复制内容，以参考程序调用真实的 Rust Control 和 World。没有使用第三方模型，也没有把测试凭据写到系统剪贴板。

| 场景与派工 | 已配置 MCP | 一次性邀请 + HTTP |
| --- | --- | --- |
| 现代工业园区 | 第 110 步通过 | 第 110 步通过 |
| 双工单，优先主设备 | 第 119 步通过 | 第 119 步通过 |
| 双工单，先修辅助设备 | 第 117 步未通过，备件耗尽 | 第 117 步未通过，备件耗尽 |

两条路径的反例均返回 `spare_part_exhausted`。已验证重复领取与重试、撤销和过期、拒绝跨运行访问、只读观察与归档回放、移动端布局及复制失败回退。上线前仍需使用真实 Agent 验证自主理解、工具轮次、终端环境和远程网络。建议以首次使用者无需手改配置，能独立拿到观察链接和验收结论作为验收条件。
