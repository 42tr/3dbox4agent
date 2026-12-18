// The field follows the start anchor, including when multiple routes share it.
function startAnchor(doc:any){
 return doc.entities.find((e:any)=>e.id===doc.droneTraining?.startEntityId);
}
export function fieldStyle(doc:any){
 const style=startAnchor(doc)?.config?.trainingField;
 if(style==='valley'||style==='airfield')return style;
 return style?'track':'plain';
}
export function setFieldStyle(doc:any,style:string){
 const start=startAnchor(doc);
 if(!start)return;
 start.config??={};
 if(style==='plain')delete start.config.trainingField;
 else start.config.trainingField=style==='track'?true:style;
}
