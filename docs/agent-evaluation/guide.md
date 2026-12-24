# 在自己的场景里测试 Agent

同一个场景可以只搭建、运行自动流程，也可以发布多份独立试题。**场景编辑器 → Agent 试题** 可直接进入出题页。已有作业图也可以从 **任务编排 → Agent 试题** 提取。完成搭建教程后仍留在原场景。无人机试飞由训练入口单独开启。

这里的评测对象是通过 MCP 派工、提交执行动作并决定何时推进的外部程序。地面设备使用平台自动导航。试题可测读取状态、条件判断、调度顺序、协作时间与执行完整性。得分不能直接说明底层驾驶或避障水平。

## 先跑一个可重复的例子

在仓库根目录使用 Node.js 22.13+、Rust 和 Python 3.11+。首次运行会构建 Rust 服务。以下命令不需要账号、密钥或正在运行的服务器。

```sh
npm ci
npm run eval:survey -- --example courtyard --out .3dbox/practice/courtyard
npm run eval:survey -- --example warehouse --out .3dbox/practice/warehouse
npm run eval:survey -- --example routes --out .3dbox/practice/routes
```

| 样题 | 给 Agent 的选择 | 用内置参考脚本复跑时应看到的现象 |
| --- | --- | --- |
| 庭院 `courtyard` | 巡检水池后按 90% 电量门槛选一个去向 | 总选首项 2/4，按读数选择 4/4。两个种子分别换序，四轮来自两种初始环境 |
| 仓库 `warehouse` | 清点两区，再复查发货台。两车到点后须共同作业至少一步 | 同时派发与协调到达均于第 43 步完成。实际共同作业分别为 0 步和 4 步，只有后者通过 |
| 开放规划 `routes` | 三选二，再复查。全部授权设备避开缓冲区 | 选择缓冲区的策略违规。先西后东或先东后西都可以通过。提前派发复查失败 |

每次运行启动临时 Scene、World 和 Control，两个 Worker 分别用独立接入令牌领取同一组用例。结束后关闭临时服务。输出目录内的 `comparison.md` 和 `comparison.json` 记录配对结果，`calibration.private.json` 保存校题矩阵，`evidence/` 保存每轮判据和观察，`replays/` 保存可在工作台导入的回放。输出包含私有数据，请自行保管。练习数据不会进入现有工作区。脚本结果用于验证判定逻辑，不能代替真实模型试用。

### 直接在画布上打开样题

可以先下载[完整样例包](../../output/agent-survey-examples.zip)。解压后在 `inputs/` 找到下表中的文件，或者直接使用表格内的链接。包内还有 4 组命令行对照、14 份逐轮证据和配套回放，打开各目录下的 `comparison.md` 即可阅读。

进入 **场景编辑器 → 工程文件 → 导入文件**，导入第一列的工程。点 **Agent 试题 → 草稿 → 导入私有草稿或定义**，选择第二列的文件。导入会创建独立草稿。已有自动流程和其他试题保持原样。

| 工程 | 可导入的定义 | 值得修改的节点 |
| --- | --- | --- |
| [庭院](example/courtyard.3dbox) | [courtyard.draft.json](example/courtyard.draft.json) | 把 90% 阈值改为 60%，检查为什么无法覆盖两个方向 |
| [仓库](example/warehouse.3dbox) | [warehouse.draft.json](example/warehouse.draft.json) | 把所需共同作业调为 4 步，核对哪些工作步计入 |
| [同一仓库](example/warehouse.3dbox) | [routes.draft.json](example/routes.draft.json) | 在俯视图移动禁区，检查两种路线的合法性 |

## 在画布上出题

### 从空白工程开始

1. 在 **场景编辑器** 中添加模型、基础形状或障碍物。要控制车辆，展开 **仿真对象** 添加 **移动设备**。设备要有固定出生点、地面移动方式和巡检能力。可以先搭建和保存空场景。
2. 点 **Agent 试题 → 草稿 → 空白试题**。在 **题面与设备** 填写名称、可选背景并勾选授权设备。在 **目标调度** 下可以选择 1 至 8 台设备。背景会直接发给参测方，避免写入答案和种子。
3. 在左侧点选现有巡检作业，或用 **静态对象** 生成仅供本题使用的作业。**新增题内作业** 可以绑定目标对象、输入 X 与 Z 或直接在俯视图点选。紫色圆点是作业，绿色方块是授权设备，灰色是障碍物。每项作业都有独立名称、设备类型与工作步数。目标落在障碍物内时，点底部问题即可修改。
4. 点顶部的 **平台 · 开放作业** 节点。可从第 0 步开始，指定出发步数，复用没有输入的等待节点，或自定义等待。自定义条件可以组合步数、设备电量、设备状态、与区域中心的距离、可用设备数和故障设备数，选择全部满足或任一满足，设置最大等待步数。等待超时且没有可行解时，校题会拦截。
5. 选 **约束 · 派发与协作** 设置至少完成几项、是否指定收尾、共同作业步数和禁区。**验收规则** 展示每个判据，点它返回相应节点。打开 **Agent 视角** 核对领题时可见的文字和触发后才可见的信息。
6. 在 **用例与预算** 填写种子、5 至 500 步和 10 至 1800 秒的预算。系统会根据结构化规则生成公开指令。点击 **去校题**。如果原场景没有作业，系统会提示发布独立场景副本，原草稿仍可以保持零作业。

右侧编辑支持撤销和重做。小屏用 **素材 / 节点图 / 属性** 切换。草稿按工程保存在当前浏览器。用 **草稿 → 导出私有草稿** 备份或在另一工程导入。导入时只预选相同 ID，核对名称、位置和时长后确认。缺失的引用可先保留，修复后才允许发布。场景内容变化时可用 **核对变化** 或 **重新绑定引用**。固定坐标会按米保留，请结合新地图复查。

### 从庭院的自动流程提取一道决策题

导入 [courtyard.3dbox](example/courtyard.3dbox)，打开 **任务编排 → Agent 试题**。系统能从一个直接接入前置作业、连接两个巡检去向的电量分支提取候选。原电量门槛是 60%，原流程还检查位置。试题只取电量规则，发布页面列出移除的自动条件和连线。复杂分支无法直接转换时，可手动选择题型并绑定作业。

- 点 **Agent · 二选一**，将门槛设为 **≥ 90%**。保留种子 `42, 1000` 和 100 步预算。60% 只覆盖一个方向，适合测试校题提示。
- 前置作业、满足项、其余项必须是三项不同的巡检作业，授权一台能执行这三项的设备。两个去向在水池作业完成时同时开放。判断错误的合法派工也会生效。执行完成后由服务端判定。
- 点击 **去校题 → 保存并发布场景版本 → 开始校题**。同一场景已有该版本时跳过场景发布。矩阵应有 16 行，包含两个种子、两种列表顺序和四种策略。点行查看实际观察和验收。参考脚本在第 5 步获得前置作业，第 23 步到达决策点，读数为 86.795% 或 92.795%。
- 公开规则使用千分之一百分点的整数，90% 对应 `90000`。第 23 步是这组参考策略的实测结果，触发依据是水池作业完成。决策截止按真实时间计算，反复观察、零步推进和重连不会重置时限。

![选择庭院试题的二选一节点，在右侧设置电量门槛和等待决策的时限](../../output/agent-survey-decision.png)

### 从同一仓库创建不同任务

导入 [warehouse.3dbox](example/warehouse.3dbox)。从合流提取后，清点西区、清点东区和复查发货台共三项，复查被标为收尾作业。下面各题可以通过 **复制为新草稿** 分开保存。

- **先后约束**。至少完成三项。复查派工之前必须完成另外两项。提前复查的请求能够执行，验收时按事件序号判定先后。
- **并行调度**。再勾选 **要求两台设备同时作业**，选择东、西区，设置重叠至少一步。须由不同设备执行。重叠累计取双方真实工作步的交集，行驶、等待和同时派工均不计。
- **覆盖与禁区**。取消共同作业要求，加入抽查缓冲区，最低完成数量设为三，收尾仍是复查。勾选 **限制设备进入禁区**，选择缓冲区作为中心，半径 1.5 米。四个候选都可派发，允许多条有效执行顺序。检查从初始帧至终止帧每个仿真步的授权设备中心，距离等于半径也算违规。自动导航不会替 Agent 规避业务禁区。逐步采样无法证明两帧之间从未穿越。

覆盖按不同作业 ID 计数。若要测试三个不同地点，请分别绑定三个不同的位置。目标调度支持 1 至 12 项巡检作业。达到最低数量并完成指定收尾和并行必做项时封存，不要求世界里的所有候选都完成。并行条件、收尾顺序或禁区违规仍会导致失败。

## 自己的 Agent 如何接入

### 在本机练习

在 **校题与发布 → 导出本地练习文件** 下载同一版本的练习场景和试题定义，无需发布。将下面的文件名换为实际路径。`.draft.json` 既能与对应的 `.3dbox` 一起运行，也能在同一版本的场景上还原到画布。若要更换场景或保留未用的作业、对象绑定，请导出私有作者草稿。两种 JSON 都含私有信息。

```sh
npm run eval:survey -- --scene ./practice.3dbox --draft ./practice.draft.json \
  --candidate ./examples/evaluation/survey.js --out .3dbox/practice/custom
```

复制 [示例适配器](../../examples/evaluation/survey.js)，替换 `choose({objective, view})`。回传 `{task_id, agent_id}` 或在允许等待时返回 `{wait: 1}`。[驱动代码](../../packages/control/src/survey-agent.js)负责根据当前观察提交派工、设备动作与推进。要单独检验 Agent 能否正确发出这些操作，可在适配器中直接调用 MCP，不使用该驱动。保留 `adapter.supportedProtocols = ['survey-evaluation-v1']`。

本地命令可指定 `--baseline` 和 `--candidate`。两边均接受可信的本地模块或 `adaptive`、`first`、`always_true`、`always_false`、`serial`、`serial_reverse`、`immediate`、`early`。例如用 `--example routes --baseline serial --candidate serial_reverse` 检查两种合法顺序。`--repetitions 2` 为每个用例重复两次，`--timeout 600` 控制整个本地命令。模块运行在本机 Worker 线程，有本机代码权限。仅运行可信代码。模型密钥由适配器所在的进程管理。实际用量未知时让适配器不返回用量对象。

### 在持久工作区发布

已有[操作员登录](../console-login.md)的实例可以直接使用。首次在本机启动，在 Bash 或 Zsh 输入下面的命令。执行 `read` 时输入至少 12 个字符的密码并按回车，输入不回显。保管好密码哈希，避免每次启动重置账号。

```sh
npm run build:backend
export BOX_CONSOLE_USERNAME=admin
read -rs password
BOX_CONSOLE_PASSWORD_HASH="$(printf '%s' "$password" | ./packages/backend/target/release/threebox-backend hash-password)"
unset password
export BOX_CONSOLE_PASSWORD_HASH
npm start
```

访问 [本机工作台](http://127.0.0.1:8787/)，在 **校题与发布** 登录。独立部署需要同版本 Rust Scene、Control、World 和 Console。Control 需配置 Scene 地址及服务凭据。沿用项目已有的场景发布与 Runner 服务连接。JavaScript 参考服务不提供正式试题发布。

1. 首次使用可点 **启用私有评测**。也可在 **工作区权限** 分开设置 **发布新题**、**创建批次与领取** 和 **成绩展示**。三项默认关闭，设置保存在当前 Control 数据库，对整个工作区生效。暂停领取不打断已经开始的轮次。关闭成绩展示仍保留原始证据。单机练习自行配置临时服务。
2. 核对**场景版本**和**试题派生版本**。检查要保留或排除的作业、原条件、任务依赖和替换的连线。需要保存版本时，等场景和模型上传完成。题内新增作业只为本题服务。
3. 点 **开始校题**。每题最多 8 个不同种子，取值 1 至 2147483647。决策题至少 2 个种子，分别正反排列候选项。每次校题的用例数 × 策略数 × 每轮最大步数不能超过 10000。校题串行占用本工作区的校题名额。结果未通过时查看矩阵中各行的原因，修复后再跑。改变题面、种子或预算也需重新校题。
4. 确认变更后点 **发布试题**。发布固定题面、派生场景、验收规则和用例。调整场景或试题后另发新版本，原批次保留原始版本。发布后进入 **批次与复盘**，也可从榜单的 **私有试题** 返回。

**遇到“仿真会话已满”**，校题需要一个空闲的 World 会话。结束其他仿真后点 **重试当前校题**，原试题设置会保留。管理员可以检查 [`BOX_WORLD_WORKERS`](../rust-backend.md) 的容量设置。若设为 1，工作台已有的仿真可能占用唯一名额。

**升级服务前**，先暂停领取，等进行中的轮次结束。题目分别记录评测程序指纹 `evaluator_sha256` 和仿真环境指纹 `runtime_digest`。更换评测程序后仍可查看原批次和证据，新评测要重新校题发布。若在程序升级时仍有未完成轮次，恢复时会以平台无效结束，旧版原始判据保留。

### 分配与领取

点 **登记版本**。为接入方点 **创建凭据**，或选择其现有可用接入。新凭据限于评测，令牌仅显示一次。接入方私下保存为 `BOX_CONTROL_TOKEN`。不同参测团队使用不同接入，勿使用操作员令牌。一个接入下多个版本共享权限，适用于自测。

- 参考脚本可以选择 **参考** 策略。接自己的模型时选 **我的适配器**，填写版本、供应商、模型和适配器信息。每次改策略或模型配置使用独立版本标识。接入端负责真实运行该版本和隔离轮次记忆。
- 勾选 1 至 16 个接入版本，设置每个用例重复 1 至 5 次。点 **创建批次，等待领取**。服务端不启动接入进程。接入方需自行为每个版本运行一次 Worker。
- 展开 **让外部 Agent 领取试题**，选择版本并使用界面给出的实际地址和两个 ID。下述为自定义适配器示例。参考策略省去最后的文件路径。

```sh
read -rs BOX_CONTROL_TOKEN
export BOX_CONTROL_TOKEN
export BOX_MCP_URL="http://127.0.0.1:8787/control/mcp/control"
export BOX_EVALUATION_CANDIDATE="填入接入版本 ID"
export BOX_EVALUATION_BATCH="填入批次 ID"
node scripts/leaderboard-worker.js ./examples/evaluation/survey.js
unset BOX_CONTROL_TOKEN
```

断连后使用原凭据、同一版本和批次重跑命令。Worker 优先恢复进行中的试次。题目时间仍在流逝。接入方放弃、操作员取消、平台异常分别记录。只有符合重试条件的平台异常可以由操作员补跑。

### 直接调用 MCP

[Worker](../../scripts/leaderboard-worker.js) 传给适配器的 `call` 会自动补 `box_`。下列为线上工具全名。

1. `box_list_evaluation_trials` 按 `candidate_id` 和 `batch_id` 读取分配。用 `box_start_evaluation_trial` 提交 `trial_id` 和 `protocol: "survey-evaluation-v1"`，取得 `run.objective`。同一尝试重连复用原运行。
2. `box_observe` 使用 `run_id` 和 `view: "coordinator"`。检查 `observation.tasks`、`active`、`completed` 和可选的 `decision`。生效的动作以此轮最新观察为准。决策读数为 `decision.sample.battery_milli_percent`。
3. `box_assign_task` 传 `run_id`、`control_epoch`、唯一 `request_id`、`expected_revision`（上一观察的 `world_revision`）、`task_id`、`agent_id`。选择当前作业提供的候选设备。第一次有效派工锁定互斥选择。错误的业务选择无法通过第二次派工改写。
4. `active` 中有 `action_required` 时用 `box_submit_action`，传 `run_id`、`control_epoch`、`agent_id` 及 `action`。动作包含 `requestId`、`type: "execute_task"`、`taskId`、`targetTick: tick + 1` 和 `expiresTick: tick + 100`。断线恢复先看动作是否已确认。重试同一请求要使用原 ID 和相同参数。新动作使用新 ID。
5. `box_advance` 使用与派工相同的运行、时钟和修订字段，提供新的请求 ID 和 `max_ticks`（1 至 100）。检查 `executed`、`stop_reason` 和 `run.status`。遇到 `assignment_required`、`decision_required` 或 `action_required` 先补所要求的操作。`work_available` 提示出现新的调度机会，Agent 可以继续有意等待。即使请求 100 步、未指定 `until`，也会在关键帧停下。零步返回时重新观察。
6. 运行终止后停止控制。`box_get_run` 的 `completed` 表示本轮已经结束，是否通过以操作员可见的验收为准。接入端拿不到种子、内部验收、其他版本的轨迹和平台管理权限。

## 查看结果和复跑

在 **批次与复盘** 选择基线和待测版本。点 **查看证据**，对照首次差异、派工时可见的内容、执行动作、完成事件和验收条件。点 **下一组差异** 跳到另一组有差异的记录。打开三维回放核实位置。**下载私有证据** 保留单轮详细记录，**对照报告** 和 **私有 JSON** 保存成对结果。只按同一试题版本、用例和重复序号比较。调整策略后，登记新版本，选回原试题版本并与原基线一起新建批次。

以庭院第一个用例为例，两个策略在第 23 步都读到 86.795% 的电量。此时应返回入口。固定选首项的策略继续巡检廊架，设备也完成了动作，但第一次派工已经违反题面规则。复盘时先核对两边看到的内容，再看首次派工和验收依据，就能区分判断错误和执行遗漏。

![两侧并排核对同一帧的电量、可选作业、派工结果与验收依据](../../output/agent-survey-comparison.png)

对照报告会说明平台提供的导航辅助。私有 JSON 中 `mode` 为 `decision` 或 `goals`，`assistance` 为 `automatic_navigation`。若要继续改题，在 **核对版本和公开题面 → 下载已发布定义** 取回 `.draft.json`，打开来源工程的相同版本后导入。系统会重新编译并比对定义，不能完整还原时给出提示。含绑定信息的作者草稿支持跨工程重绑。

- 通过、业务失败和超时都计入有效轮次。分别查看到达决策点、首次选择正确、正确后完成。没到决策点无法判定选择能力。换序一致性只比较两个排列均有明确选择且电量读数相同的记录。
- 无效试题需要修题并重新发布，原版本停止新批次和新领取。平台无效、取消、未完成和缺少关键判据的组合无法做完整对照。只有三维回放丢失、验收依据齐全时，仍可核对判据。
- 仅在两边都通过的配对上计算步数、耗时、工具调用和成本差值，方向是待测减基线。未知用量以 `null` 或 “—” 表示。模型身份和用量由接入方提供。重复运行和换序不会增加独立种子数。对照的 `status: "pass"` 表示完整配对中未出现退步，两边都失败也可能满足，需同时看绝对通过数。

单机版可直接用浏览器下载报告。另有直连 Control 的部署可在操作员环境设置 `BOX_CONTROL_URL`（本机或 HTTPS）、`BOX_CONSOLE_URL` 和 `BOX_RUNNER_OPERATOR_TOKEN`，再执行以下命令。不要将此管理凭据提供给 Worker。

```sh
npm run eval:compare -- --survey --batch "$BOX_EVALUATION_BATCH" \
  --baseline "$BASELINE_ID" --candidate "$CANDIDATE_ID" --out .3dbox/private-comparison
```

## 实现与验证

- 运行数据定义见[试题](../../packages/control/schemas/survey-evaluation.v1.schema.json)、[受限观察](../../packages/control/schemas/survey-observation.v1.schema.json)、[验收](../../packages/control/schemas/survey-proof.v1.schema.json)。[产品设计](README.md)和[交付检查](delivery.md)含后续方向。当前实现只提供地面巡检决策和目标调度，未开放动态故障脚本、多次嵌套决策、多个独立 Agent 共同控制和飞控题。
- 使用 `npm run test:survey` 跑真实 MCP 集成，`npm run test:survey:browser` 跑 Chromium，`npm run test:release -- agent-evaluation` 同时检查旧评测链路。浏览器测试需先安装项目使用的 Playwright Chromium。校题和样题使用确定性脚本。真实模型的独立接入与盲测仍需单独开展。
