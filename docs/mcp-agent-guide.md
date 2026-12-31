# 外部 Agent 任务接入

默认的「日晷花园迷宫」可以直接测试。打开顶栏的 **Agent 接入**，使用管理员账号点击 **复制接入提示词**，把提示词发给能发送 HTTP 请求的 Agent。手机上的入口位于导航栏右侧。要测试其他世界，可在 **运行设置 → 任务场景** 中选择任一内置或自建场景。

## 用一段提示词做独立测试

1. 核对面板里的场景、种子与物理模式。默认选择已应用的场景。要使用尚未应用的配置，点 **改用下次设置**。世界服务未连接时，先勾选 **按下次设置测试**。
2. 选择 **一次性邀请**，用管理员账号复制提示词，整段发给可信的 Agent。浏览器拒绝写入剪贴板时，手动复制已经选中的文字即可。能运行脚本或能发 HTTP 请求的 Agent 才能领取。远端 Agent 需要可访问的 HTTPS 站点，`127.0.0.1` 和 `localhost` 只适合同机测试。
3. 打开面板仅预览，复制时才签发。邀请自签发起 10 分钟内有效，任何拿到邀请码的人都可能先领取。等待期间再次复制沿用原邀请，也可以撤销。刷新页面后仅保留查询编号，原邀请码无法再次显示。
4. Agent 领取后，在独立世界从第 0 步执行。打开 Agent 发回的完整链接，或点击对应卡片的 **查看运行**，无需登录即可观察。归档后用同一链接或 **查看回放** 核对结果。结束、暂停和恢复运行需要管理员登录。

| 场景 | 本次目标 |
| --- | --- |
| 日晷花园迷宫 · [自主探索](#迷宫自主探索) | 根据局部观察自行选择方向和距离，穿过北门并在门外确认出口 |
| 日晷花园迷宫 · [六站巡游](#迷宫六站巡游) | 从南门出发，依次探访五个地标并从北门走出，完成六项任务 |
| 现代工业园区 | 完成巡检、确认、备件运输、维修和独立复核，验收整张工单 |
| 园区双工单争用 | 只有一份备件，优先恢复主设备，完成主设备的独立复核任务 `verify` |
| 其他内置场景 | 按各自的[任务目标](../packages/control/schemas/quick-tests.v1.json)执行。园区、月面和海岸场景均由 World 判断是否完成 |
| 自建世界 | 直接测试复制时的配置。若要参加私有评测，可另选与当前版本匹配的已分配批次，复制领题指令 |
| 无人机训练 | 选择路线，在预览下方展开 **Agent 接入 · 无人机训练**，使用[独立飞行控制接口](drone-agent-training.md#从任务场景接入-agent) |

常规世界任务测试使用外部指挥和设备执行，沿用所选种子和物理模式。若有无法复制的通信、导航、传感器设置或本轮几何编辑，面板会列出差异，确认后才能测试。只读观察或历史回放需要先返回实时工作台。自建试题采用发布时固定的预算与种子。

自建世界在复制时提交当前仿真配置。工程文件和模型留在浏览器。运行绑定配置摘要，更新同名场景不会改变已发出的测试。场景名、设备名和任务名只作为数据处理。

**升级已有工作区时**，请先结束正在执行的私有评测。Control 会把任务服务代码计入评测程序的版本摘要。本次升级前发布的私有试题需要重新校题、发布和分配才能继续使用。原有运行记录仍可回放。

### 并行接入与手动结束

- **新增接入** 后，点复制按钮为下一位 Agent 生成独立提示词。上一份可以仍在等待领取或运行中。**再次复制同一邀请** 适合重发给原来的 Agent。每份邀请只能领取一次。
- 接入列表按场景配置和接入方式分别显示，最新的在前。每项显示邀请或 MCP 请求的短编号，运行开始后还会显示运行编号。关闭再打开面板或刷新同一标签页，切回相同配置和接入方式即可查看。刷新后无法再次复制原邀请码。
- **撤销邀请** 会让未领取的提示词失效。已领取后，在相应卡片点 **结束接入**，核对运行编号后点 **确认结束**。本轮进入归档，无法再续接。其他接入、长期令牌和工作台不受影响。只想暂停或恢复时，进入 **查看 Agent 任务**。
- **移除记录** 仅从列表移除该项，已归档的运行仍在 **Agent 任务** 中。关闭面板不会停止任何运行。

### 迷宫六站巡游

日晷花园迷宫的两种模式都强制使用 `primitive`。派工不会让车移动。小车不接受 `execute_task`、目标坐标或自动返站。默认的 **六站巡游** 使用固定布局，支持运动学和 Rapier。用 `box_get_capabilities` 指定 `scene_id="garden-maze-v1"` 获取指令。创建运行时传 `execution_mode="primitive"`，省略 `maze_mode`。

1. 用 `box_observe(view="coordinator")` 查看 `observation.active`。没有已派任务时，从 `observation.tasks` 中选择候选设备包含 `rover-1` 的任务，用 `box_assign_task` 派工。
2. 用 `box_observe(view="agent", agent_id="rover-1")` 查看 `observation.self`、`moves`、`actions` 和 `assignedTasks`。已有 `pending` 或 `accepted` 动作时，直接推进。续接时可以从已完成的动作恢复走过的路。
3. 用 `box_submit_action` 提交一段移动，例如 `{"type":"move","direction":{"bearingDeg":0,"distanceM":12},"requestId":"north-1","targetTick":1,"expiresTick":21}`。从 `moves` 里选一个方向和距离，0、90、180、270 度分别为北、东、南、西。每格 12 米，前方两格畅通且中间没有岔路时还可选 24 米。注意中间一格可能就是任务点。自定方向时单次距离为 0.5–30 米，遇墙停下。
4. 当已派任务的 `withinReach=true` 时，改交 `work_task`，填入对应的 `taskId`。每个动作使用新 `requestId`，把 `targetTick` 和 `expiresTick` 设为当前步加 1 和加 20。
5. 用 `box_advance` 每次推进最多 4 步，传 `until=["action_finished","failure"]`，然后重新观察。完成一站后再派下一站。到北门完成作业后，用 `box_get_run` 核对 `result.success` 和 `result.reason`。可参考[六站控制脚本](../packages/control/src/garden-agent.js)。

长迷宫回放的中间帧可用 `logPrefix` 引用上一帧已有的事件和已结束的动作。Console 自动还原这些记录。用 Node 读取报告时，通过 [`unwrapArchive(report).archive.frames`](../packages/world/src/replay.js) 取完整的逐帧记录。

### 迷宫自主探索

在 **日晷花园迷宫 → Agent 接入** 选择 **自主探索** 和难度，再复制一次性邀请或 MCP 提示词。首次选择探索时，控制台默认选中 **标准**。**换个种子** 只影响这次独立测试，**恢复原值** 会重新使用工作台种子。难度和种子都相同才能复现同一布局。观察者可以看全图，右侧 **探索轨迹** 按当前播放步显示已走路线、重复路段和可选方向。青色表示首次经过，橙色表示重复经过。

三档都使用 256 × 256 米的花园，南门、北门和中央日晷泉的位置固定。日晷泉占据中心格，其余位置由双向通道连通。难度越高，格子越密，探索范围越大。巡游车使用运动学，每走一整格需要 4 步。最后一个路口位于北门内侧，必须再向北直行 6 米穿过门洞，在门外完成 3 步出口确认。穿门路段计入实走距离和最短距离。

| 难度 | `maze_difficulty` | 网格 | 可达位置 | 整格 / 半格 | 邀请步数上限 |
| --- | --- | --- | --- | --- | --- |
| 入门 | `easy` | 9×9 | 80 | 30 / 15 米 | 1,000 |
| 标准 | `normal` | 13×13 | 168 | 20 / 10 米 | 1,500 |
| 困难 | `hard` | 21×21 | 440 | 12 / 6 米 | 3,600 |

标准档的最短路线经过至少 8 个岔路口，困难档至少 16 个。不同种子下，Agent 实际走过的距离和错转次数取决于每次选路。比较不同策略时，固定难度和种子，再查看路线效率、错误转向和折返次数。

`maze_difficulty` 只用于 `maze_mode="explore"`。为兼容旧客户端，接口省略难度时使用入门档，旧运行保留原布局。

管理员签发探索邀请时传入 `{"scene_id":"garden-maze-v1","seed":42,"physics_mode":"kinematic","maze_mode":"explore","maze_difficulty":"normal"}`。已配置 MCP 时，先用 `box_get_capabilities` 传 `scene_id`、`maze_mode` 和 `maze_difficulty`，从 `maze_difficulties` 查看各档网格边长 `side` 和邀请步数上限 `invitation_ticks`，再用 `box_create_run` 传相同的场景 ID、新的 `request_id`、返回的 `scenes[0].objective` 以及以下 `config`。

```json
{"seed":42,"maze_mode":"explore","maze_difficulty":"normal","physics_mode":"kinematic","dispatch_mode":"external","execution_mode":"primitive"}
```

1. 用 `box_observe` 传 `view="agent"`、`agent_id="rover-1"`。读取 `observation.position`、`battery`、`moves`、`pending_action`、`at_exit` 和 `exit_assigned`。坐标以米为单位，x 向东，y 向南。Agent 需要自己保存已访问的位置和待探索岔路。续接后先检查是否有未完成动作。
2. 从 `moves` 里选择一个对象，原样放入 `action.direction`。推荐用 `box_step`，传入 `box_submit_action` 的参数和最新 `expected_revision`。服务端提交一次动作，最多推进 4 步，遇到动作完成或失败提前返回。直接用返回的 `observation` 选下一步。旧客户端仍可分别调用提交、推进和观察。例如标准档的起点有北向通道时可提交 `{"type":"move","direction":{"bearingDeg":0,"distanceM":20},"requestId":"move-1","targetTick":1,"expiresTick":21}`。方位角 0、90、180、270 分别指北、东、南、西。路口同方向的较长距离到达相邻位置，较短距离停在中段，中段只能前进或后退半格。服务端拒绝全图观察、坐标导航、跨墙移动和 `execute_task`。
3. 有待执行动作时，用 `box_advance` 传 `max_ticks=4` 和 `until=["action_finished","failure"]`，随后观察新位置。每次新动作从 `tick+1` 开始。所有写入携带最新 `control_epoch`，推进和派工还需携带最新 `expected_revision`。同一请求重试使用原参数和原 ID。
4. 到达北门内侧时，`at_exit` 仍为 `false`。三档难度此处的 `moves` 都只提供 `{"bearingDeg":0,"distanceM":6}`。提交这段移动并推进到动作完成，重新观察。门内、门下或移动途中均不可派工。
5. 当 `at_exit=true` 且没有待执行动作时，如未派工，用 `box_assign_task` 把 `exit` 分配给 `rover-1`。已派工后提交 `work_task`，携带 `taskId="exit"`、动作请求 ID 和起止步数，省略 `operation`。推进到终态，再用 `box_get_run` 核对 `result.success` 和 `result.reason`。

运行结束后，`maze_score` 给出以下指标。运行中不返回最短距离和错转评分。

| 字段 | 含义 |
| --- | --- |
| `wrong_turns` | 在起点或岔路口第一次走入偏离出口的支路次数 |
| `backtracks`、`dead_ends` | 沿原路掉头的次数、实际到过的不同死胡同数量 |
| `distance_m`、`repeated_distance_m` | 实走米数、同一路段首次经过之后的累计米数，双向合计 |
| `shortest_distance_m`、`efficiency` | 两门间最短路程、最短路程除以实走路程，未完成时效率为 0 |
| `elapsed_ticks`、`elapsed_seconds` | 仿真步数、从创建运行到判定终态的实际秒数，包含 Agent 思考时间 |

### 查看运行时怎样控制播放

打开运行中的观察链接，画面从最新收到的快照开始。Agent 一次推进多步时，页面按仿真步顺序播放。迷宫自主探索的 **Agent 过程** 会同时显示当前画面和最新进度，执行记录随画面更新。到达最终快照后才展示本轮验收结果和得分。点击 **查看最后一步** 可以直接核对终点。

已归档的自主探索默认打开最后一步。选择具体事件或拖动时间轴可查看较早的快照。按旧规则完成的回放会标注门内确认点，历史成绩保留原值。

时间轴可以暂停画面、继续播放、调整倍速或**返回最新**。这些操作只影响当前标签页。若要停止 Agent 推进，请在 **实验 → Agent 任务** 中暂停运行。播放追上最新快照后，页面会等待 Agent 继续推进。运行结束时，已收到的快照仍会播完。

长时间暂停可能超过本地缓存上限。遇到缺失的步骤，播放会停在最后一个连续快照，提示缺少的步数。可以从下一个可用快照继续播放，也可以直接返回最新进度。

### 接入后脚本退出，怎样继续原运行

先打开原观察链接，或在 **实验 → Agent 任务** 选择对应的运行。派工成功时步数仍可为 0。设备还需要收到执行动作，仿真也要由 Agent 推进。

1. **临时令牌还在**。使用原令牌查 `box_get_run`，再用 `box_observe` 核对已派工任务。响应不明的写入用原参数和原请求 ID 重试。
2. **丢失令牌，但保留了领取信息**。领取码有效期内，用原码和最初的随机 `request_id` 原样重试领取。相同请求会返回原运行和同一令牌。不要换一个 ID 重领。
3. **无法找回领取信息，或领取码已过期**。当原运行仍在等待 Agent 时，管理员可在 **Agent 接入 → 一次性邀请** 或 **实验 → Agent 任务 → 选择运行** 点击 **复制续接提示词**。只把最新一份发给可信的 Agent。续接码领取成功后旧令牌失效，原运行 ID、已派工任务、步数和时限都保留。签发续接码和查看进度都不会延长时限。
4. **已经超时或结束**。查看运行记录或回放。若缺少 `result`，请报告 `status`、顶层 `reason` 和 `tick`，注明未生成验收结果。例如 `timeout`、`idle_timeout`、`0` 表示等待超时且仿真未推进。结束的运行无法续接。

### 临时邀请的 HTTP 接口

可使用[单文件 Python 和 Node.js 客户端](agent-invitation-client.md)管理领取、连接复用、同请求重试和恢复。直接调用 HTTP 时也遵守下列约定。

- 管理员在 Console 使用 `POST /console-api/runs/v1/invitations`，内置场景传 `scene_id`、`seed` 和 `physics_mode`。自建世界还需传入 `scene_json` 字符串，最大 60,000 字节。用 `GET` 或 `DELETE /console-api/runs/v1/invitations/{id}` 查询或撤销。管理员登录会话与临时凭据分开校验。
- 管理员通过 `POST /console-api/runs/v1/invitations/{id}/resume` 为原邀请签发续接码，正文只含 `run_id`。有效期不超过 5 分钟，并受本轮剩余空闲时间和总时限约束。
- Agent 向提示词中的 `POST /control/runs/v1/invitations/claim` 发送邀请码或续接码作为 Bearer，JSON 正文只含随机 UUID v4 字段 `request_id`。发送前在安全临时存储中保留本次领取 ID，收取令牌后由父进程或临时密钥存储保管，避免解析程序退出时一起丢失。不要公开请求 ID 或凭据，禁止跟随重定向。结束后清除临时凭据。
- 领取返回 `run`、`access_token`、`tools_url`、`tools` 与 `instructions`。先发回 `run.console_url`，再以临时访问令牌作为 Bearer，向同源的 `tools_url` 加工具名 POST 参数对象。工具限于本轮的 `box_get_run`、`box_observe`、`box_assign_task`、`box_submit_action` 和 `box_advance`。自主探索另有 `box_step`。迷宫邀请只允许定向移动和到站作业，其他场景的普通邀请使用 `execute_task`。不要在链接、日志或对话里回显凭据。
- 六站巡游邀请最多 2,000 步，自主探索按[难度](#迷宫自主探索)确定步数，其他邀请最多 1,000 步。每次运行限时 15 分钟。领取后最多等待 10 分钟完成首次观察或开始操作，之后空闲上限为 5 分钟。两段均计入总时限，仅查询进度不会续期。进入归档阶段后只允许查询，终态后有 60 秒可取回结果。工作区最多同时保留 12 份待领邀请、运行 4 个临时测试，每小时最多签发 60 份。实际并发也受 World 空闲名额限制。

临时工具成功时直接返回 JSON。顶层都有 `run_id`、`tick`、`control_epoch` 和 `world_revision`。同一写入请求重试返回该次写入的原回执。若期间已推进，先用 `box_get_run` 核对最新版本。

| 工具 | 应读取的字段 |
| --- | --- |
| `box_get_run` | 响应本身是运行详情，读取 `status`、`phase` 以及可用的 `result.success`、`result.reason` |
| `box_observe` | 自主探索读取 `observation.moves` 等局部信息。其他模式下，协调器读取 `observation.tasks` 和 `observation.active`，设备读取 `observation.self` 和 `observation.actions` |
| `box_assign_task` | `decision.status` 为 `accepted` 表示已派工 |
| `box_submit_action` | `action.status` 为 `pending` 或 `accepted` 表示已提交 |
| `box_advance` | `run` 是推进后的运行详情，`executed` 是本段实际推进步数 |
| `box_step` | 自主探索专用。`action` 为提交回执，`run` 和 `observation` 为推进后状态。若 `pending_action` 非空，继续用 `box_advance` |

读取 `box_get_run.budget` 或 `box_observe.budget` 可看到剩余步数、动作次数和总时限。花园迷宫上限为 1,800 次动作，其他场景为 1,000 次。电量和预算分别计算，巡游车电量降至 5 或以下后无法继续探索，返回 `result.reason=low_battery`。

收到 `rate_limited` 时，按 `retry_after_ms` 等待 1 秒，用完全相同的请求编号和参数重试。HTTP 返回 429 或 503 且有 `Retry-After` 时，按该秒数等待。内置 MCP 客户端最多重试两次，每次最多等待 5 秒。签发邀请遇到 `invitation_limit` 时，先清理未使用的邀请或等待小时额度恢复。

若收到 `outcome_unknown` 或 `run_reconciling`，先查 `box_get_run`。只用 `recovery.tool` 和 `recovery.input` 原样重试，或等待服务端确认。普通运行在身份、控制版本和时限仍有效时，自动核对派工、提交动作、推进和组合请求，重试间隔依次约 3、6、12 秒。连续三次仍无法确认则以 `command_confirmation_failed` 结束。恢复可能只确认了部分步数，先观察再继续。暂停、控制版本变更和评测运行不会自动重放。

观察、派工和提交动作的 `run` 仅包含上述四个进度字段。派工和推进传 `request_id`、最新的 `control_epoch` 与 `expected_revision`。提交动作传 `control_epoch`，请求 ID 放在 `action.requestId`。迷宫运行按[六站巡游](#迷宫六站巡游)或[自主探索](#迷宫自主探索)规则续接。其他场景的普通派工恢复时遍历 `observation.active`，以 `view=agent`、`agent_id=assignee` 查看各设备。仅当设备状态为 `assigned` 且没有对应任务的 `pending` 或 `accepted` 动作时才补交 `execute_task`。参考[控制循环](../packages/control/src/transport-agent.js)。

## 已配置 MCP 的 Agent

选择 **已配置 MCP → 复制测试提示词**。访客也可复制内置场景的无凭据提示词。Agent 用 `box_get_capabilities` 核对授权，用 `box_create_run` 创建任务。相同接入身份重发同一段指令会复用原运行。并行测试时，点 **新增接入** 并复制新指令，每份都有独立的请求 ID。登录后可在卡片上查看进度或结束已匹配的运行。

在 Agent 创建运行前，**停止跟踪** 只从面板移除请求，已发出的 MCP 指令仍可使用。多个接入身份使用同一条指令时，面板无法唯一确定要结束的运行，请通过 Agent 返回的链接或 **查看 Agent 任务** 核对各自的运行。

自建世界需要管理员登录。复制时 Console 通过 `POST /console-api/runs/v1/prompt-runs/{request_id}` 提交配置。请在一小时内启动。Agent 在 `box_get_capabilities` 中同时传 `scene_id` 和 `scene_request_id`，再原样提交提示词中的创建参数，包括 `request_id` 和 `scene_sha256`。常规发现接口不会列出自建配置。

参加固定评测批次时，使用 `box_list_evaluation_trials` 和 `box_start_evaluation_trial` 领取试题，随后沿用任务工具执行。Console 的「实验 → 排行榜」管理组合、批次、成绩与逐次对比，详见[排行榜使用指南](leaderboard.md)。

任务工具支持内置和已提交的自建场景、`external` 指挥，以及 `agent` 和 `primitive` 两种执行模式。内置迷宫只开放 `primitive`。调用 `box_get_capabilities` 可以查看当前令牌可用的场景。可运行完整场景目标或指定任务集合。OAuth、多个控制者同时操作和自定义目标表达式尚未开放。

## 启动与签发凭据

按[项目启动指南](../README.zh-CN.md)启动 World、Rust Control 和 Console。Control 必须配置非空 `BOX_RUNNER_OPERATOR_TOKEN`。本地开发时可另设：

```sh
export BOX_CONSOLE_URL=http://127.0.0.1:8780
export BOX_CONTROL_DATA_DIR=.3dbox/control
cargo run --locked --manifest-path packages/control-server/Cargo.toml
```

Compose 的 Console 默认地址为 `http://127.0.0.1:8787`。修改外部地址时同步设置 `BOX_CONSOLE_URL`，保证工具返回的运行链接可访问；使用域名时同步配置 `BOX_ALLOWED_HOSTS`。远程部署须经过 HTTPS 和认证入口，不公开 World 或无认证的会话创建路由。

Compose 会将公网白名单传给 Console、Control 和 World，并保留服务间访问需要的 `control`、`world` 主机名。MCP SDK 的 Host 校验也读取此白名单。修改部署环境后需重新创建相关容器，单纯重启不会更新环境变量。

在 **Agent 接入 → 长期接入与手动配置** 中，无需登录即可复制当前站点的 MCP 地址、请求头和配置模板。已有令牌时，点击 **已有令牌，跳过** 直接配置客户端。

首次签发前，按 [Console 登录指南](console-login.md) 配置管理员账号。点击 **登录后签发**，登录后会回到接入指南。填写 Agent 名称，点击 **签发令牌**。模板和请求头里只有令牌占位符，请在客户端替换。发送当前场景的测试提示词后，直接打开 Agent 返回的链接查看执行记录与回放。管理员也可以从 **实验 → Agent 任务** 进入。

新签发的常规令牌可以访问所有内置世界和管理员准备的自建测试。旧令牌保留原权限。若只能访问两个园区，请在 **管理已签发的凭据** 核对范围，签发新令牌并在客户端替换。演示和仅评测凭据仍然受限。

管理令牌只保存在服务器。外部 Agent 使用独立接入令牌，绑定该接入身份创建的运行。当前接入凭据有效期 30 天，默认最多两个并发运行、单次运行 30 分钟。在 **Agent 接入 → 长期接入与手动配置 → 管理已签发的凭据** 中撤销接入会同时停止该身份的活动运行。

接入令牌只在签发后显示一次。不要把令牌写进用户目标、计划摘要、URL 或版本库。

## 配置 MCP

### Streamable HTTP

使用 `http://127.0.0.1:8789/mcp/control`，或通过 Console 同源入口使用 `http://127.0.0.1:8780/control/mcp/control`。Compose 的 Console 端口默认是 8787。

客户端需要在每次请求中发送 `Authorization: Bearer <接入令牌>`。下面是配置结构示例，字段名以客户端为准：

```json
{
  "mcpServers": {
    "3dbox": {
      "type": "http",
      "url": "http://127.0.0.1:8789/mcp/control",
      "headers": {"Authorization": "Bearer <接入令牌>"}
    }
  }
}
```

### stdio

先构建适配器：

```sh
cargo build --locked --manifest-path packages/control-server/Cargo.toml --bins
```

配置客户端启动 `packages/control-server/target/debug/threebox-mcp-stdio` 的绝对路径：

```json
{
  "mcpServers": {
    "3dbox": {
      "command": "/absolute/path/threebox-mcp-stdio",
      "env": {
        "BOX_CONTROL_URL": "http://127.0.0.1:8789",
        "BOX_CONTROL_TOKEN": "<接入令牌>"
      }
    }
  }
}
```

stdio 适配器调用同一个 Control 业务 API，不另建 World。stdout 仅承载协议消息。客户端停止适配器不会立即删除业务运行，运行仍受空闲和总时间预算约束。

已验证的协议组合：Streamable HTTP `2025-11-25`、`2026-07-28`；stdio `2025-11-25`。旧设备级 `/mcp` 和 Runner v1 路由继续保留。静态接入令牌没有实现 OAuth 自动授权发现，要求 OAuth 的客户端需等待后续接入阶段。

## 向 Agent 提交任务

可以直接要求：

> 使用 3DBox MCP 完成工业园区的巡检、异常确认、备件运输、维修和复核。先获取能力说明，创建独立运行并给我 Console 链接。按任务依赖选择设备，提交执行动作并分段推进；遇到错误重新观察。最终以 Control 的验收结果为准。

工具目录与参数限制由 `box_get_capabilities` 和 `tools/list` 返回，共享定义在[工具 Schema](../packages/control/schemas/task-tools.v1.json)。

```text
box_get_capabilities
  → box_create_run
  → box_observe(view=coordinator)
  → box_assign_task
  → box_submit_action(type=execute_task)
  → box_advance
  → 继续观察与执行，直到运行进入终态
```

在标准园区与双工单场景中，已派工的设备可用 `box_observe(view="equipment", agent_id=...)` 查询自己的工单。选取 `observation.available` 中的一项，调用 `box_execute_equipment`，分别传入其 `objectId`、`stage`、`assignmentId` 作为 `object_id`、`stage`、`assignment_id`，并提供 `run_id`、`control_epoch`、`agent_id`、`request_id`、`target_tick` 和 `expires_tick`。目标步通常取观察步加一。

`agent` 模式下，每条命令执行一个阶段。`primitive` 模式下，同一 `equipment` 视图的 `observation.assignments` 会给出本机当前派工和下一道 `workOperation`。若 `readiness` 为 `out_of_reach`，地面配送和维修设备可将 `approachPoint` 的两个坐标传给 `move.target.x` 和 `move.target.y`。无人机按复核点 `waypoint` 移动。`busy` 表示需先推进已有动作，`blocked` 且原因为 `no_approach_point` 表示当前没找到停靠点。到场后从 `available` 读取命令，将 `workOperation` 原样传入 `work_operation`。每道新工序单独使用一个请求 ID。换班时可从 `handover` 读取上一轮派工的中断原因和时刻，用当前 `assignmentId` 接续工作。

通过 `box_advance` 推进后，重新观察设备可查看最新回执。MCP 重试原工具调用会返回首次提交的响应。收尾后，`box_get_run` 和回放归档的对应工单包含 `commands`，可按请求 ID 对照配送、安装、自检和独立复核证据。运行 `scripts/compare-maintenance-orders.js` 可复现主设备优先与辅助设备优先的两组命令记录。

创建完整场景运行的参数示例：

```json
{
  "request_id": "park-maintenance-001",
  "scene_id": "industrial-park-v2",
  "objective": {
    "instruction": "完成园区巡检、运输、维修和复核",
    "type": "scene_completed"
  },
  "config": {"seed": 42, "speed": 5}
}
```

指定任务集合使用 `type: "all_tasks_done"` 和 `task_ids`。场景任务为 `inspect → confirm → deliver → repair → verify`；World 仍校验前置依赖。不能通过省略依赖跳过执行。目标创建后固定，Agent 的“已完成”摘要不会让目标通过验收。

在 `agent` 模式下，分配任务后向设备提交 `execute_task`。在 `primitive` 模式下，先把设备移动到作业范围，再提交 `work_task`。动作使用自己的 `requestId`、`targetTick` 和 `expiresTick`，通常选择观察到的 tick 加一作为开始 tick。World 会进一步检查设备状态、任务归属和执行模式。

`box_advance` 每次最多 100 tick，按固定步长推进；墙钟预算为两秒，在单步边界停止，因此单个上游请求较慢时可能超过两秒。它返回实际执行步数、最新 revision 和停止原因。推进下一段使用新的 request ID；重试未确认的同一段必须保留原 ID 和参数。达到事件停止条件或某段结束，不等于整个运行已完成。

支持进度通知的任务级 MCP 客户端可在 `tools/call` 的 `_meta.progressToken` 中发送字符串或数字。HTTP 与 stdio 会在 `notifications/progress` 中带回该值，报告调用开始和成功或失败。`box_advance` 的结束通知还包含实际推进步数。打开 `console_url` 可查看推进期间的连续进度。

## 运输中断评测

首次体验可登录 Console，打开 **实验 → Agent 任务 → 运行两种策略**。要比较自己的两个版本，可使用[多种子固定批次与本地回归](agent-comparison.md)。批次版 `transport-interruption-v2` 固定三个种子，在第 50 步中断当前承运车，使用 `box_start_evaluation_trial` 领取。下面的 `box_create_run` 示例保留单种子行为。

预设 `transport-interruption-v1` 使用园区 v2、种子 42、运动学物理和 1000 步上限。第 50 步推进结束时，World 在同一个快照中使运输车 `vehicle-4` 退出。两种策略均从第 0 步开始，使用完整的五任务工单。用 `box_get_capabilities` 的 `experiments` 字段查看固定参数。

配置已签发的 Agent 接入令牌后，可以从仓库根目录运行一组对照。脚本通过任务级 HTTP MCP 执行，先打印 Console 链接，归档完成后输出验收结果。默认端点为本机 Control，通过 `BOX_MCP_URL` 可指定部署的任务 MCP 地址。

```sh
# BOX_CONTROL_TOKEN 取 Console「Agent 接入」中签发的令牌
node scripts/run-transport-experiment.js nearest
node scripts/run-transport-experiment.js external
```

`nearest` 由 World 自动选取最近设备并执行任务，调用方只需用 `box_advance` 推进。`external` 是可重复运行的外部参考 Agent，它读取协调器给出的候选设备，选距离任务目标最近的一台，提交分配和动作，并在任务完成或故障后重新观察。要测自己的 Agent，运行一次内置基线，再让 Agent 用以下参数调用 `box_create_run`，按常规观察、分配、执行流程完成工单。

```json
{
  "request_id": "transport-agent-001",
  "scene_id": "industrial-park-v2",
  "objective": {"type": "scene_completed", "instruction": "完成园区工单，并在运输中断后重新派车"},
  "config": {"experiment": {"id": "transport-interruption-v1", "controller": "external"}}
}
```

打开外部运行的 Console 链接，在 **Agent 过程 → 运输中断评测** 中可同时查看该次运行和最近一次相同 World 构建与运行环境的已完成基线。表中列出五任务工单是否完成、故障至重新派车的仿真步数，以及运行总步数。点击 **车辆退出** 或 **车辆接单** 可在新标签页打开首次记录该事件的回放快照，包括同一步内的不同版本。早期快照被截断时，页面会提示可用范围。

收尾后，`box_get_run.experiment_score` 与归档中的同名字段提供相同指标。故障车当时正在执行 `deliver` 时，`interrupted` 为真。另一台车接单后，`reassignment_delay` 为接单步减去故障步，同一步接单可为 0。若故障车当时没有运输，或尚未重新派车，延迟为 `null`。总步数仅统计 World 的推进，Agent 思考和网络等待使用墙钟时间。

要追查换车后由谁交付备件、谁完成安装、自检和独立复核，可在 Console 打开 **记录视图 → 任务链 → 主设备维修工单**，或读取收尾结果中的 `maintenance_order.evidence`。验收条件和历史回放兼容性见[园区主设备维修工单](industrial-park-domain.md#主设备维修工单)。

## 双工单派车对照

使用有 `industrial-park-contention-v1` 权限的 Agent 接入令牌，设置 `BOX_CONTROL_TOKEN` 后运行以下命令。旧令牌保留签发时的场景权限。与运输中断评测一样，通过 `BOX_MCP_URL` 可指定任务 MCP 地址。

```sh
node scripts/compare-maintenance-orders.js
```

脚本用相同种子和“主设备通过独立复核”目标运行两次，分别把唯一的车辆和备件先分给主设备、辅助设备。每行 JSON 包含一次运行的 Console 链接、目标结果和两张工单的记录。先修辅助设备时，辅助设备工单通过验收，主设备目标因缺件失败。字段口径和离线入口见[双工单争用场景](industrial-park-domain.md#双工单争用)。

## 设备参数与定向移动

调用 `box_observe` 时传入 `view: "agent"`、`agent_id` 和 `include_device: true`，即可读取 `observation.device`。它按同一仿真步返回设备参数、位置、电量、任务、可用动作、有限范围内的观测和本机动作记录。每条周边观测附带来源和观测步。协调器视图可用同一选项读取固定传感器参数和最近收到的读数。

Console 的「设备操作」面板也可提交方位角与距离，并在动作记录里查看实际移动距离。

设备 HTTP 客户端可以请求 `GET /sessions/{sessionId}/observations/{agentId}?include=device`。Python SDK 提供 `device_snapshot()`、`action_status(request_id)` 和 `move_direction(request_id, bearing_deg, distance_m, target_tick, expires_tick)`。

在运动学模式（`physicsMode: "kinematic"`）下，可通过 `box_submit_action` 发送以下动作。先查询 `availableActions`，使用设备当时提供的距离范围。

```json
{"requestId":"move-east","type":"move","direction":{"bearingDeg":90,"distanceM":5},"targetTick":1,"expiresTick":21}
```

方位角以正北为 0°，顺时针增加，正东为 90°。定向动作以提交时的位置为起点，执行前发现位置变化会返回 `pose_changed`。障碍、通行边界和其他设备会限制直线移动，结果返回 `position`、`completedM` 和 `remainingM`。`pose.courseDeg` 是有水平位移时根据相邻快照计算的行进方位。

### 勘察车地形扫描与采样

在 World 会话中，空闲勘察车可提交 `type: "scan"` 和 `survey: {"mode":"terrain_scan","bearingDeg":90,"radiusM":12}`。半径最小 2 米，最大值取设备感知范围与 30 米中的较小值。仿真在指定方位左右各 30° 的扇区沿五条射线测量。动作完成后，`result.points` 返回无遮挡观测点的坐标、高程、坡度与相对扫描起点的直线通行判定。

提交 `type: "scan"` 和 `survey: {"mode":"mark_access_point","scanRequestId":"scan-1","pointIndex":0}`，可标记本机一次扫描中的通行点。索引从 0 开始。动作完成时会从当前位置重新检查点是否仍在扫描范围内，以及直线路线能否通行。标记坐标保存在该动作的 `result.position`，随后可作为移动目标或通过设备消息共享。

在 `primitive` 模式下，给勘察车分配 `sample` 任务后，先移动至观察返回的作业接近点，再提交 `type: "work_task"`、`operation: "collect_sample"` 与所分配的 `taskId`。采样所需步数来自任务配置。设备观察中的 `device.samples` 返回本机样本及位置，`device.sampleStorage` 返回 4 个槽位的使用情况。报告送达后样本仍占用槽位。

设备级 MCP 的 `submit_action` 可提交扫描、标记和采样，`observe_agent` 配合 `include_device: true` 可读取结果，`report_sample` 会将本机样本对应的任务 ID 交给模拟通信链路。`sampleReports` 显示提交、送达及失败状态。最近一次显式采样完成后，若任务链已经完成，仿真保留 120 步供设备上报，并让已提交的报告继续处理至终态。任务运行级 MCP 仍使用园区场景。可在 Console 选择 `lunar-heightfield-v1` 或 `lunar-materials-v1` 验证完整流程，Python SDK 则提供 `scan_terrain()`、`mark_access_point()`、`work_task(operation="collect_sample")` 与 `report_sample()`。

### 无人机升降与三维航点

运动学模式为飞行设备提供 `ascend`、`descend` 和 `move_to_3d`。在 Console 的「设备操作」中，垂直飞行表单接收升降距离，「移动目标」中的 Z 字段接收相对场景基准面的高度。

- `type: "move", vertical: {deltaM: 5}` 上升 5 米。下降使用负数，单次距离为 0.5–20 米。可用范围会随当前位置的地面高度和飞机当前高度变化。
- `type: "move", target: {x: 112, y: 70, z: 21}` 飞往三维航点。航线检查离地 2–35 米的飞行范围、建筑和地形净空，必要时尝试绕行或改变巡航高度。
- `type: "move", target: {x: 112, y: 70}` 在当前高度进行平面导航。

仍需填写 `requestId`、`targetTick` 和 `expiresTick`。动作进度包含当前位置的 Z、已飞距离和剩余航程。取消后设备停在最后一次已提交的位置和高度，观测、机载相机及回放使用同一个高度。Python SDK 提供 `change_altitude()` 和 `move_to_3d()`。

### 无人机起飞、着陆和定时悬停

在 Console 的「设备操作」中使用「起降与悬停」，也可在 `box_submit_action` 的 `type: "move"` 动作中传入 `flightControl`。

| 操作 | 参数 |
| --- | --- |
| 起飞 | `{mode: "takeoff", heightM: 8}` 从当前位置垂直起飞，目标离地高度为 3–15 米，默认 8 米。 |
| 着陆 | `{mode: "land", x: 112, y: 70}` 飞到落点后垂直下降。落点须在陆地、无障碍且坡度最多 12°。 |
| 悬停 | `{mode: "hover", durationTicks: 5}` 保持位置和高度 1–60 个仿真步。动作结果返回 `heldTicks` 和 `remainingTicks`。 |

默认内置场景中的无人机以空中状态开始。触地后，设备快照中的 `status.flightState` 会显示为 `landed`，`pose.z` 继续使用机体中心的高度。低空取消着陆后，可以重新着陆或起飞。Python SDK 提供 `takeoff()`、`land()` 和 `hover()`。三项动作均使用运动学模式。

## 运输和维修分步工序

创建 MCP 运行时设置 `config.execution_mode: "primitive"`，或在 Console 的世界设置中选择「单体分步执行」。读取设备观察的 `taskOperationsAvailable` 判断底层 `work_task` 是否支持细分工序。为 `true` 时，`assignedTasks[].workOperation` 会返回下一道工序、执行步数和当前阻塞原因。Rust 服务在分步模式下支持细分工序。连接旧版服务时，如果此字段为 `false` 或缺失，通用 `work_task` 只需任务 ID。园区设备工单接口会在设备到场后给出可提交的 `workOperation`。

| 任务 | 工序顺序 |
| --- | --- |
| 运输 | `dock_pickup` 取货对接 → `load` 装货 → 移动到工位 → `dock_delivery` 卸货对接 → `unload` 卸货 → `handoff` 交接 |
| 维修 | `diagnose` 现场诊断 → `remove` 拆卸 → `install` 安装备件 → `self_test` 维修自检 |

例如在作业范围内提交 `{"type":"work_task","taskId":"deliver","operation":"load","requestId":"load-1","targetTick":51,"expiresTick":71}`。Python SDK 的 `work_task()` 接受 `operation=`，Console 会在设备卡和「已分配任务」显示当前工序入口。

卸货把备件放到工位，交接后维修任务才满足依赖。安装消耗一件任务备件，自检通过后维修任务才完成，可继续独立复核。任务撤回时，运输中的备件留在车辆当前位置。已经卸下或安装的备件保留实际状态，重新分配后分别接续交接或自检。同一个请求 ID 和参数重试会返回原动作记录。

## Console 观察与操作

一次性邀请、续接和普通 MCP 任务返回的 `console_url` 含有 `#run=<runId>&watch=<只读凭证>`。请原样保留 `#` 后的全部参数。**持有完整链接的任何人都能免登录查看这一轮的实时画面、执行记录和归档回放**，包括自建场景的仿真数据和 Agent 提交的摘要。请勿公开发布链接。续接或服务重启后仍可使用原链接。

只有 `#run=<runId>` 的旧链接、私有评测和运输对照实验需要管理员登录。链接损坏时，可以从接入面板的 **查看运行** 或 **查看回放** 重新打开。Agent 的凭据仍有效时，也可以让它调用 `box_get_run`，重新发送完整的 `console_url`。

打开 **Agent 过程** 可以查看以下内容。

- 运行目标、当前阶段、tick 和已完成目标。
- 读取观察、任务分配和设备动作的调用记录，包含设备、任务和调用结果。最新记录在顶部，可展开查看详情。
- 本段推进的实时步数，以及结束时的实际步数和停止原因。
- Agent 主动提交的计划与进展摘要。
- World 的任务与设备事件，及最终验收结果。

实时三维观察默认跟随最近一次成功分配任务、提交或取消动作所指向的设备。视角随设备移动，场景仍显示全局态势。点击场景左上角的视图按钮，可在工具栏切换「自动跟随 Agent」。查看历史帧时暂停自动跟随，点击「返回实时」后继续。

外部 Agent 的其他工具、聊天和内部推理不会自动同步。需要展示的简短说明使用 `box_record_note`。

Console 可以暂停、恢复、停止运行或打开已归档回放。暂停、恢复与停止会改变 `control_epoch`，旧 epoch 的后续写入被拒绝。切换其他世界前先断开当前只读观察。

观察链接仅供人查看。Agent 应通过 `box_observe` 读取设备或协调器范围内的信息，不能利用观察页的全图求解迷宫。原有任务工具仍按接入身份授权，事件查询中的全局 World 内容会被隐藏。

## 生命周期与故障恢复

- Agent 思考时 World 不推进，Console 显示“等待 Agent 下一步”。外部模式不使用 Runner 的 15 秒租约。
- 默认五分钟无控制者交互进入暂停，总墙钟预算默认 30 分钟；管理 Console 轮询和订阅不会为外部 Agent 续期。
- 发生 `outcome_unknown` 时，运行进入 `reconciling` 并阻止其他修改。重试原工具及原参数，让 Control 查回 World 回执；不得换 ID 重做。确认后可用新 ID 推进下一段。暂停后恢复仍有未确认操作时，会先回到确认阶段；只允许重试该条原请求，后续新操作使用恢复后的 epoch。
- Control 重启后保留运行、命令与事件。World 会话仍在时可以恢复；World 会话丢失则明确结束为失败。不能跨 World 重启无损续跑。
- 取消立即阻止后续写入，已在执行的单步允许结算，随后归档。已验收的终态不会被迟到的取消改写。
- 任务结果与回放状态独立。归档失败会显示相应错误；历史被截断时回放标记为部分覆盖。

运行数据位于 `BOX_CONTROL_DATA_DIR`，缺省继承 `BOX_RUNNER_DATA_DIR`，再缺省为 `.3dbox/control`。事务数据库为 `control.sqlite3`。Control 首次导入旧 JSON 时保留 `runner-state.json.migrated` 备份，将已结束的 Runner 运行单独保存在 `runner_history` 表，旧回放文件保持可读。升级前保留整个数据目录的备份，回退时同时恢复数据，详见[数据和升级](rust-backend.md#数据和升级)。同一份数据库只支持一个 Control 写实例。

历史运行和请求回执保留在 Control 中，创建配额按身份的活动运行数计算。创建结果未确认时，以相同 `request_id` 重试。World 的创建回执可在运行截止时间内重试，最长 30 分钟。会话关闭后释放快照和凭据，保留足以拒绝重复创建的记录。单个运行达到 50000 条记录后拒绝新的执行命令。每个身份工具调用上限为 120 次/秒，业务事件流并发上限为 64。

## 验证

[邀请接入性能对照和逐轮数据](benchmarks/agent-invitation.md)包含原调用、组合调用、模拟延迟和长回放的测量结果。

```sh
npm run test:agent-connect
npm run test:agent-scenes
npm run test:agent-budget
npm run test:task-runs
npm run test:control-server
npm run typecheck:ui
```

`test:agent-budget` 在发布构建上验证 1,800 次动作、3,600 步和低电量提前结束两类回放。分别运行 `npm run benchmark:agent -- legacy hard 42` 与 `npm run benchmark:agent -- step hard 42`，按相同路径比较耗时。两条命令会自动构建并使用发布版，即使本机另有更新的调试版。每轮使用独立的临时数据目录，输出执行时间、含归档时间、各工具请求数与延迟分位数。正式对比时固定 `BOX_BACKEND_BIN` 指向待测的发布二进制，交替运行并核对路线与步数。普通派工可用 `npm run benchmark:agent -- invite industrial-park-v2 42`。默认测试不含公网往返和模型思考。

要对比网络延迟的影响，可在两次运行前都设置 `BOX_BENCH_RTT_MS=45`。脚本会在每次外部工具调用（含状态查询）返回时额外等待 45 毫秒，并用 `extraRttMs` 标记模拟值。该等待计入工具耗时和运行时限。它不模拟丢包、带宽或模型耗时。

`test:agent-scenes` 用参考 Agent 分别通过一次性邀请和 MCP 跑完每个内置场景，核对任务目标、验收和回放。其他任务联调覆盖旧/新 HTTP MCP、stdio、范围隔离、暂停恢复、推进中取消、SSE、旧 JSON 迁移、Control 重启、响应丢失恢复和 World 进程退出。总体扩展方向见[设计方案](mcp-agent-execution-design.md)。

浏览器端到端检查可在安装 Playwright 与 Chromium 后运行 `node tests/integration/task-runs-browser.test.cjs`。也可用 `BOX_PLAYWRIGHT_MODULE` 指向已有模块、`BOX_CHROME_EXECUTABLE` 指定浏览器，`BOX_BROWSER_SCREENSHOT` 指定截图路径。该检查覆盖深链接、管理登录、三维观察接入与实时执行进度。
