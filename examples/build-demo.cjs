'use strict';

// Publish only the two built-in examples. No workspace, server or credentials.
const fs = require('node:fs/promises');
const path = require('node:path');
const {origin, viewerScript} = require('./demo-site.cjs');
const warehouse = require('./warehouse/page.cjs');
const garden = require('./garden-maze/viewer.cjs');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.3dbox/demo');

async function build() {
  const [warehouseJS, css, gardenJS, siteStyles, project] = await Promise.all([
    viewerScript('warehouse/viewer.mjs', ['three']),
    fs.readFile(path.join(__dirname, 'warehouse/style.css'), 'utf8'),
    viewerScript('garden-maze/viewer.js', ['three', 'fflate']),
    fs.readFile(path.join(__dirname, 'garden-maze/site.css'), 'utf8'),
    fs.readFile(path.join(root, 'output/garden-maze.3dbox'), 'base64'),
  ]);
  const urls = [];
  for (const zh of [false, true]) {
    const prefix = zh ? 'zh/' : '';
    const dir = path.join(output, prefix);
    await fs.mkdir(path.join(dir, 'garden'), {recursive: true});
    await fs.writeFile(path.join(dir, 'index.html'), warehouse.page({zh, js:warehouseJS, css}));
    const tour = garden.page({zh, js:gardenJS, project, site:true, siteStyles});
    await fs.writeFile(path.join(dir, 'garden/index.html'), tour);
    urls.push(origin + prefix, origin + prefix + 'garden/');
  }
  for (const preview of ['warehouse.png', 'garden.jpg']) {
    await fs.copyFile(path.join(root, 'docs/images', preview), path.join(output, preview));
  }
  await fs.writeFile(path.join(output, 'sitemap.xml'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(url => '  <url><loc>' + url + '</loc></url>'),
    '</urlset>', ''
  ].join('\n'));
  console.log('Open ' + path.join(output, 'index.html'));
}

build().catch(error => {console.error(error); process.exitCode = 1;});
