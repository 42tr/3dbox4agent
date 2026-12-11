# 服务端单模式：审查阻塞项修复与验证

## 本次范围

仅接续修复审查报告 #1023 的四项阻塞问题；保留此前单模式实现及工作区其他变更。未提交、部署或执行独立复审。

本轮修改源码：

- `packages/console/src/app.html`
- `packages/console/src/world-settings.ts`
- `packages/console/src/world-setting-controls.tsx`
- `packages/console/src/scene-editor/world-trial.ts`

本轮补充／更新测试：

- `tests/world-service-only-ui.test.js`
- `tests/scene-trial-service.test.js`
- `tests/world-settings.test.js`

## 逐项结果

### 1. 空工作台的观察与日志入口（P1）

空状态渲染调用观察控件刷新，并根据日志能力、导入凭据和忙碌状态刷新日志导入、读取、分页、回放和分支入口，不再依赖已有世界帧。

验证通过：支持相关能力的服务上，首次空状态和断开后的观察／日志导入按钮可用，真实文件选择处理器可触发；断开后导入日志凭据会启用读取入口，导入真实观察凭据可以加入观察；加入及退出观察只产生 GET 请求，不产生 pause、delete 或其他写请求。

### 2. 设置重开绕过回放隔离（P1）

`settingsBlock()` 禁止 imported 上下文的 restart，但仍允许编辑下次运行草稿。表单的发送路径与提交按钮显式应用 restart 守卫并显示原因；`connectRemote()` 入口也拒绝导入回放期间创建，防止绕过设置控制器直接替换在线会话。

验证通过：真实场景设置面板中“应用并重新开始”禁用；控制器返回 `imported_replay`，直接连接调用返回 false；拒绝路径无 create、pause、delete 或其他写请求。旧单元测试中“回放允许重开”的预期已同步为禁止，历史／终态重开等其他规则保持原验收。

### 3. 返回在线世界首次同步失败（P2）

捕获首次同步异常，复用现有错误分类；在 finally 中按会话 ID 和 epoch 检查，仅对仍有效且非终态的在线会话启动轮询／状态流。临时网络错误不会丢失重连链路，权限失效或会话结束不会启动重试。

验证通过：返回在线时注入一次 503，函数不抛出未处理拒绝，随后轮询自动同步、清除 stale 状态；分别注入 401、403、404，进入 `access_denied`／`session_closed` 对应终态并拒绝写操作。浏览器 pageerror 列表为空。

### 4. 迟到试运行创建的清理归属（P2）

`end()` 在登记补偿后立即释放活动 owned 归属。即使 DELETE 失败，会话也留在可见、可重试的独立补偿队列中，不会因组件已经卸载而永久跳过。

验证通过：创建响应被挂起 → 编辑器失活／dispose → 未知创建补偿离线失败 → 迟到响应到达 → DELETE 离线失败 → 服务恢复 → retry 清理原会话；确认 GET 返回 404，清理数归零，未重复创建世界。

## 实际执行的验证

通过：

- `npm run build`
- `npm run typecheck --workspace=@42tr/3dbox4agent-console`
- `node tests/world-service-only-ui.test.js`（包含上述新增浏览器失败注入和真实凭据导入）
- `node tests/world-settings.test.js`
- `node --test tests/scene-trial-service.test.js tests/browser-experiment-boundary.test.js`（共 6 项通过）
- `node tests/replay-navigation.test.js`
- `node tests/observer.test.js`
- `git diff --check`

另行发现的既有测试兼容性缺口：

- `node tests/remote-access-ui.test.js` 失败于 `assert(start>=0)`。该测试仍提取旧的 `reset();restoreWorldSessionAfterReload();const catalogReplayHash=` 启动语句，当前单模式启动已不包含此片段，尚未执行到行为断言。本轮未改动此测试；不宣称全部回归通过。

浏览器测试代理未实现 WebSocket 升级，因此控制台有 `/stream` 握手 404；本测试验证的是轮询恢复路径，不冒充真实 WebSocket 网关验收。503／401／403／404 中部分日志为主动故障注入，未出现浏览器未处理异常。

## 未验证与下一步

- 未重跑完整默认套件，不能消除前序报告中的原生物理模块和 Python grpc 依赖缺口。
- 未验证生产网关、真实断网、真实 WebSocket 恢复及跨浏览器表现。
- 本报告是开发侧验证，不替代独立复审；建议复审上述四处修复和新增失败时序测试。
