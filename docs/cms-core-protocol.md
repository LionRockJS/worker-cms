# CMS Core Protocol

> **Moved.** This protocol is now maintained in
> [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/en/cms-core-protocol.md) ([read it online](https://lionrockjs.github.io/worker-cms-protocol/en/cms-core-protocol.html)).
> Make changes there. This copy stays for this repository's tests and tools.

**Version:** 1 (draft)
**Status:** Draft for publication
**Reference CMS:** Worker CMS (this repository)
**Companions:** [CMS Publish Protocol](cms-publish-protocol.md), [CMS Features Protocol](cms-features-protocol.md), [CMS Plugin Protocol](plugin-protocol.md)

This document specifies the content model of a content management system (CMS) and
the rules that change it: pages, structured content, content types, tags,
languages, roles and the page lifecycle. It is written so that a developer can
build a CMS in any language that holds the same content, gives the same results
and runs the same plugins. How pages reach public sites, and how plugins call a CMS
over HTTPS, is in the companion documents.

## Contents

1. [Conventions](#1-conventions)
2. [Scope](#2-scope)
3. [Conformance](#3-conformance)
4. [Page](#4-page)
5. [Lect](#5-lect)
6. [Blueprints](#6-blueprints)
7. [Merging](#7-merging)
8. [Content types](#8-content-types)
9. [Tags and taxonomies](#9-tags-and-taxonomies)
10. [Languages](#10-languages)
11. [Users, roles and permissions](#11-users-roles-and-permissions)
12. [Page lifecycle](#12-page-lifecycle)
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

- Content is JSON, encoded as UTF-8.
- Regular expressions use ECMAScript syntax.
- *Scalar* means a JSON string, number, boolean or null.

| Term | Meaning |
| --- | --- |
| CMS | The system that stores content and lets people edit it. The plugin protocol calls it the host. |
| Page | The unit of content. Every page has a *page type*. |
| Lect | A page's structured content, a JSON object (section 5). |
| Blueprint | The list of fields a page type or block type declares (section 6). |
| Block | A typed part of a page that an editor can add, remove and reorder. |
| Taxonomy | A named group of tags. |
| Draft | The working copy of a page, which editors change. |
| Published copy | The copy of a page that was sent to public sites. |
| Reader | Any program that reads content: a site, a plugin or an export tool. |

## 2. Scope

This document covers what plugins, public sites and content from another CMS
depend on. It does not cover:

- how content is stored. A CMS MAY use any database, and need not store a page as
  one record;
- the admin's own screens and URLs. The few that plugins use are in the
  plugin protocol, [13.7](plugin-protocol.md#137-host-pages-and-actions);
- how people sign in;
- the store that public sites read, see the [publish protocol](cms-publish-protocol.md);
- media, search, interface languages, credits, background work, moving settings and the
  audit log, see the [features protocol](cms-features-protocol.md).

## 3. Conformance

A CMS conforms if it follows sections 4 to 12. These parts are OPTIONAL:

| Part | Section | Without it |
| --- | --- | --- |
| Types defined by an admin | 8.1 | Types come only from the CMS itself and from plugins |
| Custom roles | 11.2 | Only the four standard roles exist |
| Page access | 11.4 | Roles alone decide who can read and change a page |
| Version history | 12.3 | A save cannot be undone, and `if_lect` still works |

A reader conforms if it follows sections 4 to 6 and 10.

To run existing plugins, a CMS MUST also be a host in the plugin protocol. This
document alone does not make plugins work.

## 4. Page

```json
{
  "id": 1201,
  "uuid": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d",
  "page_type": "event",
  "name": "Spring Gala",
  "slug": "spring-gala",
  "weight": 5,
  "start": null,
  "end": null,
  "timezone": null,
  "page_id": null,
  "parent_uuid": null,
  "created_at": "2026-04-01 09:00:00",
  "updated_at": "2026-04-02 10:30:00",
  "lect": { "_type": "event", "date": "2026-05-01" }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Positive integer, at most 2^53 − 1. Only for use inside this CMS's own database, see 4.4 |
| `uuid` | Names the page everywhere else. Stable across draft, trash and published copies, see 4.4 |
| `page_type` | Slug of the page type, see 8.3. `default` when none is given |
| `name` | Name shown to editors. REQUIRED and not empty |
| `slug` | See 4.1 |
| `weight` | Number, default 5. Sort order, lower first |
| `start`, `end`, `timezone` | Publication window, see 4.2 |
| `page_id` | `id` of the parent page, or null, see 4.3 |
| `parent_uuid` | `uuid` of the parent page, or null, see 4.3 |
| `created_at`, `updated_at` | Set by the CMS |
| `lect` | Structured content, see section 5 |

The page's `name` is for editors and lists. A title for visitors belongs in the
lect, where it can be translated.

### 4.1 Slug

- A slug MUST match `^[a-z0-9-]+$` and have at most 200 characters, with an added number
  included.
- When assigning a slug locally, the CMS MUST check for collisions across
  all draft types, including copies received from another CMS. On delivery
  into a shared working database (Publish §8.3), the recipient MUST preserve
  the incoming slug even if it is taken. Identify each page by UUID.
- If a locally requested slug is taken, the CMS MUST try `-2`, `-3` and so on until unique. For each suffix, take
  the first `200 - length(suffix)` characters of the original base (or all
  if shorter), then append the suffix. A collision MUST NOT cause rejection.
- To make a slug from a name: lower-case it, replace each run of characters
  outside `a-z` and `0-9` with one `-`, then remove `-` from both ends. Cut it
  to the maximum length. If nothing is left, apply the same steps to
  the page type, so `press_release` becomes `press-release`.
- A locally requested slug that breaks the pattern or the length MUST NOT cause rejection.
  The CMS MUST apply the steps for a name to it, so `Spring Gala!` becomes `spring-gala`.
  If nothing is left, treat the slug as not requested: a new page gets one made from its
  name, and an existing page keeps its own. This does not apply to imported submissions.
  There, such a slug is replaced by a random one, see the publish protocol,
  [11.3](cms-publish-protocol.md#113-importing).
- When the name is personal data, the slug MUST be random and not made from the name, see
  the plugin protocol, [5.7](plugin-protocol.md#57-content-types).

A caller MUST read the slug it was given from the response and not assume that it
got the one it asked for.

### 4.2 Publication window

`start` and `end` are local date-times such as `2026-05-01T18:30`. A value MUST match this
pattern and name a real date and time, with hours up to 23 and minutes and seconds up to 59:

```
^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$
```

Without a time it means 00:00. A `Z` or an offset at the end, such as `+08:00`, wins over
`timezone`.

`timezone` is an IANA name such as `Asia/Hong_Kong`, or an offset that matches
`^[+-]\d{2}:?\d{2}$`, such as `+0800`. When it is missing, the time is read as UTC. A
bound with its own offset does not need the separate time zone. An unreadable non-null
bound, an unknown zone needed to resolve it, or an ambiguous or nonexistent local time
without an explicit offset makes the window invalid. A CMS MUST refuse a change that
sets an invalid window and MUST NOT publish a page with one. A reader MUST hide an
existing invalid window until it is corrected.

For numeric offsets in a bound or in a `timezone` used to resolve it, the
absolute offset MUST be at most 14 hours. Minutes range from 00 to 59 and
MUST be 00 at hour 14. Both `+14:00` and `-1400` are valid. Treat either sign
of zero as UTC. Reject out-of-range values without normalizing them.

For a valid window, the status of a page follows in this order:

| Status | When |
| --- | --- |
| `draft` | There is no published copy |
| `ended` | `end` is now or earlier |
| `scheduled` | `start` is later than now |
| `live` | Otherwise |

A null bound is open. The window does not publish
anything by itself. A site that shows published pages MUST check it on each read.

### 4.3 Parent

`parent_uuid` names the parent of a page. `page_id` is the `id` of that parent in this
database, so that the CMS finds the children of a page quickly.

- When a page is saved, a CMS MUST refuse, or store as null, a parent that does not exist.
- A page from another CMS can arrive before its parent, see the publish protocol,
  [8.3](cms-publish-protocol.md#83-several-cmss). It then keeps `parent_uuid`, and
  `page_id` is null.
- When a page is created, restored or arrives, the CMS MUST set `page_id` on the pages
  that name it in `parent_uuid`.
- The parent can go away later, so a reader MUST treat an id or a uuid that matches no
  page as no parent.

### 4.4 Id and uuid

Every page and every tag has two names:

| | `id` | `uuid` |
| --- | --- | --- |
| Given by | The database, when the row is added | Whoever creates the page or tag |
| Unique | In one table of one database | Everywhere |
| Used for | Links inside that database, such as `page_id` and tag links | Everything outside it |

- The same page can have another `id` in each database, and the same `id` can be another
  page there. An `id` MUST NOT be carried from one database to another.
- Published copies, other CMSs, plugins, sites, pointers and links in emails are outside.
  They MUST name pages and tags by `uuid`. Only plugins can still use ids, see the plugin
  protocol, [9.12](plugin-protocol.md#912-ids-and-uuids).
- A page that goes to another database is found there by `uuid`. The row keeps the `id`
  that it has there, and its links are looked up by `uuid`.
- A `uuid` is written in lower case. A new one SHOULD be random (version 4). One that is
  based on time (version 7) tells when the page was made.
- A `uuid` is a name and not a secret. It MUST NOT take the place of a permission check or
  a signature.

## 5. Lect

A lect is a JSON object in the [LECT](https://lectjs.com/index.html) format, with the
additions in 5.4:

| Content | Form | Example |
| --- | --- | --- |
| Attribute | Scalar | `"date": "2026-05-01"`, `"price": 29.99`, `"featured": true` |
| Localized field | Object keyed by language | `"title": { "en": "Gala", "fr": "Gala" }` |
| Pointer | `uuid` of a page under `_pointers` | `"_pointers": { "venue": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }` |
| Repeatable | Array of objects | `"speakers": [{ "_weight": 0, "name": { "en": "A" } }]` |
| Block | Entry in `_blocks` | `{ "_type": "text", "_id": "...", "_weight": 0 }` |
| Embedded tags | `_tags` | Defined by the CMS |

An item of a repeatable and a block are lects too. They can hold attributes,
localized fields, `_pointers` and repeatables of their own.

### 5.1 Rules for stored content

- A pointer MUST be written as the `uuid` of a page, a string in lower case. A plugin can
  still leave an id in a draft, see the plugin protocol,
  [9.12](plugin-protocol.md#912-ids-and-uuids).
- An attribute SHOULD keep its JSON type when it is saved: `29.99` does not become
  `"29.99"`, nor `true` become `"true"`. A new attribute is `""` whatever its type
  (6.2), so a reader MUST accept `""` where it expects a number or a boolean. It
  SHOULD also accept a number written as text.
- A name with a double underscore, such as `link__label`, is one key. The underscores
  only show that `link__label` and `link__url` belong together:

  ```json
  { "link__label": { "en": "More" }, "link__url": "/more" }
  ```
- Array members MUST be objects. A CMS drops scalar members.
- The keys `__proto__`, `prototype` and `constructor` MUST be removed at every
  level, in every programming language.
- A CMS MUST keep fields that the blueprint does not declare. A plugin can store
  its own fields, and a type can lose a field and get it back.

### 5.2 Reserved keys

Keys that start with `_` are reserved for the protocol and the CMS.

| Key | Meaning |
| --- | --- |
| `_type` | Page type or block type |
| `_id` | Opaque string of 1 to 64 characters that names a block or an item of a repeatable, see below |
| `_name` | A label for a block, shown to editors |
| `_weight` | Number. Sort order of an item or block, see below |
| `_pointers` | Pointers |
| `_blocks` | Blocks |
| `_tags` | Embedded tags |
| `_modifier`, `_updated_at` | OPTIONAL bookkeeping: the user id of the last save, 0 for a plugin, and its time |

When a CMS saves a lect, it MUST give an `_id` to every block and item that has none, and
MUST keep the ones that are there. An `_id` MUST be unique within its array. Any value that
is not such a string counts as missing.

A block without `_type` is of type `default`. A missing `_weight` counts
as 0 for both blocks and repeatable items. Forms send text, so whoever sorts by `_weight`
MUST read a number written as text as that number: `"10"` comes after `"2"`. Any other
value that is not a number counts as 0.

A field SHOULD NOT be named `attributes`, `pointers`, `values`, `blocks` or `tags`.
An older content shape used these keys, and a CMS that still reads it can mistake a
lect for one.

### 5.3 Reading

- **Order.** Items and blocks are ordered by `_weight`, lower first. Equal weights
  keep their array order. Readers MUST treat a missing weight as 0 for
  both items and blocks (§5.2) and MUST NOT rely on array order alone.
- **Language.** To read a localized field in a language: use the value for that
  language if the key exists, then the value for the default content language,
  then an empty string. An empty value under an existing key counts as a value, so
  an editor can leave a translation blank on purpose.
- **Drift.** A blueprint can change after content was stored. A reader that
  expects a localized field and finds a scalar SHOULD use the scalar for every
  language.

### 5.4 Relation to LECT

LECT is described at [lectjs.com](https://lectjs.com/index.html). Where that page and
this document differ, this document applies.

| LECT | This document |
| --- | --- |
| Attribute | Attribute |
| Multilingual object | Localized field |
| Collection | Repeatable |
| `_type`, `_pointers` | The same |

This document adds or narrows:

- `null` as the value of an attribute;
- blocks, embedded tags and the other keys in 5.2 that LECT does not have;
- the order by `_weight`, where LECT has array order only (5.3);
- pointers, which are the `uuid` of a page, where LECT allows any id (5.1);
- the form of language codes, and the code `mis` (section 10).

LECT content is a valid lect once its pointers and language codes have the form
required here. Its field names SHOULD follow 5.2. In the other direction, a program that
knows only LECT can read a lect, but it can show items in the wrong order.

## 6. Blueprints

A blueprint is a JSON array of entries:

```json
[
  "@date:date",
  "*venue:page/venue",
  "title",
  "link__label",
  "@link__url:url",
  { "speakers": ["@email:email", "name", "*company:page/company"] }
]
```

### 6.1 Entries

| Entry | Declares |
| --- | --- |
| `"@name"` or `"@name:type"` | Attribute |
| `"*name"` or `"*name:type"` | Pointer to another page |
| `"name"` or `"name:type"` | Localized field |
| `{ "name": [entries] }` | Repeatable |

- `type` selects the control an editor sees. It MUST NOT change what is stored.
  Without one it is `text`, and for a pointer `page/basic`. A CMS that does not
  know a type MUST show a text control and MUST NOT refuse the blueprint.
- For a pointer, `page/<type>` names the page type it points to.
- A double underscore is part of the name: `link__url` is stored at `link__url`, and
  `*link__page` at `_pointers.link__page` (5.1).
- Repeatables can nest. Editors and forms need to support only two levels.

### 6.2 Initializing page content

When creating a page, the CMS first builds an empty lect from the page type's
blueprint. If the type has no blueprint, use the one named `default`. Then merge
the supplied values into that lect (section 7).

| Entry | Initial value |
| --- | --- |
| The page itself | `_type` set to the page type |
| Attribute | `""` |
| Pointer | `""` under `_pointers` |
| Localized field | `{ "<default language>": "" }` |
| Repeatable | An empty array `[]` |

Every repeatable MUST start as `[]`. An editor MAY show a blank row for input,
but MUST NOT store that row just because it displayed it. When the editor adds
an item, initialize its fields from its own entries. Nested repeatables also
start as `[]`.

**Example.** An `event` page type has this blueprint. The default content
language is `en`.

```json
[
  "@date:date",
  "*venue:page/venue",
  "title",
  { "speakers": ["name", { "talks": ["title"] }] }
]
```

Before any values are supplied, the lect looks like this.

```json
{
  "_type": "event",
  "date": "",
  "_pointers": { "venue": "" },
  "title": { "en": "" },
  "speakers": []
}
```

The caller supplies a title and a date.

```json
{ "title": { "en": "Spring Gala" }, "date": "2026-05-01" }
```

The CMS stores the merged lect. There are still no speakers.

```json
{
  "_type": "event",
  "date": "2026-05-01",
  "_pointers": { "venue": "" },
  "title": { "en": "Spring Gala" },
  "speakers": []
}
```

An editor then adds the first speaker. The stored `speakers` field now has one
item with its own `_id` and no talks.

```json
{
  "speakers": [
    { "_id": "s1", "_weight": 0, "name": { "en": "Alex" }, "talks": [] }
  ]
}
```

On an update, omitting `speakers` keeps the speaker. Sending `{"speakers": []}`
removes all speakers and leaves the field as `[]`. On later saves the CMS MAY
initialize missing fields added to the blueprint. This step MUST preserve
stored values, including empty arrays.

Readers MUST ignore items without any content, including blank rows in older
records. Neither `_id` nor `_weight` counts as content.

### 6.3 Blocks

A block type has a blueprint of its own. A new block is seeded in the same way,
with `_type` set to the block type, plus `_id`, `_name` and `_weight`. Its weight
is one more than the highest weight among the page's blocks. A new item of a
repeatable gets its weight in the same way.

## 7. Merging

Except when restoring a version (§12.3), a save or update merges the incoming
lect into the stored one as follows.

1. Objects merge recursively.
2. Arrays merge item by item. The result has the length and the order of the **incoming**
   array, so to add, remove or move an item, send the complete array. Which items belong
   together is stated below. Readers sort by `_weight` (5.3), so a sender that adds or moves
   items MUST also send the `_weight` values that give the order it wants. If no item in the
   array has a weight, the array order is enough.
3. Scalars replace, null included. A scalar also replaces an object or array,
   and the other way round.
4. Keys that are absent from the incoming lect keep their stored value.

Both sides are first cleaned by the rules in 5.1.

Three keys at the top of a page's lect belong to the CMS: `_type`, which is always the
page's `page_type`, and `_modifier` and `_updated_at`, if the CMS keeps them (5.2). It MUST
set them itself and ignore an incoming value.

Rule 2 applies to `_blocks` too: `"_blocks": []` removes every block, and the result
then has no `_blocks` key. A sender that does not want to change the blocks MUST
leave the key out.

**Which items belong together.** An incoming item that belongs to a stored one is merged into
it. Any other incoming item is new, and is stored as it was sent.

- If at least one incoming item of an array has an `_id`, an item belongs to the stored item
  with the same `_id`. An item without one is new, and so is one whose `_id` is not stored.
  When two incoming items have the same `_id`, the second is new and gets another one.
- If no incoming item has an `_id`, items belong together by index.
- A block that names another `_type` than the stored block is never merged into it, but
  replaces it completely. A block that names none keeps the stored type.

A sender SHOULD return the `_id` of every item. One that leaves them out and removes an item
from the middle of a list MUST send every field of the items after it. A field left out keeps
the value of the item that was at that index before. A sender MAY choose the `_id` of a new
item, a new random one.

Appendix A has inputs and expected results.

Masked values are handled before the merge, see the plugin protocol,
[8.5](plugin-protocol.md#85-masked-values).

## 8. Content types

A CMS has one *effective* set of content types:

| Part | Shape | Meaning |
| --- | --- | --- |
| Page types | `{ [slug]: entries }` | Blueprint of each page type |
| Block types | `{ [slug]: entries }` | Blueprint of each block type |
| Block lists | `{ [page type]: slugs }` | Blocks an editor can add to a page |
| Taxonomies | `{ [slug]: name }` | See section 9 |
| Taxonomy lists | `{ [page type]: slugs }` | Taxonomies an editor can use on a page |

### 8.1 Sources

The set is built from these sources, in this order:

1. types built into the CMS;
2. types from plugins that an admin approved, see the plugin protocol,
   [5.7](plugin-protocol.md#57-content-types);
3. types an admin defined, if the CMS supports them.

A later source replaces an entry with the same slug as a whole. Blueprints are
never merged. A CMS MUST NOT let a plugin or an admin replace a built-in type.

A CMS MAY let an admin add blocks and taxonomies to the lists of a type from
another source. These additions come last. They can only add, never remove.

A change MUST reach every part of the CMS within a short time. One minute is
RECOMMENDED as the limit.

### 8.2 Lists

A page type without a block list offers every block type. One without a taxonomy
list offers every taxonomy. The lists guide editors. A CMS MUST keep blocks and
tags that are on a page but not in the lists.

### 8.3 Names

Slugs of page types and block types MUST match `^[a-z][a-z0-9_-]{0,63}$` and MUST
NOT be `prototype` or `constructor`. `*` is a scope in the plugin protocol and
never a page type.

A CMS MUST have a page type and a block type named `default`.

### 8.4 When a type goes away

Removing a type, or the plugin that declares it, MUST NOT delete or change its
pages. They keep their `page_type` and lect, and are edited with the `default`
blueprint until the type is back.

## 9. Tags and taxonomies

A taxonomy has a `name` and a `slug`. Both are unique.

| Tag field | Meaning |
| --- | --- |
| `id` | Positive integer. Only for use inside this CMS's own database, see 4.4 |
| `uuid` | Names the tag everywhere else. Stable across CMS and published copies |
| `name` | Name shown to editors. REQUIRED |
| `slug` | Unique among all tags, in every taxonomy |
| `weight` | Number, default 5. Sort order, lower first, then by name |
| `taxonomy_slug` | The taxonomy, or null |
| `parent_tag` | `id` of the parent tag, or null |
| `parent_uuid` | `uuid` of the parent tag, or null |
| `lect` | Structured content. `name` holds the translated names |

- Inside a database, pages refer to tags by `id`. Outside, tags are named by `uuid` (4.4).
- Tags refer to their taxonomy by slug.
- `parent_tag` and `parent_uuid` work like the parent of a page (4.3).
- A CMS MUST refuse a parent that would make a loop.
- Changing a taxonomy's slug MUST move its tags along.
- Deleting a taxonomy MUST keep its tags and set their `taxonomy_slug` to null.
- Deleting a tag MUST remove it from every page, in drafts and in trash, and set
  `parent_tag` and `parent_uuid` to null on its children.
- The tags of a page are not part of its lect.

## 10. Languages

A CMS has a list of content languages and one default content language, which
MUST be on the list.

- A code is a lower-case language tag that matches
  `^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$`, such as `en` or `zh-hant`. A CMS MUST accept
  other spellings on input, such as `zh_Hant`, and store the lower-case form.
- A CMS MUST support the code `mis`, which means that no language was stated. It MUST
  accept and keep content under `mis`, even when that is not on its list. `mis`
  SHOULD be the default. Existing plugins write under it without asking which
  languages are on, and with another default readers do not fall back to it (5.3).
- Removing a language from the list MUST NOT delete the content stored in it.
- Changing the default language does not move content. Values stay under the code
  they were written with.

The language of the admin's own interface is a separate choice. It MUST NOT change
which content is read or written.

## 11. Users, roles and permissions

### 11.1 Users

A user has a stable `id`, a name, an email address and one or more roles. Only the
`id` identifies a user. Several users can share an email address, and it can
change.

A CMS MUST check on every request that the user is still allowed to sign in and
which roles they hold now.

### 11.2 Roles

A user's roles are written as one string of comma-separated names, such as
`editor,moderator`. Names are lower case and match
`^[a-z0-9]+(?:-[a-z0-9]+)*$`. A user holds the permissions of all their roles
together.

A CMS MUST have these four roles under these names, because plugins use them to
decide who sees what:

| Role | Meant for | Default content permissions |
| --- | --- | --- |
| `admin` | Full control | Every permission, plugin permissions included |
| `editor` | People who write | `content:read`, `content:write`, `content:publish`, `content:delete`, `content:import`, `trash:restore`, `tag:write`, `taxonomy:write`, `media:upload` |
| `moderator` | People who review | `content:read`, `content:publish`, `content:delete`, `trash:restore` |
| `viewer` | People with an account only | None |

- `admin` MUST always hold every permission. A CMS MUST NOT let anyone reduce it,
  and MUST NOT let the last admin lose the role.
- A new user without a stated role MUST be a `viewer`.
- The permissions of the other three roles are defaults that an admin MAY change.
- A user SHOULD NOT be able to grant a permission they do not hold.
- A CMS MAY let admins define more roles.

### 11.3 Permissions

A permission is a name of the form `<area>:<action>`. These cover the parts in
this document. A CMS SHOULD use these names, because a plugin's navigation can
refer to them:

| Permission | Allows |
| --- | --- |
| `content:read` | Reading drafts |
| `content:write` | Creating and changing pages |
| `content:publish` | Publishing and withdrawing pages, and changing their window |
| `content:delete` | Moving pages to trash |
| `trash:restore`, `trash:purge` | Restoring pages from trash, and deleting them for good |
| `tag:write`, `taxonomy:write` | Changing tags, and changing taxonomies |
| `pagetype:write`, `blocktype:write` | Changing types that an admin defined |
| `users:manage`, `roles:manage` | Changing users and their roles, and changing roles |
| `plugin:manage` | Registering and configuring plugins |
| `menu:manage` | Changing system settings |
| `pii:reveal` | Seeing personal data that is masked for others |

A CMS MAY add more. A plugin's own permissions start with its id, see the plugin
protocol, [5.5](plugin-protocol.md#55-permissions). A CMS MUST ignore a plugin
permission whose name equals one of its own. Otherwise an admin who grants it to a
role would grant something else than its label says.

### 11.4 Page access

A CMS MAY limit a single page to certain people. If it does:

- The limit MUST be stored apart from the lect. Otherwise anyone who can edit the
  content could change it, and restoring an old version would bring back access
  that was taken away.
- It MUST apply to every way of reading or changing the page: lists, search,
  counts, bulk actions, exports and plugins.
- It MUST survive trash and restore.
- It MUST NOT be sent to publish targets.
- An `admin` keeps access to every page.

Which events about a limited page reach a plugin is in the plugin protocol,
[section 11](plugin-protocol.md#11-lifecycle-hooks).

## 12. Page lifecycle

```
             create                 delete               purge
  (nothing) --------> DRAFT ------------------> TRASH ----------> (gone)
                       ^  |                       |
                  save |  |                       |
                       +--+ <---------------------+
                                  restore
```

Publishing copies a draft to one or more targets. It does not change the draft,
and a later save does not change the published copy. The rules are in the
[publish protocol](cms-publish-protocol.md).

### 12.1 Create

A CMS creates a page in this order: seed the lect (6.2), merge the given values
(section 7), make the slug unique (4.1), then store the page, its tags and its
first version together. If one of them fails, the CMS MUST keep none of them.

### 12.2 Save

A save merges the lect and replaces the page fields it was given. The page, its
tags and the new version MUST be stored together.

Two people can save the same page. A CMS SHOULD notice that the page changed since
it was read, and MUST do so when a plugin sends `if_lect`, see the plugin protocol,
[9.7](plugin-protocol.md#97-updates).

### 12.3 Versions

- Each save adds a version with the complete lect as stored, a time and a short
  action label.
- A version holds the lect only. It does not hold the name, slug, window, tags or
  page access.
- The page's own lect is the current content. The newest version is a copy of it,
  so deleting history never changes the page.
- Restoring a version is a normal save of its lect. It adds a version and leaves
  the page's other fields as they are.

### 12.4 Trash

Deleting a page moves it to trash with its versions and tag links. A trashed page
MUST NOT appear in lists, lookups or searches of drafts.

- The CMS MUST withdraw the published copy as well. The one exception is the
  bulk route in the plugin protocol, [9.9](plugin-protocol.md#99-deletion).
- The move MUST be stored before the published copy is withdrawn. A failed
  withdrawal MUST NOT bring the page back, and the CMS SHOULD report it.
- Child pages stay where they are. Their `page_id` then matches no page (4.3).

### 12.5 Restore

Restoring moves a page back to drafts.

- It MUST keep its `uuid`, versions and tag links. It MUST get its old `id` back, so
  that links inside the database work again.
- If its parent is not a draft at that time, `page_id` becomes null. `parent_uuid` stays.
- If another draft took its slug in the meantime, it gets a new one by the rule in
  4.1, and the CMS SHOULD tell the user.
- It is not published again.

### 12.6 Purge

A purge deletes a trashed page for good, with its versions, tag links and page
access. It also deletes the trashed pages below it. It MUST NOT touch pages that
are not in trash.

### 12.7 Events

A CMS announces changes to plugins as in the plugin protocol,
[section 11](plugin-protocol.md#11-lifecycle-hooks):

| Change | Event |
| --- | --- |
| Create | `create` |
| Save | `update` |
| Publish, withdraw | `publish`, `unpublish` |
| Move to trash | `delete` |

- An event MUST be sent only after the change is stored.
- A save that also publishes a live page again MAY announce `publish` alone.
- Restoring a version is a save, so it MUST announce `update`.
- Restoring from trash, a purge, a change of weight and a change to a tag have no
  event in version 1. A plugin that keeps its own copy of pages SHOULD compare it
  with the CMS from time to time.

## 13. Versioning and extension

This is version 1. Version 1 of the plugin protocol uses it.

- New optional fields, reserved keys, permissions and field types MAY be added
  within a version. Readers MUST ignore what they do not know, and a CMS MUST keep
  unknown fields in a lect when it saves a page.
- Removing or changing the meaning of anything here requires a new version.

## 14. Security considerations

- **Object keys.** Lects and blueprints come from outside. The keys in 5.1 can
  change the behavior of a JavaScript program, and content moves between systems,
  so every CMS removes them.
- **Output.** A lect is not safe HTML. Whoever displays it MUST escape it, or
  sanitize it where rich text is allowed.
- **Pointers and parents.** An id or a uuid in a lect proves nothing. A CMS MUST check that a
  user may read the page behind it before it shows its name.
- **Roles.** Role names are labels for navigation and defaults. A CMS MUST check
  permissions on every request, and MUST NOT rely on a hidden menu item.
- **History.** Versions and trash still hold content that an editor removed. A
  request to erase personal data has to reach them too.
- **Size.** A CMS SHOULD limit the size and nesting depth of a lect and answer
  with an error, not shorten the content.

## Appendix A: test vectors

These are part of the protocol. The default content language is `mis`.

Initializing page content (6.2). The blueprint of page type `event`:

```json
["@date:date", "*venue:page/venue", "name", "link__label", "@link__url", "*link__page", { "speakers": ["@email", "name", "*photo", { "talks": ["title"] }] }]
```

gives this lect:

```json
{
  "_type": "event",
  "date": "",
  "_pointers": { "venue": "", "link__page": "" },
  "name": { "mis": "" },
  "link__label": { "mis": "" },
  "link__url": "",
  "speakers": []
}
```

Merging (section 7). Each case merges `incoming` into `stored`. The `_id` that the CMS
gives to an item without one is left out of `result`:

```json
[
  {
    "case": "An absent key keeps its value",
    "stored": { "date": "2026-05-01", "place": "Hall" },
    "incoming": { "place": "Garden" },
    "result": { "date": "2026-05-01", "place": "Garden" }
  },
  {
    "case": "Languages merge",
    "stored": { "title": { "en": "Gala" } },
    "incoming": { "title": { "fr": "Fête" } },
    "result": { "title": { "en": "Gala", "fr": "Fête" } }
  },
  {
    "case": "Pointers merge",
    "stored": { "_pointers": { "venue": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11", "host": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d" } },
    "incoming": { "_pointers": { "venue": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69" } },
    "result": { "_pointers": { "venue": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "host": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d" } }
  },
  {
    "case": "An array takes the incoming length, and items without an _id merge by index",
    "stored": { "speakers": [{ "name": "A", "email": "a@example.com" }, { "name": "B" }] },
    "incoming": { "speakers": [{ "name": "C" }] },
    "result": { "speakers": [{ "name": "C", "email": "a@example.com" }] }
  },
  {
    "case": "Items with an _id find their stored item after another one is removed",
    "stored": { "speakers": [{ "_id": "a", "name": "A", "email": "a@example.com" }, { "_id": "b", "name": "B", "email": "b@example.com" }] },
    "incoming": { "speakers": [{ "_id": "b", "name": "B2" }] },
    "result": { "speakers": [{ "_id": "b", "name": "B2", "email": "b@example.com" }] }
  },
  {
    "case": "The incoming order wins, and an item without an _id is new beside items that have one",
    "stored": { "speakers": [{ "_id": "a", "name": "A", "email": "a@example.com" }, { "_id": "b", "name": "B" }] },
    "incoming": { "speakers": [{ "_id": "b" }, { "name": "C" }, { "_id": "a" }] },
    "result": { "speakers": [{ "_id": "b", "name": "B" }, { "name": "C" }, { "_id": "a", "name": "A", "email": "a@example.com" }] }
  },
  {
    "case": "An unknown _id is a new item, and so is the second use of one",
    "stored": { "speakers": [{ "_id": "a", "name": "A", "email": "a@example.com" }] },
    "incoming": { "speakers": [{ "_id": "x", "name": "X" }, { "_id": "a" }, { "_id": "a", "name": "D" }] },
    "result": { "speakers": [{ "_id": "x", "name": "X" }, { "_id": "a", "name": "A", "email": "a@example.com" }, { "name": "D" }] }
  },
  {
    "case": "A block of another type replaces the stored block completely",
    "stored": { "_blocks": [{ "_id": "a", "_type": "quote", "author": "Ada", "text": { "en": "Hi" } }] },
    "incoming": { "_blocks": [{ "_type": "image", "src": "/media/a.jpg" }] },
    "result": { "_blocks": [{ "_type": "image", "src": "/media/a.jpg" }] }
  },
  {
    "case": "A block that names no type keeps its type",
    "stored": { "_blocks": [{ "_id": "a", "_type": "quote", "author": "Ada", "text": { "en": "Hi" } }] },
    "incoming": { "_blocks": [{ "_id": "a", "author": "Eve" }] },
    "result": { "_blocks": [{ "_id": "a", "_type": "quote", "author": "Eve", "text": { "en": "Hi" } }] }
  },
  {
    "case": "An empty array removes every item",
    "stored": { "speakers": [{ "name": "A" }] },
    "incoming": { "speakers": [] },
    "result": { "speakers": [] }
  },
  {
    "case": "An empty _blocks removes every block",
    "stored": { "date": "2026-05-01", "_blocks": [{ "_type": "text" }] },
    "incoming": { "_blocks": [] },
    "result": { "date": "2026-05-01" }
  },
  {
    "case": "A lect without _blocks keeps the blocks",
    "stored": { "_blocks": [{ "_type": "text", "_name": "", "_weight": 0 }] },
    "incoming": { "date": "2026-05-01" },
    "result": { "date": "2026-05-01", "_blocks": [{ "_type": "text", "_name": "", "_weight": 0 }] }
  },
  {
    "case": "Null replaces",
    "stored": { "date": "2026-05-01", "title": { "en": "Gala" } },
    "incoming": { "date": null, "title": null },
    "result": { "date": null, "title": null }
  },
  {
    "case": "A scalar replaces an object",
    "stored": { "title": { "en": "Gala" } },
    "incoming": { "title": "Gala" },
    "result": { "title": "Gala" }
  },
  {
    "case": "An object replaces a scalar",
    "stored": { "title": "Gala" },
    "incoming": { "title": { "en": "Gala" } },
    "result": { "title": { "en": "Gala" } }
  },
  {
    "case": "Scalar array members are dropped",
    "stored": {},
    "incoming": { "photos": ["a", 1, { "name": "b" }, null] },
    "result": { "photos": [{ "name": "b" }] }
  },
  {
    "case": "Unsafe keys are dropped at every level",
    "stored": {},
    "incoming": { "constructor": "x", "link": { "prototype": "y", "url": "/" } },
    "result": { "link": { "url": "/" } }
  }
]
```

## Appendix B: implementation checklists

**CMS**

- [ ] Gives every page an integer id and a uuid that never changes (4)
- [ ] Names pages and tags by uuid outside its own database (4.4)
- [ ] Links a page to a parent that arrives later (4.3)
- [ ] Writes pointers as uuids (5.1)
- [ ] Makes taken slugs unique instead of refusing them (4.1)
- [ ] Works out the status from the window and its time zone (4.2)
- [ ] Removes unsafe keys and scalar array members, and keeps unknown fields (5.1)
- [ ] Seeds and merges as in the test vectors (6.2, 7)
- [ ] Builds the effective types in the stated order (8.1)
- [ ] Keeps pages when their type goes away (8.4)
- [ ] Refuses tag loops, and cleans up links when a tag is deleted (9)
- [ ] Accepts and keeps content under the language `mis` (10)
- [ ] Has the roles `admin`, `editor`, `moderator` and `viewer` (11.2)
- [ ] Always has at least one admin (11.2)
- [ ] Ignores plugin permissions named like its own (11.3)
- [ ] Keeps page access out of the lect and applies it everywhere, if it has it (11.4)
- [ ] Stores a page, its tags and its version together (12.1, 12.2)
- [ ] Withdraws the published copy when a page is deleted (12.4)
- [ ] Restores a page under its old id (12.5)

**Reader**

- [ ] Sorts items and blocks by `_weight` (5.3)
- [ ] Falls back to the default language only when the key is missing (5.3)
- [ ] Ignores empty seeded items (6.2)
- [ ] Accepts pointers and parents that lead to no page (4.3)
- [ ] Checks the publication window on each read (4.2)
- [ ] Escapes content on output (14)

## Appendix C: reference CMS notes

*Informative.* These describe Worker CMS and are not requirements.

- Content rules are in `src/core/pages/lect`, types in `src/core/content-types`,
  roles in `src/core/auth/access` and tables in `src/core/schema.sql`. The test
  vectors run against it in `test/cms-core-protocol.test.ts`.
- It caches the effective types for 60 seconds.
- It seeds again on every save from the editor and on every plugin update that
  carries a lect.
- Its page access (11.4) is described in [page-access.md](page-access.md). A page
  that a signed-in user creates starts out private to that user.
- It has more permissions than 11.3 lists, for features such as credits, audit and
  regulated data. They are in `src/types.ts`.
- A page under a record hold cannot be purged.
- It also reads an older content shape with the keys `attributes`, `pointers`,
  `values`, `items`, `blocks` and `tags`, and converts it. It takes a lect for that
  shape when it has no other keys and at least one of these besides `items`.
- It converts nested groups (5.3) when it opens or saves a page. In searches, publish
  rules and privacy labels, `link.url` and `link__url` name the same field. Old versions
  and trash keep the form that they have.

It does not yet follow these points:

- Its editor writes ids into pointers (5.1). They become uuids later, see the plugin
  protocol, [Appendix C](plugin-protocol.md#appendix-c-reference-host-notes).
- Its editor saves every attribute as text, so `29.99` becomes `"29.99"` (5.1).
