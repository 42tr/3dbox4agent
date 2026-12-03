# Blender 场景导入约定

本约定对应 Console 的 **导入整场景**，用于静态 GLB 的节点拆分、仿真类型映射及再次导出后的增量更新。使用流程见[场景搭建](scene-builder.md)。单模型导入继续把完整 GLB 当成一个外观。

## 可运行的完整场景示例

项目提供两套可重建的完整场景：`warehouse-service-campus`（仓储维修园区）和 `solar-maintenance-yard`（光伏运维场）。每套包含 100 × 100 米场地、道路、建筑、设备及作业点，输出可编辑 `.blend`、带稳定节点属性的 `.glb` 和自带五步维修任务链的 `.3dbox`。

在仓库根目录执行，替换 `blender` 为本机 Blender 路径：

```sh
blender -b --factory-startup --python scripts/build-blender-scenes.py -- .3dbox/asset-packs/blender-complete-scenes
node scripts/package-blender-scenes.cjs .3dbox/asset-packs/blender-complete-scenes
node scripts/verify-blender-scenes.cjs .3dbox/asset-packs/blender-complete-scenes http://127.0.0.1:18787
```

生成物和验收记录位于 `.3dbox/asset-packs/blender-complete-scenes/`，不进入 Git。打包脚本检查预算、默认摆放、稳定来源更新、工程包往返，以及运动学与 Rapier 下的五项任务完成；浏览器脚本在独立上下文中检查实际 Console 的导入、试运行、导出和恢复，不写入服务器场景。

直接体验使用 **场景搭建 → 导入 → 选择 `.3dbox` → 试运行**。验证 Blender 节点拆分则先在编辑器 **本地 → 新建空白场景**，再使用 **导入整场景 → 选择 `.glb` → 应用到草稿**。GLB 不包含网页任务列表；已有工程里的仓储点、维修点和任务会保留，导入完整示例时应新建空白工程，避免重复资源点。

按室内参考图生成的钢屋架、围网及绿色穿越器材环境，见[无人机穿越训练场](drone-training-hall.md)。该素材提供 Blender 源文件、封顶 GLB 和开顶 GLB，属于静态外观模型，不包含训练任务或三维碰撞逻辑。

## 导出和坐标

导出 glTF 2.0 二进制 `.glb`，嵌入 PNG/JPEG 纹理，使用 glTF 的 +Y 向上约定。带稳定元数据时启用导出选项 **Custom Properties**。这些选项来自 [Blender 官方 glTF 手册](https://docs.blender.org/manual/en/5.1/addons/import_export/scene_gltf2.html)。

导入器读取 GLB 默认场景，组合节点的 matrix 或 TRS，再拆分每个节点自身的网格；子节点独立导入，不重复绘制父节点下的整棵树。外观保留嵌套旋转、非均匀缩放、镜像及其形成的剪切。变换定义遵循 [glTF 2.0 规范](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)。

GLB 的 X/Z 映射到地图的东向/南向，Y 为高度，数值以米解释。首次导入居中贴地，可调整整体比例及三轴偏移；更新默认沿用同一来源的摆放参数。物理代理仍遵守现有二维 World 语义，模型倾斜不代表倾斜碰撞体。

目前不拆分带 skin 的节点，也不接受非零 morph 权重；先烘焙为静态网格。动画仅使用初始静态姿态。相机与灯光节点可保留为组，但不会替换 Console 的相机与照明。单 GLB 50 MiB、最多 1000 个导入节点、64 层；纹理及压缩扩展限制与单模型导入相同。

## 稳定节点属性

推荐在每个需要追踪的 Blender 对象上设置自定义属性组 `threebox`。导出后节点 JSON 示例：

```json
{
  "name": "运输车",
  "extras": {
    "threebox": {
      "version": 1,
      "entityId": "vehicle-01",
      "kind": "agent",
      "config": {
        "role": "courier",
        "label": "运输车",
        "capabilities": ["survey"],
        "speed": 1.2,
        "mobility": "ground"
      }
    }
  }
}
```

`entityId` 必须在同一来源中唯一，使用 1–64 位 ASCII 字母、数字、下划线或连字符。持续沿用它；复制出新对象时分配新标识。名称、节点顺序或父级可以变化，稳定标识不变就能匹配到原工程对象。两个来源使用相同标识互不合并。

可在 Blender Python 控制台为选中对象一次性添加标识；已有属性组的对象会跳过，避免重新生成身份：

```python
import bpy, uuid
for obj in bpy.context.selected_objects:
    if "threebox" not in obj:
        obj["threebox"] = {
            "version": 1,
            "entityId": "obj-" + uuid.uuid4().hex,
            "kind": "decoration" if obj.type == "MESH" else "group",
        }
```

`kind` 可选 `group`、`decoration`、`obstacle`、`agent`、`warehouse`、`site`、`sensor`、`risk`、`terrain`、`waypoint`。省略时有网格的节点是装饰，无网格的是对象组。`config` 可选，使用对应编辑器类型的参数；未填写字段由默认值补充，非法配置会在检查或试运行时阻断。`name` 可选，覆盖工程显示名，不改变用于映射的原节点路径。未知元数据不会执行代码或触发资源请求。

将空父节点配置为 `agent`、子网格配置为 `decoration`，可以组成车辆。移动设备下面只允许装饰、组和锚点；锚点随车移动，不能用作静态任务目标。门口作业点等目标应放在移动设备层级之外。

## 不改 Blender 属性的映射文件

普通 GLB 也可直接导入，但文件变化后不能靠节点编号或相似名称推断身份。第一次应用后，在导入来源中 **导出映射**，保存到 Blender 工程旁。更新时在预览中 **载入场景映射**：

```json
{
  "format": "3dbox-scene-map-v1",
  "sourceId": "source-example",
  "nodes": [
    {
      "path": ["园区", "仓库"],
      "entityId": "warehouse-01",
      "kind": "obstacle",
      "config": {}
    }
  ]
}
```

实际导出的 `sourceId`、`entityId` 应保留原值。`path` 是从 GLB 场景根节点到目标节点的完整名称数组，严格匹配。重命名、换父级或删除后需同步调整路径/条目；无法匹配的路径、重复路径或与嵌入标识冲突会报错。新增节点补充唯一标识后再载入映射。路径有歧义时，请在 Blender 中改成唯一名称，或使用嵌入标识。

映射记录当前仿真类型和参数；更新时参数仍默认保留网页值，只有勾选 **采用源参数** 才覆盖。映射不会导出网页任务，任务保存在场景工程及 `.3dbox` 包中。

## 差异、冲突与删除

导入来源保存上次源数据作为基线，将新导出与网页草稿做三方比较：源单边变化可更新，网页单边变化保留；双方修改同一字段则显示冲突。位置、朝向和尺寸作为一个变换一起处理，默认保留网页变换。选择组的冲突策略会同步选择源层级中的后代，后续仍可逐节点调整。

源节点的类型和参数不会静默覆盖网页配置；网页添加的任务和引用使用原工程 ID。源已经移除的节点默认保留，显式删除时须先解除任务、子节点及建设配置的引用。网页已删除的节点默认跳过，避免更新时复活。复制出来的对象会获得新 ID 并脱离增量来源，仍可共享外观资产。

预览期间不会修改草稿；应用只产生一个可撤销步骤。更新只影响当前工程，已经保存的不可变版本和正在运行的世界不会随之变化。导入来源、节点外观矩阵及父子关系使用工程 v2 保存，并随完整工程包一起迁移。
