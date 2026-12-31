import {useLayoutEffect,useState} from 'react';
import {randomUUID} from '../../scene-core/src/browser-crypto.js';

const validId=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// A draft keeps its React key when the server assigns the invitation ID, so
// clipboard fallback, pending actions and timers stay with the right card.
export type Receipt={key:string;id:string};
const draft=():Receipt=>({key:randomUUID(),id:''});
const memory=new Map<string,string[]>();
function readReceipts(key:string):string[]{
  if(!key)return [];
  if(memory.has(key))return memory.get(key)!;
  try{
    const saved=sessionStorage.getItem(key);
    if(!saved)return [];
    if(validId.test(saved))return [saved]; // Single receipt from older versions.
    const ids=JSON.parse(saved);
    return Array.isArray(ids)?[...new Set(ids.filter(id=>typeof id==='string'&&validId.test(id)))]:[];
  }catch{return []}
}

export function useReceipts(storage:string){
  const [rows,setRows]=useState<Receipt[]>(()=>{
    const ids=readReceipts(storage);
    return ids.length?ids.map(id=>({key:id,id})):[draft()];
  });
  useLayoutEffect(()=>{
    if(!storage)return;
    const ids=rows.map(r=>r.id).filter(Boolean);
    try{
      if(ids.length)sessionStorage.setItem(storage,JSON.stringify(ids));
      else sessionStorage.removeItem(storage);
      memory.delete(storage);
    }catch{memory.set(storage,ids)}
  },[storage,rows]);
  function save(row:Receipt,id:string){
    setRows(list=>list.map(r=>r.key===row.key?{...r,id}:r));
  }
  function remove(row:Receipt){
    setRows(list=>list.length===1?[draft()]:list.filter(r=>r.key!==row.key));
  }
  function add(){
    setRows(list=>list[0].id?[draft(),...list]:list);
  }
  const preparing=!rows[0].id;
  return {rows,save,remove,add,preparing,count:rows.length-(preparing?1:0)};
}
