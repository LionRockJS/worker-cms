# Publish targets & the shared published DB

Publishing fans a draft-page snapshot out to the targets configured in
`PUBLISH_TARGETS` (default `d1`). See `index.ts` for the registry and
[the shared adapter contract](../../contracts/publish.ts).

Registry publication entry points enforce regulated write containment before
source reads/snapshot assembly/adapter discovery, and the shared transfer audit
checks it again before preparation and after awaited evidence persistence for
each target/chunk. Bulk deployment refusal uses
`refusedReason: 'writes_unavailable'`, independently of record-level PHI/submission refusals.
Adapter methods are storage primitives; production publication must use the
registry wrappers. Withdrawal remains a distinct containment path. These
checks do not supply persistent schema/destination approvals or durable
mutation/delivery receipts; see the regulated-profile runbook.

## Naming

Both databases call the table `pages` — same name, same shape — so a published
database can serve as the next host's working set (publish A → B, B → C). The
table name no longer says which database it is, so this repo disambiguates by
binding: **`DB.pages`** is the CMS's own draft table, **`PUBLISHED_DB.pages`**
is the published one. A query aimed at the wrong binding is no longer a loud
"no such table" error, so the binding is the thing to check first when page
reads or writes land somewhere unexpected.

## Who writes the published D1 (`cms-published`)

The d1 target's database is shared with public Workers, and row ownership is
strictly partitioned between:

1. **worker-cms (this repo)** — upserts/deletes `PUBLISHED_DB.pages` and
   `PUBLISHED_DB.tags` rows keyed by the drafts' own uuids (`d1.ts`). It must never
   touch rows whose uuids it didn't mint, except for their parent (see Ids). Another
   CMS can publish into the same database.
2. **External submission Workers** — INSERT-only. They mint their own
   uuids and never update or delete their source rows. `worker-rsvp` is one
   producer, but submissions are not restricted to RSVP page types.

Other public Workers otherwise read the database with parameterized SELECTs
only. The schema is owned here (`migrations/published/`).

## Ids

This database gives its own ids, and a row keeps its id for as long as it is
there. They say nothing about the ids in `DB`, so everything that leads from one
database to the other goes by `uuid`: `parent_uuid`, a tag's `uuid`, and the
pointers in a lect, which publication turns into uuids (`src/core/pages/lect/pointers.ts`).

`page_id` and `parent_tag` are ids of this database. The publisher sets them from
`parent_uuid` on a row that it writes and on the rows that were waiting for it as
their parent, and clears them when the parent is withdrawn. This includes
submissions.

## The tag catalogue

`PUBLISHED_DB.page_tags` carries a bare `tag_id`, so on its own it cannot tell a
reader what a tag is called. `PUBLISHED_DB.tags` mirrors `DB.tags` to close
that: name, slug, weight, `taxonomy_slug`, `parent_tag` and `lect` (translated
names). Grouping a public listing is then a plain join, and a tag rename is one
write here instead of a republish of every page carrying the tag.

A slug is unique here. When a tag with another uuid has it, nothing is written and
the user is told which two tags are in conflict (`TagSlugConflictError`).

Two paths keep it current, and both find rows by uuid:

- **Page publish.** The snapshot carries `tagCatalogue`, the distinct tag rows
  behind its links, and the d1 target upserts them before the page. So a page never goes live with a link that resolves to nothing, and a
  tag renamed since its last publish is corrected in passing. A page with no
  tags adds no round-trip.
- **Tag writes.** Immediate, so an edit does not wait for a republish. Admin tag
  create/edit, tag reordering, a taxonomy rename or delete that rewrites
  `tags.taxonomy_slug`, and the `/__cms/content/tags/ensure` endpoint all call
  `publishTagsToTargets`; tag delete calls `removeTagFromTargets`, which drops
  the catalogue row, its links, and any child's `parent_tag` pointer.

**Admin → Tags → Sync published** (`POST /admin/tags/sync-published`) pushes the
whole table at once, for a database whose published rows predate the catalogue.

`taxonomies` is deliberately not mirrored: a published page groups by tag, and
the grouping key travels on the tag itself.

## Submission ingest (published → draft)

`submission-ingest.ts` treats a `PUBLISHED_DB.pages` row whose uuid is not present
in `DB.pages` as a submission when its page type is on the list of submission types
(`submission-types.ts`) or, for older sites, when its id is negative. It mirrors
the row with the same uuid (idempotent via the draft uuid unique constraint),
mints a draft id and an `ingest-submission` page version, and fires the
`submission` hook so subscribed plugins can react. Ingest is cron-driven (`wrangler.toml [triggers]`)
and triggerable via `POST /__cms/ingest/submissions` by an authenticated plugin
whose manifest declares `hooks: ["submission"]`.

Invariants the ingest and publish paths preserve:

- **Published submission rows are never mutated, except for their parent (see Ids),
  and deleted only by erasure.**
  Purging a submission mirror from trash records its uuid in
  `DB.submission_erasures` and deletes the source row (W12). Ingest skips any
  uuid that is in trash or erased, so a deleted submission is not re-mirrored.
  Purging any other page does the same when a published copy is still there.
- **Submission mirrors are never publishable or unpublished.** Their existing
  page-version history (`ingest-submission` or `pull-published`) records their
  origin, so `publishPageToTargets` and `unpublishPageFromTargets` can refuse
  them without changing the page schema; page type is irrelevant.

## Administrative live reads

Production callers use `getLiveLect`, `liveMapForDraftPages` and `listLiveByTypes`
from the publish registry. These wrappers announce classified source reads in
HTTP and await them outside HTTP, retaining an explicit actor for contributor
and queued work. Adapter read methods are storage primitives; calling them
directly bypasses those wrappers.

Contributor live-status endpoints also check their current read scope against
the actual live type. Approval for a draft type does not grant access to a live
copy of a different type; revoked/missing source approval withholds the result.

`LivePageSnapshot.page_type` is the actual source type (`null` means the default
type). `taxonomy_slugs` is the complete source taxonomy set; an empty array
means no associations and `undefined` means unverifiable provenance. D1 derives
it from its own published tag catalogue in the same query. R2 retains
`taxonomy_slug` on each tag in newly published objects, using the snapshot's
catalogue rather than the current draft catalogue.

Direct D1 dashboard, manual-pull and ingestion reads reuse `readD1PageSource`
to capture type/taxonomy provenance with the source rows. This is a storage
primitive: dashboard callers pass its provenance to `auditLiveReads`; copy
producers persist `liveSourceReads` through the existing background audit
pipeline before materialization and floor propagation. Query-only provenance
is returned separately from the requested row projection. Source deletion or
retagging before auditing cannot erase the captured taxonomy set.

Missing type provenance is refused when page-type policies apply; missing
taxonomy provenance is refused when taxonomy policies apply. The regulated
profile requires both. Orphan associations and malformed R2 page documents are
withheld. Older R2 objects without tag provenance may therefore need containment
or removal. Rebuild provenance only from verified, approved non-PHI sources;
the existing PHI publication denial still applies. Do not infer historical
provenance from current draft tags or an unrelated D1 database.

Live reads also apply retained UUID sensitivity, and publication consults that
floor before sending a snapshot. Classification reductions and lower-class
retyping are contained until governed declassification exists. See the
[sensitivity floor upgrade and evidence boundaries](../../../docs/audit/runbooks/sensitivity-floors.md),
including historical associations already erased before installation and
copies outside this host's read path.
