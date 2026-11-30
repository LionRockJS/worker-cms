import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const profileModes = { ordinary: false, regulated: true };
const ratings = ['low', 'medium', 'high'];
const present = (value) => typeof value === 'string' && value.trim().length > 0;
const items = (value) => Array.isArray(value) ? value : [];
const read = (file) => JSON.parse(readFileSync(path.resolve(root, file), 'utf8'));
const testKey = ({ file, name }) => JSON.stringify([file, name]);

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function baselineDigest(baseline, assets, features, annex) {
  const scopedAssets = new Set(baseline.risks.flatMap((risk) => risk.assets));
  const scopedAnnex = new Set(baseline.controls.flatMap((control) => control.annexA));
  return createHash('sha256').update(JSON.stringify([
    baseline, features, assets.filter((asset) => scopedAssets.has(asset.id)),
    annex.filter((control) => scopedAnnex.has(control.id)).map(({ id, title }) => ({ id, title })),
  ])).digest('hex');
}

export function validateBaseline({ baseline, assets, annex, features, today, sourceExists, profile, reviews }) {
  const errors = [];
  function require(condition, message) {
    if (!condition) errors.push(message);
  }
  function unique(values, label) {
    require(Array.isArray(values) && values.length > 0 && new Set(values).size === values.length,
      `${label} must be a nonempty list of unique values`);
    return items(values);
  }
  function index(records, prefix) {
    const result = new Map();
    require(items(records).length > 0, `${prefix}: no records`);
    for (const record of items(records)) {
      require(new RegExp(`^${prefix}-[0-9]{2,}$`).test(record.id), `${prefix}: invalid ID ${record.id}`);
      require(!result.has(record.id), `${record.id}: duplicate ID`);
      result.set(record.id, record);
    }
    return result;
  }
  const controls = index(baseline.controls, 'ASC');
  const risks = index(baseline.risks, 'RISK');
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const annexIds = new Set(annex.map(({ id }) => id));
  require(Number.isSafeInteger(baseline.revision) && baseline.revision > 0, 'Invalid baseline revision');

  for (const [id, control] of controls) {
    require(present(control.objective), `${id}: missing objective`);
    require(sourceExists(control.implementation), `${id}: unknown implementation file`);
    for (const ref of unique(control.annexA, `${id} Annex A references`)) {
      require(annexIds.has(ref), `${id}: unknown Annex A control ${ref}`);
    }
    require(Array.isArray(control.features) && items(control.features).every((feature) => Object.hasOwn(features, feature)),
      `${id}: unknown feature requirement`);
    const tests = items(control.tests);
    unique(tests.map(testKey), `${id} tests`);
    for (const test of tests) {
      require(typeof test.file === 'string' && /^test\/[\w/.-]+\.test\.ts$/.test(test.file)
        && !test.file.split('/').includes('..') && present(test.name), `${id}: invalid test reference`);
    }
    if (profile || control.reviewDue !== null) {
      require(date(control.reviewDue) && control.reviewDue >= today, `${id}: missing or overdue review date`);
    }
    if (profile) {
      require(present(control.owner) && present(control.reviewer) && control.owner !== control.reviewer,
        `${id}: requires a named owner and independent reviewer`);
    }
  }

  for (const [id, risk] of risks) {
    for (const mode of unique(risk.profiles, `${id} profiles`)) {
      require(Object.hasOwn(profileModes, mode), `${id}: unknown profile ${mode}`);
    }
    for (const ref of unique(risk.assets, `${id} assets`)) {
      const asset = assetById.get(ref);
      require(asset, `${id}: unknown asset ${ref}`);
      if (profile) require(present(asset?.owner), `${id}: asset ${ref} needs a named owner`);
    }
    require(present(risk.flow) && present(risk.threat) && ratings.includes(risk.impact)
      && ratings.includes(risk.likelihood), `${id}: missing flow, threat or ratings`);
    if (profile) require(present(risk.owner), `${id}: requires a named owner`);

    const { controls: treatment, acceptance } = risk.treatment ?? {};
    require(Boolean(treatment) !== Boolean(acceptance), `${id}: specify control treatment or risk acceptance`);
    if (treatment) {
      for (const ref of unique(treatment, `${id} treatment controls`)) {
        require(controls.has(ref), `${id}: unknown treatment control ${ref}`);
      }
    }
    if (acceptance) {
      require(present(acceptance.by) && present(acceptance.rationale) && date(acceptance.on)
        && date(acceptance.expires) && acceptance.on <= today && acceptance.expires > today,
      `${id}: invalid or expired risk acceptance`);
    }
  }

  for (const mode of Object.keys(baseline.profiles ?? {})) {
    require(Object.hasOwn(profileModes, mode), `Unknown baseline profile ${mode}`);
  }
  for (const [mode, regulatedMode] of Object.entries(profileModes)) {
    const target = baseline.profiles?.[mode];
    require(target?.regulatedMode === regulatedMode, `${mode}: missing or incorrect runtime mode`);
    const required = unique(target?.requiredControls, `${mode} required controls`);
    const selection = items(target?.selection);
    unique(selection.map(({ control }) => control), `${mode} selections`);
    for (const id of required) {
      require(selection.some(({ control }) => control === id), `${mode}: missing required selection ${id}`);
    }
    for (const entry of selection) {
      const control = controls.get(entry.control);
      require(control && required.includes(entry.control), `${mode}: unexpected selection ${entry.control}`);
      require(items(control?.features).every((feature) => features[feature] === true),
        `${mode}: ${entry.control} requires disabled feature`);
      require(entry.expected === 'all-tests-pass', `${mode}: invalid passing criterion for ${entry.control}`);
      for (const riskId of unique(entry.risks, `${mode} ${entry.control} risks`)) {
        const risk = risks.get(riskId);
        require(items(risk?.profiles).includes(mode) && items(risk?.treatment?.controls).includes(entry.control),
          `${mode}: invalid risk link ${riskId} to ${entry.control}`);
      }
    }
    for (const risk of risks.values()) {
      if (!items(risk.profiles).includes(mode)) continue;
      for (const id of items(risk.treatment?.controls)) {
        require(selection.some((entry) => entry.control === id && items(entry.risks).includes(risk.id)),
          `${mode}: ${risk.id} missing treatment selection ${id}`);
      }
    }
  }

  if (profile && errors.length === 0) {
    const digest = baselineDigest(baseline, assets, features, annex);
    function approved(scope, expected = {}) {
      const allowed = items(reviews?.authorities?.[scope]);
      return items(reviews?.approvals).some((approval) => approval.scope === scope
        && approval.digest === digest && present(approval.by) && allowed.includes(approval.by)
        && present(approval.evidence) && date(approval.on) && approval.on <= today
        && Object.entries(expected).every(([key, value]) => approval[key] === value));
    }
    require(Object.hasOwn(profileModes, profile), `Unknown approval profile ${profile}`);
    require(approved('library'), 'Missing current authorized library approval');
    require(approved(profile), `${profile}: missing current authorized target approval`);
    for (const risk of risks.values()) {
      const acceptance = risk.treatment?.acceptance;
      if (acceptance && risk.profiles.includes(profile)) {
        require(approved('risk', { risk: risk.id, by: acceptance.by, on: acceptance.on }),
          `${profile}: missing authorized acceptance for ${risk.id}`);
      }
    }
  }
  return errors;
}

export function checkDiscovery(controls, discovered) {
  const available = new Set(discovered.map(({ file, name }) => testKey({ file: path.relative(root, file), name })));
  return controls.flatMap(({ id, tests }) => tests.filter((test) => !available.has(testKey(test)))
    .map(({ file, name }) => `${id}: undiscoverable test ${file} > ${name}`));
}

function discover(controls) {
  const temp = mkdtempSync(path.join(tmpdir(), 'cms-security-tests-'));
  try {
    const files = new Set(controls.flatMap(({ tests }) => tests.map(({ file }) => file)));
    const output = path.join(temp, 'tests.json');
    const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
    execFileSync(process.execPath, [vitest, 'list', `--json=${output}`, '--maxWorkers=1', ...files], { cwd: root });
    return read(output);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  const { values: { profile, 'trusted-reviews': trustedReviews } } = parseArgs({
    options: { profile: { type: 'string' }, 'trusted-reviews': { type: 'string' } },
  });
  if ((profile !== undefined) !== (trustedReviews !== undefined) || profile === '') {
    throw new Error('Supply both --profile and --trusted-reviews to check approval');
  }
  const baseline = read('docs/compliance/application-security-baseline.json');
  const { assets } = read('docs/compliance/asset-inventory.json');
  const { controls: annex } = read('docs/compliance/control-register.json');
  const { features } = read('cms.features.json');
  const errors = validateBaseline({
    baseline, assets, annex, features, profile,
    reviews: trustedReviews && read(trustedReviews),
    today: new Date().toISOString().slice(0, 10),
    sourceExists: (file) => typeof file === 'string' && /^src\/[\w/.-]+\.ts$/.test(file)
      && !file.split('/').includes('..') && existsSync(path.join(root, file)),
  });
  if (errors.length === 0) errors.push(...checkDiscovery(baseline.controls, discover(baseline.controls)));
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const result = profile ? `approved for ${profile}` : 'structure and test discovery checked';
  console.log(`Application security baseline r${baseline.revision} (${result}): ${baselineDigest(baseline, assets, features, annex)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`ERROR application security: ${error.message}`);
    process.exitCode = 1;
  }
}
