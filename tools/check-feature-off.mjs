import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { requiredFeatures, availableFeatures, buildCms } from './build-migrations.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = mkdtempSync(path.join(tmpdir(), 'cms-feature-off-'));
const manifest = JSON.parse(readFileSync(path.join(root, 'cms.features.json'), 'utf8'));
const ids = Object.keys(manifest.features);
const schemaFeatures = new Set(availableFeatures());
const run = (...args) => execFileSync(process.execPath, args, { cwd: fixture, stdio: 'inherit' });

function disabledWithDependents(id) {
  const disabled = new Set([id]);
  for (const feature of disabled) {
    for (const candidate of schemaFeatures) {
      if (requiredFeatures(candidate).includes(feature)) disabled.add(candidate);
    }
  }
  return disabled;
}

try {
  for (const entry of [
    'assets-source', 'dictionary', 'migrations', 'src', 'test', 'tools',
    'cms.features.json', 'package.json', 'tsconfig.json', 'vitest.config.mts', 'wrangler.example.toml',
  ]) {
    cpSync(path.join(root, entry), path.join(fixture, entry), {
      recursive: true,
      filter: (file) => path.basename(file) !== 'node_modules',
    });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');

  for (const [label, disabled] of [
    ...ids.map((id) => [id, disabledWithDependents(id)]),
    ['all', new Set(ids)],
    ['all-with-retained-schema', new Set(ids)],
  ]) {
    console.log(`\nFeature-off profile: ${label} (${[...disabled].join(', ')})`);
    const features = Object.fromEntries(ids.map((id) => [id, !disabled.has(id)]));
    writeFileSync(path.join(fixture, 'cms.features.json'), JSON.stringify({ features }));
    for (const script of ['build-features', 'build-migrations', 'build-views']) {
      run(`tools/${script}.mjs`);
    }
    execFileSync('npm', ['run', 'build:css'], { cwd: fixture, stdio: 'inherit' });
    // Reuse the same output directory to catch stale bundles after a profile change.
    run('tools/build-js.mjs');
    for (const asset of ['editor-sync.js', 'yjs.js']) {
      assert.equal(existsSync(path.join(fixture, 'dist/views/assets', asset)), features.collaboration === true, asset);
    }
    if (label === 'all-with-retained-schema') {
      const fullProfile = Object.fromEntries(ids.map((id) => [id, true]));
      writeFileSync(path.join(fixture, 'migrations/0001_initial_schema.sql'), buildCms(fullProfile));
      // Retained feature tables (such as trash_pages) also need their
      // feature-enable migrations (e.g. 0028 after 0027 rebuilds data_class_floors).
      cpSync(path.join(fixture, 'migrations/feature-enables'), path.join(fixture, 'migrations'), { recursive: true });
    }
    const worker = await build({
      absWorkingDir: fixture,
      entryPoints: ['src/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['cloudflare:*'],
      metafile: true,
      write: false,
    });
    for (const input of Object.keys(worker.metafile.inputs)) {
      for (const id of disabled) {
        assert.ok(!input.startsWith(`src/features/${id}/`), `${label} bundles ${input}`);
      }
      if (disabled.has('collaboration')) {
        assert.doesNotMatch(input, /node_modules\/(yjs|lib0)\//);
      }
      if (disabled.has('publish')) {
        assert.notEqual(input, 'src/features/plugins/routes/publish-api.ts');
      }
    }
    execFileSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
      cwd: fixture,
      env: {
        ...process.env,
        PWD: fixture,
        CMS_TEST_PROFILE: 'feature-off',
        CMS_TEST_WRANGLER_CONFIG: './wrangler.example.toml',
        CMS_TEST_RETAINED_SCHEMA: String(label === 'all-with-retained-schema'),
      },
      stdio: 'inherit',
    });
  }
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
