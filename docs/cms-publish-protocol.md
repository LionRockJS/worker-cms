# CMS Publish Protocol

**Version:** 1 (draft)
**Status:** Draft for publication
**Reference CMS:** Worker CMS (this repository)
**Companions:** [CMS Core Protocol](cms-core-protocol.md), [CMS Plugin Protocol](plugin-protocol.md)

This document specifies how a content management system (CMS) makes pages public,
the store that holds the published copies, and how public sites read that store
and write submissions into it. It is written so that a developer can build a CMS
that feeds existing sites, or a site that works with any CMS, in any language.

## Contents

1. [Conventions](#1-conventions)
2. [Scope](#2-scope)
3. [Conformance](#3-conformance)
4. [The snapshot](#4-the-snapshot)
5. [Publishing](#5-publishing)
6. [Withdrawing](#6-withdrawing)
7. [Tags](#7-tags)
8. [Published database](#8-published-database)
9. [Published files](#9-published-files)
10. [Reading](#10-reading)
11. [Submissions](#11-submissions)
12. [Encrypted values](#12-encrypted-values)
13. [Versioning and extension](#13-versioning-and-extension)
14. [Security considerations](#14-security-considerations)
15. [Appendix A: test vectors](#appendix-a-test-vectors)
16. [Appendix B: implementation checklists](#appendix-b-implementation-checklists)
17. [Appendix C: reference CMS notes](#appendix-c-reference-cms-notes)

---

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, RECOMMENDED, MAY and
OPTIONAL are to be interpreted as described in RFC 2119 and RFC 8174 when, and
only when, they appear in capitals.

Page, lect, tag, taxonomy and the other content terms are defined in the
[core protocol](cms-core-protocol.md#1-conventions). JSON is encoded as UTF-8.

| Term | Meaning |
| --- | --- |
| Target | A place the CMS publishes to: a database, a set of files or a plugin. |
| Store | A target that sites read directly, in one of the two forms in sections 8 and 9. |
| Snapshot | What the CMS sends to a target for one page. |
| Published copy | The page as a target holds it. |
| Site | A program that reads a store to show it to visitors. |
| Submission | A record that a site writes into the store, such as a form answer. |

## 2. Scope

```
            snapshot            read
  +-----+  ----------> +-------+ --------> +------+
  | CMS |              | Store |           | Site |
  +-----+ <----------  +-------+ <-------- +------+
             import             submission
```

This document does not cover:

- drafts, versions and trash, see the core protocol,
  [section 12](cms-core-protocol.md#12-page-lifecycle);
- how a CMS sends a snapshot to a plugin, see the plugin protocol,
  [section 12](plugin-protocol.md#12-publish-targets);
- the public addresses, design and search of a site;
- how a CMS records failed operations, or who approves a publication.

## 3. Conformance

| Role | Follows | OPTIONAL parts |
| --- | --- | --- |
| CMS | 4 to 7, and 8 or 9 | The other store form, submissions (11), encrypted values (12) |
| Site that reads | 8 or 9, and 10 | Encrypted values (12) |
| Site that writes | 8 and 11 | |

- A CMS that publishes only to plugins follows 4 to 7 and needs no store.
- Submissions need the database. The files are read-only for sites.
- To run a site that already exists, a CMS MUST offer the form that the site reads.
  Every site known today reads the database (8) as SQLite.

## 4. The snapshot

A snapshot holds everything a target needs for one page, taken from the draft at one
moment. The JSON form and its fields are in the plugin protocol,
[section 12](plugin-protocol.md#12-publish-targets).

| Part | Content |
| --- | --- |
| `page` | The page fields of the core protocol, [section 4](cms-core-protocol.md#4-page). `lect` is reduced as in 4.1 |
| `tags` | The page's tag links, ordered by their weight |
| `tagCatalogue` | Each tag behind those links once, in full |
| `publishedAt` | Time of publishing, in ISO 8601 UTC |

- `id` and `uuid` MUST be those of the draft. Pointers, parents and tag links are ids,
  so they work in the store only when the ids agree.
- Page access limits, versions and other data about editing MUST NOT be sent.
- All targets of one publication MUST get the same snapshot, apart from what the
  plugin protocol hides from a single plugin,
  [12.1](plugin-protocol.md#121-what-a-target-receives).

### 4.1 Reducing the lect

A CMS MUST reduce the lect before it leaves for any target, in this order:

1. **Field rule.** Apply the `publishLect` rule of the page type, if it has one.
   `keep` leaves only the named top-level keys, and `drop` removes the named ones.
   When both are given, `keep` wins. With `keep`, `_type` and `_pointers` stay as
   well. No other key does, so `_blocks` MUST be named to be published.
2. **Privacy labels.** Remove each field that `sensitiveFields` labels, unless its
   type publishes encrypted values and the class is `pii`. Then its value stays
   encrypted (section 12). A `phi` field is removed in every case, and a readable
   value of a labelled field MUST NOT be sent.

The second step comes last so that no field rule can bring a private field back. A
type without rule or labels is sent whole.

The rules come from the plugin that owns the type, see the plugin protocol,
[5.7](plugin-protocol.md#57-content-types), or from the CMS itself. That section also
says what applies while the plugin is away.

A page's `name` and `slug` are not reduced. They are public, so personal data does
not belong in them.

## 5. Publishing

Publishing is always a decision of a user who may do it, or of a plugin with
approval. A save MUST NOT publish, except for a type listed in a plugin's
`autoPublishTypes` when the page is already published.

### 5.1 What cannot be published

A CMS MUST refuse the whole page, and send nothing to any target, when:

- it is an imported submission (11.3), because its original is already in the store;
- the rules of its page type are not known (4.1); or
- its type or one of its tags is classified as health data, if the CMS has such a
  classification, or that classification cannot be read.

A refusal is not a failed target. The CMS MUST tell the user the reason, and MUST NOT
announce `publish`.

### 5.2 Carrying it out

1. Take the snapshot.
2. Send it to each target that may receive the page type. One target that fails MUST
   NOT stop the others.
3. Report the targets that failed, by name. When no target may receive the page, say
   so. It was not published.
4. Announce `publish`, see the core protocol,
   [12.7](cms-core-protocol.md#127-events).

- Publishing the same page again replaces the copy completely. A field, link or tag
  that is no longer in the snapshot MUST be gone from it.
- The copy is found by `uuid`.
- Several pages MAY be sent together. Each page MUST be either fully written or not
  written.

### 5.3 Trying again

A target can store the page and still fail to answer. Every operation MUST therefore
be safe to repeat, and a CMS SHOULD give each one an id that it keeps on a repeat.

A CMS MAY repeat a failed operation by itself. Before it does:

- It MUST check everything in 5.1 again, and that the user may still publish.
- It MUST NOT overwrite the result of a later operation on the same page.
- If the draft was saved since, it SHOULD leave the page to the user. The draft can
  hold unfinished text that nobody decided to publish.

## 6. Withdrawing

Withdrawing removes the copy with its links and keys from every target. It takes only
the `uuid`.

- It MUST be sent to every target, also to one that may no longer receive the page
  type.
- Removing an unknown `uuid` succeeds.
- It MUST NOT remove a submission (11.4), and the user MUST be told when nothing was
  withdrawn.
- A target that fails MUST be reported, because the page can still be public there.
- The CMS announces `unpublish`, see the core protocol,
  [12.7](cms-core-protocol.md#127-events).
- Files that the page shows stay where they are.

Moving a page to trash withdraws it, see the core protocol,
[12.4](cms-core-protocol.md#124-trash). A withdrawal can fail, so a page in trash can
still have a copy. A CMS MUST NOT purge such a page and forget about it: it has to keep
the `uuid` and repeat the withdrawal until it succeeds.

## 7. Tags

A store holds its own list of tags, with the ids of the CMS. A site needs it to turn
a link into a name.

| Change in the CMS | Change in the store |
| --- | --- |
| A page is published | The tags in `tagCatalogue` are added or replaced, before the links |
| A tag is created or changed | That tag is added or replaced |
| A taxonomy's slug changes, or it is deleted | All its tags are replaced |
| A tag is deleted | The tag and its links are removed, and `parent_tag` becomes null on its children |

- Changes to tags SHOULD reach the store at once. They do not need a page to be
  published again.
- Taxonomies are not published. `taxonomy_slug` on a tag is the key to group by.
- A tag can arrive before its parent.
- A CMS SHOULD offer to send all tags again, for a store that missed some.

Files hold tags inside each page, so there a renamed tag stays as it was until the
page is published again.

## 8. Published database

The names below are part of this protocol, since sites query the tables directly.

One database belongs to exactly one CMS. Two CMSs would mix up their ids, and each
would import the pages of the other as submissions (11.3).

### 8.1 Tables

`pages`:

| Column | Type | Content |
| --- | --- | --- |
| `id` | 64-bit integer, unique | Id of the draft. Negative for a submission |
| `uuid` | text, unique | `uuid` of the page |
| `created_at` | text | When the row was first written |
| `updated_at` | text | When the row was last written |
| `name`, `slug` | text | As in the draft. `slug` is **not** unique here |
| `weight` | number | Sort order |
| `start`, `end`, `timezone` | text or null | Publication window |
| `page_type` | text or null | Null means `default` |
| `lect` | text or null | The reduced lect, encoded as JSON |
| `page_id` | 64-bit integer or null | Parent page id |
| `creator`, `editors` | integer, text, or null | For the CMS only. It MAY leave them null |

`page_tags`:

| Column | Type | Content |
| --- | --- | --- |
| `id` | 64-bit integer, unique | Chosen by the store |
| `uuid` | text, unique | `uuid` of the link |
| `page_id` | 64-bit integer | `id` in `pages` |
| `tag_id` | 64-bit integer | `id` in `tags` |
| `weight` | number | Sort order of the link |
| `created_at`, `updated_at` | text | As in `pages` |

`tags`:

| Column | Type | Content |
| --- | --- | --- |
| `id` | 64-bit integer, unique | Id of the tag in the CMS |
| `uuid`, `slug` | text, unique | As in the CMS |
| `name`, `weight`, `taxonomy_slug`, `parent_tag`, `lect` | as in the core protocol, [section 9](cms-core-protocol.md#9-tags-and-taxonomies) | `lect` is text, encoded as JSON |
| `created_at`, `updated_at` | text | As in `pages` |

`published_page_keys` exists only with encrypted values, see 12.2.

- `created_at` and `updated_at` are UTC, written as `2026-04-02 10:30:00`.
- The database MUST fill in `uuid`, `created_at` and `updated_at` when an insert leaves
  them out. Sites that write submissions rely on it.
- A database MAY have more columns and tables. A site MUST name the columns it reads
  and MUST NOT depend on others.

### 8.2 Writing

- The CMS MUST write the tags of a page before its links, so that no link points to
  nothing.
- The CMS MUST write a page, its links and its keys in one transaction.
- The CMS MUST NOT change or remove a row it did not write. The exceptions are in
  11.3 and 11.4.
- The CMS alone creates and changes the tables. A site MUST NOT.

## 9. Published files

The second form is a set of JSON files, for a site without a database:

| File | Content |
| --- | --- |
| `pages/<uuid>.json` | One page |
| `index.json` | A list of all pages |

A page file has `uuid`, `name`, `slug`, `weight`, `start`, `end`, `timezone`,
`page_type`, `lect`, `tags` and `published_at`. Here `lect` is an object, not text.
Each entry of `tags` has the link's `uuid`, `tag_id` and `weight` and the tag's
`slug`, `name` and `taxonomy_slug`.

The index is `{ "generated_at": "...", "pages": [...] }`. An entry has `uuid`, `name`,
`slug`, `page_type`, `weight` and `published_at`. Its order has no meaning.

- The CMS MUST write the page file before the index. To withdraw a page it MUST remove
  the file before the entry.
- A site MUST treat a listed page without a file as withdrawn.
- The files carry no page `id` and no `page_id`. A site cannot follow pointers and
  parents in this form. A site that needs them reads the database.
- The window of a page is in its file and not in the index, so a site MUST read the
  file before it shows a page from the index.

## 10. Reading

### 10.1 Which pages to show

A store holds more than public pages. Submissions are in it, and so are pages that
only one kind of site shows behind a signed link, such as the guests of an event.

- A site MUST have a list of the page types it shows, and MUST ignore every other type
  in pages, lists, tag pages, search and feeds. A list of types to hide is not enough:
  the next plugin brings a new one.
- A site MUST check the window of a page on each read, see the core protocol,
  [4.2](cms-core-protocol.md#42-publication-window). A page that is `scheduled` or
  `ended` MUST look the same as one that does not exist.
- A site MUST NOT show `creator`, `editors` or the lect keys `_modifier` and
  `_updated_at`.

### 10.2 Finding pages

- **By slug.** Look for the type and the slug together. Two copies can share a slug,
  because a draft can be renamed and give its old slug to another page before either
  is published again. Take the one that was written last.
- **Lists.** Order by `weight`, then by `name`. Pages of a tag are ordered by the
  weight of the link first.
- **Parents and pointers.** Both hold page ids. The page behind an id can be a draft,
  withdrawn, outside its window, or of a type the site does not show. All of these
  count as no page.
- **Tags.** `tag_id` can point to no tag, and `parent_tag` to no parent. A site MUST
  NOT drop a page because of it.

### 10.3 Showing content

- The rules for order, languages and changed fields are in the core protocol,
  [5.3](cms-core-protocol.md#53-reading). The translated name of a tag is in its lect.
- A lect is not safe HTML. A site MUST escape it, or sanitize it where rich text is
  allowed.
- A lect that cannot be read counts as empty.
- A media value such as `/media/2026/cover.jpg` is a path on the CMS. A site MUST put
  the CMS's origin in front, or serve the same files under that path itself.

### 10.4 Caching

Nothing tells a site that a page was withdrawn, and a window can end at any minute. A
site SHOULD therefore keep pages in caches for minutes at most, unless something clears
the cache on a `publish` and `unpublish` event.

## 11. Submissions

A site can accept input, such as an answer to an invitation, without calling the CMS.
It writes a row into the published database, and the CMS imports it later.

### 11.1 Writing a submission

A submission is one new row in `pages`:

| Column | Value |
| --- | --- |
| `id` | A **negative** integer, at least −(2^53 − 1). Random enough not to repeat |
| `uuid` | A new random one, or left out |
| `created_at` | Left out, or the current time. The import follows this order |
| `name` | A short label for editors, not empty |
| `slug` | Matches `^[a-z0-9-]+$` |
| `page_type` | A type kept for submissions. It MUST NOT be a type that a site shows |
| `lect` | A valid lect, encoded as JSON |
| `page_id` | The published page it belongs to, or null |

- The site MUST only insert. It MUST NOT change or delete a row, not even its own. A
  correction is a new submission.
- It MUST NOT write to other tables.
- It MUST take `page_id` from a page it found in the store, never from the visitor
  without a check.
- An insert that fails because the `id` exists SHOULD be tried again with another id.
- It MAY read its own submissions, for example to show an earlier answer. It MUST
  expect labelled fields to be missing or encrypted after the import (11.3).

Negative ids keep submissions apart from pages. The CMS uses only positive ones.

### 11.2 What a site must check

The CMS trusts nothing in a submission, but the site is the only one that sees the
visitor. It MUST check there that the request is allowed, for example by a signed link,
and it SHOULD limit size, number and rate.

### 11.3 Importing

A CMS imports submissions regularly, and when a plugin asks for it, see the plugin
protocol, [10.1](plugin-protocol.md#101-publishing).

For each row with a negative id whose `uuid` it does not know:

1. Create a draft with the same `uuid`, a new positive `id`, and the row's `name`,
   `slug`, window, `page_type`, `weight`, `lect` and `created_at`. A slug that is taken
   gets a number, see the core protocol, [4.1](cms-core-protocol.md#41-slug).
2. Keep `page_id` if it is the id of a draft. Otherwise set it to null.
3. Add a first version that marks the draft as an imported submission for good. The
   mark MUST survive edits, trash and restore.
4. Announce `submission`, and not `create`.

- An import MUST be safe to repeat. The `uuid` tells whether a row was imported.
- A `uuid` in trash, or one that was erased (11.4), MUST NOT be imported again.
- The CMS SHOULD NOT import a row with a positive id. That is a published copy whose
  page is gone, and it should be withdrawn (section 6).
- The row stays in the store as it was written. The one exception is a type with
  privacy labels: once the draft is stored, the CMS MUST replace the row's lect with
  the reduced one (4.1). Until then the store holds what the visitor sent.

### 11.4 Afterwards

An imported submission can be edited and deleted like any draft. It cannot be published
or withdrawn.

- Moving it to trash leaves the row in the store.
- Purging it MUST delete the row as well. The CMS MUST remember the `uuid` before it
  tries, repeat until it succeeds, and never import that `uuid` again, not even from a
  store that was restored from a backup.

## 12. Encrypted values

*OPTIONAL.* A page type whose `sensitiveFields` says `"publish": "ciphertext"` sends its
`pii` fields encrypted. Only a site that holds the publish key can read them. A site
without the key MUST treat such a value as missing and MUST NOT show the encrypted
text.

### 12.1 The value

An encrypted value is a string in place of a scalar:

```
enc:1:<key version>:<base64url( iv | ciphertext | tag )>
```

- AES-256-GCM, with an `iv` of 12 bytes and a `tag` of 16 bytes. Base64url has no
  padding.
- The key is the page's data key of that version (12.2).
- The additional data is the UTF-8 text
  `0xcms/lect-field/v1|<page uuid>|<field>|<language>`. `field` is the path as it was
  declared, with `[*]` for a repeatable, such as `guests[*].email`. `language` is empty
  for a value that is not localized. A value copied elsewhere therefore does not open.
- The plain text is the JSON form of the scalar, so a number comes back as a number.
- Null and the empty string are not encrypted.

### 12.2 The keys

Each page has its own data keys. The CMS writes them into the published database,
wrapped, in the same transaction as the page:

| Column of `published_page_keys` | Content |
| --- | --- |
| `page_uuid` | `uuid` of the page |
| `version` | Integer from 1. Unique per page |
| `wrapped_dek` | The data key, wrapped with AES-KW (RFC 3394), as base64url without padding |

The wrapping key is derived from the *publish key*, 32 random bytes that the CMS and
those sites share as a secret: HKDF with SHA-256, an empty salt, the info text
`0xcms/publish-key-wrap/v1` and an output of 32 bytes.

- Publishing replaces all key rows of the page, and withdrawing removes them.
- Keys MUST NOT be sent to files or to plugins.
- A CMS MUST NOT publish encrypted values to the database when it has no publish key.
- To erase a page's personal data, a CMS destroys the data keys here and in its own
  storage.

## 13. Versioning and extension

This is version 1.

- New optional columns, tables and file fields MAY be added within a version. Sites
  MUST ignore what they do not know.
- Removing or changing the meaning of anything here requires a new version.

## 14. Security considerations

- **The store is not public.** It holds personal data, pages with a later `start` and
  types that need a signed link. A database MUST be reachable only by the CMS and its
  sites. The files MUST NOT be served to the public as they are, unless every page in
  them may be seen now.
- **Read access.** A site that writes no submissions SHOULD have access that can only
  read.
- **Input.** Everything in a submission comes from a stranger, and editors and plugins
  see it later. Whoever shows it MUST escape it.
- **Leftovers.** A copy without a page in the CMS stays public, and nobody sees it in the
  admin. A CMS SHOULD compare the store with its drafts from time to time.
- **Erasure.** A request to erase personal data has to reach the store, the files, the
  plugins that received the page and the submissions.
- **The publish key.** Whoever has it and the database can read every encrypted value.
  Give it only to a site that must show such values.

## Appendix A: test vectors

These are part of the protocol.

Reducing the lect (4.1):

```json
[
  {
    "case": "Without a rule the lect is sent whole",
    "lect": { "_type": "event", "date": "2026-05-01", "_blocks": [{ "_type": "text", "_weight": 0 }] },
    "result": { "_type": "event", "date": "2026-05-01", "_blocks": [{ "_type": "text", "_weight": 0 }] }
  },
  {
    "case": "keep leaves the named keys, _type and _pointers",
    "lect": { "_type": "guest", "_pointers": { "event": "7" }, "_blocks": [{ "_type": "text", "_weight": 0 }], "name": { "en": "Ada" }, "phone": "555" },
    "publishLect": { "keep": ["name"] },
    "result": { "_type": "guest", "_pointers": { "event": "7" }, "name": { "en": "Ada" } }
  },
  {
    "case": "An empty keep leaves no content",
    "lect": { "_type": "file", "title": { "en": "Contract" } },
    "publishLect": { "keep": [] },
    "result": { "_type": "file" }
  },
  {
    "case": "drop removes the named keys",
    "lect": { "_type": "event", "date": "2026-05-01", "passcode": "1234" },
    "publishLect": { "drop": ["passcode"] },
    "result": { "_type": "event", "date": "2026-05-01" }
  },
  {
    "case": "keep wins over drop",
    "lect": { "_type": "event", "date": "2026-05-01", "place": "Hall" },
    "publishLect": { "keep": ["date"], "drop": ["date"] },
    "result": { "_type": "event", "date": "2026-05-01" }
  },
  {
    "case": "Labelled fields are removed, also when keep names them",
    "lect": { "_type": "guest", "email": "a@example.com", "status": "new", "visits": [{ "_weight": 0, "note": "x", "day": "1" }] },
    "publishLect": { "keep": ["email", "status", "visits"] },
    "sensitiveFields": { "fields": { "email": { "class": "pii" }, "visits[*].note": { "class": "phi" } } },
    "result": { "_type": "guest", "status": "new", "visits": [{ "_weight": 0, "day": "1" }] }
  },
  {
    "case": "ciphertext keeps encrypted pii and still removes phi",
    "lect": { "_type": "guest", "email": "enc:1:1:AQIDBAUGBwgJCgsMAizjL4giMdQGmjeBI4s9QK_IVq071QScnOB6SYvg", "diagnosis": "x" },
    "sensitiveFields": { "publish": "ciphertext", "fields": { "email": { "class": "pii" }, "diagnosis": { "class": "phi" } } },
    "result": { "_type": "guest", "email": "enc:1:1:AQIDBAUGBwgJCgsMAizjL4giMdQGmjeBI4s9QK_IVq071QScnOB6SYvg" }
  }
]
```

Window (10.1). `now` is in UTC, and every page is published:

```json
[
  { "case": "No window", "now": "2026-05-01T10:00:00Z", "start": null, "end": null, "timezone": null, "status": "live" },
  { "case": "Without a time zone the time is UTC", "now": "2026-05-01T09:59:59Z", "start": "2026-05-01T10:00", "end": null, "timezone": null, "status": "scheduled" },
  { "case": "Live at the exact start", "now": "2026-05-01T10:00:00Z", "start": "2026-05-01T10:00", "end": null, "timezone": null, "status": "live" },
  { "case": "Ended at the exact end", "now": "2026-05-01T10:00:00Z", "start": null, "end": "2026-05-01 10:00:00", "timezone": null, "status": "ended" },
  { "case": "Offset as time zone", "now": "2026-05-01T01:59:00Z", "start": "2026-05-01T10:00", "end": null, "timezone": "+0800", "status": "scheduled" },
  { "case": "Named time zone in summer time", "now": "2026-07-01T08:30:00Z", "start": "2026-07-01T09:30", "end": null, "timezone": "Europe/London", "status": "live" },
  { "case": "Named time zone in winter time", "now": "2026-01-15T08:30:00Z", "start": "2026-01-15T09:30", "end": null, "timezone": "Europe/London", "status": "scheduled" },
  { "case": "An offset in the value wins", "now": "2026-05-01T10:00:00Z", "start": "2026-05-01T10:00Z", "end": null, "timezone": "Asia/Hong_Kong", "status": "live" },
  { "case": "A date alone starts at 00:00", "now": "2026-05-01T00:00:00Z", "start": "2026-05-01", "end": null, "timezone": null, "status": "live" },
  { "case": "The end is checked first", "now": "2026-05-01T10:00:00Z", "start": "2026-06-01T00:00", "end": "2026-04-01T00:00", "timezone": null, "status": "ended" },
  { "case": "An unreadable bound is ignored", "now": "2026-05-01T10:00:00Z", "start": "soon", "end": null, "timezone": null, "status": "live" }
]
```

Writing a page (8, 9). Times that the store sets are left out, as are the ids of links:

```json
{
  "snapshot": {
    "page": {
      "id": 1201, "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event",
      "lect": "{\"_type\":\"event\",\"_pointers\":{\"venue\":\"88\"},\"title\":{\"en\":\"Gala\"}}",
      "page_id": 1100, "creator": null, "editors": null
    },
    "tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "tag_id": 4, "weight": 1, "slug": "design", "name": "Design" }],
    "tagCatalogue": [{
      "id": 4, "uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "name": "Design", "slug": "design", "weight": 5,
      "taxonomy_slug": "track", "parent_tag": null, "lect": "{\"name\":{\"fr\":\"Conception\"}}"
    }],
    "publishedAt": "2026-04-02T10:30:00.000Z"
  },
  "database": {
    "pages": [{
      "id": 1201, "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event",
      "lect": "{\"_type\":\"event\",\"_pointers\":{\"venue\":\"88\"},\"title\":{\"en\":\"Gala\"}}",
      "page_id": 1100, "creator": null, "editors": null
    }],
    "page_tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "page_id": 1201, "tag_id": 4, "weight": 1 }],
    "tags": [{
      "id": 4, "uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "name": "Design", "slug": "design", "weight": 5,
      "taxonomy_slug": "track", "parent_tag": null, "lect": "{\"name\":{\"fr\":\"Conception\"}}"
    }]
  },
  "files": {
    "pages/0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d.json": {
      "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event",
      "lect": { "_type": "event", "_pointers": { "venue": "88" }, "title": { "en": "Gala" } },
      "tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "tag_id": 4, "weight": 1, "slug": "design", "name": "Design", "taxonomy_slug": "track" }],
      "published_at": "2026-04-02T10:30:00.000Z"
    },
    "index.json": {
      "pages": [{
        "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
        "page_type": "event", "weight": 5, "published_at": "2026-04-02T10:30:00.000Z"
      }]
    }
  }
}
```

Importing a submission (11). `row` is what the site inserts. `draft` is the page the CMS
makes of it when page 1201 is a draft. Its `id` is new and positive:

```json
{
  "row": {
    "id": -11657894412345, "name": "Ada Lovelace", "slug": "response-1201-1777629600000", "weight": 5,
    "page_type": "rsvp_response", "lect": "{\"_type\":\"rsvp_response\",\"status\":\"confirmed\"}", "page_id": 1201
  },
  "draft": {
    "name": "Ada Lovelace", "slug": "response-1201-1777629600000", "weight": 5,
    "page_type": "rsvp_response", "lect": "{\"_type\":\"rsvp_response\",\"status\":\"confirmed\"}", "page_id": 1201
  }
}
```

Encrypted values (12). `publish_key` is the shared secret as base64url:

```json
{
  "publish_key": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  "page_uuid": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11",
  "version": 1,
  "wrapped_dek": "ybWNuunoDCqZgB3zH1RFHBvUuCJOk5gVRh42sO8-EKQuPy3Br7pU1w",
  "values": [
    { "field": "name", "language": "en", "encrypted": "enc:1:1:AQIDBAUGBwgJCgsMAizjL4giMdQGmjeBI4s9QK_IVq071QScnOB6SYvg", "value": "Ada Lovelace" },
    { "field": "guests[*].age", "language": "", "encrypted": "enc:1:1:MjM0NTY3ODk6Ozw9y6VMc6eeZpwsgqWHPROkyv1U", "value": 36 }
  ]
}
```

## Appendix B: implementation checklists

**CMS**

- [ ] Keeps the draft's ids for pages and tags (4, 7)
- [ ] Reduces the lect as in the test vectors, privacy labels last (4.1)
- [ ] Refuses submissions and types whose rules are not known (5.1)
- [ ] Reports failed targets, and a page that no target may receive (5.2)
- [ ] Replaces a copy completely and by `uuid` (5.2)
- [ ] Repeats a failed operation only after checking again (5.3)
- [ ] Withdraws from every target, and before it forgets a purged page (6)
- [ ] Sends changed and deleted tags at once (7)
- [ ] Writes tags before links, and a page with its links in one transaction (8.2)
- [ ] Writes a page file before the index (9)
- [ ] Imports each submission once, under its `uuid` (11.3)
- [ ] Replaces labelled values in the store after an import (11.3)
- [ ] Deletes the row of a purged submission and never imports it again (11.4)
- [ ] Sends keys only to the database (12.2)

**Site that reads**

- [ ] Shows only page types on its own list (10.1)
- [ ] Checks the window on each read (10.1)
- [ ] Copes with shared slugs and with ids that lead nowhere (10.2)
- [ ] Escapes content, and adds the CMS's origin to media paths (10.3)
- [ ] Keeps caches short (10.4)
- [ ] Never shows an encrypted value (12)

**Site that writes**

- [ ] Only inserts, only into `pages`, with a negative id (11.1)
- [ ] Uses a page type that no site shows (11.1)
- [ ] Checks the visitor and limits input (11.2)

## Appendix C: reference CMS notes

*Informative.* These describe Worker CMS and are not requirements.

- The code is in `src/features/publish`, and the tables are in
  `migrations/published`. The test vectors run against it in
  `test/cms-publish-protocol.test.ts`.
- `PUBLISH_TARGETS` selects the stores: `d1` is the database and `r2` the files. The
  database is Cloudflare D1, which is SQLite.
- With `keep` it also leaves the key `_draft`.
- It adds the column `last_operation_id` to `pages` and `tags`, and the same id to the
  metadata of a page file, to find out whether an operation arrived.
- It does not lock `index.json`, so two publications at the same time can lose an entry.
  The next publication of that page adds it again.
- It imports up to 8 submissions per run and starts again from the first row once a day.
  The version action `ingest-submission` marks them. A page that a user pulls from the
  store by hand is marked `pull-published` and treated the same way.

It does not yet follow these points:

- It imports every row whose `uuid` it does not know, also one with a positive id. If a
  page is purged while its copy is still there, the copy comes back as a submission
  and can then not be withdrawn (6, 11.3).
- When it repeats a failed publication, it sends the draft as it is at that time, also
  when it was saved since (5.3).
- Between the moment a field is labelled and the background job that encrypts older
  values, a type with `ciphertext` can be published with a readable value (4.1). The
  same job then corrects the copy.
- An imported submission keeps its slug when a draft already has it (11.3).
- The admin reports success when a page had no target, or when a submission was not
  withdrawn (5.2, 6).
