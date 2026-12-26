import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readManifest } from './build-migrations.mjs';

const collaboration = readManifest().collaboration === true;
const assets = new URL('../dist/views/assets/', import.meta.url);
await build({
  absWorkingDir: fileURLToPath(new URL('../assets-source/', import.meta.url)),
  entryPoints: collaboration ? ['richtext-md.js', 'yjs.js'] : ['richtext-md.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  outdir: fileURLToPath(assets),
});
// The view assembler preserves generated bundles across builds.
if (!collaboration) rmSync(new URL('yjs.js', assets), { force: true });
