'use strict';

const {readFile} = require('node:fs/promises');
const {resolve} = require('node:path');
const esbuild = require('esbuild');

const origin = 'https://42tr.github.io/3dbox4agent/';
const repo = 'https://github.com/42tr/3dbox4agent';

const cube = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36" width="36" height="36"><path fill="#152033" d="M18 1 34 10v17l-16 9L2 27V10z"/><path fill="#ff7736" d="M18 1 34 10 18 19 2 10z"/><path fill="#3974ff" d="m18 19 16-9v17l-16 9z"/><path fill="#fff" d="m10 5.5 16 9v5l-4 2.25v-5L6 7.75z"/></svg>';
const icon = (path, size = 18) => `<svg aria-hidden="true" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${path}"/></svg>`;

function metadata({zh, path, title, description, image, alt}) {
  const canonical = origin + (zh ? 'zh/' : '') + path;
  return `<title>${title}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${canonical}">
  <link rel="alternate" hreflang="en" href="${origin}${path}">
  <link rel="alternate" hreflang="zh-CN" href="${origin}zh/${path}">
  <link rel="alternate" hreflang="x-default" href="${origin}${path}">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(cube)}">
  <meta property="og:title" content="${title}">
  <meta property="og:site_name" content="3DBox">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="${zh ? 'zh_CN' : 'en_US'}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:image" content="${origin}${image}">
  <meta property="og:image:alt" content="${alt}">
  <meta property="og:image:width" content="1280">
  <meta property="og:image:height" content="640">
  <meta name="twitter:card" content="summary_large_image">`;
}

// Both demos work from file://. Keep the license texts with the embedded code.
async function viewerScript(entry, dependencies) {
  const {outputFiles} = await esbuild.build({
    entryPoints: [resolve(__dirname, entry)], bundle: true, minify: true, write: false,
    target: 'es2022', supported: {'template-literal': false}, legalComments: 'inline'
  });
  const files = ['LICENSE', ...dependencies.map(name => 'node_modules/' + name + '/LICENSE')];
  const notices = await Promise.all(files.map(file => readFile(resolve(__dirname, '..', file), 'utf8')));
  const js = '/*! 3DBox and ' + dependencies.join(', ') + '\n' + notices.join('\n') + '*/\n' + outputFiles[0].text;
  return js.replace(/<\/script/gi, '<\\/script');
}

module.exports = {origin, repo, cube, icon, metadata, viewerScript};
