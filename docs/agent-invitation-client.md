# 一次性邀请客户端

需要 HTTP 接入的 Agent 可使用 Python 标准库或 Node.js 20+。从可信的 Console 同源地址下载 `/sdk/invitation.py` 或 `/sdk/invitation.cjs`，核对后在本地运行。源码分别在 [Python SDK](../sdk/python/box_agent/invitation.py) 和 [Control](../packages/control/src/invitation-client.js)。已配置 MCP 的 Agent 直接用工具列表，无需领取邀请码。

一次邀请只用一个客户端。宿主进程在首次请求前生成 UUID v4 并安全暂存为 `request_id`，同时保留邀请或续接码。不要把二者写进命令行、URL、聊天或日志。传入的 `origin` 只含协议、主机和可选端口，例如 `https://console.example.org`，本机回环可用 HTTP。客户端不跟随重定向，令牌留在进程中。只向发起测试的用户返回完整的 `run.console_url`，它含有只读观察权限。

## 连接与第一次探索

下面的函数用于花园自主探索，参数由宿主进程传入。它们展示一次选路和提交，后续循环保留同一连接。完整选路和到站派工可参考[局部观察示例](../tests/fixtures/maze-explorer.cjs)。

```python
from invitation import Invitation  # 安装 SDK 后可用 from box_agent.invitation import Invitation

def first_move(agent):
    state = agent.call("observe", {"view": "agent", "agent_id": "rover-1"})
    obs = state["observation"]
    if obs["pending_action"] or not obs["moves"]:
        return state
    return agent.call("step", {
        "agent_id": "rover-1",
        "action": {"type": "move", "direction": obs["moves"][0],
                   "targetTick": obs["tick"] + 1, "expiresTick": obs["tick"] + 20}
    })

# 宿主提供 origin、code、request_id。后续轮次也放在 with 块内。
with Invitation(origin, code, request_id) as agent:
    run = agent.recover()
    if "box_step" in agent.tools and run["status"] == "running" and run["phase"] == "waiting_for_agent":
        state = first_move(agent)
```

```js
const {connect} = require('./invitation.cjs');

async function start({origin, code, request_id}) {
  const agent = await connect({origin, code, request_id});
  const run = await agent.recover();
  if (!agent.tools.includes('box_step') || run.status !== 'running' || run.phase !== 'waiting_for_agent') {
    return {agent, run};
  }
  const state = await agent.call('observe', {view:'agent', agent_id:'rover-1'});
  const obs = state.observation;
  if (obs.pending_action || !obs.moves.length) return {agent, state};
  const next = await agent.call('step', {
    agent_id:'rover-1', action:{type:'move', direction:obs.moves[0],
      targetTick:obs.tick+1, expiresTick:obs.tick+20}
  });
  return {agent, state:next};
}
```

客户端自动补全 `run_id`、`control_epoch`、需要的 `expected_revision` 和写入请求 ID。每次等待前一条命令返回再决定下一条。只从 `moves` 选择方向，不能从观察链接读地图做决策。

- `step` 提交一个动作，最多推进 4 步。读取 `state.run.status`、`state.run.budget` 和 `state.observation`。若有 `pending_action`，使用 `advance`，参数为 `{"max_ticks":4,"until":["action_finished","failure"]}`，再观察。
- `at_exit` 为真且无待执行动作时，先核对 `exit_assigned`。未派工则使用 `assign_task` 指派 `exit` 给 `rover-1`。确认派工后提交 `work_task`，完成后按[验收规则](mcp-agent-guide.md#迷宫自主探索)报告得分。
- 网络错误、请求超时、429 和常见 5xx 会用同一请求体重试，最多 3 次。收到网关或发布器的 503 时会参考整数秒的 `Retry-After`，每次最多等待 5 秒。不要在异常处理里直接重新生成动作。先调用 `recover()`，它会读本轮状态，按服务端返回的原参数确认待处理命令，然后再查状态。若只确认了部分推进步数，核对最新观察再继续。
- 进程重启时，有效期内用原码及原领取 ID 重建客户端。若宿主需要在进程之外核对某条写入，可预先提供并保留完整请求和唯一的 `action.requestId` 或 `request_id`。不要用同一 ID 改参数。丢失领取信息后可请管理员签发[续接码](mcp-agent-guide.md#接入后脚本退出怎样继续原运行)。
- 暂停时等待恢复，`stopping` 时仅查询 `get_run`。终态以 `result` 为准，缺失时读取 `reason`。结束后清除临时信息。

## 通过私有管道调用

用 `python3 invitation.py` 或 `node invitation.cjs` 启动子进程。父进程通过私有标准输入逐行发送 JSON，逐行读取结果。首行含 `origin`、`code`、`request_id`，领取成功后输出 `run`、`tools`、`instructions`。后续输入示例如下。

```jsonl
{"tool":"get_run"}
{"tool":"observe","input":{"view":"agent","agent_id":"rover-1"}}
{"tool":"recover"}
```

错误以 `{"error":"错误码"}` 返回。关闭输入流即可退出。输出包含观察链接和业务数据，避免将整个标准输出写入日志。
