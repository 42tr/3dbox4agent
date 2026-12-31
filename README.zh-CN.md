# 3DBox · 在三维场景里评测 AI Agent

**[体验双车调度](https://42tr.github.io/3dbox4agent/zh/)** · [漫游花园迷宫](https://42tr.github.io/3dbox4agent/zh/garden/) · [English](README.md) · [本机评测](#第一次比较两个策略) · [接入自己的 Agent](#接入自己的-agent) · [Python SDK](sdk/python/SDK-README.md)

3DBox 用来测试 AI Agent 如何调度多台机器人。你可以搭建三维场景，用 MCP 接入两种策略，在相同条件下派车、完成任务，再逐步回放，找到改变结果的那次决策。

**两次仓库盘点都在第 43 步结束，为什么只有一次通过？** 这道题要求两辆车至少有一步同时清点货物。点击下方动图，试试让路程较短的东车晚几步出发。

[![两车一起出发时共同作业为零，东车晚六步出发后重叠四步。点击切换不同的派车时机。](docs/images/replay.gif)](https://42tr.github.io/3dbox4agent/zh/)

| 派车策略 | 西车清点 | 东车清点 | 共同作业 | 结束步 | 验收 |
| --- | ---: | ---: | ---: | ---: | --- |
| [同时派车](https://42tr.github.io/3dbox4agent/zh/?delay=0&tick=20) | 20–25 | 14–17 | 0 步 | 43 | 未通过 |
| [东车晚 6 步](https://42tr.github.io/3dbox4agent/zh/?delay=6&tick=20) | 20–25 | 20–23 | 4 步 | 43 | 通过 |

网页展示同一场景、固定种子 42 下的 [13 组实测回放](examples/warehouse/)，无需安装、登录或模型密钥。平台负责自动导航，这道题考查的是调度时机。

## 第一次比较两个策略

准备 Node.js 22.13+ 和稳定版 Rust（含 Cargo）。首次运行需要编译后端。

```sh
git clone --depth 1 https://github.com/42tr/3dbox4agent.git
cd 3dbox4agent
npm ci
npm run demo
```

两个脚本 Agent 通过 MCP 向临时启动的本机服务领取同一道题。**基线未通过是预期结果。** 第二个策略会根据路程和速度估算到达时间。

```text
baseline (immediate)  ·  fail  ·  end tick 43  ·  overlap 0 ticks (minimum 1)
candidate (adaptive)  ·  pass  ·  end tick 43  ·  overlap 4 ticks (minimum 1)
```

实验结束后临时服务会关闭。按终端打印的路径打开 `comparison.md`，查看每次派工的依据和回放。每次运行在 `.3dbox/survey/` 下创建独立目录，报告和原始回放可能含私有数据，请勿直接公开。

想换自己的策略，可以先改[示例 Agent](examples/evaluation/warehouse-delay.cjs) 里的默认延迟，把 6 调成 12，再执行下方命令。你会看到结束时间变为第 47 步，且两车错过了共同作业的时间。

```sh
npm run demo -- --candidate examples/evaluation/warehouse-delay.cjs
```

## 打开三维控制台

先在浏览器里[走一遍日晷花园迷宫](https://42tr.github.io/3dbox4agent/zh/garden/)。点击 **进入迷宫** 从南门出发，用 WASD 或手机摇杆移动，拖动画面转向，迷路时点 **路线**。你可以直接下载可编辑的工程，也可以按下方步骤让巡游车在同一个场景中执行任务。

装有 Docker 的 AMD64 和 ARM64 电脑（包括 Apple Silicon Mac）可以直接运行已验收的镜像。

```sh
docker run --rm -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox \
  ghcr.io/42tr/3dbox4agent:stable
```

<details>
<summary>从源码构建</summary>

在仓库根目录用 Docker 构建镜像，也可以按[本地开发](#本地开发)的步骤启动。

```sh
docker build -t 3dbox4agent:local .
docker run --rm -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox 3dbox4agent:local
```

</details>

新打开的[控制台](http://127.0.0.1:8787/)默认进入[日晷花园迷宫](docs/scene-builder.md#日晷花园迷宫)。点击 **开始运行** 后，系统派发第一站任务，巡游车在南门等待。用右侧的 **北行 12 米** 等按钮逐段驾驶。到站后，在 **已分配任务** 中点 **提交当前位置作业**。

![默认的日晷花园迷宫占地 256 × 256 米，地图下方是六项任务，右侧是巡游车状态和控制面板](output/garden-maze-workbench.png)

要体验[工业园区的巡检、运输、维修和复核](docs/images/console.jpg)，打开 **运行设置 → 任务场景**，选择 **现代工业园区**，点击 **应用并重新开始**。普通预览无需账号，签发令牌和一键评测需要先[配置登录](docs/docker-standalone.md#配置登录)。

仿真由 Rust World 服务推进。浏览器负责配置、控制、编辑、渲染和只读回放。断开查看后世界可能继续运行，打开回放也不会暂停或删除在线世界。远程部署前请查看[端口与访问控制](deploy/README.md#端口与-https)。

## 接入自己的 Agent

1. 可以直接测试默认的 **日晷花园迷宫**，也可在 **运行设置 → 任务场景** 选择任一内置或自建世界。要切换工作台，点 **应用并重新开始**。要保留当前运行，在接入面板点 **改用下次设置**。
2. 打开顶栏的 **[Agent 接入](http://127.0.0.1:8787/#agent-connect)**，登录管理员账号，点击 **复制接入提示词**。把整段发给能访问本站、能发 HTTP 请求的可信 Agent。邀请 10 分钟内限领一次，本机地址仅适合同机测试。
3. Agent 领取后会启动独立运行。打开 Agent 发回的完整观察链接，**无需登录**即可查看实时画面和执行记录，归档后用同一链接看回放。持有链接的人都能查看本轮内容，请谨慎转发。面板也会显示进度和[验收结果](output/agent-prompt/garden-maze-result.png)，原工作台保持不变。
4. 要并行测试多个 Agent，点 **新增接入**，为每个 Agent 单独复制一份提示词。未领取的邀请可点 **撤销邀请**。已开始的运行可在对应卡片点 **结束接入 → 确认结束**，其他运行继续执行。

日晷花园迷宫的两种模式都禁止小车自动寻路，由 Agent 根据附近通道逐段指定方向和距离。默认的 **[六站巡游](docs/mcp-agent-guide.md#迷宫六站巡游)** 使用固定地图，沿途需完成六项任务。复制前切换到 **[自主探索](docs/mcp-agent-guide.md#迷宫自主探索)**，选择 **入门**（9×9）、**标准**（13×13）或 **困难**（21×21），让 Agent 自行寻找北门，穿过门洞后在门外确认出口。点 **换个种子** 可生成新布局。比较不同 Agent 的路线效率时，保持难度和种子一致。

已有本站 MCP 的 Agent 可以选 **已配置 MCP → 复制测试提示词**，这段指令不含凭据。旧令牌保留原授权范围。若只能访问两个园区，请在 **长期接入与手动配置** 签发新令牌并更新客户端配置。单容器的 HTTP 地址为 `http://127.0.0.1:8787/control/mcp/control`。

自建世界无需发布即可测试。复制时只提交仿真配置，已发布试题仍可按批次领题。无人机训练场在选择路线后展开 **Agent 接入 · 无人机训练**，复制提示词即可创建独立练习。

[外部 Agent 指南](docs/mcp-agent-guide.md) · [编写本地 Worker](examples/evaluation/survey.js) · [HTTP 和 gRPC](packages/control-server/README.md) · [Python SDK](sdk/python/SDK-README.md)

## 还能测什么

| 想验证的问题 | 入口 |
| --- | --- |
| Agent 会看电量，还是只选第一个选项？ | `npm run eval:survey -- --example courtyard` |
| 能否在满足目标数量的同时避开禁区？ | `npm run eval:survey -- --example routes` |
| 车辆中途退出后，要等几步才能重新派车？ | [三组种子的策略对照与回归检查](docs/agent-comparison.md) · [参考策略](examples/evaluation/nearest.js) |
| 想用自己的场景出题？ | 打开 **场景编辑器 → 测试我的 Agent**。[四步实录](output/agent-workbench.mp4) · [同题练习包](output/agent-workbench.zip) · [出题指南](docs/agent-evaluation/guide.md) |
| 无人机能否通过不同的穿环路线？ | [无人机训练和评测](docs/drone-agent-training.md) |

## 本地开发

安装 Rust、Node.js 22.13+ 和 Python 3.11+，在仓库根目录运行 `npm ci` 和 `npm start`。浏览器访问 [http://127.0.0.1:8787/](http://127.0.0.1:8787/)。已配置登录时，选择 **实验 → Agent 任务 → 运行两种策略**，点击「车辆接单」查看中断后的恢复时刻。

[部署与测试命令](docs/development.md) · [架构和数据持久化](docs/architecture.md) · [并发与资源实测](docs/benchmarks/README.md) · [场景编辑器](docs/scene-builder.md) · [路线图](docs/roadmap-2027-h1.md)

## 参与项目

遇到过两种策略用时相同、结果却不同的任务？欢迎[提出一道新题](https://github.com/42tr/3dbox4agent/issues/new?template=scenario.yml)，或按[贡献指南](CONTRIBUTING.md)提交一个能复跑的例子。中英文都可以。如果这个工具帮助你找到了协作问题，欢迎在 GitHub 上点亮 Star，让更多开发者看到它。

本项目采用 [MIT 许可证](LICENSE)。第三方代码和素材保留各自的许可声明。
