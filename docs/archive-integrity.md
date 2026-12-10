# 归档消费完整性契约

归档的 `coverage.start`（起始覆盖）、`coverage.end`（运行是否结束）和
`coverage.revisionRange`（连续修订范围）必须分开解释。**结束的窗口不是完整结果。**

Console 与 `SandboxReplay.unwrapArchive()` 共享以下消费判定：

| `integrity.extent` | 条件 | 用途 |
| --- | --- | --- |
| `full` | 已验证的 `start=complete`，且明确修订范围从 0 开始 | 完整历史回放；只有 `end=finished` 才是完整结果 |
| `window` | `start=partial` | 仅局部回放，不能作完整结果 |
| `unknown` | 缺少明确完整范围或起始未知 | 兼容读取，不推断完整结果 |

`integrity.completeResult` 仅在 `extent=full` 且结束时为真。需要完整结果的消费者
应调用 `requireCompleteArchive(input)`，而不是仅检查 `done`、`archive_status=ready`
或 `historyTruncated=false`。旧包装格式仍可读取，但没有修订范围时不再获得完整结果资格。
完整性是结构性声明，不验证来源真实性。

## 生产端协调要求

如果完整导出因超过 5000 帧或 50 MiB 改用保留窗口，必须重新计算窗口的
`coverage.revisionRange`，将 `coverage.start` 标为 `partial`，并同步设置包装报告的
`historyTruncated=true`。不能沿用完整导出的覆盖元数据，也不能仅以运行结束标识完整性。
建议另行返回请求范围、实际范围及 `frame_limit` / `byte_limit` 原因；未收到明确原因时，
Console 不猜测超限原因。

Python `multi_agent_demo.py` 读取 `/history?after=-1` 后输出实际覆盖范围；World 的
`/catalog` 导出保留窗口，超过 50 MiB 返回 413。

Control `task_runs.rs::archive` 是完整快照回退到历史窗口的生产分支。它现在同时输出
`historyTruncated`、实际 `revisionRange`、`coverage.source`（`journal` / `history`）和
`coverage.fallbackReason`（`frame_limit` / `byte_limit` / `journal_unavailable` /
`full_replay_unavailable`，没有回退时为 null）。回退不自动意味着不完整：若保留历史确实
从修订 0 连续覆盖至目标修订，仍可标为完整；否则必须标为 partial。
