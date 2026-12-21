# 现代工业园区领域层

`packages/world/src/industrial-park-domain.js` 为标准园区和双工单争用场景提供对象目录、任务模板和命令入口。每个场景的初始目录描述设备、物资和工单之间的关系，运行时的备件归属和验收结果见 World 快照。

## 对象目录

```js
const {createCatalog} = require('@42tr/3dbox4agent-world/industrial-park-domain');
const catalog = createCatalog();
```

目录包含 `scene`、`zone`、`building`、`warehouse`、`production_line`、`equipment`、`device`、`vehicle`、`material`、`utility`、`sensor`、`alarm`、`task` 等对象类型。每个对象都返回 `id`、`type`、`subtype`、位置、状态、能力和 `operations`。操作名称由 `operationCatalog` 统一声明。

World 服务提供只读发现接口：

```text
GET /industrial-park/catalog?sceneId=industrial-park-v2
GET /industrial-park/tasks?sceneId=industrial-park-v2
```

## 命令与幂等

```js
const domain = createIndustrialParkDomain();
domain.execute('equipment-main', 'diagnose', {result: 'bearing_wear'}, {
  actorId: 'robot-1',
  requestId: 'diagnose-001',
});
```

也可以取得对象句柄，直接调用目录中声明的方法：

```js
domain.object('equipment-main').diagnose({result: 'bearing_wear'});
```

命令只接受对象声明的操作。`requestId` 可用于安全重试；同一个 ID 和不同参数会返回冲突。每次成功命令都会生成事件，可通过 `subscribe()` 订阅，也会保存在 `snapshot().events` 中。

## 任务生命周期

```js
const task = domain.createTask('maintenance', {
  id: 'maintenance-001',
  targetObjectId: 'equipment-main',
});
domain.assignTask(task.id, 'robot-1');
domain.startTask(task.id);
for (let i = 0; i < 4; i++) domain.advanceTask(task.id);
```

任务状态为 `pending`、`assigned`、`active`、`paused`、`completed`、`failed` 或 `cancelled`。任务分配会检查所选对象的能力；任务启动会检查依赖是否已经完成。当前工业园区场景的五步链 `inspect → confirm → deliver → repair → verify` 会作为 `taskTemplates.scene` 返回，通用的入库、生产、物流、维修、质量、能源和应急模板位于 `taskTemplates.generic`。

新建园区运行中，无人机的巡检、异常确认和维修后复核分别要求 `inspect`、`confirm` 和 `verify`。运输车用 `deliver` 完成取件和交付，维修机器人用 `repair` 完成现场维修。历史回放保留录制时的能力配置。

## 主设备维修工单

每次园区标准运行有一张 `order-maintenance-001` 工单，关联维修场主设备 `equipment-main` 和批次 `batch-maintenance-parts-001` 中的一件 `spare_part`。备件转运和安装共用这件物资。运输车中途退出时，工单会留下掉件、接手车辆重新装载和最终交接的记录。重试同一安装请求只消耗一件。

工单随当前快照更新。机器人自检通过后进入 `awaiting_verification`。待无人机独立复核、设备恢复运行，且已有交接、一次安装和通过自检的记录后，工单进入 `accepted`。自动维修把安装和自检记录在同一步，分步维修为两道工序分别保留请求 ID，换机器人也能接续。

在 Console 的全局视图中，打开 **记录视图 → 任务链 → 主设备维修工单** 可查看当前快照已发生的工序。查看完整归档时，先把回放时间轴拖到末尾，再点击工序旁的时间，即可回到该设备完成工序的快照。此前缺少自动维修自检记录的旧回放会显示“验收证据不完整”。

World 全局快照通过 `maintenanceOrder` 提供工单。MCP 运行收尾后，`box_get_run` 和回放归档通过 `maintenance_order` 提供结果。完整场景目标 `scene_completed` 要求工单已验收。若只指定完成维修任务，运行目标可先完成，工单仍显示待独立复核。

## 双工单争用

在 Console 的场景设置中选择 **园区双工单争用**，重新开始，再打开 **记录视图 → 任务链**。场景 `industrial-park-contention-v1` 配有一辆运输车、两个维修点和一件通用备件。巡检确认后，两张工单同时可以派车。主设备配送优先级为 10，辅助设备为 2。规则调度先派优先级高的工单，外部指挥可以自行选择。

| 工单 | 设备 | 配送、维修、独立复核任务 |
| --- | --- | --- |
| `order-maintenance-001` | `equipment-main` 主设备 | `deliver`、`repair`、`verify` |
| `order-maintenance-002` | `equipment-aux` 辅助设备 | `deliver-aux`、`repair-aux`、`verify-aux` |

种子 42、运动学、规则调度下，两单于 T+37 就绪。运输车在 T+38 接下主设备工单，T+91 交接，机器人在 T+114 安装并自检，无人机在 T+120 复核通过。此时另一单仍在等待备件，首派等待为 83 步。首派等待从确认完成算到第一次派车，尚未派车时算到当前快照。可分配数量会在配送预留时减少，已消耗数量在安装时增加。若运输中撤单，掉落的备件可被另一单重新领取。常规设备扫描采集主工位状态，单独修好辅助设备后，主工位仍报告异常。

World 全局快照提供 `maintenanceContention`，MCP 收尾结果和回放归档提供 `maintenance_contention`。每单分别记录优先级、首派等待、阻塞资源、设备状态和验收证据。最后一件备件用尽后，仍有一张未完成工单，完整场景目标会以 `spare_part_exhausted` 结束。要评测主设备能否恢复，创建 `all_tasks_done` 目标并指定 `task_ids: ["verify"]`。

离线运行下面的命令可获取规则调度的完整 JSON 结果。对象和任务目录也接受这个场景的 `sceneId`。

```sh
node scripts/run-scene.js packages/world/scenes/industrial-park-contention-v1.json 42
```

### 缺件后补货续跑

双工单因缺件结束后，可从该版本创建一个补货分支。分支从原时刻开始，仓库收到一件新批次 `batch-maintenance-parts-002` 的备件。原工单保留验收证据，待料工单沿用原就绪时间，仍需派车、交接、安装、自检和独立复核。先修辅助设备时，同一规则适用于等待中的主设备。

通过 **实验 → Runner 实验** 运行双工单时，可在缺件记录上点击 **补货续跑**。新运行沿用原来的 Runner、种子、物理模式和设备执行方式。分别打开两份回放，可以核对第一次验收的证据、第二次配送的备件批次，以及补货后两单各消耗的一件备件。详见 [Runner 运行说明](runner-protocol.md#园区设备工单)。

离线对照可在原命令末尾加上 `--restock`。

```sh
node scripts/run-scene.js packages/world/scenes/industrial-park-contention-v1.json 42 --restock
```

在种子 42 的规则调度下，T+120 补货，T+121 辅助设备首次派车，距就绪 84 步。T+208 交接，T+231 安装并自检，T+243 独立复核通过。最终两单各消耗一件。输出中的 `maintenance_contention.replenishment.stockoutSeq` 指向原缺件事件，两张工单的 `batchId` 分别对应各自使用的批次。

服务端需要在创建原会话前启用 `BOX_EVENT_JOURNAL_DIR` 和 `BOX_REPLAY_JOURNAL=1`。在 Console **本机事件日志** 下载原会话凭据，断开当前查看后导入凭据（断开不会结束原世界）。读取事件日志后，在缺件结束的版本选择 **缺件后补入 1 件备件**，点击 **从日志创建分支**，再开始运行。原会话保留缺件时的结果，分支拥有独立的访问凭据。

通过 API 可用源日志管理员令牌调用 `POST /event-journals/{sessionId}/fork`，提交源日志版本号和干预类型，例如 `{"revision":120,"intervention":"restock_maintenance_kit"}`。版本号以日志为准。成功时返回新会话的第 0 版快照，状态为暂停。尚未缺件、工单均已完成或失败原因不同的版本会返回 `409 maintenance_stockout_required`。

## 在会话中执行设备工单

标准园区和双工单场景均支持设备对象的 `execute` 命令。创建 World 会话时可选择 `agent` 或 `primitive` 执行模式。先完成巡检、确认并派工，实际接单的运输车、维修机器人或无人机即可执行对应阶段。对象目录中的 `sessionCommands` 列出每台设备的三个阶段及其 World 任务 ID。

| 阶段 | 执行者 | 完成条件 |
| --- | --- | --- |
| `deliver` | 运输车 | 从仓库或掉件处取件并交到该设备的维修点 |
| `repair` | 维修机器人 | 到场安装一件备件并完成自检 |
| `verify` | 无人机 | 到场独立复核，由工单核对完整验收证据 |

`agent` 模式每条命令执行一个完整阶段。`primitive` 模式下，设备可从 `client.equipment_commands()["assignments"]` 读取当前派工、作业点和工序。`waypoint` 表示备件或工位的位置。地面配送和维修设备尚未到场时，`approachPoint` 给出作业范围内可直接传给 `move` 的停靠坐标。到场后重新查询，按 `available` 中的 `workOperation` 提交一道工序。运输车装货后，作业点随之更新为交接点。

| 服务版本 | 配送工序 | 维修工序 | 复核工序 |
| --- | --- | --- | --- |
| 当前 Rust 服务及原 JavaScript 模式 | `dock_pickup` → `load` → `dock_delivery` → `unload` → `handoff` | `diagnose` → `remove` → `install` → `self_test` | `verify` |
| 旧版 Node 服务的 Rust 扩展 | `load` → `handoff` | `repair`（含安装与自检） | `verify` |

使用设备凭据创建 Python `AgentClient` 后，读取可执行命令，沿用当前分配编号提交。每个新意图生成一个请求 ID，网络重试时复用原 ID 和全部参数。

```python
from uuid import uuid4

view = client.equipment_commands()
if view["available"]:
    cmd = view["available"][0]
    receipt = client.execute_equipment(
        uuid4().hex,
        cmd["objectId"], cmd["stage"], cmd["assignmentId"],
        view["tick"] + 1, view["tick"] + 10,
        work_operation=cmd.get("workOperation"),
    )
    print(receipt["command"]["status"])
elif view["assignments"]:
    job = view["assignments"][0]
    if job["readiness"] == "out_of_reach":
        x, y = job.get("approachPoint") or job["waypoint"]
        client.move_to(uuid4().hex, x, y, view["tick"] + 1, view["tick"] + 10)
```

提交后为 `pending`。在目标步激活动作后为 `accepted`，设备实际完成作业后才变为 `completed`。在会话继续推进后，可再次调用 `client.equipment_commands()` 读取自己的回执。撤回任务会取消对应命令，重新分配后需使用新分配编号和新请求 ID。同一设备用原参数重试原请求可查询最新结果，包括结束后和从日志恢复的分支。

HTTP 入口为 `GET` 和 `POST /sessions/{sessionId}/agents/{agentId}/equipment-commands`。设备可访问自己的入口，管理员可按设备访问。查询返回 `tick`、`executionMode`、`assignments`、`available` 和 `commands`。`primitive` 模式要求在 `params.workOperation` 中传入观察到的工序。例如下面的请求要求无人机在 T+125 开始独立复核，分配编号和时间窗口应取自当前会话。

```json
{
  "objectId": "equipment-main", "operation": "execute", "params": {"stage": "verify", "workOperation": "verify"},
  "requestId": "verify-main-1", "assignmentId": 22, "targetTick": 125, "expiresTick": 134
}
```

Console 的 **记录视图 → 任务链 → 维修工单 → 设备命令** 随当前快照显示各请求的工序、执行者、状态和更新时间。World 归档在工单的 `commands` 字段保留回执。执行期间产生的验收证据附有对应的 `requestId`，可用于核对安装与自检由哪台机器人完成。直接在进程内操作 World 时可通过 `bindSessionWorld(world).execute(objectId, 'execute', params, context)` 使用相同的执行逻辑，`context` 含 `actorId`、`requestId`、`assignmentId`、`targetTick` 和 `expiresTick`。

MCP 通过 `box_observe` 的 `equipment` 视图读取当前派工，并由 `box_execute_equipment` 提交命令。参数和重试行为见 [MCP Agent 接入说明](mcp-agent-guide.md#向-agent-提交任务)。

### 中断后接班

协调器重新派工后，接班设备查询自己的工单即可取得新 `assignmentId`。若日志记录了上一轮派工的中断，`assignments[].handover` 会给出 `previousAssignmentId`、`interruptedTick` 和 `reason`。原因包括撤回（`task_revoked`）、设备故障（`device_fault`）、低电量退出（`low_energy_replan`）和电量耗尽（`energy_depleted`）。同一步内连续换班时，以事件顺序确定最近一次中断。

| 当前派工的 `readiness` | 设备应做什么 |
| --- | --- |
| `out_of_reach` | 地面配送和维修设备按 `approachPoint` 提交移动，无人机按复核点移动。 |
| `busy` | 等待正在排队或执行的动作推进，再查询工单。 |
| `ready` | 从 `available` 取出命令，使用当前派工编号提交。 |
| `blocked` | 查看工序的 `reason`（若有），等作业条件恢复后重新查询。 |

例如，运输车中途故障时，接班车的取件点是备件实际落下的位置。执行细分工序的机器人若在安装后被撤回，接班机器人会看到 `self_test`，到场即可自检。上一台设备仍可查自己的命令回执，新的派工信息只出现在接班设备的查询中。

启动本机 World 服务后，在仓库根目录运行下面的多进程示例，可让 Python Agent 自动完成一次故障接班。

```sh
python3 sdk/python/multi_agent_demo.py --url http://127.0.0.1:8787 \
  --scene industrial-park-v2 --equipment-commands --fault transport --archive > park-run.json
```

协调器在载货车辆故障后重新派车。接班车根据自己的工单取回并交接备件，随后维修机器人安装、自检，无人机复核。打开 `park-run.json` 的 `maintenance_order.evidence`，可按顺序看到两次 `loaded` 之间的 `dropped`，并对照两次取件的 `agentId`。安装、自检和复核的 `requestId` 可在同一工单的 `commands` 中查到。

同一实验也可从 Console 的 **实验 → Runner 实验** 启动。选择 **现代工业园区 → 设备工单 → 运输设备故障**，运行记录提供回放入口。详见[园区设备工单的 Runner 配置](runner-protocol.md#园区设备工单)。

要观察备件争用，可将参数改为 `--scene industrial-park-contention-v1 --fault none`。两单共享一件备件，其中一单通过验收，另一单等待补货。实验以退出码 1 和原因 `part_unavailable` 结束，报告的 `maintenance_contention.orders` 保留两单各自的结果。

已有会话可用设备自己的 `BOX_SESSION`、`BOX_AGENT`、`BOX_TOKEN` 和 HTTP 服务地址 `BOX_URL` 启动 `python3 sdk/python/task_agent.py --equipment-commands`。在 `primitive` 模式下它按停靠点移动并逐道执行工序，在 `agent` 模式下它按派工提交整个阶段。

### 接班设备如何停靠

接班车可以从故障车旁取件。工单先在作业范围内挑选靠近接班车一侧的候选位置，检查静态地图上能否开到那里、能否接触备件，并避开本机当前可见的设备占用位置。如果没有合适的候选点，查询会返回 `readiness: "blocked"`、`reason: "no_approach_point"` 和 `approachPoint: null`。停靠点随观察更新。路况或其他设备位置改变导致移动失败时，应重新查询工单。
