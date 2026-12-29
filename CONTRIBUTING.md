# Contributing to 3DBox

English and Chinese are welcome in issues, pull requests and examples. 欢迎用中英文提问、补充示例或提交代码。

## Start with a task

- **Find a counterexample.** [Try the warehouse replay](https://42tr.github.io/3dbox4agent/). Copy the link at the tick where the behavior becomes clear and [describe the problem](https://github.com/42tr/3dbox4agent/issues/new?template=bug.yml).
- **Suggest a new test.** [Describe the task](https://github.com/42tr/3dbox4agent/issues/new?template=scenario.yml), what the agent can observe and one measurable pass condition. A sketch is enough.
- **Try a policy.** Change the delay in [warehouse-delay.cjs](examples/evaluation/warehouse-delay.cjs), or adapt [survey.js](examples/evaluation/survey.js). Include the seed, the expected outcome and the first decision that changed.

## Check a change

Use Node.js 22.13+ and `npm ci`. The interactive replay builds without Rust. Running the simulator also needs stable Rust and Cargo. The full Console build uses Python 3.11+.

| Area | Check |
| --- | --- |
| [Interactive replay](https://42tr.github.io/3dbox4agent/) and [garden tour](https://42tr.github.io/3dbox4agent/garden/) | `npx playwright install chromium` then `npm run test:demo` |
| Warehouse policy | `npm run demo -- --candidate examples/evaluation/warehouse-delay.cjs` |
| Report formatting | `node --test tests/survey-report.test.js` |
| Evaluation service | `npm run test:survey` |
| Console and types | `npm run test:ui` |

See the [release checks](docs/development.md#发布前检查) for other suites. For the [public replay](examples/warehouse/), regenerate the data only when the task or policy changes.

Keep pull requests focused. Include reproduction steps and what you verified. Use screenshots for visual changes and small, public fixtures for regression tests. Keep tokens, `.env`, `.3dbox/`, user scenes and private reports out of issues and commits.

## 中文说明

欢迎从一个能复现的小问题开始。比如在[交互回放](https://42tr.github.io/3dbox4agent/zh/)里定位某次派车，复制链接并说明预期结果。想[设计新题](https://github.com/42tr/3dbox4agent/issues/new?template=scenario.yml)时，写清 Agent 可看到什么、要完成什么、怎样判定成功即可。

用 `npm ci` 安装依赖，按上表选择与改动相关的测试。提交时请说明复现步骤、验证命令和结果。评测示例可附种子和关键步数，界面改动可附截图。请勿上传接入令牌、个人场景、原始报告或 `.3dbox/` 目录。更多命令见[开发与测试指南](docs/development.md)。
