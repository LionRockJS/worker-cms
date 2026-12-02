import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baselineFindings, driftFindings, separationFindings } from './check-config.mjs';

function config(overrides = {}) {
  return {
    name: 'worker-cms', account_id: 'a'.repeat(32), compatibility_date: '2026-07-14',
    compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
    assets: { binding: 'VIEWS', run_worker_first: true }, version_metadata: { binding: 'CF_VERSION_METADATA' },
    workers_dev: false, preview_urls: false,
    d1_databases: [{ binding: 'DB', database_name: 'cms', database_id: '11111111-1111-1111-1111-111111111111' }],
    r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: 'cms-media' }],
    queues: { producers: [{ binding: 'ADMIN_JOBS_QUEUE', queue: 'cms-admin-jobs' }] },
    unsafe: { bindings: [{ name: 'AUTH_RATE_LIMITER', type: 'ratelimit' }, { name: 'UPLOAD_RATE_LIMITER', type: 'ratelimit' }] },
    vars: { ENABLED_PROVIDERS: 'github', CANONICAL_ORIGIN: 'https://cms.example.com', OAUTH_REDIRECT_URI: 'https://cms.example.com/auth/callback' },
    ...overrides,
  };
}
const rules = (findings) => findings.map((finding) => finding.slice(0, 5));

test('a config that keeps the baseline has no findings', () => {
  assert.deepEqual(baselineFindings(config()), { errors: [], warnings: [] });
});

test('refuses configs that drop a baseline setting', () => {
  const cases = [
    [{ name: '' }, 'CB-01'],
    [{ env: { staging: {} } }, 'CB-02'],
    [{ compatibility_flags: ['nodejs_compat'] }, 'CB-03'],
    [{ assets: { binding: 'VIEWS', run_worker_first: false } }, 'CB-04'],
    [{ version_metadata: undefined }, 'CB-05'],
    [{ vars: { CANONICAL_ORIGIN: 'https://cms.example.com/', OAUTH_REDIRECT_URI: 'https://cms.example.com/auth/callback' } }, 'CB-06'],
    [{ vars: { CANONICAL_ORIGIN: 'https://cms.example.com', OAUTH_REDIRECT_URI: 'https://other.example.com/auth/callback' } }, 'CB-07'],
    [{ keep_vars: true }, 'CB-09'],
    [{ d1_databases: [{ binding: 'DB', database_id: '00000000-0000-0000-0000-000000000001' }] }, 'CB-11'],
    [{ unsafe: { bindings: [] } }, 'CB-12'],
  ];
  for (const [overrides, rule] of cases) {
    assert.ok(rules(baselineFindings(config(overrides)).errors).includes(rule), `${rule} ${JSON.stringify(overrides)}`);
  }
});

test('refuses secrets kept as plain-text variables', () => {
  const vars = { ...config().vars, JWT_SECRET: 'x', PII_KEYRING: 'x', GITHUB_CLIENT_SECRET: 'x', GITHUB_CLIENT_ID: 'id' };
  const { errors } = baselineFindings(config({ vars }));
  assert.deepEqual(errors.filter((error) => error.startsWith('CB-08')).map((error) => error.split(' ')[1]), ['JWT_SECRET', 'PII_KEYRING', 'GITHUB_CLIENT_SECRET']);
});

test('lists alternate origins and an unpinned account for review', () => {
  const { errors, warnings } = baselineFindings(config({ account_id: undefined, workers_dev: undefined, preview_urls: undefined }));
  assert.deepEqual(errors, []);
  assert.deepEqual(rules(warnings), ['CB-13', 'CB-14', 'CB-15']);
});

test('environments may not share a Worker, storage, queue or origin', () => {
  const staging = config({
    account_id: 'b'.repeat(32), name: 'cms-staging',
    d1_databases: [{ binding: 'DB', database_id: '22222222-2222-2222-2222-222222222222' }],
    vars: { CANONICAL_ORIGIN: 'https://staging.example.com', OAUTH_REDIRECT_URI: 'https://staging.example.com/auth/callback' },
  });
  assert.deepEqual(separationFindings([{ file: 'prod.toml', config: config() }, { file: 'staging.toml', config: staging }]), []);

  const shared = config({ name: 'cms-staging', vars: { CANONICAL_ORIGIN: 'https://staging.example.com' } });
  assert.deepEqual(separationFindings([{ file: 'prod.toml', config: config() }, { file: 'staging.toml', config: shared }]), [
    'D1 database 11111111-1111-1111-1111-111111111111 is shared by prod.toml and staging.toml',
    `R2 bucket ${'a'.repeat(32)}/cms-media is shared by prod.toml and staging.toml`,
    `Queue ${'a'.repeat(32)}/cms-admin-jobs is shared by prod.toml and staging.toml`,
  ]);
  assert.match(separationFindings([{ file: 'a.toml', config: config({ account_id: undefined }) }, { file: 'b.toml', config: staging }]).at(-1), /must pin account_id/);
});

function deployed(overrides = {}) {
  return {
    compatibility_date: '2026-07-14', compatibility_flags: ['global_fetch_strictly_public', 'nodejs_compat'],
    bindings: [
      { name: 'ENABLED_PROVIDERS', type: 'plain_text', text: 'github' },
      { name: 'CANONICAL_ORIGIN', type: 'plain_text', text: 'https://cms.example.com' },
      { name: 'OAUTH_REDIRECT_URI', type: 'plain_text', text: 'https://cms.example.com/auth/callback' },
      { name: 'DB', type: 'd1', id: '11111111-1111-1111-1111-111111111111' },
      { name: 'MEDIA_BUCKET', type: 'r2_bucket', bucket_name: 'cms-media' },
      { name: 'ADMIN_JOBS_QUEUE', type: 'queue', queue_name: 'cms-admin-jobs' },
      { name: 'JWT_SECRET', type: 'secret_text' },
      { name: 'GITHUB_CLIENT_SECRET', type: 'secret_text' },
      ...(overrides.extra ?? []),
    ].filter(({ name }) => !(overrides.drop ?? []).includes(name)).map((binding) => ({ ...binding, ...(overrides.change?.[binding.name] ?? {}) })),
    ...(overrides.settings ?? {}),
  };
}

test('a deployed Worker that matches its config has no drift', () => {
  assert.deepEqual(driftFindings(config(), deployed(), { enabled: false }), []);
});

test('reports deployed drift by name, never by value', () => {
  const findings = driftFindings(config(), deployed({
    settings: { compatibility_flags: ['nodejs_compat'] },
    change: { CANONICAL_ORIGIN: { text: 'https://evil.example.com' }, DB: { id: 'other' } },
    extra: [{ name: 'DEBUG', type: 'plain_text', text: 'true' }, { name: 'EXTRA_KV', type: 'kv_namespace' }],
    drop: ['GITHUB_CLIENT_SECRET', 'MEDIA_BUCKET'],
  }), { enabled: true });
  assert.deepEqual(findings, [
    'compatibility_flags differ from the config',
    'variable CANONICAL_ORIGIN differs from the config',
    'variable DEBUG is deployed but not in the config',
    'd1 binding DB points at a different resource',
    'r2_bucket binding MEDIA_BUCKET is not deployed',
    'kv_namespace binding EXTRA_KV is deployed but not in the config',
    'secret GITHUB_CLIENT_SECRET is not set',
    'workers.dev is enabled but the config says disabled',
  ]);
  assert.doesNotMatch(findings.join('\n'), /evil|true/);
});
