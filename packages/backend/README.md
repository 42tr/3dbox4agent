# threebox-backend

从仓库根目录构建。只运行 API 时可直接用 Cargo。使用 Console 时先按[本机运行指南](../../docs/rust-backend.md#构建和运行)构建前端，或使用已包含静态文件的[单容器镜像](../../docs/docker-standalone.md)。

```sh
cargo build --locked --release --manifest-path packages/backend/Cargo.toml
./packages/backend/target/release/threebox-backend --help
./packages/backend/target/release/threebox-backend world
```

## 代码入口

| 要修改的功能 | 主要文件 |
| --- | --- |
| 服务子命令、端口预留、凭据、健康检查和退出 | [main.rs](src/main.rs)、[standalone.rs](src/standalone.rs) |
| HTTP、来源检查、编码、阻塞任务和日志同步的并发控制 | [common.rs](src/common.rs) |
| 会话生命周期、请求排队、创建去重 | [world/mod.rs](src/world/mod.rs)、[creations.rs](src/world/creations.rs) |
| 会话命令、角色、当前版本的响应缓存和历史 | [session.rs](src/world/session.rs)、[stream.rs](src/world/stream.rs) |
| 仿真、物理与命令提交 | [simulation.rs](../world/native/physics/src/simulation.rs)、[simulation_commands.rs](../world/native/physics/src/simulation_commands.rs) |
| 日志、分支、回放与实验目录 | [journal.rs](src/world/journal.rs)、[replay.rs](src/world/replay.rs)、[catalog.rs](src/world/catalog.rs) |
| 无人机训练、检查点、感知与评分 | [world/training](src/world/training) |
| 场景工程、版本发布、GLB 和工程包 | [scene](src/scene) |
| 浏览器登录、同源转发和内置演示 | [console](src/console) |
| 托管实验领取、续租和策略执行 | [runner](src/runner) |
| HTTP、MCP、任务状态、归档和排行榜 | [Control](../control-server/src) |
| gRPC 网关与 Protobuf 定义 | [grpc](src/grpc)、[proto](../control/proto) |

## 修改与验证

- World 的全局注册表只用于查找和登记。执行仿真时先排到对应会话，再申请共享计算名额。等待磁盘同步时可以临时让出计算名额，同一会话的提交仍须串行。请求断开后，已开始的阻塞任务仍持有名额，直到操作结束。
- 更新观察内容时同时检查 HTTP 和订阅路径。缓存只复用同一版本和角色的内容。命中缓存的请求也要检查当前权限。涉及持久化的变更应测试写入失败和旧文件读取。
- [build.rs](build.rs) 生成服务协议和运行时版本信息。新增影响仿真或训练结果的源文件时，检查对应的摘要输入。修改浏览器内置场景后，使用 `node scripts/sync-backend-catalog.js --write` 同步场景，并在不带参数时校验。
- 发布程序通过 `box-physics` 的 `native` 特性直接链接 Rust 库。兼容性测试还会编译 Node 扩展，并用[旧版服务](../../tests/reference/README.md)比较协议。生产镜像的运行层只需后端程序、静态资源和系统库。

运行 [Rust 和接口测试](../../docs/rust-backend.md#验证) 后，可按[性能对照与升级验证](../../docs/benchmarks/README.md)检查状态一致性、并发吞吐、内存上限和已有数据。
