'use strict';
const clone=x=>JSON.parse(JSON.stringify(x));
function sensorDefaults(){return {format:'3dbox-drone-sensors-v1',seed:1,resolution:[96,64],fov:80,range:50,mount:[0,0,-.3],yaw:0,pitch:0,updateEveryTicks:2,latencyTicks:0,dropProbability:0,positionNoise:0,depthNoise:0,rgbNoise:0}}
function validateExtensions(settings){
 const out={},fail=()=>{throw Error('训练扩展配置无效，请检查导航、飞行模型和传感器参数')};
 if(settings.navigation!==undefined){if(settings.navigation!=='astar-3d-v1')fail();out.navigation=settings.navigation}
 if(settings.flightModel!==undefined){if(settings.flightModel!=='multirotor-dynamics-v1')fail();out.flightModel=settings.flightModel}
 if(settings.sensors!==undefined){const s=settings.sensors,d=sensorDefaults(),finite=(n,a,b)=>typeof n==='number'&&Number.isFinite(n)&&n>=a&&n<=b,integer=(n,a,b)=>Number.isInteger(n)&&finite(n,a,b);
  if(!s||Array.isArray(s)||Object.keys(s).some(k=>!(k in d))||Object.keys(d).some(k=>s[k]===undefined)||s.format!==d.format||!integer(s.seed,0,4294967295)||!Array.isArray(s.resolution)||s.resolution.length!==2||s.resolution.some(n=>!integer(n,16,160))||!finite(s.fov,30,120)||!finite(s.range,1,100)||!Array.isArray(s.mount)||s.mount.length!==3||s.mount.some(n=>!finite(n,-1,1))||!finite(s.yaw,-180,180)||!finite(s.pitch,-80,80)||!integer(s.updateEveryTicks,1,100)||!integer(s.latencyTicks,0,100)||!finite(s.dropProbability,0,.95)||!finite(s.positionNoise,0,2)||!finite(s.depthNoise,0,1)||!finite(s.rgbNoise,0,32))fail();out.sensors=clone(s);
 }
 return out;
}
module.exports={sensorDefaults,validateExtensions};
