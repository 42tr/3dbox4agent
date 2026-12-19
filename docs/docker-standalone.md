# 单镜像部署

根目录的 Dockerfile 将 Console、World、Rust Control、Scene 和 Python Runner 打进一个镜像，用一个容器启动完整项目。默认使用 JavaScript 规则和 WASM 物理，与默认 Compose 部署一致。

Console 仅连接 World 执行仿真，不再包含浏览器本地仿真回退。部署时必须保证 Console 的同源 `/control` 代理及 World 健康检查、会话 API 可用；断流可轮询恢复，服务不可用时页面提供错误和重试，并保留静态编辑与已有记录回放。

## 构建与启动

在仓库根目录运行：

```sh
docker build -t 3dbox4agent:latest .
docker run -d --name 3dbox4agent --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v 3dbox-data:/var/lib/3dbox \
  3dbox4agent:latest
```

打开 `http://127.0.0.1:8787/`，点击 **连接世界服务**。HTTP 和 MCP 通过 Console 的同源代理访问，Control HTTP 路径以 `/control/` 开头，例如 `/control/world/health` 和 `/control/mcp/control`；WebSocket 使用 `/stream`。其他服务仅监听容器内部回环地址。

首次启动自动生成管理令牌并保存到数据卷的 `operator.token`，重启时沿用；也可以通过 `BOX_RUNNER_OPERATOR_TOKEN` 显式配置。无需在镜像中保存任何凭据。

```sh
docker inspect --format '{{.State.Health.Status}}' 3dbox4agent
docker logs --tail 100 3dbox4agent
curl -fsS http://127.0.0.1:8787/control/world/health
```

健康检查要求五个服务全部就绪，包括内置 Runner 完成注册。任一服务进程退出会停止其余服务并使容器以失败状态退出，由 Docker 的重启策略重新启动。`docker stop 3dbox4agent` 会向所有服务及其子进程传递终止信号。

## 使用宿主机目录与单容器 Compose（推荐）

`deploy/compose.standalone.yaml` 仍只启动一个容器，将仓库根目录的 **docker-data/** 绑定到容器的 `/var/lib/3dbox`。此目录包含 `world/`、`control/`、`console/`、`scene/`、`runner-auth/` 和 `operator.token`，可以直接在宿主机查看与备份。目录和私有环境文件均已加入 Git 忽略规则。

首次部署时，在仓库根目录执行：

```sh
cp -n .env.standalone.example .env.standalone
chmod 600 .env.standalone
mkdir -p docker-data
```

编辑 `.env.standalone`：`BOX_DOCKER_UID` 和 `BOX_DOCKER_GID` 分别填写宿主机非 root 账号的 `id -u`、`id -g` 输出，让挂载文件可由该账号直接管理；设置需要的 `BOX_HTTP_BIND`、`BOX_HTTP_PORT` 和 Console 登录配置。更新已有部署时沿用原有账号、密码哈希及管理令牌，保留该私有文件。

之后启动或更新均使用同一条命令：

```sh
docker compose --env-file .env.standalone -f deploy/compose.standalone.yaml up -d --build --wait
```

若镜像已提前构建或载入，使用 `up -d --no-build --wait`。配置保留只读根目录、临时 `/tmp`、禁用额外 capabilities 和禁止权限提升；数据只写入宿主机绑定目录。默认端口为 8787，以 `.env.standalone` 中的实际配置为准。

**从已有命名卷迁移时，不能直接改挂载到空目录。** 先停止旧容器以结束写入，完整备份并复制原 `/var/lib/3dbox` 到 `docker-data/`，核对文件内容后再启动新容器。备份包含令牌和会话数据，应限制访问。验收新容器后再决定何时清理旧容器和旧卷；不要使用会删除旧卷的清理选项。

备份宿主机目录时也应先停止服务，避免 SQLite 文件仍在写入；备份必须包含整个目录。容器重建或重启会结束正在运行的 World 内存会话，已保存的场景、模型和运行归档保留在绑定目录内。

## 配置登录

普通世界预览可直接使用；Runner 实验、Agent 任务和场景管理需要配置 Console 登录。先用新构建的镜像生成密码哈希，密码至少 12 位：

```sh
python3 -c 'import getpass,sys; sys.stdout.write(getpass.getpass("Console password: "))' \
  | docker run --rm -i 3dbox4agent:latest node packages/console/server/hash-password.js
```

将输出写入本机 `.env`，并设置账号；文件权限设为 `0600`：

```dotenv
BOX_CONSOLE_USERNAME=admin
BOX_CONSOLE_PASSWORD_HASH=scrypt:替换为完整的哈希输出
# 可选：设置固定的管理令牌；留空时使用数据卷中的自动生成值。
# BOX_RUNNER_OPERATOR_TOKEN=替换为随机管理令牌
# BOX_WORLD_WORKERS=2
```

启动时在 `docker run` 中加入 `--env-file .env`。已有容器需先执行 `docker stop 3dbox4agent` 和 `docker rm 3dbox4agent`，再用相同数据卷重新运行。环境变量只在创建容器时读取。

登录后打开 **实验 → Agent 任务 → 运行两种策略**。确认两张结果卡均显示通过，再点击「车辆接单」核对事件。如果运行名额已满，先等待手头的实验完成。查看[运输中断对照指南](agent-comparison.md)了解接入自己的策略和导出回放的方法。

通过域名访问时配置 `BOX_ALLOWED_HOSTS` 和 `BOX_CONSOLE_URL`，反向代理设置见[部署指南](../deploy/README.md#端口与-https)。

## 原生 Rust 后端与构建参数

需要原生 Rust 物理、任务、通信和导航后端时构建另一个目标，运行参数相同：

```sh
docker build --target standalone-rust -t 3dbox4agent:rust .
```

构建默认使用当前机器的 Linux CPU 架构。可用 Buildx 为服务器构建指定架构的镜像：

```sh
docker buildx build --platform linux/amd64 --load -t 3dbox4agent:latest .
# ARM64 服务器使用 --platform linux/arm64
```

可以通过 `--build-arg NPM_REGISTRY=...`、`--build-arg PIP_INDEX_URL=...` 修改下载源，通过 `NODE_IMAGE` 和 `RUST_IMAGE` 替换相同 Debian bookworm 系列的基础镜像。构建期间的代理可用 `--build-arg HTTP_PROXY --build-arg HTTPS_PROXY` 传入。

## 导出、更新和数据

```sh
docker save 3dbox4agent:latest | gzip > 3dbox4agent-image.tar.gz
# 在目标服务器上：
docker load -i 3dbox4agent-image.tar.gz
```

GitHub Actions 的镜像构建工作流也会构建、验收并上传 `3dbox4agent-standalone-<commit>` 产物，包含 amd64 单镜像压缩包及 SHA-256 校验文件。

更新镜像后，停止并删除旧容器，再用相同的登录配置和 `3dbox-data` 卷创建新容器。该卷保存 World 事件日志和实验目录、Control 的运行记录与回放、Runner 凭据、Console 登录会话、Scene 场景与模型。正在运行的 World 内存会话会在重启时结束。

直接 `docker run` 默认由容器内 UID/GID `1000:1000` 写入；宿主机目录的 Compose 配置使用 `.env.standalone` 指定的 UID/GID，挂载目录应归该非 root 账号所有。支持只读根文件系统，可在 `docker run` 中加入 `--read-only --tmpfs /tmp:rw,size=64m,mode=1777`。

已有的多容器 Compose 部署和 `scripts/build-image.sh` 离线部署包仍可按[部署指南](../deploy/README.md)使用。

## 验证

```sh
npm run test:standalone
npm run test:container-standalone
# 使用已构建的镜像，避免重复构建：
BOX_STANDALONE_TEST_IMAGE=3dbox4agent:latest npm run test:container-standalone -- --no-build
# 构建并验证原生 Rust 目标：
npm run test:container-standalone -- --native
```

容器验收覆盖只读根目录、非 root 用户、登录、场景保存、仿真推进、Runner 实验与回放、服务异常退出和重启后的数据保留。测试使用独立的临时容器和数据卷，结束时清理。

## 完整备份与恢复

仓库提供 `python3 scripts/data-backup.py backup|verify|restore`。默认会停止并重新启动 `3dbox4agent` 容器，备份整个 `docker-data/` 和 `.env.standalone`，核对数据库与模型文件；恢复时先验证归档并保留原目录。命令、迁移配置和离线模式见 [数据维护](data-maintenance.md)。
