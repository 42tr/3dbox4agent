# Agent × 模型排行榜

排行榜位于 Console 的 **实验 → 排行榜**，也可直接打开 `/#leaderboard`。沿用 Console 管理员登录和 Control 的接入凭据，数据保存在 `control.sqlite3`。

## 使用流程

1. 在「Agent 任务」签发接入凭据。每个参赛组合绑定一个接入身份，同一身份可以登记多个版本。
2. 在排行榜中「登记组合」，填写 Agent、模型提供方、模型名称、固定版本及执行配置。相同配置重复提交返回同一组合；修改配置会创建新组合。身份、模型和执行配置由登记方声明，平台不会据此自动配置外部 Agent。
3. 选择评测套件，创建批次并选择参赛组合及重复次数。试题、种子、目标、预算、场景摘要和评分实现摘要随批次固定。一个批次最多 16 个组合，每个种子最多重复 5 次。
4. 外部 Agent 使用对应凭据连接原有 MCP，调用 `box_list_evaluation_trials`，再用 `box_start_evaluation_trial` 领取试题。试题返回普通任务运行；沿用观察、任务分配、设备动作和推进工具，直到服务端验收结束。
5. Console 每 4 秒更新当前批次。整个批次完成且运行环境一致后才显示正式名次。可按相同种子与重复序号对比 2–4 个组合，或在矩阵中查看已测试的组合；详情连接现有实时运行和三维回放。

## 首期套件

| 套件 | 场景 / 目标 | 固定种子 | 预算 |
| --- | --- | --- | --- |
| `park-chain-v1` | 园区完整任务链，含维修和复核证据 | 42、43、44 | 3000 步 / 1800 秒 |
| `park-contention-v1` | 备件竞争中优先恢复主设备，完成 `verify` 并满足复核条件 | 42、43、44 | 3000 步 / 1800 秒 |
| `transport-interruption-v1` | 园区完整任务链，固定第 50 步的运输设备故障 | 42 | 1000 步 / 1800 秒 |

首期统一使用运动学、`agent` 执行模式和外部分配。每次调用最多推进 100 步，模型思考不会推进仿真。运输中断的注入、任务是否实际中断、重新分配和恢复延迟由现有 `experiment_score` 提供证据；完整验收是主排名条件。

样本只代表这些固定试题，首期没有跨套件总榜，也不据少量运行宣称统计显著性。增加种子或改变任务、预算、物理后端时应创建新版本套件。

## 评分与数据来源

- 主排名为完整验收通过率：成功运行数 / 本组合全部计划运行数。同通过率并列。失败、仿真或实际时间超时、开始执行后的取消都在分母中。
- 批次未跑完时显示过程数据，不授予正式名次。首期不将完成度、时间和费用加权成综合分。
- 完成步数只统计成功运行，同时展示成功样本数；耗时统计已结束运行，包含归档时间；工具调用显示已结束运行中已记录的观察与执行调用均值和失败总数，不包含状态轮询、领取试题等管理调用。事件达到保留上限时，调用数标为未采集。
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

Worker 优先恢复执行中的试题。领取接口以试题 ID 和尝试序号保证幂等，网络断开后使用原试题重试；不要新建试题绕过失败。任意 MCP 客户端也可直接使用这三个工具，无需使用参考 Worker。

## 管理接口

管理接口只接受管理员身份；浏览器使用 `/console-api` 前缀及同源登录，不接触管理员 Token。Agent 通过已有 `/mcp/control` 或 `/runs/v1/tools/box_*` 调用领取和用量工具，仅能访问绑定给自己的组合。

| 方法 / 路径 | 用途 |
| --- | --- |
| `GET /leaderboard/v1/suites` | 读取当前固定套件 |
| `GET /leaderboard/v1/candidates` | 列出不可变组合 |
| `POST /leaderboard/v1/candidates` | 登记组合，相同配置去重 |
| `GET /leaderboard/v1/batches` | 列出批次及固定配置 |
| `POST /leaderboard/v1/batches` | 创建批次，`request_id` 保证幂等 |
| `GET /leaderboard/v1/batches/:id` | 批次进度、排名、指标及逐次结果 |
| `POST /leaderboard/v1/trials/:id/retry` | 补跑平台故障，提交 `expected_attempt` |

新增 `evaluation_candidates`、`evaluation_batches`、`evaluation_trials`、`evaluation_usage` 表。试题关联通过 Run 创建事务内的服务端 `evaluation` 字段写入，避免网络中断或重启造成已启动运行失去归属。

## 验证

```sh
npm run test:leaderboard
# 浏览器检查需要已安装 Playwright Chromium
npm run test:leaderboard:browser
```

Rust 测试覆盖组合不可变、批次幂等、失败和取消的分母、批次完整性、并列排名、环境混用、补跑限制及用量权限。集成测试启动真实 World / Control，验证 MCP 领取、执行、服务端验收、回放和重启持久化。浏览器测试覆盖登记、批次创建、实时更新、对比、矩阵、键盘、移动端和回放跳转。
