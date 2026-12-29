// The editable scene uses a 12 m pitch and 4 m walls. Derive the optional
// walking guide from the actual obstacles, without embedding a solution.
export function gardenPaths({worldSize,obstacles,resource}) {
  const radius=.65,step=12,offset=8;
  function free(x,z) {
    return x>=radius && z>=radius && x<=worldSize-radius && z<=worldSize-radius &&
      !obstacles.some(o=>x>o.x-radius && x<o.x+o.w+radius && z>o.y-radius && z<o.y+o.h+radius);
  }
  function move(position,dx,dz) {
    // Substeps allow sliding along a wall without tunnelling at higher speeds.
    const n=Math.ceil(Math.hypot(dx,dz)/.5);
    for (let i=0;i<n;i++) {
      if (free(position.x+dx/n,position.z)) position.x+=dx/n;
      if (free(position.x,position.z+dz/n)) position.z+=dz/n;
    }
  }
  const key=(x,z)=>z*worldSize+x;
  const next=new Map(),queue=[resource.site];
  next.set(key(...resource.site),null);
  for (let i=0;i<queue.length;i++) {
    const [x,z]=queue[i];
    for (const [dx,dz] of [[step,0],[0,step],[-step,0],[0,-step]]) {
      const p=[x+dx,z+dz];
      if (next.has(key(...p)) || !free(...p) || !free(x+dx/2,z+dz/2)) continue;
      next.set(key(...p),queue[i]);
      queue.push(p);
    }
  }
  const snap=v=>Math.max(offset,Math.min(worldSize-offset,offset+step*Math.round((v-offset)/step)));
  function route(position) {
    let p=[snap(position.x),snap(position.z)];
    const path=[];
    while (p) {
      path.push(p);
      p=next.get(key(...p));
    }
    return path;
  }
  return {route,move,free};
}
