'use strict';

const origin = 'https://42tr.github.io/3dbox4agent/';
const repo = 'https://github.com/42tr/3dbox4agent';

function page({zh, js, css}) {
  const t = (en, cn) => zh ? cn : en;
  const lang = t('en', 'zh-CN');
  const canonical = origin + t('', 'zh/');
  const title = t('3DBox · Can you sync two warehouse robots?', '3DBox · 你能让两辆巡检车同时作业吗？');
  const description = t(
    'Try 13 recorded dispatch strategies in a 3D warehouse. See why two agents that finish in 43 ticks can get different scores, then run the same test over MCP.',
    '在三维仓库回放中切换 13 种派车时机，看看同样在第 43 步结束的两个 Agent 为什么得分不同，再用 MCP 在本机复跑。'
  );
  const icon = (path, size = 18) => `<svg aria-hidden="true" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${path}"/></svg>`;
  const copy = icon('M9 8h11v13H9z M15 5V3H4v13h2');
  const arrow = icon('M6 18 18 6 M6 6h12v12', 16);
  const cube = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="36" height="36"><path fill="#152033" d="M18 1 34 10v17l-16 9L2 27V10z"/><path fill="#ff7736" d="M18 1 34 10 18 19 2 10z"/><path fill="#3974ff" d="m18 19 16-9v17l-16 9z"/><path fill="#fff" d="m10 5.5 16 9v5l-4 2.25v-5L6 7.75z"/></svg>';
  const toggle = `<button id="view" class="square" type="button" aria-pressed="false">${icon('m3 7 9-5 9 5-9 5z M3 12l9 5 9-5 M3 17l9 5 9-5')}<span>${t('Top view', '俯视图')}</span></button>`;
  const commands = `git clone --depth 1 ${repo}.git
cd 3dbox4agent
npm ci
npm run demo`;
  const presets = [0, 6, 12].map((delay, i) => {
    const label = t(['Together', 'Wait 6', 'Wait 12'][i], ['同时出发', '晚 6 步', '晚 12 步'][i]);
    return `<button type="button" data-delay="${delay}">${label}</button>`;
  }).join('');
  const track = (id, label) => `<div class="track ${id}"><b>${label}</b><div><i></i></div><span></span></div>`;
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f8f9fb">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${canonical}">
  <link rel="alternate" hreflang="en" href="${origin}">
  <link rel="alternate" hreflang="zh-CN" href="${origin}zh/">
  <link rel="alternate" hreflang="x-default" href="${origin}">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(cube)}">
  <meta property="og:title" content="${title}">
  <meta property="og:site_name" content="3DBox">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="${t('en_US', 'zh_CN')}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:image" content="${origin}warehouse.png">
  <meta property="og:image:alt" content="${t('Warehouse dispatch replay with two robot scan windows', '仓库双车清点回放与工作时段')}">
  <meta property="og:image:width" content="1280">
  <meta property="og:image:height" content="640">
  <meta name="twitter:card" content="summary_large_image">
  <style>${css}</style>
</head>
<body>
<header><nav class="wrap">
  <a class="brand" href="${repo}">${cube}3DBox</a>
  <span class="category">${t('Multi-agent simulation', '多智能体仿真')}</span>
  <a class="lang" id="lang" lang="${t('zh-CN', 'en')}" href="${t('zh/', '../')}">${t('中文', 'English')}</a>
  <a class="button dark github" href="${repo}">${icon('m12 2 3.1 6.4 7 .9-5.1 5 1.2 7L12 18l-6.2 3.3 1.2-7-5.1-5 7-.9z')}${t('Star on GitHub', '在 GitHub 加星')}</a>
</nav></header>
<main class="wrap">
  <section class="intro">
    <div><h1>${t('Can you sync two robots?', '你能让两辆车同时作业吗？')}</h1>
      <p>${t('The east rover has a shorter route. Delay its start so both rovers scan for at least one tick together.',
        '东车的路线更短。调整它的出发时间，让两辆车至少有一步同时清点货物。')}</p></div>
    <a class="jump" href="#local">${t('Run locally', '本机复跑')} ${icon('M12 4v16 M5 13l7 7 7-7', 16)}</a>
  </section>
  <noscript><p>${t('Enable JavaScript for the interactive replay. You can also run the experiment below.', '启用 JavaScript 查看交互回放，或用下方命令在本机复跑。')}</p></noscript>
  <section class="lab" aria-label="${t('Warehouse replay', '仓库回放')}">
    <div class="viewer">
      <div class="stage">
        <div class="hud"><span class="tag"><i></i>${t('Warehouse replay', '仓库回放')}</span>${toggle}</div>
        <div id="world">
          <canvas aria-hidden="true"></canvas>
          <div class="rover west"><b>W</b><span></span></div>
          <div class="rover east"><b>E</b><span></span></div>
        </div>
        <div class="caption" id="caption"></div>
      </div>
      <div class="controls">
        <button class="play" id="play" type="button" aria-label="${t('Play', '播放')}">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M6 3 21 12 6 21Z"/></svg>
        </button>
        <button class="square" id="restart" type="button" aria-label="${t('Restart', '从头播放')}">${icon('M4 10a8 8 0 1 1 1 7 M4 4v6h6', 20)}</button>
        <input id="time" type="range" min="0" max="43" value="20" aria-label="${t('Replay tick', '回放步数')}">
        <div class="timer">${t('Tick', '步数')} <b id="current">20</b><span> / <i id="total">43</i></span></div>
      </div>
    </div>
    <aside>
      <div class="row"><h2><label for="delay">${t('East rover delay', '东车出发延迟')}</label></h2>
        <output for="delay" id="delay-value"></output></div>
      <input type="range" id="delay" min="0" max="12" value="6" aria-describedby="result">
      <div class="presets">${presets}</div>
      <div class="row result"><h2>${t('Scan overlap', '共同清点')}</h2><span class="badge" id="verdict"></span></div>
      <div class="metrics"><strong id="overlap">4</strong> <span id="unit">${t('ticks', '步')}</span>
        <span id="finish"></span></div>
      <div class="tracks">
        ${track('west', t('West', '西车'))}
        ${track('east', t('East', '东车'))}
        <div class="scan-clock" hidden></div>
      </div>
      <p id="result" role="status"></p>
      <div class="actions">
        <button id="evidence" type="button" class="button dark">${icon('M4 4v16 M9 5l11 7-11 7z')}${t('Review scans', '回看清点')}</button>
        <button id="share" type="button" class="button">${icon('M9 14a4 4 0 0 0 6 .5l5-5A4 4 0 0 0 14.5 4L12 6.5 M15 10a4 4 0 0 0-6-.5l-5 5A4 4 0 0 0 9.5 20l2.5-2.5')}${t('Copy link', '复制链接')}</button>
      </div>
    </aside>
  </section>
  <div class="note">
    <p>${t('13 recorded runs · Seed 42 · Automatic navigation. Only time spent scanning counts.', '13 组实测回放 · 种子 42 · 平台自动导航，仅到场后的实际清点计入重叠。')}</p>
    <a href="${repo}/tree/main/examples/warehouse">${t('Inspect the data', '查看实验数据')} ${arrow}</a>
  </div>
  <div id="feedback" role="status" hidden></div>
  <section id="local">
    <div>
      <h2>${t('Run the same test locally', '在本机复现这组对照')}</h2>
      <p>${t('3DBox compares two agents over MCP and saves the evidence for each decision. This example needs Node.js 22.13+ and stable Rust. No model key or login required.',
      '3DBox 通过 MCP 对比两种策略，保留每次决策的证据。准备 Node.js 22.13+ 和稳定版 Rust 即可，无需模型密钥或登录。')}</p>
      <p>${t('Try the immediate and adaptive policies. Both finish at tick 43. Only the second passes, with four ticks of overlap.',
        '同时派车与按路程错开发车均在第 43 步结束。只有后者通过，重叠 4 步。')}</p>
      <div class="links"><a href="${repo}/blob/main/examples/evaluation/warehouse-delay.cjs">${t('Edit the policy', '修改派车策略')} ${arrow}</a>
      <a href="${repo}${t('#connect-an-agent','/blob/main/README.zh-CN.md#接入自己的-agent')}">${t('Connect an agent', '接入自己的 Agent')} ${arrow}</a></div>
    </div>
    <div class="terminal"><div><span>${t('Terminal', '终端')}</span>
      <button id="copy" class="square" type="button">${copy} ${t('Copy', '复制命令')}</button></div>
      <pre><code>${commands}</code></pre>
    </div>
  </section>
  <footer><span>3DBox · MIT</span><a href="${repo}/issues">${t('Feedback', '反馈问题')} ${arrow}</a><a href="${repo}">GitHub ${arrow}</a></footer>
</main>
<script>${js}</script>
</body>
</html>
`;
}

module.exports = {page, origin};
