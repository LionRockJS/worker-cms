# CMS Publish Protocol

> **Moved.** This protocol is now maintained in
> [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/en/cms-publish-protocol.md) ([read it online](https://lionrockjs.github.io/worker-cms-protocol/en/cms-publish-protocol.html)).
> Make changes there. This copy stays for this repository's tests and tools.

**Version:** 1 (draft)
**Status:** Draft for publication
**Reference CMS:** Worker CMS (this repository)
**Companions:** [CMS Core Protocol](cms-core-protocol.md), [CMS Features Protocol](cms-features-protocol.md), [CMS Plugin Protocol](plugin-protocol.md)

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
| CMS | 4 to 7, and 8 or 9 | The other store form, several CMSs (8.3), submissions (11), encrypted values (12) |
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

- Pages and tags are named by `uuid`, see the core protocol,
  [4.4](cms-core-protocol.md#44-id-and-uuid). Each entry of `tags` has the `uuid` of the
  link and, in `tag_uuid`, that of the tag.
- Pointers MUST hold uuids. When a plugin left an id in the draft, see the plugin protocol,
  [9.12](plugin-protocol.md#912-ids-and-uuids), the CMS MUST send the page's `uuid`
  instead, or an empty string when no page has that id.
- Page access limits, versions and other data about editing MUST NOT be sent.
- All targets of one publication MUST get the same snapshot, apart from what the
  plugin protocol hides from a single plugin,
  [12.1](plugin-protocol.md#121-what-a-target-receives).

### 4.1 Reducing the lect

A CMS MUST reduce the lect before it leaves for any target, in this order:

1. **Field rule.** Apply the `publishLect` rule of the page type, if it has one.
   `keep` leaves only the named top-level keys, and `drop` removes the named ones.
   The name `link` also covers `link__url` and every other key that starts with `link__`.
   When both are given, `keep` wins. With `keep`, `_type` and `_pointers` stay as
   well. No other key does, so `_blocks` MUST be named to be published.
2. **Privacy labels.** Remove each field that `sensitiveFields` labels, unless its
   type publishes encrypted values and the class is `pii`. Then its value stays
   encrypted (section 12). An `spi` or `phi` field is removed in every case, and
   a readable value of a labelled field MUST NOT be sent.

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

- its page type is a submission type (11), because the original is already in the store;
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

A store holds its own list of tags. A site needs it to turn a link into a name.

| Change in the CMS | Change in the store |
| --- | --- |
| A page is published | The tags in `tagCatalogue` are added or replaced, before the links |
| A tag is created or changed | That tag is added or replaced |
| A taxonomy's slug changes, or it is deleted | All its tags are replaced |
| A tag is deleted | The tag and its links are removed, and `parent_tag` and `parent_uuid` become null on its children |

- Changes to tags SHOULD reach the store at once. They do not need a page to be
  published again.
- Taxonomies are not published. `taxonomy_slug` on a tag is the key to group by.
- A tag can arrive before its parent. It is linked when the parent arrives (8.2).
- A CMS SHOULD offer to send all tags again, for a store that missed some.

Files hold tags inside each page, so there a renamed tag stays as it was until the
page is published again.

## 8. Published database

The names below are part of this protocol, since sites query the tables directly.

Exactly one CMS publishes into a database. Two CMSs would import the same submissions,
and each would take the pages of the other for copies left behind (11.3). How to connect
several CMSs is in 8.3.

### 8.1 Tables

`pages`:

| Column | Type | Content |
| --- | --- | --- |
| `id` | 64-bit integer, unique | Given by this database. It says nothing about the `id` in the CMS |
| `uuid` | text, unique | `uuid` of the page |
| `created_at` | text | When the row was first written |
| `updated_at` | text | When the row was last written |
| `name`, `slug` | text | As in the draft. `slug` is **not** unique here |
| `weight` | number | Sort order |
| `start`, `end`, `timezone` | text or null | Publication window |
| `page_type` | text or null | Null means `default` |
| `lect` | text or null | The reduced lect, encoded as JSON |
| `page_id` | 64-bit integer or null | `id` of the parent in this table, see 8.2 |
| `parent_uuid` | text or null | `uuid` of the parent page, also when it is not in the store |
| `creator`, `editors` | integer, text, or null | User ids of one CMS, which mean nothing elsewhere. A CMS SHOULD leave them null |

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
| `id` | 64-bit integer, unique | Given by this database |
| `uuid`, `slug` | text, unique | As in the CMS |
| `parent_tag` | 64-bit integer or null | `id` of the parent in this table, see 8.2 |
| `parent_uuid` | text or null | `uuid` of the parent tag |
| `name`, `weight`, `taxonomy_slug`, `lect` | as in the core protocol, [section 9](cms-core-protocol.md#9-tags-and-taxonomies) | `lect` is text, encoded as JSON |
| `created_at`, `updated_at` | text | As in `pages` |

`published_page_keys` exists only with encrypted values, see 12.2.

- `created_at` and `updated_at` are UTC, written as `2026-04-02 10:30:00`.
- The database MUST fill in `id`, `uuid`, `created_at` and `updated_at` when an insert
  leaves them out. Sites that write submissions rely on it.
- A database MAY have more columns and tables. A site MUST name the columns it reads
  and MUST NOT depend on others.

### 8.2 Writing

- The CMS MUST write the tags of a page before its links, so that no link points to
  nothing.
- The CMS MUST write a page, its links and its keys in one transaction.
- The CMS MUST NOT change or remove a row it did not write. The exceptions are
  below and in 11.3 and 11.4.
- The CMS MUST find the row of a page or tag by `uuid`. A row that exists keeps its `id`,
  and a new one gets its `id` from the database.
- `page_id` is the `id` of the row that `parent_uuid` names, or null when there is none.
  When the CMS adds a page, it MUST set `page_id` on the rows that name it as their
  parent, and when it removes the page, back to null. This includes rows that it did not
  write. `parent_tag` works the same way.
- A tag with another `uuid` can already have the `slug` of the tag. The CMS MUST then count
  the target as failed (5.2) and tell the user which two tags are in conflict. A page
  whose tag cannot be written MUST NOT be written either.
- In a leaf (8.3) every tag comes from the CMS, so there it MAY replace the tag that is in
  the way.
- The CMS alone creates and changes the tables. A site MUST NOT.

### 8.3 Several CMSs

*OPTIONAL.* A CMS can publish into several databases. Each of them is one of these:

- a **leaf**, which sites use; or
- the **working database** of another CMS, which holds its drafts. That CMS publishes into
  databases of its own.

As only one CMS publishes into a database, the CMSs and databases form a tree. It can have
any number of branches and levels, and a leaf can be on any level:

```
                         +--------+
                    +--> | Leaf 1 | <--> Site 1
  +-------+         |    +--------+
  | CMS A | <-------+
  +-------+         |    +------------------+       +--------+
                    +--> | Working database | <---> | Leaf 2 | <--> Site 2
                         | of CMS B         |       +--------+
                         +------------------+
```

Pages go from left to right, and submissions from right to left, one database at a time.
This is why both share one table: there is no second table to keep in step.

- Each database gives its own ids, so the CMSs have nothing to agree on. They share only
  uuids, see the core protocol, [4.4](cms-core-protocol.md#44-id-and-uuid).
- Two CMSs can use the same slug for a tag. This is the one conflict that is left (8.2).
- Sites MUST use only leaves. A working database holds drafts that nobody published.
- To CMS B, a page that CMS A published is a draft like any other. Its slug can be the same
  as that of another draft, and both stay. CMS B decides whether to publish it further.
- In the working database of CMS B, CMS A also finds the drafts of CMS B. It MUST leave
  them alone, except that it imports the submissions among them (11.3).
- A submission goes up from its leaf to every CMS above it. It never goes to another
  branch.

## 9. Published files

The second form is a set of JSON files, for a site without a database:

| File | Content |
| --- | --- |
| `pages/<uuid>.json` | One page |
| `index.json` | A list of all pages |

A page file has `uuid`, `name`, `slug`, `weight`, `start`, `end`, `timezone`,
`page_type`, `parent_uuid`, `lect`, `tags` and `published_at`. Here `lect` is an object,
not text. Each entry of `tags` has the link's `uuid`, `tag_uuid` and `weight` and the
tag's `slug`, `name` and `taxonomy_slug`.

The index is `{ "generated_at": "...", "pages": [...] }`. An entry has `uuid`, `name`,
`slug`, `page_type`, `weight` and `published_at`. Its order has no meaning.

- The CMS MUST write the page file before the index. To withdraw a page it MUST remove
  the file before the entry.
- A site MUST treat a listed page without a file as withdrawn.
- The files carry no page `id`. A pointer or parent leads to `pages/<uuid>.json`.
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
- **Parents and pointers.** `page_id` leads to the parent, and `parent_uuid` names it. A
  pointer holds a `uuid`. The page behind it can be a draft, withdrawn, outside its
  window, or of a type the site does not show. All of these count as no page.
- **Links to one page.** An address or a signed link MUST name a page by `slug` or `uuid`,
  not by `id`. A `uuid` alone does not prove that a visitor may see the page.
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

A submission has a page type that is kept for submissions, a **submission type**. The CMS
has a list of these types. A plugin adds types that it owns with `submissionTypes`, see the
plugin protocol, [5.7](plugin-protocol.md#57-content-types), and an administrator can add
others.

- Every row of a submission type is a submission, and no other row is one.
- The CMS MUST NOT publish a page of a submission type, whoever made the page. It MUST NOT
  change the type of a page from or to a submission type.
- A type of which the CMS has published pages MUST NOT be added before they are withdrawn.
- A type stays on the list until an administrator takes it off, also when its plugin is
  away or removed.
- With several CMSs (8.3), every CMS above the leaf needs the type on its own list.
  Submissions go no further up than the first CMS that lacks it. A CMS SHOULD NOT let
  users create or copy pages of the type, since the CMS above it would import them too.

### 11.1 Writing a submission

A submission is one new row in `pages`:

| Column | Value |
| --- | --- |
| `id` | Left out. The database gives it |
| `uuid` | A new random one, or left out |
| `created_at` | Left out, or the current time. The import follows this order |
| `name` | A short label for editors, not empty |
| `slug` | Matches `^[a-z0-9-]+$` |
| `page_type` | A submission type. It MUST NOT be a type that a site shows |
| `lect` | A valid lect, encoded as JSON |
| `page_id` | `id` of the published page it belongs to, or null |
| `parent_uuid` | `uuid` of that page, or null |

- The site MUST only insert. It MUST NOT change or delete a row, not even its own. A
  correction is a new submission.
- It MUST NOT write to other tables.
- It MUST take `page_id` and `parent_uuid` from a page it found in the store, never from
  the visitor without a check.
- An insert that fails because the `id` exists SHOULD be tried again.
- It MAY read its own submissions, for example to show an earlier answer. It MUST
  expect labelled fields to be missing or encrypted after the import (11.3).

The draft that the CMS makes of it has an `id` of its own (11.3). For every CMS above,
`page_type` tells that the row is a submission, and `uuid` that it is the same one.

### 11.2 What a site must check

The CMS trusts nothing in a submission, but the site is the only one that sees the
visitor. It MUST check there that the request is allowed, for example by a signed link,
and it SHOULD limit size, number and rate.

### 11.3 Importing

A CMS imports submissions regularly, and when a plugin asks for it, see the plugin
protocol, [10.1](plugin-protocol.md#101-publishing).

It reads the rows of its submission types in every database that it publishes into. For
each one whose `uuid` the CMS does not know:

1. Create a draft with the same `uuid`, an `id` of its own, and the row's `name`,
   `slug`, window, `page_type`, `weight`, `lect` and `created_at`. A slug that is taken
   gets a number, see the core protocol, [4.1](cms-core-protocol.md#41-slug).
2. Keep `parent_uuid`, and set `page_id` to the `id` of the draft that it names, or to null
   when there is none.
3. Add a first version.
4. Announce `submission`, and not `create`.

- An import MUST be safe to repeat. The `uuid` tells whether a row was imported.
- A `uuid` in trash, or one that was erased (11.4), MUST NOT be imported again.
- A submission that passed through another CMS can arrive after others and still have an
  earlier `created_at`. The import MUST find it as well.
- When a type is added to the list, the import MUST also find the rows of that type that
  were written before.
- The CMS MUST NOT import a row of any other type. Such a row without a draft can be a
  copy whose page is gone, a submission whose type is missing from the list, or a draft of
  another CMS (8.3). The CMS MUST NOT withdraw it unless it knows that it published it. In
  a leaf it SHOULD show the types of these rows to an administrator.
- The row stays in the store as it was written. The one exception is a type with
  privacy labels: once the draft is stored, the CMS MUST replace the row's lect with
  the reduced one (4.1). Until then the store holds what the visitor sent. This does not
  apply to a draft of another CMS (8.3).

### 11.4 Afterwards

An imported submission can be edited and deleted like any draft. It cannot be published
or withdrawn.

- Moving it to trash leaves the row in the store.
- Purging it MUST delete the row as well. The CMS MUST remember the `uuid` before it
  tries, repeat until it succeeds, and never import that `uuid` again, not even from a
  store that was restored from a backup.
- When the row is a draft of another CMS (8.3), the CMS MUST NOT delete it. A request to
  erase it has to be carried out in every CMS between the leaf and the root.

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
    "lect": { "_type": "guest", "_pointers": { "event": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }, "_blocks": [{ "_type": "text", "_weight": 0 }], "name": { "en": "Ada" }, "phone": "555" },
    "publishLect": { "keep": ["name"] },
    "result": { "_type": "guest", "_pointers": { "event": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }, "name": { "en": "Ada" } }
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
    "case": "ciphertext keeps encrypted pii and still removes spi and phi",
    "lect": { "_type": "guest", "email": "enc:1:1:AQIDBAUGBwgJCgsMAizjL4giMdQGmjeBI4s9QK_IVq071QScnOB6SYvg", "id_no": "x", "diagnosis": "x" },
    "sensitiveFields": { "publish": "ciphertext", "fields": { "email": { "class": "pii" }, "id_no": { "class": "spi" }, "diagnosis": { "class": "phi" } } },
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
  { "case": "Positive offset limit", "now": "2026-05-01T10:00:00Z", "start": "2026-05-02T00:00+14:00", "end": null, "timezone": null, "status": "live" },
  { "case": "Negative offset limit", "now": "2026-05-01T10:00:00Z", "start": "2026-04-30T20:00", "end": null, "timezone": "-1400", "status": "live" },
  { "case": "Offset exceeds limit", "now": "2026-05-01T10:00:00Z", "start": "2026-05-02T00:00+14:01", "end": null, "timezone": null, "status": "invalid" },
  { "case": "Offset minutes overflow", "now": "2026-05-01T10:00:00Z", "start": null, "end": "2026-05-02T00:00", "timezone": "-0860", "status": "invalid" },
  { "case": "Offset hours overflow", "now": "2026-05-01T10:00:00Z", "start": "2026-05-01T00:00", "end": null, "timezone": "+1500", "status": "invalid" },
  { "case": "Named time zone in summer time", "now": "2026-07-01T08:30:00Z", "start": "2026-07-01T09:30", "end": null, "timezone": "Europe/London", "status": "live" },
  { "case": "Named time zone in winter time", "now": "2026-01-15T08:30:00Z", "start": "2026-01-15T09:30", "end": null, "timezone": "Europe/London", "status": "scheduled" },
  { "case": "An offset in the value wins", "now": "2026-05-01T10:00:00Z", "start": "2026-05-01T10:00Z", "end": null, "timezone": "Asia/Hong_Kong", "status": "live" },
  { "case": "A date alone starts at 00:00", "now": "2026-05-01T00:00:00Z", "start": "2026-05-01", "end": null, "timezone": null, "status": "live" },
  { "case": "The end is checked first", "now": "2026-05-01T10:00:00Z", "start": "2026-06-01T00:00", "end": "2026-04-01T00:00", "timezone": null, "status": "ended" },
  { "case": "An unreadable bound hides the page", "now": "2026-05-01T10:00:00Z", "start": "soon", "end": null, "timezone": null, "status": "invalid" },
  { "case": "An unknown required zone hides the page", "now": "2026-05-01T10:00:00Z", "start": "2026-05-01T09:00", "end": null, "timezone": "Invalid/Zone", "status": "invalid" },
  { "case": "A date that does not exist hides the page", "now": "2026-05-01T10:00:00Z", "start": "2026-02-30", "end": null, "timezone": null, "status": "invalid" },
  { "case": "A local time that the clock skips hides the page", "now": "2026-05-01T10:00:00Z", "start": "2026-03-29T01:30", "end": null, "timezone": "Europe/London", "status": "invalid" },
  { "case": "A local time that comes twice hides the page", "now": "2026-12-01T10:00:00Z", "start": "2026-10-25T01:30", "end": null, "timezone": "Europe/London", "status": "invalid" },
  { "case": "An offset says which of the two is meant", "now": "2026-10-25T00:30:00Z", "start": "2026-10-25T01:30+01:00", "end": null, "timezone": "Europe/London", "status": "live" }
]
```

Writing a page (8, 9). The parent page was already in the database, as the row with the
`id` 31. Each store gives its own ids, so the numbers may differ, but `page_id` and
`tag_id` must lead to the same rows. When the CMS keeps ids of its own in the snapshot,
they must not appear in the store. Times that the store sets are left out, as are the ids
of links:

```json
{
  "snapshot": {
    "page": {
      "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event",
      "lect": "{\"_type\":\"event\",\"_pointers\":{\"venue\":\"5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11\"},\"title\":{\"en\":\"Gala\"}}",
      "parent_uuid": "5e8c1f3a-2b47-4d90-8a6e-1c9f0b7d4e25"
    },
    "tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "tag_uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "weight": 1, "slug": "design", "name": "Design" }],
    "tagCatalogue": [{
      "uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "name": "Design", "slug": "design", "weight": 5,
      "taxonomy_slug": "track", "parent_uuid": null, "lect": "{\"name\":{\"fr\":\"Conception\"}}"
    }],
    "publishedAt": "2026-04-02T10:30:00.000Z"
  },
  "database": {
    "pages": [{
      "id": 31, "uuid": "5e8c1f3a-2b47-4d90-8a6e-1c9f0b7d4e25", "name": "Season 2026", "slug": "season-2026",
      "weight": 5, "start": null, "end": null, "timezone": null, "page_type": "season",
      "lect": "{\"_type\":\"season\"}", "page_id": null, "parent_uuid": null, "creator": null, "editors": null
    }, {
      "id": 57, "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event",
      "lect": "{\"_type\":\"event\",\"_pointers\":{\"venue\":\"5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11\"},\"title\":{\"en\":\"Gala\"}}",
      "page_id": 31, "parent_uuid": "5e8c1f3a-2b47-4d90-8a6e-1c9f0b7d4e25", "creator": null, "editors": null
    }],
    "page_tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "page_id": 57, "tag_id": 8, "weight": 1 }],
    "tags": [{
      "id": 8, "uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "name": "Design", "slug": "design", "weight": 5,
      "taxonomy_slug": "track", "parent_tag": null, "parent_uuid": null, "lect": "{\"name\":{\"fr\":\"Conception\"}}"
    }]
  },
  "files": {
    "pages/0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d.json": {
      "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "name": "Spring Gala", "slug": "spring-gala",
      "weight": 5, "start": "2026-04-01T09:00", "end": null, "timezone": "Asia/Hong_Kong", "page_type": "event", "parent_uuid": "5e8c1f3a-2b47-4d90-8a6e-1c9f0b7d4e25",
      "lect": { "_type": "event", "_pointers": { "venue": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }, "title": { "en": "Gala" } },
      "tags": [{ "uuid": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "tag_uuid": "9d2c7e10-6b3f-4a8c-9e21-7c5b4a392817", "weight": 1, "slug": "design", "name": "Design", "taxonomy_slug": "track" }],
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

Importing a submission (11). `row` is what the site inserts for the page of the example
above. `draft` is the page that the CMS makes of it. In the drafts its parent has another
`id`, so it is found by `parent_uuid`:

```json
{
  "row": {
    "name": "Ada Lovelace", "slug": "response-1777629600000", "page_type": "rsvp_response",
    "lect": "{\"_type\":\"rsvp_response\",\"status\":\"confirmed\"}",
    "page_id": 57, "parent_uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d"
  },
  "draft": {
    "name": "Ada Lovelace", "slug": "response-1777629600000", "weight": 5, "page_type": "rsvp_response",
    "lect": "{\"_type\":\"rsvp_response\",\"status\":\"confirmed\"}",
    "parent_uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d"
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

- [ ] Sends uuids in pointers, parents and tag links (4)
- [ ] Reduces the lect as in the test vectors, privacy labels last (4.1)
- [ ] Refuses submissions and types whose rules are not known (5.1)
- [ ] Reports failed targets, and a page that no target may receive (5.2)
- [ ] Replaces a copy completely and by `uuid` (5.2)
- [ ] Repeats a failed operation only after checking again (5.3)
- [ ] Withdraws from every target, and before it forgets a purged page (6)
- [ ] Sends changed and deleted tags at once (7)
- [ ] Writes tags before links, and a page with its links in one transaction (8.2)
- [ ] Writes a page file before the index (9)
- [ ] Finds rows by `uuid` and never changes their `id` (8.2)
- [ ] Links pages and tags to a parent that arrives later (8.2)
- [ ] Refuses a taken tag slug (8.2)
- [ ] Leaves the drafts of another CMS alone (8.3)
- [ ] Imports from every database it publishes into (11.3)
- [ ] Keeps a list of submission types, and never publishes pages of them (11)
- [ ] Imports each submission once, under its `uuid` (11.3)
- [ ] Shows an administrator the rows of unknown types, and does not remove them (11.3)
- [ ] Replaces labelled values in the store after an import (11.3)
- [ ] Deletes the row of a purged submission and never imports it again (11.4)
- [ ] Sends keys only to the database (12.2)

**Site that reads**

- [ ] Shows only page types on its own list (10.1)
- [ ] Checks the window on each read (10.1)
- [ ] Uses only a leaf, never the working database of a CMS (8.3)
- [ ] Names pages by `slug` or `uuid` in addresses and signed links (10.2)
- [ ] Copes with shared slugs and with links that lead nowhere (10.2)
- [ ] Escapes content, and adds the CMS's origin to media paths (10.3)
- [ ] Keeps caches short (10.4)
- [ ] Never shows an encrypted value (12)

**Site that writes**

- [ ] Only inserts, only into `pages`, and leaves out `id` (11.1)
- [ ] Uses a submission type, which no site shows (11.1)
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

- A plugin target cannot be asked what it holds, so a withdrawal that it missed is not
  repeated by itself, but waits for an administrator (6).
- It sends a pointer as it is when it holds an id that no page has, and not as an empty
  string (4).
- Besides the rows of its submission types, it takes every row with a negative `id` for a
  submission, whatever its type is (11). Older sites write such an `id`.
- It lets users create and copy pages of a submission type, but it does not publish
  them (11).
- It does not support several CMSs (8.3) fully. It publishes into one database only.
