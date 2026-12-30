# Field encryption for PII, SPI and PHI

Selected values inside a page's `lect` are encrypted at rest. A page type declares which of its fields are personal (PII), sensitive personal (SPI, such as an identity document number, religion or bank account) or health (PHI) data. From then on, every way a page is written stores those values sealed, every way it is read opens them for people allowed to see them, and search, publication, backfill, key rotation and erasure all work on the sealed form.

This page is the reference for operators and assessors. The design was built in seven commits on 30 November and 1 December 2026: `7dbe9ce`, `ff42bd2`, `49fb6ca`, `aa189b2`, `b8ee7b2`, `94ed442` and `6a1d61b`. Code lives in [`src/core/compliance/field-crypto/`](../src/core/compliance/field-crypto/), [`src/core/search/blind-index.ts`](../src/core/search/blind-index.ts), [`src/core/pages/sealed-field-sweep.ts`](../src/core/pages/sealed-field-sweep.ts) and [`src/core/pages/sealed-erasure.ts`](../src/core/pages/sealed-erasure.ts).

Nothing is encrypted until a page type declares fields. A deployment with no declarations behaves exactly as before.

## Declaring fields

Declarations live in `cmsConfig.sensitiveFields` ([cms-config.ts](../src/cms-config.ts)), or in a plugin manifest under `contentTypes.sensitiveFields` for page types whose blueprint that plugin owns. The deployment's declaration of a type wins over a plugin's. The database config layer cannot declare or remove one: what is encrypted is a reviewed code or manifest change, not an admin edit.

The CMS keeps its own copy of a plugin's declarations in `plugin_type_rules` ([type-rules.ts](../src/features/plugins/type-rules.ts)). They keep applying while the plugin is unreachable or disabled. A plugin can add a label or make one stricter at any time. A label it removes or weakens (`phi` to `spi` or `pii`, `spi` to `pii`, or `strip` to `ciphertext`) stays in force until an administrator approves the change under Admin → Plugins → Page types.

```ts
sensitiveFields: {
  guest: {
    publish: 'ciphertext',                 // optional; default 'strip'
    fields: {
      name:  { class: 'pii', search: 'ngram', kind: 'name' },
      email: { class: 'pii', search: 'exact+ngram', kind: 'email' },
      phone: { class: 'pii', search: 'exact', kind: 'phone' },
      'items[*].id_no': { class: 'spi', search: 'exact', kind: 'id' },
      diagnosis: { class: 'phi' },         // search defaults to 'none'
    },
  },
}
```

| Setting | Values | Meaning |
|---|---|---|
| `class` | `pii`, `spi`, `phi` | SPI and PHI allow only `exact` or `none` search, and are never published. `confidential` classifies page types and other containers, not fields |
| `search` | `none`, `exact`, `ngram`, `exact+ngram` | How the blind index covers the field |
| `kind` | `text`, `name`, `email`, `phone`, `id` | How values are normalized for search |
| `publish` | `strip`, `ciphertext` | Per page type. See [Publication](#publication) |

Field keys are lect paths. `[*]` walks an item array. `contact__email` and `contact.email` name the same field, in either stored form, but keep the spelling of a field that is already sealed. A field holding a language map (`name.en`, `name.zh-hant`) has each language sealed separately. Fields starting with `_` are system fields and cannot be declared. An invalid deployment declaration stops writes rather than storing a value in clear. A plugin manifest with an invalid declaration is rejected.

## Keys

| Key | Where it lives | What it does |
|---|---|---|
| Page data key | `DB.page_keys`, one row per page and version, stored only wrapped | AES-256-GCM key for every sealed value of one page. The page is the subject of erasure |
| `kek` roots | `PII_KEYRING` secret, versioned | Wrap page data keys (AES-KW, through HKDF). Never encrypt content |
| `idx` roots | `PII_KEYRING` secret, versioned | Derive blind index keys and a separate HMAC key for sub-account PINs and recovery codes |
| Publish root | `PII_PUBLISH_KEK` secret | Wraps the copies of page keys placed in the published database for `ciphertext` types |

Each root is 32 random bytes, base64url without padding. Generate one with:

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

`PII_KEYRING` is JSON:

```json
{"kek":{"current":1,"keys":{"1":"<root>"}},"idx":{"current":1,"keys":{"1":"<root>"}}}
```

Set it with `wrangler secret put PII_KEYRING`, and `PII_PUBLISH_KEK` the same way when any type publishes ciphertext. HKDF purpose labels separate the derived keys. A published-side key never unwraps a CMS-side one.

In regulated mode, startup fails if any field is declared and `PII_KEYRING` is missing or invalid, if a `ciphertext` type exists without `PII_PUBLISH_KEK`, or if a declaring page type is classified less strictly than its strongest field.

Declaring a field also classifies its page type. Each cron tick, before the regulated-readiness check, a page type classified below its strongest field is raised to that class: unclassified becomes `pii`, and a lower class becomes `spi` or `phi` once such a field is declared. The raise is an ordinary `data_classes` row, written with a `data_class.set` audit event attributed to `system:sensitive-field-classes`. It sets a floor like any other classification, so removing the declaration later does not lower the class. See [`sensitive-field-classes.ts`](../src/core/compliance/evidence/classification/sensitive-field-classes.ts).

## The sealed value

A sealed value replaces one lect scalar in place:

```
enc:1:<page key version>:<base64url(iv ‖ ciphertext ‖ tag)>
```

- **Algorithm:** AES-256-GCM with a random 96-bit IV, under the page's data key.
- **Associated data:** page UUID, field path and language. A value copied to another page, field or language fails to open.
- **Plaintext:** the JSON of the scalar, so numbers and booleans come back as they were. `null` and `''` are not sealed.
- **Reserved prefix:** in a declared field, input starting with `enc:` is refused (HTTP 422) unless it opens for that page and field. That exception is what lets an unchanged value pass through a save, or an old version be restored.
- **Unchanged values keep their ciphertext,** so a save that changes nothing does not churn history or show draft and live as different.

## Reading and writing

| Path | Behaviour |
|---|---|
| Admin create, edit, version restore | Sealed before the audited write. For a writer without `pii:reveal`, an unchanged `***` preserves the existing value. A complete replacement is sealed |
| Plugin API create, update, duplicate | The host seals complete replacements and preserves echoed masks on update. A duplicate is re-sealed under the new page's own key |
| Submission ingest, publish pull | The draft copy is sealed |
| Admin read and edit views, version previews and diffs | Opened for `pii:reveal`, else shown as `***`. Opening is recorded as a `page.pii-reveal` read |
| Plugin API responses | Masked as `***` even for page-type owners, unless an admin approved `reveal:<type>` for the plugin. Then `pii` fields are opened when no user is named, or when the signed-in user holds `pii:reveal`. `spi` fields are opened only for such a signed-in user, never for a background task. `phi` fields always stay masked. Opening is recorded as a `page.pii-reveal` read |
| Find and replace | Never edits a sealed value |

If `PII_KEYRING` is missing when a declared type is written, the write fails with 503 and nothing is stored.

## Search

Declared fields with `search` other than `none` are indexed in `DB.page_blind_tokens`. A token is HMAC-SHA256 of a normalized gram under the field's index key, truncated to 16 bytes. The table holds no plaintext, and the same gram in two fields or two page types gives unrelated tokens.

| Gram | From |
|---|---|
| `E\|value` | The whole normalized value. Phones also by their last 8 digits; IDs keep only letters and digits |
| `G\|abc` | Trigrams of each Latin or digit word; a word of 1–2 characters is indexed whole (`W\|ab`) |
| `U\|陳`, `G\|大文` | Han characters as single characters and pairs, folded across Traditional and Simplified, only for values containing Chinese |

- **Who can search:** admin advanced search and bulk actions match declared fields by token. A searcher without `pii:reveal` matches nothing in a declared field, so search cannot confirm a value exists. A plugin search matches declared fields only for a signed-in user with `pii:reveal`, proven by the token the CMS signed; the plugin cannot ask for it on its own word. See [plugin-api.md](plugin-api.md#searching-labelled-fields). The exception is a plugin approved for [email lookup](plugin-api.md#looking-up-an-email-address): it learns which pages hold one exact email address, whoever is using it.
- **Plugin filters:** a `field_key` filter on a declared field is refused with `403 masked_field` unless such a user is signed in.
- **False positives:** an n-gram match ignores the order of grams, so it can include extra pages. An exact match cannot.
- **Rebuilds:** the index is rebuilt from the stored page after each committed write. A failed rebuild costs search recall, never data, and the background sweep repairs it.

## Publication

| Page type setting | What leaves the CMS |
|---|---|
| `strip` (default) | Declared fields are removed from the published lect, R2 snapshots and plugin publish targets |
| `ciphertext` | PII fields are published sealed. The D1 target writes the page's live keys, re-wrapped under `PII_PUBLISH_KEK`, to `PUBLISHED_DB.published_page_keys` with the page, and removes them on unpublish. R2 and plugin targets never receive keys |
| Either | SPI and PHI fields are always stripped |

The same projection feeds the dashboard's draft/live comparison, so drift badges stay correct. Publishing ciphertext without the publish root fails rather than going out without keys.

Submissions written by a public Worker are rewritten after ingest: once the sealed draft copy has committed, the published source row's lect is replaced by its publish projection. The source row keeps the public Worker's plaintext until that ingest run. If the rewrite fails, the failure is logged and the row keeps its plaintext until the sweep's next pass over published copies, which runs when the declarations change.

A published-side Worker that must show a value (for example a guest's name in worker-rsvp) needs `PII_PUBLISH_KEK`. It derives the AES-KW key with HKDF-SHA256 (empty salt, info `0xcms/publish-key-wrap/v1`), unwraps the page key from `published_page_keys`, and decrypts with the associated data above. [`test/field-crypto-publish.test.ts`](../test/field-crypto-publish.test.ts) contains a working reference, `decryptPublished`.

Existing published databases need [`migrations/published/0003_published_page_keys.sql`](../migrations/published/0003_published_page_keys.sql). Until some type declares fields, publishing does not touch that table.

## Background sweep

Every cron tick runs one bounded step of [`runSealedFieldSweep`](../src/core/pages/sealed-field-sweep.ts), the first that has work:

1. **`kek`:** re-wrap page keys held under a non-current kek version, 100 per tick.
2. **Tables:** seal values still in clear in `pages`, `page_versions`, `trash_pages` and `trash_page_versions`, 20 rows per tick, as audited `page.seal-sweep` writes. Versions are sealed against their page's lect, so the newest version keeps mirroring the page. Every draft page passed is re-indexed.
3. **`live`:** bring published copies in line: seal what is in clear, strip what the type no longer publishes, add missing published keys.
4. **`idx`:** re-index pages whose tokens use a non-current idx version.

Steps 2–3 keep a cursor in `settings` (`sealed_field_sweep`) tied to a digest of the declarations, so declaring a field or changing a publish mode restarts them. A finished pass costs one settings read per tick. A failing step is logged and retried without holding up other scheduled work.

## Rotation

| Root | Procedure | Effect |
|---|---|---|
| `kek` | Add a new version to `PII_KEYRING` and make it `current`. Wait until no `page_keys` row has the old `kek_kid` (the sweep re-wraps them). Remove the old version | No sealed value is rewritten: values name a page key version, never a kek |
| `idx` | Add a new version and make it `current`. Keep older roots while `profile_pins` or unused `profile_recovery_codes` reference their `key_version`. [Change or reset PINs and regenerate recovery codes](sub-account-plan.md#pin-storage-and-key-rotation) to move them to the current version. | Removing a root prematurely makes those PINs and codes unusable. Pages awaiting re-indexing are missing from search until the sweep reaches them. |
| `PII_PUBLISH_KEK` | No in-place procedure yet. Republish every `ciphertext` page after changing it, and update the published-side Workers at the same time | Published values cannot be opened between the two steps |
| A page data key | Not exposed. Erasure shreds it; the next value sealed on that page starts a new version | — |

A kek version removed from the keyring before its rows moved leaves those pages unreadable. The sweep skips such rows rather than failing.

## Erasure

Settings → **Data Erasure** (`/admin/erasure`) needs `pii:erase` (admin by default), and `pii:reveal` to search, because the list shows which pages hold the value. The value is sent only in POST bodies, never in a URL.

1. **Find:** the blind index across every searchable declared field of every declared type, in pages and trash. Fields with `search: 'none'` are not searched, but are erased with their page.
2. **Confirm:** select pages and type `ERASE`. Pages under an active record hold are listed but refused. A selected page that no longer matches is ignored.
3. **Published copies first:** declared values are emptied and `published_page_keys` rows deleted. Those are separate wrapped copies of the page key, so destroying the CMS key alone would leave published values readable. If this step fails, nothing else happens.
4. **One audited batch (`page.erase`):** declared values emptied in the page with an `erase` history row mirroring it, every key version shredded, every search token removed. The rest of the page is kept. The audit detail records page UUIDs and counts, never the searched value.

Purging a page from trash also shreds its keys and removes its tokens.

After erasure, every sealed value of those pages can no longer be opened: drafts, history, trash, published copies, R2 snapshots, exports and database backups.

## Limits

- **Database backups keep keys for a while.** D1 Time Travel can restore either database to a point before an erasure for up to 30 days (7 on the Free plan). A restore brings back the shredded `page_keys` and deleted `published_page_keys` rows, and with them readable values. Erasure is complete once that window has passed, and the record of an erasure should say so.
- **Plaintext before declaration** stays in Time Travel the same way, until the window passes after the sweep sealed it.
- **Exports** (`wrangler d1 export`) contain sealed values and wrapped page keys, but not `PII_KEYRING`. An export opens only with the keyring. Keep the two apart.
- **The admin advanced search sends terms in the URL** (GET). Terms on sealed fields can therefore reach browser history and request logs. The erasure screen does not have this problem.
- **The index leaks some shape.** Tokens reveal how many grams a value has and which pages share a gram, but not the grams themselves. Truncated tokens and per-field keys limit linking. SPI and PHI fields allow exact search only.
- **Retyping a page** to a type that declares nothing leaves its old values sealed and shown as stored. Changing a declaration on purpose is a migration.
- **A plugin's declarations disappear when the plugin is disabled.** New writes to its types are then stored in clear until it returns. Values already sealed stay sealed.
- **Switching a type from `strip` to `ciphertext`** does not restore stripped values on live pages. They return when each page is next published.

## Tests

| File | Covers |
|---|---|
| [`test/field-crypto.test.ts`](../test/field-crypto.test.ts) | Keyring parsing, page keys, shredding, sealing, tampering, declarations, regulated readiness |
| [`test/field-crypto-pages.test.ts`](../test/field-crypto-pages.test.ts) | Admin and plugin write and read paths, masking, restore, missing keys |
| [`test/field-crypto-search.test.ts`](../test/field-crypto-search.test.ts) | Grams, admin and plugin search, access, trash and purge |
| [`test/field-crypto-publish.test.ts`](../test/field-crypto-publish.test.ts) | Strip and ciphertext publication, published keys, drift, ingest |
| [`test/sensitive-field-classes.test.ts`](../test/sensitive-field-classes.test.ts) | Page types raised to their strongest field's class, audit event, idempotence, no lowering |
| [`test/field-crypto-sweep.test.ts`](../test/field-crypto-sweep.test.ts) | Backfill, history mirroring, trash, live copies, kek and idx rotation |
| [`test/field-crypto-erasure.test.ts`](../test/field-crypto-erasure.test.ts) | Matching, confirmation, holds, published copies, permissions, audit |

The security requirements register maps these to controls (SR-17 to SR-21).
