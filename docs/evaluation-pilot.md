# 运输中断试用验收

这份记录只用于真实试用。自动化用例、团队内部演示和同一项目的不同分支都不计作独立项目。由组织者核实首次使用、是否接受指导、版本来源、项目独立性及定位结果。工具只在本地读文件，不采集身份信息，不发起网络请求。

## 第一次使用

预先确定首批 5 位没有用过 3DBox 的开发者。每人使用独立的空数据卷或错开试用时间，避免共用上一次运行。由组织者按[单镜像登录说明](docker-standalone.md#配置登录)准备账号，单独记录部署秒数。服务健康且账号可用后开始计时，参与者可以看 README。

单独分发[首次使用任务单](evaluation-pilot-card.md)。观察者先不提示菜单路径。以找到正确的重新派车快照、能读出两次结果为完成。失败者也要记录，不能换人补足。记录最费时间的两个步骤，未通过时优先复测这两步。

## 两周项目试用

选择三个独立项目。每个项目准备自己的旧版和新版策略，使用[对照指南](agent-comparison.md)在同一固定试题上跑两次独立批次。每次比较要登记不同的 Agent 版本或模型版本。保存各自的 `comparison.json` 和回放。至少一次要能说明具体种子、轮次、行为变化和依据。例如在接单事件前多等几步，定位到派车条件变化。组织者按事件序号回看归档，确认解释成立。可以记录改进或退化。

每个项目的两次有效批次最多相隔 14 × 24 小时。没有变化时保留原始结果，继续观察。不要为了满足指标换成故意延迟的示例。初次接入后询问是否愿意用自己的下一版策略再测。愿意的项目少于两个时，先访谈并解决复用障碍。

## 本地记录

在仓库根目录创建一份空记录。示例数据不进入统计。

```sh
mkdir -p .3dbox/pilot
cp -n examples/evaluation/pilot.json .3dbox/pilot/observations.json
npm run eval:pilot -- .3dbox/pilot/observations.json
```

按参与顺序追加到 `firstUse`。下面只展示字段。匿名编号不能重复，`seconds` 不含部署时间，未完成填 `null`。记录是否独立完成、是否实际找到接单快照。

```json
{"id":"P01","deploymentSeconds":180,"seconds":496,"independent":true,"foundReassignment":true,"slowSteps":[{"name":"找到实验菜单","seconds":112},{"name":"分辨事件顺序","seconds":89}]}
```

部署时间与首次对照时间各自统计。尽量统一步骤名称，便于汇总。工具按各步骤已记录用时的中位数列出最慢的两步，同时保留测量次数。只有文字记录时，`slowSteps` 中可以直接写步骤名。未计时的步骤只统计提及人数，不推算耗时。

每个独立项目在 `projects` 中放一项。时间需带时区，报告路径相对记录文件。以下内容仅演示格式。

```json
{
  "id": "Project01",
  "willingToRepeat": true,
  "comparisons": [
    {"at":"2027-05-10T10:00:00+08:00","report":"Project01/first/comparison.json"},
    {"at":"2027-05-17T10:00:00+08:00","report":"Project01/second/comparison.json",
     "finding":{"seed":43,"repeat":2,"metric":"reassignment_delay","explanation":"填入交接事件及策略改动的实际解释"}}
  ]
}
```

再次运行 `npm run eval:pilot -- .3dbox/pilot/observations.json`。工具检查重复批次、时间窗、版本差异和报告中对应的非零差值。`finding.metric` 可选 `reassignment_delay`、`total_ticks` 或 `acceptance`。未完成批次不能计入。工具无法自行验证说明文字的因果关系，也不能鉴定参与者身份。

同一项目内，只有 `suite_digest` 相同且非空的两份独立批次才可组成一次复用。定位记录须出自这两个批次之一。不同试题的报告可留在历史记录中，缺失摘要的批次会列入 `pendingSuiteDigest`，待核验后再计入有效对照。

`willingToRepeat` 只记录初次接入后的实际答复，未答复时省略。尚无批次的项目可以填 `"comparisons": []`。`followUp` 在两个项目表示愿意继续后显示 `ready`，已收到至少两个答复但愿意继续的项目不足两个时显示 `interview`，其余显示 `pending`。口头意愿不会折算为复用次数。

首批 5 人中至少 4 人在 900 秒内独立完成，且符合条件的项目至少 3 个，输出才会显示 `met: true`。资料不足显示 `pending`，首批未达标显示 `revise`。数据格式错误时退出码为 2。试用结果不阻断代码合并。
