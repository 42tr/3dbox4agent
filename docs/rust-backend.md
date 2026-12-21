# Rust 后端与并发配置

World、Control、Scene、Console、内置 Runner、gRPC 网关和 MCP stdio 使用同一个 Rust 可执行文件。默认 `standalone` 在一个进程内启动前五个服务。gRPC 和 stdio 是按需启动的独立入口。完整应用和 World 的测量结果、适用范围及原始样本见[并发与资源测试](benchmarks/README.md)。

## 构建和运行

在仓库根目录执行。源码构建需要 Cargo，构建前端还需要 Node.js 22.13+、npm 和 Python 3.11+。只运行 World、Control、Scene、Runner 或 gRPC 时可省去前端构建步骤。

```sh
npm ci
npm run build
cargo build --locked --release --manifest-path packages/backend/Cargo.toml
./packages/backend/target/release/threebox-backend standalone
```

打开 `http://127.0.0.1:8787/`。首次启动会在 `BOX_DATA_DIR`（本机默认 `.3dbox`）建立数据目录并生成管理令牌。配置[登录](console-login.md)后可运行托管实验。另一个终端可检查服务是否就绪。

```sh
curl -fsS http://127.0.0.1:8787/control/world/health
./packages/backend/target/release/threebox-backend healthcheck
```

如果原来的服务仍在运行，可以在另一个端口试用新版。下面的命令使用独立数据目录，给内部服务动态分配回环端口，只需打开 `http://127.0.0.1:18787/`。这种方式适合通过浏览器验证，外部客户端直连内部服务时需要使用启动日志中显示的实际端口。

```sh
BOX_DATA_DIR="$PWD/.3dbox/rust-preview" CONSOLE_PORT=18787 \
  WORLD_PORT=0 CONTROL_PORT=0 SCENE_PORT=0 BOX_RUNNER_PORT=0 \
  ./packages/backend/target/release/threebox-backend standalone
```

Console 从前端构建目录读取页面。部署时建议使用 [Docker 单容器](docker-standalone.md)或[多容器部署包](../deploy/README.md)，镜像已包含相应静态资源。两个部署方式都使用根目录的 [Dockerfile](../Dockerfile)，最终镜像运行 Rust 二进制。`world-rust` 和 `standalone-rust` 兼容原有构建命令。

| 子命令 | 单独启动时的监听地址 | 单进程部署 |
| --- | --- | --- |
| `world` | `127.0.0.1:8787` | 回环端口 8786 |
| `control` | `127.0.0.1:8789` | 回环端口 8789 |
| `scene` | `127.0.0.1:8791` | 回环端口 8791 |
| `runner` | `127.0.0.1:8790` | 回环端口 8790 |
| `console` | `127.0.0.1:8780` | 对外入口 8787，本机默认回环地址 |
| `grpc` | `127.0.0.1:8788` | 另开进程并传入 `--world-url http://127.0.0.1:8786` |
| `mcp-stdio` | 标准输入输出 | 按 MCP 客户端配置单独启动 |

单独启动各服务时，Control 的上游用 `WORLD_URL`，Console 用 `BOX_WORLD_URL`、`BOX_CONTROL_URL` 和 `BOX_SCENE_URL`。Runner 用 `BOX_CONTROL_URL` 并需要[注册凭据](runner-protocol.md)。单进程模式自动设置内部地址和凭据文件，并在启动前预留所有端口。不要让多个实例同时写同一份数据目录。

## 并发和内存

World 按会话保存状态和锁。不同世界能同时计算，同一世界的操作按顺序提交。仿真和阻塞文件操作使用有上限的工作池，HTTP、WebSocket 和租约续期通过 Tokio 处理。等待同一会话的操作先排队再申请计算名额，避免一个热点会话占满计算资源。训练长轮询等待期间释放计算名额。

单进程部署时，Console 将浏览器的 `/control/sessions` 和 SDK 的 `/sessions` 请求交给同一个 World 路由，省去两次本机 HTTP 转发。路由保留来源校验和会话鉴权，Console 的登录 Cookie 不会传给 World。管理接口仍通过 Control 访问。多容器部署按服务地址转发。

| 环境变量 | 默认值 | 调整范围和影响 |
| --- | --- | --- |
| `BOX_WORLD_WORKERS` | 16 | 1–256，限制普通世界和无人机训练合计存活会话数。每个名额不再对应一个子进程。 |
| `BOX_WORLD_PARALLELISM` | 可用 CPU 数，最多 16 | 1–256，限制同时执行的仿真和计算任务。 |
| `BOX_IO_THREADS` | 依可用 CPU 数取 2–8 | 1–64，控制每个后端进程的 Tokio 线程数。 |
| `BOX_HISTORY_BYTES` | 16777216 | 1–268435456，限制单个普通会话的实时历史字节数。 |
| `BOX_RUNNER_CONCURRENCY` | 4 | 1–4，限制单个内置 Runner 同时执行的租约数。实际值不超过配置的 `BOX_WORLD_WORKERS`。 |
| `BOX_SESSION_TTL_MS` | 3600000 | 暂停且无实时订阅的普通会话空闲回收时间。 |
| `BOX_TRAINING_TTL_MS` | 1800000 | 训练会话空闲回收时间。 |
| `BOX_GRPC_STREAM_LIMIT` | 32 | 1–32，限制独立网关并行订阅数。 |

资源有限时，先限制保留的会话和历史，再根据 CPU 利用率调整同时执行的计算数。下例适合在两核机器上开始测量。

```sh
BOX_WORLD_WORKERS=4 BOX_WORLD_PARALLELISM=2 BOX_RUNNER_CONCURRENCY=2 \
  BOX_HISTORY_BYTES=4194304 ./packages/backend/target/release/threebox-backend standalone
```

- `/health` 的 `scheduler` 展示实际并行度、活动和启动中的普通会话及历史预算。`worldProcesses` 和 `trainingProcesses` 沿用原协议字段，计数单位是会话。到达容量时，客户端收到 HTTP 429 和 `session_limit`、`session_busy` 或 `server_busy`，应减少并发或稍后重试。进行创建、推进重试时保留原请求标识和版本。
- 普通会话的历史同时受字节预算和 2000 帧限制，至少保留最新一帧。相机帧按逻辑大小计入预算，同一份编码内容由多个响应共享。默认 16 个普通会话的历史预算合计 256 MiB。进程还需要物理状态、最新快照、训练记录、请求、订阅缓冲及 SQLite 内存。该预算无法代替容器内存上限。
- 重复读取同一版本时复用已编码的世界响应，设备和协调器观察按身份及内容选项分别缓存，每个世界的观察缓存最多 512 KiB。每次读取重新检查凭据，状态改变会清除旧视图。首次读取设备观察时，先从感知、收件箱、动作和报告中筛选该设备的数据，再编码响应。
- WebSocket 按角色和编码复用内容，每个会话最多 64 条订阅，每条订阅最多排队 128 条，字节预算为 2 MiB。超过预算的单帧最多 32 MiB，只能独占一个空队列。慢客户端断开后须重新订阅。
- World 的 HTTP 请求总上限是 `BOX_WORLD_WORKERS` 的 16 倍，最少 128，最多 1024。每个普通和训练会话最多允许 64 个请求同时执行或排队。训练长轮询等待时仍占一个会话请求名额，释放会话锁和计算名额。这样一个排满的会话不会占完所有请求名额。`/health` 的 `scheduler.requestLimit` 和 `scheduler.sessionRequestLimit` 分别给出这两个上限，健康检查本身无需排队。
- 同步日志时，工作线程可以临时释放计算名额，供其他会话推进。这类额外等待最多占用 `min(BOX_WORLD_WORKERS, 32)` 个线程。回放读取使用独立的工作池，按请求开始时已提交的位置读取，不占用整个读取期间的会话锁。
- 实验目录复用已编码的历史帧，通过 SQLite 增量读写接口保存报告。单份报告最多 50 MiB，最多 2 个目录读写操作和 4 个报告下载同时进行。下载先核对内容摘要，再按 1 MiB 分块发送。Control 归档经临时文件校验后发布，下载使用 64 KiB 缓冲区。最多同时下载 16 份 Control 报告，超过时返回可重试的 `429 report_busy`。
- Scene 同时最多处理 2 次上传、8 个下载、2 次导出。模型和工程包通过流或临时文件传输。Console 将密码推导限制为同时 2 个，避免大量登录请求占用仿真线程。
- 内置 Runner 使用最长 5 秒的长轮询领取租约。新任务到达或凭据变更时，Control 会通知等待的 Runner。外部 Runner 仍可选择立即返回的领取方式。若手动会话或训练暂时占满容量，内置 Runner 在实验超时范围内保持续租并重试申请名额，仍可取消。

## 数据和升级

1. 先等待重要运行结束，保存访问凭据、回放和配置。记录原有镜像版本，停止写入后[备份整个数据目录](docker-standalone.md#完整备份与恢复)及私有环境文件。多容器部署同时备份各持久卷。
2. 保留原有目录挂载、UID/GID、登录哈希、管理令牌及域名配置。已有部署的 `BOX_WORLD_WORKERS` 仍然生效，可在压测后逐步调高。旧的 JS、WASM 和原生模块选择开关只对开发对照有意义。正式服务均执行 Rust，`physicsMode` 仍可选择 `kinematic` 或 `rapier`。
3. 重启后检查健康状态、登录、场景和只读回放，再新建一次小规模运行。普通 World 内存会话不会跨进程恢复。旧日志可按原格式读取，创建可继续推进的分支仍要求运行时指纹兼容。保留旧版镜像和备份，便于需要原内核时复现。
4. 单进程共享地址空间，进程级崩溃会影响该实例内全部会话。普通仿真错误只冻结对应会话。需要独立重启服务时使用多容器部署。

**Control 首次启动会迁移已有的 Runner 历史。** 已结束的实验保存在 `control.sqlite3` 的 `runner_history` 中，按运行编号与请求编号建立索引。注册信息和最多 16 项未结束的运行仍在活动记录中。首次转换和后续每次归档都使用 SQLite 事务，原回放文件保留。列表显示最近 128 项，较早的实验仍可按编号查询、下载回放和补货续跑。历史记录仍占用磁盘空间。旧版 Control 无法读取新历史表，回退版本时须同时恢复升级前的完整备份。

外部 Agent 的任务记录仍在原有表内。Control 给评测批次、候选者和试题的尝试次数补建索引，后台定时检查只扫描活动任务。首次启动耗时和磁盘增量取决于历史数据规模。可按[完整应用的复现说明](benchmarks/README.md#复现整套应用)运行跨版本升级测试，测试使用新建的临时目录。

实验目录保留原有 SQLite 格式。本机 `standalone` 的默认路径是 `.3dbox/world/experiment-catalog.sqlite3`，单独运行 `world` 时是 `.3dbox/experiment-catalog.sqlite3`。已有目录继续按原部署方式挂载。通过离线工具检查备份时可运行 `python3 sdk/python/experiment_catalog.py --db 路径 verify`。在线服务直接使用 Rust 读写数据库。

单容器与 Compose 默认写入回放日志，每次提交都等待磁盘同步。在 macOS 上，并发会话会尽量错开文件写入和同步两个阶段，每个阶段最多额外等待 20 毫秒。单独写入无需等待，所有文件仍分别执行 `sync_all` 并检查结果。直接运行 `world` 时可设置 `BOX_EVENT_JOURNAL_DIR` 并启用 `BOX_REPLAY_JOURNAL=1`。缺少快照会影响完整归档和分支能力。

## 验证

```sh
python3 -m pip install './sdk/python[grpc-stream]'
cargo test --locked --manifest-path packages/control-server/Cargo.toml
npm run test:backend
npm run test:backend:world
npm run test:parallel
npx playwright install chromium
npm run test:backend:browser
npm run test:container-standalone
npm run test:container
```

`packages/backend` 包含原生测试。`tests/backend-contracts.js` 启动临时 Rust 服务，用原有 SDK、场景编辑器和回放解析器检查接口。`test:backend:world` 在 Rust 服务上运行 138 个 HTTP 与 WebSocket 回归用例。`test:backend:browser` 通过 Chromium 验证发布场景、对照实验、排行榜、设备操作和回放。`tests/reference` 保留旧的进程内工厂用于开发对照。Python 和 JavaScript 的外部 SDK、示例策略、构建和运维脚本仍可使用。更新内置场景时运行 `node scripts/sync-backend-catalog.js --write`，提交生成的数据后再执行同一命令去掉 `--write` 校验。

## 复现性能对照

```sh
npm run build:backend
node scripts/benchmark-backend.js 8 80 5 durable
node scripts/benchmark-backend.js 8 80 5 compute
node scripts/benchmark-backend.js 8 500 5 read
node scripts/benchmark-backend.js 8 500 5 observe
node scripts/benchmark-backend.js 8 80 5 mixed
node scripts/benchmark-backend.js 32 80 8 lifecycle
```

参数依次是并发会话数、每个会话的循环次数、轮数、模式。

| 模式 | 每次循环的操作 |
| --- | --- |
| `durable` | 推进一步并同步回放日志。 |
| `compute` | 推进一步，仅在本次临时压测中关闭日志。 |
| `read` | 重复读取同一版本的世界状态，命中缓存。 |
| `observe` | 使用设备凭据重复读取同一版本的局部观察，命中缓存。 |
| `mixed` | 推进一步并同步日志，然后使用四个设备各自的凭据并行读取最新观察。共 5 个请求，推进吞吐是请求吞吐的五分之一。 |
| `lifecycle` | 在同一个 Rust 进程内连续创建、推进、关闭多批会话。验证容量拒绝、重复请求回执、状态摘要和名额回收。每会话历史上限 2 MiB，计算并行度取可用 CPU 数且最多 4。 |

前五种模式每轮交替运行旧版 Node 多进程 World 与 Rust 发布版 World。使用 `industrial-park-v2`、运动学模式、最近任务策略和固定种子，从空数据目录启动。每个会话先预热一步，带读取的测试还会预热读取。客户端解析每个响应并验证返回值，每轮对比排序后的最终世界摘要，涉及设备观察时还对比最终观察摘要。各轮原始结果在 `results` 中，`median` 取各轮对应指标的中位数。

控制台的「服务端负载对照」也可以导入本地生成的报告。执行 `node scripts/benchmark-service.js 4 30 > service-load-report.json`，使用园区并行场景、固定的设备消息和关闭日志的服务器生成 v2 报告。界面仍可打开旧版 v1 报告，其中 Rust 一栏对应原先在 Node 中运行的扩展。

Linux 容器基准可在仓库根目录单独执行。将最后四个参数替换为上面的负载组合，16 会话对照将内存上限调至 `2150m`，给旧版多进程留足空间。

```sh
docker build --target world -t 3dbox-bench:world .
docker build -f tests/integration/sdk-client.Dockerfile --target benchmark \
  --build-arg TEST_WORLD_IMAGE=3dbox-bench:world -t 3dbox-bench:client .
docker run --rm --network=none --cpus=1.5 --memory=1500m --pids-limit=280 \
  --security-opt=no-new-privileges --cap-drop=ALL 3dbox-bench:client 8 80 5 mixed
```

被测范围仅为 World。吞吐和延迟包含本机 HTTP、客户端解析及调度开销。服务 CPU 时间取测量前后进程树用户态和内核态时间之差，除以完成请求数。RSS 汇总服务和子进程，约每 100 毫秒采样一次，并在测量前后额外采样。共享页可能重复计入，短峰值可能漏采。CPU 时间和 RSS 均不计客户端，容器的 CPU 和内存限额包含客户端。日志大小统计测量结束、服务关闭前所有 JSONL 分段的总字节数。
