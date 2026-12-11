import * as THREE from 'three';

// The built-in hall uses 3D wires spaced 0.14 m apart. A repeating,
// mipmapped tile preserves the diamond pattern when viewed from across the hall.
export function simplifyHallNets(hall){
 const canvas=document.createElement('canvas');
 canvas.width=canvas.height=64;
 const ctx=canvas.getContext('2d');
 ctx.fillStyle='#000';ctx.fillRect(0,0,64,64);
 ctx.strokeStyle='#fff';
 ctx.lineWidth=canvas.width*.016/.14;
 ctx.beginPath();
 for(const shift of [-64,0,64]){
  ctx.moveTo(shift,0);ctx.lineTo(shift+64,64);
  ctx.moveTo(shift,0);ctx.lineTo(shift-64,64);
 }
 ctx.stroke();
 const texture=new THREE.CanvasTexture(canvas);
 texture.wrapS=texture.wrapT=THREE.RepeatWrapping;
 const material=new THREE.MeshBasicMaterial({alphaMap:texture,color:0xbec4bf,side:THREE.DoubleSide,transparent:true,depthWrite:false});
 material.forceSinglePass=true;
 hall.traverse(node=>{
  const id=node.userData?.threebox?.entityId;
  if(!['net-back','net-left','net-right'].includes(id))return;
  const original=node.geometry;
  original.computeBoundingBox();
  const size=original.boundingBox.getSize(new THREE.Vector3()),center=original.boundingBox.getCenter(new THREE.Vector3());
  const side=id!=='net-back',width=side?size.z:size.x;
  const panel=new THREE.PlaneGeometry(width,size.y);
  const uv=panel.attributes.uv;
  for(let i=0;i<uv.count;i++)uv.setXY(i,uv.getX(i)*width/.14,uv.getY(i)*size.y/.14);
  if(side)panel.rotateY(Math.PI/2);
  panel.translate(center.x,center.y,center.z);
  node.geometry=panel;node.material=material;original.dispose();
 });
}
