import * as THREE from 'three';
import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
import {disposeGLTF} from './asset-visual.mjs';
import {inspectGLB} from '../../../scene-core/src/glb.js';
import Core from '../../../scene-core/src/index.js';
import {localScenes} from './storage';

export const basicShapes = {
  box:      {label:'长方体', size:[8,5,6],    color:'#9db8d6'},
  cylinder: {label:'圆柱体', size:[5,8,5],    color:'#efac73'},
  sphere:   {label:'球体',   size:[6,6,6],    color:'#83ccac'},
  cone:     {label:'圆锥体', size:[6,9,6],    color:'#70b4a5'},
  wall:     {label:'墙体',   size:[12,4,0.5], color:'#c9c7bb'},
  floor:    {label:'地板',   size:[16,0.2,12],color:'#72849c'},
};

export function isBasicShape(key) {
  return typeof key==='string' && Object.hasOwn(basicShapes,key);
}

// Use ordinary GLBs so the same geometry survives templates, bundles,
// offline editing and publishing without a new renderer or scene format.
/**
 * @param {string} key
 * @param {string} [color]
 */
export async function shapeAsset(key,color) {
  if (!isBasicShape(key)) throw Error('请选择基础形状');
  const spec = basicShapes[key];
  color ??= spec.color;
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw Error('颜色无效');
  const [w,h,d] = spec.size;
  const geometry = key==='cylinder'?new THREE.CylinderGeometry(w/2,w/2,h,40)
    :key==='sphere'?new THREE.SphereGeometry(w/2,32,20)
    :key==='cone'?new THREE.ConeGeometry(w/2,h,40)
    :new THREE.BoxGeometry(w,h,d);
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({color,roughness:0.72}));
  mesh.position.y = h/2;
  mesh.name = spec.label;
  scene.add(mesh);
  try {
    const bytes = new Uint8Array(await new GLTFExporter().parseAsync(scene,{binary:true,trs:true}));
    const metadata = inspectGLB(bytes);
    const digest = await Core.digest(bytes);
    const name = spec.label+'.glb';
    await localScenes.putAsset(digest,bytes,name,metadata);
    return {digest,name,metadata,size:spec.size,shape:key,color};
  } finally {
    disposeGLTF({scene});
  }
}
