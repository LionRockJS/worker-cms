# CMS Features Protocol

> **Moved.** This protocol is now maintained in
> [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/en/cms-features-protocol.md) ([read it online](https://lionrockjs.github.io/worker-cms-protocol/en/cms-features-protocol.html)).
> Make changes there. This copy stays for this repository's tests and tools.

**Version:** 1 (draft)
**Status:** Draft for publication
**Reference CMS:** Worker CMS (this repository)
**Companions:** [CMS Core Protocol](cms-core-protocol.md), [CMS Publish Protocol](cms-publish-protocol.md), [CMS Plugin Protocol](plugin-protocol.md)

This document specifies the optional features of a content management system (CMS)
that other software can notice: media files, search, interface languages, credits,
background work, the settings file and the audit log. It is written so that a
developer can build any of them in any language, and plugins, websites and settings
from another CMS still work. Each chapter stands alone. A CMS can offer one of these
features and leave out the rest.

## Contents

1. [Conventions](#1-conventions)
2. [Scope](#2-scope)
3. [Conformance](#3-conformance)
4. [Media](#4-media)
5. [Search and bulk actions](#5-search-and-bulk-actions)
6. [Interface languages](#6-interface-languages)
7. [Credits](#7-credits)
8. [Background work](#8-background-work)
9. [Settings file](#9-settings-file)
10. [Audit log](#10-audit-log)
11. [Versioning and extension](#11-versioning-and-extension)
12. [Security considerations](#12-security-considerations)
13. [Appendix A: test vectors](#appendix-a-test-vectors)
14. [Appendix B: implementation checklists](#appendix-b-implementation-checklists)
15. [Appendix C: reference CMS notes](#appendix-c-reference-cms-notes)

---

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, RECOMMENDED, MAY and
OPTIONAL are to be interpreted as described in RFC 2119 and RFC 8174 when, and
only when, they appear in capitals.

Page, lect, tag, blueprint and the other content terms are defined in the
[core protocol](cms-core-protocol.md#1-conventions). JSON is encoded as UTF-8.
*Admin* means a user with the role `admin`.

## 2. Scope

Some features already have their rules in another protocol. This table says where:

| Feature | Rules |
| --- | --- |
| Pages, versions, trash, tags, content languages | [Core protocol](cms-core-protocol.md) |
| Types that an admin defines | Core protocol, [section 8](cms-core-protocol.md#8-content-types) |
| Users, roles, permissions, page access | Core protocol, [section 11](cms-core-protocol.md#11-users-roles-and-permissions) |
| Publishing and submissions | [Publish protocol](cms-publish-protocol.md) |
| Plugins, their files, state, limits and holds | [Plugin protocol](plugin-protocol.md) |
| Who else has a page open, live editing | Plugin protocol, [13.9](plugin-protocol.md#139-presence-and-live-editing) |
| Media | Section 4 |
| Search and bulk actions | Section 5 |
| Interface languages | Section 6 |
| Credits | Section 7, with the plugin protocol, [10.6](plugin-protocol.md#106-credits) |
| Background work | Section 8 |
| Moving settings between CMSs | Section 9 |
| Audit log | Section 10, with the plugin protocol, [10.7](plugin-protocol.md#107-audit-and-holds) |

These need no fixed rules, because no other software can tell the difference:

- how people sign in, and whether several people share one login. Each of them is a
  separate user with an `id` of their own;
- database indexes and caches;
- the design of the admin screens.

## 3. Conformance

Sections 4 to 10 are each OPTIONAL. A CMS conforms to a section when it follows all
of it, apart from the parts marked OPTIONAL there.

| Section | Without it |
| --- | --- |
| Media (4) | `/media/` answers `404`. Editors can still type the address of a picture elsewhere |
| Search (5) | Its screens answer `404`. Plugins can still search, which is part of the plugin protocol's Core |
| Interface languages (6) | The admin is in one language. The catalog address still answers it |
| Credits (7) | Every plugin action is free, and the credit routes answer `404` |
| Background work (8) | Long work runs while the user waits |
| Settings file (9) | Settings are entered again by hand |
| Audit log (10) | The plugin protocol's audit routes answer `404` |

These permissions belong to this document. They add to the list in the core protocol,
[11.3](cms-core-protocol.md#113-permissions):

| Permission | Allows |
| --- | --- |
| `media:upload` | Uploading files |
| `credits:share` | Giving credits from the shared wallet to a user |
| `audit:read` | Reading the audit log |

## 4. Media

### 4.1 Values and addresses

A file that an editor uploads has a *key*, such as
`upload/2026/4/1/5b1f0c52-cover.jpg`. Its value in a lect is `/media/` followed by
the key.

- A key MUST use only letters, digits, `-`, `_`, `.` and `/`, so that the key and the
  address are the same text.
- A key MUST NOT be used again for another file. Browsers and sites keep a copy for a
  long time. A new upload always gets a new key, also when its name is the same.
- The value has no host name, so content can move to another CMS. That CMS needs a
  copy of the file under the same key.
- A media field can also hold a full address of a file elsewhere. A reader MUST accept
  both. The rule for sites is in the publish protocol,
  [10.3](cms-publish-protocol.md#103-showing-content).

### 4.2 Uploading

`POST /admin/upload` takes a `multipart/form-data` body with one or more files. It works
for pages in the admin under the same conditions as the actions in the plugin protocol,
[13.7](plugin-protocol.md#137-host-pages-and-actions), and needs `media:upload`.

| Field | Meaning |
| --- | --- |
| Any name, with a file | A file to store. A CMS MUST accept at least 10 in one request |
| `dir` | OPTIONAL. The first part of the key |

```json
{
  "success": true,
  "files": ["/media/upload/2026/4/1/5b1f0c52-cover.jpg"],
  "errors": [{ "file": "notes.html", "error": "file_type_not_allowed" }]
}
```

- `files` holds the values to put in the lect, in the order of the stored files.
- When at least one file is stored, the status is `200` and `success` is true. A client
  MUST look at `errors` as well.
- When none is stored, `success` is false and the status is that of the first error.
- When the whole request is refused, the answer is `{ "success": false, "error": "..." }`.

| Status | `error` | Cause |
| --- | --- | --- |
| 413 | `file_too_large`, `too_many_files` | Over the CMS's limit |
| 415 | `file_type_not_allowed` | The ending of the name is not on the CMS's list |
| 415 | `content_type_mismatch` | The type the browser sent does not fit the ending |
| 415 | `file_content_mismatch` | The first bytes do not fit the ending |
| 422 | `file_scan_rejected` | A malware scan found something |
| 501 | free text | The CMS has no place to store files |
| 503 | `file_scan_unavailable`, `file_upload_unavailable` | Try again later |

### 4.3 Accepted files

A CMS decides from the ending of the file name, without regard to case. It MUST have a
list of allowed endings and refuse everything else, including a name without an ending.
It SHOULD accept these:

| Ending | Stored type | Also sent as | First bytes (hex) |
| --- | --- | --- | --- |
| `jpg`, `jpeg` | `image/jpeg` | | `FFD8FF` |
| `png` | `image/png` | | `89504E47` |
| `gif` | `image/gif` | | `47494638` |
| `webp` | `image/webp` | | `52494646`, and `57454250` from byte 8 |
| `avif` | `image/avif` | | `66747970` from byte 4 |
| `mp4` | `video/mp4` | | `66747970` from byte 4 |
| `webm` | `video/webm` | | |
| `mp3` | `audio/mpeg` | `audio/mp3` | |
| `pdf` | `application/pdf` | | `25504446` |
| `csv` | `text/csv` | `application/vnd.ms-excel` | |
| `txt` | `text/plain` | | |
| `zip` | `application/zip` | `application/x-zip-compressed` | |
| `woff2` | `font/woff2` | | |

- A CMS MUST NOT accept `html`, `svg` or `xml`, nor any other format whose scripts a
  browser runs on the address that served the file.
- When the browser sends a type, it MUST be the stored type or one in the third column.
  A missing type is allowed.
- The CMS MUST store the type from this table and never the one that was sent.
- Where the table names first bytes, they MUST match.

### 4.4 Serving

`GET /media/<key>` answers the file to anyone, without sign-in. An unknown key answers
`404`. A CMS MUST send these headers:

| Header | Value |
| --- | --- |
| `Content-Type` | The stored type |
| `X-Content-Type-Options` | `nosniff` |
| `Content-Security-Policy` | `default-src 'none'; sandbox` |
| `Cache-Control` | `public`, with a long `max-age`. One year is RECOMMENDED |
| `Content-Disposition` | `attachment` with the file name, for every type that is not shown in the browser |

- Only images, `video/mp4`, `video/webm` and `audio/mpeg` are shown in the browser. SVG
  does not count as an image here. A file that reached the store in another way is
  still not trusted.
- A CMS MUST NOT send a `Cross-Origin-Resource-Policy` that keeps other sites from
  showing the file.
- A CMS SHOULD answer `Range` requests for one part of the file, as RFC 9110 describes.
  Some browsers do not play video without them.

### 4.5 Private files

OPTIONAL. A CMS MAY hold files that not everyone can see. If it does:

- `/media/<key>` MUST answer `404` for them, exactly as for an unknown key. Otherwise
  the answer tells that the file exists.
- When the CMS cannot find out whether a file is private, it MUST NOT send it. It
  answers `503` with `Cache-Control: no-store`.
- It serves them from another address that checks the user, with
  `Cache-Control: no-store`.

A plugin or site that gets a `404` for a file SHOULD show its place as empty.

### 4.6 Deleting

Deleting a file does not change the pages that use it. A CMS SHOULD show which pages do
before it deletes. Changing or deleting a page MUST NOT delete its files, because older
versions, published copies and other pages can use them too.

## 5. Search and bulk actions

A plugin searches with `POST /pages/search`, see the plugin protocol,
[9.3](plugin-protocol.md#93-post-pagessearch), and links to the search screen as in its
[13.7](plugin-protocol.md#137-host-pages-and-actions). This section says which pages both
of them find. A CMS without the screen MUST still follow 5.1 to 5.3 for plugins.

### 5.1 What is searched

- Search covers drafts of the asked page types. It never covers trash, old versions or
  published copies.
- A page that the user or plugin may not read MUST NOT be in the results, nor in the
  total.
- Encrypted fields have their own rules in the plugin protocol,
  [8.6](plugin-protocol.md#86-searching-labelled-fields).

### 5.2 Matching a term

A term matches a text that contains it.

- `A` to `Z` match in either case. Other letters MAY do so.
- A space stands for any characters, or none. `spring gala` finds "Spring charity gala",
  but `gala spring` does not.
- `%` and `_` MAY match more than themselves.
- A long term MUST work too. Some databases limit the length of a pattern.
- Without a `path`, the term is looked up in the page's name and in the whole lect. A
  CMS MAY also match the names of keys there.
- With a `path`, only the value there counts. A path to a localized field without a
  language covers every language. `[*]` covers every item, also when a path has more than
  one. A number is compared as decimal text.
- The term is compared with the text itself, not with its form in JSON. So a term with a
  quotation mark finds a text with one.
- Tags do not include their child tags.
- A CMS with Chinese content SHOULD let traditional and simplified characters match
  each other.

### 5.3 Combining criteria

One criterion can have a term and tags. The page MUST then match the term and have all
of the tags. Several criteria are combined by the operator:

| Operator | Finds |
| --- | --- |
| `AND` | Pages that match every criterion |
| `OR` | Pages that match at least one |
| `NOT` | Pages that match the first criterion and none of the others |

Pages with the same sort value MUST have a fixed order, so that a page of results
neither repeats nor loses one. When the sort field is empty on a page, that page comes
last in both directions.

### 5.4 Bulk actions

OPTIONAL. A CMS MAY let a user change all pages that a search found. Plugins and sites
notice the result, so:

- The set of pages MUST be fixed at the start. A page that changes in the meantime
  neither joins nor leaves it.
- The user's permission and page access MUST be checked for each page when it is
  changed, not only at the start.
- Each page is changed as if the user had done it alone, with a version, its lifecycle
  events and the rules for publishing. Events MAY be sent together.
- When part of the pages fail, the rest stay changed, and the CMS MUST tell the user how
  many were done and how many were refused.
- Replacing text changes exact matches in names and field values. It MUST NOT change
  keys, pointers, encrypted values or any key that starts with `_`, apart from the
  content inside `_blocks`.

## 6. Interface languages

The language of the admin's interface is separate from the language of the content, see
the core protocol, [section 10](cms-core-protocol.md#10-languages). Plugins get it as
`x-cms-ui-locale`, and their templates translate through it.

### 6.1 Locales

A locale has a code as in the core protocol, a writing direction `ltr` or `rtl`, and
OPTIONALLY another locale to fall back to. A CMS MUST have the texts of `en`, because
plugins rely on them for what they have not translated. An admin MAY switch `en` off as a
choice for users.

### 6.2 Choosing a locale

A CMS takes the first of these that is available:

1. the locale that the user chose;
2. the languages in the browser's `Accept-Language`, in the order given;
3. `en`, or the first available locale when `en` is switched off.

For each candidate it first looks for the same code. Then it takes the first available
locale with the same first part, so `zh-tw` gets `zh-hant` when that is the first of the
Chinese ones.

### 6.3 The catalog

`GET /admin/i18n/catalog/<locale>` answers all texts for one locale as a flat JSON object.
It needs a signed-in user. A CMS builds it in layers, and a later layer replaces texts
of an earlier one:

1. `en`;
2. the locales that this one falls back to, the farthest first;
3. the locale itself.

Within each locale the order is: texts of plugins, texts of the CMS, changes made by an
admin. So a plugin cannot change a text of the CMS.

- A translation file can be nested. `{ "common": { "save": "Save" } }` gives the key
  `common.save`. Values that are not text are left out.
- A locale that is unknown or switched off gets the catalog of `en`. When `en` is switched
  off too, or the code cannot be a locale, the answer is `404`.
- Texts are plain text. An admin's change MUST NOT contain `<`, `>`, `{{` or `{%`.
- A key without a text shows the fallback that the template gives.

## 7. Credits

A CMS can charge its users for actions of plugins. The manifest entries and API routes
are in the plugin protocol, [10.6](plugin-protocol.md#106-credits). This section says who
pays, how much and when.

### 7.1 Wallets

A wallet holds a whole number of credits in one currency. There are three kinds:

| Wallet | Belongs to |
| --- | --- |
| User | One user |
| Shared | Everyone on this CMS |
| Plugin | One plugin, which fills it with `POST /credits/plugin-grant` |

- A balance MUST NOT go below zero, also when two charges arrive together.
- Every change MUST be recorded in a ledger in the same transaction, with the amount,
  the new balance, the action, the user, the plugin and the time. Ledger entries MUST NOT
  be changed or removed.
- A CMS MUST have the currency `credit`. It SHOULD have `diamond`, which existing plugins
  use for actions that cost their operator real money, such as text messages. Without
  it those actions are free.
- Nothing converts one currency into another.

### 7.2 Prices

The price of an action is what an admin entered for it. When nothing was entered it is
the `default` in the manifest, or 0. An entered 0 means free. A new price counts from the
next charge.

### 7.3 Who pays

For one charge the CMS tries these wallets of the same currency, in this order:

1. the wallet of the plugin that declares the price;
2. the wallet of the user;
3. the shared wallet.

- The first wallet that holds the full amount pays all of it. A charge is never split.
- With `plugin_only`, only the first wallet counts.
- A plugin's wallet MUST NOT pay for a price that another plugin declares.
- An unknown user MUST be refused before the shared wallet is tried.
- `source` in the answer names the wallet: `plugin`, `user` or `shared`.

### 7.4 Creating a page

A `page_create` price applies to every way of creating or copying a page, the CMS's own
editor included. Restoring from trash and importing a submission are free.

- When several plugins price the same page type, all prices are due. Each plugin's wallet
  is tried for its own part. What is left is added up by currency and charged as in 7.3.
- Either every part is paid or none is, and without payment no page is created.
- A request for several pages is paid for as a whole.

### 7.5 Refunds

When a charge was made and the work then failed for certain, the CMS MUST put the credits
back into the wallet that paid. When it cannot tell whether the work was done, it
MUST NOT refund by itself, but report it to an admin.

### 7.6 Recurring costs

A plugin reports how much a user has in use, and the CMS charges once a month. The
charge is `ceil(units / per) * price`.

| | `advance` | `arrears` |
| --- | --- | --- |
| Pays for | The coming month | The month that ended |
| Units | The latest report | The highest report since the last charge |
| First charge | At once | One month after the first report |

- The next charge is one month after the last due date, at the same time of day in UTC.
  When that month has no such day, it is the last day of the month.
- When charges were missed, for example because the CMS was off, only one is made. The next
  is then one month from now.
- When the plugin changes from `advance` to `arrears`, the first due date charges
  nothing, because that month is paid. From `arrears` to `advance`, it charges the old month
  and the coming one together.
- When no wallet holds the amount, the status becomes `past_due` and the CMS tries again
  every day. What the user may still do meanwhile is up to the plugin.
- After a report of 0, the next due date settles what is owed and the status becomes
  `canceled`. A later report above 0 starts again as new.
- When the plugin does not answer, the CMS waits and charges nothing. When its manifest no
  longer has the price, the status becomes `canceled`.

### 7.7 Removing a plugin

The credits in a plugin's own wallet are lost when the plugin is removed. This MUST be
recorded in the ledger. Entries and balances of users stay.

## 8. Background work

A CMS MAY answer the user first and do long work later.

### 8.1 Rules for all work

- The work MUST be stored before the user is told that it will be done.
- When it starts, the CMS MUST check again that the user is still enabled and still has
  the permission. When it does not, it stops and changes nothing more.
- Two workers MUST NOT do the same work.

### 8.2 Actions of plugins

A CMS can hold back a `POST` to `/admin/plugins/<id>/*`, answer the user with a redirect
to a page of that plugin, and send the request to the plugin later.

Version 1 has no field with which a plugin can ask for this. The user does not see what
the plugin answers, so a CMS MUST do this only for actions that it knows. A plugin that
wants to do long work later SHOULD use a queue of its own.

The later request has the same method, path, query, `Content-Type` and body, and:

- `x-cms-background-job: 1`;
- `x-cms-operation-id`, which stays the same if the request is sent again;
- an `x-cms-user` made at that moment, with the user's present permissions and a new
  acting token. The CMS MUST NOT store a token with the work.

A status from 200 to 399 means done. After any other answer, or none, the CMS cannot know
what the plugin did. It MUST NOT send the request again under another id, and SHOULD
tell an admin.

## 9. Settings file

An admin can take the settings of one CMS to another in a JSON file. The file never
holds pages, users, files or secrets.

### 9.1 Format

```json
{
  "format": "0xcms-config",
  "version": 1,
  "exportedAt": "2026-04-01T09:00:00.000Z",
  "source": "https://cms.example.com",
  "sections": {
    "taxonomies": [{ "slug": "topic", "name": "Topics" }],
    "tags": [{ "slug": "news", "name": "News", "weight": 2, "taxonomy": "topic", "parent": null, "lect": {} }]
  }
}
```

- `format` and `version` MUST be exactly these. `sections` MUST be an object of arrays. A
  CMS MUST refuse any other file as a whole.
- `exportedAt` and `source` are for people. A CMS MUST NOT decide anything from them.
- `classification` is OPTIONAL: `none`, `PII`, `CONFIDENTIAL`, `SPI` or `PHI`, for how
  sensitive the file is.
- A file has at most 2,000,000 bytes. A larger export is split into several files. Each is
  complete and has the same `exportedAt`, and they are imported in order.

### 9.2 Sections

| Section | Item | Found by |
| --- | --- | --- |
| `plugins` | `url`, `label`, `enabled`, `sortOrder`, `config` | `url` |
| `taxonomies` | `slug`, `name` | `slug` |
| `tags` | `slug`, `name`, `weight`, `taxonomy`, `parent`, `lect` | `slug` |
| `block_types` | `slug`, `name`, `blueprint`, `weight` | `slug` |
| `page_types` | As block types, with `blockLists` and `taxonomyLists` | `slug` |
| `page_type_extensions` | `slug`, `blocks`, `taxonomies` | `slug` |
| `locales` | `kind: "locale"` with `code`, `label`, `content_enabled`, `ui_enabled`, `direction`, `fallback_code`, `weight` | `code` |
| `locales`, last item | `kind: "default"` with `code`, the default content language | |
| `translations` | `locale`, `key`, `value`, for texts an admin changed | `locale` and `key` |
| `roles` | `name`, `builtin`, `label`, `permissions` | `name` |
| `system_settings` | `key`, `value`, both text | `key` |

- `taxonomy` and `parent` of a tag, and the lists of a page type, are slugs. Ids MUST NOT
  be in the file, because they differ between CMSs.
- `page_type_extensions` are the additions of the core protocol,
  [8.1](cms-core-protocol.md#81-sources), to types from another source.
- The keys in `system_settings` belong to the CMS that wrote the file. Another CMS
  uses those that it knows.
- `config` of a plugin MUST contain only the keys that its manifest lists in
  `portableConfigFields`.

### 9.3 Export

- The export MUST NOT contain secrets, tokens or keys. It MUST NOT say that a plugin is
  trusted or approved.
- The role `admin` is left out.
- The user needs the permission for each section, such as `tag:write` for tags. Personal
  data in the lect of a tag is masked for a user who may not see it.

### 9.4 Import

An import adds and changes. It MUST NOT delete anything that is not in the file.

- The sections are imported in the order of the table in 9.2, whatever their order in
  the file. Within a section, a parent or a fallback comes before what depends on it.
- An item goes through the same checks as one that a user enters by hand, with the
  permissions of the user who imports it.
- A CMS MUST skip an unknown section or an invalid item, tell the user, and go on with the
  rest.
- Importing the same file again MUST change nothing.
- A new plugin gets a new secret and no approvals. An admin has to connect and approve it.
  For a plugin that is already there, the secret, the trust level and the approvals stay as
  they are.
- A role never gets a permission that this CMS does not know. The user MUST be told
  about permissions that were left out. `admin` MUST NOT change.
- A CMS SHOULD show what will change before it imports.

## 10. Audit log

An audit log tells who did what and when. A plugin adds entries and reads those of a page
as in the plugin protocol, [10.7](plugin-protocol.md#107-audit-and-holds).

### 10.1 Events

| Field | Meaning |
| --- | --- |
| `seq` | Number that only grows. It gives the order, as several events can have the same time |
| `event_id` | A UUID that stays the same in every copy |
| `occurred_at` | ISO 8601 in UTC with milliseconds |
| `event_class` | `auth`, `read`, `mutation`, `export` or `admin` |
| `data_class` | `none`, `pii`, `confidential`, `spi` or `phi`, in that order: the most sensitive data that was involved |
| `retention_class` | Name of the rule that says how long to keep it |
| `action` | Such as `page.update`: the kind of thing, a dot, what was done |
| `outcome` | `success`, `denied` or `error` |
| `actor_user_id`, `actor_roles` | The user, and the roles at that moment. Null when nobody was signed in |
| `acting_via` | The plugin that did it, on its own or for the user |
| `session_sid`, `request_id`, `source_ip`, `user_agent` | Where the request came from |
| `target_type`, `target_id` | What it was done to |
| `target_ids`, `target_count` | For several targets, a JSON list as text, which MAY be shortened, and the full number |
| `container_key` | The page type, plugin or table that the data belongs to |
| `query_fingerprint` | A hash of what was searched for |
| `detail` | A small JSON object as text |

- A change SHOULD be stored in the same transaction as its event, so that neither exists
  without the other. For a change of roles or permissions it MUST be. For credits, the
  ledger is the record (7.1).
- An event MUST NOT hold content, search terms, passwords or tokens. A user appears only
  by `id`.
- No one can change or delete an event through the CMS, admins included. Old events
  leave only by the rule in `retention_class`.
- Reading the log needs `audit:read`, and is itself an event.

### 10.2 Archive

OPTIONAL. Old events can move to files, in a form that shows later changes. One file is a
*segment*:

- It has one event per line as JSON, with all fields of 10.1 in that order. A field
  without a value is `null`. Each line ends with a line feed. The file is compressed with
  gzip.
- Its name is `audit/dt=<date>/seg-<first>-<last>.ndjson.gz`. The date is that of the first
  event. The numbers are the first and last `seq`, with zeros in front up to 12 digits.
- `segment_hash` is the SHA-256 of the uncompressed bytes, in lower-case hex.
- `rolling_hash` is the SHA-256 of the previous segment's `rolling_hash` and this
  `segment_hash`, as one text. The first segment has no previous one, so there it is the
  hash of `segment_hash` alone.

The CMS keeps `first_seq`, `last_seq`, `event_count` and both hashes for each segment.

- A segment MUST NOT be written over. Events MUST NOT be deleted before the segment was
  read back and its hash matched.
- A copy of the hashes SHOULD be kept in another system. Whoever can change both the files
  and the hashes can otherwise change the log without a trace.
- To check an archive, compute the hashes from the stored bytes. Do not write the JSON
  again, because another program can write the same event differently.

## 11. Versioning and extension

This is version 1.

- New optional fields, file types, sections and error codes MAY be added within a version.
  A program MUST ignore what it does not know.
- A new field in an audit event goes at the end of the line. Older segments stay as they
  are.
- Removing or changing the meaning of anything here requires a new version.

## 12. Security considerations

- **Uploads.** An uploaded file is served from the same origin as the admin. The list
  of types, the check of the first bytes and the headers in 4.4 each stop a different
  attack, so a CMS needs all three.
- **Public files.** Anyone who has the address of a file can open it. A CMS SHOULD say so
  where editors upload. Making a file private or deleting it does not reach the copies
  that others already hold.
- **Search.** A total can give away what a user may not see. The access check belongs in
  the search itself, not after it.
- **Credits.** The user who pays has to be proven, see the plugin protocol,
  [4.6](plugin-protocol.md#46-acting-for-a-user). A plugin cannot be trusted to name one.
- **Background work.** Time passes between the click and the work. Rights that were taken
  away in between MUST count.
- **Settings file.** It comes from outside, even when a colleague sends it. It can contain
  roles with strong permissions and the address of a plugin, so the user has to see these
  before the import.
- **Audit log.** It shows who works with whose data. It needs the same care as the data.

## Appendix A: test vectors

These are part of the protocol.

Accepted files (4.3), for a CMS that has the ending on its list. `bytes` are the first
bytes in hex, and `result` is the stored type or the error:

```json
[
  { "case": "An image", "name": "Cover.JPG", "type": "image/jpeg", "bytes": "ffd8ffe000104a46", "result": "image/jpeg" },
  { "case": "The browser sends no type", "name": "logo.png", "type": "", "bytes": "89504e470d0a1a0a", "result": "image/png" },
  { "case": "A type with a parameter", "name": "notes.txt", "type": "text/plain; charset=utf-8", "bytes": "48656c6c6f", "result": "text/plain" },
  { "case": "Another name for the same type", "name": "guests.csv", "type": "application/vnd.ms-excel", "bytes": "6e616d65", "result": "text/csv" },
  { "case": "WebP has two marks", "name": "a.webp", "type": "image/webp", "bytes": "524946462400000057454250", "result": "image/webp" },
  { "case": "Another RIFF file is not WebP", "name": "a.webp", "type": "image/webp", "bytes": "524946462400000057415645", "result": "file_content_mismatch" },
  { "case": "A page renamed to an image", "name": "a.png", "type": "image/png", "bytes": "3c68746d6c3e", "result": "file_content_mismatch" },
  { "case": "The type does not fit the ending", "name": "a.png", "type": "text/html", "bytes": "89504e470d0a1a0a", "result": "content_type_mismatch" },
  { "case": "HTML", "name": "a.html", "type": "text/html", "bytes": "3c68746d6c3e", "result": "file_type_not_allowed" },
  { "case": "SVG", "name": "a.svg", "type": "image/svg+xml", "bytes": "3c7376673e", "result": "file_type_not_allowed" },
  { "case": "Only the last ending counts", "name": "a.png.html", "type": "image/png", "bytes": "89504e470d0a1a0a", "result": "file_type_not_allowed" },
  { "case": "No ending", "name": "README", "type": "text/plain", "bytes": "48656c6c6f", "result": "file_type_not_allowed" }
]
```

Serving (4.4). `attachment` says whether the browser has to download the file:

```json
[
  { "type": "image/jpeg", "attachment": false },
  { "type": "image/svg+xml", "attachment": true },
  { "type": "video/mp4", "attachment": false },
  { "type": "application/pdf", "attachment": true },
  { "type": "text/html", "attachment": true }
]
```

Search (section 5). Each query runs over all pages. `result` lists the slugs in any order:

```json
{
  "pages": [
    {
      "slug": "spring-gala", "name": "Spring Gala", "page_type": "event", "tags": [4, 9],
      "lect": {
        "_type": "event", "_pointers": { "venue": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11" }, "date": "2026-05-01",
        "title": { "en": "Spring charity gala", "fr": "Bal de printemps" },
        "speakers": [{ "_weight": 0, "name": { "en": "Ada Lovelace" } }, { "_weight": 1, "name": { "en": "Grace Hopper" } }],
        "days": [
          { "_weight": 0, "talks": [{ "_weight": 0, "title": { "en": "Opening" } }] },
          { "_weight": 1, "talks": [{ "_weight": 0, "title": { "en": "Panel" } }, { "_weight": 1, "title": { "en": "Closing remarks" } }] }
        ]
      }
    },
    {
      "slug": "autumn-fair", "name": "Autumn Fair", "page_type": "event", "tags": [4],
      "lect": { "_type": "event", "seats": 120, "title": { "en": "Autumn fair" }, "motto": { "en": "Say \"yes\" to C:\\fun" } }
    },
    {
      "slug": "members", "name": "Members gala", "page_type": "news", "tags": [],
      "lect": { "_type": "news", "title": { "en": "For members" } }
    }
  ],
  "queries": [
    { "case": "Without a path, the name and the lect", "operator": "AND", "criteria": [{ "term": "GALA" }], "result": ["spring-gala", "members"] },
    { "case": "With a path, only that value", "operator": "AND", "criteria": [{ "term": "gala", "path": "title.en" }], "result": ["spring-gala"] },
    { "case": "A space stands for any characters", "operator": "AND", "criteria": [{ "term": "spring gala", "path": "title.en" }], "result": ["spring-gala"] },
    { "case": "The order of the words counts", "operator": "AND", "criteria": [{ "term": "gala spring", "path": "title.en" }], "result": [] },
    { "case": "A path without a language", "operator": "AND", "criteria": [{ "term": "printemps", "path": "title" }], "result": ["spring-gala"] },
    { "case": "Any item", "operator": "AND", "criteria": [{ "term": "hopper", "path": "speakers[*].name.en" }], "result": ["spring-gala"] },
    { "case": "Any item of any item", "operator": "AND", "criteria": [{ "term": "closing", "path": "days[*].talks[*].title.en" }], "result": ["spring-gala"] },
    { "case": "Quotation marks without a path", "operator": "AND", "criteria": [{ "term": "\"yes\"" }], "result": ["autumn-fair"] },
    { "case": "Quotation marks, a path without a language", "operator": "AND", "criteria": [{ "term": "\"yes\"", "path": "motto" }], "result": ["autumn-fair"] },
    { "case": "A backslash with the full path", "operator": "AND", "criteria": [{ "term": "c:\\fun", "path": "motto.en" }], "result": ["autumn-fair"] },
    { "case": "Not the form in JSON", "operator": "AND", "criteria": [{ "term": "\"en\"" }], "result": [] },
    { "case": "A long term", "operator": "AND", "criteria": [{ "term": "ada lovelace grace hopper opening panel closing remarks" }], "result": ["spring-gala"] },
    { "case": "A pointer", "operator": "AND", "criteria": [{ "term": "5b1f0c52-3a5e-4c1e-9d55-6f2f6d0c7a11", "path": "_pointers.venue" }], "result": ["spring-gala"] },
    { "case": "A number", "operator": "AND", "criteria": [{ "term": "120", "path": "seats" }], "result": ["autumn-fair"] },
    { "case": "All tags of one criterion", "operator": "AND", "criteria": [{ "tags": [4, 9] }], "result": ["spring-gala"] },
    { "case": "A term and a tag in one criterion", "operator": "OR", "criteria": [{ "term": "gala", "tags": [4] }], "result": ["spring-gala"] },
    { "case": "OR", "operator": "OR", "criteria": [{ "term": "autumn" }, { "term": "members" }], "result": ["autumn-fair", "members"] },
    { "case": "NOT", "operator": "NOT", "criteria": [{ "term": "gala" }, { "tags": [9] }, { "term": "autumn" }], "result": ["members"] },
    { "case": "No criteria", "operator": "AND", "criteria": [], "result": ["spring-gala", "autumn-fair", "members"] }
  ]
}
```

Choosing a locale (6.2). The available locales are `en`, `zh-hant` and `zh-hans`, in that
order:

```json
[
  { "case": "The user's choice wins", "chosen": "zh-hans", "accept_language": "en", "result": "zh-hans" },
  { "case": "The browser's language", "chosen": null, "accept_language": "zh-Hans", "result": "zh-hans" },
  { "case": "The same first part", "chosen": null, "accept_language": "fr-FR,zh-TW;q=0.8", "result": "zh-hant" },
  { "case": "A choice that is gone", "chosen": "fr", "accept_language": "en-GB", "result": "en" },
  { "case": "Nothing fits", "chosen": null, "accept_language": "fr", "result": "en" }
]
```

Building a catalog (6.3). `fr-ca` falls back to `fr`, which has no fallback of its own:

```json
{
  "locale": "fr-ca",
  "plugin_files": {
    "en": { "common": { "save": "Plugin save" }, "sample": { "title": "Guests", "hint": "Pick one" } },
    "fr": { "sample": { "title": "Invités" } }
  },
  "cms_files": {
    "en": { "common": { "save": "Save", "cancel": "Cancel", "close": "Close", "count": 3 } },
    "fr": { "common": { "save": "Enregistrer", "cancel": "Annuler" } }
  },
  "changes": { "fr": { "common.cancel": "Retour" }, "fr-ca": { "sample.hint": "Choisissez" } },
  "catalog": {
    "common.save": "Enregistrer", "common.cancel": "Retour", "common.close": "Close",
    "sample.title": "Invités", "sample.hint": "Choisissez"
  }
}
```

Who pays (7.3). `wallets` are the balances before. `after` are those of the wallet that paid:

```json
[
  { "case": "The plugin's wallet first", "amount": 50, "wallets": { "plugin": 60, "user": 100, "shared": 100 }, "source": "plugin", "after": 10 },
  { "case": "Never split", "amount": 50, "wallets": { "plugin": 49, "user": 100, "shared": 100 }, "source": "user", "after": 50 },
  { "case": "The shared wallet last", "amount": 50, "wallets": { "plugin": 0, "user": 49, "shared": 50 }, "source": "shared", "after": 0 },
  { "case": "No wallet holds enough", "amount": 50, "wallets": { "plugin": 20, "user": 20, "shared": 20 }, "error": "insufficient_credits" },
  { "case": "plugin_only", "amount": 50, "plugin_only": true, "wallets": { "plugin": 49, "user": 100, "shared": 100 }, "error": "insufficient_credits" }
]
```

Recurring costs (7.6). `before` is the subscription on a due date, `now` the time of the
charge, both in UTC. `last_billing` is the billing of the last charge:

```json
[
  {
    "case": "In advance, on the 31st", "price": 50, "per": 5000, "billing": "advance", "balance": 1000, "now": "2026-01-31 10:02:00",
    "before": { "quantity": 5001, "peak_quantity": 5001, "next_charge_at": "2026-01-31 10:00:00", "last_billing": null },
    "charged": 100, "after": { "status": "active", "peak_quantity": 5001, "next_charge_at": "2026-02-28 10:00:00" }
  },
  {
    "case": "In arrears, on the highest report", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 200, "peak_quantity": 2500, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 30, "after": { "status": "active", "peak_quantity": 200, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Missed months are charged once", "price": 10, "per": 1000, "billing": "advance", "balance": 1000, "now": "2026-06-10 08:00:00",
    "before": { "quantity": 1000, "peak_quantity": 1000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 10, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-07-10 08:00:00" }
  },
  {
    "case": "From advance to arrears", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 1000, "peak_quantity": 3000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 0, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "From arrears to advance", "price": 10, "per": 1000, "billing": "advance", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 1000, "peak_quantity": 3000, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 40, "after": { "status": "active", "peak_quantity": 1000, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Nothing left in use", "price": 10, "per": 1000, "billing": "arrears", "balance": 1000, "now": "2026-03-01 00:00:00",
    "before": { "quantity": 0, "peak_quantity": 1500, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "arrears" },
    "charged": 20, "after": { "status": "canceled", "peak_quantity": 0, "next_charge_at": "2026-04-01 00:00:00" }
  },
  {
    "case": "Not enough credits", "price": 50, "per": 5000, "billing": "advance", "balance": 10, "now": "2026-03-01 09:00:00",
    "before": { "quantity": 100, "peak_quantity": 100, "next_charge_at": "2026-03-01 00:00:00", "last_billing": "advance" },
    "charged": 0, "after": { "status": "past_due", "peak_quantity": 100, "next_charge_at": "2026-03-02 09:00:00" }
  }
]
```

Reading a settings file (9.1):

```json
[
  { "case": "Only what is required", "file": { "format": "0xcms-config", "version": 1, "sections": {} }, "accepted": true },
  { "case": "Unknown keys and sections", "file": { "format": "0xcms-config", "version": 1, "extra": 1, "sections": { "weather": [] } }, "accepted": true },
  { "case": "Another version", "file": { "format": "0xcms-config", "version": 2, "sections": {} }, "accepted": false },
  { "case": "Another format", "file": { "format": "other", "version": 1, "sections": {} }, "accepted": false },
  { "case": "A section that is not a list", "file": { "format": "0xcms-config", "version": 1, "sections": { "tags": {} } }, "accepted": false },
  { "case": "No sections", "file": { "format": "0xcms-config", "version": 1 }, "accepted": false }
]
```

Importing settings (9.4). A CMS that had none of these items exports the same sections
after the import:

```json
{
  "format": "0xcms-config",
  "version": 1,
  "sections": {
    "page_types": [{ "slug": "story", "name": "Story", "blueprint": ["title", { "links": ["@url", "label"] }], "weight": 7, "blockLists": ["quote"], "taxonomyLists": ["topic"] }],
    "block_types": [{ "slug": "quote", "name": "Quote", "blueprint": ["text"], "weight": 3 }],
    "tags": [
      { "slug": "news", "name": "News", "weight": 2, "taxonomy": "topic", "parent": null, "lect": { "name": { "fr": "Nouvelles" } } },
      { "slug": "local-news", "name": "Local", "weight": 4, "taxonomy": "topic", "parent": "news", "lect": {} }
    ],
    "taxonomies": [{ "slug": "topic", "name": "Topics" }],
    "translations": [{ "locale": "en", "key": "common.save", "value": "Store" }]
  }
}
```

Archive (10.2). Fields that are not listed are null. Each entry is one segment with one event:

```json
[
  {
    "event": {
      "seq": 1, "event_id": "0b0f4b1e-7f0c-4d57-9a53-0a8c6a1b2c3d", "occurred_at": "2026-05-01T09:00:00.000Z", "event_class": "mutation",
      "data_class": "none", "retention_class": "content_mutation", "action": "page.update", "outcome": "success",
      "actor_user_id": "7", "actor_roles": "editor", "target_type": "page", "target_id": "1201"
    },
    "name": "audit/dt=2026-05-01/seg-000000000001-000000000001.ndjson.gz",
    "segment_hash": "1a564336ddab49d63311e472383ec4b63bffec02b859302baa06ab8eb786bbbd",
    "rolling_hash": "fb93e340fe83ed4460d18bd4e0e54b3f908269159b140ae4f4f8f098c84434dc"
  },
  {
    "event": {
      "seq": 2, "event_id": "3f0a6a52-0d5e-4b5e-8f0a-2f1d3c4b5a69", "occurred_at": "2026-05-01T09:00:05.120Z", "event_class": "export",
      "data_class": "pii", "retention_class": "pii_access", "action": "page.export", "outcome": "success",
      "actor_user_id": "7", "actor_roles": "editor", "acting_via": "events", "target_type": "page",
      "target_ids": "[\"1201\",\"1202\"]", "target_count": 2, "container_key": "guest", "detail": "{\"format\":\"csv\"}"
    },
    "name": "audit/dt=2026-05-01/seg-000000000002-000000000002.ndjson.gz",
    "segment_hash": "ac2cc2c473de782e334178dca4b7dd9a9ec75daa747e4382e271c93ea80f9509",
    "rolling_hash": "4a02f0e5410d2b2a5121a9bbaf657d3704dfdc650c2830c895aa410e1d057587"
  }
]
```

## Appendix B: implementation checklists

**Media**

- [ ] Gives every upload a new key (4.1)
- [ ] Checks the ending, the sent type and the first bytes (4.3)
- [ ] Sends all headers, and lets other sites show the files (4.4)
- [ ] Answers a private file like one that does not exist (4.5)

**Search and bulk actions**

- [ ] Leaves out pages the user may not read, also in the total (5.1)
- [ ] Gives the results in the test vectors (5.2, 5.3)
- [ ] Checks rights for each page of a bulk action (5.4)

**Interface languages**

- [ ] Always has the texts of `en` (6.1)
- [ ] Puts plugin texts below its own (6.3)

**Credits**

- [ ] Stores a balance and its ledger entry together (7.1)
- [ ] Tries the plugin, the user and the shared wallet in that order, without splitting (7.3)
- [ ] Creates no page without full payment (7.4)
- [ ] Refunds the wallet that paid (7.5)
- [ ] Charges recurring costs as in the test vectors (7.6)

**Background work**

- [ ] Stores the work before it answers (8.1)
- [ ] Checks the user again when the work starts (8.1)
- [ ] Keeps the operation id, and stores no token (8.2)

**Settings file**

- [ ] Exports no secrets, ids, trust or approvals (9.2, 9.3)
- [ ] Imports in the fixed order and deletes nothing (9.4)
- [ ] Reports what it skipped (9.4)

**Audit log**

- [ ] Stores a change of roles or permissions and its event together (10.1)
- [ ] Keeps content and personal data out of events (10.1)
- [ ] Deletes events only after their segment was read back (10.2)

## Appendix C: reference CMS notes

*Informative.* These describe Worker CMS and are not requirements.

- Each feature is a folder in `src/features`, switched on in `cms.features.json`. The
  settings file is in `src/core/config-transfer`. The test vectors run against it in
  `test/cms-features-protocol.test.ts`.
- An upload can have 10 files of 25 MiB each. `MAX_UPLOAD_MB` changes the size.
- It also serves small WebP versions of images at `/media-preview/<key>` for its own
  screens. Private files are at `/admin/media/<key>` and need `media:regulated`.
- It charges recurring costs every 5 minutes, up to 25 at a time. When a plugin does not
  answer, it tries again after an hour.
- It runs bulk actions in steps of 100 pages. Of the plugin actions, it holds back only the
  copying and deleting of an event in the `events` plugin.
- An import makes at most 25 changes per step and repeats until none are left.
  `MAX_IMPORT_CHANGES` changes the number.
- It archives audit events in Cloudflare R2, up to 1000 per segment.
