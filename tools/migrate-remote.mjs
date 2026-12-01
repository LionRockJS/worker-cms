// ============================================================
// Remote D1 migrations with an explicit target (G2; A.8.18).
//
// Applies this clone's migrations to the deployed DB and, with the publish
// feature, PUBLISHED_DB of the named Worker config. Wrangler still asks for
// confirmation before it writes. The run is recorded in
// .audit/privileged-utilities.jsonl (tools/privileged-utility.mjs).
//
// Usage: npm run db:migrate:remote -- -c <wrangler config>
// ============================================================

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readManifest } from './build-migrations.mjs';
import { describeTarget, requireExplicitConfig, resolveTarget, withUtilityRecord } from './privileged-utility.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

/** The bindings to migrate: DB, and PUBLISHED_DB when publishing is installed and bound. */
export function migrationBindings(target, features) {
  const bound = new Set(target.databases.map(({ binding }) => binding));
  if (!bound.has('DB')) throw new Error(`${target.config} has no DB binding`);
  return features.publish && bound.has('PUBLISHED_DB') ? ['DB', 'PUBLISHED_DB'] : ['DB'];
}

async function main() {
  const args = process.argv.slice(2);
  const config = requireExplicitConfig(args, 'npm run db:migrate:remote -- -c <wrangler config>');
  const target = await resolveTarget(config);
  console.log(describeTarget(target));
  const bindings = migrationBindings(target, readManifest());
  await withUtilityRecord({ tool: 'migrate-remote', action: `d1 migrations apply ${bindings.join(', ')}`, target, args }, () => {
    for (const binding of bindings) {
      const result = spawnSync(npx, ['wrangler', 'd1', 'migrations', 'apply', binding, '--remote', '-c', config], { cwd: rootDir, stdio: 'inherit' });
      if (result.status !== 0) throw new Error(`Migrating ${binding} failed`);
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
}
