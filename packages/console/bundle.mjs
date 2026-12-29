// Only the lunar renderer opts in to external files. The hall editor, training
// viewer and other inline consumers retain their data URLs.
import {build} from 'esbuild';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const src = fileURLToPath(new URL('./src/', import.meta.url));
const lunar = path.join(src, 'lunar-environment.js');
await build({
  entryPoints: [path.join(src, 'browser.js')],
  bundle: true, format: 'iife', target: 'es2020', minify: true, charset: 'utf8',
  define: {'process.env.NODE_ENV': '"production"'},
  loader: {'.3dbox': 'binary', '.css': 'text', '.glb': 'dataurl', '.png': 'dataurl'},
  outdir: process.argv[2],
  assetNames: 'lunar/[hash]',
  plugins: [{
    name: 'lunar-assets',
    setup(builder) {
      builder.onResolve({filter: /\.(glb|png)$/}, args => {
        if (args.importer === lunar) {
          return {path: path.resolve(args.resolveDir, args.path), namespace: 'lunar'};
        }
      });
      builder.onLoad({filter: /.*/, namespace: 'lunar'}, async ({path}) => {
        return {contents: await readFile(path), loader: 'file'};
      });
    },
  }],
});
