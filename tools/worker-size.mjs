// Use the checked-in config so local and CI measurements have the same build settings.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readManifest } from './build-migrations.mjs';

function group(path) {
  // A fixture can symlink node_modules from another checkout.
  const parts = path.split('/');
  const dependency = parts.lastIndexOf('node_modules') + 1;
  if (dependency) return parts.slice(dependency, dependency + (parts[dependency].startsWith('@') ? 2 : 1)).join('/');
  if (parts[0] !== 'src') return 'other';
  if (parts[1] === 'features' && parts.length > 3) return 'features/' + parts[2];
  if (parts[1] === 'core') return parts.length > 3 ? 'core/' + parts[2] : 'core';
  return parts[1] === 'routes' ? 'routes' : 'host';
}

const out = mkdtempSync(join(tmpdir(), 'cms-size-'));
try {
  const meta = join(out, 'meta.json');
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy',
    '--config', 'wrangler.example.toml', '--dry-run', '--outdir', out, '--metafile', meta], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: out },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const { outputs } = JSON.parse(readFileSync(meta));
  const [file, entry] = Object.entries(outputs).find(([, output]) => output.entryPoint === 'dist/compact/index.js');
  const worker = readFileSync(file);
  const groups = new Map();
  const inputs = JSON.parse(readFileSync('dist/compact/inputs.json'));
  for (const [path, input] of Object.entries({ ...inputs, ...entry.inputs })) {
    if (path === entry.entryPoint) continue;
    const key = group(path);
    groups.set(key, (groups.get(key) ?? 0) + input.bytesInOutput);
  }
  const views = readdirSync('dist/views', { recursive: true, withFileTypes: true })
    .filter(item => item.isFile()).reduce((sum, item) => sum + statSync(join(item.parentPath, item.name)).size, 0);
  const profile = readManifest();
  const enabled = Object.keys(profile).filter(key => profile[key]).sort().join(',');
  // Direct vs transitive dev dependency labels do not change the installed code.
  const { packages } = JSON.parse(readFileSync('package-lock.json'));
  const dependencies = Object.keys(packages).sort().map(path => [path, packages[path].version, packages[path].integrity]);
  const lock = createHash('sha256').update(JSON.stringify(dependencies)).digest('hex');
  const baseline = JSON.parse(readFileSync('tools/worker-size-baseline.json'));
  const previous = baseline.dependencies === lock && baseline.profiles[enabled];
  console.log('Enabled:', enabled);
  console.log(previous ? 'Byte deltas from ' + baseline.commit : 'No matching feature profile and dependency baseline');
  const sizes = { worker: worker.length, gzip: gzipSync(worker).length, views };
  for (const [key, size] of Object.entries(sizes)) {
    const delta = previous && size - previous[key];
    console.log(key, size, 'bytes', previous ? `(${delta > 0 ? '+' : ''}${delta})` : '');
  }
  console.log('Application groups before string packing and dependencies after bundling (non-additive)');
  for (const [name, size] of [...groups].sort((a, b) => b[1] - a[1])) console.log(String(size).padStart(8), name);
  if (process.argv.includes('--smoke')) {
    const { smokeWorker } = await import('./smoke-worker.mjs');
    await smokeWorker(worker);
    console.log('Bundled Worker smoke test passed.');
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
