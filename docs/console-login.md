# Console 账号与浏览器会话

Console 提供单管理员账号登录。Agent 任务与 Runner 实验共用登录态。打开只有运行 ID 的 `/#run=<runId>` 时，未登录的访客会跳转到登录页，登录后自动返回同一运行。

**Agent 接入的只读观察链接无需登录。** 一次性邀请、续接和普通 MCP 任务返回的 `/#run=<runId>&watch=<只读凭证>` 可以直接查看本轮的三维画面、执行记录和归档回放。持有完整链接的人都能查看，包括自建场景的仿真数据。链接随运行记录保留，退出管理员账号或临时邀请过期不会使它失效。请只发给需要查看的人。

浏览器只向 `/control/runs/v1/watch/{runId}` 及其 `/observer`、`/events/stream`、`/report` 子路径发送只读凭证，使用 GET 和 Authorization 请求头。凭证保留在 URL 片段中，不写入登录回跳参数。只读凭证不能列出其他运行、操作设备或控制任务。私有评测、排行榜批次和运输对照实验仍使用管理员入口。

## 部署配置

在部署 `.env` 中配置以下字段，文件权限设为 `0600`，不要提交到仓库：

```dotenv
BOX_CONSOLE_USERNAME=admin
BOX_CONSOLE_PASSWORD_HASH=scrypt:<salt>:<hash>
BOX_RUNNER_OPERATOR_TOKEN=<与 Control 相同的管理令牌>
BOX_CONSOLE_URL=https://3dbox.example.com
BOX_ALLOWED_HOSTS=3dbox.example.com
```

从仓库根目录执行以下命令。在 Bash 或 Zsh 的 `read` 处输入至少 12 位密码，按回车确认。将输出的 scrypt 哈希保存到 `.env`。已有镜像时也可直接使用[容器内的命令](docker-standalone.md#配置登录)。

```sh
cargo build --release --locked --manifest-path packages/backend/Cargo.toml
read -rs password
printf '%s' "$password" | ./packages/backend/target/release/threebox-backend hash-password
unset password
```

重新创建 Console 容器以应用环境变量：`docker compose up -d --build console`。Compose 会把会话目录挂载到 `console-data` 卷；本地启动默认使用 `.3dbox/console`，可通过 `BOX_CONSOLE_DATA_DIR` 修改。首次创建持久目录时运行用户需要写权限，容器镜像默认以 UID 1000 运行。

## 会话行为

- 登录有效期 7 天，刷新、新标签页和服务重启可复用会话。
- Cookie 使用 `HttpOnly`、`SameSite=Lax`；`BOX_CONSOLE_URL` 为 HTTPS 时同时设置 `Secure`。生产环境应配置实际 HTTPS 地址。
- 服务器只保存会话令牌的 SHA-256 摘要。退出登录即撤销该会话并关闭对应的管理事件流。其他管理标签页会跳回登录页，使用完整观察链接打开的页面可以继续观看。
- 修改账号、密码哈希或管理令牌后重建 Console，会使旧会话失效。当前为单实例、单管理员部署，不提供注册或多用户权限分配。
- 登录与浏览器管理写请求校验同源 Origin 和 JSON 内容类型。每个直连来源五分钟最多尝试登录 10 次；反向代理后的请求共享来源限额。
- 登录返回地址仅允许 Console 根页面及其查询、片段，不允许跳转外站。

浏览器使用 `/console-api/runs/v1/...` 与 `/console-api/runners/v1/...`。Console 在校验会话后向 Control 注入服务器端管理凭据。浏览器不接收管理令牌，也不把它存入 localStorage、URL 或 Cookie。

外部 MCP 与 Runner 客户端继续走原 `/control/...` 接口并携带各自 Bearer 凭据，浏览器 Cookie 不会提升这些接口的权限。普通 World 预览和原有会话接口不属于本次管理登录范围；公网部署仍应按部署指南限制 World 接口。

## 验证

```sh
node packages/console/tests/console-auth.test.js
npm run typecheck --workspace @42tr/3dbox4agent-console
npm run build
# 需要已构建的 Control、World 原生模块、Playwright 和 Chromium
node tests/integration/task-runs-browser.test.cjs
```

浏览器测试覆盖免登录观察、无效链接、仅带运行 ID 时的登录跳转、错误密码、登录后返回、刷新与新标签复用、实时观察、事件流、归档回放、退出撤销和外站返回地址拦截。
