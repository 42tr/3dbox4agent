'use strict';

// Build self-contained, localized HTML. No backend, third-party requests,
// user archives or secrets are needed to host the replay.
const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');
const {page, origin} = require('./page.cjs');
const root = path.resolve(__dirname, '../..');
const output = path.join(root, '.3dbox/demo');

async function build() {
  const {outputFiles} = await esbuild.build({
    entryPoints: [path.join(__dirname, 'viewer.mjs')],
    bundle: true, minify: true, write: false, target: 'es2022', legalComments: 'inline'
  });
  const css = await fs.readFile(path.join(__dirname, 'style.css'), 'utf8');
  const licenses = await Promise.all(['LICENSE', 'node_modules/three/LICENSE'].map(file =>
    fs.readFile(path.join(root, file), 'utf8')));
  const script = outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const js = '/*! 3DBox and Three.js\n' + licenses.join('\n') + '*/\n' + script;

  await fs.mkdir(path.join(output, 'zh'), {recursive: true});
  for (const zh of [false, true]) {
    const html = page({zh, js, css});
    await fs.writeFile(path.join(output, zh ? 'zh/index.html' : 'index.html'), html);
  }
  await fs.copyFile(path.join(root, 'docs/images/warehouse.png'), path.join(output, 'warehouse.png'));
  await fs.writeFile(path.join(output, 'sitemap.xml'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...[origin, origin + 'zh/'].map(url => '  <url><loc>' + url + '</loc></url>'),
    '</urlset>', ''
  ].join('\n'));
  console.log('Open ' + path.join(output, 'index.html'));
}

build().catch(error => {console.error(error); process.exitCode = 1;});
