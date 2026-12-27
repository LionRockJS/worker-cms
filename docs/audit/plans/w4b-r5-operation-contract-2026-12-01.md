# W4b R5 · external operation contract · 1 December 2026

Status: **decided 1 December 2026** (D1–D4 below). Implementation proceeds in the slices at the end. The [writer register](w4b-remaining-scope-2026-11-02.md) asks for this contract before R4 adds cross-store recovery.

## Problem

Local D1 writes are covered: the [mutation runner](audited-mutation-runner-plan-2026-11-28.md) commits each change with its receipt, and E11 reconciles a lost acknowledgement inside the same invocation. Effects outside the private D1 transaction are not covered the same way. These are:

- publication and withdrawal to the published D1, R2 and plugin targets;
- plugin hooks and queued plugin dispatch;
- queue sends;
- trash withdrawal.

Today each such effect writes an audit **intent** row carrying a fresh `delivery_id`, then calls the destination. Publication also writes an outcome row: `returned`, `uncertain` (the call threw) or `withheld` (authority failed). That leaves four gaps:

1. **No durable state.** The audit rows are evidence, not a work record. If the Worker exits between intent and outcome, nothing notices.
2. **No lookup.** An `uncertain` result is never resolved. No destination records which delivery wrote it, so nobody can tell whether the effect happened.
3. **No controlled retry.** A failed or uncertain effect is retried only by a person repeating the action.
4. **No idempotency at plugins.** Plugin calls carry no delivery id, so a plugin cannot tell a retry from a new request.

## Contract

### 1. Operation identity

Every external effect gets one **operation id**, a UUID that is the existing `delivery_id`. It is created before the effect and travels:

- in the audit intent and outcome rows (as today);
- in a durable **operation record** (below);
- to the destination: as a marker column or metadata for stores the CMS owns, and as an `x-cms-operation-id` header for plugins.

A retry reuses the operation id. A new user action gets a new one.

### 2. Operation record

A row in a new private-D1 table `external_operations`. It holds:

- **Identity:** `id`, `kind` (for example `publish.page`, `publish.unpublish`, `publish.tags`, `plugin.hook`, `plugin.dispatch`, `queue.send`), `destination` and `target`. The target is page UUIDs or a tag id list, never content.
- **Actor:** its kind and id, so authority can be rechecked. No session secret is stored.
- **Lifecycle:** `state` (`sent → done | uncertain`, or `withheld` when refused before sending; `uncertain → resolved`), `attempts`, `lease_until`, `created_at`, `updated_at`, `resolved_at`, and `resolution` (`confirmed`, `reapplied`, `superseded`, `abandoned` or `manual`). The audit intent row already marks the intent, so the record starts at `sent`.
- **Data class:** the strongest class it carried, so PHI operations stay visible to the regulated gates.

The record is written just before the send and updated with the outcome. If the record cannot be written, the effect is not attempted (fail-closed, as for audit). The exception is an emergency withdrawal, which proceeds as it does during an audit outage. A failed outcome update leaves the row `sent`, and the sweep marks it `uncertain` once its lease (300 seconds) expires.

### 3. Uncertain-result lookup

A `lookup(operation)` per destination kind answers `applied`, `absent` or `unknown`:

| Destination | Lookup |
|---|---|
| Published D1 | Read the page or tag row and compare its `last_operation_id`, written in the same statement as the content. Unpublish: row absent. |
| R2 target | HEAD the object and compare `customMetadata.operationId`. Unpublish: object absent. |
| Plugin target, hooks, dispatch | Optional plugin endpoint `GET /__plugin/operations/:id`. Without it the answer is `unknown`, and the operation goes to manual review. |
| Queue send | The job row's state: claimed or finished means `applied`. |

A scheduled sweep picks operations whose lease has expired in `intent` or `sent`, plus every `uncertain` one, and runs the lookup. `applied` resolves as `confirmed`.

### 4. Controlled retry is reconciliation, not replay

An `absent` result does **not** resend the stored request. The sweep re-derives what the destination should hold now:

1. It rechecks the actor's current authority, the classification policy, publication approvals and the regulated-writes gate. Any failure resolves the operation as `withheld`.
2. It computes the current desired state. For publication, that is the page's current published snapshot, or "absent" if the page has since been unpublished or trashed.
3. If that state differs from what the operation intended, the operation is resolved `superseded`, because a newer operation owns it. Otherwise it is re-applied under the **same** operation id, with a new attempt number in a new intent/outcome audit pair, and resolved `reapplied` once the lookup confirms it.

Automatic re-apply runs only for destinations whose writes are idempotent replacements and can be looked up: the published D1, R2, and queue sends. Plugins stay manual unless they implement the lookup endpoint and declare idempotent handling of `x-cms-operation-id` in their manifest. The cap is the outbox's: 8 attempts with backoff, then manual.

### 5. Manual review

Unresolved operations past their cap, or with an `unknown` lookup, wait in an operator queue showing operation metadata only. As built, the queue is a JSON API under `/admin/settings/publication-operations`. An authorized operator can:

- **re-check:** run the lookup again;
- **reconcile:** run the same reconciliation as the sweep;
- **resolve:** close it as `manual` with a reason.
- **resolve in bulk** (added 2 December 2026, after R6): close up to 100 uncertain operations as `manual` under one reason, selected by `ids` or by a `filter` of `kind`, `destination` and `createdBefore`. Example: every hook a plugin missed during an outage. It is all or nothing: if any selected operation stops being uncertain first, nothing commits and the caller gets 409. One `publish.operation-resolve-bulk` audit event lists every id.

Each action is audited. Nothing is deleted.

### 6. Out of scope

- Retrying local D1 mutations. The runner and E11 already own them.
- Changing what is published. Approvals and the PHI gate are unchanged.
- Calls to identity providers during sign-in. They are interactive and the user retries.

## Decisions (1 December 2026)

| # | Decision | Decided | Alternative not taken |
|---|---|---|---|
| D1 | Where operation state lives | New `external_operations` table, additive in core schema, like `audit_mutation_outbox` | Derive state from audit intent and outcome rows (no schema, but audit rows are archived and pruned, and querying them as a work queue is fragile) |
| D2 | Destination markers | A nullable `last_operation_id` on `pages` and `tags` in **both** the host and published databases, so the two `pages` tables keep one shape for the extension design; an `operationId` R2 metadata key | Compare content hashes (no schema change, but costlier and blind to an identical republish) |
| D3 | Plugin contract | Send `x-cms-operation-id` on every plugin call now; lookup endpoint and idempotency declaration optional in the manifest | Keep plugins manual-only and send nothing new |
| D4 | Automatic retry | Reconcile automatically for D1, R2 and queue sends, after rechecking authority; manual for plugins | Manual-only everywhere at first, until R6 exercises the missing-outcome cases |

### Marker semantics

`last_operation_id` names the external operation that last wrote the row's content **into that database from outside it**:

- **Published database:** publication sets it in the same statement as the content.
- **Host database:** submission ingestion and the published-to-draft pull set it.
- **Local saves:** the editor, batch and plugin page writers never set or clear it. Setting it there would fire the `updated_at` trigger and the content guards for no local change.

A later local edit does not invalidate an earlier operation's lookup: the question the lookup answers is only whether that operation landed. Tables that copy page or tag rows by column list (trash, versions) do not carry the marker.

## Delivery slices

Each slice is one reviewable commit with its tests.

1. **R5a (done in source, 1 December 2026):** the `external_operations` table and the marker columns (migrations `0016` and published `0004`), record writes in `sendPublicationDelivery` for publication, withdrawal and tags, and the cron sweep marking expired leases `uncertain`. Tests: `test/external-operations.test.ts`. No lookup or retry yet.
2. **R5b (done in source, 1 December 2026):**
   - Adapters take an optional `PublishContext { operationId }`.
   - The published D1 writes `last_operation_id` in the same statement as each page and tag.
   - R2 stores `customMetadata.operationId` on each page object.
   - Plugin targets receive `x-cms-operation-id` (D3).
   - `operationMarkers()` answers the lookup. R2 counts a page as published only when its object and its index entry both exist, and as removed only when neither does.
3. **R5c (done in source, 1 December 2026):**
   - `src/features/publish/operations.ts` runs from the publish feature's cron hook and handles up to 20 uncertain operations per tick:
     - `applied` resolves as `confirmed` (or `reapplied` after a retry);
     - targets touched by a later operation resolve as `superseded`;
     - `absent` re-sends the target's current state through the ordinary publish or withdrawal path, scoped to that destination and reusing the operation id, then checks the result at the destination. A page saved since the operation is not re-sent (changed 27 December 2026): nobody decided to publish the newer draft. If no other page is missing, the operation resolves as `superseded`.
   - Authority is rechecked first: a user must still exist and hold `content:publish`. A withdrawal only needs the target to still exist. Plugin-asserted actors go to the operator. Regulated and submission-mirror refusals become `withheld`.
   - The operator queue is a JSON API beside the publication approvals, admin-only (`menu:manage`). `GET /admin/settings/publication-operations` lists uncertain operations; `POST …/:id/check` runs one now; `POST …/:id/resolve` closes one as `manual`, with a required reason in the same audited batch. `POST …/resolve-bulk` closes up to 100 at once under one reason. A screen for it is not built yet.
   - Tests: `test/publication-operations.test.ts`.
4. **R4 (done in source, 1 December 2026):**
   - **First job signals:** recorded as `queue.send`. The jobs cron resends a lost one to an unclaimed job; a later identical job from the same user leaves it to an operator.
   - **Plugin hooks:** recorded as `plugin.hook`.
   - **Queued plugin dispatch:** recorded as `plugin.dispatch`, one id per job.
   - Plugin calls carry `x-cms-operation-id`.
   - Trash withdrawal was already covered as publication withdrawal.
5. **R3 (done in source):** the [writer register](../../compliance/writer-register.json) and its check.
6. **R6:** the [acceptance runbook](../runbooks/w4b-r6-acceptance.md) for a staging release candidate.

Existing databases receive the table and columns from the numbered migrations: private `0016_external_operations.sql` and published `0004_operation_markers.sql`, applied with `npm run db:migrate:remote -- -c <config>`. The marker columns live only in those migrations, because SQLite cannot add a column idempotently and a fresh install applies them too. Apply them before deploying R5a: publication fails closed without the table, and the deploy gate's schema check refuses a database that lacks it. No production migration is run as part of implementation.
