# 3DBox Python SDK

For a one-time Console invitation, use `from box_agent.invitation import Invitation`. The [invitation client guide](../../docs/agent-invitation-client.md) covers the standalone file, private claim IDs, safe retries and resuming interrupted moves.

Drone training is available through `from box_agent import DroneClient`, with scoped `reset / step / observe / action`. The stdlib-only `box_agent.px4_offboard` module provides an offline pre-integration contract and MAVLink2 encoding; it does not connect to or arm a vehicle. See [drone training](../../docs/drone-agent-training.md) for examples, sensing limits and batch evaluation.

`box_agent` lets Python agents and coordinators use scoped 3DBox credentials. From the repository root:

```sh
python3 -m pip install ./sdk/python
```

An administrator creates the session and issues credentials. Use the session ID, device ID and device token to connect:

```python
from box_agent import AgentClient

agent = AgentClient("session-id", "drone-1", "agent-token")
observation = agent.observe()
print(observation["self"]["id"])

tick = observation["tick"]
agent.scan("scan-1", target_tick=tick + 1, expires_tick=tick + 10)
```

`AgentClient` and `CoordinatorClient` default to Control at `http://127.0.0.1:8789`. Pass `base_url` to select another HTTP or HTTPS origin. The agent client supports actions, messages, private memory and reports. The coordinator client provides authorized task observations, assignments, revocations and proposals. `SandboxError` exposes `status` and `code`, with status `0` for connection failures.

In an industrial park session, `view = agent.equipment_commands()` returns the device's active maintenance jobs in `view["assignments"]`. After reassignment, a job's optional `handover` contains the previous assignment ID, interruption tick and reason. In primitive mode, a ground delivery or repair job with `readiness == "out_of_reach"` provides a stopping point within working distance of the kit or worksite. Pass its coordinates directly to `agent.move_to(request_id, *job["approachPoint"], target_tick, expires_tick)`. If the job is blocked with reason `no_approach_point`, check again after conditions change. Read the equipment view again after moving.

Take a ready offer from `view["available"]`. Pass its object ID, stage and current assignment ID to `agent.execute_equipment(request_id, object_id, stage, assignment_id, target_tick, expires_tick)`. In primitive mode also pass the offer's `workOperation` as the keyword argument `work_operation`. Give each new step its own request ID. After advancing the World, check `equipment_commands()["commands"]` for its outcome.

To run this policy on an assigned device, set `BOX_SESSION`, `BOX_AGENT`, `BOX_TOKEN` and `BOX_URL`, then run `python3 sdk/python/task_agent.py --equipment-commands` from the repository root. This flag uses HTTP for equipment requests and supports both `primitive` and `agent` execution. For a complete example with a coordinator, a transport fault and a replacement vehicle, see the [industrial park handover demo](../../docs/industrial-park-domain.md#中断后接班).

Actions execute as World advances. After submitting an action, use `box_agent.watch.wait_for_action(agent, "scan-1", timeout=30)` to poll for its final record while another caller advances the world.

## Live observations

Install `./sdk/python[stream]` to use WebSocket observations:

```python
from box_agent.stream import ObservationStream

with ObservationStream("session-id", "agent-token", "agent", agent_id="drone-1") as stream:
    print(stream.receive(timeout=10))
```

The default stream origin is World at `http://127.0.0.1:8787`. If you connect through Console, pass the Console origin as `base_url`. For coordinators, set `role="coordinator"`, use a coordinator token and omit `agent_id`. Pass the last `stream.last_revision` as `after_revision` on reconnect. The server returns the latest scoped observation and reports how many revisions elapsed.

## gRPC

Install `./sdk/python[grpc]` for unary calls or `./sdk/python[grpc-stream]` for streams. The optional gateway is started separately and listens on `127.0.0.1:8788`.

```python
from box_agent.grpc_client import GrpcAgentClient

agent = GrpcAgentClient("session-id", "drone-1", "agent-token")
try:
    print(agent.observe())
finally:
    agent.close()
```

- `GrpcAgentClient.observe_typed()` and `GrpcCoordinatorClient.observe_typed()` return Protobuf observations.
- `GrpcObservationStream` supports `typed=True`. Its timeout applies to the whole stream.
- `GrpcEventHistoryClient.stream()` reads persisted events with administrator credentials. Use `subscribe()` to catch up and continue receiving live events.

## 运行中静态障碍版本

管理员可以在暂停的平地 World 编辑静态矩形障碍。首次编辑后，Agent 和协调器观察包含 `geometryRevision`，其后的修改请求须携带已观察的 `x-3dbox-geometry-revision` HTTP 头或 gRPC metadata。HTTP SDK、WebSocket ObservationReader、gRPC JSON/typed 客户端和 GrpcObservationReader 会从新观察中保存并传递此值。新字段在 typed 观察中通过 extra JSON 往返，无需升级 protobuf 描述文件。

若编辑发生在观察和提交之间，服务端返回 409 `geometry_revision_changed`。客户端应读取新观察、重新决策并使用新请求标识，不能仅更换旧命令的版本后重发。SDK 不会自动重放旧动作；已有私有记忆、即时 lidar 和取消动作接口可以继续使用。旧 SDK 在编辑后的会话中会被拒绝修改，更新 SDK 后再连接。完整管理接口和边界见 [场景搭建使用说明](../../docs/scene-builder.md#在同一运行中编辑障碍)。
