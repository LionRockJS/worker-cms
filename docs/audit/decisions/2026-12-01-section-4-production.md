# Owner decisions and checks: production and release permissions, 1 December 2026

Decisions and checks for section 4 of the [owner action checklist](../../owner-action-checklist.html).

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

### Update, 2 December 2026: no real drift; baseline approved

**The eventuai "drift" was a stale local file.** eventuai is released by **Cloudflare Workers Builds**, a Git-connected build that runs `npx wrangler deploy -c wrangler.eventuai.toml`. The live Worker matches the tracked `wrangler.eventuai.toml` exactly. The three variables reported on 1 December differed only from the local, gitignored `wrangler.production.toml`. The live values are: Apple sign-in enabled, `APPLE_CLIENT_ID = com.eventuai.cms`, and `SITE_TITLE = 0xCMS.service`.

**Owner decisions:**

1. **The tracked `wrangler.eventuai.toml` is authoritative for eventuai.** `wrangler.production.toml` was re-synced as a copy of it plus the pinned `account_id`. A `--deployed` drift check is now clean for both eventuai and Cloudflare staging ([drift log](../reviews/config-drift-log.md)).
2. **Configuration baseline approved as coded.**
   - Rules CB-01 to CB-12 in `tools/check-config.mjs` are hard errors.
   - CB-13 to CB-15 are review notes; CB-14 and CB-15 are accepted, with workers.dev kept on.
3. **Recurring check.** The Monday scheduled task (`cms-weekly-vulnerability-audit`, now "Weekly CMS vulnerability and drift check") also runs `check:config --deployed` for both Workers and appends to the [drift log](../reviews/config-drift-log.md). The check also runs at every release.
4. **The release path for eventuai stays Workers Builds, with commit tags.** This amends the section 4 release-path decision for eventuai.
   - **Owner action:** in the Cloudflare dashboard (worker-cms → Settings → Build), set the deploy command to:

     ```bash
     npx wrangler deploy -c wrangler.eventuai.toml --tag "$(echo "$WORKERS_CI_COMMIT_SHA" | cut -c1-12)" --message "$(echo "$WORKERS_CI_COMMIT_SHA" | cut -c1-12) Workers Builds"
     ```

   - Restrict builds to the `main` branch.
   - The tag is the 12-character commit ID that `npm run deploy` also uses. `tools/check-dependencies.mjs --deployed` reads it, so eventuai releases become auditable.
   - **Gap:** Workers Builds does not run the `npm run deploy` gates. Rely on the `main` ruleset (required CI checks and code-owner review) as the gate.

**Still open:**

- Change the Workers Builds deploy command and branch.
- Confirm the next eventuai version carries a commit tag.
- `wrangler.eventuai.toml` has no `account_id` (CB-13). Workers Builds supplies the account. Pinning it would put the account ID in the public repository: decide later.

## Cloudflare staging deployment, 1 December 2026

The owner approved the push and deploy in this session. The operator records are in `.audit/privileged-utilities.jsonl` (`deploy` at 14:22:45 UTC; `check-config` at 14:23).

| Step | Result |
|---|---|
| Push `development` | `9d581e6..6810259` |
| Remote migrations (`npm run db:migrate:remote -- -c wrangler.staging.toml`) | `DB` and `PUBLISHED_DB` fully migrated; "No migrations to apply" afterwards |
| First deploy | Version `2c1af54e-9871-49b3-a69d-6bd98583b289`, commit `6810259` |
| Secrets | `JWT_SECRET`, `PII_KEYRING` (`kek` and `idx` version 1) and `PII_PUBLISH_KEK`. All were generated locally and are staging-only; values were never displayed; the temporary file was deleted. **Not held offline:** these roots protect synthetic data only |
| First probe | `/auth/login` returned 503 "Audit log unavailable": a read from a container not listed in `REGULATED_INVENTORY` was refused (fail-closed, as designed) |
| Classification policy | Direct SQL on staging `DB`: `INSERT INTO data_classes (container_kind, container_key, class, note) VALUES ('table','users','pii', …)` returned id 1. This setup step is not audited by the CMS and is recorded here |
| Inventory | 16 entries: `table:users` as `pii`; `page_type:default` and the runbook's metadata tables (settings, locales, roles, page and block types, plugin registry and approvals, pages, trash pages) as `public` |
| Redeploy | Version `79ee3fd4-0e5f-4f87-85ed-960a878e29c1`. `/auth/login` returns 200 ("Sign In - 0xCMS staging"); `/admin` redirects to sign-in |
| Drift (`--deployed`) | Baseline ok. **1 error:** `MICROSOFT_CLIENT_SECRET` is not set (owner action) |

**Owner actions, done 1 December 2026:**

- Added the staging callback URI in Entra. The first attempt failed with AADSTS50011 at 14:57:35 UTC; the URI was then corrected.
- Set `MICROSOFT_CLIENT_SECRET`. `check:config --deployed` is now clean.

**Further setup:**

| Step | Result |
|---|---|
| Allowed domains | Added `office.cowise.com.hk`, because matching is exact and the owner's account is on that subdomain. Version `95b10e81-9b69-44ba-a870-3278d1dc29f5` |
| First sign-in | Staging user 1 created as `viewer` at 14:57:59 UTC. `/admin` then returned 503: another container was missing from the inventory |
| Classification policy | The code announces reads from more tables than the runbook's metadata list. Staging policy now classes five tables as `pii`: `users`, `user_sign_ins`, `user_oauth_identities`, `audit_events` and `security_reports` (ids 3 to 6 plus 1) |
| Setup error | A shell word-splitting mistake inserted id 2 with one key that joins those four table names. It was **not deleted**: deleting a policy row does not clear its retained floor, and clearing floors is a governed transition. The bogus key is declared `pii` in the inventory so the inventory still matches policy. It names no real container |
| Inventory | 41 entries: `page_type:default`, 35 tables as `public`, and the five personal-data tables plus the bogus key as `pii`. **This is a staging approximation, not the approved production classification** (G3 and W1 still need that) |
| Redeploy | Version `d2e0a5db-3f37-4285-92d6-df27892ed805`. `/admin` serves the dashboard to the signed-in viewer |

**Finding for the regulated runbook:** its metadata-source list is incomplete. Reads are also announced for:

- `user_sign_ins`, `user_oauth_identities`, `audit_events` and `security_reports`;
- `credit_*` and `plugin_credit*`;
- `admin_jobs`, `external_operations` and `record_holds`;
- `publication_approvals` and `page_sensitivity_floors`;
- `plugin_state`, `plugin_sequences`, `plugin_capability_approvals` and `plugin_approval_proposals`;
- `submission_erasures`, `taxonomies` and `data_classes`.

A fresh regulated install fails closed until all of them are declared. Generate the required inventory from the code, or list it in full in the runbook.

**Finding:** `npm run deploy` rewrites the tracked file `src/generated/build-info.ts` with the deployed commit. The tree is therefore dirty after every deploy, and the next deploy refuses until the file is restored with `git restore src/generated/build-info.ts`. Fix this in the deploy tooling: stop tracking the file, or restore it after the build.

**First administrator (emergency path, change record).** The owner approved this in this session.

| Field | Value |
|---|---|
| Who | Claude Code, acting for the Cloudflare account owner (Colin Leung), using the owner's wrangler login on the Mac |
| Why | A fresh staging database has no administrator. The section 3 direct-SQL path was chosen over a new sign-in with `INITIAL_USER_ROLES` |
| Statement | `UPDATE users SET role='admin' WHERE id=1 AND role='viewer' RETURNING id, role, updated_at` |
| How it was run | `npx wrangler d1 execute DB --remote -c wrangler.staging.toml` |
| Granted | 15:03:33 UTC. The statement returned `role = admin`. `updated_at` did not change, so the database holds no timestamp for this grant |
| Verified | The Users screen shows user 1 as Administrator |
| Revocation | Not planned: this is the standing staging administrator |
| Cross-check | Match to Cloudflare's audit log for D1 activity on `cms-staging` around 15:03 UTC |
