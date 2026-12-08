'use strict';
function trainingReferences(document){const t=document.droneTraining;return [t?.startEntityId,t?.finishEntityId,...(Array.isArray(t?.gates)?t.gates.map(g=>g?.entityId):[])].filter(Boolean)}
function protectTrainingReferences(document,removed){if(trainingReferences(document).some(id=>removed.has(id)))throw Error('对象被训练课程引用，请先在穿环训练配置中解除起点、终点或器材引用')}
module.exports={trainingReferences,protectTrainingReferences};
