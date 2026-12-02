# Owner decisions: access, authentication and keys, 1 December 2026

Decisions for section 3 of the [owner action checklist](../../owner-action-checklist.html).

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.**

Deployments:

| Deployment | Origin | Config | Mode |
|---|---|---|---|
| eventuai | `cms.eventuai.com` | `wrangler.production.toml` in `workers/cms` | ordinary |
| cowise | `cms.cowise.com.hk` | Self-hosted 0xCMS (Node and nginx), older version; configured on that server | Intended to be regulated; not yet verified ([section 4](2026-12-01-section-4-production.md)) |

## Access matrix (A.5.3, A.5.15 · §§164.308(a)(4), 164.312(a)(2)(i))

The approved baseline is the code-default matrix in [W9](../workstreams/w9-identity-access-crypto.md#access-model-as-implemented):

| Role | Job duty | Permissions |
|---|---|---|
| `admin` | Platform owner | Everything, including users, roles, plugins, audit, `pii:reveal`, `pii:erase` and `trash:purge` |
| `editor` | Content author | Read, write, publish, import, delete and restore content; write tags and taxonomies; upload media |
| `moderator` | Reviewer and publisher | Read, publish, delete and restore content |
| `viewer` | Signed-in account with no duty yet | Own profile only |

**Conflicting duties, and changes that need independent approval:**

- Plugin trust grants need a second administrator: identity, scripts and assets, file prefixes, page-type access, and capabilities. Self-approval is refused.
- Classification is never lowered, by anyone.
- **Two or more administrators exist** in each production deployment, so the approval rule can be enforced:
  - cowise enforces it through `REGULATED_MODE`.
  - On eventuai, set `INDEPENDENT_APPROVAL_REQUIRED = "true"`.
- An administrator does not review their own audit trail. @kohanajs reviews activity per the section 2 schedule.

**Individual accounts:** every person signs in with their own provider identity. Shared logins are not allowed.

**Still to do:**

1. Export each deployment's effective matrix (overrides and custom roles), then approve it or flag differences from the table above.
2. Keep one deployed example of an allowed action and one of a denied action.

## Joiners, movers and leavers (A.5.16, A.5.18, A.8.2 · §164.308(a)(3))

Sign-up domains (`ALLOWED_EMAIL_DOMAINS`):

| Deployment | Allowed domains |
|---|---|
| eventuai | `cowise.co`, `cowise.com.hk`, `office.cowise.com.hk` |
| cowise | `cowise.co`, `cowise.com.hk`, `office.cowise.com.hk`, `crystal.com.hk` |

Domains are matched exactly, with no subdomain wildcard. `office.cowise.com.hk` was added on 1 December 2026 for the owner's own account.

*Interpretation to confirm:* the owner chose "cowise.co plus named others" and then listed `cowise.com.hk` for both deployments and `crystal.com.hk` for cowise.

People who need access but have no address in an allowed domain are added deliberately. Record each one as an access decision.

**Still to do:**

1. Set the variable on both deployments.
2. Rehearse onboarding, a role change and offboarding on staging. Record the approver, what changed, and how long revocation took.
3. Review last sign-in data and the actual Cloudflare and GitHub administrator lists.

## Authentication and workstations (A.7.7, A.8.5 · §164.312(d))

**MFA:** required at the identity provider for every account with a role above `viewer`.

| Enabled provider | Evidence required |
|---|---|
| Microsoft | Tenant Conditional Access or security defaults enforcing MFA |
| Google | Workspace 2-Step Verification enforced for the domain |
| GitHub | Two-factor authentication required by the organization, or the account's 2FA status |
| Apple | Apple Account two-factor authentication, which Apple enforces for new accounts |
| Eventuai (eventuai only) | **No MFA exists in `oauth/`.** Accounts above `viewer` must not sign in through it. Either remove it from `ENABLED_PROVIDERS` on eventuai, or keep it only for viewers |

Also keep a bypass test: an account above `viewer` without MFA cannot reach admin.

**Idle timeout (`SESSION_IDLE_TTL`):**

- cowise: 30 minutes (`1800`, already set).
- eventuai: the 8-hour default.

**Workstation rules** for everyone with a role above `viewer`:

- Full-disk encryption (FileVault or BitLocker) on every device used for admin work.
- CMS exports and backups go only on managed or encrypted devices. Delete local copies after use.
- Clear desk: no printed personal data left out, and printed exports are shredded.
- A screen-lock interval was **not adopted** as a rule.

## Keys and secrets (A.5.17, A.8.24)

**Platform:** TLS is terminated by Cloudflare, and D1, R2 and KV are encrypted at rest by the platform. Collect Cloudflare's statement in the section 5 supplier review.

**Plugins:** each plugin gets its own secret. The `PLUGIN_SECRET` fallback stays unset.

**Field-encryption roots:**

- `PII_KEYRING` and `PII_PUBLISH_KEK` are provisioned separately for each deployment, and staging has its own.
- The roots are kept **offline**, on paper or an encrypted USB in a safe. There is no online copy. They are never stored with the NAS backups.

**Rotation schedule:**

| Secret | Routine rotation |
|---|---|
| `JWT_SECRET`, per-plugin secrets, OAuth client secrets, the `PII_KEYRING` `kek` root | Yearly |
| `APPLE_CLIENT_SECRET` | Every 6 months (Apple's limit) |
| Any of the above | Immediately on suspected compromise |

**Rehearsals:** rotate `JWT_SECRET` and the field-key `kek` root on staging, and exercise the credential-compromise procedure. Results are recorded below.

## Emergency access (§164.312(a)(2)(ii))

**Approved path:** the Cloudflare account owner grants the role by direct SQL on the private D1 database.

- The CMS does not audit this.
- Each use is written up in a change record: who, why, the statement run, and the time granted and revoked.
- Each use is matched to the Cloudflare audit log.
- The grant is revoked through the normal audited user-management path as soon as normal access is restored.
- @kohanajs reviews the record.

## Rehearsal results

Filled in as each staging exercise runs.

### `JWT_SECRET` rotation on staging, 1 December 2026

Target: `cms-local-staging.cowise.com.hk`, the staging Docker instance on the `cms.local` Pi, at image `development` (`2db508c`). Operator: Claude Code, on the owner's instruction. Observed by Colin Leung.

| Step | Time (UTC) | Result |
|---|---|---|
| Owner signs in; `/admin` loads | before 13:24 | Pages dashboard served |
| Back up `cms.env` | 13:24:50 | `~/cms.env.staging.bak-20261201-212450-jwt` (mode 600). Keep it until this record is reviewed, then delete it: it holds the old secret |
| Write a new `JWT_SECRET` (`openssl rand -base64 48`; the value was never displayed) and recreate the container | 13:24:50 to 13:24:52 | Container restarted; the new line differs from the backup |
| Service back | 13:25:13 | `/auth/login` returns 200, **23 s** after the change |
| Reload `/admin` with the pre-rotation session | ~13:25 | Redirected to `/auth/login?returnTo=%2Fadmin`. The old access and refresh tokens were both refused |
| Owner signs in again | after 13:25 | Pages dashboard served under the new secret |

**Result: pass.** The rotation ends every session at once and needs no other change.

For production, the procedure is the same with `wrangler secret put JWT_SECRET`. Expect every user to be signed out.

Server-side evidence: the staging audit log records `auth.access` denied with reason `invalid_credentials` at 13:25. That is the pre-rotation token being refused.

### Account lifecycle on staging, 1 December 2026

Same target and operator. The joiner was the owner's second Microsoft account (an outlook.com address), signed in from a separate private browser window. Changes were made through the owner's admin session.

| Stage | Time (UTC) | Audit event | Result |
|---|---|---|---|
| Joiner | 13:28 | `user.create` (actor `plugin:oauth:microsoft`, `role_after: viewer`), then `auth.login`, session #3 | Arrived as Viewer |
| Mover (approved by Colin Leung) | 13:29:14 | `user.roles` (`role_before: viewer`, `role: editor`) | The joiner's next request showed the Pages dashboard. No new sign-in was needed |
| Leaver | ~13:30:12 | `user.delete` (`role_before: editor`, `revoked_session_ids: [3]`) | The account and its Microsoft identity were removed |
| Revocation | next request after 13:30 | n/a | The joiner's open window was sent to sign-in. **Revocation took effect on the very next request.** The sessions were removed in the delete transaction |

Every event was recorded from 187.15.92.9 and attributed to the acting account.

**Access-review export:** `/admin/users/access-review.csv` returns 200 with these columns: `id`, `name`, `email`, `roles`, `sign_in_methods`, `status`, `ip_unrestricted`, `created_at`, `last_sign_in_at`, `active_sessions` and `last_session_activity`. After the rehearsal it lists 1 account.

**Result: pass.**

**Findings from the rehearsal:**

1. Staging has no `ALLOWED_EMAIL_DOMAINS`, so an outlook.com identity could sign up. Set the decided domains on staging too, so it rehearses production behaviour.
2. The user edit page's `<title>` shows the full email address, while the Users list masks it. Fix this in the G3 masking work.

**Still open for this checklist item:**

- Set `ALLOWED_EMAIL_DOMAINS` in production.
- Run the review against the production access-review export.
- List the actual Cloudflare and GitHub administrators. GitHub is recorded in section 2; Cloudflare is still to do.

### Emergency access on staging, 1 December 2026

**Change record.** The owner approved the rehearsal in this session.

| Field | Value |
|---|---|
| Who | Claude Code, acting for the Cloudflare account owner (Colin Leung), over SSH as `cowise@cms.local` |
| Why | Rehearsal of the approved emergency path: every administrator locked out |
| Statement | `UPDATE users SET role='admin' WHERE id=3 AND role='viewer' RETURNING id, role, updated_at` |
| How it was run | `docker compose exec -T cms node_modules/.bin/wrangler d1 execute DB --local` in `~/worker-cms-staging` |
| Granted | 13:34:08 UTC (`users.updated_at`). A follow-up `SELECT` confirmed `role = admin` |
| Revoked | 13:35 UTC, through Users → Edit (audited) |
| Account removed | 13:36 UTC (audited) |

**Audit trail as recorded by the CMS:**

| Time (UTC) | Event |
|---|---|
| 13:33 | `user.create` user #3 (`role_after: viewer`) and `auth.login`, session #4 |
| 13:34 | **Nothing.** The SQL grant leaves no CMS audit event, as expected |
| 13:35 | `audit.read` and `audit.events-read` by **`#3 admin`**. The emergency use is attributed to the emergency account |
| 13:35 | `user.roles` by Colin Leung (`role_before: admin`, `role: viewer`) |
| 13:36 | `user.delete` by Colin Leung (`role_before: viewer`, `revoked_session_ids: [4]`) |

**Result: pass.** The emergency path works without the CMS, and its use is visible from the first privileged action. Revocation goes through the audited path.

The CMS audit log cannot show who made the grant. **Gap:** a reviewer can only detect the grant indirectly, by an `admin` actor with no matching `user.roles` or `user.create` event. Two checks cover this:

1. Production: match each change record to the Cloudflare audit log (D1 query activity under the account).
2. Self-hosted staging has no Cloudflare audit log. There the evidence is this record and the Pi's SSH log.

@kohanajs reviews this record.

### `PII_KEYRING` rotation on self-hosted staging, 1 December 2026 (UTC)

Target: `cms-local-staging.cowise.com.hk`, on the Pi, with staging-only roots. This follows the W9 procedure for both the `kek` and the `idx` sets. Every root was generated on the Pi with `os.urandom(32)` and never displayed.

| Step | Time (UTC) | Result |
|---|---|---|
| Back up `cms.env` | 18:55:46 | `~/cms.env.staging.bak-20261202-025546-kek` (mode 600). It holds the retired roots: delete it after review |
| Add version 2 to `kek` and `idx` and make it `current`; recreate the container | 18:55:46 | `kek` versions [1, 2], current 2; `idx` versions [1, 2], current 2. `/auth/login` served 200 at 18:56:10 |
| Check the keyring against the rules in `keyring.ts` | about 18:56 | Valid: every root is 32 bytes of base64url, the current version exists, and the roots are distinct |
| Sweep (cron tick) | 18:59–19:00 | `[cron] scheduled jobs ok`. No `page_keys` row needed re-wrapping (count on `kek` version 1: 0) |
| Remove version 1 from both sets; recreate | 19:00:49 | `kek` [2], `idx` [2]. Served 200 at 19:01:13 |
| Next cron tick | 19:05–19:06 | `[cron] scheduled jobs ok` |

**Result: the procedure works end to end, with no data at risk.**

**Limitation:** **no deployment encrypts any field yet.** Neither `cmsConfig.sensitiveFields` nor any registered plugin declares one; Pi staging has 0 `page_keys`; and eventuai production has no `page_keys` table at all. So this rehearsal could not show re-wrapping of real page keys. That behaviour is covered by `test/field-crypto-sweep.test.ts`. Repeat the rehearsal on data the first time a page type declares sensitive fields.

**Finding:** the Cloudflare staging Worker's `PII_KEYRING` cannot be rotated in place. Its roots were generated for staging and kept nowhere, and Worker secrets cannot be read back, so a new version cannot be added beside the old one. That is harmless while no data is sealed. In production, the section 3 rule (roots kept offline) is what makes rotation possible.

**Credential-compromise coverage so far:**

| Credential | Status |
|---|---|
| `JWT_SECRET` (signs everyone out) | Rehearsed |
| `PII_KEYRING` | Rehearsed |
| Session revocation through role change and removal | Rehearsed |
| OAuth client secret rotation | **Not rehearsed**: needs the owner in Entra (new client secret, then `wrangler secret put MICROSOFT_CLIENT_SECRET`) |
| Per-plugin secret rotation | **Not rehearsed**: no plugin is registered on a staging instance today |

