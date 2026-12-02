# Owner decisions and release acceptance record, 1 December 2026

Decisions for section 6 of the [owner action checklist](../../owner-action-checklist.html), and the first release acceptance record.

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.**

## Engineering standards (A.8.25, A.8.27, A.8.28)

**Adopted** as the standard for every change:

- the [secure-coding standard](../../secure-coding.md), whose SC rules are enforced by `npm test`, negative tests and review;
- the [trust-boundary register](../../compliance/trust-boundaries.json), with 17 boundaries checked by CI.

**Register review:** @kohanajs is the named reviewer. The register's `reviewedBy` and `reviewedOn` stay empty until they review it and set both fields in a pull request. Until then this checklist item stays open.

**Representative change reviews:**

| PR | Merged | Review |
|---|---|---|
| [LionRockJS/worker-cms#36](https://github.com/LionRockJS/worker-cms/pull/36) | 30 Nov 2026 | Approved by @kohanajs (1 file, CI concurrency) |
| [LionRockJS/worker-cms#35](https://github.com/LionRockJS/worker-cms/pull/35) | 30 Nov 2026 | @kohanajs's approval was dismissed after a new push and given again. GitHub Advanced Security commented. 100 files in 90 commits |

**Gap:** neither review records in writing that threats and coding requirements were considered. #35 is too large to show that per change. Add a short "trust boundaries and SC rules touched" note to future pull request descriptions.

## Test data and audit-test scope (A.8.33, A.8.34)

**Test data lifecycle:**

- Automated tests use only synthetic data on reserved domains, against local bindings, with no network access (SC-10; `check-test-data.mjs` and `isolate-tests.mjs`).
- Staging holds synthetic data, except during an approved restore drill (section 8). During a drill:
  - a production copy may enter staging;
  - staging is treated as production while it holds that copy: the same administrators and no added accounts;
  - the copy is **deleted within 7 days**, and the deletion is recorded.

**Authorized targets for the load test and security probes.** This is the explicit allowlist:

| Target | URL |
|---|---|
| Cloudflare staging | `https://worker-cms-staging.form.workers.dev` (`wrangler.staging.toml`) |
| Self-hosted staging | `https://cms-local-staging.cowise.com.hk` (the Pi) |
| Local development | `localhost` |

No production deployment is ever a test target. `tools/load-test.mjs` already refuses any host without a test label, and any config whose name contains *production*.

## Release acceptance: Cloudflare staging, commit `6810259`

Target: `worker-cms-staging`, version `d2e0a5db-3f37-4285-92d6-df27892ed805`, running commit `6810259`. The baseline is W15 r1 with the regulated profile. Checks were run on 1 December 2026, about 15:28 UTC, with read-only HTTP requests and local builds.

| ISO 27034 check | Method | Result |
|---|---|---|
| **ASC-01: invalid or revoked admin credentials are rejected** | `GET /admin` sent five ways: no cookie, a malformed access cookie, an HS256 admin token signed with a random key, an `alg: none` token, and a malformed refresh cookie | **Pass.** All five redirect to `/auth/login`. JSON `GET /admin/users` with no credentials returns 401. Each refusal is in `audit_events` as `auth.access` denied (`invalid_credentials` or `missing_credentials`), 15:28:14–15:28:19 UTC. A revoked session was also shown refused on the Pi staging during the section 3 rehearsals |
| **Browser script execution is restricted** | Response headers on `/auth/login` and on an authenticated admin page | **Pass.** The CSP is nonce-based: `script-src 'self' 'nonce-…' https://static.cloudflareinsights.com`, with no `unsafe-inline` or `unsafe-eval`, plus `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'` and `form-action 'self'`. Also present: HSTS with preload, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin` and a restrictive `Permissions-Policy` |
| **Regulated mode refuses service when prerequisites fail** | Observed live during staging setup | **Pass.** With an incomplete `REGULATED_INVENTORY`, requests got 503 "Audit log unavailable". With the inventory disagreeing with the stored policy, they got 503 `{"error":"regulated_profile_unavailable"}`. Service resumed only once the inventory matched (section 4 record) |
| **The security baseline is consistent across builds** | Two clean bundles of the staging config (`wrangler deploy --dry-run`) plus `dist/views`, hashed with `tools/artifact-digest.py`, and `check:application-security` run on each | **Pass.** The artifact digest was `8e10d1c0fc865c41c587e238dbe660ecd72d7224564350ba00c23b46e81ec27b` both times, and the baseline digest was `5b5c5d0c…ea12e11` both times. The builds were made at `206a859`, which differs from `6810259` only in documentation; the embedded build-info commit therefore differs from the deployed bundle |

**Also observed:** the signed-in pane session ended at 15:28:34 UTC, 30 minutes after the 14:58:32 sign-in, which matches `SESSION_IDLE_TTL = 1800`. Admin page views in between did not extend it. Check against the W6 rules whether activity is recorded only at token refresh.

**Defect decisions for this release:**

| Defect | Source | Decision |
|---|---|---|
| The user edit page title shows the full email address | Section 3 | Fix in the G3 masking work |
| `npm run deploy` dirties `src/generated/build-info.ts` | Section 4 | Fix in the deploy tooling |
| The regulated runbook's metadata inventory list is incomplete | Section 4 | Complete it, or generate it from the code |

None blocks staging use. Each needs an owner decision before a production release.

**Still open:**

- Each production release needs its own acceptance record against its approved requirements (W16 `verified-release` produces one).
- eventuai's current version is untagged (section 5), so it has none.
