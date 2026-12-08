'use strict';
const Core=require('../../packages/scene-core/src/index');
function trainingScene(){
 const d=Core.createDocument('training-test-scene','自建场地穿环',true);
 d.entities=[Core.entity('start','waypoint','起点',[50,0,70],[.1,.1,.1]),Core.entity('gate','waypoint','一号圆环',[50,2.45,55],[.1,.1,.1]),Core.entity('finish','waypoint','终点',[50,2.45,47],[.1,.1,.1]),Core.entity('overhead','obstacle','悬空横梁',[50,8,55],[10,.4,1])];
 d.droneTraining={format:'3dbox-scene-training-v1',courseId:'custom-00000000-0000-4000-8000-000000000001',startEntityId:'start',finishEntityId:'finish',gates:[{entityId:'gate',shape:'circle',clearance:[2.4,2.4]}],ceiling:15,finishRadius:1,drone:{radius:.25,maxSpeed:4,maxAcceleration:6,maxYawRate:1.8},takeoffHeight:2.5,timeLimitSeconds:180,countdownSeconds:0};
 return d;
}
module.exports={trainingScene};
