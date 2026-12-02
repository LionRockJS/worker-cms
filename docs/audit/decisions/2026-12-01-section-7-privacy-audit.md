# Owner decisions and drills: privacy, retention and audit, 1 December 2026

Decisions for section 7 of the [owner action checklist](../../owner-action-checklist.html), with the staging deletion exercise and the R6 acceptance results.

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.**

## Permitted purposes (A.5.34)

Personal data in the CMS deployments may be used only for these purposes:

1. **Publishing and content:** staff accounts and the content needed to edit and publish websites for cowise and its clients.
2. **Event management:** guest lists, RSVPs, invitations and check-in for events run through eventuai (the events plugin).
3. **Forms and submissions:** what people submit through public forms, used only for the purpose stated on that form.
4. **Security and audit:** sign-in records, IP addresses and audit events, kept to secure the service and investigate incidents.

## Retention schedule (A.5.33, A.8.10)

| Data | Period | Mechanism |
|---|---|---|
| Trash | 90 days | `TRASH_RETENTION_DAYS = "90"`; an administrator runs **Purge expired** |
| Admin job request bodies and user snapshots | 30 days after the job finishes | `JOB_RETENTION_DAYS = "30"`; cron clears them |
| Audit hot copy | 90 days for access and sign-in events, 365 for changes and configuration | As coded in `src/features/audit/sweep.ts` |
| Sealed audit archive | **7 years** | R2 bucket lock on each deployment's audit bucket |
| Finished operation records (`external_operations` rows that are `done` or `resolved`) | **365 days** | No automatic pruning exists yet; this is a code follow-up. Until then, rows are kept |
| Form submissions | 2 years after the form or event closes | Manual: purge per form |
| Backups (NAS) | 30 daily plus 12 month-end copies | Section 1 decision |
| D1 Time Travel | The plan's window | Platform |

**Still open:**

- **Settings:** set these values in each production deployment. Cloudflare staging already has them.
- **Purge expired:** decide who runs it and how often. It could be done during the monthly activity review.

## Individual requests (A.5.34 · Hong Kong PDPO; HIPAA §§164.524, 164.526 if PHI ever applies)

| Request | Deadline | Handled by |
|---|---|---|
| Access (a copy of the requester's data) | **40 days** | Colin Leung |
| Correction | **30 days** | Colin Leung |
| Erasure | Confirm within **30 days** | Colin Leung, the only holder of `pii:erase` |

**Procedure:**

1. **Verify the requester's identity.** Use their sign-in identity, or the contact details already on file. Never send data to a new address without verification.
2. **Find their records.** Check:
   - the user account and access-review export;
   - pages and form submissions found by search (encrypted fields use the blind index);
   - the events plugin's guest lists.
3. **Act on the request:**
   - **Access:** export the matching records.
   - **Correction:** edit the record; the change is audited.
   - **Erasure:** delete and then purge pages and submissions. For encrypted fields, use **Data Erasure** (key destruction). Remove the user account. Ask each plugin operator to delete from their own store.
4. **Tell the requester what expires later.** D1 Time Travel history lasts until the window passes. NAS backups last up to 12 months, and a restore re-applies erasures. Exports already taken and plugin-held data follow their own rules. Audit events keep actor IDs, not content.
5. **Record the request.** Note the date, the deadline, the action taken and the date answered.

## Deletion exercise on Cloudflare staging (A.8.10)

The page held synthetic data only: the name "Drill Person" and the address `drill-erasure@example.com`, on a reserved domain. Staging was in ordinary mode for the drill (below).

| Step | Time (UTC) | Audit event | Result |
|---|---|---|---|
| Create page `2d15365b…` (id 23239937000650) | 15:53:50 | `page.create` | Draft holds the synthetic data |
| Publish (also republished during R6) | 15:54:26 onwards | `page.publish` | Published row exists |
| Delete | 16:20:52 | `page.delete` | Draft and versions moved to trash; no published row remained |
| Purge | 16:21:21 | `page.purge` | All of the copies below are removed |

Counts after the purge:

| Copy | Rows left |
|---|---|
| `pages` | 0 |
| `page_versions` | 0 |
| `trash_pages` | 0 |
| `trash_page_versions` | 0 |
| `PUBLISHED_DB.pages` | 0 |
| Any `lect` containing the address | 0 |
| `audit_events` containing the name or address | 0 |
| `external_operations` containing the name or address | 0 |

**Copies that remain, as the procedure discloses:**

- **D1 Time Travel can still restore the pre-deletion state.** The bookmark for 15:55 UTC is `00000019-00000008-00005134-…`. It expires with the Time Travel window: confirm the plan's window, which is 30 days on Workers Paid.
- **No NAS backup exists yet**, so there is no backup copy to expire.

**Result: pass** for the CMS-held copies.

**Still open:** an encrypted-field erasure (Data Erasure) exercise. It needs a page type that declares sealed fields.

## R6 audit acceptance on Cloudflare staging (A.8.15 · §§164.308(a)(1)(ii)(D), 164.312(b))

### Setup

- **Audit archive:** the `AUDIT_BUCKET` binding points to `worker-cms-staging-audit`.
- **Bucket lock:** rule `audit-retention` covers all prefixes with **7-day retention**, enabled 1 December 2026. Staging holds synthetic data, so the lock is short. Production uses 7 years.
- **Mode switches** (all deployed from pushed commit `206a859`; schema and deployed config checked clean):

  | Time (UTC) | Version | Change |
  |---|---|---|
  | Around 15:30 | `b7ec3b9a…` | `REGULATED_MODE` set to **off** for the drills, because regulated mode refuses every content write |
  | Later | `fd5056ea…` | Microsoft client ID changed to `aa15c0f8…`, at the owner's request |
  | 16:24 | `4ad2539a…` | `REGULATED_MODE` back **on** |

### Fault scenarios

Every fault was staged with direct SQL on staging only, recorded below. Each was reconciled by one cron tick.

| # | Staged | Expected | Observed | Result |
|---|---|---|---|---|
| F1 | 15:54:40: operation `a29e2f95…` set to `sent` and the published row deleted | `resolved`/`reapplied`, attempts 2; row back; two intents | 15:55: `resolved`/`reapplied`, attempts 2. Row back with `last_operation_id = a29e2f95…`. Two `publish.delivery-intent` events with `delivery_id = a29e2f95…` (15:54:26 and 15:55:24) | **Pass** |
| F2 | 16:06:16: fresh operation `04df46c4…` (1 attempt) set to `sent`, row left in place | `resolved`/`confirmed`; no second intent | 16:10: `resolved`/`confirmed`, attempts 1; still one intent | **Pass** |
| F3 | Page unpublished at 16:11:39 (operation `3ee04573…`), then at 16:11:52 the publish operation `04df46c4…` set to `uncertain` | `resolved`/`superseded`; page stays unpublished | 16:15: `resolved`/`superseded`; 0 published rows | **Pass** |
| F4 | 16:16:14: actor (user 1) demoted to `viewer`; operation `1eda5a02…` set to `sent`; published row deleted | `withheld`; not republished | 16:20: `withheld`; 0 published rows. User 1 restored to `admin` at 16:20:33 by SQL | **Pass** |
| F5, F8, F9 | Run 17:00–17:06 with a throwaway failing plugin | | See the [R6 results record](2026-12-01-r6-acceptance-results.md) | **Pass** |
| F6, F7 | Run 17:07–17:11 with queue delivery paused and purged | | See the [R6 results record](2026-12-01-r6-acceptance-results.md) | **Pass** |

**Test-procedure note:** the first F2 attempt reused F1's operation, which already had 2 attempts. It reported `reapplied`, because the resolution reflects the attempt count (`src/features/publish/operations.ts:86`). That was an artefact of the test, not a defect. The clean F2 above used a fresh operation.

**Every SQL statement used** (staging `DB` and `PUBLISHED_DB`). These are not captured by the privileged-utility log:

- `UPDATE external_operations SET state = 'sent' | 'uncertain', [resolution = NULL,] lease_until = 0 WHERE id = '<op>' …`, for the operations `a29e2f95…`, `04df46c4…` and `1eda5a02…`;
- `DELETE FROM pages WHERE uuid = '2d15365b…'` on `PUBLISHED_DB`, at 15:54:40 and 16:16:14;
- `UPDATE users SET role = 'viewer' WHERE id = 1 AND role = 'admin'` at 16:16:14, and its reversal at 16:20:33.

### Not yet run

- Concurrency: a 100-page bulk publish during a cron tick.
- A one-day growth measurement of `external_operations`.
- A plugin-outage volume test, and the rollback rehearsal (`wrangler rollback` to a previous version, then publish again).

### Activity review

- `AUDIT_REVIEW_INTERVAL_DAYS = "30"` is set on staging, and must also be set in production.
- Colin Leung reviews the audit review screen monthly.
- @kohanajs reviews Colin's own activity at the quarterly evaluation.
- Keep dated review records in `docs/audit/reviews/`. None exists yet.

## Findings from this section

| # | Finding | Action |
|---|---|---|
| 1 | The page editor's confirmation prompts use native `confirm()`. Automation that blocks dialogs gets "cancel" silently | None needed. Noted for drill tooling |
| 2 | The admin console logs a CSP violation for an inline style (`style-src` with nonce) | Find the inline style and move it to a nonce or class (G5) |
| 3 | `external_operations` has no pruning, against the approved 365-day period | Code follow-up |
| 4 | R6 F5 to F9 need a failing test plugin and a queued bulk job | Run in a follow-up session |
