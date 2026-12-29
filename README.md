# 3DBox 多智能体仿真

3DBox 用于模拟花园迷宫、工业园区、月面基地和海岸场景中的设备任务与协作。可以在三维控制台运行任务、注入扰动、查看设备观察和回放，也可以用独立的 Agent 或协调器接入同一个世界。

新打开的工作台默认进入[日晷花园迷宫](docs/scene-builder.md#日晷花园迷宫)。点 **开始运行**，巡游车会从南门出发，完成六项任务后抵达北门。要切换到现代工业园区等[其他场景](docs/scenarios.md)，打开 **运行设置 → 任务场景**。

所有仿真（包括场景试运行）仅由 World 服务执行。浏览器负责配置、控制、静态编辑、渲染和已有快照的只读回放，不再提供浏览器本地仿真或故障回退。必须通过 HTTP/HTTPS 访问 Console 并连接 World 才能推进世界；服务不可用时仍可编辑草稿及查看已有记录。

“断开连接”只停止查看，世界可能继续运行；“结束会话”须管理权限和明确确认。查看回放不会暂停或删除在线世界，可返回在线世界或关闭回放。旧版浏览器批量实验只读取已有报告。园区运输中断的批次由 Control 管理，World 执行，外部 Agent 通过 MCP 领取试题。

运行时只需要 Rust 后端和静态资源。默认单容器用一个进程运行 World、Control、Scene、Console 和内置 Runner。需要单独扩容或重启服务时可以使用多容器 Compose。启动方式、资源上限和升级注意事项见 [Rust 后端](docs/rust-backend.md)。

在 Apple M4 上通过 Console 同时推进 8 个园区会话，每步同步回放日志。五轮测试的中位数显示，旧版与 Rust 版的吞吐分别为每秒 449 和 546 次，服务进程树的峰值 RSS 分别为 1,401 和 94 MiB。[并发与资源实测](docs/benchmarks/README.md)列出了测试条件、各轮数据、Linux 容器内存限额测试和复现方法。

## 接入自己的 Agent

点击 Console 顶栏右侧的 **Agent 接入**（`/#agent-connect`），即可查看当前站点的 MCP 地址、配置模板和示例任务。手机上，入口位于导航栏最右侧。

1. 登录管理员账号，填写 Agent 名称，点击 **签发令牌**。令牌只显示一次，请及时保存。已有令牌可跳过此步。
2. 在 Agent 客户端添加 3dbox MCP 服务。复制 Streamable HTTP 或 stdio 模板，在客户端将 `<接入令牌>` 替换为实际令牌。
3. 把示例任务发给 Agent，打开它返回的 Console 链接查看三维执行过程和验收结果。

接入不会接管当前工作台的世界。详见[外部 Agent 接入指南](docs/mcp-agent-guide.md)。

## 第一次比较两个策略

已配置登录的 Console 中，打开 **实验 → Agent 任务 → 运行两种策略**。示例分别运行内置调度和外部参考 Agent，自动归档。点击「车辆接单」查看恢复时刻。无需模型账号。

本机有 Node.js、Rust 和 Python 时，可在仓库根目录独立运行确定性对照。临时服务只监听本机，结束后保留报告和回放。

```sh
npm ci
npm run build:backend
npm run eval:compare -- --local --candidate examples/evaluation/nearest.js --gate
```

默认比较三个种子。查看 `.3dbox/comparison/comparison.md` 和 `comparison.json`。更多用法见[自定义试题、策略对照和回归测试](docs/agent-comparison.md)。开发与试用进度见[半年路线图](docs/roadmap-2027-h1.md)。

## 从自己的场景出题

第一次跑自建场景，打开 **场景编辑器 → 测试我的 Agent**，在三维场景中点选车辆与目标。校题发布后可直接体验内置策略、接入自己的 MCP 客户端或运行本地 Worker。领题后可在原场景观察执行，点击派工记录定位回放。[观看四步实录](output/agent-workbench.mp4) · [下载同题练习包](output/agent-workbench.zip)

在 **场景编辑器 → Agent 试题** 选择已有作业、创建题内作业或从自动流程提取。设置开放条件、授权设备、决策或目标约束，校题后向指定接入发布。原场景和自动流程仍可独立使用。见[可视化出题、接入和复盘指南](docs/agent-evaluation/guide.md)。

安装依赖后可直接运行本机练习，不需要账号或模型密钥。庭院比较电量判断，仓库比较两车的实际共同作业，`routes` 比较目标覆盖与禁区违规。

```sh
npm run eval:survey -- --example courtyard
npm run eval:survey -- --example warehouse
npm run eval:survey -- --example routes
```

## 启动

支持将完整项目构建为一个 Docker 镜像，直接用单个容器启动：

```sh
docker build -t 3dbox4agent:latest .
docker run -d --name 3dbox4agent --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox 3dbox4agent:latest
```

打开 `http://127.0.0.1:8787/`。上面的命令提供普通预览。使用一键评测时，先按[配置登录](docs/docker-standalone.md#配置登录)生成密码哈希，创建容器时加入 `--env-file .env`。跨架构构建与镜像导出见[单镜像部署指南](docs/docker-standalone.md)。

### Apple Silicon 自动构建镜像

推送任意分支或手动触发构建时，GitHub Actions 会在 ARM64 机器上构建 `standalone` 目标，先将 `sha-<完整提交 SHA>` 候选镜像推送到 `ghcr.io/42tr/3dbox4agent`，再按摘要拉取并验收。镜像平台为 `linux/arm64`，可在 Apple Silicon Mac 的 Docker Desktop 或 Colima 中运行。

全部回归、容器验收和离线包构建通过后，发布任务会确认提交仍是分支最新版本。它用同一镜像摘要更新 `branch-<分支名>`，仅默认分支还更新 `latest` 和 `arm64`。检查失败、取消或提交已过期时保留原有标签。用以下命令获取通过验收的默认分支镜像。

```sh
docker pull --platform linux/arm64 ghcr.io/42tr/3dbox4agent:arm64
docker run -d --name 3dbox4agent --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox ghcr.io/42tr/3dbox4agent:arm64
```

发布使用工作流自带的 `GITHUB_TOKEN`（`packages: write`），无需配置额外密钥。仓库/组织须允许 Actions 发布 Packages；首次发布后若包为私有，拉取需先登录 GHCR，或由包管理员将其设为公开。原有 AMD64 离线包构建保持不变。

需要在宿主机直接查看数据和持续更新时，使用 [单容器 Compose 与目录挂载](docs/docker-standalone.md#使用宿主机目录与单容器-compose推荐)：统一将场景、模型、运行归档和登录状态保存到项目根目录 `docker-data/`。

### Compose 多容器部署

首次在 Bash 或 Zsh 运行时，在 `read` 处输入至少 12 位密码并按回车。升级时请使用原有的账号、密码哈希和管理令牌。

```sh
docker compose build console
export BOX_RUNNER_OPERATOR_TOKEN="$(openssl rand -hex 32)"
export BOX_CONSOLE_USERNAME=admin
read -rs password
BOX_CONSOLE_PASSWORD_HASH="$(printf '%s' "$password" | docker compose run --rm --no-deps -T console threebox-backend hash-password)"
unset password
export BOX_CONSOLE_PASSWORD_HASH
docker compose up --build --wait
```

保存这些配置到服务器私有的 `.env`（权限 `0600`）；密码至少 12 位，服务器只保存 scrypt 哈希。Console 与 Control 使用同一份 operator token，浏览器通过账号密码登录，不再输入管理令牌。未配置登录账号时管理页面不可用，普通本地世界预览仍可使用。已有部署的登录配置见[Console 登录指南](docs/console-login.md)。

打开 `http://127.0.0.1:8787/`。工作台会自动连接世界服务，新世界就绪后点击 **开始运行**。从 **实验** 菜单打开 **Runner 实验** 可以配置、启动、停止实验和打开回放。Control 的 HTTP 和 MCP 入口在 `127.0.0.1:8789`。用 `BOX_HTTP_PORT` 或 `BOX_CONTROL_PORT` 调整宿主机端口。服务默认仅监听回环地址；使用域名访问时还需设置逗号分隔的 `BOX_ALLOWED_HOSTS`，详见[部署指南](deploy/README.md#端口与-https)。

## 本地开发

使用 Rust、Node.js 22.13+ 和 Python 3.11+。Node 和 Python 用于构建前端、外部 SDK 及开发测试。安装依赖后可直接启动完整应用。

```sh
npm ci
npm start
```

浏览器访问 `http://127.0.0.1:8787/`。[场景编辑器](docs/scene-builder.md)可从空白场景自由搭建，支持基础形状、[照片建模](docs/photo-modeling/usage.md)、GLB 导入、对象模板、静态预览和工程包导出。打开[任务编排](docs/task-flow.md)可连线设置触发条件、分支、等待和合流，支持单步调试。无人机穿环训练可单独开启。修改页面后重新构建前端。已有前端构建产物时，执行 `npm run build:backend` 后可从仓库根目录直接运行 `./packages/backend/target/release/threebox-backend standalone`。

分开开发时按需使用下列命令。表中地址是各服务单独启动时的默认值。本机单独启动 World 时也可预览已构建的页面，设置 `BOX_WORLD_API_ONLY=1` 可仅开放 API。内置 Runner 通过 Control 注册，需要配置[凭据](docs/runner-protocol.md)。

| 服务 | 命令 | 默认地址 |
| --- | --- | --- |
| World | `npm run start:world` | `127.0.0.1:8787` |
| Control | `npm run start:control` | `127.0.0.1:8789` |
| Console | `npm run start:console` | `127.0.0.1:8780` |
| Scene | `npm run start:scene` | `127.0.0.1:8791` |
| Runner | `npm run start:runner` | `127.0.0.1:8790` |
| gRPC 网关 | `npm run start:grpc` | `127.0.0.1:8788` |

## 验证

```sh
npm run test:backend          # Rust 单元测试、并发与协议回归
npm run benchmark:backend -- 8 50 5 durable  # 与旧版相同配置、校验最终快照
npm run test:ui               # Console 与类型检查
npm run test:comparison       # 运输中断试题、断线恢复与差异报告
npm run test:survey           # 私有试题、权限、MCP、证据和对照
npm run test:survey:browser   # 从场景出题、校题、领题和复盘
npm run test:control-server   # Console、Rust Control、Runner 和 World 联调
npm run test:container        # Docker 集成验收
npm run test:container-standalone  # 单容器部署和持久化
```

运行 `npm test` 会构建原生后端并执行 `tests/default.suite` 中的主回归清单，结束后汇总所有失败命令。`npm run test:parallel` 使用 4 个 worker 并行执行同一清单，也可用 `node scripts/run-tests.js tests/default.suite --jobs N` 调整并行度。涉及 Python 实时流时安装 `./sdk/python[grpc-stream]`。

### 发布前检查

准备 Docker 和 Playwright Chromium 后执行 `npm run test:release`。此命令只做本机检查，不推送镜像。默认套件按四组常规回归、两组长仿真及对应专项拆分。`rust-backend` 组验证 Rust 单元测试、进程启动和跨语言 SDK 契约。发布检查还会执行类型检查、Control 联调、Agent 对照、任务浏览器和单容器验收。结束时按组显示状态和耗时，未选中的组显示 `not run`。

```sh
python3 -m pip install './sdk/python[grpc-stream]'
npx playwright install chromium
npm run test:release -- --list
npm run test:release -- task-browser agent-evaluation
npm run test:release
```

本机按组顺序执行，共用已完成的构建。推送后 GitHub Actions 从[同一清单](scripts/run-release-checks.js)生成并行任务，容器组在两种架构的镜像构建中执行。拉取请求只运行非容器检查。Agent 报告保存在本机 `.3dbox/validation/release-*/`，远端保留 7 天。

## 指南

- [项目结构、服务边界与数据持久化](docs/architecture.md)
- [场景、实验与回放](docs/scenarios.md)
- [Runner 接入协议](docs/runner-protocol.md)
- [外部 Agent 的任务级 MCP 接入与 Console 观测](docs/mcp-agent-guide.md)
- [运输中断评测：比较内置策略与外部 Agent，并定位回放](docs/mcp-agent-guide.md#运输中断评测)
- [现代工业园区领域层、对象目录与任务 API](docs/industrial-park-domain.md)
- [Control HTTP、MCP 和 gRPC 网关](packages/control-server/README.md)
- [Python SDK](sdk/python/SDK-README.md)
- [构建部署包、远程访问和代理配置](deploy/README.md)
