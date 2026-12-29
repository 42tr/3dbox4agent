# Agent × 模型排行榜

排行榜位于 Console 的 **实验 → 排行榜**，也可直接打开 `/#leaderboard`。排名、矩阵、组合与逐次成绩均可免登录查看，默认打开已有评测结果的套件。登记组合、创建评测、补跑和运行回放需要管理员登录。数据保存在 `control.sqlite3`。

## 使用流程

1. 在 Console 顶栏「Agent 接入」中签发令牌。每个参赛组合绑定一个接入身份，同一身份可以登记多个版本。
2. 在排行榜点击「登记组合」，选择接入凭据，填写 Agent、模型提供方、模型名称、固定版本及执行配置。没有可用凭据时，点击选择框下方的「签发新凭据」。复制并保存令牌后，点击「已保存」返回登记表，新凭据会自动选中，已填内容会保留。相同配置重复提交返回同一组合；修改配置会创建新组合。身份、模型和执行配置由登记方声明，平台不会据此自动配置外部 Agent。
3. 选择评测套件，创建批次并选择参赛组合及重复次数。试题、种子、目标、预算、场景摘要和评分实现摘要随批次固定。一个批次最多 16 个组合，每个种子最多重复 5 次。
4. 外部 Agent 使用对应凭据连接原有 MCP，调用 `box_list_evaluation_trials`，再用 `box_start_evaluation_trial` 领取试题。试题返回普通任务运行；沿用观察、任务分配、设备动作和推进工具，直到服务端验收结束。
5. Console 每 4 秒更新当前批次。整个批次完成且运行环境一致后才显示正式名次。可按相同种子与重复序号对比 2–4 个组合，或在矩阵中查看已测试的组合；详情连接现有实时运行和三维回放。

## 固定套件

| 套件 | 场景 / 目标 | 固定种子 | 预算 |
| --- | --- | --- | --- |
| `park-chain-v1` | 园区完整任务链，含维修和复核证据 | 42、43、44 | 3000 步 / 1800 秒 |
| `park-contention-v1` | 备件竞争中优先恢复主设备，完成 `verify` 并满足复核条件 | 42、43、44 | 3000 步 / 1800 秒 |
| `transport-interruption-v1` | 园区完整任务链，固定第 50 步的运输设备故障 | 42 | 1000 步 / 1800 秒 |
| `transport-interruption-v2` | 第 50 步中断当前承运车，重新派车并完成工单 | 42、43、44 | 1000 步 / 1800 秒 |
| `transport-route-…` | 从编辑器发布的多种子运输中断路线 | 42、43、44 | 1000 步 / 1800 秒 |

v1 固定让 vehicle-4 退出。v2 选择第 50 步正在执行 deliver 的车辆，缺少中断或重新派车证据不能通过。v2 只在固定批次中启动。选择两个组合后可互换基线、查看派车差值、打开事件快照并导出差异报告。见[完整对照指南](agent-comparison.md)。

统一使用运动学、`agent` 执行模式和外部分配。每次调用最多推进 100 步，模型思考不会推进仿真。运输中断的注入、任务是否实际中断、重新分配和恢复延迟由现有 `experiment_score` 提供证据；完整验收占综合评分的主要权重。

样本只代表这些固定试题，首期没有跨套件总榜，也不据少量运行宣称统计显著性。增加种子或改变任务、预算、物理后端时应创建新版本套件。

## 评分与数据来源

排行榜使用 `composite-v2`，满分 100，按总分降序排名。原有批次的原始运行和验收快照不变，读取时统一用新公式重算；界面展示当前评分版本，原批次的 `acceptance-v1` 快照仍保留在详情中。

| 分项 | 满分 | 单次运行的得分 |
| --- | --- | --- |
| 服务端验收 | 60 | `60 × S` |
| 任务完成度 | 10 | `10 × P` |
| 实际耗时效率 | 15 | `15 × S × max(0, 1 − t/T)` |
| 仿真步数效率 | 10 | `10 × S × max(0, 1 − k/K)` |
| 工具调用效率 | 5 | `5 × S / (1 + c/50)` |

`S` 为服务端完整验收结果（通过为 1，否则为 0）；`P` 为已完成验收条件数 / 条件总数，完整通过时为 1，无条件且未通过时为 0；`t` 为实际耗时秒数（含归档），`k` 为仿真步数，`c` 为 Control 已记录的观察与执行工具调用次数。`T`、`K` 为批次套件固定的时间和步数预算，50 是本评分版本固定的调用次数参考值。参数不随参赛组合或批次内最好成绩变化，补充模型不会改变其他组合得分。

每次运行先将各分项四舍五入到两位小数；组合各分项取全部计划运行的均值并保留两位，总分为五个分项之和。同总分并列，显示值相同不会给出不同名次。失败、超时和取消照常计入分母，只有通过的运行能获得效率分，快速失败最多只能取得完成度分。

- 批次未跑完时不授予正式名次。成功运行缺少耗时、步数、调用数等评分数据时，总分为未采集，整个批次暂不排名，不将缺失值当作零消耗。
- 排名表展示总分及五个分项；「评分公式与权重」展示公式、固定预算、取整与数据规则。矩阵展示综合得分和通过率，详情展示组合分项和逐次运行分项。
- 完成步数的原始均值只统计成功运行；耗时与调用数的原始均值统计已结束运行。因此它们不一定能直接代入组合公式：评分按逐次成功门控后再对全部计划运行取均值。调用数不包含状态轮询和领取试题等管理调用；事件达到保留上限时标为未采集。
- World 的源码和后端等运行时信息去除进程实例 ID 后生成摘要，批次首次启动时固定该摘要；后续环境不同的运行会被停止，批次不会混合不同环境排名。
- 组合身份、模型版本和模型用量标注为登记方声明。World 验收、步数和 Control 工具记录来自服务端。
- 可在运行终态后调用 `box_report_evaluation_usage`，一次性申报总输入 / 输出 Token 及可选的美元费用。相同申报可以重试，已保存数值不能覆盖。未申报费用与实际零费用分开；只有所有已结束运行都覆盖时，详情才展示对应总量。
- 只有 `world_session_lost`、`session_limit` 及评测运行环境不可用 / 不匹配属于可补跑的平台错误。管理员通过详情补跑，旧运行及原因保留，试题生成下一尝试。任务失败、超时和取消不能借补跑挑选更好成绩。每道试题最多补跑 5 次。

升级后若套件实现摘要变化，旧批次会返回 `suite_version_unavailable`，不把新实现混进旧批次；应保留原运行环境完成旧批次，或在当前版本创建新批次。

## 执行参考策略

仓库提供无模型的参考适配器，使用最近可用设备策略及已有园区设备工序。登记时设 `provider=builtin`、`model=none`，并填写版本。参考脚本会拒绝以此适配器执行声明了模型的组合。

```sh
export BOX_CONTROL_TOKEN='你的 Agent 接入令牌'
export BOX_EVALUATION_CANDIDATE='candidate-...'
export BOX_MCP_URL='http://127.0.0.1:8789/mcp/control'
node scripts/leaderboard-worker.js
```

自定义适配器以 CommonJS 导出异步函数，接收已创建的运行和固定参赛配置。`call(name, args)` 使用不带 `box_` 前缀的工具名。适配器应使用 `candidate` 的版本和 `settings` 配置实际 Agent，不能重新创建更容易的任务。用量无法准确采集时不返回该项。

同一组合同时只运行一个 Worker。每道试题使用独立 World；外部 Agent 应按已登记的记忆策略初始化上下文，避免在未声明的情况下把上一道试题的信息带入下一道。

```js
module.exports = async ({call, run, trial, candidate}) => {
  // 配置并执行自己的 Agent，使用 run.run_id 调用现有任务工具。
  // 等待服务端返回 completed / failed / timeout / cancelled。
  // 可返回本次执行的完整用量；cost_usd 不可用时省略。
  return {input_tokens: 1200, output_tokens: 300}; // 仅示例字段
};
```

```sh
node scripts/leaderboard-worker.js ./my-agent-adapter.js
```

用 `BOX_EVALUATION_BATCH` 指定批次 ID。省略时处理该组合所有可领取的批次。Worker 会在服务端按批次和组合筛选，优先恢复执行中的试题。直接调用 `box_list_evaluation_trials` 时可传 `batch_id`、`candidate_id` 和 `limit`（1–100，默认 100）。按从新到旧的顺序读取，将返回的 `next_cursor` 作为下次请求的 `cursor` 并保持筛选条件，直至返回 `null`。

适配器返回用量后，Worker 先把标识、Token 数和可选费用写到 `.3dbox/worker-usage/`，收到服务端确认才清除待发记录。网络中断后在同一目录重跑原命令即可补报，已完成的任务不会重新计分。容器或多工作目录运行时，用 `BOX_EVALUATION_USAGE_DIR` 指向同一持久化目录。请勿把该目录提交到仓库。

自行实现上报时，将 `trial_id`、当前 `attempt` 和 `run_id` 一起交给 `box_report_evaluation_usage`。管理员补跑后，旧尝试的待发记录会标为 `.superseded`，不计入新尝试。适配器过早返回的记录标为 `.unfinished`，需先继续完成原运行。若适配器在返回用量前崩溃，需依靠适配器自身日志恢复，Worker 无法补造数值。

## 模型兼容性检查

模型目录中的图像、音视频和决策模型不一定能作为 Codex / Claude Code 的文本工具执行模型。接入失败也保留实际 Run、取消结果和 CLI 日志。管理员可为已结束且未通过的当前尝试提交 `POST /leaderboard/v1/trials/:id/execution-report`，包含 `run_id`、`outcome`（`unsupported_protocol` 或 `agent_execution_error`）与日志的 `evidence_sha256`。报告按试题及尝试固定，只允许相同内容幂等重报，不能覆盖或附到成功运行。

当某组合的全部尝试均由管理员申报为协议不兼容，界面显示「协议不兼容」并保留实际分数，不授予执行名次；全是此类组合的批次显示「接入检查已完成」。公开详情仅返回受限结论、证据摘要与 `operator_reported` 来源，不返回 CLI 原文或凭据。默认打开执行批次，接入检查批次仍可从批次选择器查看。平台故障和普通任务失败仍沿用原有规则，不自动认定为模型不兼容。

## 管理接口

公开只读接口为 `GET /leaderboard/v1/public/suites`、`GET /leaderboard/v1/public/batches` 和 `GET /leaderboard/v1/public/batches/:id`，通过 Console 同源 `/control/` 代理访问。公开响应使用字段白名单，包含总分、分项、评分公式、成绩、展示名称和配置摘要，不返回接入身份、任意执行配置、工具事件或凭据；未知内部失败信息转换为通用执行失败原因。公开接口不提供写操作。

管理接口只接受管理员身份；浏览器使用 `/console-api` 前缀及同源登录，不接触管理员 Token。Agent 通过已有 `/mcp/control` 或 `/runs/v1/tools/box_*` 调用领取和用量工具，仅能访问绑定给自己的组合。

| 方法 / 路径 | 用途 |
| --- | --- |
| `GET /leaderboard/v1/suites` | 读取当前固定套件 |
| `GET /leaderboard/v1/candidates` | 列出不可变组合 |
| `POST /leaderboard/v1/candidates` | 登记组合，相同配置去重 |
| `GET /leaderboard/v1/batches` | 列出批次及固定配置 |
| `POST /leaderboard/v1/batches` | 创建批次，`request_id` 保证幂等 |
| `GET /leaderboard/v1/batches/:id` | 批次进度、排名、指标及逐次结果 |
| `POST /leaderboard/v1/suites` | 管理员提交名称和编译后的园区路线，校验通过后发布不可变试题 |
| `POST /leaderboard/v1/trials/:id/execution-report` | 管理员申报执行协议结论及日志摘要 |
| `POST /leaderboard/v1/trials/:id/retry` | 补跑平台故障，提交 `expected_attempt` |

新增 `evaluation_suites`、`evaluation_candidates`、`evaluation_batches`、`evaluation_trials`、`evaluation_usage`、`evaluation_execution_reports` 表。试题关联通过 Run 创建事务内的服务端 `evaluation` 字段写入，避免网络中断或重启造成已启动运行失去归属。

## 验证

```sh
npm run test:leaderboard
# 浏览器检查需要已安装 Playwright Chromium
npm run test:leaderboard:browser
```

Rust 测试覆盖组合不可变、批次幂等、失败和取消的分母、批次完整性、综合分项计算、效率差异、缺失指标、真实并列、协议不兼容与报告权限、环境混用、补跑限制及用量权限。集成测试启动真实 World / Control，验证 MCP 领取、执行、服务端验收、回放和重启持久化。浏览器测试覆盖登记、批次创建、实时更新、对比、矩阵、键盘、移动端和回放跳转。
