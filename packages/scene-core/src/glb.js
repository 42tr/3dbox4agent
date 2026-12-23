'use strict';

const MAX_ASSET_BYTES=50*1024*1024;
const MAX_TEXTURE_SIZE=4096;
const SUPPORTED_REQUIRED=new Set(['KHR_materials_unlit','KHR_texture_transform','KHR_materials_clearcoat','KHR_materials_transmission','KHR_materials_ior','KHR_materials_specular','KHR_materials_sheen','KHR_materials_emissive_strength','KHR_materials_volume','KHR_materials_iridescence','KHR_materials_anisotropy','KHR_mesh_quantization']);
function readGLB(input){
 const data=input instanceof Uint8Array?input:new Uint8Array(input);if(data.byteLength<20||data.byteLength>MAX_ASSET_BYTES)throw Error('GLB 文件大小无效，最大 50 MiB');
 const view=new DataView(data.buffer,data.byteOffset,data.byteLength);if(view.getUint32(0,true)!==0x46546c67||view.getUint32(4,true)!==2||view.getUint32(8,true)!==data.byteLength)throw Error('需要有效的 glTF 2.0 二进制 GLB 文件');
 let at=12,json,bin;while(at<data.byteLength){if(at+8>data.byteLength)throw Error('GLB 数据块截断');const n=view.getUint32(at,true),type=view.getUint32(at+4,true);at+=8;if(n%4||at+n>data.byteLength)throw Error('GLB 数据块长度无效');
  if(type===0x4e4f534a){if(json||at!==20||n>4*1024*1024)throw Error('GLB JSON 数据块无效');json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(at,at+n)).trim())}
  else if(type===0x004e4942){if(bin)throw Error('GLB 二进制数据块重复');bin=data.subarray(at,at+n)}else throw Error('不支持的 GLB 数据块');at+=n;
 }
 return {data,json,bin};
}
function inspectGLB(input){
 const {data,json,bin}=readGLB(input);
 if(!json||json.asset?.version!=='2.0')throw Error('不支持的 glTF 版本');
 for(const e of json.extensionsRequired||[])if(!SUPPORTED_REQUIRED.has(e))throw Error('当前导入器不支持所需扩展：'+e+'；请导出未压缩的 GLB');
 if((json.buffers||[]).some(b=>b.uri!==undefined)||json.buffers?.length>1||(json.images||[]).some(i=>i.uri!==undefined))throw Error('GLB 必须嵌入所有图片和缓冲数据，不能引用外部文件');
 if(json.buffers?.length&&(!bin||json.buffers[0].byteLength>bin.length||json.buffers[0].byteLength<bin.length-3))throw Error('GLB 缓冲数据长度不匹配');
 const arrays=['nodes','meshes','accessors','materials','textures','images','bufferViews'];for(const key of arrays)if(json[key]!==undefined&&(!Array.isArray(json[key])||json[key].length>(key==='nodes'?10000:20000)))throw Error('GLB '+key+' 数量超限');
 const bufferViews=json.bufferViews||[];for(const v of bufferViews)if(v.buffer!==0||!Number.isInteger(v.byteLength)||!Number.isInteger(v.byteOffset??0)||(v.byteOffset??0)<0||v.byteLength<0||!bin||(v.byteOffset??0)+v.byteLength>bin.length)throw Error('GLB 缓冲视图越界');
 let vertices=0;for(const a of json.accessors||[]){if(!Number.isInteger(a.count)||a.count<0||a.count>2_000_000)throw Error('GLB 顶点或索引数量超限');vertices+=a.count;if(a.bufferView!==undefined&&!bufferViews[a.bufferView])throw Error('GLB 属性引用无效')}
 if(vertices>8_000_000)throw Error('GLB 属性数据总量超限');
 let texturePixels=0;for(const image of json.images||[]){const b=bufferViews[image.bufferView];if(!b||!['image/png','image/jpeg'].includes(image.mimeType))throw Error('首期仅支持 GLB 内嵌 PNG 或 JPEG 纹理');const payload=bin.subarray(b.byteOffset??0,(b.byteOffset??0)+b.byteLength);const size=imageSize(payload,image.mimeType);if(size.some(n=>n<1||n>MAX_TEXTURE_SIZE))throw Error('纹理尺寸超限，单边最大 4096 像素');texturePixels+=size[0]*size[1];if(texturePixels>32*1024*1024)throw Error('纹理解码总量超过 128 MiB，请减少纹理数量或分辨率')}
 // Validate references and cycles before a browser loader traverses the hierarchy.
 const nodes=json.nodes||[],visiting=new Set(),visited=new Set(),parents=new Set();for(const node of nodes)for(const child of node.children||[]){if(parents.has(child))throw Error('GLB 节点不能属于多个父级');parents.add(child)}function visit(i){if(visiting.size>128)throw Error('GLB 节点层级过深');if(!Number.isInteger(i)||!nodes[i]||visiting.has(i))throw Error('GLB 节点引用无效或存在层级环');if(visited.has(i))return;visiting.add(i);for(const child of nodes[i].children||[])visit(child);visiting.delete(i);visited.add(i)}for(let i=0;i<nodes.length;i++)visit(i);
 const warnings=[];if((json.materials||[]).length>64)warnings.push('材质较多，建议合并以降低绘制开销');if(vertices>500000)warnings.push('模型数据较多，建议简化后用于批量实例');
 return {bytes:data.length,nodes:nodes.length,meshes:(json.meshes||[]).length,materials:(json.materials||[]).length,textures:(json.images||[]).length,accessorElements:vertices,animations:(json.animations||[]).map(a=>a.name||'未命名动画'),warnings};
}
function imageSize(data,mime){
 const v=new DataView(data.buffer,data.byteOffset,data.byteLength);
 if(mime==='image/png'){if(data.length<24||v.getUint32(0)!==0x89504e47||v.getUint32(4)!==0x0d0a1a0a||v.getUint32(12)!==0x49484452)throw Error('PNG 图片头无效');return [v.getUint32(16),v.getUint32(20)]}
 if(data.length<4||v.getUint16(0)!==0xffd8)throw Error('JPEG 图片头无效');let at=2;while(at+4<=data.length){if(data[at++]!==255)throw Error('JPEG 数据无效');let marker=data[at++];while(marker===255&&at<data.length)marker=data[at++];if(marker===0xd9||marker===0xda)break;if(marker===0x01||marker>=0xd0&&marker<=0xd7)continue;const n=v.getUint16(at);if(n<2||at+n>data.length)throw Error('JPEG 数据截断');if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){if(n<7)break;return [v.getUint16(at+5),v.getUint16(at+3)]}at+=n}throw Error('无法读取 JPEG 尺寸');
}
module.exports={inspectGLB,readGLB,imageSize,MAX_ASSET_BYTES};
