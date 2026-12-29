import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';

const pi = Math.PI;
const ivory = 0xffe4af, sandstone = 0xc88e56, gold = 0xffb62e, bronze = 0x8e5329;
const slate = 0x193f48, copper = 0x23746e, water = 0x32bfca;

// Two seamless, locally painted tiles keep the scene portable at walking scale.
function tile(size, paint) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  let seed = 139;
  const random = () => ((seed = (Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
  paint(ctx, random);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.userData.mimeType = 'image/jpeg';
  texture.anisotropy = 4;
  return texture;
}

export function paving(size) {
  const map = tile(768, (ctx, random) => {
    ctx.fillStyle = '#a68b68';
    ctx.fillRect(0, 0, 768, 768);
    for (let row = 0; row < 16; row++) {
      for (let x = -(row % 2) * 48; x < 768; x += 96) {
        const y = row * 48;
        ctx.fillStyle = '#f2daac';
        ctx.fillRect(x, y, 95, 47);
        ctx.fillStyle = ['#dbbf95','#dabe92','#e1c59d','#dac09a','#e5cda9'][Math.floor(random()*5)];
        ctx.fillRect(x + 1, y + 1, 94, 46);
      }
    }
    for (let i = 0; i < 38000; i++) {
      ctx.fillStyle = random() < .5 ? '#8e643022' : '#fff6d636';
      ctx.fillRect(random()*768, random()*768, 1+random()*3, 1+random()*2);
    }
  });
  const geometry = new THREE.BoxGeometry(size,.1,size).translate(0,-.05,0);
  const uv = geometry.attributes.uv;
  for (let i=0; i<uv.count; i++) uv.setXY(i,uv.getX(i)*size/12,uv.getY(i)*size/12);
  return new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({map,roughness:1}));
}

export function foliage() {
  const map = tile(512, (ctx, random) => {
    ctx.fillStyle = '#a8b6a2';
    ctx.fillRect(0,0,512,512);
    // Overlap clusters at both edges to hide the repeat on long hedges.
    for (let i=0; i<1050; i++) {
      const cx=random()*512, cy=random()*512, shade=random()*.28;
      for (let j=0; j<18; j++) {
        const x=cx+(random()-.5)*43, y=cy+(random()-.5)*35;
        const r=2.3+random()*4.5, angle=random()*pi;
        const light=Math.floor(115+shade*225+random()*80);
        ctx.fillStyle='rgb('+light+','+(light+8)+','+(light-8)+')';
        // Wrapped leaves keep the noise continuous across neighbouring tiles.
        for (const dx of [0, x<8 ? 512 : -512]) for (const dy of [0, y<8 ? 512 : -512]) {
          if (x+dx < -8 || x+dx>520 || y+dy < -8 || y+dy>520) continue;
          ctx.beginPath();
          ctx.ellipse(x+dx,y+dy,r,r*.54,angle,0,2*pi);
          ctx.fill();
        }
      }
    }
    // Plain texels for the stone footing on the same mesh.
    ctx.fillStyle = 'white';
    ctx.fillRect(0,0,6,6);
  });
  return new THREE.MeshStandardMaterial({vertexColors:true,map,roughness:.93});
}

// A bevelled hedge, with colour baked into its section. Each straight run
// uses one draw call and the very same footprint as its World obstacle.
export function hedge([width,height,depth]) {
  const H = height - (depth>width ? .04 : 0); // clear the crown at crossings
  const edges = [
    [0,0,0x716955],[.26,0,0xbca272],[.28,.06,0x796a53],
    [.39,.06,0xfbd591],[.46,.11,0xf6d7a6],
    [.46,.15,0x16492f],[1.1,.11,0x20784c],[H-.56,.10,0x3d975a],
    [H-.14,.28,0x72bc52],[H,.58,0x92c956],
  ];
  const positions=[], colors=[], uvs=[], indices=[];
  function vertex(x,y,z,color,u,v) {
    positions.push(x,y,z);
    colors.push(...new THREE.Color(color).toArray());
    uvs.push(u,v);
  }
  const w=width/2, d=depth/2;
  for (let side=0;side<4;side++) {
    const across=side%2===0, sign=side<2 ? 1 : -1;
    const length=across?width:depth;
    for (let j=1;j<edges.length;j++) {
      const base=positions.length/3;
      for (const [y,inset,color] of [edges[j-1],edges[j]]) {
        for (const k of [-1,1]) {
          vertex((w-inset)*sign*(across?k:1),y,(d-inset)*sign*(across?1:-k),color,
            j<=5 ? .005 : k*(length/2-inset)/5, j<=5 ? .995 : y/5);
        }
      }
      indices.push(base,base+1,base+2,base+1,base+3,base+2);
    }
  }
  const base=positions.length/3;
  for (const x of [-w+.58,w-.58]) for (const z of [-d+.58,d-.58]) {
    vertex(x,H,z,edges.at(-1)[2],x/5,z/5);
  }
  indices.push(base,base+1,base+2,base+1,base+3,base+2);
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  geometry.setAttribute('uv',new THREE.Float32BufferAttribute(uvs,2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

// Batch the details of each independently movable object. All pieces share a
// vertex-colour material, even the small metal trim and the flower clusters.
class Parts {
  shapes=[];
  add(g,color,x,y,z,rx=0,ry=0,rz=0) {
    g.deleteAttribute('uv');
    g.rotateZ(rz).rotateX(rx).rotateY(ry).translate(x,y,z);
    const attr = new THREE.Uint8BufferAttribute(new Uint8Array(g.attributes.position.count*3),3,true);
    const c = new THREE.Color(color);
    for (let i=0;i<attr.count;i++) attr.setXYZ(i,c.r,c.g,c.b);
    g.setAttribute('color',attr);
    this.shapes.push(g);
  }
  box(color,x,y,z,w,h,d,angle=0) {
    this.add(new THREE.BoxGeometry(w,h,d),color,x,y,z,0,angle);
  }
  drum(color,x,y,z,base,top,h,sides=12,angle=0) {
    this.add(new THREE.CylinderGeometry(top,base,h,sides),color,x,y,z,0,angle);
  }
  ball(color,x,y,z,r,h=r) {
    this.add(new THREE.SphereGeometry(r,8,6).scale(1,h/r,1),color,x,y,z);
  }
  ring(color,x,y,z,r,t,tilt=pi/2,yaw=0,arc=2*pi) {
    this.add(new THREE.TorusGeometry(r,t,6,32,arc),color,x,y,z,tilt,yaw);
  }
  finish() {
    const geometry=mergeGeometries(this.shapes);
    for (const shape of this.shapes) shape.dispose();
    return geometry;
  }
}

export function medallion(color) {
  const p=new Parts();
  p.drum(bronze,0,.035,0,3.83,3.83,.07,32);
  p.drum(ivory,0,.075,0,3.62,3.62,.02,32);
  p.drum(color,0,.09,0,3.25,3.25,.015,32);
  for (const angle of [0,pi/4]) p.box(ivory,0,.105+angle*.003,0,3.95,.01,3.95,angle);
  p.drum(color,0,.117,0,1.52,1.52,.012,16);
  p.drum(gold,0,.13,0,.84,.84,.02,8);
  return p.finish();
}

export function sundial() {
  const p=new Parts();
  p.box(sandstone,0,.34,0,16,.68,16);
  p.box(ivory,0,.74,0,16,.17,16);
  p.drum(slate,0,.91,0,7.85,7.72,.26,36);
  p.drum(water,0,1.06,0,7.28,7.28,.12,36);
  p.ring(ivory,0,1.14,0,7.49,.25);
  p.ring(0x85e2d8,0,1.12,0,5.35,.066);
  for (let i=0;i<24;i++) {
    const a=i*pi/12;
    p.box(i%3===0?gold:ivory,6.61*Math.sin(a),1.15,6.61*Math.cos(a),.18,.085,i%3===0?1.14:.6,a);
  }
  for (const x of [-6.6,6.6]) for (const z of [-6.6,6.6]) {
    p.drum(bronze,x,1.17,z,1,.84,.74,8);
    p.ball(0x297b54,x,1.98,z,1.21,1.34);
  }
  p.drum(ivory,0,1.36,0,3.65,3.32,.65,24);
  p.drum(copper,0,2.23,0,2.71,1.64,1.23,12);
  p.drum(gold,0,3,0,2.46,2.46,.36,24);
  p.drum(slate,0,3.41,0,1.9,1.5,.48,16);
  p.ring(bronze,0,8.2,0,4.62,.25,0,pi/4);
  p.ring(gold,0,8.2,0,4.24,.22,-.43,-pi/4);
  p.ring(gold,0,8.2,0,4.62,.24,pi/2.75,pi/4);
  p.add(new THREE.CylinderGeometry(.13,.19,10.2,8),bronze,0,8.2,0,0,pi/4,.58);
  p.ball(0xffbd23,0,8.2,0,1.94);
  const tip=5.1*Math.sin(.58)/Math.sqrt(2);
  p.ball(gold,-tip,8.2+5.1*Math.cos(.58),tip,.35);
  return p.finish();
}

function spire(p,x,z,y,color) {
  p.box(ivory,x,y+.48,z,3.2,.96,3.2);
  p.box(bronze,x,y+1,z,3.6,.19,3.6);
  p.drum(color,x,y+2.72,z,2.64,.49,3.34,4,pi/4);
  p.drum(gold,x,y+4.96,z,.39,.04,1.32,8);
  p.ball(gold,x,y+4.45,z,.4);
}

// All gate columns stand over solid hedge. Nothing spans the road below
// the spring of the arch, so the physical passage stays eight metres wide.
export function gate(color,main=false) {
  const p=new Parts();
  const y=main?6.6:4.92;
  for (const x of [-5.76,5.76]) {
    p.box(sandstone,x,y*.5,0,3.33,y,3.5);
    p.box(ivory,x,y*.5,0,3.13,y,3.92);
    p.box(bronze,x,y+.08,0,3.46,.36,4);
    p.box(ivory,x,y+.4,0,3.46,.42,4);
    for (const sign of [-1,1]) {
      p.box(color,x,y*.54,sign*1.97,1.94,y*.75,.05);
      p.add(new THREE.BoxGeometry(.86,.86,.05),gold,x,y*.72,sign*2.01,0,0,pi/4);
      p.box(ivory,x,y*.316,sign*2.01,.18,y*.22,.05);
    }
    const side=Math.sign(x);
    p.box(color,side*4.08,y*.52,0,.045,y*.68,1.9);
    p.add(new THREE.BoxGeometry(.04,.86,.86),gold,side*4.04,y*.62,0,pi/4);
    p.add(new THREE.BoxGeometry(.04,.44,.44),ivory,side*4.04,y*.35,0,pi/4);
    if (main) spire(p,x,0,y+.56,color);
    else {
      p.drum(color,x,y+1.28,0,2.45,.65,1.4,4,pi/4);
      p.ball(gold,x,y+2.13,0,.4);
    }
  }
  p.ring(ivory,0,y,0,5.23,.95,0,0,pi);
  for (const z of [-.78,.78]) p.ring(gold,0,y,z,5.24,.19,0,0,pi);
  if (main) {
    p.box(slate,0,y+5.83,0,14.2,1.55,2.4);
    p.box(gold,0,y+6.66,0,15.2,.22,3.22);
    p.box(color,0,y+7.04,0,14.53,.58,2.85);
    for (const z of [-1.32,1.32]) {
      p.add(new THREE.CylinderGeometry(1.7,1.7,.34,16),gold,0,y+6.34,z,pi/2);
      p.add(new THREE.CylinderGeometry(1.46,1.46,.45,16),color,0,y+6.34,z,pi/2);
      p.add(new THREE.BoxGeometry(1.27,1.27,.55),ivory,0,y+6.34,z,0,0,pi/4);
    }
    p.drum(gold,0,y+9.1,0,.18,.13,3.85);
    p.box(color,1.93,y+9.73,0,3.78,2.22,.18);
    p.box(ivory,2.7,y+9.73,0,.19,2.23,.22);
    p.ball(gold,0,y+11.16,0,.29);
  } else {
    for (let i=0;i<=18;i++) {
      const a=pi*i/18;
      const x=5.98*Math.cos(a), h=y+5.98*Math.sin(a);
      p.ball(i%2?0x27643c:0x44833f,x,h,0,.89,.84);
      for (const z of [-.65,.65]) {
        p.ball(i%4?color:ivory,x,h,z,.5);
        p.ball(i%4?ivory:color,x+.4,h-.2,z,.25);
      }
    }
    p.ring(gold,0,y+6.97,0,1.06,.15,0);
    p.ball(color,0,y+6.97,0,.67);
  }
  return p.finish();
}

export function cypress() {
  const p=new Parts();
  p.drum(0x4a5736,0,1.52,0,.36,.24,3,8);
  p.ball(0x155548,0,4.35,0,1.66,2.66);
  p.ball(0x217750,0,5.89,0,1.58,2.7);
  p.ball(0x3d9050,0,7.58,0,1.23,2.28);
  p.ball(0x68a349,0,8.98,0,.76,1.8);
  return p.finish();
}

// The canopy is high enough to walk under. Its trunk is planted on a
// solid hedge, so even the wider crowns don't change the navigation mesh.
export function floweringTree([shade,base,light]) {
  const p=new Parts();
  p.drum(0x73472d,0,4.28,0,.57,.24,8.56,8);
  for (let i=0;i<5;i++) {
    const a=i*2*pi/5, x=Math.sin(a),z=Math.cos(a);
    p.add(new THREE.CylinderGeometry(.14,.22,3.85,6),0x87573c,x,7.69,z,.58,a);
    p.ball(shade,x*1.68,9.12+i%2*.43,z*1.68,2.25,2.02);
    p.ball(base,x*2.02,9.95+i%2*.54,z*2.02,2.16,1.88);
    p.ball(light,x*2.06-.34,11+i%2*.49,z*2.06,1.38,1.28);
  }
  p.ball(base,0,11.4,0,2.96,2.37);
  p.ball(light,-.43,12.4,.32,2.38,1.85);
  return p.finish();
}

// One repeated sprig on both sides of a long hedge. The flowers never
// extend into the centre of the walkway, even near a junction.
export function garland(color) {
  const p=new Parts();
  function bud(c,x,y,z,w,h,d) {
    p.add(new THREE.SphereGeometry(1,5,3).scale(w,h,d),c,x,y,z);
  }
  for (const sign of [-1,1]) {
    for (let i=0;i<7;i++) {
      const x=i*.68-2.04, h=[.22,.46,.84,.41,.25,.59,.16][i];
      bud(i%2?0x438134:0x5a9d35,x,-h*.46,sign*1.76,.62,.41+h,.49);
      bud(i%3?color:ivory,x-.15,.11-h*.28,sign*2.09,.34,.36,.29);
      if (i%3) bud(i%2?ivory:color,x+.24,-h,sign*2.13,.25,.24,.21);
    }
  }
  return p.finish().translate(0,1.6,0);
}

export function lamp() {
  const p=new Parts();
  p.box(sandstone,0,.22,0,1.45,.44,1.45);
  p.box(ivory,0,.59,0,1.18,.34,1.18);
  p.drum(slate,0,1.28,0,.53,.36,1,8);
  p.box(gold,0,1.94,0,1.48,.22,1.48);
  p.box(0xffed9e,0,2.76,0,1.12,1.45,1.12);
  for (const x of [-.58,.58]) for (const z of [-.58,.58]) p.box(slate,x,2.76,z,.13,1.45,.13);
  p.drum(copper,0,3.83,0,1.38,.21,.83,4,pi/4);
  p.ball(gold,0,4.34,0,.23);
  return p.finish();
}

export function turret() {
  const p=new Parts();
  p.box(sandstone,0,3.38,0,3.8,6.76,3.8);
  p.box(ivory,0,6.93,0,3.95,.42,3.95);
  p.box(slate,0,7.34,0,3.41,.5,3.41);
  for (const x of [-1.27,1.27]) for (const z of [-1.27,1.27]) {
    p.drum(ivory,x,8.95,z,.29,.22,2.96,8);
  }
  spire(p,0,0,10.29,copper);
  return p.finish();
}

export function rover() {
  const p=new Parts();
  for (const x of [-.91,.91]) for (const z of [-.95,.95]) {
    p.add(new THREE.CylinderGeometry(.46,.46,.4,12),0x172d34,x,.46,z,pi/2);
    p.add(new THREE.CylinderGeometry(.23,.23,.44,12),gold,x,.46,z,pi/2);
  }
  p.box(slate,0,.56,0,2.96,.57,1.64);
  p.box(0xff9a26,0,.98,0,3,.42,1.87);
  p.box(0x1e4657,-.19,1.45,0,1.72,.63,1.52);
  p.box(ivory,-.19,1.85,0,1.99,.2,1.73);
  p.drum(0x0c5868,-.19,2.09,0,.4,.35,.28);
  p.drum(0x4de6df,-.19,2.31,0,.32,.32,.16);
  for (const z of [-.54,.54]) p.box(0xffedaf,1.51,.95,z,.06,.23,.48);
  return p.finish();
}
