# Plugin API features and limits

This document describes the plugin contract implemented by this CMS host.
The optional `plugins` feature provides the server-to-server `/__cms` API and
the host-to-plugin manifest, admin, editor, hook and publication integrations.
The implementation in [the API router](../src/features/plugins/api/index.ts)
and [manifest types](../src/features/plugins/types.ts) is authoritative.

See [migration status](protocol-migration.md) for the draft revision 1
comparison. The authenticated `GET /__cms/protocol` includes the draft number,
installed modules and a versioned security offer. Required controls must be
available before using a plugin. The implementation still uses legacy
credentials and does not satisfy the signed request requirements.

For single-page edits, read the strong `ETag` on GET and send it verbatim as
`If-Match` on PUT or PATCH using the same query and mask style. A stale edit
returns 412. Read the page again and reconcile before retrying. Batch PATCH
rejects preconditions. The SDK provides `getVersioned` and `patchVersioned`.

## Authentication and approvals

Send `x-plugin-id: <manifest id>` and `x-plugin-secret: <registration secret>`
on `/__cms` requests. Use the connected CMS's canonical URL. The host resolves
an enabled, approved plugin registration and checks that registration's own
secret; the host's legacy environment `PLUGIN_SECRET` is not accepted inbound.
This API uses plugin credentials rather than a browser session.

Writes can address types owned through `contentTypes.blueprint` and declared
`contentTypes.writeTypes` approved by an administrator. Reads additionally
include approved `contentTypes.readTypes`. A declared delegated scope has no
effect until approved under **Plugins → plugin → Page types**. An approved
`*` grants access to concrete types; do not send `*` as a page's `page_type`.

`x-acting-user-id` can carry user attribution. It cannot name a credit payer:
charging needs the host-signed `x-acting-user-token`, otherwise the call returns
`401 acting_token_required`. This covers metered charges, priced page creates,
batches and duplicates, and starting a monthly subscription. `x-acting-user-id` does not authenticate a user or grant that user's permissions;
guarded mutation evidence identifies the credential-authenticated plugin and
records user assertions separately.

Automatic connection uses `autoTenant: true`, the plugin's enrollment/revocation
handlers and `POST /__cms/tenant/claim`. Claim is the exception to secret
authentication: it requires a single-use, plugin-bound enrollment ticket, valid
for five minutes. The host returns the tenant identity, CMS URL and pairwise
secret. Optional `tenantVars` declares plugin environment variable names an
admin can override per tenant. The host never sees their values: the settings
screen shows only which are set. A plugin enrolls a new origin only when its
operator lists it in `TENANT_ENROLL_ORIGINS` (SDK 0.5.0 and later).

The plugin calls the claim endpoint itself, at the canonical origin the host
names, so that origin must be reachable from wherever the plugin runs, over
HTTPS with a publicly trusted certificate (plain `http` only for `localhost`).
A plugin deployed to Cloudflare cannot reach a LAN-only address such as
`https://cms.local`; the claim fails and the admin shows "The plugin refused
the enrollment". Later plugin-to-CMS calls need the same reachability. Give
such a host a public address, for example with a Cloudflare Tunnel
([Raspberry Pi guide](install/raspberry-pi.md#public-address-with-a-cloudflare-tunnel)).

## Scripts in the built-in editor

A plugin can add behavior to the CMS editor without replacing it through
`editViews`. Declare the script in `assets` with the page types it serves:

```json
"assets": [{ "path": "/assets/contact-duplicates.js", "label": "Duplicate warning", "editorTypes": ["contact"] }]
```

The host loads it on the create and edit screens only when the plugin has
trusted UI, its approved blueprint owns the page type, and an administrator has
approved the file. The approved content hash is enforced, so a changed file
stops loading until it is approved again. `?native=1` opens the editor without
these scripts. The editor must remain usable when a script does not load.

## Portable registration settings

A plugin can declare top-level registration config fields in its public manifest, for example `"portableConfigFields": ["region", "displayLanguage"]`. The host transfers the complete JSON value of each named field, including any nested values. Choose fields whose contents are safe to copy to another CMS. An absent or malformed list, an unavailable manifest, or a conflicting pinned plugin identity yields an empty config export.

On import, the destination checks the manifest at the registration URL and merges only declared fields present in the file. Omitted fields retain their destination values. Older files follow the same rule. The shared secret, trusted UI approval and view source belong to each installation.

## Plugin-to-CMS endpoints

All paths below are relative to `/__cms`. JSON requests should send
`Content-Type: application/json`; file PUT sends the raw object body.

| Method and path | Features |
| --- | --- |
| `GET /pages` | List one required `page_type`, with `limit`/`offset`, text query `q`, parent `parent_id`, pointer, scalar, range and ID/slug filters. Optional `fields` projection, `include_tags=1`, `include_live_status=1` and `count=0`. |
| `POST /pages/list-batch` | Body `{ queries: [...] }`. Multiple keyed type lists, each with `key`, `page_type`, `limit`, `sort`, `order`; optional scalar/range/ID filters and taxonomy grouping via `group_by`. |
| `POST /pages/search` | Structured criteria across readable types, AND/OR matching, sorting, page-based pagination and optional `include_tags: true`. `sort` takes a page column or an unsealed blueprint path (`position[*].organization_name` sorts by the first row, blanks last). Labelled fields are matched only for a signed-in user with `pii:reveal`, proven by `x-acting-user-token`; see [Searching labelled fields](#searching-labelled-fields). `sealed: false` leaves them out anyway; the response states the `sealed` value used. Use `GET /content-meta` for searchable paths. |
| `POST /pages/lookup` | Body `{ page_type, fields, value }`. Returns the `ids` of pages holding exactly this email address; see [Looking up an email address](#looking-up-an-email-address). |
| `GET /pages/:id` | Read a scoped draft page with parsed `lect`. |
| `POST /pages` | Create a page with required `page_type`; supports name, slug, structured `lect`, parent, scheduling, weight and tag IDs. |
| `POST /pages/batch` | Body `{ pages: [...] }`. Create pages across writable types; returns `created`, indexed `errors` and `count`. |
| `PUT /pages/:id`, `PATCH /pages/:id` | Equivalent partial updates, merging `lect`; can update metadata and tag associations. Optional `if_lect` requires an exact stored-lect precondition. |
| `PATCH /pages/batch` | Body `{ pages: [{ id, lect, version_action? }, ...] }`. Merge partial lect for each page; returns `updated`, indexed `errors` and `count`. |
| `POST /pages/duplicate` | Copy a type's collection selected by source parent or pointer; supports target parent, `drop_lect`, lect overrides and resumable `cursor`. Returns `count`, `next_cursor`, `done`. |
| `POST /pages/publish` | Body `{ ids: [...] }`. Publish scoped draft pages to configured targets; reports indexed failures, including failed targets. Declare `"capabilities": ["publish:trigger"]` in the manifest and approve **Publish pages** under **Plugins → Page types**. |
| `DELETE /pages/:id` | Move a scoped page to trash and attempt publication withdrawal separately. |
| `DELETE /pages/batch` | Body `{ ids: [...] }`. Trash a bounded set of scoped pages. |
| `DELETE /pages/children` | Select by `page_type` and `parent_id` or pointer filters. Returns `trashed` and `done`; repeat while `done` is false. The host attempts withdrawal for each trashed page. Check `withdrawal` separately from `done`. The batch and children routes also accept `POST /pages/delete-batch` and `POST /pages/delete-children`. |
| `GET /content-meta` | Readable page types, languages, default language, taxonomy names/slugs, searchable `path_specs` and `sensitive_fields` (PII/SPI/PHI lect paths per type, e.g. `email[*].email`); optional `types` filter. `tags=<taxonomy slug>,…` adds the `tags` of those taxonomies (`id`, `name`, `taxonomy_slug`). |
| `POST /taxonomies/ensure` | Body `{ names: [name, ...] }`. Returns `{ taxonomies: [{ name, slug }, ...] }` for up to 100 names. Declare `"capabilities": ["taxonomy:create"]` in the manifest and approve **Create taxonomies** under **Plugins → Page types**. Existing taxonomies are reused by exact name. |
| `POST /tags/ensure` | Body `{ tags: [{ taxonomy, name }, ...] }`. Find or create tags by taxonomy slug and name; requires write scope. |
| `GET /limits` | Effective declared quotas and usage. Supply `parent_id` for parent usage or `pointer_value` for pointer usage; otherwise scoped usage is `null`. |
| `POST /ingest/submissions` | Run bounded, resumable ingestion of published-only submissions into draft. Requires the manifest's `submission` hook. |
| `GET /state` | List this plugin's host-owned state, optionally filtered by `prefix`. |
| `GET /state/:key` | Read one state entry; missing entries return 404. |
| `PUT /state/:key` | Store `{ value: <JSON> }`. Wire reads return the serialized JSON value in the entry's `value` field. |
| `DELETE /state/:key` | Delete an entry; deleting a missing entry succeeds. |
| `GET /sequences/:key` | Read this plugin's counter; an unused counter reads as zero. |
| `POST /sequences/:key/next` | Atomically increment and return a counter; first value is one. |
| `GET /files` | List approved storage prefixes using `prefix`, optional `/` delimiter, `limit` and continuation `cursor`. With `key`, download one object instead. |
| `HEAD /files?key=...` | Read object metadata without its body. |
| `PUT /files?key=...` | Write an object to an approved prefix in the host's `MEDIA_BUCKET`. No file-delete endpoint is provided. |

### Searching labelled fields

A field declared in `sensitiveFields` for its page type (in the CMS config, or in
the manifest of the plugin that owns the type) is shown to plugins as `***`.
Removing or weakening a label in the manifest has no effect until an administrator
approves it. A
plugin must not be able to work it out from which pages a search returns:

- `field_key`, or a search `path`, on a labelled field needs `x-acting-user-token`
  for a signed-in user with `pii:reveal`; otherwise `403 masked_field`. Background
  jobs, `x-acting-user-id` and owning the type do not count.
- `range_key` on one answers `403 masked_field` for everyone. `sort` ignores it.
- Free text (`q`, or a criterion without `path`) works for everyone, and includes
  labelled fields only for such a user.
- Each user can make 600 of these searches an hour per plugin, then gets `429
  sensitive_search_limited`. Each is audited as `plugin.sensitive-search`, without
  its text.

Results are masked as in any other read. The rule follows the label, not the name of the
field. An email or phone without a label is still shown as `***`, but it can be
searched, so label it if that matters. `GET /content-meta` lists the labels as
`sensitive_fields`. Labelling a field also encrypts it; see
[field encryption](field-encryption.md).

### Seeing real contact details

Plugins are sent `***` for names, emails and phones. A plugin that needs the real
values, for example to send email, can ask for them per page type:

- Declare `"capabilities": ["reveal:guest"]` and approve **See personal data (PII and
  SPI)** under **Plugins → Page types**. Owning the type is not enough.
- A plugin that works on any page type can declare `reveal:*`. Each type is then listed
  for its own approval; there is no approval for all of them.
- Forward the acting-user token on calls for a signed-in user. The values stay
  `***` if that user has no `pii:reveal`, or is named without a token. Calls with no
  user, such as cron, need only the approval.
- If the plugin sends data on a schedule, let only users with `pii:reveal` choose what
  is sent and where. Its pages can also be edited in the CMS, so sign those settings
  on save and check them before each run, as Event Actions does.
- Fields labelled `spi` are shown only on a call that forwards the token of a signed-in
  user with `pii:reveal`. A cron run or a background job, also one for a user, gets
  `***`.
- Fields labelled `phi` always stay `***`. `x-mask-style: partial` still masks.
- Keep handling `***`: the approval can be revoked, and not every user may see the
  values. Two masked records are not the same person.

Each reveal is logged as a `page.pii-reveal` read.

### Knowing who is signed in

`x-cms-user` always carries the user's `id`, and `***` for their email and name. A
plugin that matches people by email, for example approvers typed into its settings,
can ask for the signed-in user's own address:

- Declare `"capabilities": ["identity:email"]` and approve **Know who is signed in**
  under **Plugins → Page types**. The name stays `***`.
- People with sub-accounts share one address, so theirs is never sent.
- Treat `***` as nobody. Never compare it with another `***`, and never store it as an
  owner or approver. Refuse a decision when either side is hidden.
- Requests for the plugin's own view files do not carry the address.

Procurement is an example: `src/permissions.ts` and `src/approval.ts`.

### Letting people work without content permissions

Where the CMS checks each user's own role, someone with only the plugin's permissions gets
`403 forbidden_user_action`. `content:read` and `content:write` would fix that, but also
open every draft in the CMS's own screens. A plugin can ask for its permissions to be enough:

- Declare `"capabilities": ["permit:own-pages"]` and approve **Let its permissions open its
  pages** under **Plugins → Page types**. Add `permit:approved-reads` to also read the
  other types approved for reading, such as contacts.
- The user needs `plugin:access` and one of the plugin's permissions. They can then read,
  save and trash pages of the plugin's own types and use its files, only through the plugin.
- Publishing, publication dates, tags, holds and `pii:reveal` still need their own permission.
- The CMS does not know which of your permissions covers which action. Check it, and
  whether this person may see this page, before every call.

### Looking up an email address

`POST /pages/lookup` tells a plugin which pages hold an address it was given, with
no signed-in user needed: `{ "page_type": "contact", "fields": ["email[*].email"],
"value": "jane@example.com" }` answers `{ "ids": [42] }`, or no ids.

- Declare `"capabilities": ["lookup:contact"]` and approve **Find people by email
  address** under **Plugins → Page types**. Read access to the type is needed too.
- `fields` takes labelled fields of kind `email` with exact search; others answer
  `400 invalid_fields`. The whole address is compared, ignoring case. An unlabelled
  field, such as Contacts' `position[*].general_email`, is never matched.
- Anyone using the approved plugin gets an answer, with or without `pii:reveal` or a
  sign-in. The search rules above do not change.
- Addresses still stored in clear are matched too, so contacts are found before the
  sweep has sealed them.
- Several pages can share an address. Ids come lowest first, which is not always the
  oldest page; the plugin chooses.
- 300 lookups an hour per plugin, and another 300 for each user proven by
  `x-acting-user-token`; then `429 lookup_limited`. Each is audited as
  `plugin.email-lookup`, without the address.
- Read the pages by id for the rest. They stay masked, and so do the names beside
  contact details, such as `position[*].organization_name`: two masked names that
  look alike are not the same name. Form settings, meaning names that start with
  `label_` and the switch `require_email`, are not contact details: they are shown and
  do not hide the page's name.
- An error means "unknown". Do not create a contact because a lookup failed.

Page reads address draft data. `include_live_status` adds publication status to
full list rows, not projected rows. `include_tags` also requires full list rows.
Creates, updates, copies and deletion use the host's page history, audit and
lifecycle machinery. Batch lect updates omit live editor Page Sync notifications.

## Enforced request and storage limits

| Operation or resource | Limit and behavior |
| --- | --- |
| General request body | 25 MiB, unless an exception below applies; oversized bodies return HTTP 413 `body_too_large`. Actual streamed bytes are counted. |
| Enrollment claim body | 4 KiB. |
| State request body | 72 KiB; the stored JSON value has the smaller 64 KiB limit below. |
| File upload body | 25 MiB by default. The host can set `MAX_UPLOAD_MB` in whole MiB. |
| Page list | Default 50 rows, clamped to 1–500; paginate with `offset`. `count=0` skips the total query and returns `total: -1`. |
| Advanced search | Default 20 rows, clamped to 1–500; `page` starts at 1. |
| Batched lists | At most 20 queries and a combined requested limit of 500 pages; each query requests 1–500. Oversize returns 413 `batch_too_large`. |
| Create, lect-update, publish and ID-delete batches | At most 100 input items; oversize returns 413 `batch_too_large`. |
| Collection duplication | At most 1,000 copies per request, committed in chunks of 100. Resume with `next_cursor` until `done`. |
| Children deletion | At most 1,000 pages per request, committed in chunks of 100. Repeat the selector until `done`. |
| Tag provisioning | At most 200 input tags per request. |
| Tag associations | At most 5,000 distinct valid tag IDs on single create/update input. |
| List lookup filters | At most 500 IDs and 500 slugs; batched lists accept at most 500 IDs per query. |
| List pointer filters | Validation accepts at most 500 distinct values; SQL uses individual binds, so the deployment's database parameter limit may require smaller groups. |
| Scalar field filters | At most 50 distinct values for a regular list, or 50 supplied values per batched-list query. |
| Plugin state | At most 100 distinct keys per plugin. Keys match `^[a-z0-9._-]{1,64}$`; each serialized UTF-8 JSON value is at most 64 KiB. New keys at capacity return 409 `too_many_keys`; overwrites remain allowed. |
| Plugin sequences | At most 1,000 counters per plugin; same key syntax as state. New counters at capacity return 409 `too_many_sequences`; existing counters can still advance. |
| File paths and listing | Normalized UTF-8 path at most 1,024 bytes; no traversal or backslashes. List limit must be 1–1,000, default 1,000. Only `/` is accepted as a delimiter. |
| Submission ingestion | Scans at most 40 source rows and creates at most eight draft pages per invocation; resumes using the host's stored cursor. |
| Manifest permissions | Only the first 32 entries are considered; valid values use the plugin's own `<id>:<suffix>` namespace. |

Limits are implemented in [request body handling](../src/core/http/request-body-limit.ts),
[page routes](../src/features/plugins/api/pages.ts),
[state storage](../src/features/plugins/state.ts),
[sequences](../src/features/plugins/sequences.ts),
[file routes](../src/features/plugins/api/files.ts),
[tag provisioning](../src/features/plugins/tag-ensure-evidence.ts) and
[submission ingestion](../src/core/db/submission-ingest.ts).

## Configurable quotas and credits

Manifest `limits` can declare page quotas with `total`, `per_parent` or
`per_pointer` scope. The host enforces these during creation, including copies.
An administrator's configured value overrides the manifest default; `null`
means unlimited, and an omitted default is unlimited until configured.
Requests exceeding a quota return 409 `limit_exceeded` with a `violation`.
Candidates without a parent or matching pointer are outside that scoped quota.
`per_second` is an operational limit returned to the plugin for its own
enforcement, rather than a host-enforced API request rate.

When the optional `credits` feature is enabled, it adds:

| Method and path | Features and limits |
| --- | --- |
| `GET /credits` | Effective declared prices and balances. |
| `GET /credits/quote` | Quote a declared key and quantity; quantity 1–1,000,000. |
| `POST /credits/charge` | Charge a declared `metered` key; quantity 1–1,000,000 and `x-acting-user-token` required. Insufficient funds return 402 `insufficient_credits`. Requires a plugin-scoped `charge_id` for safe retries. |
| `POST /credits/plugin-grant` | Add (positive `amount`) or take back (negative, never below zero) credits in this plugin's own wallet; `grant_id` is required and makes the call idempotent (a reuse with a different amount, currency or note returns 409 `grant_conflict`). The wallet pays only this plugin's costs, before the member's balance and the shared pool. |
| `POST /credits/usage` | Report a declared `recurring` key for a user; quantity 0–1,000,000,000. Starting or restarting a subscription needs `x-acting-user-token`; a report without it can only update an existing one. |
| `GET /credits/subscriptions` | Read this contributor's subscriptions, optionally filtered by user. |

For metered charges, generate one `charge_id` per usage report and reuse it
on retries. IDs are case sensitive and use 1–128 letters, digits, dots,
underscores, colons, or hyphens. A retry of a completed charge returns its
original response, including the original balance. Reusing the ID with a
different payer, key, quantity, entity, or note returns `409 charge_id_conflict`.
Declined charges do not reserve the ID.

A declared cost with `plugin_only: true` is paid only from the plugin's own
wallet (see `POST /credits/plugin-grant`), never the member's balance or the
shared pool. A short wallet refuses it with 402 and `plugin_only: true` in the
`credit` payload; `GET /credits` and `GET /credits/quote` report the flag, and
the quote's `affordable` considers only the wallet.

The host handles `page_create` charges through its creation pipeline; plugins
should not charge those a second time. Recurring usage is billed by the host's
sweep. Prices and currencies come from host configuration, not plugin requests.
See [the credits routes](../src/features/credits/routes/contributor-api.ts).

## CMS-to-plugin integration

| Manifest capability | Host behavior and restrictions |
| --- | --- |
| Manifest and tenant discovery | Fetches `GET /__plugin/manifest`; supports automatic tenant enrollment and credential rotation/revocation. Plugin IDs match `^[a-z][a-z0-9-]{0,63}$`. |
| Content types and fields | Contributes blueprints, reusable blocks, taxonomy configuration, publish-lect projections and field snippets. |
| Browser trust level | `server-only` has no browser UI; `sandboxed-ui` uses an opaque-origin iframe and cannot declare custom editor/read views; `trusted-ui` permits approved assets and views on the CMS origin. Every remote manifest must declare `trustLevel`. The host checks `requiresSecurity` against the controls offered in `GET /__cms/protocol`. |
| Admin navigation and permissions | Proxies authenticated `/__plugin/admin/...` under `/admin/plugins/<id>` and exposes valid plugin permissions for role assignment. |
| Custom editors and readers | `newViews`, `editViews`, `readViews` replace the corresponding host view for declared types. |
| Lifecycle hooks | Declared `create`, `submission`, `update`, `publish`, `unpublish`, `delete` notifications go to the plugin's hook handlers. They are asynchronous notifications, not a transaction spanning Workers. Which pages a plugin receives:<br>• A page with no per-page access policy goes to every subscriber.<br>• A page with an enabled policy goes only to plugins whose manifest declares its page type (blueprint, `readTypes` or `writeTypes`) **and** that an admin has approved for that type. Every page created in the admin has such a policy (owner-only, mode 600).<br>• The per-page mode bits decide what users see, not what plugins receive.<br>• Withheld pages are logged with the plugin and event, never sent. |
| Publish targets | `publishTarget: true` receives awaited page/remove publication calls, once an admin approves the page types under **Plugins → Page types**. Contact details arrive as `***` unless **Receive contact details** is approved too. Removals are always sent. Targets can add optional tag catalogue/remove-tag handlers. Target failures are reported to the admin/API caller. Every publication call carries `x-cms-operation-id`; a retry of the same operation reuses it, so a target can treat a repeated id as idempotent. The CMS cannot look up a plugin target's state, so an uncertain plugin delivery waits for an operator in the publication-operations queue. |
| Automatic publication | `autoPublishTypes` opts declared types into the host's automatic publication behavior. |
| View delivery | Host, bucket cache or local view sources; see [plugin view loading](plugin-view-loading.md). Serve both public `/__plugin/views/...` for server resolution and authenticated `/__plugin/admin/views/...` for client views. |
| Browser assets | Declare assets in the manifest and obtain admin approval with pinned SRI before JavaScript/CSS can execute. Inline JavaScript is blocked by the host CSP. |
| Tenant files | Declare `filePrefixes` and obtain separate approval. Overlapping prefix reservations are refused; each key/list prefix must stay inside an approved prefix. |

## Failure handling and boundaries

Inspect batch `errors` even on successful HTTP responses: valid rows can be
applied while invalid rows are reported by input index. Chunked operations and
external publication effects are not one all-or-nothing transaction. Preserve
acknowledged progress and reconcile an uncertain commit before retrying.

Common failures include 400 for malformed input, 403 `forbidden` for a wrong
secret, 403 `forbidden_page_type` for an unapproved type, 404 for missing pages
or state, 409 `version_conflict` for a failed update precondition, and 413 for
size/batch limits. File access can return 403 `file_storage_not_enabled` or
`file_storage_not_approved`, and 501 `file_storage_unavailable` without a bucket.

Optional features and deployment policy can restrict the available operations.
Regulated mode currently holds business mutations, ingestion and recurring
billing; audit/classification failures can also refuse otherwise authorized
operations. See [the regulated profile](audit/runbooks/regulated-profile.md).

Host state is opaque JSON for host-owned settings and relationships, not a
credential store; use plugin Worker secrets for credentials. State is removed
when the plugin is unregistered, while sequence counters deliberately survive
unregistration to prevent number reuse. The API does not expose arbitrary SQL
or unrestricted access to another plugin's data or file prefixes.
