# R6 acceptance on Cloudflare staging: F5–F9, concurrency, growth and rollback, 1 December 2026

These are the rest of the W4b R6 release-candidate scenarios from the [runbook](../runbooks/w4b-r6-acceptance.md), run on `worker-cms-staging`. F1–F4 passed earlier the same day; see the [section 7 record](2026-12-01-section-7-privacy-audit.md). All times are UTC on 1 December 2026, the clock the Worker, D1 and audit events use.

- **Run by:** a Claude Code session for Colin Leung (owner). Admin actions used staging user 1 (Colin Leung), signed in through Microsoft.
- **Candidate:** commit `eb89df6` on `origin/development`. It was deployed through the gated `npm run deploy`, which passed type-check, 4246 tests and the schema check. It was deployed from a clean worktree at that commit, so the shared checkout was not touched.
- **Data:** synthetic only. Page names start with "R6". No personal data was used.
- **Production:** not touched. Only `wrangler.staging.toml` and staging resources were used.

## Mode switches and versions

| Time | Version | Change |
|---|---|---|
| 16:56:37 | `39c3e49d…` (`eb89df6`) | `REGULATED_MODE` set **off** for the drills |
| 17:21:27 | `fd5056ea…` (`206a859`) | Rollback rehearsal: `npx wrangler rollback` |
| 17:24:02 | `486207d8…` (`eb89df6`) | `REGULATED_MODE` back **on** |

Each gated deploy is recorded in `.audit/privileged-utilities.jsonl`. The deploy worktree's entries are copied into the main checkout's log. `wrangler rollback` and the queue commands below are not captured by that log, so they are recorded here.

## Test plugin

The plugin was a throwaway Worker, `cms-r6-test-plugin-staging`, in the Cowise Idea Lab account. It was deployed before 16:54, registered at 16:57:47 (`plugin.create`, `plugin.identity.claim`) and unregistered at 17:06:50 (`plugin.delete`, identity pin removed). The Worker itself was deleted at 17:07:25.

- Its manifest id was `events`. The host queues a plugin admin action as a background job only for that id, on `/events/<n>/duplicate` or `/events/<n>/delete` (`src/features/plugins/routes/admin-proxy.ts:427`). F9 therefore needs that id.
- It declared `publishTarget: true` and the `update` hook, later also `create` and `publish`. Publish endpoints returned **500**, hook endpoints **503**, and admin POSTs **500**.
- It logged the method, path and `x-cms-operation-id` of each request. These were captured with `wrangler tail`.

## Fault scenarios F5–F9

| # | Staged | Expected | Observed | Result |
|---|---|---|---|---|
| F5 | 17:00:34: published page `23240324013655` (uuid `f0c14949…`) with the plugin target returning 500 | `publish.page` for `plugin:events` stays `uncertain`; the GET lists it; resolve with a reason closes it `manual`; `publish.operation-resolve` carries the reason | Operation `834c1eb5…` (`plugin:events`) was `uncertain` with 1 attempt. The D1 operation `0515990b…` was `done`. The plugin received `x-cms-operation-id: 834c1eb5…`. It was still `uncertain` after the 17:05 tick (`publication operations: {"unknown":1}`), and `GET /admin/settings/publication-operations` listed it. A resolve with a 5-character reason got `400 reason_required`. At 17:05:45 a resolve with a reason closed it `resolved`/`manual`, and `publish.operation-resolve` (17:05:45.507) carries the reason. A second resolve got `409 operation_not_uncertain` | **Pass** |
| F6 | Queue delivery paused (17:07:28). Bulk publish of page `23240354114832` queued as job `7c176b51…` (17:07:33), then the queue was purged to simulate a lost signal. 17:07:52: runbook SQL (below). Delivery resumed at 17:08:16 | The jobs cron resends; the job runs once; the operation is `resolved`/`reapplied` | The 17:10 tick logged `job signals: {"reapplied":1,…}`. `queue:7c176b51…` became `resolved`/`reapplied`, attempts 2. The job had one `job.claim` (attempt 1) and finished `done` at 17:10:23. There was exactly one `publish.page` operation (`9d1948f5…`), and the published row carries it as `last_operation_id` | **Pass** |
| F7 | While paused: the same kind of bulk action (unpublish page `23240324013655`) queued as job A `10d08bed…` (17:08:01). Queue purged; 17:08:14: runbook SQL on job A. Delivery resumed, then the identical request was resubmitted as job B `8f049124…` (17:08:23) | A's operation stays `uncertain` (resubmission); B runs; nothing runs twice | B ran once (claimed 17:08:31, `done`, one `publish.unpublish` `73db7f68…`). The 17:10 tick logged `…"resubmitted":1`. `queue:10d08bed…` stayed `uncertain`, and job A stayed `queued` with 0 attempts, never claimed | **Pass** |
| F8 | Page `23240354114832` (uuid `591b8690…`) saved at 17:04:25 with the hook returning 503. See the note below the table: its page access policy was first disabled by SQL | The save succeeds; `plugin.hook` is `uncertain`; the request carried `x-cms-operation-id` | The save succeeded (`page.update` at 17:04:27.017). `user.hook` intent had `delivery_id` `b23dffbe…`, and operation `b23dffbe…` (`plugin.hook`, `plugin:events`) was `uncertain`. The plugin received `x-cms-operation-id: b23dffbe…`. It was still `uncertain` after the 17:05 tick, then resolved `manual` at 17:05:46 with the reason audited | **Pass** |
| F9 | 17:01:18: `POST /admin/plugins/events/events/1/duplicate` (queued as job `2cc86fb2…`); the plugin returned 500 | The job is `failed` with its outcome receipt; `plugin.dispatch` `job:<id>` is `uncertain` | The job was `failed` with the error "Plugin action returned 500". The audit trail runs `job.enqueue` → `job.claim` → `user.job-disclosure` → `job.outcome` (status `failed`). `job:2cc86fb2…` (`plugin.dispatch`) was `uncertain`, and the plugin received `x-cms-operation-id: job:2cc86fb2…` and `x-cms-background-job: 1`. It was still `uncertain` after the 17:05 tick, then resolved `manual` at 17:05:47 with the reason audited | **Pass** |

**F8 staging note: hooks skip pages that have a per-page access policy.** Hook delivery sends only pages with **no enabled** access policy (`legacyPageFilter` in `src/features/plugins/hooks.ts`). Every page created in the admin gets an owner-only policy, mode 600 (`src/core/compliance/evidence/pages/draft-content.ts:93`), and the access screen cannot turn one off. Saving and creating admin pages at 16:58–17:03 therefore sent no hook and logged nothing. To exercise F8, the F8 page's policy was disabled by SQL. This models a page created by a plugin or a legacy page. The policy was restored at 17:06:53. See finding 1.

### SQL staged (staging `DB` only)

| Time | Statement | Purpose |
|---|---|---|
| 17:04:20 | `UPDATE page_access_policies SET enabled = 0 WHERE page_uuid = '591b8690-2f69-48bc-82f0-836d0758c4a3' AND enabled = 1` | F8: a page without a per-page policy |
| 17:06:53 | `UPDATE page_access_policies SET enabled = 1 WHERE page_uuid = '591b8690-2f69-48bc-82f0-836d0758c4a3' AND enabled = 0` | F8 cleanup |
| 17:07:52 | `UPDATE external_operations SET state = 'uncertain' WHERE id = 'queue:7c176b51-0d9f-415a-b618-c4dde52f0b17'` | F6 |
| 17:07:52 | `UPDATE admin_jobs SET status = 'queued', attempts = 0 WHERE id = '7c176b51-0d9f-415a-b618-c4dde52f0b17'` | F6 |
| 17:08:14 | `UPDATE external_operations SET state = 'uncertain' WHERE id = 'queue:10d08bed-a495-4ffe-acc0-7d475252e41b'` | F7, job A |
| 17:08:14 | `UPDATE admin_jobs SET status = 'queued', attempts = 0 WHERE id = '10d08bed-a495-4ffe-acc0-7d475252e41b'` | F7, job A |
| 17:11:03 | `UPDATE admin_jobs SET status = 'failed', error = 'R6 F7 drill: resubmitted as 8f049124; closed by operator', completed_at = <now>, updated_at = <now> WHERE id = '10d08bed-a495-4ffe-acc0-7d475252e41b' AND status = 'queued' AND attempts = 0` | F7 cleanup: the abandoned duplicate would otherwise stay queued and count in `jobsQueued` |
| 17:11:27 | `INSERT INTO pages (id, name, slug, weight, timezone, page_type, lect)`: 100 rows `R6 load page 001–100` (`r6-load-001…100`, ids `23240402770001–…0100`, no creator and therefore no access policy), plus one `create` row each in `page_versions` | Concurrency setup |

**Queue commands** (staging queue `cms-staging-admin-jobs`):
- `wrangler queues pause-delivery` at 17:07:28.
- `wrangler queues purge --force` at 17:07:50 (F6) and 17:08:1x (F7).
- `wrangler queues resume-delivery` at 17:08:16.

**Operator closures** (`POST …/resolve`, each with a reason, each with a `publish.operation-resolve` event):
- F5 `834c1eb5…`, F8 `b23dffbe…` and F9 `job:2cc86fb2…` at 17:05:45–47;
- the 10 outage-test hooks at 17:06:34–40;
- F7 job A's signal `queue:10d08bed…` at 17:11:00.

## Concurrency and capacity

**Bulk publish under the sweep: pass.** 100 draft pages were bulk-published in one slice.

- **First run.** Submitted 17:15:15. The slice ran 17:15:17.75–19.32 and the cron started at 17:15:19.74, so they did not overlap. Result: one `publish.page` operation (`609e91d0…`, 100 targets, `done`, attempts 1) and one delivery intent.
- **Second run** (republish of the same 100 pages). Submitted 17:20:19.9. The cron ran 17:20:19.69–28.25 (8.6 s), and the slice ran entirely inside it, 17:20:23.42–26.51. Result: one `publish.page` operation for `d1` (`3958323d…`, 100 targets, `done`, attempts 1). No operation was marked `uncertain` or resolved `reapplied`. All 100 published rows carry `last_operation_id = 3958323d…`, and the tick's backlog line reported `externalOperationsOpen: 0`.

**Growth.** On staging this was a drill day, not a normal one:

| kind | state | rows |
|---|---|---|
| `publish.page` | `done` 4, `resolved` 3, `withheld` 1 | 8 |
| `publish.unpublish` | `done` | 3 |
| `plugin.hook` | `resolved` | 11 |
| `plugin.dispatch` | `resolved` | 1 |
| `queue.send` | `done` 4, `resolved` 2 | 6 |
| **Total** since 15:54 | | **29**, about 13 kB |

The rate per action is the useful planning figure:
- one row per publication or withdrawal **per destination per slice of up to 100 pages**;
- one per hook delivery per subscribed plugin per 100 pages;
- one per plugin admin job;
- one per first job signal.

A 100-page row holds about 4 kB of target uuids, and a single-page row about 0.4 kB.

**Retention:** the 365-day period for finished rows is already approved (section 7). Automatic pruning is still a code follow-up.

**Plugin outage volume.**
- **Rows.** With the plugin down, 10 saves of a hook-enabled page in 14 s produced exactly **10** `uncertain` `plugin.hook` rows, one per event per subscribed plugin. A failing publish target adds one per publication per plugin target, and a failing dispatch one per job. An hour of outage therefore leaves (hook-firing page events in that hour) × (subscribed plugins) rows, plus failed publications and jobs.
- **Clearing them.** Each row is resolved by its own API call: the 10 took 6 s, about 0.6 s each. There is no admin screen and no bulk resolve.
- **Effect of finding 1.** Only pages without an access policy fire hooks, which today means pages created by plugins (for example the events plugin's guests). Admin edits add nothing.

**Owner decision still needed:** whether hooks need bulk resolution before production. That depends on the hook-subscribing plugins and the volume of pages they create.

## Rollback rehearsal: pass (mechanics)

1. Candidate `39c3e49d…` deployed, and publications made on it (above).
2. 17:21:23: `npx wrangler rollback fd5056ea-ae52-4cc5-9634-5ebf87c0895e -c wrangler.staging.toml -m "R6 rollback rehearsal 2026-12-01"`. The previous drill version (`206a859`, regulated off) was at 100% of traffic at 17:21:27.
3. 17:21:36: published page `23240324013655` again. The request was served by `fd5056ea…` (wrangler tail), created operation `88da1198…` (`done`), and the published row carries it.
4. Then the regulated-mode deploy below rolled forward to `eb89df6`.

**Limitation:** staging has no version older than R5a, and `206a859` to `eb89df6` changes only documentation. This exercised the rollback mechanics and publishing after a rollback. It could not show "the new rows simply stop appearing", which needs a pre-R5a build. Rehearse that against the first production release that crosses a schema change, with `npm run check:upgrade -- --from <deployed commit>`.

## Back in regulated mode

- **17:24:02:** version `486207d8-6338-4eed-8789-d0098280f544` deployed from `eb89df6` with `REGULATED_MODE = "true"` through the gated deploy (4246 tests passed, schema check clean).
- **17:24:** `npm run check:config -- -c wrangler.staging.toml --deployed` was clean: `[baseline] ok`, `[drift] ok`. It shows two standing REVIEW notes, CB-14 (workers.dev) and CB-15 (preview URLs). Staging is served on workers.dev.
- **17:24:26:** an admin write (`POST …/publication-operations/x/resolve`) was refused with `503 regulated_writes_unavailable`.
- **Open operations at the end:** 0.

## Findings

| # | Finding | Action |
|---|---|---|
| 1 | Plugin lifecycle hooks are never sent for pages created in the admin. Every admin-created page gets an owner-only access policy (mode 600), hook delivery skips pages with an enabled policy, and the access screen cannot disable one. The skip is silent: nothing is logged or audited | Owner or developer decision: confirm this is intended (no hook disclosure of access-controlled pages) and document it in the plugin API. If not, define which policies may be disclosed to which plugins. Consider a log line when pages are skipped |
| 2 | The operator queue resolves one operation per call, about 0.6 s each, with no admin screen (already a known follow-up) | Owner decision on bulk resolution before production (above) |
| 3 | A resubmitted job (F7) leaves the original job `queued` indefinitely, and it counts in the `jobsQueued` backlog metric. There is no operator action to close it; it was closed here by SQL | Code follow-up: let the job resolve endpoint or the jobs cron mark a `resubmitted` job abandoned |
| 4 | `GET /admin/settings/publication-operations` lists all uncertain operations, including `plugin.hook`, `plugin.dispatch` and `queue.send`, not only publication ones. The name undersells it | Documentation, or rename with the admin screen |

### Fixes, 2 December 2026

The owner chose option A (bulk close) for finding 2. All three fixes pass the full `npm test` (132 files, 4,252 tests, all register and policy checks). They are not yet deployed.

| # | Fix | Where | Tests |
|---|---|---|---|
| 1 | **A regression from `a1e8d7e` (18 Nov).** Hook delivery now filters by plugin, not by the user-facing page policy. A page with no policy goes to every subscriber, as before. A page with an enabled policy, which includes every admin-created page, goes only to a plugin whose manifest declares its type and that an admin approved for read or write (`approvedReadablePageTypes`, `pageTypeScopeAllows`). Withheld pages are logged with the plugin and the event. Documented in `docs/plugin-api.md` | `src/features/plugins/hooks.ts`, `src/features/plugins/page-types.ts` | `test/plugins.test.ts`, three cases: an approved owned type is delivered; an unapproved or undeclared type is withheld; a page with no policy is still delivered |
| 2 | `POST /admin/settings/publication-operations/resolve-bulk` (`menu:manage`) closes up to 100 uncertain operations as `manual` under one reason. They are selected by `ids`, or by a filter of `kind`, `destination` and `createdBefore`. The batch is atomic: a count guard means that if any selected operation changed first, nothing commits and the caller gets 409. One `publish.operation-resolve-bulk` audit event lists every id. Documented in the R5 operation contract and the R6 runbook | `src/features/publish/routes.ts` | `test/publication-operations.test.ts`: invalid selections are refused, filter and id selection work, non-uncertain rows are skipped, the audit detail is correct, and an empty selection returns 404 |
| 3 | Once a resubmitted duplicate has finished, the jobs cron closes the earlier job in one audited batch: the job becomes `failed` ("Superseded by job …"), its operation is resolved `superseded`, and a `job.outcome` event records `superseded_by`. The compare-and-swap only touches a job still queued and never claimed. While the duplicate is still running, both are left alone | `src/features/jobs/queue.ts` (`supersedeQueuedJob`), `src/features/jobs/signals.ts` | `test/job-signals.test.ts`: a finished duplicate closes the original; a claimed original is never closed; the existing still-queued case is unchanged |

Finding 4 (the endpoint name) is unchanged; the bulk route keeps the existing prefix.

## Synthetic data left on staging

- Pages "R6 F5 plugin publish test" (`23240324013655`, published), "R6 F8 hook test" (`23240354114832`, published) and "R6 load page 001–100" (published).
- Admin jobs `2cc86fb2…` (failed), `7c176b51…`, `8f049124…`, `ba3ce562…` and `42e2ac8c…` (done), and `10d08bed…` (failed, closed by SQL).

All are synthetic. They can stay as load-test seed data or be deleted and purged before the section 8 load test.
