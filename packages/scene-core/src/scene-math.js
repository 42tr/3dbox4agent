'use strict';

// Column-major affine matrices, matching glTF and Three.js.
const identity=()=>[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
function multiply(a,b){const out=Array(16).fill(0);for(let c=0;c<4;c++)for(let r=0;r<4;r++)for(let k=0;k<4;k++)out[c*4+r]+=a[k*4+r]*b[c*4+k];return out}
function translation(p){const m=identity();m[12]=p[0];m[13]=p[1];m[14]=p[2];return m}
function scaling(s){const m=identity();m[0]=s[0];m[5]=s[1];m[10]=s[2];return m}
function rotation(yaw){const m=identity(),c=Math.cos(yaw),s=Math.sin(yaw);m[0]=m[10]=c;m[2]=-s;m[8]=s;return m}
function transform(m,p){return [0,1,2].map(r=>m[r]*p[0]+m[4+r]*p[1]+m[8+r]*p[2]+m[12+r])}
const angle=yaw=>Math.atan2(Math.sin(yaw),Math.cos(yaw));
function affine(m){return Array.isArray(m)&&m.length===16&&m.every(Number.isFinite)&&[3,7,11].every(i=>Math.abs(m[i])<1e-9)&&Math.abs(m[15]-1)<1e-9}
function nodeMatrix(node){
 if(node.matrix!==undefined){if(node.translation!==undefined||node.rotation!==undefined||node.scale!==undefined||!affine(node.matrix))throw Error('GLB 节点矩阵无效');return node.matrix.slice()}
 const t=node.translation??[0,0,0],q=node.rotation??[0,0,0,1],s=node.scale??[1,1,1];
 if(![t,s].every(v=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite))||!Array.isArray(q)||q.length!==4||!q.every(Number.isFinite)||Math.abs(Math.hypot(...q)-1)>.001)throw Error('GLB 节点的位置、旋转或缩放无效');
 const [x,y,z,w]=q,l=Math.hypot(...q),xx=x/l,yy=y/l,zz=z/l,ww=w/l,m=identity();
 m[0]=1-2*(yy*yy+zz*zz);m[1]=2*(xx*yy+zz*ww);m[2]=2*(xx*zz-yy*ww);
 m[4]=2*(xx*yy-zz*ww);m[5]=1-2*(xx*xx+zz*zz);m[6]=2*(yy*zz+xx*ww);
 m[8]=2*(xx*zz+yy*ww);m[9]=2*(yy*zz-xx*ww);m[10]=1-2*(xx*xx+yy*yy);
 return multiply(translation(t),multiply(m,scaling(s)));
}
function emptyBounds(){return {min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]}}
function include(bounds,p){for(let i=0;i<3;i++){bounds.min[i]=Math.min(bounds.min[i],p[i]);bounds.max[i]=Math.max(bounds.max[i],p[i])}return bounds}
function corners(bounds){const out=[];for(const x of [bounds.min[0],bounds.max[0]])for(const y of [bounds.min[1],bounds.max[1]])for(const z of [bounds.min[2],bounds.max[2]])out.push([x,y,z]);return out}
const validBounds=b=>!!b&&b.min.every((n,i)=>Number.isFinite(n)&&n<=b.max[i]);
function transformedBounds(bounds,m){const out=emptyBounds();for(const p of corners(bounds))include(out,transform(m,p));return out}
function poseFromBounds(bounds,m,yaw){
 const unrotated=transformedBounds(bounds,multiply(rotation(-yaw),m));
 const size=unrotated.max.map((n,i)=>Math.max(.1,n-unrotated.min[i]));
 const pivot=[(unrotated.min[0]+unrotated.max[0])/2,unrotated.min[1],(unrotated.min[2]+unrotated.max[2])/2];
 const normal=multiply(scaling(size.map(n=>1/n)),multiply(translation(pivot.map(n=>-n)),multiply(rotation(-yaw),m)));
 return {position:transform(rotation(yaw),pivot),size,rotation:yaw,normal};
}
module.exports={identity,multiply,translation,scaling,rotation,transform,angle,affine,nodeMatrix,emptyBounds,include,corners,validBounds,transformedBounds,poseFromBounds};
