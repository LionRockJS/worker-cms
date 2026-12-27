# Configuration drift log

Results of `npm run check:config -- -c <configs> --deployed` (A.8.9). The rules CB-01 to CB-15 in `tools/check-config.mjs` were approved as the configuration baseline on 2 December 2026; see the [section 4 decisions](../decisions/2026-12-01-section-4-production.html).

| Item | Rule |
|---|---|
| Schedule | Every Monday, in the scheduled task `cms-weekly-vulnerability-audit`, and at every release |
| Authoritative configs | eventuai: the tracked `wrangler.eventuai.toml`, used by Workers Builds. `wrangler.production.toml` is a local copy of it plus `account_id`. Cloudflare staging: `wrangler.staging.toml` |
| Not covered | The self-hosted cowise install, which `--deployed` cannot read |

Each error gets an owner decision: fix the config, redeploy, or accept with a reason. The scheduled run never fills in a decision.

## 2 December 2026, baseline

Run by Claude Code during the checklist session.

| Check | `wrangler.production.toml` (eventuai, `worker-cms`) | `wrangler.staging.toml` (`worker-cms-staging`) |
|---|---|---|
| Baseline | ok | ok |
| Separation | ok | ok |
| Deployed drift | ok | ok |
| Review notes | CB-14 (workers.dev) and CB-15 (preview URLs). Accepted in section 4 | CB-14 and CB-15. Accepted in section 4 |

**Earlier this day:** the 1 December run reported three eventuai variables as drifted (`ENABLED_PROVIDERS`, `SITE_TITLE`, `APPLE_CLIENT_ID`). They were not drift on the live Worker. The local `wrangler.production.toml` was stale against the tracked `wrangler.eventuai.toml`, which the live Worker matches exactly.

**Decision (owner, 2 December 2026):** the tracked file is authoritative. The local copy was re-synced, and the result above is clean.

## 9 December 2026, weekly check

Run by the scheduled task `cms-weekly-vulnerability-audit` at HEAD `afcda27` (`development`).

**Local copy check:** `wrangler.production.toml` matches the tracked `wrangler.eventuai.toml` apart from the `account_id` line and comments.

| Check | `wrangler.production.toml` (eventuai, `worker-cms`) | `wrangler.staging.toml` (`worker-cms-staging`) |
|---|---|---|
| Baseline (CB-01 to CB-15) | ok | ok |
| Separation | ok | ok |
| Deployed drift | ok, 0 errors | ok, 0 errors |
| Review notes | CB-14 (workers.dev not disabled), CB-15 (preview URLs not disabled). Accepted in section 4 | CB-14, CB-15. Accepted in section 4 |

No errors, so no decision is needed.

## 19 December 2026, catch-up check

Run by Claude Code during a compliance session at HEAD `58475c5` (`development`), because the 14 December run is missing (see the [triage log](vulnerability-triage-log.md)).

**Local copy check:** `wrangler.production.toml` matches the tracked `wrangler.eventuai.toml` apart from the `account_id` line and comments.

| Check | `wrangler.production.toml` (eventuai, `worker-cms`) | `wrangler.staging.toml` (`worker-cms-staging`) |
|---|---|---|
| Baseline (CB-01 to CB-15) | ok | ok |
| Separation | ok | ok |
| Deployed drift | ok, 0 errors | ok, 0 errors |
| Review notes | CB-14 (workers.dev not disabled), CB-15 (preview URLs not disabled). Accepted in section 4 | CB-14, CB-15. Accepted in section 4 |

No errors, so no decision is needed.
