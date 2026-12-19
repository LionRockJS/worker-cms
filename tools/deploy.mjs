// ============================================================
// Gated deployment (W14, A.8.32, A.8.29).
//
// `npm run deploy` used to build and upload whatever was on disk. This deploys
// only a committed, pushed revision that passes the same checks as CI, and
// tags the Worker version with that commit so the deployed revision can be
// read back (`wrangler versions list`) and rolled back to by id.
//
// Usage: npm run deploy -- -c <wrangler config> [wrangler deploy options]
//        npm run deploy -- -c <wrangler config> --dry-run   (all gates, then wrangler's own dry run)
//
// The config is required (A.8.18): there is no default target. The resolved
// Worker and databases are printed first, and each run is recorded in
// .audit/privileged-utilities.jsonl (tools/privileged-utility.mjs).
//
// The first gate checks the config against the baseline (tools/check-config.mjs);
// the last reads the target databases' schema (tools/check-schema.mjs,
// read-only) and refuses a deploy onto one that lacks what the code needs.
//
// The protected production workflow uses --verified-release. Other targets
// retain the standard gates below and use separately scoped credentials.
// wrangler.toml is gitignored (each clone's own config, created by setup), so
// `git status` never sees it: the configuration deployed is whatever is on disk.
// ============================================================

import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describeTarget, requireExplicitConfig, resolveTarget, withUtilityRecord } from './privileged-utility.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const passthrough = process.argv.slice(2);

const git = (...args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed; nothing was deployed`);
}

/** The -c/--config option in wrangler deploy arguments, so the schema check reads the same config. */
export function configArgs(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' || args[i] === '--config') return ['-c', args[i + 1]];
    if (args[i].startsWith('--config=')) return ['-c', args[i].slice('--config='.length)];
  }
  return [];
}

/** Every reason this checkout is not a releasable revision. */
export function releaseRefusals(status, upstream, pushed) {
  const refusals = [];
  if (status) refusals.push('the working tree has uncommitted changes, so the deployed code would match no commit');
  if (!upstream) refusals.push('the branch has no upstream, so CI and review cannot have seen this commit');
  else if (!pushed) refusals.push(`HEAD is not on ${upstream}; push it so CI runs on what is deployed`);
  return refusals;
}

async function main() {
  if (passthrough[0] === '--verified-release') {
    run(process.execPath, ['tools/verified-release.mjs', 'deploy', ...passthrough.slice(1)]);
    return;
  }

  const target = await resolveTarget(requireExplicitConfig(passthrough, 'npm run deploy -- -c <wrangler config>'));
  console.log(describeTarget(target));
  const action = passthrough.includes('--dry-run') ? 'deploy dry run' : 'deploy';
  await withUtilityRecord({ tool: 'deploy', action, target, args: passthrough }, () => gatedDeploy());
}

function gatedDeploy() {
  const status = git('status', '--porcelain');
  let upstream = null;
  try { upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'); } catch { /* No upstream. */ }
  let pushed = false;
  if (upstream) {
    try { git('merge-base', '--is-ancestor', 'HEAD', upstream); pushed = true; } catch { /* Not an ancestor. */ }
  }
  const refusals = releaseRefusals(status, upstream, pushed);
  if (refusals.length) throw new Error(`Refusing to deploy:\n  - ${refusals.join('\n  - ')}`);

  const commit = git('rev-parse', '--short=12', 'HEAD');
  const subject = git('log', '-1', '--format=%s').slice(0, 100);
  console.log(`Releasing ${commit} (${subject}) from ${upstream}`);

  // npm test runs the build (pretest), then the profile, boundary, generated,
  // inventory and requirements checks, then the whole suite. The build stamps
  // src/generated/build-info.ts with this commit; that is the one file it may
  // change, and the tree was clean, so restoring it lets the next deploy start.
  try {
    run('node', ['--no-warnings', 'tools/check-config.mjs', ...configArgs(passthrough), '--quiet']);
    run('npm', ['run', 'type-check']);
    run('npm', ['test']);
    run('node', ['--no-warnings', 'tools/check-schema.mjs', ...configArgs(passthrough)]);

    run('npx', ['wrangler', 'deploy', '--tag', commit, '--message', `${commit} ${subject}`, ...passthrough]);
    console.log(`\nDeployed ${commit}. Record it with the approval for this release; roll back with \`npx wrangler rollback <version-id>\`.`);
  } finally {
    git('restore', '--', 'src/generated/build-info.ts');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(`\n${error.message}`); process.exitCode = 1; });
}
