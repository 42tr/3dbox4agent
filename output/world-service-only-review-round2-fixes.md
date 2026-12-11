# 服务端单模式：第二轮审查阻塞修复

## 本轮范围

继续已有工作区，仅处理最近一次审查（公开消息 #1025）中的两项阻塞问题；未重新实施整体改造，未回滚其他已有修改，未提交或部署。

### 1. 回放中断开污染在线恢复元数据（P2）

- 修改 `packages/console/src/app.html` 的 `rememberServerSession()`：展示导入回放时从 `parkedLive` 读取在线世界的 `currentScene/currentCustom`，不再将回放场景与在线 ID、凭据组合保存。
- 无导入回放时沿用当前在线场景；自定义场景仍保留完整场景定义。
- 扩展 `tests/world-service-only-ui.test.js`：在线 A → 导入场景 ID、名称不同的 B 回放 → 直接断开 → 恢复 A。
- 浏览器实际断言：断开时缓存的会话 ID、场景归属正确；断开不发送 create/pause/delete；恢复后的 ID、完整场景、配置及导出记录上下文与 A 一致。
- **结果：通过。** 原有首次启动、观察凭据导入、回放返回同步故障、权限终态及结束会话流程也随该浏览器测试通过。

### 2. 默认套件中的远程访问测试依赖旧启动代码（P2）

- 更新 `tests/remote-access-ui.test.js` 的启动片段定位，使用当前 `reset();const catalogReplayHash=` 结构。
- 夹具执行真实 `checkWorldHealth()`，显式提供其依赖；初始状态改为未连接，避免健康检查被已有会话短路。
- 保留并适配 HTTPS、HTTP 公网 IP、回环地址、同源 `/control`、Bearer 鉴权和 World WebSocket 地址断言。
- 服务不可用时明确断言错误状态、无写请求及不自动恢复；file 协议下断言不发请求并说明 HTTP/HTTPS 要求。
- 显式回放交接仍验证同源目标和 nonce，并新增禁止自动恢复覆盖回放的断言。
- `tests/default.suite` 中该测试及核心浏览器测试仍保留，未移出套件或删掉原行为覆盖。
- **结果：测试独立通过。**

## 本轮执行的验证

以下命令均正常退出（exit code 0）：

| 命令 | 结果 |
| --- | --- |
| `npm run build` | 通过 |
| `node tests/world-service-only-ui.test.js` | 通过，包含新增跨场景断开恢复用例 |
| `npm run typecheck:ui` | 通过 |
| `node tests/remote-access-ui.test.js` | 独立通过，后续组合回归再次通过 |
| `node tests/world-settings.test.js` | 通过 |
| `node --test tests/scene-trial-service.test.js tests/browser-experiment-boundary.test.js` | 6 项通过，0 失败 |
| `node tests/replay-navigation.test.js` | 通过 |
| `git diff --check` | 通过 |

浏览器日志含测试主动注入的 401/403/404/503，以及本地 HTTP 夹具未代理 WebSocket 时的握手失败；该夹具通过轮询完成状态同步，不能据此宣称生产 WebSocket 链路已经验证。

## 交付边界与未验证部分

- 本轮改动文件：`packages/console/src/app.html`、`tests/world-service-only-ui.test.js`、`tests/remote-access-ui.test.js` 和本文档。其他源码、部署及既有报告改动保持原状。
- 未运行完整默认套件；前序报告中的原生物理和 Python grpc 环境缺口本轮未重新评估，不声明全套通过。
- 未验证生产网关、真实断网和跨浏览器；本轮是开发修复与验证，不代替独立复审。
- 两项阻塞修复已完成，可交审查 Agent 复核。
