# 构建与部署

## 从源码生成离线包

在源码仓库根目录运行，构建机需要 Docker Engine、Buildx 和 Git：

```sh
bash scripts/build-image.sh --arch amd64
```

ARM64 服务器使用 `--arch arm64`。脚本在 `.3dbox/releases/` 生成部署压缩包和同名 `.sha256`，内含 World、Control、Console、Scene 和 Runner 五个 Rust 镜像。用 `--help` 查看自定义 World 镜像名和构建网络选项。

脚本会传递终端已导出的 HTTP(S) 代理变量。Linux 默认使用 `host` 构建网络，以便访问宿主机的回环代理。构建器使用自己的网络或拒绝 `network.host` 时，可指定 `--network default` 并使用构建环境可达的代理。可用 `NPM_REGISTRY` 覆盖前端依赖下载源。

## 校验、导入和启动

在目标服务器上，用实际压缩包文件名替换示例中的 `release.tar.gz`：

```sh
sha256sum -c release.tar.gz.sha256
tar -xzf release.tar.gz
```

进入解压目录，核对 `RELEASE.txt` 中的平台与服务器架构一致，然后执行：

```sh
sha256sum -c SHA256SUMS
docker image load -i image.tar.gz
```

首次部署先创建 Console 登录账号。在 Bash 或 Zsh 的 `read` 处输入至少 12 位密码并按回车，复制输出的哈希到 `.env` 的 `BOX_CONSOLE_PASSWORD_HASH`，同时设置 `BOX_CONSOLE_USERNAME=admin`。升级时沿用之前的账号、密码哈希和管理令牌：

```sh
read -rs password
printf '%s' "$password" | docker compose -p 3dbox4agent run --rm --no-deps -T console threebox-backend hash-password
unset password
```

配置后启动服务：

```sh
docker compose -p 3dbox4agent config --quiet
docker compose -p 3dbox4agent up --no-build --pull never --wait --wait-timeout 120
curl -fsS http://127.0.0.1:8787/control/world/health
```

打开 `http://127.0.0.1:8787/`，点击 **连接世界服务**。需要从其他机器访问时，使用下文推荐的同机 HTTPS 反向代理，不要直接暴露未认证的仿真接口。启动失败时可用 `docker compose -p 3dbox4agent logs --tail=100 world control console runner` 查看日志。

部署默认启动 World、Control、Console、Scene 和 Runner。进入 Console 的 **Runner 实验** 或 **Agent 任务**，未登录时会跳转登录页，登录后自动返回。浏览器登录保持 7 天，刷新与新标签页可直接读取记录和回放；右上角可退出。管理令牌只保存在服务端，不再输入到浏览器。

Runner 镜像只运行内置 Rust 策略。外部 Python 实验在安装了 SDK 的客户端主机运行。以下示例在部署主机的源码仓库根目录执行，通过已映射的 Control 端口访问。

```sh
python3 sdk/python/multi_agent_demo.py --control-url http://127.0.0.1:8789 --fault none --physics rapier --archive > agent-run.json
```

## 检查公网入口和发布时机

部署包根目录带有 `check-agent-service.py`，源码仓库中位于 `scripts/`。在能同时访问本机和公网 Console 的部署机上使用 Python 3 执行。将域名、容器和数据库路径替换为实际值。

```sh
python3 check-agent-service.py --public https://console.example.org
```

脚本并行读取两个入口的 `/control/world/health`，比对运行实例并输出耗时。默认本机入口为 `http://127.0.0.1:8787`，可用 `--local` 覆盖。两个入口都应指向同一个 World。健康检查无需令牌，也不创建仿真会话。

升级已有服务前，在发布脚本中增加以下检查。使用本版本的 Control 容器时，可直接读取运行中的 SQLite 数据库，包括已提交的 WAL 记录。命令只返回活动任务、未过期的待领邀请和未完成的 Runner 作业数量。

```sh
docker compose -p 3dbox4agent exec -T control threebox-backend deployment-status /var/lib/3dbox-control/control.sqlite3 \
  | python3 check-agent-service.py --public https://console.example.org --require-idle
```

单容器安装将上面的 `docker compose ...` 一行改为 `docker exec <容器名> threebox-backend deployment-status /var/lib/3dbox/control/control.sqlite3`。首次从不支持该命令的旧镜像升级时，选择已确认空闲的维护窗口。检查只是采样，发布器仍需在切换前暂停新任务接入并再次核对，切换后复查公网连通性。

| 退出码 | 处理方式 |
| --- | --- |
| 0 | 两端健康且指向同一实例。指定 `--require-idle` 时也已确认当前空闲 |
| 2 | 有启动中、运行中或归档中的任务、待领取邀请、Runner 作业、启动中或活跃的仿真、训练或正在完成的写入。推迟切换，待其自然结束 |
| 1 | 检查失败。核对 `state` 和两端的 HTTP 状态，保留当前版本。无有效数据库输出时返回 `store_unavailable` |

本机健康且公网返回 502 时，先检查反向代理的上游连接。使用 FRP 时，核对代理主机上相应的监听端口以及同一时间段的 frps、frpc 断开和重新注册日志。公网入口恢复后再次执行双端检查。若只有公网不可达，重启 World 可能中断仍在运行的任务。不要在网关盲目重放写请求，交由 Agent 使用原请求 ID 核对。

Control 的 `agent invitation claimed`、`agent progress`、`agent command recovery` 和 `agent run finished` 记录接入阶段。用 `run_id` 关联 `slow agent tool`（服务端耗时至少 250 ms）与运行事件。失败记录仅含工具、入口、耗时和错误码。排查时无需记录 Authorization、领取码、凭据或原始请求体。

### 单机 ARM64 的 FRP 备用通道

以下模板位于源码仓库，仅用于 macOS + Colima 的单容器安装。主 frpc 从 Docker 网络访问应用。宿主机的独立 frpc 访问映射到本机的 `127.0.0.1:8787`，在 frps 上分别注册 8787 和 18787。先确认 frps 的 `proxyBindAddr` 仅绑定回环地址，且备用端口空闲。两个客户端可互相接替，但仍共用后端、主机和上行网络。整台虚拟机停机时需要等待后端恢复。

1. 在用户的 `~/Library/Application Support/3dbox4agent-local` 下准备权限 0700 的 `edge` 和 `state` 目录，将 `deploy/frpc-standby.toml` 放入 `edge`。将同一份 FRP 令牌保存在 `edge/auth-token`，权限 0600。令牌轮换时同步更新两个客户端的文件。密钥内容不进入仓库、命令行或环境变量。
2. 用上述目录作为工作目录，设置 `BOX_FRP_SERVER` 为 frps 主机名、`BOX_FRP_TOKEN_FILE` 为令牌的绝对路径。执行 `frpc verify -c edge/frpc-standby.toml`。用独立的用户 LaunchAgent 启动 `frpc -c`，传入配置的绝对路径，在 plist 中设置相同的工作目录和两个环境变量、`KeepAlive=true`、`ThrottleInterval=15`。用户登录后生效，检查 `state/frpc-standby.log`。
3. 在网关上直接访问两个回环端口的 `/control/world/health`，核对相同的 `runtime.instanceId`。将 `deploy/agent-edge.caddy` 放在 Caddyfile 旁，原站点内的单上游代理改为以下配置。保留现有站点的其他设置，执行 `caddy validate --config /etc/caddy/Caddyfile` 后平滑重载。

```caddyfile
console.example.org {
    import agent-edge.caddy console.example.org 127.0.0.1:8787 127.0.0.1:18787
}
```

在隔离的回环测试站点用未监听的端口模拟主通道失效，应由备用通道响应。两端都不可用时，网关返回 HTTP 503 和 `Retry-After: 3`，首页和登录页的 HTML 请求可自动刷新。不要为演练停止共享的 frpc。仅对已发出的 GET 和 HEAD 开启代理重试，写入收到不确定结果时由 Agent 使用原请求编号恢复。

### 自动发布与回滚

`scripts/local-auto-update.py` 更新已有的单容器安装。私有的 `deploy/compose.local-auto.yaml` 保留在上述用户运行目录中，项目名为 `3dbox4agent-local`，服务名为 `app`。镜像取自 `BOX_LOCAL_IMAGE`，具备 HTTPS 的 `BOX_CONSOLE_URL`、健康检查以及挂载到 `/var/lib/3dbox` 的命名数据卷。用同一用户预先配置好 Colima 和 GHCR 访问。不要把含凭据的 Compose 文件提交到仓库。

- 从源码运行 `python3 scripts/local-auto-update.py status` 检查本机和公网，`install` 安装两个 Python 脚本和每 300 秒检查一次的 LaunchAgent。脚本读取 `state/state.json`，操作日志写入 `state/update.log`。安装及切换共用文件锁。
- 从没有接入开关的旧版升级时，先核实当前容器和状态中 `current` 的镜像 ID 一致，备份脚本和状态。在持有 `state/update.lock` 的排他锁时，将 `legacy_image` 设为这个完整镜像 ID。仅该镜像可以在间隔两秒的两次空闲检查后切换，仍有并发接入的可能，请选空闲时段。新镜像健康后自动清除此例外。
- 发布器按镜像 ID 固定候选版和回滚版。用候选镜像的只读命令检查现有数据卷，检查失败或活动未结束时保留当前版本。新版切换前由容器内的临时文件暂停写入，待 `X-3DBox-Admission` 从 `open` 变为 `drained` 后再核对数据库与 World。取消切换时移除文件，中途异常退出时 120 秒后自动失效。外部没有设置此文件的 HTTP 接口。
- 本地启动失败会恢复上一镜像并隔离失败的镜像 ID。排查后可执行 `retry`，新镜像 ID 无需解除隔离。若本机已健康但公网未确认，保留新容器并在下次检查重试验证。只有两端健康、实例一致且写入已开放才确认发布。用 `disable` 停用自动检查，保留服务与数据。

## 端口与 HTTPS

部署包的 `.env` 已记录镜像和平台，可调整以下设置：

```dotenv
BOX_HTTP_BIND=127.0.0.1
BOX_HTTP_PORT=8787
BOX_CONTROL_PORT=8789
BOX_WORLD_WORKERS=16
# BOX_WORLD_PARALLELISM=4
# BOX_HISTORY_BYTES=16777216
BOX_RUNNER_CONCURRENCY=4
# 通过域名访问时必须显式声明，多个域名用逗号分隔：
# BOX_ALLOWED_HOSTS=simulation.example.com
# BOX_CONSOLE_URL=https://simulation.example.com
```

Console 使用 `BOX_HTTP_BIND` 和 `BOX_HTTP_PORT`，默认仅监听回环地址。Control 的宿主机端口仅绑定回环地址，World 留在 Compose 内部网络。远程访问应使用同机 HTTPS 反向代理；代理需保留外部 Host，并把 `/stream` 的 WebSocket Upgrade 转发给 Console。使用域名时还必须设置 `BOX_ALLOWED_HOSTS`；直接使用 IP 或 localhost 不需要该配置。

确需无代理直接暴露时，可显式改为 `BOX_HTTP_BIND=0.0.0.0`，但当前没有面向公网的统一用户认证，这样做会允许网络对端创建和控制仿真会话，不建议用于不受信网络。

## 接入外部 Runner

部署包自动生成 `BOX_RUNNER_OPERATOR_TOKEN`。登录 Console 后，即可在 **Runner 实验 → 外部 Runner 接入** 签发凭据。升级时将上一个部署的管理令牌与 Console 登录配置复制到新包的 `.env`。管理令牌、账号或密码哈希改变后，旧浏览器会话失效。

远程 Runner 需要能通过 HTTPS 访问 Control 的 `/runners/v1/*`。可在 HTTPS 反向代理上将 Runner 协议路径转发到服务器回环地址上的 Control 端口。协议及示例见源码仓库的 `docs/runner-protocol.md`。

## 更新与数据

升级前先停止写入，备份环境文件和全部数据卷。新版 Control 首次启动时把已结束的实验记录转入同一 SQLite 数据库的 `runner_history` 表。旧版无法读取该表，回退镜像时须同时恢复升级前的完整备份。

用同一 Compose 项目名导入并启动新部署包，继续使用原来的 `world-data` 卷。`world-data` 保存事件日志和实验目录，`control-data` 保存 Runner 注册、运行记录和回放，`runner-auth` 保存内置 Runner 凭据，`console-data` 保存浏览器会话摘要与到期时间，`scene-data` 保存用户场景、固定版本与 GLB 资产。World 容器重建会结束内存会话。迁移到另一台主机时，另行迁移这些数据卷。

`docker compose -p 3dbox4agent down` 保留卷，附加 `--volumes` 会删除卷。从旧日志恢复仿真时，保留生成该日志的 World 镜像和原日志访问凭据。

场景发布版本运行由 Control 通过内部 `BOX_SCENE_URL` 读取，使用与 Scene 一致的 `BOX_SCENE_TOKEN` 或 `BOX_RUNNER_OPERATOR_TOKEN`。升级时一并更新 Control、Scene、Console 与 Runner。Control 数据卷中的 `scene-releases/` 保存固定配置缓存，备份时须与 SQLite 和回放文件一起保留；模型二进制仍位于 Scene 数据卷。
