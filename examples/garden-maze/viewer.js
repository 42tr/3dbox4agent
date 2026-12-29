import * as T from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {unzipSync,strFromU8} from 'fflate';
import {gardenPaths} from './paths.mjs';
import {pedestal,batchPlantings} from '../../packages/console/src/garden-display.js';

const byId=id=>document.getElementById(id);
const t=(en,zh)=>document.documentElement.lang==='en'?en:zh;
if (location.protocol==='file:' && byId('site')) {
  for (const id of ['warehouse','lang']) byId(id).href+='index.html';
}
const bytes=Uint8Array.from(atob(byId('project').textContent),c=>c.charCodeAt(0));
byId('project').remove();
byId('download').onclick=()=>{
  const a=document.createElement('a');
  a.download=t('garden-maze.3dbox','日晷花园迷宫.3dbox');
  a.href=URL.createObjectURL(new Blob([bytes]));
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};

// An eye-level horizon through the gates. The sky follows the camera, so
// looking up or down also moves the skyline. No external skybox is needed.
function horizon() {
  const sky=document.createElement('canvas');
  sky.width=2048;sky.height=512;
  const ctx=sky.getContext('2d');
  const gradient=ctx.createLinearGradient(0,0,0,512);
  for (const [stop,color] of [[0,'#468bcc'],[.55,'#6dbdea'],[.84,'#bde6f5'],[1,'#fff4d4']])
    gradient.addColorStop(stop,color);
  ctx.fillStyle=gradient;
  ctx.fillRect(0,0,2048,512);
  for (const [x,y,w] of [[95,371,65],[325,399,102],[523,301,62],[755,406,154],[1132,360,80],
    [1384,406,115],[1606,334,91],[1815,383,126]]) {
    ctx.fillStyle='#fffdf184';
    ctx.beginPath();
    for (const [dx,dy,rx,ry] of [[0,0,1,.088],[-.4,-.06,.36,.16],[0,-.12,.31,.25],[.42,-.04,.37,.13]]) {
      ctx.moveTo(x+(dx+rx)*w,y+dy*w);
      ctx.ellipse(x+dx*w,y+dy*w,w*rx,w*ry,0,0,Math.PI*2);
    }
    ctx.fill();
  }
  const map=new T.CanvasTexture(sky);
  map.colorSpace=T.SRGBColorSpace;
  const dome=new T.Mesh(new T.SphereGeometry(500,64,24,0,Math.PI*2,0,Math.PI/2),
    new T.MeshBasicMaterial({map,side:T.BackSide,toneMapped:false,fog:false}));
  const grass=new T.Mesh(new T.PlaneGeometry(1000,1000),new T.MeshStandardMaterial({color:0x6d963f}));
  grass.rotation.x=-Math.PI/2;
  grass.position.y=-.13;
  grass.receiveShadow=true;
  const hills=new T.InstancedMesh(new T.SphereGeometry(1,14,8),
    new T.MeshBasicMaterial({color:0x3e8e68}),36);
  for (let i=0;i<hills.count;i++) {
    const a=i*Math.PI/18;
    hills.setMatrixAt(i,new T.Matrix4().makeScale(56,22+12*Math.sin(i*2.6),58)
      .setPosition(Math.sin(a)*258,-6,Math.cos(a)*258));
  }
  const backdrop=new T.Group();
  backdrop.add(dome,grass,hills);
  return {backdrop,dome};
}

function trailMaterial() {
  const canvas=document.createElement('canvas');
  canvas.width=64;canvas.height=704;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#e3631d';
  ctx.fillRect(0,0,64,704);
  ctx.strokeStyle='#fff2bb';ctx.lineWidth=8;
  for (const y of [140,492]) {
    ctx.beginPath();
    ctx.moveTo(11,y);ctx.lineTo(32,y+54);ctx.lineTo(53,y);
    ctx.stroke();
  }
  const map=new T.CanvasTexture(canvas);
  map.colorSpace=T.SRGBColorSpace;
  return new T.MeshBasicMaterial({map,toneMapped:false});
}

// Without WebGL, offer the same hedge layout and calculated route. No GLB
// decoder, camera controls or device-specific extensions are needed.
function floorPlan(world) {
  document.body.classList.add('floor-plan');
  for (const selector of ['#zoom','#help','#full','#bird','#over','#enter','#guide','nav .divider','#tools .divider']) {
    document.querySelector(selector).hidden=true;
  }
  const canvas=byId('view');
  canvas.setAttribute('aria-label',t('Garden map. Blue marks the start, orange the exit.','花园地图，蓝点为起点，橙点为出口。'));
  canvas.width=canvas.height=1024;
  const g=canvas.getContext('2d');
  const {warehouse,site}=world.resource;
  const path=gardenPaths(world).route({x:warehouse[0],z:warehouse[1]});
  const button=byId('hint');
  function draw() {
    const scale=canvas.width/world.worldSize;
    g.setTransform(scale,0,0,scale,0,0);
    g.fillStyle='#faf6de';
    g.fillRect(0,0,world.worldSize,world.worldSize);
    g.fillStyle='#245b43';
    for (const {x,y,w,h} of world.obstacles) g.fillRect(x,y,w,h);
    if (button.getAttribute('aria-pressed')==='true') {
      g.lineWidth=2.2;
      g.lineJoin='round';
      g.strokeStyle='#d3551b';
      g.beginPath();
      for (const point of path) g.lineTo(...point);
      g.stroke();
    }
    for (const [start,color] of [[warehouse,'#005fe0'],[site,'#e35a10']]) {
      g.fillStyle=color;
      g.beginPath();
      g.arc(...start,3.4,0,2*Math.PI);
      g.fill();
    }
  }
  button.onclick=()=>{
    button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed')!=='true'));
    draw();
  };
  draw();
  byId('welcome').textContent=t('Map mode · Start at blue, exit at orange. Walk mode needs WebGL 2.',
    '平面地图 · 蓝点出发，橙点离开。三维漫游需要 WebGL 2。');
}

async function open() {
  const files=unzipSync(bytes);
  const world=JSON.parse(strFromU8(files['compiled/world.json']));
  const canvas=byId('view');
  if (!canvas.getContext('webgl2',{antialias:true,alpha:true})) return floorPlan(world);
  const {scene:garden}=await new GLTFLoader().parseAsync(Object.entries(files).find(([name])=>name.endsWith('.glb'))[1].buffer,'');
  const paths=gardenPaths(world), size=world.worldSize, half=size/2;
  const renderer=new T.WebGLRenderer({canvas,antialias:true,alpha:true});
  renderer.toneMapping=T.ACESFilmicToneMapping;
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFShadowMap;
  renderer.shadowMap.autoUpdate=false;
  const scene=new T.Scene(),sun=new T.DirectionalLight(0xffe1ab,3.05);
  scene.add(garden,new T.HemisphereLight(0xf2fbff,0xc3c9a8,1.76),sun,sun.target);
  sun.position.set(-155,245,109);
  sun.castShadow=true;
  sun.shadow.mapSize.setScalar(Math.min(innerWidth<680?2048:4096,renderer.capabilities.maxTextureSize));
  sun.shadow.normalBias=.055;
  sun.shadow.bias=-.00012;
  sun.shadow.radius=2;
  Object.assign(sun.shadow.camera,{left:-182,right:182,bottom:-182,top:182,near:5,far:550});
  sun.shadow.camera.updateProjectionMatrix();
  const rover=garden.children.find(o=>o.userData.threebox?.kind==='agent');
  const showPlantings=batchPlantings(garden);
  garden.traverse(o=>{
    if (!o.isMesh) return;
    o.castShadow=o.userData.threebox?.entityId!=='paving';
    o.receiveShadow=true;
    if (o.userData.threebox?.kind==='obstacle') o.renderOrder=-1;
    if (o.material.map) o.material.map.anisotropy=Math.min(renderer.capabilities.getMaxAnisotropy(),4);
  });
  const stand=new T.Group(),{backdrop,dome}=horizon();
  pedestal(stand,size);
  scene.add(stand,backdrop);
  const aerial=new T.OrthographicCamera(-1,1,1,-1,1,1200);
  const eye=new T.PerspectiveCamera(72,1,.08,650);
  const controls=new OrbitControls(aerial,canvas);
  controls.maxPolarAngle=Math.PI*.47;
  controls.minZoom=.67;controls.maxZoom=17;
  controls.zoomToCursor=true;
  controls.screenSpacePanning=true;
  const player={x:world.resource.warehouse[0],z:world.resource.warehouse[1],yaw:Math.PI/2,pitch:0};
  const initial={...player};
  const solid=new T.MeshBasicMaterial({color:0xe3631d,toneMapped:false});
  const arrows=trailMaterial();
  const route=new T.InstancedMesh(new T.BoxGeometry(1.2,.04,13.2),solid,441);
  route.frustumCulled=false;
  route.visible=false;
  scene.add(route);
  let mode,solved=false,visited=false,noticeTimer,frame=0,last=0,lastCell='',trail=[];
  const keys=new Set();
  const stick=new T.Vector2();
  const plan=byId('plan').getContext('2d');
  let slowFrames=0,reduceMotionCost=false;
  function pixelRatio(moving) {
    // Restore full detail immediately on stopping, including for screenshots.
    const normal=Math.min(devicePixelRatio,2);
    if (!moving||!reduceMotionCost) return normal;
    return Math.min(normal,Math.max(.5,Math.sqrt(450000/(innerWidth*innerHeight))));
  }

  function notify(message,ms=2800) {
    const box=byId('notice');
    box.textContent=message;box.hidden=false;
    clearTimeout(noticeTimer);
    if (ms) noticeTimer=setTimeout(()=>{box.hidden=true},ms);
  }
  function refreshPath() {
    const steps=paths.route(player),cell=steps[0].join();
    if (lastCell===cell) return;
    lastCell=cell;trail=steps;
    route.count=steps.length-1;
    for (let i=0;i<route.count;i++) {
      const [x,z]=steps[i],[u,v]=steps[i+1];
      route.setMatrixAt(i,new T.Matrix4().makeRotationY(Math.atan2(u-x,v-z))
        .setPosition((x+u)/2-half,.08,(z+v)/2-half));
    }
    route.instanceMatrix.needsUpdate=true;
  }
  function drawMap() {
    plan.setTransform(2,0,0,2,0,0);
    plan.fillStyle='#f3edcc';
    plan.fillRect(0,0,size,size);
    plan.fillStyle='#276048';
    for (const {x,y,w,h} of world.obstacles) plan.fillRect(x,y,w,h);
    if (route.visible) {
      plan.beginPath();
      for (const p of trail) plan.lineTo(...p);
      plan.lineWidth=2.8;plan.strokeStyle='#eb6722';plan.stroke();
    }
    plan.fillStyle='#d45c22';
    plan.fillRect(121,0,14,9);
    plan.translate(player.x,player.z);
    plan.rotate(-player.yaw);
    plan.beginPath();plan.moveTo(0,-12);plan.lineTo(8,8);plan.lineTo(0,5);plan.lineTo(-8,8);plan.closePath();
    plan.fillStyle='#0058c3';plan.fill();plan.lineWidth=2;plan.strokeStyle='#fff';plan.stroke();
  }
  let panels=[],bounds;
  const labelSizes=new Map();
  function measureHud() {
    // Measure only when the layout changes, including after a phone rotates.
    panels=Array.from(document.querySelectorAll('header,#tools,#zoom,nav'),panel=>panel.getBoundingClientRect());
    for (const id of ['north','south','you']) {
      const mark=byId(id);
      mark.hidden=false;
      labelSizes.set(id,[mark.offsetWidth/2,mark.offsetHeight]);
      mark.hidden=true;
    }
  }
  function placeLabel(id,point,dy) {
    const p=point.project(aerial), mark=byId(id);
    const x=(p.x+1)*bounds.width/2, y=bounds.top+(1-p.y)*bounds.height/2+dy;
    const [pad,height]=labelSizes.get(id);
    mark.hidden=x<pad||x>bounds.width-pad||y<bounds.top||y>bounds.bottom-height||
      panels.some(r=>x+pad+5>r.left&&x-pad-5<r.right&&y+height+5>r.top&&y-5<r.bottom);
    mark.style.transform='translate(-50%,0) translate('+x+'px,'+y+'px)';
  }
  const portrait=()=>canvas.clientWidth<canvas.clientHeight*.82;
  const birdPosition=()=>portrait()?new T.Vector3(68,426,249):new T.Vector3(282,321,346);
  let defaultPosition;
  function resize() {
    renderer.setPixelRatio(pixelRatio(false));
    bounds=canvas.getBoundingClientRect();
    const {width:w,height:h}=bounds;
    renderer.setSize(w,h,false);
    eye.aspect=w/h;
    eye.fov=w<h?88:72;
    eye.updateProjectionMatrix();
    if (mode!=='walk') measureHud();
    if (mode==='bird'&&aerial.position.distanceToSquared(defaultPosition)<1e-5) {
      defaultPosition=birdPosition();
      aerial.position.copy(defaultPosition);
      controls.update();
    }
    const top=mode==='over',mobile=w<680;
    const sx=(w-(mobile?26:100))/(top?264:portrait()?319:367);
    const sy=(h-(top?(h<580?157:222):mobile?199:148))/(top?263:portrait()?285:234);
    const scale=Math.min(sx,Math.max(.36,sy));
    const off=top?(h<580?33:24)/scale:4+(h<580?4:12)/scale;
    aerial.left=-w/(2*scale);aerial.right=-aerial.left;
    aerial.top=h/(2*scale)-off;aerial.bottom=-h/(2*scale)-off;
    aerial.updateProjectionMatrix();
    request();
  }
  function switchView(next) {
    keys.clear();clearPad();
    const walking=next==='walk';
    document.body.classList.toggle('walking',walking);
    byId('aerialGuide').textContent=next==='over'
      ? t('Drag to pan · Scroll to zoom','拖动平移 · 滚轮缩放')
      : t('Drag to orbit · Scroll to zoom','拖动旋转 · 滚轮缩放');
    for (const id of ['over','bird']) byId(id).setAttribute('aria-pressed',String(next===id));
    controls.enabled=!walking;
    controls.enableRotate=next==='bird';
    controls.mouseButtons.LEFT=next==='over'?T.MOUSE.PAN:T.MOUSE.ROTATE;
    controls.touches.ONE=next==='over'?T.TOUCH.PAN:T.TOUCH.ROTATE;
    if (mode==null||walking!==(mode==='walk')) renderer.shadowMap.needsUpdate=true;
    mode=next;
    scene.fog=walking?new T.FogExp2(0xe3f2e4,.0066):null;
    backdrop.visible=walking;
    stand.visible=!walking;
    route.material=walking?arrows:solid;
    rover.visible=!walking;
    byId('notice').hidden=true;
    if (!walking) {
      controls.target.set(0,0,0);
      defaultPosition=next==='over'?new T.Vector3(0,480,.001):birdPosition();
      aerial.position.copy(defaultPosition);
      aerial.zoom=1;
      controls.update();
      byId('enter').querySelector('span').textContent=visited?t('Resume','继续漫游'):t('Walk','进入迷宫');
    } else {
      if (solved) notify(t('You reached the north exit!','已抵达北门，走出迷宫'),0);
      else if (!visited) notify(matchMedia('(pointer:coarse)').matches
        ? t('Use the joystick to move. Swipe to turn.','左侧摇杆移动，滑动画面转向')
        : t('Walk north to the orange gate.','从南门出发，寻找橙色北门'));
      visited=true;
    }
    resize();
  }

  function update(dt) {
    const held=(...codes)=>Number(codes.some(code=>keys.has(code)));
    player.yaw+=(held('ArrowLeft')-held('ArrowRight'))*dt*2.2;
    const forward=held('KeyW','ArrowUp')-held('KeyS','ArrowDown')-stick.y;
    const right=held('KeyD')-held('KeyA')+stick.x;
    const sin=Math.sin(player.yaw),cos=Math.cos(player.yaw);
    const step=dt*(held('ShiftLeft','ShiftRight')?22:stick.length()>.92?14:7)/Math.max(1,Math.hypot(forward,right));
    paths.move(player,(right*cos-forward*sin)*step,(-forward*cos-right*sin)*step);
    eye.position.set(player.x-half,2.25,player.z-half);
    dome.position.copy(eye.position);
    eye.rotation.set(player.pitch,player.yaw,0,'YXZ');
    if (!solved&&Math.hypot(player.x-world.resource.site[0],player.z-world.resource.site[1])<4) {
      solved=true;
      notify(t('You reached the north exit!','已抵达北门，走出迷宫'),0);
    }
    if (route.visible) refreshPath();
    drawMap();
  }
  function request() {
    if (!frame) frame=requestAnimationFrame(draw);
  }
  function draw(now) {
    frame=0;
    if (renderer.shadowMap.needsUpdate) showPlantings(null);
    if (mode==='walk') {
      const moving=keys.size>0||stick.lengthSq()>0;
      slowFrames=moving&&last&&now-last>50?slowFrames+1:0;
      if (slowFrames>=3) reduceMotionCost=true;
      const ratio=pixelRatio(moving);
      if (renderer.getPixelRatio()!==ratio) renderer.setPixelRatio(ratio);
      update(last?Math.min(.12,(now-last)/1000):1/60);
      if (!renderer.shadowMap.needsUpdate) showPlantings(eye);
      renderer.render(scene,eye);
      if (moving) request();
    } else {
      document.body.classList.toggle('closeup',aerial.zoom>1.08||controls.target.lengthSq()>4);
      renderer.render(scene,aerial);
      placeLabel('north',new T.Vector3(0,17,-126),-43);
      placeLabel('south',new T.Vector3(0,0,128),12);
      if (visited) placeLabel('you',new T.Vector3(player.x-half,2,player.z-half),-8);
    }
    last=frame?now:0;
  }

  for (const id of ['bird','over']) byId(id).onclick=()=>switchView(id);
  byId('resetCamera').onclick=()=>switchView(mode);
  byId('enter').onclick=()=>switchView('walk');
  byId('start').onclick=()=>{
    Object.assign(player,initial);
    solved=false;
    switchView('walk');notify(t('Back at the south gate','已回到南门'));
  };
  byId('hint').onclick=()=>{
    route.visible=!route.visible;
    if (route.visible) refreshPath();
    byId('hint').setAttribute('aria-pressed',String(route.visible));
    request();
  };
  for (const [id,factor] of [['plus',1.32],['minus',1/1.32]]) {
    byId(id).onclick=()=>{
      aerial.zoom=T.MathUtils.clamp(aerial.zoom*factor,controls.minZoom,controls.maxZoom);
      aerial.updateProjectionMatrix();
      request();
    };
  }

  const pad=byId('pad');
  let pointer=null,dragX,dragY,thumb=null;
  function movePad(e) {
    if (thumb!==e.pointerId) return;
    const rect=pad.getBoundingClientRect();
    stick.set(e.clientX-rect.x-rect.width/2,e.clientY-rect.y-rect.height/2).multiplyScalar(1/42).clampLength(0,1);
    pad.firstElementChild.style.transform='translate('+stick.x*32+'px,'+stick.y*32+'px)';
    request();
  }
  function clearPad() {
    thumb=null;stick.set(0,0);pad.firstElementChild.style.transform='';
  }
  pad.onpointerdown=e=>{
    thumb=e.pointerId;pad.setPointerCapture(thumb);movePad(e);
  };
  pad.onpointermove=movePad;
  pad.onlostpointercapture=clearPad;
  canvas.addEventListener('pointerdown',e=>{
    if (mode!=='walk'||pointer!==null) return;
    pointer=e.pointerId;canvas.setPointerCapture(pointer);
    dragX=e.clientX;dragY=e.clientY;
  });
  canvas.addEventListener('pointermove',e=>{
    if (mode!=='walk'||pointer!==e.pointerId) return;
    player.yaw-=(e.clientX-dragX)*.006;
    player.pitch=T.MathUtils.clamp(player.pitch-(e.clientY-dragY)*.004,-1.15,1.14);
    dragX=e.clientX;dragY=e.clientY;
    request();
  });
  canvas.addEventListener('lostpointercapture',e=>{if (pointer===e.pointerId) pointer=null});
  const info=byId('info');
  function stop() {keys.clear();pointer=null;clearPad()}
  window.addEventListener('blur',stop);
  window.addEventListener('keydown',e=>{
    if (mode!=='walk'||info.open||e.metaKey||e.altKey||e.ctrlKey) return;
    if (e.key==='Escape') {switchView('bird');return}
    if (!/^(Key[WASD]|Arrow(Up|Right|Down|Left)|Shift(Left|Right))$/.test(e.code)) return;
    e.preventDefault();keys.add(e.code);request();
  });
  window.addEventListener('keyup',e=>keys.delete(e.code));
  byId('help').onclick=()=>{stop();info.showModal()};
  byId('close').onclick=()=>info.close();
  byId('full').hidden=!document.fullscreenEnabled;
  byId('full').onclick=async()=>{
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {notify(t('Fullscreen is unavailable','浏览器未允许全屏显示'))}
  };
  document.addEventListener('fullscreenchange',()=>{
    const button=byId('full');
    button.title=document.fullscreenElement?t('Exit fullscreen','退出全屏'):t('Fullscreen','全屏');
    button.setAttribute('aria-label',button.title);
  });
  window.addEventListener('resize',resize);
  canvas.addEventListener('webglcontextrestored',()=>{renderer.shadowMap.needsUpdate=true;request()});
  controls.addEventListener('change',request);
  byId('welcome').hidden=true;
  switchView('bird');
}
open().catch(error=>{
  console.error(error);
  byId('welcome').textContent=t('Could not open the 3D view. Download the project to open it in 3DBox.',
    '三维预览未能打开。请用支持 WebGL 2 的浏览器打开，或下载工程到 3DBox 查看。');
});
