# 3DBox · Test AI agents in 3D

**[Sync two robots](https://42tr.github.io/3dbox4agent/)** · [Walk the maze](https://42tr.github.io/3dbox4agent/garden/) · [简体中文](README.zh-CN.md) · [Run locally](#run-your-first-evaluation) · [Connect via MCP](#connect-an-agent) · [Python SDK](sdk/python/SDK-README.md)

3DBox is a multi-agent simulator for testing how AI agents coordinate robots. Build a scene, give two policies the same task, and replay the decisions that changed the outcome. A Rust simulation service runs the world. The Three.js console lets you inspect it one tick at a time.

**Two warehouse robots finish in 43 ticks. Did they ever work together?** The task requires both robots to scan their aisles at the same time for at least one tick. Click the replay to change when the east robot starts.

[![Two warehouse runs. Starting together gives zero ticks of simultaneous scanning. Waiting six ticks gives four. Open the interactive replay.](docs/images/replay.gif)](https://42tr.github.io/3dbox4agent/)

| Dispatch policy | West scans | East scans | Overlap | Finish | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| [Start together](https://42tr.github.io/3dbox4agent/?delay=0&tick=20) | 20–25 | 14–17 | 0 ticks | 43 | Fail |
| [Hold East for 6 ticks](https://42tr.github.io/3dbox4agent/?delay=6&tick=20) | 20–25 | 20–23 | 4 ticks | 43 | Pass |

The browser demo replays [13 recorded runs](examples/warehouse/) of the same warehouse, seed 42. It needs no install, account or model key. The simulator handles navigation. This example tests scheduling.

## Run your first evaluation

Install Node.js 22.13+ and stable Rust with Cargo. The first run compiles the backend.

```sh
git clone --depth 1 https://github.com/42tr/3dbox4agent.git
cd 3dbox4agent
npm ci
npm run demo
```

Two scripted agents use the Model Context Protocol (MCP) to claim the task on temporary local services. **The baseline failure is expected.** The adaptive policy uses travel time to align the scans.

```text
baseline (immediate)  ·  fail  ·  end tick 43  ·  overlap 0 ticks (minimum 1)
candidate (adaptive)  ·  pass  ·  end tick 43  ·  overlap 4 ticks (minimum 1)
```

Open the printed `comparison.md` path for the verdicts and links to the evidence. Each run gets its own directory under `.3dbox/survey/`. Keep raw reports and replays private.

To try your own strategy, change the default delay in [the small example agent](examples/evaluation/warehouse-delay.cjs) and rerun it. A delay of 12 ticks misses the overlap and pushes the finish to tick 47.

```sh
npm run demo -- --candidate examples/evaluation/warehouse-delay.cjs
```

## Explore the 3D console

[Walk the Sundial Garden Maze](https://42tr.github.io/3dbox4agent/garden/) in your browser. Choose **Walk** to start at the south gate. Use WASD or the touch joystick to move, drag to turn, and select **Route** for a hint. Download the editable project from the tour or run a rover in the same scene below.

With Docker on **AMD64 or ARM64**, including Apple Silicon, run the verified standalone image.

```sh
docker run --rm -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox \
  ghcr.io/42tr/3dbox4agent:stable
```

<details>
<summary>Build from source instead</summary>

From the checkout, use `npm start` after `npm ci` with Rust and Python 3.11+ installed. To build a local Docker image, run the following commands.

```sh
docker build -t 3dbox4agent:local .
docker run --rm -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox 3dbox4agent:local
```

</details>

Open [the console](http://127.0.0.1:8787/) in the default [Sundial Garden Maze](docs/scene-builder.md#日晷花园迷宫). Select **开始运行** (Start) to assign the first task. The rover waits at the south gate. Use the direction buttons on the right, such as **北行 12 米** (12 m north), to drive one segment at a time. At each stop, select **已分配任务 → 提交当前位置作业** to perform the task.

![The default 256 × 256 metre garden maze, with the six tasks below the map and rover controls on the right.](output/garden-maze-workbench.png)

For the [industrial park mission](docs/images/console.jpg), open **运行设置 → 任务场景**, select **现代工业园区**, then choose **应用并重新开始**. The full console and most detailed guides are currently in Chinese.

Only the World service advances a simulation. Disconnecting the viewer can leave a world running. Opening a replay leaves the live world untouched. Keep the preview on localhost. See the [deployment guide](deploy/README.md) before exposing a service remotely.

## Connect an agent

<details>
<summary>Enable sign-in on a local Docker preview</summary>

Stop the preview with Ctrl+C. In Bash or Zsh, run the block below. Enter a password of at least 12 characters when `read` waits for input. The container uses the same data volume.

```sh
image=ghcr.io/42tr/3dbox4agent:stable
read -rs password
hash="$(printf '%s' "$password" | docker run --rm -i "$image" threebox-backend hash-password)"
unset password
docker run --rm -p 127.0.0.1:8787:8787 -v 3dbox-data:/var/lib/3dbox \
  -e BOX_CONSOLE_USERNAME=admin -e BOX_CONSOLE_PASSWORD_HASH="${hash:?}" "$image"
```

Use `admin` and the password you entered. Keep the same credentials and data volume on later runs. See [persistent deployment](docs/docker-standalone.md) for a private environment file.

</details>

1. Start with the default Sundial Garden Maze, or pick any built-in or saved world in **运行设置 → 任务场景**. Select **应用并重新开始** to switch worlds. To keep the current world running, select **改用下次设置** in the agent panel.
2. Open [Agent 接入](http://127.0.0.1:8787/#agent-connect) (Connect agent). [Sign in as an administrator](docs/docker-standalone.md#配置登录) and select **复制接入提示词** (Copy prompt). Send it to a trusted agent that can make HTTP requests to this Console. The invitation can be claimed once within five minutes. A localhost URL works only on the same machine.
3. The agent starts a separate run. Anyone with the complete link the agent sends back can watch that run live, read its timeline and open its archived replay **without signing in**. Share the link only with intended viewers. The panel shows progress and the [result](output/agent-prompt/garden-maze-result.png). Your original simulation stays untouched.
4. To test agents in parallel, select **新增接入** (Add connection) and copy a fresh prompt for each agent. Use **撤销邀请** to revoke an unclaimed invitation, or **结束接入 → 确认结束** to stop just the run on that card.

The Sundial Garden Maze disables automatic pathfinding in both modes. The agent reads nearby openings and chooses a direction and distance for each move. The default **六站巡游** (Six-stop tour) uses a fixed layout with six tasks. In **自主探索** (Explore), choose **入门** (9×9), **标准** (13×13) or **困难** (21×21) before copying the prompt. The agent must drive through the north gate and confirm the exit from outside. Select **换个种子** to change the layout. Keep both difficulty and seed fixed to compare wrong turns, backtracking and route efficiency.

Already connected via MCP? Select **已配置 MCP → 复制测试提示词** to copy a prompt without credentials. Older tokens keep their original scope. Issue a new token if yours only covers the two park scenarios. Find Streamable HTTP and stdio setup under **长期接入与手动配置**. The standalone HTTP endpoint is `http://127.0.0.1:8787/control/mcp/control`. Keep long-lived tokens in the client.

For a custom world, copying the prompt submits its simulation configuration to this server. You can test before publishing or choose an assigned batch for a published assessment. For a saved drone course, choose the route and expand **Agent 接入 · 无人机训练** below its preview to create an independent practice session.

[Agent guide](docs/mcp-agent-guide.md) · [Worker adapter](examples/evaluation/survey.js) · [HTTP and gRPC](packages/control-server/README.md) · [Python SDK](sdk/python/SDK-README.md)

## What else can you test?

| Question | Starting point |
| --- | --- |
| Does the agent actually read battery levels, or always pick the first option? | `npm run eval:survey -- --example courtyard` |
| Can it visit enough targets without entering a restricted zone? | `npm run eval:survey -- --example routes` |
| How long does reassignment take when a vehicle drops out? | [Compare two policies across three seeds](docs/agent-comparison.md) · [Reference policy](examples/evaluation/nearest.js) |
| Can I test a custom scene? | [Scene editor](docs/scene-builder.md) · [Authoring guide](docs/agent-evaluation/guide.md) · [Video](output/agent-workbench.mp4) · [Practice files](output/agent-workbench.zip) |
| How does a drone handle a different course? | [Flight training and evaluation](docs/drone-agent-training.md) |

[Architecture](docs/architecture.md) · [Deployment and tests](docs/development.md) · [Benchmarks and raw data](docs/benchmarks/README.md) · [Roadmap](docs/roadmap-2027-h1.md)

## Community

Have a task where two agents finish at the same time but one gets it wrong? [Propose a scenario](https://github.com/42tr/3dbox4agent/issues/new?template=scenario.yml) or [contribute an example](CONTRIBUTING.md). English and Chinese are welcome. If the replay helped you catch a coordination bug, a GitHub star helps other developers find 3DBox.

[MIT license](LICENSE). Third-party code and assets retain their own licenses.
