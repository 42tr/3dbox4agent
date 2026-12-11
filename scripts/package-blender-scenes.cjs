'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const C=require('../packages/scene-core'),G=require('../packages/scene-core/src/glb-scene'),I=require('../packages/scene-core/src/scene-import'),B=require('../packages/scene-core/src/bundle'),E=require('../src/engine');
const Physics=require('../packages/world/server/physics');
const dir=path.resolve(process.argv[2]||'.3dbox/asset-packs/blender-complete-scenes');
(async()=>{
 const audit=JSON.parse(fs.readFileSync(path.join(dir,'blender-audit.json'))),results=[];
 await Physics.initialize();
 const {GLTFLoader}=await import('three/addons/loaders/GLTFLoader.js');
 for(const spec of audit){
  const bytes=fs.readFileSync(path.join(dir,spec.id+'.glb'));
  const analysis=await G.analyzeGLBScene(bytes,spec.id+'.glb');
  assert.deepEqual(analysis.warnings,[]);
  assert(analysis.nodes.every(node=>node.identity==='stable'));
  assert(analysis.nodes.length<300 && spec.triangles<30000 && bytes.length<10*1024*1024);
  await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
  const empty=C.createDocument(spec.id,spec.name,true);
  const plan=await I.prepareSceneImport(empty,analysis,{sourceId:spec.id,label:spec.name});
  assert(plan.layout.offset.every((value,index)=>Math.abs(value-[50,0,50][index])<1e-5),'default placement must preserve semantic ground level');
  const preview=I.previewSceneImport(empty,plan);
  assert.deepEqual(preview.issues,[]);
  const doc=preview.document;
  const target=key=>doc.entities.find(e=>e.importSource?.key===key).id;
  const roles={drone:'scout',vehicle:'carrier',robot:'robot'};
  doc.tasks=E.getScene('industrial-park-v1').tasks.map(task=>{
   const next={...C.clone(task),role:roles[task.role],targetEntityId:target(task.id==='inspect'?'inspection-point':'repair-point')};
   delete next.target;
   return next;
  });
  const release=await C.createRelease(doc,E),trials=[];
  for(const mode of ['kinematic','rapier']){
   const world=E.create(42,'nearest',release.world,{physicsMode:mode});
   const physics=mode==='rapier'?Physics.createPhysics(world):undefined;
   try{for(let tick=0;tick<1800&&!world.done;tick++)E.step(world,physics)}finally{physics?.free()}
   assert(world.done&&!world.failed,JSON.stringify({scene:spec.id,mode,tick:world.tick,events:world.events.slice(-5),agents:world.agents.map(a=>({id:a.id,role:a.role,status:a.status,battery:a.battery,x:a.x,y:a.y})),tasks:world.tasks}));
   assert.equal(world.tasks.filter(task=>task.status==='done').length,5);
   trials.push({mode,tick:world.tick,tasksCompleted:5,assetCondition:world.asset.condition});
  }
  const bundle=await B.exportBundle(release,hash=>{assert.equal(hash,analysis.hash);return bytes});
  const restored=await B.importBundle(bundle);
  assert.equal((await C.createRelease(restored.document,E)).id,release.id);
  // A second identical export must preserve object IDs and configured tasks.
  const updatePlan=await I.prepareSceneImport(doc,analysis,{sourceId:spec.id});
  const update=I.previewSceneImport(doc,updatePlan);
  assert.deepEqual(update.issues,[]);
  assert(update.changes.every(row=>row.status==='无变化'));
  assert.deepEqual(update.document.tasks,doc.tasks);
  fs.writeFileSync(path.join(dir,spec.id+'.3dbox'),bundle);
  fs.writeFileSync(path.join(dir,spec.id+'.scene.json'),JSON.stringify(doc,null,2)+'\n');
  fs.writeFileSync(path.join(dir,spec.id+'.scene-map.json'),JSON.stringify(I.exportSceneMap(doc,spec.id),null,2)+'\n');
  results.push({...spec,result:'PASS',glbBytes:bytes.length,bundleBytes:bundle.length,sha256:analysis.hash,
   importedNodes:doc.entities.length,obstacles:release.world.obstacles.length,agents:doc.entities.filter(e=>e.kind==='agent').length,
   trials,bundleRoundTrip:true,stableSourceUpdate:true,releaseId:release.id});
 }
 fs.writeFileSync(path.join(dir,'validation.json'),JSON.stringify({result:'PASS',scenes:results},null,2)+'\n');
 fs.writeFileSync(path.join(dir,'README-完整场景导入.md'),`# 可导入的 Blender 完整场景

本包包含仓储维修园区（warehouse-service-campus）和光伏运维场（solar-maintenance-yard）。它们是完整布置的 100 × 100 米场景，含地面、道路、建筑、绿化、三台设备、备件领取点和维修点。几何由附带脚本生成，无外部模型、字体或图片依赖，沿用本项目授权，可随项目使用和修改。

## 推荐：直接打开可运行工程

1. 打开 http://127.0.0.1:18787/，进入「场景搭建」。
2. 点击顶部「导入」，选择任意一个 .3dbox 文件（不要选择「导入整场景」）。
3. 工程自带完整模型、设备及五步任务链：巡检发现 → 确认 → 运送备件 → 维修 → 复核。
4. 点击「试运行」。若要长期保存，登录后点击「保存工程到服务器」。

## 验收 Blender 整场景导入

1. 先保存当前工程；在编辑器左侧「本地」页签选择「新建空白场景」。这样不会把已有仓储点和维修点一起合并。
2. 点击顶部「导入整场景」，选择同名 .glb。
3. 预览中可看到每个节点及其仿真类型。保留默认比例 1 与自动居中位置，点击「应用到草稿」。
4. 建筑和供能设施已标为矩形障碍，三台设备为独立 Agent；装饰、层级和锚点也会保留。
5. GLB 不携带网页任务列表；需要自行添加任务，或改用上面的 .3dbox 工程直接试运行。

## 在 Blender 中修改

使用 Blender 打开 .blend；COL_Export 包含导出对象，COL_Preview 和 COL_Reference 仅供预览与尺寸参考。1 Blender 单位 = 1 米。导出时只选择 COL_Export 对象，以 GLB、+Y Up、Custom Properties 开启的方式导出，不启用 Draco、骨骼或动画。

保留对象的 threebox.entityId。不要给复制出的新对象复用旧 ID。回到原网页工程，在「Blender 导入来源」点击「更新来源」，检查预览后再应用；网页任务与参数默认保留。.scene-map.json 是备用稳定映射，已有嵌入标识时无需再载入。相机与灯光由 Console 统一控制。

## 文件说明与范围

- .blend：可编辑源场景，使用 Blender ${results[0].blenderVersion} 保存。
- .glb：自包含静态完整场景，适合「导入整场景」。
- .3dbox：模型、任务、节点层级及来源映射齐全，适合顶部「导入」。
- .scene.json：工程配置副本；单独移动它不会携带 GLB 模型。
- *-preview.png：真实 Blender 渲染；console-*.png：项目内导入后的截图。
- validation.json / browser-validation.json：几何预算、导入、来源更新、工程包、任务及浏览器验收记录。

障碍使用当前 World 的矩形代理，不会从窗户或门洞自动推导通道。道路是外观，寻路仍使用现有平面避障；装饰不改变高度场。设备不是骨骼动画模型。示例运行验证覆盖运动学与 Rapier 物理，具体统计见 validation.json。

## 重新生成

在项目根目录执行（将 blender 换成本机可执行文件路径）：

    blender -b --factory-startup --python scripts/build-blender-scenes.py -- .3dbox/asset-packs/blender-complete-scenes
    node scripts/package-blender-scenes.cjs .3dbox/asset-packs/blender-complete-scenes
    node scripts/verify-blender-scenes.cjs .3dbox/asset-packs/blender-complete-scenes http://127.0.0.1:18787

包内附有这三个生成与验收脚本，放回项目 scripts/ 后可重建。
`);
 console.log(JSON.stringify({result:'PASS',scenes:results.map(({id,importedNodes,triangles,trials})=>({id,importedNodes,triangles,trials}))},null,2));
})().catch(error=>{console.error(error);process.exitCode=1});
