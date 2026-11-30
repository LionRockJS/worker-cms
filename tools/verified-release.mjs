import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { baselineDigest, validateBaseline } from './check-application-security.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wrangler = path.join(root, 'node_modules/wrangler/bin/wrangler.js');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const gitCommit = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const utcDay = () => new Date().toISOString().slice(0, 10);
const fullCommit = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;

function run(args, cwd = root) {
  execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
}

export function artifactDigest(directory) {
  const hash = createHash('sha256');
  function walk(relative) {
    for (const name of readdirSync(path.join(directory, relative)).sort()) {
      const member = path.join(relative, name);
      const file = path.join(directory, member);
      const stat = lstatSync(file);
      if (stat.isDirectory()) walk(member);
      else if (stat.isFile()) {
        hash.update(JSON.stringify([member.split(path.sep).join('/'), createHash('sha256').update(readFileSync(file)).digest('hex')]));
      } else throw new Error(`Unsupported artifact member ${member}`);
    }
  }
  walk('');
  return hash.digest('hex');
}

const testKey = (file, name) => JSON.stringify([file, name]);

export function controlResults(baseline, profile, report, checkout = root) {
  const tests = new Map();
  for (const suite of report?.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      const name = [...assertion.ancestorTitles, assertion.title].join(' > ');
      const key = testKey(path.relative(checkout, suite.name).split(path.sep).join('/'), name);
      const statuses = tests.get(key) ?? [];
      statuses.push(assertion.status);
      tests.set(key, statuses);
    }
  }
  return baseline.profiles[profile].selection.map(({ control }) => {
    const required = baseline.controls.find(({ id }) => id === control).tests;
    return { control, tests: required.map(({ file, name }) => {
      const results = tests.get(testKey(file, name));
      return { file, name, status: results?.length && results.every((status) => status === 'passed') ? 'passed' : 'unmet' };
    }) };
  });
}

export function releaseRefusals(expected, evidence, baseline) {
  const errors = [];
  for (const field of ['commit', 'artifactDigest', 'profile', 'targetRevision', 'targetDigest', 'run']) {
    if (evidence?.[field] !== expected[field]) errors.push(`Release evidence has mismatched ${field}`);
  }
  if (evidence?.testSuite !== 'success') errors.push('Missing successful full test suite result');
  for (const scan of ['dependencyAudit', 'codeql']) {
    if (evidence?.scans?.[scan] !== 'success') errors.push(`Missing successful ${scan} result`);
  }
  for (const { control } of baseline.profiles[expected.profile].selection) {
    const results = evidence?.controls?.filter((result) => result.control === control) ?? [];
    for (const test of baseline.controls.find(({ id }) => id === control).tests) {
      const matches = results[0]?.tests?.filter(({ file, name }) => file === test.file && name === test.name) ?? [];
      if (results.length !== 1 || matches.length !== 1 || matches[0].status !== 'passed') {
        errors.push(`${control}: required test did not pass: ${test.file} > ${test.name}`);
      }
    }
  }
  return errors;
}

export function deploymentConfig(config, profile) {
  if (!['ordinary', 'regulated'].includes(profile)) throw new Error('Unknown release profile');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(config.name ?? '')) throw new Error('Release config needs an explicit Worker name');
  if (config.env || config.build || config.site || config.main || config.assets?.directory) {
    throw new Error('Use a single resolved target config. Release tooling supplies the build, entry point and assets directory.');
  }
  if (config.no_bundle || config.find_additional_modules || config.rules?.length) {
    throw new Error('The release requires Wrangler to build a single Worker module');
  }
  if ((config.vars?.REGULATED_MODE === 'true') !== (profile === 'regulated')
    || (config.vars?.REGULATED_MODE !== undefined && !['true', 'false'].includes(config.vars.REGULATED_MODE))) {
    throw new Error('Target REGULATED_MODE does not match the approved release profile');
  }
  if (config.keep_vars || config.assets?.binding !== 'VIEWS' || config.version_metadata?.binding !== 'CF_VERSION_METADATA') {
    throw new Error('Release config requires explicit vars, the VIEWS asset binding and CF_VERSION_METADATA');
  }
  return { ...config, main: 'worker/index.js', assets: { ...config.assets, directory: 'views' }, send_metrics: false };
}

function approval(profile, trustedReviews) {
  const baseline = read(path.join(root, 'docs/compliance/application-security-baseline.json'));
  const { assets } = read(path.join(root, 'docs/compliance/asset-inventory.json'));
  const { controls: annex } = read(path.join(root, 'docs/compliance/control-register.json'));
  const { features } = read(path.join(root, 'cms.features.json'));
  const errors = validateBaseline({
    baseline, assets, annex, features, profile, reviews: read(trustedReviews), today: utcDay(),
    sourceExists: (file) => {
      try { return typeof file === 'string' && file.startsWith('src/') && !file.split('/').includes('..')
        && lstatSync(path.join(root, file)).isFile(); } catch { return false; }
    },
  });
  if (errors.length) throw new Error(errors.join('\n'));
  return { baseline, targetRevision: baseline.revision, targetDigest: baselineDigest(baseline, assets, features, annex) };
}

function main() {
  const { positionals: [command, directory], values: options } = parseArgs({
    allowPositionals: true,
    options: {
      profile: { type: 'string' }, config: { type: 'string' }, tests: { type: 'string' },
      'trusted-reviews': { type: 'string' }, 'dry-run': { type: 'boolean' },
    },
  });
  if (!directory || !['prepare', 'deploy'].includes(command)) throw new Error('Use prepare or deploy with a release directory');
  const release = path.resolve(directory);
  const artifact = path.join(release, 'artifact');
  const configFile = path.join(artifact, 'wrangler.json');
  const receiptFile = path.join(release, 'receipt.json');
  const profile = options.profile;
  const commit = gitCommit();
  const runId = `${process.env.GITHUB_RUN_ID ?? ''}:${process.env.GITHUB_RUN_ATTEMPT ?? ''}`;
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main'
    || !fullCommit.test(commit) || commit !== process.env.GITHUB_SHA || !/^\d+:\d+$/.test(runId)) {
    throw new Error('Verified releases require the protected main workflow and its exact checkout');
  }
  const { baseline, targetRevision, targetDigest } = approval(profile, options['trusted-reviews']);
  const identity = { commit, profile, targetRevision, targetDigest, run: runId };

  if (command === 'prepare') {
    // Scan conclusions are passed only by the protected workflow after the two
    // required jobs/steps finish. The test report is generated in that job.
    if (process.env.W16_CODEQL_RESULT !== 'success' || process.env.W16_DEPENDENCY_RESULT !== 'success') {
      throw new Error('Required scan evidence is missing');
    }
    const stamp = readFileSync(path.join(root, 'src/generated/build-info.ts'), 'utf8');
    if (!stamp.split('\n').includes(`export const BUILD_COMMIT = "${commit}";`)) {
      throw new Error('The Worker build stamp does not match the verified checkout');
    }
    const report = read(options.tests);
    const controls = controlResults(baseline, profile, report);
    const testSuite = process.env.W16_TEST_RESULT === 'success' && report.success === true ? 'success' : 'failure';
    const config = deploymentConfig(read(options.config), profile);
    mkdirSync(release, { mode: 0o700 });
    mkdirSync(artifact);
    // Compile from the checked-out entry, but use the same binding and target
    // configuration that will accompany the frozen bundle.
    const sourceConfig = path.join(release, 'wrangler-build.json');
    write(sourceConfig, { ...config, main: path.join(root, 'src/index.ts'),
      assets: { ...config.assets, directory: path.join(root, 'dist/views') } });
    run([wrangler, 'deploy', '--config', sourceConfig, '--dry-run', '--outdir', path.join(artifact, 'worker'),
      '--no-upload-source-maps', '--no-autoconfig', '--tag', commit]);
    for (const name of readdirSync(path.join(artifact, 'worker'))) {
      if (name !== 'index.js' && !['index.js.map', 'README.md'].includes(name)) {
        throw new Error(`Unexpected bundled module ${name}`);
      }
    }
    if (!lstatSync(path.join(artifact, 'worker/index.js')).isFile()) throw new Error('No bundled Worker entry point');
    cpSync(path.join(root, 'dist/views'), path.join(artifact, 'views'), { recursive: true, verbatimSymlinks: true });
    write(configFile, config);
    const expected = { ...identity, artifactDigest: artifactDigest(artifact) };
    const evidence = { ...expected, testSuite, scans: { dependencyAudit: 'success', codeql: 'success' }, controls };
    const errors = releaseRefusals(expected, evidence, baseline);
    write(receiptFile, { ...evidence, unmet: errors });
    if (errors.length) throw new Error(errors.join('\n'));
    console.log(`Verified ${profile} artifact sha256:${expected.artifactDigest} for ${commit}`);
    return;
  }

  const evidence = read(receiptFile);
  const expected = { ...identity, artifactDigest: artifactDigest(artifact) };
  const errors = releaseRefusals(expected, evidence, baseline);
  if (!sha256.test(evidence.artifactDigest) || errors.length) throw new Error(errors.join('\n') || 'Invalid artifact digest');
  if (!options['dry-run']) {
    if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
      throw new Error('Protected production credentials are required');
    }
    run(['--no-warnings', path.join(root, 'tools/check-schema.mjs'), '--config', configFile]);
    if (artifactDigest(artifact) !== expected.artifactDigest) throw new Error('Release artifact changed during schema verification');
  }
  run([wrangler, 'deploy', '--config', configFile, '--no-bundle', '--no-upload-source-maps',
    '--no-autoconfig', '--no-minify', '--strict', '--tag', commit, '--message', `Verified artifact sha256:${expected.artifactDigest}`,
    ...(options['dry-run'] ? ['--dry-run'] : [])], artifact);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    console.error(`ERROR verified release: ${error.message}`);
    process.exitCode = 1;
  }
}
