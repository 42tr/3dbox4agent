'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');

class Element {
 constructor(){this.children=[];this.hidden=true;this.textContent='';this.innerHTML=''}
 replaceChildren(...items){this.children=items}
 append(...items){this.children.push(...items)}
 get options(){return this.children}
 click(){}
}

module.exports=function reportUI(start,end,globals){
 const source=fs.readFileSync('src/app.html','utf8');
 const first=source.indexOf(start),last=source.indexOf(end,first);
 assert(first>=0&&last>first);
 const elements=new Map(),document={createElement:()=>new Element()};
 function $(id){
  if(!elements.has(id))elements.set(id,new Element());
  return elements.get(id);
 }
 const handler=source.slice(source.indexOf('function reportFile('),source.indexOf('let scheduledComparison=null;'));
 vm.runInNewContext(handler+'\n'+source.slice(first,last),{$,document,formatStat:x=>String(x.mean),loadReplay:()=>{},...globals});
 return $;
};
