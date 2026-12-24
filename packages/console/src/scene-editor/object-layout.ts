import Core from '../../../scene-core/src/index.js';
import {extent} from '../../../scene-core/src/templates.js';

// Scene entities use world coordinates. Adding or removing a parent changes
// only the hierarchy. Match the bottom-center pivot used by object templates.
export function groupSelection(doc:any,ids:string[],id:string){
  const index=Core.buildHierarchyIndex(doc);
  const roots=ids.map(key=>index.byId.get(key));
  if(roots.length<2||roots.some(e=>!e))throw Error('请先选择至少两个对象');
  const parentId=roots[0].parentId;
  if(roots.some(e=>e.parentId!==parentId))throw Error('请先选择同一父级下的对象');
  const all=ids.flatMap(key=>[key,...index.descendants(key)]);
  if(all.some(key=>index.isLocked(key)))throw Error('所选范围包含锁定对象，请先解锁');
  const {min,max}=extent(all.map(key=>index.byId.get(key)));
  const position=[(min[0]+max[0])/2,min[1],(min[2]+max[2])/2];
  const size=max.map((v:number,i:number)=>Math.max(.1,v-min[i]));
  const number=doc.entities.filter((e:any)=>e.kind==='group').length+1;
  const group=Core.entity(id,'group','对象组 '+number,position,size);
  doc.entities.push(parentId?{...group,parentId}:group);
  for(const e of roots)e.parentId=id;
  doc.format=Core.HIERARCHY_FORMAT;
  Core.validateDocument(doc);
}

export function ungroupSelection(doc:any,id:string){
  const index=Core.buildHierarchyIndex(doc),group=index.byId.get(id);
  if(group?.kind!=='group'||group.importSource||group.assetId)throw Error('请选择独立对象组');
  if(index.isLocked(id)||index.descendants(id).some((key:string)=>index.isLocked(key)))throw Error('组内有锁定对象，请先解锁');
  const children=doc.entities.filter((e:any)=>e.parentId===id);
  for(const child of children){
    if(group.parentId)child.parentId=group.parentId;
    else delete child.parentId;
    if(group.hidden)child.hidden=true;
  }
  // Standard reference checks still protect a group used by tasks or routes.
  Core.deleteEntities(doc,[id]);
  return children.map((e:any)=>e.id);
}

// Palette clicks should be useful even without a 3D context. Try the view
// center first, then nearby free space. Dragging always uses the drop point.
export function freePosition(doc:any,size:number[],center?:number[]|null) {
  const side=doc.world.worldSize;
  const [width,,depth]=size;
  const x=center?.[0]??side/2, z=center?.[2]??side/2;
  const footprints=doc.entities.filter((e:any)=>e.kind!=='group'&&!e.hidden).map(Core.bounds);
  const clamp=(n:number,span:number)=>span>=side?side/2:Math.min(side-span/2,Math.max(span/2,n));
  const startX=clamp(x,width), startZ=clamp(z,depth);
  const clear=(a:number,b:number)=>footprints.every((f:any)=>
    a+width/2<=f.x || a-width/2>=f.x+f.w || b+depth/2<=f.y || b-depth/2>=f.y+f.h);
  if(clear(startX,startZ))return [startX,0,startZ];
  const step=Math.max(1,Math.ceil(Math.min(width,depth)/2),Math.ceil(side/50));
  for(let radius=step;radius<=side;radius+=step){
    for(let offset=0;offset<=radius;offset+=step){
      for(const sign of offset?[1,-1]:[1]){
        const n=offset*sign;
        for(const [dx,dz] of [[radius,n],[-radius,n],[n,radius],[n,-radius]]){
          const a=startX+dx,b=startZ+dz;
          if(a<width/2||b<depth/2||a+width/2>side||b+depth/2>side)continue;
          if(clear(a,b))return [a,0,b];
        }
      }
    }
  }
  return [startX,0,startZ];
}
