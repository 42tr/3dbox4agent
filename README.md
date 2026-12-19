# 3DBox 多智能体仿真

3DBox 用于模拟工业园区、月面基地和海岸场景中的多设备协作。可以在三维控制台运行任务、注入扰动、查看设备观察和回放，也可以用独立的 Agent 或协调器接入同一个世界。

所有仿真（包括场景试运行）仅由 World 服务执行。浏览器负责配置、控制、静态编辑、渲染和已有快照的只读回放，不再提供浏览器本地仿真或故障回退。必须通过 HTTP/HTTPS 访问 Console 并连接 World 才能推进世界；服务不可用时仍可编辑草稿及查看已有记录。

“断开连接”只停止查看，世界可能继续运行；“结束会话”须管理权限和明确确认。查看回放不会暂停或删除在线世界，可返回在线世界或关闭回放。旧版浏览器批量实验只读取已有报告。园区运输中断的批次由 Control 管理，World 执行，外部 Agent 通过 MCP 领取试题。

## 第一次比较两个策略

已配置登录的 Console 中，打开 **实验 → Agent 任务 → 运行两种策略**。示例分别运行内置调度和外部参考 Agent，自动归档。点击「车辆接单」查看恢复时刻。无需模型账号。

本机有 Node.js、Rust 和 Python 时，可在仓库根目录独立运行确定性对照。临时服务只监听本机，结束后保留报告和回放。

```sh
npm ci
cargo build --locked --manifest-path packages/control-server/Cargo.toml
npm run eval:compare -- --local --candidate examples/evaluation/nearest.js --gate
```

默认比较三个种子。查看 `.3dbox/comparison/comparison.md` 和 `comparison.json`。更多用法见[自定义试题、策略对照和回归测试](docs/agent-comparison.md)。开发与试用进度见[半年路线图](docs/roadmap-2027-h1.md)。

## 启动

支持将完整项目构建为一个 Docker 镜像，直接用单个容器启动：

```sh
docker build -t 3dbox4agent:latest .
docker run -d --name 3dbox4agent --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox 3dbox4agent:latest
```

打开 `http://127.0.0.1:8787/`。上面的命令提供普通预览。使用一键评测时，先按[配置登录](docs/docker-standalone.md#配置登录)生成密码哈希，创建容器时加入 `--env-file .env`。Rust 原生后端、跨架构构建与镜像导出见[单镜像部署指南](docs/docker-standalone.md)。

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

有 Docker Engine 和 Docker Compose 时，从仓库根目录运行：

```sh
export BOX_RUNNER_OPERATOR_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export BOX_CONSOLE_USERNAME=admin
export BOX_CONSOLE_PASSWORD_HASH="$(python3 -c 'import getpass,sys; sys.stdout.write(getpass.getpass("Console password: "))' | node packages/console/server/hash-password.js)"
docker compose up --build --wait
```

保存这些配置到服务器私有的 `.env`（权限 `0600`）；密码至少 12 位，服务器只保存 scrypt 哈希。Console 与 Control 使用同一份 operator token，浏览器通过账号密码登录，不再输入管理令牌。未配置登录账号时管理页面不可用，普通本地世界预览仍可使用。已有部署的登录配置见[Console 登录指南](docs/console-login.md)。

打开 `http://127.0.0.1:8787/`。工作台会自动连接世界服务，新世界就绪后点击 **开始运行**。从 **实验** 菜单打开 **Runner 实验** 可以配置、启动、停止实验和打开回放。Control 的 HTTP 和 MCP 入口在 `127.0.0.1:8789`。用 `BOX_HTTP_PORT` 或 `BOX_CONTROL_PORT` 调整宿主机端口。服务默认仅监听回环地址；使用域名访问时还需设置逗号分隔的 `BOX_ALLOWED_HOSTS`，详见[部署指南](deploy/README.md#端口与-https)。

默认 World 使用 JavaScript 规则，选择 Rapier 物理时使用 WASM。需要原生 Rust 后端时运行 `BOX_IMAGE_TARGET=world-rust docker compose up --build --wait`。

## 本地开发

使用 Node.js 22.13 或更新版本、Python 3.11 和 Rust 工具链。先在仓库根目录安装依赖并构建 Console：

```sh
npm ci
npm run build
```

通过 HTTP/HTTPS 访问 Console，连接 World 后才能运行仿真。双击构建产物无法离线推进世界。修改页面、场景或渲染代码后，重新构建页面。

要运行服务端仿真，分别启动：

| 项目 | 命令 | 默认地址 |
| --- | --- | --- |
| World | `BOX_WORLD_API_ONLY=1 npm start --workspace @42tr/3dbox4agent-world` | `127.0.0.1:8787` |
| Rust Control | `cargo run --locked --manifest-path packages/control-server/Cargo.toml` | `127.0.0.1:8789` |
| Console | `npm start --workspace @42tr/3dbox4agent-console` | `127.0.0.1:8780` |
| Scene（场景服务器保存） | `npm run start:scene` | `127.0.0.1:8791` |

工作台顶部的 **场景编辑器** 支持 GLB 单模型及整场景导入、按稳定标识增量更新、可复用对象模板、对象摆放、任务配置、工程包、试运行及发布版本的 Runner 托管运行；服务器保存还需启动 Scene 服务并复用 Console 的服务端令牌，详见[使用说明](docs/scene-builder.md)。

打开 Console 地址即可自动连接世界。Agent runner 可另开终端启动：

```sh
npm run start:python --workspace @42tr/3dbox4agent-agent -- --fault none --archive
```

## 验证

```sh
npm run test:ui               # Console 与类型检查
npm run test:comparison       # 运输中断试题、断线恢复与差异报告
npm run test:control-server   # Console、Rust Control、Runner 和 World 联调
npm run test:container        # Docker 集成验收
npm run test:container-rust   # Docker 原生后端验收
```

运行 `npm test` 会构建原生后端并执行 `tests/default.suite` 中的主回归清单，结束后汇总所有失败命令。`npm run test:parallel` 使用 4 个 worker 并行执行同一清单，也可用 `node scripts/run-tests.js tests/default.suite --jobs N` 调整并行度。涉及 Python 实时流时安装 `./sdk/python[grpc-stream]`。

### 发布前检查

准备 Docker 和 Playwright Chromium 后执行 `npm run test:release`。此命令只做本机检查，不推送镜像。默认套件按四组常规回归、两组长仿真及对应专项拆分。发布检查还会执行类型检查、Control 联调、Agent 对照、任务浏览器和单容器验收。结束时按组显示状态和耗时，未选中的组显示 `not run`。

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
