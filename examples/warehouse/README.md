# Warehouse replay

[Play in English](https://42tr.github.io/3dbox4agent/) · [中文交互回放](https://42tr.github.io/3dbox4agent/zh/) · [Policy](../evaluation/warehouse-delay.cjs) · [Recorded positions](replays.json)

The two rovers start at the same speed. West travels 22 m to scan for six ticks. East travels 15 m to scan for four ticks. After both finish, a rover must verify the loading dock. The evaluator requires at least one simultaneous scan tick. Driving or waiting does not count.

| East delay | West scans | East scans | Work in common | Finish | Result |
| ---: | ---: | ---: | ---: | ---: | --- |
| 0 | 20–25 | 14–17 | 0 | 43 | Fail |
| 3 | 20–25 | 17–20 | 1 | 43 | Pass |
| 6 | 20–25 | 20–23 | 4 | 43 | Pass |
| 8 | 20–25 | 22–25 | 4 | 43 | Pass |
| 12 | 20–25 | 26–29 | 0 | 47 | Fail |

Each row uses the same [warehouse](../../docs/agent-evaluation/example/warehouse.3dbox) and [task definition](../../docs/agent-evaluation/example/warehouse.draft.json). With seed 42, delays of 3–11 ticks pass. The best overlap is four ticks, at delays 6–8. These measurements describe one task with automatic navigation.

## Reproduce the result

Run from the repository root after `npm ci`. The first command compares the built-in immediate and adaptive policies. The second uses the editable fixed-delay policy. Both require Rust. The adaptive policy estimates travel times. It chooses the same timing as a six-tick delay here.

```sh
npm run demo
npm run demo -- --candidate examples/evaluation/warehouse-delay.cjs
```

To rebuild the public data, `npm run record:demo` starts temporary local services, publishes the bundled task and runs 13 MCP candidates. It replaces `examples/warehouse/replays.json`. Inspect the diff before committing. Never substitute a private workspace export.

The recorder keeps the public scene digest, seed, rack footprints, dispatch times, work ticks, verdicts and final rover coordinates per tick. Each position is `[westX, westZ, eastX, eastZ]` in metres, rounded to three decimals. The viewer interpolates between positions. The work intervals and scores come from the evaluator. The shelf contents are illustrative.

## Build the viewer

```sh
npm run build:demo
npx playwright install chromium
npm run test:demo
```

Open `.3dbox/demo/index.html` or `.3dbox/demo/zh/index.html` directly in a browser. These pages contain their own scripts and styles. Share links use the public GitHub Pages URL. The query parameters `delay` (0–12), `tick` (0 through the end of the run) and `view=top` identify a moment without sending session data.

The same build creates the [garden tour](https://42tr.github.io/3dbox4agent/garden/) at `garden/index.html` in each language. It uses the checked-in [editable project](../../output/garden-maze.3dbox). The walk is manual. To run the built-in rover, use the [full console](../../README.md#explore-the-3d-console).

## 中文说明

两车速度相同，西车走 22 米、清点 6 步，东车走 15 米、清点 4 步。两区都做完后才能派车复查发货台。种子 42 下，东车晚 3 至 11 步出发均通过，晚 6 至 8 步时重叠最多，均为 4 步。

在仓库根目录安装依赖后，运行 `npm run demo` 复算内置策略，运行 `npm run record:demo` 重新录制 13 组数据。`npm run build:demo` 可独立构建网页，无需运行仿真服务。页面对位置做插值，清点步数和验收结果取自服务端记录。勿将私有工作区归档放入公开网页。
