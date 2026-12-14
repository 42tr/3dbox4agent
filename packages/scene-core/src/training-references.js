'use strict';
const {routes,routeName}=require('./training-routes');
function references(t){return [t.startEntityId,t.finishEntityId,...(Array.isArray(t.gates)?t.gates.map(g=>g?.entityId):[])].filter(Boolean)}
function trainingReferences(document){return routes(document).flatMap(references)}
function protectTrainingReferences(document,removed){
 for(const t of routes(document)){
  if(references(t).some(id=>removed.has(id)))throw Error('对象被训练课程引用，请先在「'+routeName(t)+'」中解除起点、终点或器材引用');
 }
}
module.exports={trainingReferences,protectTrainingReferences};
