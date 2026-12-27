'use strict';

const fs = require('node:fs');
const styles = fs.readFileSync(require.resolve('../static/deployment.css'), 'utf8');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function repositoryUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      return value.replace(/\/$/, '');
    }
  } catch {}
  return 'https://github.com/42tr/3dbox4agent';
}

function loadDeploymentInfo(filePath) {
  const info = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!info || typeof info !== 'object' || !Array.isArray(info.commits)) {
    throw new Error('Deployment info must contain a commits array');
  }
  return {...info, commits: info.commits.slice(0, 3)};
}

function renderDeploymentPage(info) {
  const repository = repositoryUrl(info.repository);
  const commits = info.commits.map((commit, index) => {
    const sha = String(commit.sha || '');
    const url = `${repository}/commit/${encodeURIComponent(sha)}`;
    const body = commit.body ? `<pre>${escapeHtml(commit.body)}</pre>` : '';
    return `<li class="commit">
      <div class="number">${index + 1}</div>
      <div class="details">
        <h3>${escapeHtml(commit.subject)}</h3>
        ${body}
        <p>${escapeHtml(commit.author)} · <time datetime="${escapeHtml(commit.authoredAt)}">${escapeHtml(commit.authoredAt)}</time></p>
        <p><code>${escapeHtml(commit.shortSha || sha.slice(0, 12))}</code> · <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">在 GitHub 查看提交 ↗</a></p>
      </div>
    </li>`;
  }).join('\n');
  const currentUrl = info.commit ? `${repository}/commit/${encodeURIComponent(info.commit)}` : repository;
  return Buffer.from(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>3dbox4agent · 当前部署版本</title>
  <style>${styles}</style>
</head>
<body><main>
  <h1>当前部署版本</h1>
  <p><a href="${escapeHtml(repository)}" target="_blank" rel="noopener noreferrer">42tr/3dbox4agent</a> · ${escapeHtml(info.branch || 'main')} 分支</p>
  <section class="current"><span>部署提交 SHA</span><a href="${escapeHtml(currentUrl)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(info.commit || '未提供')}</code></a></section>
  <h2>最近 3 次提交</h2>
  ${commits ? `<ol>${commits}</ol>` : '<p class="empty">此构建未包含提交记录。</p>'}
  <p>此页面随部署镜像生成，显示的是当前运行版本，而不是 GitHub 上的实时最新版本。<br><a href="/deployment.json">查看 JSON 数据</a> · <a href="/control/world/health">健康检查</a></p>
</main></body></html>`, 'utf8');
}

module.exports = {loadDeploymentInfo, renderDeploymentPage};
