# 世界服务单模式：远端整合与开发验证

## 本步结论及交接位置

已按架构方案在独立工作树整合最新远端和已审查的单模式改造，并完成本步开发验证。**未创建提交、未推送、未部署，也未代替下一步独立审查。**

- 原工作树：会话工作目录，`main`，HEAD `5fc7a1399e07f17c9d9e38c2c713bd0b57919fcf`。
- 最新远端基线：`origin/main`，`c289e874bf05faab839db529e78098382fe121ed`。
- 远端地址：`https://github.com/42tr/3dbox4agent.git`。
- 整合工作树：`output/world-service-integration`。
- 整合分支：`integrate/world-service-only`，目前 HEAD 仍是上述远端基线，候选改动未提交、未暂存。
- 精确候选清单：`output/integration-evidence/candidate-files.txt`，36 个文件。下游审查需同时检查未跟踪的新增文件，不能只看 `git diff`。

## 实际改动

1. 重新 fetch 并读取远端补丁后，确认与本地已审查改造的重叠仍是 `packages/console/src/app.html`、`packages/world/src/replay.js`。以最新远端创建独立工作树，按显式文件清单三路移植本地增量，没有整文件覆盖远端版本。
2. 主台唯一文本冲突位于回放入口。保留远端 `loadReplay()` 包装器、完整性文案及 `loadReplayContent()`，同时保留单模式的 busy 守卫、在线世界停放、回放隔离、断开及恢复逻辑；不恢复旧的“切换到浏览器预览”前置要求。
3. `replay.js` 自动合并成功后进行了语义核对。远端增量是完整性分类、完整结果门禁和提示 API；原有 `unwrapArchive()` 校验仍先执行，再附加完整性分类。本地浏览器不创建世界的通路与 Node 默认引擎参考校验均保留，首帧不被当成引擎推导的独立证据。
4. 扩展 `tests/archive-integrity.test.js`：实际加载浏览器 VM 版回放模块，禁止 `create`、`step` 和 `snapshot`，验证完整归档、保留窗口和完整结果门禁；两端均拒绝矛盾覆盖元数据和错误场景；另验证伪造世界尺寸的参考数据仍被 Node 校验拒绝。
5. 移植原有相关源码、测试和四份设计／交付文档，新增本文。`docs/docker-standalone.md` 的同源 `/control` 与无本地回退说明在范围内。

## 保留和排除

- 未对原工作树执行 pull、rebase、stash、reset 或改动暂存区。
- 对原有全部已修改／未跟踪非 output 文件记录 SHA-256，验证后逐一比对：无变化；原暂存区仍为空。
- 排除 `deploy/*`、`scripts/local-auto-update.py`、`scripts/test-local-auto-update.py`、备份和验证日志。
- 独立工作树的 `node_modules` 是复用既有依赖的本地符号链接，不属于候选清单，不可提交。
- 非重叠远端文件无本地增量，远端服务端、日志、资源下载及相关文档改动均保留。
- 对候选清单执行常见私钥、GitHub token、AWS key 格式检查，无命中。这只是基础模式检查，不是穷尽的秘密审计；下游仍需审查新增文件和最终差异。

## 本次实际验证

| 项目 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `npm run typecheck:ui` | 通过 |
| `node tests/archive-integrity.test.js` | 通过，包含新增两端完整性与浏览器零执行断言 |
| 远端回归：`blob-response`、`creation-replay-only`、`event-journal-segments`、`event-journal`、`journal-capacity-error`、`journal-retention` | 全部通过，保留正常与拒绝断言 |
| `world-service-only-ui` | 通过，包含 A 在线 → B 回放 → 断开 → 恢复的会话／场景／配置／导出上下文与无写请求断言 |
| `remote-access-ui` | 通过，保留路由、鉴权、WebSocket 地址、服务不可用、file 协议和显式回放交接断言 |
| `world-settings`、`scene-trial-service`、`browser-experiment-boundary`、`replay-navigation` | 全部通过；试运行与浏览器执行边界共 6 项通过 |
| `scene-builder-ui`、`scene-import-ui` | 通过 |
| `scene-geometry-ui` | 缺少 `box_physics.node`，未通过；没有规避或删除断言 |
| `git diff --check` | 通过 |
| `npm test` | pretest 原生构建因缺少 Cargo（`spawnSync cargo ENOENT`）失败，没有进入默认测试运行器 |
| `node scripts/run-tests.js tests/default.suite --jobs 4` | 346 条命令全部执行，251 通过、95 失败；非全套通过 |
| 默认套件失败逐项复跑归类 | 94 项缺少原生物理 `box_physics.node`，1 项缺少 Python grpc；未发现其他失败原因 |

证据位于 `output/integration-evidence/`：构建、类型检查、远端回归、定向回归、默认套件日志，以及逐项失败日志与 `failure-classification.json`。这些日志不纳入代码提交。

## 方案偏差、限制及下一步

- 整合流程无实质方案偏差；实际远端补丁没有新增必须由引擎推导的快照约束，新增完整性分类与门禁可以同时用于浏览器和服务端，因此无需重新引入浏览器引擎执行。
- 为区分环境阻塞，除标准 `npm test` 外，额外直接运行了默认测试运行器；这不等于原生前置构建成功，也不等于全套通过。
- 完整原生物理、Python grpc、生产 WebSocket 网关、真实断网和跨浏览器仍未验收。浏览器夹具中的预期 HTTP 错误和 WebSocket 握手失败不能作为生产链路已验证的证据。
- 保留前序非阻塞文案建议，未额外扩大本次合并范围。
- 下一步应在独立工作树对相对最新 `origin/main` 的完整候选差异做独立审查，包含新增文件。审查通过后再按清单提交；推送前重新 fetch，若远端前进须重新核对及验证，不强推，不重置原工作树。

前序资料：[设计](world-service-only-design.md) · [开发报告](world-service-only-implementation.md) · [第一轮修复](world-service-only-review-fixes.md) · [第二轮修复](world-service-only-review-round2-fixes.md)。
