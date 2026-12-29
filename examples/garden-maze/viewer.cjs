'use strict';

const {repo, cube, metadata} = require('../demo-site.cjs');

function page({zh, project, js, site = false, siteStyles = ''}) {
  const t = (en, cn) => zh ? cn : en;
  const meta = site ? metadata({
    zh, path: 'garden/', image: 'garden.jpg',
    title: t('3DBox · Walk the Sundial Garden Maze', '3DBox · 漫游日晷花园迷宫'),
    description: t('Walk from the south gate to the north exit in a 256 m garden. Switch to a map, reveal the route, or download the same 3DBox scene to test a rover.',
      '从南门走进 256 米见方的花园，向北门出口出发。切换俯视图、查看路线，或下载同一份 3DBox 工程测试巡游车。'),
    alt: t('Aerial view of the hedge maze with a sundial fountain in the centre', '中央有日晷泉的绿篱迷宫鸟瞰图')
  }) : '<title>日晷花园迷宫</title>';
  const menu = site ? `<div id="site" role="navigation">
    <a class="brand" href="${repo}">${cube}3DBox</a>
    <a id="warehouse" href="../">${t('Warehouse replay', '仓库回放')}</a>
    <a id="lang" href="${t('../zh/garden/', '../../garden/')}" lang="${t('zh-CN', 'en')}">${t('中文', 'English')}</a>
    <a class="github" href="${repo}">GitHub ↗</a>
  </div>` : '';
  return `<!doctype html>
<html lang="${t('en', 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${meta}
<style>
  :root{--ink:#153c34;--paper:#fffef7f2;--muted:#597064;--border:1px solid #284d3822;--lift:0 3px 9px #172d2410,0 10px 30px #152b2612}
  *{box-sizing:border-box}
  body{margin:0;color:var(--ink);font:14px/1.5 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;user-select:none;overflow:hidden;background:radial-gradient(ellipse at 45% 40%,#faf8e7 0,#edf1db 54%,#cfddc9 100%)}
  [hidden]{display:none!important}
  canvas,button{touch-action:none}
  #view{display:block;width:100vw;height:calc(100dvh - var(--bar,0px));cursor:grab;outline:0}
  #view:active{cursor:grabbing}
  svg{flex:none;display:block;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
  button{font:inherit;color:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;min-height:42px;min-width:42px;padding:0 14px;background:none;border:0;border-radius:12px;white-space:nowrap}
  button:focus-visible{outline:3px solid #dd9335;outline-offset:3px}
  button:active{transform:translateY(1px)}
  @media(hover:hover){button:hover{background:#2b675616}}
  .box{display:flex;align-items:center;background:var(--paper);border:var(--border);box-shadow:var(--lift);border-radius:15px;padding:4px;gap:3px}
  .icon{padding:0}
  header,nav,#zoom,#tools,#map,#guide,#pad,#welcome,.mark,#notice{position:fixed}
  header{top:29px;left:32px;display:flex;gap:14px;align-items:center;pointer-events:none}
  .seal{width:58px;height:58px;color:#ffe5a2;background:#16463b;padding:7px;border-radius:17px;box-shadow:0 3px 5px #09251f16;stroke-width:1.65}
  h1{font:700 clamp(22px,2vw,32px)/1.25 "Songti SC","STSong","Noto Serif CJK SC",serif;margin:0;letter-spacing:.06em}
  #scale{display:block;color:var(--muted);font-size:13px;margin-top:4px;letter-spacing:.055em;font-variant-numeric:tabular-nums}
  #tools{right:30px;top:28px}
  #tools .icon,.icon{height:42px}
  #zoom{flex-direction:column;right:30px;bottom:30px;gap:1px}
  .divider{height:21px;border-left:var(--border);margin-inline:3px}
  #zoom .divider{width:28px;height:1px;background:#37503b24}
  nav{left:50%;transform:translateX(-50%);bottom:max(28px,env(safe-area-inset-bottom));padding:6px!important;font-weight:550}
  nav button{height:44px;padding:0 18px}
  button[aria-pressed=true]{background:#dcead9;color:#134d3c}
  .primary{background:#145241;color:#fffdf0}
  .primary:hover{background:#0e4135}
  .primary svg{color:#ffe293}
  #guide{bottom:37px;left:32px;color:var(--muted);display:flex;gap:8px;align-items:center;font-size:13px;pointer-events:none}
  #guide svg{width:17px}
  .closeup header:before,.closeup #guide:before{content:"";position:absolute;inset:-9px -14px;background:var(--paper);border-radius:15px;box-shadow:var(--lift);z-index:-1}
  .mark{top:0;left:0;color:white;font-weight:600;font-size:13px;letter-spacing:.04em;border-radius:8px;padding:6px 11px;box-shadow:0 2px 7px #1122183d;background:#047469;pointer-events:none}
  #north{background:#b9511e}
  .mark:after{content:"";position:absolute;background:inherit;width:10px;height:10px;transform:rotate(45deg);left:calc(50% - 5px);bottom:-4px}
  #south:after{bottom:auto;top:-4px}
  #you{position:fixed;top:0;left:0;width:16px;height:16px;border-radius:100%;background:#0061cf;border:3px solid white;box-shadow:0 0 0 6px #0061cf44,0 1px 8px #1122188c;pointer-events:none}
  #notice,#welcome{left:50%;transform:translateX(-50%);top:28px;color:white;background:#163f36eb;border-radius:13px;padding:10px 17px;max-width:90vw;text-align:center}
  #welcome{top:44%}
  #map{bottom:98px;right:28px;border-radius:15px;box-shadow:var(--lift);background:var(--paper);padding:8px;pointer-events:none}
  #map canvas{display:block;width:clamp(148px,15vw,224px);aspect-ratio:1}
  .walking{background:radial-gradient(ellipse at 69% 18%,#fffbce66 0%,transparent 28%),linear-gradient(#68bdea 0%,#cbebf6 35%,#fff7d8 55%,#ead4a8 69%)}
  .walking .aerial,body:not(.walking) .ground{display:none!important}
  .walking #view{cursor:crosshair}
  .walking #guide{color:var(--ink);background:var(--paper);padding:9px 13px;border-radius:9px;bottom:30px}
  #pad{left:24px;bottom:110px;width:112px;height:112px;border-radius:100%;background:#183d3699;border:2px solid #ffffffc5;box-shadow:var(--lift);touch-action:none}
  #pad i{position:absolute;inset:30px;border-radius:100%;background:#fffcecdd;box-shadow:0 4px 8px #19322833;pointer-events:none}
  dialog{width:min(390px,92vw);border:var(--border);border-radius:18px;box-shadow:var(--lift);background:#fffef6;color:var(--ink);padding:24px 26px;line-height:1.8}
  dialog::backdrop{background:#10363266;backdrop-filter:blur(4px)}
  dialog h2{font-size:20px;margin:0 0 14px}
  dialog p{margin:10px 0;color:#425f52}
  dialog button{width:100%;margin-top:22px}
  @media(pointer:fine){#pad{display:none}}
  @media(max-width:1080px){#guide{display:none!important}#notice{top:90px}}
  @media(max-width:680px){
    header{left:15px;top:20px;gap:9px}
    .seal{width:44px;height:44px;border-radius:13px;padding:5px}
    h1{font-size:20px}
    #scale{font-size:11px;letter-spacing:0;margin-top:2px}
    #tools{right:12px;top:18px;padding:3px;gap:0}
    #tools button{padding:0;min-width:39px}
    #tools .divider,#download span,#full{display:none}
    #zoom{right:12px;bottom:100px}
    nav{bottom:max(19px,env(safe-area-inset-bottom));gap:1px;padding:4px!important}
    nav button{padding:0 10px;font-size:13px;gap:4px;min-width:38px}
    nav svg{width:17px}
    .mark{font-size:12px;letter-spacing:0;padding:4px 9px}
    #map{right:12px;bottom:104px;padding:6px}
    #map canvas{width:min(38vw,160px)}
    #pad{left:17px}
    #notice{top:80px;white-space:nowrap;font-size:13px}
  }
  @media(max-width:370px){nav button{padding:0 8px}nav svg{display:none}}
  @media(max-height:580px){header{top:12px;left:15px}.seal{width:40px;height:40px}.mark{font-size:11px;padding:4px 6px}h1{font-size:18px}#scale{font-size:10px}#tools{top:10px;right:13px}#zoom{bottom:12px;right:13px}nav{bottom:10px}#map{right:12px;bottom:16px}#map canvas{width:122px}#pad{bottom:22px}#notice{top:12px}}
  .floor-plan{min-height:100dvh}
  .floor-plan #view{position:fixed;inset:calc(96px + var(--bar,0px)) 0 150px;width:min(92vw,100dvh - var(--bar,0px) - 246px);height:auto;margin:auto;cursor:default;box-shadow:var(--lift)}
  .floor-plan #welcome{top:auto;bottom:98px;width:min(92vw,580px);background:none;color:var(--ink);padding:0;font-weight:550;font-size:13px}
  @media(max-height:580px) and (min-width:540px) {
    .floor-plan #view{width:min(40vw,100dvh - var(--bar,0px) - 28px);inset:var(--bar,0px) 0 0}
    .floor-plan header,.floor-plan #welcome{width:calc(30vw - 28px);left:14px}
    .floor-plan .seal{display:none}
    .floor-plan #welcome{top:calc(var(--bar,0px) + 99px);bottom:auto;transform:none;text-align:left}
    .floor-plan nav{left:auto;right:14px;bottom:18px;transform:none}
  }
${site ? siteStyles : ''}
</style>
</head>
<body${site ? ' class="site"' : ''}>
${menu}
<svg style="display:none" aria-hidden="true" viewBox="0 0 24 24">
  <symbol id="orbit" viewBox="0 0 24 24"><path d="m12 2 10 6-10 6L2 8zM2 12l10 6 10-6M2 16l10 6 10-6"/></symbol>
  <symbol id="top" viewBox="0 0 24 24"><path d="M9 3H3v18h6v-6m6 6h6V3h-6v6m-6 0H3m18 6H9m0-6h6V3"/></symbol>
  <symbol id="route" viewBox="0 0 24 24"><circle cx="5" cy="18" r="3"/><circle cx="19" cy="6" r="3"/><path d="M8 18h9a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h9"/></symbol>
  <symbol id="walk" viewBox="0 0 24 24"><circle cx="14" cy="4" r="2"/><path d="m5 13 2-4 5-2 4 5 4 1M11 8l-1 6 5 3 2 5M9 16l-2 5-3 1"/></symbol>
  <symbol id="reset" viewBox="0 0 24 24"><path d="M3 11a9 9 0 1 1 3 8M3 5v6h6"/></symbol>
</svg>
<canvas id="view" aria-label="${t('3D view of Sundial Garden Maze', '日晷花园三维迷宫')}"></canvas>
<header class="aerial">
  <svg class="seal" viewBox="0 0 48 48"><circle cx="24" cy="24" r="16"/><circle cx="24" cy="24" r="5"/><path d="M24 2v12m0 20v12M2 24h12m20 0h12M9 9l8 8m14 14 8 8M9 39l8-8m14-14 8-8"/><ellipse cx="24" cy="24" rx="9" ry="20" transform="rotate(29 24 24)"/></svg>
  <div><h1>${t('Sundial Garden Maze', '日晷花园迷宫')}</h1><span id="scale">${t('256 × 256 m · 21 × 21 cells', '256 × 256 米 · 21 × 21 格')}</span></div>
</header>
<div id="north" class="mark aerial" hidden>${t('North exit', '北门 · 出口')}</div>
<div id="south" class="mark aerial" hidden>${t('South entrance', '南门 · 入口')}</div>
<div id="you" class="aerial" role="img" aria-label="${t('Your position', '漫游位置')}" hidden></div>
<div id="tools" class="box">
  <button class="icon" id="help" title="${t('Controls', '操作说明')}" aria-label="${t('Controls', '操作说明')}"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 1 1 4.3 2.1Q12 12 12 13.7M12 17h.01"/></svg></button>
  <button class="icon" id="full" title="${t('Fullscreen', '全屏')}" aria-label="${t('Fullscreen', '全屏')}"><svg viewBox="0 0 24 24"><path d="M8 3H3v5m13-5h5v5M8 21H3v-5m13 5h5v-5"/></svg></button>
  <i class="divider"></i>
  <button id="download" aria-label="${t('Download 3DBox project', '下载 3DBox 工程')}" title="${t('Download 3DBox project', '下载 3DBox 工程')}"><svg viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg><span>${t('Download project', '下载工程')}</span></button>
</div>
<div class="box aerial" id="zoom">
  <button class="icon" id="plus" aria-label="${t('Zoom in', '放大')}" title="${t('Zoom in', '放大')}"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
  <button class="icon" id="minus" aria-label="${t('Zoom out', '缩小')}" title="${t('Zoom out', '缩小')}"><svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg></button>
  <i class="divider"></i>
  <button class="icon" id="resetCamera" aria-label="${t('Reset camera', '复位视角')}" title="${t('Reset camera', '复位视角')}"><svg><use href="#reset"/></svg></button>
</div>
<div id="guide"><svg viewBox="0 0 24 24"><rect x="5" y="2" width="14" height="20" rx="7"/><path d="M12 6v4"/></svg><span class="aerial" id="aerialGuide">${t('Drag to orbit · Scroll to zoom', '拖动旋转 · 滚轮缩放')}</span><span class="ground">${t('WASD to move · Drag to turn · Shift to run', 'WASD 移动 · 拖动转向 · Shift 加速')}</span></div>
<div class="ground" id="map"><canvas id="plan" width="512" height="512" aria-label="${t('Position and heading', '位置与朝向')}"></canvas></div>
<div class="ground" id="pad" aria-label="${t('Drag the joystick to move', '拖动摇杆移动')}"><i></i></div>
<nav class="box" aria-label="${t('Explore the maze', '浏览迷宫')}">
  <button id="bird" aria-pressed="true"><svg><use href="#orbit"/></svg>${t('Orbit', '鸟瞰')}</button>
  <button id="over" aria-pressed="false"><svg><use href="#top"/></svg>${t('Map', '俯视')}</button>
  <button id="hint" aria-pressed="false"><svg><use href="#route"/></svg>${t('Route', '路线')}</button>
  <i class="divider"></i>
  <button id="enter" class="primary aerial"><svg><use href="#walk"/></svg><span>${t('Walk', '进入迷宫')}</span></button>
  <button id="start" class="primary ground"><svg><use href="#reset"/></svg>${t('Restart', '回到入口')}</button>
</nav>
<div id="notice" role="status" hidden></div>
<div id="welcome" role="status">${t('Opening the garden…', '正在打开花园…')}</div>
<dialog id="info">
  <h2>${t('Find the orange north gate', '从碧色南门到橙色北门')}</h2>
  <p>${t('Start at the green south gate. Find four flower arches and the sundial fountain on your way to the north exit. Select Route for directions from your position.', '从南门出发，穿过四座彩色花廊，途中会经过中央日晷泉。打开「路线」可查看从当前位置到出口的走法。')}</p>
  <p>${t('Drag to orbit, right-drag to pan, and scroll or pinch to zoom. North is up in the Map view.', '鸟瞰时拖动旋转，右键拖动平移，滚轮或双指缩放。俯视时上方为北。')}</p>
  <p>${t('Walk with WASD, drag to turn and hold Shift to run. The arrow keys also move and turn. On touchscreens, use the joystick to move and swipe to look around.', '漫游时用 WASD 移动，拖动画面转向，按住 Shift 加速。也可以用 ↑ ↓ 前进后退、← → 转向。触屏可拖动摇杆并滑动画面转向。')}</p>
  <p>${t('Select Orbit or press Esc to pause. A blue dot marks your position. Select Resume to keep walking.', '点「鸟瞰」或按 Esc 暂停漫游，蓝点标记当前位置。再次进入可从原处继续。')}</p>
${site ? `  <p><a href="${repo}${t('#explore-the-3d-console', '/blob/main/README.zh-CN.md#打开三维控制台')}">${t('Run a rover in this garden with 3DBox', '用 3DBox 在同一座花园里运行巡游车')} ↗</a></p>` : ''}
  <button class="primary" id="close">${t('Got it', '知道了')}</button>
</dialog>
<script type="application/octet-stream" id="project">${project}</script>
<script>${js}</script>
</body></html>`;
}

module.exports = {page};
