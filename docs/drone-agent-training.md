# 无人机训练运行、Agent 与传感器

从 Console 打开 **场景编辑器 → 训练**。导航、可选飞行模型和传感器位于 **编辑课程 → 难度与计分 → 导航、飞行与传感器**，场景搭建的训练页提供相同选项。配置随课程版本、检查点、回放和 `.3dtraining` 保存。

## 从任务场景接入 Agent

1. 打开 **运行设置 → 任务场景 → 我的任务场景**，选中保存的训练场，再选一条 **训练路线**。
2. 展开 **Agent 接入 · 无人机训练**，点 **复制训练接入提示词**。这一步会将所选路线和场景配置提交给训练服务，创建一个手动时钟的独立练习。其他路线、模型文件和正在运行的工作台会话不会传给 Agent。
3. 整段发给可以访问本站的可信 HTTP Agent。提示词里的临时凭据允许读取此次训练的课程配置和报告，也能控制或结束这次练习。长期 MCP 令牌不参与。请勿把提示词放入公共日志或代码库。
4. 要让多个 Agent 在同一路线独立练习，点 **新增接入 → 复制训练接入提示词**。每份练习有单独的编号。点 **刷新进度** 查看状态、已通过器材数量和步数。切回同一场景版本和路线可以再次复制对应练习的接入信息。
5. 点对应练习的 **结束接入** 关闭会话，飞行尚未结束时需确认。刷新同一标签页后只保留练习编号，无法找回凭据。管理员可以回到原路线，使用运行管理权限结束指定练习。**移除记录** 仅清除本页的编号。闲置会话默认在 30 分钟后关闭，时长由 `BOX_TRAINING_TTL_MS` 控制。

练习使用 `/training/v1/sessions` 的 `manual` 时钟，`record` 为 `false`。Agent 可读取观察、发送控制指令并推进仿真，最后从 `/report` 取回结果。练习不写入训练历史。要自己操控，可使用原有的 **进入训练** 按钮。

## 绕障与全局可达性

勾选“启用绕障基准航线”，再点击“验证基准航线”。系统使用连续球体扫掠检查路线净空，在起飞点、器材前方、穿越出口和独立终点之间搜索三维绕障路径。蓝色虚线显示规划路线，紫色实线记录实际轨迹。器材仍按配置方向和顺序判定，最后还会运行实际控制器验证能否在时限内完成。

规划网格为 0.75 m，机体外增加 0.16 m 余量，整条路线最多展开 18,000 个节点。搜索受预算与分辨率限制，未找到路径不等于数学上证明不可达；界面会说明预算耗尽或受阻器材。很窄的通道可能需要调整布置，或改用手动训练。旧课程默认继续使用原路点控制器，原四个预设用时不变。

## 两种飞行模型

- `kinematic-3d-v1`：原有固定 20 Hz 的速度、加速度和偏航模型，保留原运行实现。
- `multirotor-dynamics-v1`：可选简化多旋翼动力学，每个 50 ms 步长包含 5 次 10 ms 积分；质量 1 kg、重力 9.80665 m/s²、线性阻力 0.18/s、推力时间常数 0.08 s、姿态响应频率 8/s、临界阻尼、最大倾角 0.6 rad、最大推力 20 N。输入仍为速度与偏航目标，内部控制器产生推力和倾斜响应，使用相同连续碰撞及穿环判定。

后一种模型包含惯性、重力和响应滞后，未模拟电机差异、桨叶气动、风场、电池或特定真实机型；它不等于原生 Rust 刚体后端或 PX4。模型与固定参数在报告的 `physics` 和 `dynamicsProfile` 中标明，不跨课程/内核分组合并成绩。

## RGB、深度与可复现感知

启用传感器后，可在训练侧栏“传感器观察”采集一次，或使用 SDK 的 `observe()`。渲染器 `collision-geometry-raycast-v1` 对训练边界、碰撞代理、悬杆和器材逐像素进行最近交点光线投射，生成带真实遮挡的 RGB 与光学 Z 深度；**不加载 Blender GLB 贴图、装饰物和围网网孔细节**。适合几何视觉训练，不应当作照片级摄像头数据。

默认分辨率 96×64、水平视场 80°、量程 50 m，相机在机体前方 0.3 m。课程 JSON 可设置 16–160 的宽高、30–120° 视场、相机安装位移与角度。相机随机体偏航与倾斜运动。返回字段：

| 字段 | 含义 |
|---|---|
| `truth` | 当前权威位置、速度、状态及六向净空，供调试与评测 |
| `perception` | 延迟后的位置、采集/到达步数、数据年龄及噪声定义 |
| `sensor.rgb` | `rgb8-base64`，按行排列的 RGB 字节 |
| `sensor.depth` | `float32-le-base64`，光轴方向米制距离，0 为无有效返回 |
| `sensor.groundTruth.visibleGates` | 实际可见器材像素数与像素包围框，供标注/评测 |
| `sensor.intrinsics / extrinsics` | 像素焦距、主点、世界相机位置及光学坐标轴 |
| `sensor.capturedTick / capturedSeconds` | 仿真采集时刻，包含倒计时步数 |
| `observationCost` | 请求数、实际渲染帧数、光线数、字节数和缓存命中数 |

采样间隔、延迟、丢帧概率和位置/深度/RGB 噪声均由固定种子及采集步数决定，与 HTTP 请求次序和墙钟时间无关。噪声为有界均匀分布；重复读取同一采样返回相同像素并命中缓存。丢帧时保留最近可交付帧，尚无有效帧时明确返回不可用。暂停时仿真采样时间也停止。

视觉策略应只使用 `perception` 和像素；`truth` 与可见器材标注用于调试/评测，不应误称为纯视觉输入。当前 owner 凭据也可读取回放真值，不构成防作弊隔离。服务器只保留训练轨迹和观察成本，不为每一步自动归档整套图像；需要数据集时由采集程序保存返回帧及标定。

## JS 与 Python SDK

管理员可创建已记录练习或发放已有会话的 owner 凭据。临时未记录练习可直接创建。操控凭据不能管理课程、历史或其他会话；管理用 operator token 只用于创建请求，不保留在客户端实例中。SDK 使用手动时钟并复用原请求 ID 重试网络失败。

```js
const {DroneClient}=require('@42tr/3dbox4agent-agent/drone');
const {client}=await DroneClient.create({
  baseUrl:'http://127.0.0.1:18787', presetId:'hall-basic-v1'
});
try {
  await client.reset();
  await client.start();
  await client.step(61); // 原预设的 3 秒倒计时后起飞
  await client.action({forward:0.5,up:0.1});
  await client.step(4);
  const observation=await client.observe();
  const report=await client.report();
} finally { await client.close(); }
```

```python
from box_agent import DroneClient

client, session = DroneClient.create(
    base_url='http://127.0.0.1:18787', presetId='hall-basic-v1')
try:
    client.reset()
    client.start()
    client.step(61)
    client.action(forward=0.5, up=0.1)
    client.step(4)
    observation = client.observe()
finally:
    client.close()
```

控制值范围为 -1 到 1，`slow` 为布尔值；每次 `step` 为 1–1000 步。控制输入失联约 0.4 秒后回零，Agent 通常每 1–8 步更新动作。`reset` 更新 episode 并返回 ready，不自动起飞。`command('pause' / 'resume' / 'baseline', ...)` 沿用既有状态机；新客户端接管已有会话时应从管理端恢复后取得新凭据，不能复用旧控制序号。没有真实网络连接或飞控副作用。

## 无界面批量评测

若要比较两版策略，使用同一课程、种子和预算各生成一份结果。用 [穿环对照命令](agent-comparison.md#无人机穿环) 生成按轮次配对的 JSON 与 Markdown 报告。缺少预算的旧结果需要先用当前版本重新评测。

创建配置文件，例如：

```json
{"baseUrl":"http://127.0.0.1:18787","courses":[{"presetId":"hall-basic-v1"}],"seeds":[1,2],"repeats":2,"policy":"baseline","observations":true,"stepTicks":4,"maxTicks":5000}
```

```sh
node scripts/evaluate-drone.js /path/to/config.json /path/to/results.json
```

也可将 `policy` 指向导出函数的 JS 文件，函数接收观察及 `{seed, repeat, course}` 并返回控制输入。`observations:true` 为预设或便携草稿添加固定种子的传感器配置；固定服务器版本需先导出为草稿才修改传感器种子。默认 `record:false`，不会把评测写入个人历史。

报告 `3dbox-drone-evaluation-v1` 包含课程/内核指纹、模型、种子、重复序号、完成率、完成用时、碰撞、漏环、逆向、到规划折线的轨迹 RMSE 及观察光线/字节成本。无可用规划路线时 RMSE 为 null，未完成时不进入完成用时均值。每次最多 32 门课程、32 个种子、10 次重复，组合总数上限 256；异常单独列为 error，不当作成功。基准策略明确标为 baseline，不代表学习型 Agent 效果。

## 进程隔离与运行管理

世界服务用同一个会话池管理普通 World 和无人机训练，默认共 16 个名额，由 `BOX_WORLD_WORKERS` 调整。每个会话有自己的状态和锁，共用有并发上限的计算线程。World 进程重启会中断所有活动会话，已持久化的训练可按检查点恢复。

**训练历史 → 运行管理** 可查看、暂停、继续或取消。取消会保存已有练习为“已取消”并释放进程；完成与取消记录仍可回放。未开始的空会话没有训练历史。运行管理按每页 20 条翻页，可选择已关闭索引并确认清理；使用中的进程不能清理，索引清理不删除训练历史、课程或模型。容量及完整备份恢复见 [数据维护](data-maintenance.md)。

统一运行索引保存在数据卷的 `world/training/managed-runs.sqlite3`，与既有训练历史分开；`GET /runtime/v1/runs` 同时列出普通 World 与训练运行。它提供统一进程运行生命周期，不把训练伪装成 Agent × 模型评测任务或改变旧任务验收协议。

| 管理 API | 含义 |
|---|---|
| `GET /runtime/v1/runs`、`GET /runtime/v1/runs/:id` | 只读运行元数据；列表支持 kind/limit/before，不返回操控凭据 |
| `POST /runtime/v1/runs/prune` | 按 id/updatedAt 批量清理已关闭索引；不删除训练记录 |
| `POST /runtime/v1/runs/:id/commands/pause` | 暂停训练并保存 |
| `POST /runtime/v1/runs/:id/commands/resume` | 继续暂停的训练 |
| `POST /runtime/v1/runs/:id/commands/cancel` | 取消并释放进程；普通 World 也支持取消 |

以上需要管理员凭据，命令体为 `{requestId}`，训练管理命令重试幂等。浏览器经登录代理 `/console-api/runtime/v1/...` 访问。崩溃后只能恢复最近成功的检查点；运行索引保留 crashed/suspended 状态，重启后不会自动起飞。

## PX4 接入前协议验证

`box_agent.px4_offboard` 提供纯协议状态机和 MAVLink2 速度报文编码，不打开串口/UDP、不切换飞行模式，也不解锁飞行器。已验证：

- 项目的 east-up-south 到 NED 为 `[-z, x, -y]`，以及逆转换。
- 多旋翼 `SET_POSITION_TARGET_LOCAL_NED` 速度与偏航率字段、帧类型、掩码、CRC，与独立 pymavlink 编解码结果一致。
- 连续高于 2 Hz 的 setpoint 流预热超过 1 秒后，且遥测已确认 Offboard 模式，才允许进入 active。
- 心跳、位置或 Offboard 模式失联、setpoint 流中断、人工接管后停止输出；旧动作过期后减速回零，限制速度、偏航率、加速度和高度方向的目标。

频率与模式前置条件依据 [PX4 v1.16 Offboard 文档](https://docs.px4.io/v1.16/en/flight_modes/offboard)；报文定义依据 [MAVLink common 消息集](https://mavlink.io/en/messages/common.html#SET_POSITION_TARGET_LOCAL_NED) 和[官方生成头文件](https://github.com/mavlink/c_library_v2/blob/master/common/mavlink_msg_set_position_target_local_ned.h)。断流后飞行器的实际动作由其 PX4 failsafe 配置决定，本模块不替代该配置。

这完成接入前协议测试，**尚未连接 PX4 SITL、HIL 或真实飞控**。实机接入仍需要另外验证时钟、遥测链路、具体飞控版本、机体参数、failsafe 配置和现场接管流程，不在当前清单的协议测试验收范围内。

## 验收

```sh
npm run test:drone-training
npm run test:drone-complete:ui
PYTHONPATH=sdk/python python3 tests/drone_px4_test.py
# 可选：安装 pymavlink 后再进行实时独立编解码交叉检查
PYTHONPATH=sdk/python:/path/to/pymavlink-deps python3 tests/drone_px4_test.py
```

先在自建场景加入挡住直线路线的墙，开启绕障并验证基准；分别试飞两种模型，确认倾斜响应和固定模型记录。启用 RGB/深度并调节种子/延迟，重复同一种子检查观察一致性。重绑定前进键并刷新，确认仍生效；手机同时按前进与上升，松手或切后台后应停止输入。运行管理取消另一条训练，应释放进程并保留记录。故障、端点、SDK 与批评测验收由对应测试覆盖。
