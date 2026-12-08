# 穿环训练

Console 主导航 → **穿环训练**。这是参考图场馆的训练运行入口；无需先把 GLB 导入场景搭建。

## 自行验收

1. 打开入口，确认出现三面围网、钢屋架、5 个圆环和 8 个方框。默认选择“三环入门”，金色器材是下一环。
2. 点击 **观看基准飞行**。3 秒倒计时后自动起飞，依次通过前 3 个圆环，应显示完成 `3 / 3`，碰撞和漏环均为 `0`，训练用时 **22.50 秒**。五环预设为 **33.00 秒**。计时来自服务端固定步长，不受页面帧率影响。
3. 点击 **再练一次 → 开始手动训练**，起飞后点击 **启用键盘操控**。`W/S` 前后、`A/D` 左右、`R/F` 升降、`Q/E` 偏航；`Shift` 为四分之一速度，空格立即悬停。方向相对机头。松键减速，切换窗口后需要重新启用操控。
4. 开启 **显示机体碰撞球**。当前半径固定为 `0.25 m`；向围网、地面或器材边缘飞行应停止并计碰撞，圆环和方框中心可通过。训练区入口设有虚拟边界，不能飞出场馆。
5. 暂停后等待数秒，确认计时和位置不变；继续后重新启用操控。重置应清空成绩并回到起飞点，旧轮次输入不能影响新轮次。
6. 切换第一人称、跟随、俯视和场景总览。后两种视角自动隐藏屋顶以查看路线；隐藏屋顶只影响显示，屋架碰撞仍存在。
7. 通关后 **回看本次训练**，拖动进度或选择穿环事件；也可 **导出记录**，重新进入后 **打开回放**。回放时不能操纵无人机。记录为本地文件，未经过服务器签名，不能作为排行榜成绩。

手机目前支持查看、基准演示和回放；手动操控需要物理键盘。关闭训练会删除本次服务端会话，请先导出想保留的记录。当前没有历史列表或刷新恢复。

## 运行边界

- 场馆外观源于用户参考图，尺寸估算约 `36 × 60 × 15 m`。坐标为 `[东, 高度, 南]`，单位米；Blender 坐标转换为 `[x + 50, z, 50 - y]`。
- 固定步长 `0.05 s`，最大速度 `4 m/s`，最大加速度 `6 m/s²`，偏航速度 `1.8 rad/s`，180 秒时限。倒计时结束后在已验证无遮挡的起飞通道升至 `2.5 m`；目前起飞是位置切换，不模拟旋翼动力学。
- 所有 13 个器材均保留空洞并参与碰撞。三环/五环预设只对选定圆环计分；方框完整路线和可视化课程编辑留在下一阶段。
- 机体用球体近似，结构使用从 Blender 提取的 OBB，围网按封闭平面处理，不逐根模拟网丝。装饰板缝与屋面细肋不单独碰撞。
- OBB 对球体使用扩张盒，角部可能提前接触；圆环使用 64 段胶囊近似，轴向厚度略保守。判定采用连续扫掠，不用离散帧采样。接触时停止速度，不模拟弹性、滑动或坠毁。
- 服务端根据轨迹判断穿越，机体需完全通过。倒飞、未按顺序穿越、在开口外跨越平面均不会推进课程；已通过的环不重复计分。
- 此配置为 `kinematic-3d-v1`，与旧二维任务运行配置独立。不会自动把导入的任意 GLB 变成训练场，也不借用旧回放格式或宣称支持原生刚体后端。
- 训练会话暂存在 World 主进程内，最多 8 个，30 分钟无请求过期；本轮记录最多 6000 帧、2000 个事件。重置开启新轮次；关闭页面、过期或重启后请使用已导出的记录回看。

## 数据与 HTTP 接口

配置格式 `3dbox-drone-course-v1` 包含稳定器材 ID、中心和法向、圆形/方形净空、结构代理、顺序、起飞点和机体参数。记录格式 `3dbox-drone-training-report-v1` 包含完整配置、配置 SHA-256、引擎源码指纹、逐帧位置/偏航/速度、输入、结果和事件，不含会话凭据。打开记录时校验长度、数值和受支持的场馆配置。

全部路径位于现有 World `/training/v1`；Console 经现有代理访问。创建后保存返回的 `token`，后续使用 `Authorization: Bearer <token>`，不放入 URL。

| 请求 | 用途 |
| --- | --- |
| `GET /training/v1/presets` | 列出课程与运行后端 |
| `POST /training/v1/sessions` | `{presetId, creationKey, clock?}` 创建；clock 默认 `realtime`，可选 `manual` |
| `GET /training/v1/sessions/:id` | 当前状态、成绩和最近事件 |
| `POST /training/v1/sessions/:id/commands` | `{requestId, episode, type, ...}`，type 为 start/pause/resume/reset/hover/baseline/control |
| `POST /training/v1/sessions/:id/steps` | 仅 manual 时钟，`{requestId, episode, count}`，每次 1–1000 步 |
| `GET /training/v1/sessions/:id/observations` | 状态、下一环和相同碰撞几何的六向距离，量程 50 m |
| `GET /training/v1/sessions/:id/report` | 导出本轮记录 |
| `DELETE /training/v1/sessions/:id` | 删除会话 |

`creationKey` 为 32–64 字符安全随机值；`requestId` 为 16–64 字符随机值。相同键与相同请求重试不重复执行；改变内容返回冲突。重置增加 `episode`，旧轮次请求被拒绝。控制请求附带递增 `sequence` 和 `input: {forward, right, up, yaw, slow}`，前四项为 `[-1,1]`，slow 为布尔值；过期输入按零控制减速悬停。

## 构建和测试

```sh
npm run test:drone-training
npm run test:drone-training:ui
```

无需安装 Blender 即可构建项目。更新场馆模型时先按 [场馆生成文档](drone-training-hall.md) 生成资产，再执行：

```sh
blender -b .3dbox/asset-packs/drone-training-hall/drone-training-hall.blend \
  --python scripts/build-drone-course-preset.py -- packages/world/src/drone-training/hall.json
cp .3dbox/asset-packs/drone-training-hall/drone-training-hall.glb packages/console/assets/drone-training/hall.glb
```

提交前同时更新模型与碰撞配置、验证来源指纹和稳定 ID，并在物理或路线变化时升级相应版本。后续开发见 [TODO](drone-training-todo.md)。
