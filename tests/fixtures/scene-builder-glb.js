'use strict';

function makeGLB(json,binary=Buffer.alloc(0)){
 const text=Buffer.from(JSON.stringify(json)),jsonLength=Math.ceil(text.length/4)*4,binLength=Math.ceil(binary.length/4)*4,total=20+jsonLength+(binLength?8+binLength:0),out=Buffer.alloc(total,0);
 out.writeUInt32LE(0x46546c67,0);out.writeUInt32LE(2,4);out.writeUInt32LE(total,8);out.writeUInt32LE(jsonLength,12);out.writeUInt32LE(0x4e4f534a,16);out.fill(32,20,20+jsonLength);text.copy(out,20);
 if(binLength){out.writeUInt32LE(binLength,20+jsonLength);out.writeUInt32LE(0x004e4942,24+jsonLength);binary.copy(out,28+jsonLength)}return new Uint8Array(out);
}
function sceneFixture({stable=true,move=0,rename=false,removeTarget=false,extra=false,reorder=false,rootYaw=.2}={}){
 const positions=[-2,0,-3,2,0,-3,-2,3,-3,2,3,-3,-2,0,3,2,0,3,-2,3,3,2,3,3],indices=[0,2,1,1,2,3,4,5,6,5,7,6,0,1,4,1,5,4,2,6,3,3,6,7,0,4,2,2,4,6,1,3,5,3,7,5];
 const binary=Buffer.alloc(positions.length*4+indices.length*2);positions.forEach((n,i)=>binary.writeFloatLE(n,i*4));indices.forEach((n,i)=>binary.writeUInt16LE(n,positions.length*4+i*2));
 const tagged=(id,kind,config)=>stable?{extras:{threebox:{version:1,entityId:id,kind,...(config?{config}:{})}}}:{};
 const nodes=[
  {name:'基地',children:[1,2,3],rotation:[0,Math.sin(rootYaw/2),0,Math.cos(rootYaw/2)],scale:[1.3,1,.7],...tagged('base','group')},
  {name:rename?'仓库新版':'仓库',mesh:0,translation:[-15+move,0,-10],rotation:[0,Math.sin(.15),0,Math.cos(.15)],...tagged('warehouse','obstacle')},
  {name:'门口作业点',translation:[15,0,10],...tagged('workpoint','waypoint')},
  {name:'运输车',translation:[10,0,-15],rotation:[0,Math.sin(-.2),0,Math.cos(-.2)],children:[4,5],...tagged('rover-root','agent',{role:'courier',label:'运输车',capabilities:['survey'],speed:1.2,mobility:'ground'})},
  {name:'车身',mesh:0,scale:[.4,.4,.4],...tagged('rover-body','decoration')},
  {name:'车轮',mesh:0,translation:[1,.2,0],scale:[.2,.2,.2],...tagged('rover-wheels','decoration')},
 ];
 if(removeTarget)nodes[0].children=nodes[0].children.filter(i=>i!==2);
 if(extra){nodes[0].children.push(nodes.length);nodes.push({name:'新设施',mesh:0,translation:[20,0,20],...tagged('extra','decoration')})}
 const json={asset:{version:'2.0',generator:'3DBox scene import test fixture'},scene:0,scenes:[{nodes:[0]}],nodes,meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],materials:[{pbrMetallicRoughness:{baseColorFactor:[.35,.65,.55,1],roughnessFactor:.8}}],buffers:[{byteLength:binary.length}],bufferViews:[{buffer:0,byteOffset:0,byteLength:positions.length*4},{buffer:0,byteOffset:positions.length*4,byteLength:indices.length*2}],accessors:[{bufferView:0,componentType:5126,count:8,type:'VEC3',min:[-2,0,-3],max:[2,3,3]},{bufferView:1,componentType:5123,count:indices.length,type:'SCALAR'}]};
 if(reorder){const order=[3,5,0,2,1,4,...(extra?[6]:[])],inverse=new Map(order.map((old,index)=>[old,index]));json.nodes=order.map(old=>({...nodes[old],...(nodes[old].children?{children:nodes[old].children.map(i=>inverse.get(i))}:{})}));json.scenes[0].nodes=[inverse.get(0)]}
 return {json,positions,bytes:makeGLB(json,binary)};
}
module.exports={makeGLB,sceneFixture};
