import * as THREE from 'three';

// Keep scenery in one static, vertex-coloured mesh. Both views use world coordinates.
export function landscape({size,points,lights}){
 const positions=[],colors=[],half=size/2;
 let seed=7331;
 const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
 const color=new THREE.Color();
 function tri(a,b,c,tint,shade=1){
  positions.push(...a,...b,...c);
  color.set(tint).multiplyScalar(shade);
  for(let i=0;i<3;i++)colors.push(color.r,color.g,color.b);
 }
 function quad(a,b,c,d,tint,shade){
  tri(a,b,c,tint,shade);tri(a,c,d,tint,shade);
 }
 function radial(x,y,z,r,a){
  return [x+r*Math.sin(a),y,z-r*Math.cos(a)];
 }
 function taper(x,y,z,r,top,h,tint,n=7){
  for(let i=0;i<n;i++){
   const a=i*2*Math.PI/n,b=(i+1)*2*Math.PI/n;
   const shade=.83+.23*Math.cos(a+1);
   const p=radial(x,y,z,r,a),q=radial(x,y,z,r,b);
   if(!top)tri(p,q,[x,y+h,z],tint,shade);
   else{
    const u=radial(x,y+h,z,top,a),v=radial(x,y+h,z,top,b);
    quad(p,q,v,u,tint,shade);tri(u,v,[x,y+h,z],tint,1.12);
   }
  }
 }
 // Distant ridges, with lighter facets and snow on the high peaks.
 const span=Math.max(50,half);
 taper(half,-1,half,span*3,span*3,.92,0x779967,48);
 for(let layer=0;layer<2;layer++){
  const n=layer?64:42;
  for(let i=0;i<n;i++){
   const angle=i*Math.PI*2/n,r=span*(layer?1.55:2.25);
   const h=r*(.09+random()*(layer ? .09 : .18)+.045*Math.sin(5*angle));
   const [x,,z]=radial(half,0,half,r,angle);
   const base=r*(.12+.1*random()),snow=!layer&&h>r*.205;
   const tint=layer?0x648888:0x8ca8be;
   const peak=[x+base*.42*Math.cos(i*7),h,z+base*.36*Math.sin(i*3)];
   const foot=[],ridge=[];
   for(let k=0;k<9;k++){
    const v=radial(x,-1,z,base*(1+.22*Math.sin(i+k*4)),k*2*Math.PI/9);
    foot.push(v);
    const t=(snow ? .71 : .48)+.105*Math.cos(k*5+i);
    ridge.push(v.map((value,j)=>value+(peak[j]-value)*t+(j===1?0:base*.09*Math.cos(k*3+j))));
   }
   for(let k=0;k<9;k++){
    const next=(k+1)%9,shade=.85+.2*Math.sin(k*.7+1);
    tri(foot[k],foot[next],ridge[k],tint,shade);
    tri(ridge[k],foot[next],ridge[next],tint,shade+.09);
    tri(ridge[k],ridge[next],peak,snow?0xf6fbff:tint,shade+.05);
   }
  }
 }
 function clearance(x,z){
  let nearest=Infinity;
  for(let i=1;i<points.length;i++){
   const [a,b]=points[i-1],dx=points[i][0]-a,dz=points[i][1]-b;
   const t=THREE.MathUtils.clamp(((x-a)*dx+(z-b)*dz)/(dx*dx+dz*dz||1),0,1);
   nearest=Math.min(nearest,Math.hypot(x-a-t*dx,z-b-t*dz));
  }
  return nearest;
 }
 for(let i=0;i<410;i++){
  const x=random()*size,z=random()*size,h=2.4+random()*5;
  if(clearance(x,z)<10+h*.55)continue;
  const tint=[0x316955,0x3f7960,0x46745b,0x26584e][i%4];
  for(let j=0;j<8;j++){
   const shadow=a=>[x+h*(.15+.34*Math.cos(a)),-.009,z+h*(.08+.19*Math.sin(a))];
   tri([x,-.009,z],shadow(j*Math.PI/4),shadow((j+1)*Math.PI/4),0x64875c);
  }
  taper(x,-.06,z,h*.035,h*.028,h*.35,0x665440,5);
  taper(x,h*.19,z,h*.22,0,h*.55,tint);
  taper(x,h*.4,z,h*.18,0,h*.48,tint);
  taper(x,h*.6,z,h*.13,0,h*.4,tint);
 }
 if(lights)for(let i=1;i<points.length;i++){
  const [x,z]=points[i-1],dx=points[i][0]-x,dz=points[i][1]-z;
  const distance=Math.hypot(dx,dz);
  if(distance<.01)continue;
  const count=Math.min(24,Math.ceil(distance/3));
  for(const side of [-1,1]){
   const ux=-side*dz/distance,uz=side*dx/distance;
   for(let j=1;j<=count;j++){
    const flag=j===count&&i<points.length-1;
    const a=x+dx*j/count+ux*4.05,b=z+dz*j/count+uz*4.05;
    if(clearance(a,b)<3.7||a<0||a>size||b<0||b>size)continue;
    taper(a,-.05,b,.21,.14,.32,0x314955);
    taper(a,.27,b,.14,.14,.13,0xffe6a1);
    if(!flag)continue;
    taper(a,.4,b,.045,.034,2.6,0xe3ece7);
    const edge=(w,y)=>[a+w*ux,y,b+w*uz];
    const bands=[[1.15,1.42],[2.1,2.32],[2.22,2.44],[2.42,2.64],[2.54,2.76],[3,3]];
    for(let k=1;k<bands.length;k++){
     const [y,l]=bands[k-1],[v,r]=bands[k];
     quad(edge(0,y),edge(.52+.09*(l-1.42),l),edge(.52+.09*(r-1.42),r),edge(0,v),k%2?0xe56a38:0xfff6db);
    }
   }
  }
 }
 const geometry=new THREE.BufferGeometry();
 geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
 geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
 const group=new THREE.Group();
 group.add(new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide,toneMapped:false})));
 const dome=new THREE.SphereGeometry(span*4,48,48);
 const blue=new THREE.Color(0x67afe1),skyColors=[],vertices=dome.attributes.position;
 for(let i=0;i<vertices.count;i++){
  const y=vertices.getY(i)/(span*4);
  color.set(0xffefd5).lerp(blue,THREE.MathUtils.smoothstep(y,0,.48));
  skyColors.push(color.r,color.g,color.b);
 }
 dome.setAttribute('color',new THREE.Float32BufferAttribute(skyColors,3));
 const sky=new THREE.Mesh(dome,new THREE.MeshBasicMaterial({side:THREE.BackSide,vertexColors:true,toneMapped:false,fog:false}));
 sky.position.set(half,0,half);group.add(sky);
 return group;
}
