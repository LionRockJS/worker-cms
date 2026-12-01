# Owner decisions and checks: production and release permissions, 1 December 2026

Decisions and checks for section 4 of the [owner action checklist](../../owner-action-checklist.md).

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.**

## What actually runs where (corrects sections 2 and 3)

| Environment | Where | Config | Notes |
|---|---|---|---|
| eventuai production | Cloudflare Worker `worker-cms` on custom domain `cms.eventuai.com` | `wrangler.production.toml` in `workers/cms` (gitignored) | ordinary mode |
| cowise production | **Self-hosted 0xCMS** (Node and nginx) at `cms.cowise.com.hk`, served through Cloudflare. Site title "e-workflow" | On that server, not in a repository | Runs an older 0xCMS version. **It is not a Worker:** the account has no `cowise-cms` Worker, and the `cowise.com.hk/cms` clone's `wrangler.toml` (`REGULATED_MODE = "true"`) has never been deployed |
| Cloudflare staging | Worker `worker-cms-staging` at `https://worker-cms-staging.form.workers.dev` | `wrangler.staging.toml` in `workers/cms` (gitignored) | New, created 1 December 2026 for this checklist. Regulated mode. Not deployed yet |
| Self-hosted staging | `cms-local-staging.cowise.com.hk` on the `cms.local` Pi (Docker) | `~/worker-cms-staging/cms.env` on the Pi | Used for the section 3 rehearsals |
| Self-hosted Pi production | `cms-local.cowise.com.hk` on the same Pi | `~/worker-cms/cms.env` | |
| Development | Local `wrangler dev` | `.dev.vars` | |

**Consequence for the regulated baseline (section 2):** the regulated target is the self-hosted cowise install.

- It runs an older version than this checkout.
- Its effective configuration (`REGULATED_MODE` and the rest) has not been read.
- The baseline approval cannot be shown to apply to it until it is upgraded and its configuration is checked.

## Environment and network isolation (A.8.20, A.8.22, A.8.31)

**Decision:** keep one Cloudflare account (Cowise Idea Lab, `4d44472d24c80be56a822754ef28643d`) and **pin it** in every Cloudflare config. Environments are separated by place and by resources:

- development is local;
- self-hosted staging runs on the Pi;
- Cloudflare staging and production each have their own Worker, D1 databases, R2 buckets, queue and secrets.

**Changes made on 1 December 2026:**

- Added `account_id` to `wrangler.production.toml` (eventuai) and to the `cowise.com.hk/cms` clone's `wrangler.toml`. That file is skip-worktree, so `git status` does not show the change. Pre-change copies are in the session scratchpad.
- Created `wrangler.staging.toml` with its own resources:
  - D1 `cms-staging` (`1ec4319d…`) and `cms-staging-published` (`8488556e…`);
  - R2 `worker-cms-staging-media` and `worker-cms-staging-audit`;
  - queue `cms-staging-admin-jobs`.
- Added `wrangler.staging.toml` to `.gitignore`.

**`npm run check:config` results:**

| Configs | Baseline | Separation |
|---|---|---|
| eventuai and cowise | ok | ok (it failed with "must pin account_id" before the change) |
| staging and eventuai | ok | ok |

**workers.dev and preview URLs (CB-14, CB-15): kept on.** The owner relies on the `CANONICAL_ORIGIN` redirect as the control.

**Gateway:** none, under the section 1 risk acceptance.

**Outbound network on the Pi** (read-only inspection):

- Both containers sit on their own Docker bridge network (`worker-cms_default` and `worker-cms-staging_default`).
- Neither has added capabilities.
- Each publishes only to `127.0.0.1` (ports 8787 and 8788).
- Application egress is limited to public addresses by `global_fetch_strictly_public` and the self-hosted public-only fetch guard.
- **Not verified:** host firewall egress rules (`DOCKER-USER`), because reading them needs `sudo` on the Pi. The owner should run `sudo iptables -S DOCKER-USER` and record the output.

## Authorized changes to production (A.8.4, A.8.19, A.8.25)

**Decision:** the approved release path is **`npm run deploy -- -c <config>` from the owner's Mac**. Each run leaves an operator record (`.audit/privileged-utilities.jsonl`) that is matched to the Cloudflare audit log. The protected GitHub release workflow is not adopted.

**Condition:** deploy with a scoped API token (Workers Scripts edit, D1 edit, on this account only), not the full wrangler OAuth login. That login currently holds broad write scopes, including billing.

**GitHub** (checked in section 2):

- The `main protection` ruleset is active, matches `.github/rulesets/main.json`, has no bypass actors, and requires code-owner review.
- `CODEOWNERS` names real accounts (@digi3colin and @kohanajs).
- There are no GitHub environments. That is consistent with the laptop path, but `release.yml` cannot run.

**Still open:**

1. A trial pull request showing that a code-owner review is required and that a push dismisses an earlier approval.
2. Create the scoped deploy token and stop using the OAuth login for deploys.

## Privileged operations (A.8.18)

**Cloudflare account members** (read through the API; emails masked):

| Member | Role | 2FA |
|---|---|---|
| `co***@cowise.co` | Super Administrator: All Privileges | on |
| `ko***@cowise.co` | Administrator | **off** |

**Finding:** a Cloudflare administrator has no two-factor authentication. Under the section 3 MFA rule, turn it on, or require it for the account through Cloudflare's member 2FA enforcement.

Operator records: `tools/deploy.mjs`, `migrate-remote` and `check-config --deployed` append to `.audit/privileged-utilities.jsonl`. Keep the records for each release and match them to the Cloudflare audit log.

## Configuration baseline and drift (A.8.9)

**`check:config --deployed`, 1 December 2026:**

| Target | Result |
|---|---|
| eventuai (`worker-cms`) | **Drift, 3 errors:** `ENABLED_PROVIDERS` and `SITE_TITLE` differ from the config, and `APPLE_CLIENT_ID` is deployed but not in the config. Names only; values were not read |
| cowise (`cowise-cms`) | No such Worker (HTTP 404). See above: cowise production is self-hosted |

**Still open:**

- Reconcile the eventuai drift. Either update `wrangler.production.toml` to match what is deployed (if the live values are the intended ones), or redeploy from the config.
- Run the check at each release and in each quarterly evaluation (section 2 schedule).
