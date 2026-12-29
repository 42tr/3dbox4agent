import * as T from 'three';

export function pedestal(scene,size) {
  for (const [span,y,h,color] of [[size+1.4,-.58,.96,0xbaa270],[size+2,-1.21,.5,0x855834],
    [size+1,-3.2,3.6,0x295347],[size+1.4,-5.14,.35,0xd49c50],[size,-5.8,1.07,0x234c40]]) {
    const plinth=new T.Mesh(new T.BoxGeometry(span,h,span),new T.MeshStandardMaterial({color}));
    plinth.position.y=y;
    plinth.receiveShadow=true;
    scene.add(plinth);
  }
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=512;
  const ctx=canvas.getContext('2d');
  // Paint only the blurred shadow into the texture, with its caster offscreen.
  ctx.shadowColor='#183d2d';
  ctx.shadowOffsetX=512;
  ctx.shadowBlur=39;
  ctx.fillRect(58-512,58,396,396);
  const shadow=new T.Mesh(new T.PlaneGeometry(336,336),new T.MeshBasicMaterial({
    map:new T.CanvasTexture(canvas),transparent:true,opacity:.42,depthWrite:false,toneMapped:false,
  }));
  shadow.rotation.x=-Math.PI/2;
  shadow.position.set(5,-6.4,-4);
  scene.add(shadow);
}

// Keep the editable project split into separate objects, but batch repeated
// decorations in both the workbench and the standalone tour.
export function batchPlantings(garden) {
  const meshes=new Map(),batches=[];
  for (const mesh of garden.children) {
    if (!mesh.isMesh||mesh.userData.threebox?.kind!=='decoration') continue;
    if (!meshes.has(mesh.geometry)) meshes.set(mesh.geometry,[]);
    meshes.get(mesh.geometry).push(mesh);
  }
  for (const group of meshes.values()) {
    const first=group[0];
    if (group.length===1||group.some(m=>m.material!==first.material)) continue;
    const batch=new T.InstancedMesh(first.geometry,first.material,group.length);
    first.geometry.computeBoundingSphere();
    const instances=group.map((m,i)=>{
      m.updateMatrix();
      batch.setMatrixAt(i,m.matrix);
      garden.remove(m);
      return {mesh:m,bounds:m.geometry.boundingSphere.clone().applyMatrix4(m.matrix)};
    });
    batch.computeBoundingSphere();
    batches.push({batch,instances});
    garden.add(batch);
  }
  // A batch spans the entire garden. Cull individual plants in first person,
  // retaining the full set for the aerial view and the static shadow map.
  const frustum=new T.Frustum(),clip=new T.Matrix4();
  return camera=>{
    if (camera) {
      camera.updateMatrixWorld();
      frustum.setFromProjectionMatrix(clip.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    }
    for (const {batch,instances} of batches) {
      batch.count=0;
      for (const {mesh,bounds} of instances) {
        if (mesh.visible&&(!camera||frustum.intersectsSphere(bounds))) batch.setMatrixAt(batch.count++,mesh.matrix);
      }
      if (!camera) batch.computeBoundingSphere();
      batch.instanceMatrix.needsUpdate=true;
    }
  };
}
