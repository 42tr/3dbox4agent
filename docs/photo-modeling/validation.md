# 照片建模本机验证记录

本轮用 15 张公开照片检查本机匹配、几何生成和参数回读。**15 份 GLB 均通过结构检查，重新读取的模型参数与导出前一致。** 在 5 张箱柜照片中，3 张检出控制面板或把手。多扇门、植被遮挡、栅条太细时仍需手动校正。集装箱和圆柱罐体只提取选区比例和主色，部件取自模板。

## 方法与边界

- 数据来自表中逐项链接的 Wikimedia Commons 文件页。选用原图或网页提供的缩略图，照片不随仓库和工程包分发。人工指定物体类别，沿轮廓手工选择一个主体。裁剪框按照片长边换算为 330 个单位，记录左、上、右、下四个坐标，原点在左上角。
- 在断网 Chromium 里依次运行产品代码的 `decodePhoto`、`selection`、`fitPhoto`、`issue`、`exportModel`、`inspectGLB` 与 `readRecipe`。单次耗时含本地读取、裁剪、匹配、导出和参数回读，不含下载、用户操作、模型服务和场景加载，15 次的中位数为 12 ms。该值仅描述本轮测试。
- 宽度由选区宽高比乘模板高度得到。箱柜、集装箱、罐体分别以 1.80、2.59、3.60 m 为高度基准。罐体宽度表示直径。没有实物测量数据，表格中的宽度不能作为尺度精度证明。斜拍时建议手动校准长边和深度。
- 首轮 5 张箱柜里仅 1 张检测到面板。根据同一组图修正把手纵横比和与模板栅条的优先级后得到下表。使用了相同样本调整与复验，结果不代表泛化准确率。尚未以真实视觉服务评估识别质量。

## 样本与结果

| 类别 | 照片来源 | 裁剪框 | 主色 | 估宽 m | 正面附件 | 耗时 ms | 核查重点 |
|---|---|---|---|---:|---|---:|---|
| 箱柜 1 | [室外钢制电柜](https://commons.wikimedia.org/wiki/File%3AElectricalenclosure.JPG) | 96，79，243，214 | `#b2b0a6` | 1.96 | 无 | 52 | 细把手与门缝对比度低 |
| 箱柜 2 | [成排开关柜的首台](https://commons.wikimedia.org/wiki/File%3AElectrical_switchgear.JPG) | 4，19，85，234 | `#6f716c` | 0.68 | 控制面板 | 15 | 上部深色区域作为面板候选 |
| 箱柜 3 | [立柱配电箱](https://commons.wikimedia.org/wiki/File%3APower_distribution_panel.jpg) | 16，12，103，132 | `#b17366` | 1.30 | 把手 | 58 | 能定位左侧把手，默认栅条与其冲突时不生成栅条 |
| 箱柜 4 | [有绿植遮挡的机柜](https://commons.wikimedia.org/wiki/File%3AOpenreach_Fibre_Broadband_Street_Cabinet%2C_Rural_Appearance.jpg) | 87，42，237，185 | `#6f778b` | 1.89 | 无 | 117 | 植被遮挡且有多个栅区 |
| 箱柜 5 | [白色通信柜](https://commons.wikimedia.org/wiki/File%3ACabinet_DSLAM_VodafoneIT.jpg) | 34，26，129，292 | `#d6d6d5` | 0.64 | 把手 | 11 | 能定位靠下的黑色把手 |
| 集装箱 1 | [黄色侧开门箱](https://commons.wikimedia.org/wiki/File%3AContainer_%E3%80%90_22G2_%E3%80%91_NGLU_280281%282%29---No%2C1_%E3%80%90_Pictures_taken_in_Japan_%E3%80%91.jpg) | 7，8，325，144 | `#a48b39` | 6.06 | 模板 | 48 | 接近正侧面，模板端门无法表现侧面开门 |
| 集装箱 2 | [蓝色堆叠箱](https://commons.wikimedia.org/wiki/File%3AContainer_%EF%BC%9D%E3%80%90_20ft_%E3%80%91_DMW-02001%280%29_%E3%80%90_Marine_container_only_for_Japan_Domestic_%E3%80%91.jpg) | 33，50，293，180 | `#3b5275` | 5.19 | 模板 | 12 | 并排和堆叠的箱体要分开框选 |
| 集装箱 3 | [斜拍红箱](https://commons.wikimedia.org/wiki/File%3AContainer_01_KMJ.jpg) | 25，21，317，236 | `#a9272a` | 3.52 | 模板 | 7 | 端面占比高，选区宽度不能代表长边 |
| 集装箱 4 | [车板上的集装箱](https://commons.wikimedia.org/wiki/File%3AGVC_22G1_GVCU_206508_1.jpg) | 42，37，314，165 | `#d58673` | 5.50 | 模板 | 12 | 斜拍，本例工程改用模板长边 |
| 集装箱 5 | [斜拍绿箱](https://commons.wikimedia.org/wiki/File%3AChina_22G1_CSLU_236719_5.jpg) | 56，12，269，155 | `#6c9992` | 3.86 | 模板 | 10 | 透视缩短明显，应补充实测长边 |
| 圆柱罐体 1 | [金属储水罐](https://commons.wikimedia.org/wiki/File%3AWater_storage_tank.jpg) | 56，15，294，210 | `#708792` | 4.40 | 模板 | 10 | 按直径估深，不建模梯子与管线 |
| 圆柱罐体 2 | [架高的罐体](https://commons.wikimedia.org/wiki/File%3AStorage_Tank.jpg) | 135，71，312，155 | `#cbd5d7` | 7.60 | 模板 | 13 | 选区排除底部支架 |
| 圆柱罐体 3 | [旧水罐黑白照片](https://commons.wikimedia.org/wiki/File%3ASLNSW_32817_Merewether_Heights_water_tank.jpg) | 101，114，247，193 | `#515151` | 6.68 | 模板 | 9 | 黑白照片无法取得原本颜色 |
| 圆柱罐体 4 | [塔架上的水罐](https://commons.wikimedia.org/wiki/File%3AWaterford_Park_Clear_Water_Storage.JPG) | 118，14，193，51 | `#efefea` | 7.35 | 模板 | 8 | 选区仅保留塔顶罐体 |
| 圆柱罐体 5 | [绿色雨水罐](https://commons.wikimedia.org/wiki/File%3ARainwater_tank.jpg) | 19，71，208，308 | `#588975` | 2.87 | 模板 | 9 | 盖子、锥度和排水口需人工简化 |

## 可导入示例

[下载示例工程](examples.3dbox)后在场景编辑器选择 **导入文件**。工程使用箱柜 2、集装箱 4、圆柱罐体 1 的本机结果，名称已调整，集装箱长边采用 6.06 m 模板值。对象都作为装饰放置。配电柜上的 8 条前散热栅、罐体上的加强环等属于模板细节。点击 **编辑部件** 可手动核对和修改。

`npm run test:photo-modeling` 会在断网环境中导入这份工程并打开三类对象，预览配电柜 8 条栅条改为 12 条。常规回归使用本机合成图片测试检测与遮盖，不依赖外部图库或真实模型密钥。
