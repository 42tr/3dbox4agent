import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createIndustrialPark} from '../packages/console/src/industrial-park.mjs';

globalThis.document = {createElement: () => ({getContext: () => ({fillRect() {}, fillText() {}})})};

const park = createIndustrialPark(new THREE.Scene(), {modern: true});
const asphalt = 0x3a4651, lawn = 0x6f8a73;
const surfaceColors = new Set([asphalt, lawn, 0xaba89e, 0xc3b8a6]);
const surfaces = [], matrix = new THREE.Matrix4();
park.yard.updateWorldMatrix(true, true);
park.yard.traverse(mesh => {
  if (!mesh.isInstancedMesh || !surfaceColors.has(mesh.material.color.getHex())) return;
  mesh.geometry.computeBoundingBox();
  for (let index = 0; index < mesh.count; index++) {
    mesh.getMatrixAt(index, matrix);
    matrix.premultiply(mesh.matrixWorld);
    surfaces.push({color: mesh.material.color.getHex(), bounds: mesh.geometry.boundingBox.clone().applyMatrix4(matrix)});
  }
});

let overlaps = 0, plantedRoadEdges = 0;
for (const [index, a] of surfaces.entries()) {
  for (const b of surfaces.slice(index + 1)) {
    if (a.color === b.color) continue;
    const x = Math.min(a.bounds.max.x, b.bounds.max.x) - Math.max(a.bounds.min.x, b.bounds.min.x);
    const z = Math.min(a.bounds.max.z, b.bounds.max.z) - Math.max(a.bounds.min.z, b.bounds.min.z);
    if (x <= .001 || z <= .001) continue;
    overlaps++;
    assert(Math.abs(a.bounds.max.y - b.bounds.max.y) > .005,
      `overlapping surfaces ${a.color.toString(16)} and ${b.color.toString(16)} need separate top faces`);
    const planting = a.color === lawn ? a : b.color === lawn ? b : null;
    const road = a.color === asphalt ? a : b.color === asphalt ? b : null;
    if (planting && road) {
      plantedRoadEdges++;
      assert(planting.bounds.max.y > road.bounds.max.y + .01, 'planting remains above the asphalt at shared edges');
    }
  }
}
assert(overlaps > 0 && plantedRoadEdges > 0, 'checks include the intersecting ground patches and planted road edges');
console.log('Industrial ground patches keep distinct depth layers at overlapping road, yard, walkway and planting edges');
