'use strict';

const {inspectGLB,readGLB}=require('./glb');
const {token,digest,clone}=require('./index');
const M=require('./scene-math');
const KINDS=['group','decoration','obstacle','agent','warehouse','site','sensor','risk','terrain','waypoint'];
const COMPONENTS={5120:{bytes:1,get:'getInt8',max:127},5121:{bytes:1,get:'getUint8',max:255},5122:{bytes:2,get:'getInt16',max:32767},5123:{bytes:2,get:'getUint16',max:65535},5125:{bytes:4,get:'getUint32',max:4294967295},5126:{bytes:4,get:'getFloat32'}};

function metadata(value){
 if(value===undefined)return {};
 require('./index').validateData(value);
 if(!value||typeof value!=='object'||Array.isArray(value)||value.version!==undefined&&value.version!==1)throw Error('threebox 节点元数据版本或格式无效');
 if(value.entityId!==undefined&&!token(value.entityId))throw Error('threebox.entityId 应为最多 64 位的字母、数字、下划线或连字符');
 if(value.kind!==undefined&&!KINDS.includes(value.kind))throw Error('不支持的 threebox.kind：'+value.kind);
 if(value.config!==undefined&&(!value.config||typeof value.config!=='object'||Array.isArray(value.config)))throw Error('threebox.config 必须是参数对象');
 return {...(value.entityId?{entityId:value.entityId}:{}),...(value.kind?{kind:value.kind}:{}),...(value.config?{config:clone(value.config)}:{}),...(typeof value.name==='string'?{name:value.name.slice(0,100)}:{})};
}
function validateSceneMap(map){
 if(!map||map.format!=='3dbox-scene-map-v1'||!Array.isArray(map.nodes)||map.nodes.length>1000||JSON.stringify(map).length>1024*1024)throw Error('不支持的场景映射文件');
 const ids=new Set();for(const row of map.nodes){metadata(row);if(!token(row.entityId)||ids.has(row.entityId)||!Array.isArray(row.path)||!row.path.length||row.path.length>128||row.path.some(n=>typeof n!=='string'||n.length>200))throw Error('场景映射中的标识或节点路径无效');ids.add(row.entityId)}return clone(map);
}
function positionBounds(json,bin,index){
 const accessor=json.accessors?.[index],component=COMPONENTS[accessor?.componentType];
 if(!accessor||accessor.type!=='VEC3'||!component||!accessor.count||accessor.normalized!==undefined&&typeof accessor.normalized!=='boolean')throw Error('网格 POSITION 属性无效');
 const view=bin&&new DataView(bin.buffer,bin.byteOffset,bin.byteLength);
 function reader(bufferIndex,offset,part,count,dimensions,strided){
  const b=json.bufferViews?.[bufferIndex];if(!view||!b||!Number.isInteger(offset??0)||(offset??0)<0)throw Error('顶点属性缓冲引用无效');
  const stride=strided?(b.byteStride??part.bytes*dimensions):part.bytes*dimensions,start=(b.byteOffset??0)+(offset??0);
  if(!Number.isInteger(stride)||stride<part.bytes*dimensions||start%part.bytes||count<1||(offset??0)+(count-1)*stride+part.bytes*dimensions>b.byteLength)throw Error('顶点属性缓冲越界');
  return (i,c=0)=>view[part.get](start+i*stride+c*part.bytes,true);
 }
 const base=accessor.bufferView===undefined?()=>0:reader(accessor.bufferView,accessor.byteOffset,component,accessor.count,3,true);
 let sparseIndex,sparseValue,sparseCount=0,nextIndex=-1,sparseAt=0;
 if(accessor.sparse){const s=accessor.sparse,indices=COMPONENTS[s.indices?.componentType];if(!Number.isInteger(s.count)||s.count<1||s.count>accessor.count||![5121,5123,5125].includes(s.indices?.componentType))throw Error('稀疏顶点属性无效');sparseCount=s.count;sparseIndex=reader(s.indices.bufferView,s.indices.byteOffset,indices,s.count,1,false);sparseValue=reader(s.values?.bufferView,s.values?.byteOffset,component,s.count,3,false);let previous=-1;for(let i=0;i<s.count;i++){const index=sparseIndex(i);if(index<=previous||index>=accessor.count)throw Error('稀疏顶点索引无效');previous=index}nextIndex=sparseIndex(0)}
 const bounds=M.emptyBounds();for(let i=0;i<accessor.count;i++){const overridden=i===nextIndex,p=[];for(let c=0;c<3;c++){let value=overridden?sparseValue(sparseAt,c):base(i,c);if(accessor.normalized&&component.max)value=Math.max(-1,value/component.max);if(!Number.isFinite(value))throw Error('网格顶点包含无效数值');p.push(value)}M.include(bounds,p);if(overridden){sparseAt++;nextIndex=sparseAt<sparseCount?sparseIndex(sparseAt):-1}}
 return bounds;
}

async function analyzeGLBScene(input,name='scene.glb',mapping){
 const info=inspectGLB(input),{json,bin}=readGLB(input),hash=await digest(input instanceof Uint8Array?input:new Uint8Array(input));
 const scene=json.scenes?.[json.scene??0];if(!scene||!Array.isArray(scene.nodes)||!scene.nodes.length)throw Error('GLB 默认场景中没有可导入节点');
 if(mapping)mapping=validateSceneMap(mapping);
 const mapped=new Set(),rows=[],byIndex=new Map(),accessors=new Map(),meshBounds=new Map(),allBounds=M.emptyBounds();
 function meshBound(index){
  if(meshBounds.has(index))return meshBounds.get(index);const mesh=json.meshes?.[index],bounds=M.emptyBounds();if(!mesh||!Array.isArray(mesh.primitives))throw Error('GLB 网格引用无效');
  for(const p of mesh.primitives){const i=p.attributes?.POSITION;if(!Number.isInteger(i))throw Error('网格缺少 POSITION 属性');if(!accessors.has(i))accessors.set(i,positionBounds(json,bin,i));for(const point of M.corners(accessors.get(i)))M.include(bounds,point)}
  if(!M.validBounds(bounds))throw Error('节点网格没有可用顶点');meshBounds.set(index,bounds);return bounds;
 }
 function visit(index,parent,world,path,depth){
  if(rows.length>=1000||depth>64)throw Error('整场景最多导入 1000 个节点，层级最多 64 层');if(byIndex.has(index))throw Error('GLB 场景重复引用同一节点');
  const node=json.nodes?.[index];if(!node)throw Error('GLB 场景节点不存在');if(node.skin!==undefined)throw Error('整场景拆分暂不支持骨骼节点，请烘焙静态网格，或使用单模型导入');
  if((node.weights??json.meshes?.[node.mesh]?.weights??[]).some(n=>n!==0))throw Error('整场景拆分需要先烘焙非零形变权重');
  const nodeName=typeof node.name==='string'?node.name:'节点 '+index;if(nodeName.length>200)throw Error('节点名称超过 200 字符，请缩短后导出');
  const fullPath=[...path,nodeName],matrix=M.multiply(world,M.nodeMatrix(node));if(!M.affine(matrix))throw Error('节点世界变换无效');
  let meta=metadata(node.extras?.threebox);const matches=mapping?.nodes.filter(row=>JSON.stringify(row.path)===JSON.stringify(fullPath))??[];
  if(matches.length>1)throw Error('映射文件存在重复节点路径：'+fullPath.join(' / '));if(matches.length){const entry=matches[0];if(meta.entityId&&meta.entityId!==entry.entityId)throw Error('映射标识与 Blender 节点标识冲突：'+nodeName);meta={...meta,...metadata(entry)};mapped.add(entry)}
  const yaw=Math.hypot(matrix[0],matrix[2])>1e-10?Math.atan2(-matrix[2],matrix[0]):Math.atan2(matrix[8],matrix[10]);
  const own=node.mesh===undefined?null:meshBound(node.mesh),row={nodeIndex:index,parentIndex:parent,path:fullPath,depth,name:meta.name||nodeName,meta,matrix,yaw,own,geometry:[]};
  rows.push(row);byIndex.set(index,row);M.include(allBounds,M.transform(matrix,[0,0,0]));if(own){row.geometry.push(row);for(const p of M.corners(own))M.include(allBounds,M.transform(matrix,p))}
  for(const child of node.children||[]){visit(child,index,matrix,fullPath,depth+1);row.geometry.push(...byIndex.get(child).geometry)}
 }
 for(const root of scene.nodes)visit(root,null,M.identity(),[],0);
 if(mapping&&mapped.size!==mapping.nodes.length)throw Error('映射文件有节点路径未匹配，请检查 Blender 重命名或更新映射文件');
 const stable=new Set();for(const row of rows){if(row.meta.entityId){if(stable.has(row.meta.entityId))throw Error('整场景存在重复的稳定标识：'+row.meta.entityId);stable.add(row.meta.entityId)}
  row.identity=row.meta.entityId?'stable':'file';row.key=row.meta.entityId??'file-'+hash.slice(0,20)+'-'+row.nodeIndex;
  row.ownPose=row.own?M.poseFromBounds(row.own,row.matrix,row.yaw):null;
  const localBounds=M.emptyBounds();for(const child of row.geometry){const transform=M.multiply(M.rotation(-row.yaw),child.matrix);for(const p of M.corners(child.own))M.include(localBounds,M.transform(transform,p))}
  if(M.validBounds(localBounds)){const pose=M.poseFromBounds(localBounds,M.identity(),0);row.boundsPose={position:M.transform(M.rotation(row.yaw),pose.position),rotation:row.yaw,size:pose.size}}
  else row.boundsPose={position:M.transform(row.matrix,[0,0,0]),rotation:row.yaw,size:[1,1,1]};
  row.origin=M.transform(row.matrix,[0,0,0]);row.hasGeometry=!!row.own;delete row.geometry;delete row.own;delete row.matrix;
 }
 const warnings=[...info.warnings];if(rows.some(r=>r.identity==='file'))warnings.push('部分节点没有稳定标识。再次更新时请使用导出的场景映射文件，或在 Blender 中设置 threebox.entityId。');if(info.animations.length)warnings.push('按初始静态姿态导入，不播放 GLB 动画。');
 return {format:'3dbox-glb-scene-analysis-v1',name:name.slice(0,200),hash,metadata:info,nodes:rows,bounds:allBounds,warnings};
}

module.exports={analyzeGLBScene,validateSceneMap,positionBounds};
