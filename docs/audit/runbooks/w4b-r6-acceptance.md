# W4b R6 · release-candidate acceptance for durable writer evidence

R3–R5 are done in source:
- the [writer register](../../compliance/writer-register.json) and its check;
- external operation records for publication, plugin hooks, queued plugin dispatch and first job signals;
- destination lookups and reconciliation.

R6 is the part a checkout cannot prove: the same behavior on a **release candidate in a staging environment**, with the evidence kept. Run it once per release that changes a writer, an external effect or the schema. Nothing here authorizes regulated writes.

## Before you start

1. **A staging Worker with its own resources.** It has its own D1 databases, R2 bucket, queue and credentials, never production's. Prove the separation with the configuration check:

   ```bash
   npm run check:config -- -c wrangler.staging.toml -c wrangler.production.toml
   ```

2. **The candidate's migrations applied, and the schema and config checked.** Each run is recorded in `.audit/privileged-utilities.jsonl`; keep that file with the evidence.

   ```bash
   npm run db:migrate:remote -- -c wrangler.staging.toml
   ```

   ```bash
   npm run check:schema -- -c wrangler.staging.toml
   ```

   ```bash
   npm run check:config -- -c wrangler.staging.toml --deployed
   ```

3. **The candidate deployed** from its pushed commit, with `npm run deploy -- -c wrangler.staging.toml` or the verified release workflow.
4. **CI green on the candidate commit.** `npm test` there includes the writer register, trust boundaries, secure patterns, dependency policy and every Worker regression named in the [writer inventory](../plans/w4b-remaining-scope-2026-11-02.md).

The scenarios below use direct SQL on **staging only**, to stage a fault that would otherwise need a crashed Worker. Run each as:

```bash
npx wrangler d1 execute DB --remote -c wrangler.staging.toml --command "<sql>"
```

Record each one in the change record. These raw commands are not captured by the privileged-utility log.

The cron runs every 5 minutes. Within one tick, the core sweep marks expired sends `uncertain` before the publish and jobs features reconcile, so one tick is enough.

## Fault scenarios

Each scenario has a staging action and the state that must follow. For each, keep: the SQL output, the matching audit events, and the time.

| # | Stage | Expect after one cron tick |
|---|---|---|
| F1 | Publish a page. Then: `UPDATE external_operations SET state = 'sent', lease_until = 0 WHERE kind = 'publish.page' AND state IN ('done', 'resolved') ORDER BY rowid DESC LIMIT 1`, and delete that page from the published `pages` table. | The operation is `resolved`/`reapplied` with `attempts` 2. The published row is back, with `last_operation_id` equal to the operation id. There are two `publish.delivery-intent` audit events with that `delivery_id`. |
| F2 | Same as F1, but leave the published row in place. | `resolved`/`confirmed`, with no second intent. |
| F3 | Publish, then unpublish, the same page. Mark the **publish** operation `uncertain`. | `resolved`/`superseded`; the page stays unpublished. |
| F4 | Same as F1, but first change the actor's role to `viewer`. | The operation is `withheld` and the page is not republished. |
| F5 | Configure a plugin publish target that returns 500. Publish. | A `publish.page` operation for `plugin:<id>` stays `uncertain`. `GET /admin/settings/publication-operations` lists it. `POST …/<id>/resolve` with a reason, and the `X-CMS-Form-Token` header value from that `GET`, closes it as `manual`, and a `publish.operation-resolve` audit event carries the reason. |
| F6 | Queue a bulk action, then before the consumer runs: `UPDATE external_operations SET state = 'uncertain' WHERE id = 'queue:<job id>'` and `UPDATE admin_jobs SET status = 'queued', attempts = 0 WHERE id = '<job id>'`. | The jobs cron resends the signal; the job runs once; the operation is `resolved`/`reapplied`. |
| F7 | As F6, then submit the same bulk action again. | The first job's operation stays `uncertain` (a resubmission). The second job runs. Nothing runs twice. |
| F8 | Point a plugin's hook endpoint at a 503. Save a page that fires the hook. | The save succeeds. A `plugin.hook` operation is `uncertain`, and the request carried `x-cms-operation-id`. |
| F9 | Make a plugin admin job's dispatch fail with a 500. | The job is `failed` with its outcome receipt; a `plugin.dispatch` operation `job:<id>` is `uncertain`. |

Check the open operations at any time:

```sql
SELECT id, kind, destination, state, resolution, attempts, created_at, updated_at
FROM external_operations WHERE state IN ('sent', 'uncertain') ORDER BY rowid;
```

## Concurrency and capacity

- **Bulk publish under the sweep.** Publish a 100-page slice while a cron tick runs. Expect one `publish.page` operation per destination per slice. No operation is resolved `reapplied` unless its target was actually missing.
- **Growth.** Every publication, withdrawal, tag sync, hook delivery, plugin dispatch and first job signal adds a row. Measure a normal day on staging:

  ```sql
  SELECT kind, state, COUNT(*) FROM external_operations
  WHERE created_at >= datetime('now', '-1 day') GROUP BY kind, state;
  ```

  The table is kept with the audit record and is not pruned automatically. **A retention rule needs an owner decision** (for example, prune `done` and `resolved` rows older than the audit hot window). Until then, plan storage from this rate.
- **A plugin outage fills the operator queue.** Each failed hook is one uncertain row. Measure how many an hour of outage produces. Decide whether hooks need bulk resolution before production.

## Migration and rollback

- The migrations are additive:
  - private `0016_external_operations.sql`: the table, plus `last_operation_id` on `pages` and `tags`;
  - published `0004_operation_markers.sql`: the same two columns.
- Rolling the code back to a commit before R5a leaves the table and columns unused. Older code neither reads nor requires them.
- Before rolling back across a later migration, run:

  ```bash
  npm run check:upgrade -- --from <deployed commit>
  ```

- Rehearse once on staging:
  1. deploy the candidate;
  2. publish;
  3. roll back with `npx wrangler rollback <previous version>`;
  4. publish again;
  5. confirm publication works and the new rows simply stop appearing.

## Evidence to keep

- The candidate commit, its CI run, the staging version id and the `.audit/privileged-utilities.jsonl` entries.
- For F1–F9: the before and after SQL output, and the audit events by `delivery_id` or operation id.
- Growth measurements and the retention and hook-volume decisions.
- The rollback rehearsal.

## Known follow-ups

- The operator queue is a JSON API; there is no admin screen yet. Since 2 December 2026, `POST …/resolve-bulk` closes up to 100 operations per call, for example after a plugin outage.
- The `…/check` endpoint reconciles publication operations only. Job signals are reconciled by the jobs cron.
- Plugin hooks and dispatch have no destination lookup. An optional plugin `GET /__plugin/operations/:id` (contract D3) would let them resolve automatically.
- Four writing functions have no callers and are candidates for removal:
  - `savePageVersion` and `deletePageVersion` (registered as `unused`);
  - `saveLimitValues` and `saveCreditValues` (which reach the settings store).
