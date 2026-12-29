# CMS Plugin Protocol

> **Moved.** This protocol is now maintained in
> [worker-cms-protocol](https://github.com/LionRockJS/worker-cms-protocol/blob/main/en/plugin-protocol.md) ([read it online](https://lionrockjs.github.io/worker-cms-protocol/en/plugin-protocol.html)).
> Make changes there. This copy stays for this repository's tests and tools.

**Version:** 1 (draft)

> This historical guide describes a host in migration. See [migration status](protocol-migration.md)
> for differences from draft revision 1, including authentication and delivery guarantees.
**Status:** Draft for publication
**Reference host:** Worker CMS (this repository)
**Reference plugin SDK:** `@lionrockjs/worker-cms-plugin`

This document specifies how a content management system (the *host*) and an
independently deployed extension (a *plugin*) discover, authenticate and call
each other over HTTPS. It is written so that a developer can build either side
without reading the reference implementation: a new CMS that runs existing
plugins, or a new plugin that runs on any conforming CMS. The content model that both
sides share is in the companion document,
[CMS Core Protocol](cms-core-protocol.md). Media, search, credits and other optional
features are in the [CMS Features Protocol](cms-features-protocol.md).

## Contents

1. [Conventions](#1-conventions)
2. [Architecture](#2-architecture)
3. [Conformance](#3-conformance)
4. [Transport and authentication](#4-transport-and-authentication)
5. [Manifest](#5-manifest)
6. [Registration, identity and approval](#6-registration-identity-and-approval)
7. [Tenant enrollment](#7-tenant-enrollment)
8. [Content model](#8-content-model)
9. [Host API: core](#9-host-api-core)
10. [Host API: optional modules](#10-host-api-optional-modules)
11. [Lifecycle hooks](#11-lifecycle-hooks)
12. [Publish targets](#12-publish-targets)
13. [Admin UI](#13-admin-ui)
14. [Editor, create and read views](#14-editor-create-and-read-views)
15. [Errors, limits and retries](#15-errors-limits-and-retries)
16. [Versioning and extension](#16-versioning-and-extension)
17. [Security considerations](#17-security-considerations)
18. [Appendix A: minimal plugin](#appendix-a-minimal-plugin)
19. [Appendix B: implementation checklists](#appendix-b-implementation-checklists)
20. [Appendix C: reference host notes](#appendix-c-reference-host-notes)

---

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT, MAY and OPTIONAL are
to be interpreted as described in RFC 2119 and RFC 8174 when, and only when,
they appear in capitals.

- JSON bodies are UTF-8 and sent with `content-type: application/json`.
- Regular expressions use ECMAScript syntax.
- Header names are case-insensitive and shown in lower case.
- `KiB` and `MiB` are powers of 1024.
- A trailing `?` on a field in a shape marks it optional.
- Timestamps in responses are opaque strings that sort chronologically within
  one host. Consumers SHOULD NOT assume one exact format.

| Term | Meaning |
| --- | --- |
| Host | The CMS. Owns content, users, permissions and approvals. |
| Plugin | A standalone HTTPS service that extends the host. |
| Tenant | One host as seen by a plugin that serves several. |
| Tenant id | The host's canonical origin, such as `https://cms.example.com`. |
| Pairwise secret | The shared secret for exactly one (host, plugin) pair. |
| Page | The unit of content. Every page has a *page type*. |
| Lect | A page's structured content, a JSON object, see 8.2. |
| Blueprint | The field declaration for a page type. |
| Owned type | A page type declared in the plugin's own blueprint. |
| Delegated type | A page type owned elsewhere that a plugin asks to read or write. |
| Admin | A person who may manage plugins on the host. |

## 2. Architecture

```
              GET  /__plugin/manifest            (public)
              POST /__plugin/hooks/*             (secret)
  +--------+  POST /__plugin/publish/*           (secret)   +----------+
  |        |  ANY  /__plugin/admin/*             (secret)   |          |
  |  HOST  | ------------------------------------------->   |  PLUGIN  |
  |        |                                                |          |
  |        | <-------------------------------------------   |          |
  +--------+  ANY  /__cms/*                      (secret)   +----------+
```

- The host calls the plugin under the reserved path prefix `/__plugin`.
- The plugin calls the host under the reserved path prefix `/__cms`.
- Static plugin assets are served from the plugin's `/assets/`.
- Browsers talk only to the host. The host proxies plugin pages, so a plugin
  never receives the host's cookies.

A plugin's manifest is a **request** for access. The host's admin decides what
is granted. Declaring something never grants it.

## 3. Conformance

An implementation conforms to **Core** and to any set of the optional modules.

| Module | Host provides | Plugin provides | Section |
| --- | --- | --- | --- |
| **Core** | Registration, approvals, authentication, page and tag API | Manifest, secret checks | 4, 5, 6, 8, 9, 15 |
| Enrollment | Ticket issue and claim endpoint | Enroll and revoke endpoints | 7 |
| Hooks | Event delivery | Hook endpoints | 11 |
| Publishing | Publish fan-out, publish API | Publish endpoints | 12, 10.1 |
| Admin UI | Admin proxy, navigation, sanitizing, shared pages and assets | Admin routes and templates | 13 |
| Editor views | Delegated edit, create and read views | View endpoints | 14 |
| State | Key-value API | none | 10.2 |
| Sequences | Counter API | none | 10.3 |
| Files | File API | none | 10.4 |
| Limits | Quota enforcement and API | none | 10.5 |
| Credits | Pricing, charging and API | none | 10.6 |
| Audit and holds | Audit and retention API | none | 10.7 |

Rules:

- A host that omits an optional module MUST answer that module's routes with
  `404`. It MUST still accept a manifest that declares the module's fields and
  ignore them.
- A plugin MUST treat `404` on an optional module's collection route as "not
  supported" and either degrade or report the missing module clearly.
- A plugin MUST declare only the features it implements.
- A host states its modules at `GET /__cms/protocol`, see 16.2.

## 4. Transport and authentication

### 4.1 URLs

- All calls MUST use HTTPS. A host MAY allow `http://localhost` for development.
- The plugin's base URL is registered by an admin. A host MUST reject URLs that
  resolve to loopback, private, link-local or otherwise internal addresses,
  except where its operator has explicitly allowed one. It SHOULD check at
  registration and again on every call.
- The host MUST NOT follow redirects on calls to a plugin, and the plugin MUST NOT
  follow redirects on calls to the host. Both carry the pairwise secret, and a
  redirect would hand it to another origin.
- The host SHOULD time out plugin calls. 15 seconds is RECOMMENDED.
- The plugin MUST call the host at its canonical origin. A host MAY answer a
  request on any other origin with `308` (GET, HEAD) or `404` (all other
  methods).

### 4.2 The pairwise secret

Each (host, plugin) pair has its own secret. It authenticates both directions
in the `x-plugin-secret` header.

- The secret MUST be at least 32 characters from a cryptographically secure
  source.
- Both sides MUST compare it in constant time and MUST do so before parsing any
  other trusted header or performing any work.
- Neither side may log it, place it in a URL, or return it in a response, with
  the single exception of the enrollment claim (section 7).
- A secret MUST NOT be reused for signing public links or tokens. Use a separate
  key for those.

### 4.3 Host to plugin requests

| Header | Sent on | Value |
| --- | --- | --- |
| `x-plugin-secret` | Every authenticated call | The pairwise secret |
| `x-cms-tenant` | Every authenticated call | Tenant id. Omitted only when the host has no canonical origin configured |
| `x-cms-user` | Admin and view calls | JSON, see 4.4 |
| `x-cms-ui-locale` | Admin calls | Locale code of the admin interface |
| `x-cms-operation-id` | Hooks, publish calls and replayed work | Idempotency key. The same operation keeps its id on retry |
| `x-cms-background-job` | Replayed admin work | `1` when no person is waiting for the response |

The plugin MUST resolve the tenant and the secret from the **same** stored
record: look up `x-cms-tenant`, then compare the presented secret with that
record's secret. It MUST take the host's URL from that record and MUST NOT
accept a host URL from request input.

If `x-cms-tenant` is absent, a plugin MAY accept the call only while it has
exactly one tenant configured.

A failed check MUST answer `403`. A plugin with no tenant configured SHOULD
answer `500`.

These plugin routes are public and MUST NOT require the secret:

- `GET /__plugin/manifest`
- `GET /__plugin/views/*`
- `GET /assets/*`
- `POST /__plugin/tenants/enroll` (authenticated by its ticket)

Every other `/__plugin/*` route MUST require it.

### 4.4 The `x-cms-user` object

```json
{
  "id": 42,
  "email": "***",
  "name": "***",
  "role": "editor,moderator",
  "permissions": ["events:edit"],
  "pii_reveal": false,
  "acting_token": "opaque-string"
}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable user id, a number or string. Use this for identity |
| `email`, `name` | Display values. A host MAY mask them as `***`, so a plugin MUST NOT rely on them. A plugin that needs the email asks for it, see 8.9 |
| `role` | Comma-separated role names. Every host has `admin`, `editor`, `moderator` and `viewer`, see core protocol [11.2](cms-core-protocol.md#112-roles) |
| `permissions` | Only the permissions **this plugin** declared and this user holds |
| `pii_reveal` | Whether the user may see protected fields on the host. It grants the plugin nothing by itself, see 8.8 |
| `acting_token` | OPTIONAL proof of this user's request, see 4.6 |

A plugin MUST trust this header only after the secret check, and MUST enforce
its own permissions from `permissions`. The host has authorized entry to the
plugin, not each action inside it.

### 4.5 Plugin to host requests

| Header | Required | Value |
| --- | --- | --- |
| `x-plugin-id` | Yes | The manifest `id` |
| `x-plugin-secret` | Yes | The pairwise secret |
| `x-acting-user-token` | No | The `acting_token` from the request being served |
| `x-acting-user-id` | No | A user id. An unverified claim, see 4.6 |
| `x-mask-style` | No | `partial` asks for partial masks instead of `***`, see 8.5 |

Authentication failures:

| Status | `error` | Cause |
| --- | --- | --- |
| 400 | `missing_plugin_id` | No `x-plugin-id` |
| 403 | `unknown_plugin` | Not registered, disabled or unavailable |
| 403 | `forbidden` | Wrong secret |
| 503 | `plugin_api_unavailable` | The host holds no secret for this plugin |

Host API routes MUST NOT use cookies.

### 4.6 Acting for a user

When a plugin calls the host because a signed-in user asked for it, it SHOULD
return that user's `acting_token` as `x-acting-user-token`. This lets the host
attribute a change with proof, decide what a search may match (8.6), and charge
that user (10.6).

- The token is opaque. A plugin MUST NOT parse, store or log it.
- The host MUST bind the token to the tenant, the plugin, the user and a short
  lifetime. 15 minutes is RECOMMENDED. It SHOULD bind it to the session and
  re-check that the user is still enabled.
- `x-acting-user-id` alone is the plugin's own claim. A host MUST record it as
  unverified and MAY refuse it. It MUST NOT charge anyone on that claim.
- Work a plugin hands to its own queue or background task, but finishes while the
  token is valid, can pass the token along. It MUST NOT be stored for later.
- Scheduled and public flows have no acting user. A plugin MUST NOT invent one.

| Status | `error` | Cause |
| --- | --- | --- |
| 401 | `invalid_acting_token` | Expired, malformed or bound to something else |
| 400 | `acting_user_conflict` | The token and `x-acting-user-id` disagree |
| 401 | `acting_token_required` | The host needs proof for this user |

## 5. Manifest

`GET /__plugin/manifest` returns one JSON object. It MUST be public, MUST contain
no secrets, and MUST be at most 256 KiB. A host SHOULD cache it briefly (60
seconds is RECOMMENDED).

```json
{
  "id": "events",
  "name": "Events",
  "version": "1.4.0",
  "protocolVersion": 1,
  "trustLevel": "trusted-ui",
  "autoTenant": true,
  "hooks": ["publish", "delete"],
  "nav": [{ "label": "Events", "href": "list", "permissions": ["events:view"] }],
  "permissions": [
    { "value": "events:view", "label": "View events" },
    { "value": "events:edit", "label": "Edit events" }
  ],
  "contentTypes": {
    "blueprint": {
      "event": ["name", "@date", "*venue", { "speakers": ["@email", "name"] }]
    },
    "readTypes": ["contact"]
  }
}
```

A host MUST ignore fields it does not recognize.

### 5.1 Identity fields

| Field | Type | Rules |
| --- | --- | --- |
| `id` | string | REQUIRED. `^[a-z][a-z0-9-]{0,63}$`. Permanent |
| `name` | string | REQUIRED. 1 to 200 characters |
| `version` | string | REQUIRED. 1 to 100 characters. SemVer is RECOMMENDED |
| `protocolVersion` | integer | OPTIONAL, RECOMMENDED. The protocol version the plugin speaks, default 1, see 16.1 |
| `workerVersion` | string or `{ id, tag?, timestamp? }` | OPTIONAL deployment revision, used to refresh cached views and assets. Falls back to `version` |

### 5.2 Behavior fields

All are OPTIONAL.

| Field | Type | Meaning |
| --- | --- | --- |
| `requiresSecurity` | string[] | Required host controls, checked on discovery and refresh |
| `trustLevel` | string | REQUIRED. `server-only`, `sandboxed-ui` or `trusted-ui`, see 5.3 |
| `capabilities` | string[] | Extra powers needing their own approval. Defined: `taxonomy:create`, `publish:trigger`, `identity:email` (8.9), and `lookup:` (8.7) or `reveal:` (8.8) followed by a page type. `reveal:*` asks for any type |
| `hooks` | string[] | Any of `create`, `submission`, `update`, `publish`, `unpublish`, `delete` |
| `publishTarget` | boolean | Receives publish traffic, see section 12 |
| `autoPublishTypes` | string[] | Owned types the host republishes on save once they are live |
| `autoTenant` | boolean | Supports enrollment, see section 7 |
| `tenantVars` | string[] | Names of plugin settings an admin can set per tenant, see 5.8 |
| `nav` | object[] | Admin navigation, see 5.4 |
| `permissions` | object[] | Plugin permissions, see 5.5 |
| `assets` | object[] | Browser scripts and styles, see 5.6 |
| `fieldTypes` | `{ type }[]` | Editor field renderers, see 13.6 |
| `editViews`, `newViews`, `readViews` | string[] | Page types whose view the plugin renders, see section 14 |
| `i18n` | boolean | The plugin serves `locales/<code>.json` with its views |
| `uuids` | boolean | The plugin accepts pointers that hold a `uuid`, see 9.12 |
| `contentTypes` | object | Content declarations, see 5.7 |
| `filePrefixes` | string[] | File storage areas, see 5.9 |
| `limits` | object[] | Quotas, see 10.5 |
| `credits` | object[] | Prices, see 10.6 |
| `portableConfigFields` | string[] | Names of plugin configuration fields safe to include in a settings export |

The snake_case spellings `auto_tenant`, `tenant_vars` and
`worker_version_id` are legacy aliases. A host SHOULD accept them. New plugins
SHOULD NOT use them.

### 5.3 Trust levels

| Level | Meaning | MUST NOT declare |
| --- | --- | --- |
| `server-only` | No interface at all | `nav`, `assets`, `editViews`, `newViews`, `readViews` |
| `sandboxed-ui` | Pages run in an isolated, opaque-origin frame. Top-level requests are `GET` and `HEAD` only | `editViews`, `newViews`, `readViews` |
| `trusted-ui` | Pages render inside the admin interface | none |

`trusted-ui` MUST require an explicit admin grant. Until it is granted, the host
MUST treat the plugin as `sandboxed-ui` and ignore `fieldTypes`, `editViews`,
`newViews` and `readViews`. A missing `trustLevel` makes the manifest invalid.

### 5.4 Navigation

```ts
{ label: string, href: string, roles?: string[], permissions?: string[], group?: "settings" }
```

`href` is relative to the plugin's admin root. `"list"` opens
`/admin/plugins/<id>/list`. An item is shown only to users who hold one of the
listed roles or permissions, when given. Hiding an item is not access control;
the plugin MUST still check permissions on the route.

### 5.5 Permissions

```ts
{ value: string, label: string }
```

`value` MUST be `<id>:<suffix>` where `<id>` is the plugin's id and `<suffix>`
matches `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`. A host MUST drop entries outside the
plugin's namespace and MUST honor at least the first 32 entries. Admins assign
these to roles on the host.

### 5.6 Assets

```ts
{ path: string, label?: string, editorTypes?: string[] }
```

`path` is on the plugin's origin, for example `/assets/editor.js`. `editorTypes`
asks for the asset to load in the host's native editor for those page types.

An asset MUST NOT run in a browser until an admin approves it. On approval the
host records the SHA-384 hash of its bytes. If the bytes later differ, the host
MUST refuse to serve the asset (`409`) until it is approved again.

### 5.7 Content types

| Field | Type | Meaning |
| --- | --- | --- |
| `blueprint` | `{ [type]: Entry[] }` | Page types this plugin owns, see 8.3 |
| `blocks` | `{ [name]: Entry[] }` | Block types |
| `blockLists` | `{ [type]: string[] }` | Blocks offered for a page type |
| `taxonomies` | `{ [slug]: name }` | Tag groups |
| `taxonomyLists` | `{ [type]: string[] }` | Taxonomies offered for a page type |
| `readTypes` | string[] | Delegated types to read. `"*"` asks for all |
| `writeTypes` | string[] | Delegated types to read and write. `"*"` asks for all |
| `publishLect` | `{ [type]: { keep?: string[], drop?: string[] } }` | Fields to publish or withhold |
| `submissionTypes` | string[] | Owned types that public sites write, see below |
| `sensitiveFields` | object | Fields to protect at rest, see below |

Page-type slugs MUST match `^[a-z][a-z0-9_-]{0,63}$` and MUST NOT be
`__proto__`, `prototype` or `constructor`. `"*"` is a scope only. It MUST NOT be
used as a page type in a request.

`publishLect` applies to owned types only. When both lists are given, `keep`
wins. With `keep`, `_type` and `_pointers` survive as well. No other key does, so a
type that publishes its blocks MUST name `_blocks`.

`submissionTypes` names owned types that a public site writes straight to the published
store, such as answers to a form. The host imports these records (10.1) and never
publishes pages of the type, see the publish protocol,
[section 11](cms-publish-protocol.md#11-submissions). The type stays a submission type
until an admin changes that, also when the plugin stops declaring it.

`sensitiveFields` declares personal, sensitive personal or health data in owned types:

```json
{
  "guest": {
    "publish": "strip",
    "fields": {
      "email": { "class": "pii", "search": "exact", "kind": "email" },
      "id_no": { "class": "spi", "search": "exact", "kind": "id" },
      "visits[*].note": { "class": "phi" }
    }
  }
}
```

| Key | Values |
| --- | --- |
| `publish` | `strip` (default) or `ciphertext` |
| `fields` | 1 to 64 lect paths, up to four segments, where `[*]` marks a repeatable |
| `class` | `pii`: personal, such as an email. `spi`: sensitive personal, such as an identity document number, religion or bank account. `phi`: health |
| `search` | `none` (default), `exact`, `ngram` or `exact+ngram`. `spi` and `phi` allow only `none` and `exact` |
| `kind` | `text`, `name`, `email`, `phone` or `id` |

A host that supports protection at rest MUST encrypt these fields, MUST mask them
in API reads, and MUST never publish `spi` or `phi`. A host that does not support
it MUST refuse the manifest or warn the admin. It MUST NOT ignore the declaration
silently.

`spi` was added after version 1 was first published. A host that does not know a
class MUST refuse the manifest, so a plugin SHOULD use `spi` only once its hosts
support it, and `phi` until then.

A manifest is only there while the plugin answers, and the plugin can change it at
any time. Neither may expose data, so a host MUST keep its own copy of
`publishLect` and `sensitiveFields` for each owned type:

- While the plugin is unreachable or disabled, or if it stops declaring the type,
  the host MUST apply the copy.
- If the host has no copy for a type the plugin may write, and cannot tell whether
  the plugin owns it, it MUST refuse to publish pages of that type.
- A label that is added or made stricter takes effect at once.
- A label that is removed or made weaker MUST NOT take effect until an admin
  approves it (6.3). Weaker means a class later to
  earlier in the order `pii`, `spi`, `phi`, or `strip` to `ciphertext`.

A change to `publishLect` takes effect without approval.

### 5.8 Tenant variables

`tenantVars` lists up to 64 unique names matching `^[A-Z][A-Z0-9_]{0,127}$`. An
admin can set a value for each through the routes in 7.4. A setting without one
uses the plugin's own value.

A plugin MUST NOT copy its own values into a tenant's record, or return any value
to a host. They are often credentials, and whoever enrolls would be able to read
them.

These names are reserved: `CMS_URL`, `PLUGIN_SECRET`, `SIGN_KEY`,
`PUBLIC_BASE_URL`, `CMS_TENANT_ID`, `CMS_TENANT_REF`, `CMS_TENANT_LEGACY`,
`TENANTS`.

### 5.9 File prefixes

Up to 32 unique strings, each at most 1024 bytes and ending in `/`. Every segment
MUST match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.

### 5.10 Validation

An invalid identity field, protocol version, trust level, blueprint key, sensitive field, tenant
variable, file prefix, or a declared collection of the wrong JSON type makes the
whole manifest invalid. The host MUST NOT run a plugin whose manifest is
invalid. Malformed entries inside `permissions`, `limits` and `credits` are
dropped one by one.

## 6. Registration, identity and approval

### 6.1 Registration

An admin registers a plugin by base URL. The host fetches the manifest, shows
the admin what it requests, creates a pairwise secret, and stores the
registration. A new registration SHOULD start disabled.

### 6.2 Identity

A manifest `id` is only a claim by whoever serves that URL. A host MUST:

1. Bind the `id` to the registration the first time it resolves.
2. Allow each `id` to belong to one registration only.
3. Take the plugin offline if it later serves a different `id`, until an admin
   re-approves it. Re-approval MUST revoke the previous identity's approvals.

### 6.3 Approvals

Each of these is a separate admin decision. A host MUST NOT infer one from
another.

| Request | Grants |
| --- | --- |
| Owned type in `blueprint` | Defining, reading and writing that type |
| `readTypes` entry | Reading that type |
| `writeTypes` entry | Reading and writing that type |
| `assets` entry | Serving those exact bytes to browsers |
| `filePrefixes` entry | Exclusive use of that prefix and everything below it |
| `capabilities` entry | That capability |
| `publishTarget`, for one page type or all | Receiving published pages of that type, see 12.1 |
| `publishTarget`, for contact details | Receiving emails and phone numbers unmasked, see 12.1 |
| `trusted-ui` | Rendering inside the admin interface |
| Weaker or missing `sensitiveFields` labels, for one type | Protecting those fields less, see 5.7 |

- The effective write scope is the approved owned types plus approved
  `writeTypes`. The effective read scope adds approved `readTypes`.
- Access MUST stop when either the approval or the declaration is removed.
- A plugin MUST NOT redefine a type owned by the host or another plugin.
- Two plugins MUST NOT hold equal or nested file prefixes.
- Unregistering a plugin MUST remove its approvals and stored state. That includes
  the rules kept under 5.7, so the host no longer limits what is published for its
  page types. Its submission types (5.7) are the exception and stay as they are.
- An approval of weaker labels MUST cover only the declaration the admin was shown.
  If the manifest has changed since, the host MUST refuse it.
- A plugin MUST NOT be able to submit a decision itself. Its pages share the host's
  origin, so a form in their HTML arrives with the admin's session and passes a
  same-origin check. The host MUST require proof that the request came from its own
  approval page, such as a token bound to the session, and MUST NOT put that token
  on any page that shows plugin HTML. This applies to every route that registers,
  approves or configures a plugin.

A request outside the approved scope MUST answer `403`:

```json
{ "error": "forbidden_page_type", "page_type": "contact", "message": "..." }
```

Plugins SHOULD show `message` to an admin, because the remedy is an approval and
not a configuration change in the plugin.

## 7. Tenant enrollment

*Module: Enrollment.* A plugin MAY serve many hosts from one deployment.
Enrollment hands the pairwise secret to the plugin without an operator copying
it. A host and plugin without this module are configured by hand.

### 7.1 Sequence

```
Admin        Host                                  Plugin
  | Connect   |                                      |
  |---------->| create ticket, store only its hash   |
  |           | POST /__plugin/tenants/enroll ------>|
  |           |      { tenant, plugin_id, ticket }   |
  |           |                                      | validate the tenant origin
  |           |<------ POST /__cms/tenant/claim -----|
  |           |        { ticket, plugin_id }         |
  |           | consume ticket                       |
  |           |------- { tenant, cms_url, secret } ->|
  |           |                                      | verify, then store
  |           |<------ 200 { ok: true, ... } --------|
```

The plugin contacts the claimed origin itself, so a caller that lies about which
host it is gains nothing.

### 7.2 `POST /__plugin/tenants/enroll`

Carries no secret.

```json
{
  "tenant": "https://cms.example.com",
  "plugin_id": "events",
  "ticket": "64 lower-case hex characters"
}
```

The ticket MUST carry 256 bits of entropy, be single-use, expire within five
minutes, be stored only as a hash, and be bound to the plugin id and the
registered URL.

The plugin MUST validate `tenant` as a public HTTPS origin, and MUST enroll a new
tenant only when its operator has listed that origin. Without a list, only
tenants it already holds may enroll again. It SHOULD limit the request rate. It
MUST ignore members it does not know: earlier drafts sent `tenant_vars`. On
success it answers:

```json
{ "ok": true, "tenant": "https://cms.example.com", "ref": "3f2a91c04be7d815", "rotated": false }
```

`ref` is the first 16 hex characters of the SHA-256 of the tenant id. It can
identify the tenant in public plugin URLs without revealing its origin. It is
not a secret and authorizes nothing.

| Status | `error` |
| --- | --- |
| 400 | `bad_request` |
| 403 | `enrollment_rejected` |
| 405 | `method_not_allowed` |
| 409 | `rotation_not_allowed`, `new_tenants_not_allowed`, `tenant_limit_reached` |
| 429 | `rate_limited` |
| 501 | `enrollment_unavailable` |

Plugin errors in this section have the shape `{ "ok": false, "error": "..." }`.

### 7.3 `POST /__cms/tenant/claim`

Sent with `x-plugin-id` and without a secret. The body is at most 4 KiB.

```json
{ "ticket": "...", "plugin_id": "events" }
```

Response `200`, with `cache-control: no-store`:

```json
{
  "tenant": "https://cms.example.com",
  "cms_url": "https://cms.example.com",
  "plugin_id": "events",
  "secret": "..."
}
```

| Status | `error` |
| --- | --- |
| 400 | `bad_request` |
| 403 | `unknown_plugin`, `invalid_ticket` |
| 503 | `enrollment_unavailable`, `audit_unavailable` |

The host MUST consume the ticket atomically, so two concurrent claims cannot
both succeed. Before storing the result, the plugin MUST check that `tenant` and
`plugin_id` match its request, that `cms_url` is on the tenant's origin, and that
`secret` is at least 32 characters.

### 7.4 Rotation, revocation and settings

Enrolling again rotates the secret. The plugin MUST keep that tenant's signing
key, public URL and variables. If a plugin caches tenant records, old
credentials can fail or persist for the length of that cache.

`POST /__plugin/tenants/revoke` is authenticated. It deletes the tenant record
and answers `{ "ok": true, "tenant": "..." }`, or `409 legacy_tenant` when the
tenant is fixed in the plugin's own configuration.

`GET` and `PUT /__plugin/tenants/config` are OPTIONAL and authenticated. They let
an admin manage that tenant's variables. They are write-only: a plugin MUST NOT
return a value, and a host MUST NOT show one.

- `GET` answers `{ "ok": true, "tenant": "...", "vars": { "NAME": "" }, "configured": ["NAME"] }`.
  `configured` lists the names that have a value for this tenant. Every value in
  `vars` is blank.
- `PUT` takes `{ "vars": { "NAME": "value" }, "clear": ["OTHER"] }`. It sets the
  names in `vars` that have a value and removes the names in `clear`. A blank or
  `null` value changes nothing, so a form can be saved without retyping secrets.
- Errors: 400 `invalid_vars`, `invalid_variable`, `invalid_value`; 404
  `tenant_not_found`; 409 or 501 `tenant_config_unavailable`; 413
  `value_too_large`.

## 8. Content model

Sections 8.1 to 8.4 are defined by the [CMS Core Protocol](cms-core-protocol.md),
version 1. A host MUST follow that document. A plugin MUST follow what it says about
pages, lects, blueprints and merging. The rest of this section is about calls between
the two.

### 8.1 Page

`Page` in this document is the object in core protocol
[section 4](cms-core-protocol.md#4-page). That section also covers slugs, the
publication window and parents. How calls name a page or a tag is in 9.12.

### 8.2 Lect

The `lect` of a page is defined in core protocol
[section 5](cms-core-protocol.md#5-lect): attributes, localized fields, pointers,
repeatables and blocks.

A plugin can write content before it knows which languages the host uses. It SHOULD
then use the language code `mis`, which every host supports. `GET /content-meta`
(9.10) lists the languages.

### 8.3 Blueprint entries

The entries of a blueprint, and how a host seeds a new page from them, are defined
in core protocol [section 6](cms-core-protocol.md#6-blueprints).

Each repeatable of a new page starts with one empty item. A plugin MUST ignore items
with no real value and MUST NOT use the length of an array as evidence that data
exists.

### 8.4 Merge rules

A host merges a partial lect into the stored one by core protocol
[section 7](cms-core-protocol.md#7-merging). To add or remove an item of an array, a
plugin MUST send the complete array.

### 8.5 Masked values

A host MAY mask personal data in API responses. The default mask is `***`, which
no plugin can mistake for a value. An admin can let a plugin see the real values
of a page type, see 8.8. When a page is masked, `name` and `slug` can
be masked as well.

A plugin that shows records to people can send `x-mask-style: partial` to tell
them apart. A host that does not support partial masks ignores the header and
sends `***`. A host that supports them MUST use this format:

| Value | Partial mask |
| --- | --- |
| Email address | The part before `@` and the first label of the domain are each masked as one token. The rest of the domain is kept |
| Name | Each word is masked as one token. The spaces and `·` between words are kept |
| Phone number | Spaces are removed, then the whole number is masked as one token |
| Page `slug` | `***` |
| Protected field, see 5.7 | `***` |
| Any other masked value | `***` |

A token is masked by its length and content:

| Token | Mask | Example |
| --- | --- | --- |
| 1 to 4 characters | First character, then `***` | `jane` becomes `j***` |
| 5 or more, with a letter `A` to `Z` in either case | First two characters, `***`, last character | `alice` becomes `al***e` |
| 5 or more, without one | First character, `***`, last character | `55550123` becomes `5***3` |

So `jane@example.com` becomes `j***@ex***e.com`, and `Jane Example` becomes
`J*** Ex***e`. A field that holds several addresses is not one address, so it
becomes `***`.

- A mask sent back unchanged MUST leave the stored value as it was, in either
  style, so a read-modify-write is safe.
- An `if_lect` snapshot is compared in the style of the request that sends it.
  A plugin MUST send the same `x-mask-style` on the read and the write.
- A plugin MUST NOT treat a masked value as data, for example as an email
  address or a lookup key. A partial mask can look like a real address.
- A partial mask still discloses part of the value, and common domains are easy
  to guess. A plugin SHOULD ask for it only where a person needs to tell records
  apart.

### 8.6 Searching labelled fields

Which pages a search returns says something about them. If a plugin could search
a value it is shown as `***`, it could work the value out one character at a
time. So a filter or search on a masked value is itself a disclosure.

A *labelled field* is one declared in `sensitiveFields` (5.7) for the page type,
by the plugin that owns the type or by the host's own configuration. The label
decides, not the name of the field: a field called `email` without a label is not
covered, and one called `badge` with a label is. `GET /content-meta` lists the
labelled fields of each type as `sensitive_fields`.

A host that supports `sensitiveFields` MUST apply these rules:

| Request | Allowed |
| --- | --- |
| `range_key` on a labelled field | Never |
| `field_key`, or `path` in a search, on a labelled field | Only for a permitted user |
| Free text, or a path above a labelled field | Yes, but labelled fields are left out unless there is a permitted user |
| `sort` on a labelled field | Ignored, as an unknown value is |

A *permitted user* is one the host has confirmed from `x-acting-user-token`, whose
session is still live, and whose own role allows them to see personal data. The
host MUST NOT accept `x-acting-user-id`, a statement by the plugin, or the token of
a background job instead. Owning the page type is no exception.

- A refused request answers `403 { "error": "masked_field", "field": "email" }`. A
  search across several types is refused when any of them labels the field.
- Results are masked as in any other read (8.5, 8.8).
- The host SHOULD limit how many of these searches one user can make through one
  plugin, answering `429 sensitive_search_limited`. It SHOULD log each one, without
  the search text.

A host MAY mask more than the labelled fields (8.5). Those other values can still
be searched, so a plugin with read access to the type **can work them out** by
guessing. A plugin that owns a page type SHOULD label every personal field in it.

### 8.7 Looking up an email address

This route is OPTIONAL. A host without it answers `404`.

A plugin sometimes has to recognize a person by an address it was given, for
example on a public form, where no user is signed in. `POST /pages/lookup`
answers that and nothing else. It is not a search: section 8.6 applies to every
list and search as before.

```json
{ "page_type": "contact", "fields": ["email[*].email"], "value": "jane@example.com" }
```

It answers the ids of up to 100 pages that hold the address, or an empty list:

```json
{ "ids": [42] }
```

- The plugin needs read scope for the type **and** the approved capability
  `lookup:contact`, named after the page type. The host MUST NOT infer it from read
  or write access.
- An approved plugin gets an answer whoever is using it: no user, or a user who may
  not see the field. This differs from section 8.6 on purpose.
- The host MUST match the whole address, ignoring case. It MUST NOT accept part of
  one, a pattern, a range or several values.
- The host MUST also match addresses it stored before the field was labelled, or
  refuse the lookup until it can.
- `fields` names 1 to 8 labelled fields of class `pii` and kind `email` that allow
  exact search. The host MUST refuse any other field. Phone and identity numbers are
  short enough to try one after another.
- The host MUST return only ids, lowest first, and their uuids (9.12), not which field
  matched. Pages read by id stay masked. Several pages can hold one address, and the
  lowest id is not always the oldest page. Which page to use is the plugin's choice.
- The host MUST limit how many lookups a plugin can make. It SHOULD give each user
  confirmed from `x-acting-user-token` a separate allowance, so that traffic on a
  public page cannot use up theirs. It MUST log each lookup, without the address.

The answer still discloses something: an approved plugin can check whether an
address is on record, and guess at addresses within the limit. The host SHOULD say
so where an admin approves it. A plugin MUST NOT show the outcome to an
unidentified visitor.

An error means "unknown", not "no such person". A plugin MUST NOT create a record
because a lookup failed.

Errors: 400 `invalid_body`, `page_type_required`, `invalid_fields`,
`invalid_value`; 403 `forbidden_page_type`, `forbidden_capability`; 429
`lookup_limited`.

### 8.8 Seeing real contact details

Some plugins cannot work with masked values. One that emails guests needs their
addresses. Such a plugin requests `reveal:` followed by a page type, for example
`reveal:guest`, in `capabilities`.

- The plugin needs read scope for the type **and** the approved capability. The host
  MUST NOT infer it from read or write access, or from owning the type.
- A plugin that works on any page type, such as an exporter, MAY request `reveal:*`.
  The host then offers each page type for approval. It MUST NOT offer or accept an
  approval of `reveal:*` itself, so every type stays a separate decision.
- `reveal:*` was added after version 1 was first published. A host that does not know
  it offers nothing, and the values stay masked.
- For an approved type the host sends names, emails, phone numbers and labelled
  fields of class `pii` as they are stored, in every page response. Fields of class
  `phi` MUST stay masked.
- Fields of class `spi` need more than the approval. The host sends them only when
  `x-acting-user-token` proves a user who holds `pii:reveal` **and** names their
  session. For a background task they MUST stay masked, also when it names a user.
- When a request names an acting user, the host MUST also check that user. It sends
  real values only when `x-acting-user-token` proves the user and they hold
  `pii:reveal`. `x-acting-user-id` alone is not proof, so the values stay masked.
- A request that names no user is a background task or a public page. The approval
  alone decides.
- A plugin that sends real values without a user, for example on a schedule, MUST make
  sure someone who holds `pii:reveal` chose what is sent and where. Otherwise a user
  who may not see the values can have them delivered.
- A plugin MUST send the acting user's token on every call it makes for a signed-in
  user. A host cannot detect a plugin that leaves it out, so the approval is a
  decision to trust the plugin with the data. The host SHOULD say so where an admin
  approves it.
- A plugin can be refused at any time: the approval can be revoked, and another user
  may not hold the permission. It MUST still handle masked values as 8.5 says, and
  MUST NOT treat two masked records as the same person.
- `x-mask-style: partial` still masks the values. A plugin can use it where it does
  not need the real ones.
- The host MUST log each reveal with the plugin, the user if there is one, and the
  pages, without the values.

### 8.9 Knowing who is signed in

`id` in `x-cms-user` identifies the user, and a plugin SHOULD use it for its own
records. Some plugins must match the user to an email address that a person typed,
for example the approver named in a rule. Such a plugin requests `identity:email` in
`capabilities`.

- Without an approval the host sends `***` for `email`. With one, it sends the
  signed-in user's own address in the `x-cms-user` header. `name` can stay masked.
- The host MUST NOT send an address that several users share, because it does not say
  which of them is signed in. It sends `***` instead.
- The approval covers the signed-in user only. It gives no access to other users'
  addresses, or to addresses in pages.
- A plugin MUST treat a masked email or name as nobody. It MUST NOT compare `***` with
  `***`, and MUST NOT store it as an owner, approver or recipient.
- When a rule depends on who someone is, and either side is masked, the plugin MUST
  refuse the action. An example is a rule that nobody approves their own request.
- A signed-in user without `pii:reveal` reads their own address as `***` in a page. A
  plugin that knows the address can ask which pages hold it, with `field_key` and
  `field_values` on `GET /pages`, if the field is not labelled (5.7).

## 9. Host API: core

All paths are under `/__cms` and require the headers in 4.5. Reads need read
scope for the page type and writes need write scope. Wherever a call has the id of a
page or tag, its `uuid` can be used, see 9.12.

| Method and path | Purpose |
| --- | --- |
| `GET /protocol` | Version and modules, see 16.2 |
| `GET /pages` | List pages of one type |
| `POST /pages/list-batch` | Several lists in one call |
| `POST /pages/search` | Search across types |
| `POST /pages/lookup` | OPTIONAL. Find pages by an exact email address, see 8.7 |
| `GET /pages/:id` | Read one page |
| `POST /pages` | Create |
| `POST /pages/batch` | Create many |
| `PUT` or `PATCH /pages/:id` | Partial update |
| `PATCH /pages/batch` | Update many |
| `POST /pages/duplicate` | Copy child or linked pages |
| `DELETE /pages/:id` | Move to trash |
| `DELETE /pages/batch` | Move many to trash |
| `DELETE /pages/children` | Move child or linked pages to trash |
| `GET /content-meta` | Types, languages, taxonomies, paths |
| `POST /tags/ensure` | Find or create tags |
| `POST /taxonomies/ensure` | Find or create taxonomies |

### 9.1 `GET /pages`

| Parameter | Meaning |
| --- | --- |
| `page_type` | REQUIRED |
| `limit` | 1 to 500, default 50 |
| `offset` | Default 0 |
| `q` | Free text |
| `parent_id` | Parent page |
| `fields` | Comma-separated page columns to return |
| `ids`, `slugs` | Up to 500 of each, matched as alternatives |
| `pointer_key` with `pointer_value` or `pointer_values` | Pages whose pointer equals one of up to 500 values |
| `field_key` with `field_value` or `field_values` | Pages whose top-level attribute equals one of up to 50 values |
| `range_key` with `range_from`, `range_to` | Inclusive bounds. Compared as numbers when the bounds are numeric |
| `include_tags=1` | Add tag objects |
| `include_live_status=1` | Add `isPublished` |
| `count=0` | Skip counting. `total` is then `-1` |

```json
{ "pages": [], "total": 0, "limit": 50, "offset": 0 }
```

Results are ordered by `updated_at` then `id`, both descending. With
`include_tags`, `tags` is a list of `{ id, name, taxonomy, taxonomy_slug }`. An
equality filter on a labelled field needs a permitted user, and `q` leaves labelled
fields out without one (8.6).

`pointer_value` and `field_value` are compared as text, so they match only values
stored as strings. A numeric range matches only values stored as numbers. Store
an attribute that will be filtered in the form the filter needs.

Errors (400): `page_type_required`, `invalid_fields`, `invalid_ids`,
`too_many_lookup_values`, `pointer_key_and_value_required_together`,
`invalid_pointer_key`, `too_many_pointer_values`,
`field_key_and_value_required_together`, `invalid_field_key`,
`too_many_field_values`, `range_key_and_bound_required_together`,
`invalid_range_key`. From 8.6: 403 `masked_field`, 429
`sensitive_search_limited`. With `include_live_status`: 403 `forbidden_live_source`, 503
`live_source_unavailable`.

### 9.2 `POST /pages/list-batch`

```json
{
  "queries": [
    {
      "key": "sessions",
      "page_type": "session",
      "limit": 100,
      "sort": "weight",
      "order": "asc",
      "group_by": { "tag_taxonomy": "track", "include_untagged": true }
    }
  ]
}
```

- At most 20 queries, and their limits MUST total at most 500.
- `sort` is `weight`, `name`, `created_at`, `updated_at` or `published_at`.
- Each query MAY use the `field_*`, `range_*` and `ids` filters.

```json
{
  "pages_by_type": {
    "sessions": { "pages": [], "groups": [{ "tag": null, "pages": [] }] }
  }
}
```

Errors: 400 `invalid_query`, `duplicate_key`; 403 `masked_field` and 429
`sensitive_search_limited` (8.6); 413 `batch_too_large` with `max`.

### 9.3 `POST /pages/search`

```json
{
  "page_types": ["event"],
  "criteria": [{ "term": "gala", "path": "title" }, { "tags": [4, 9] }],
  "operator": "AND",
  "limit": 20,
  "page": 1,
  "sort": "updated_at",
  "order": "desc",
  "include_tags": false
}
```

- `page_types` or `page_type` names the types. When it is absent or `"all"`, the
  search covers every type in the caller's read scope.
- `term` without `path` matches the page name and content. `path` is a lect path
  from `path_specs` (9.10), where `[*]` matches any item.
- `tags` within one criterion MUST all be present on the page.
- `operator` is `AND` (default), `OR` or `NOT`.
- An empty `criteria` list matches every page of the selected types.
- `limit` is 1 to 500, default 20. `page` starts at 1.
- `sort` is `id`, `name`, `slug`, `weight`, `created_at`, `updated_at`, or an
  unencrypted blueprint path. An unknown value falls back to `updated_at`.

```json
{
  "pages": [], "total": 0, "limit": 20, "offset": 0,
  "pagination": { "total": 0, "totalPages": 1, "currentPage": 1, "limit": 20 },
  "page_types": ["event"],
  "sealed": false
}
```

`sealed` in the answer states whether labelled fields were searched, which takes
a permitted user (8.6). A caller MUST NOT be able to turn that on by asking for
it. It MAY send `"sealed": false` to leave them out.

Errors: 400 `invalid_body`, `invalid_criteria`, `page_type_required`; 403
`masked_field` and 429 `sensitive_search_limited` (8.6).

### 9.4 `GET /pages/:id`

Answers `{ "page": Page }`. Here `tags` is a list of tag **ids**. Accepts
`include_live_status=1`. Errors: 400 `invalid_id`, 404 `not_found`.

### 9.5 `POST /pages`

```ts
{
  page_type: string,
  uuid?: string, id?: number, name?: string, slug?: string, lect?: object,
  weight?: number, start?: string, end?: string, timezone?: string,
  parent_id?: string | number, tags?: (string | number)[]   // uuids or ids, see 9.12
}
```

Answers `201 { "page": Page }`. `weight` defaults to 5 and `name` to
`Untitled <type>`. A plugin MAY choose `uuid`, a new random one, so that related pages can
refer to each other before they exist. On a host that knows only ids (9.12) it chooses a
number as `id` instead.

| Status | `error` |
| --- | --- |
| 400 | `invalid_body`, `page_type_required`, `invalid_id`, `invalid_tags`, `invalid_parent_id`, `invalid_publication_window`, `parent_not_found`, `unknown_acting_user`, `invalid_uuid` |
| 401 | `acting_token_required` (the page has a price, see 10.6) |
| 402 | `insufficient_credits` |
| 403 | `forbidden_page_type` |
| 409 | `id_conflict`, `uuid_conflict`, `limit_exceeded` |

`insufficient_credits` includes the `credit` object described in 10.6.
`limit_exceeded` includes a `violation` object: `{ pluginId, key, label,
pageType, scope, limit, current, attempted }`.

### 9.6 `POST /pages/batch`

`{ "pages": [...] }` with at most 100 entries shaped as in 9.5.

```json
{ "created": [], "errors": [{ "index": 3, "error": "parent_not_found" }], "count": 0 }
```

Quota and credit checks apply to the whole batch: either all of it fits or
nothing is created. Other problems are reported per item, so a `200` response can
contain errors. Callers MUST inspect `errors`. An entry MAY use the `uuid` or `id`
that another entry in the same batch asks for as its `parent_id`.

### 9.7 Updates

`PUT` and `PATCH /pages/:id` are the same partial update. The body takes any of
the fields in 9.5 except `id`, `uuid` and `page_type`, plus:

| Field | Meaning |
| --- | --- |
| `lect` | Merged by the rules in 8.4 |
| `tags` | Replaces the page's tags |
| `if_lect` | The `lect` exactly as the caller last received it, masks and key order included. If the current one differs, nothing is written and the host answers `409 version_conflict` |
| `version_action` | A label for this version, at most 120 characters |

Answers `{ "page": Page }`. Every update MUST create a new version on hosts that
keep history. For conditional edits, copy the single-page GET's strong `ETag`
into `If-Match` and preserve the query and mask style. Stale edits return
`412 precondition_failed`. Malformed or batch preconditions return
`400 invalid_precondition`. PATCH returns an updated validator. In `start`, `end`, `timezone` and `parent_id`, null clears the value.

Errors: those of 9.5 that apply, plus 400 `invalid_if_lect`, 404 `not_found` and
409 `version_conflict`.

`PATCH /pages/batch` takes `{ "pages": [{ id, lect, version_action? }] }` with at
most 100 entries and answers `{ updated, errors, count }`. Item errors:
`invalid_item`, `invalid_id`, `duplicate_id`, `invalid_lect`, `not_found`,
`forbidden_page_type`.

### 9.8 `POST /pages/duplicate`

Copies all pages of one type that share a parent or a pointer.

```ts
{
  source_page_type: string,
  source_page_id?: number,            // exactly one selector
  source_pointer_key?: string, source_pointer_value?: string,
  target_page_id?: number,
  lect?: object,                      // merged into every copy
  drop_lect?: string[],               // top-level keys to remove first
  cursor?: number
}
```

```json
{ "count": 1000, "next_cursor": 5120, "done": false }
```

One call copies at most 1000 pages. Repeat with `cursor` set to `next_cursor`
until `done` is true. Tags are not copied. Errors (400):
`source_page_type_required`, `selector_required`, `ambiguous_selector`,
`pointer_key_and_value_required_together`, `invalid_page_id`, `invalid_cursor`.
Copies are charged like new pages, with the same `401` and `402` answers (9.5).

### 9.9 Deletion

Deletes move pages to trash, from which an admin can restore them.
The batch and children forms also accept `POST /pages/delete-batch` and
`POST /pages/delete-children`. Each success includes `withdrawal` with
`complete` or `pending`. The host still needs durable withdrawal recovery.

- `DELETE /pages/:id` answers `{ "ok": true, "id": 1201 }`. It also withdraws the
  published copy.
- `DELETE /pages/batch` takes `{ "ids": [...] }`, at most 100, and answers
  `{ "ok": true, "trashed": 2 }`.
- `DELETE /pages/children` takes `page_type` with either `parent_id` or
  `pointer_key` and `pointer_value`, both strings. It answers
  `{ "trashed": 1000, "done": false }` and handles at most 1000 pages per call.
  Repeat the same request until `done`. Each chunk attempts withdrawal of published copies.
  Selector errors are the same as in 9.8.

### 9.10 `GET /content-meta`

`types` and `tags` are OPTIONAL comma-separated lists of page types and taxonomy
slugs that narrow the answer.

```json
{
  "page_types": ["event"],
  "languages": ["en", "fr"],
  "default_language": "en",
  "taxonomies": [{ "name": "Track", "slug": "track" }],
  "path_specs": {
    "event": [
      { "path": "date", "kind": "scalar" },
      { "path": "title", "kind": "localized" },
      { "path": "_pointers.venue", "kind": "pointer" },
      { "path": "speakers[*].name", "kind": "localized" }
    ]
  },
  "sensitive_fields": { "event": ["speakers[*].email"] },
  "tags": [{ "id": 4, "name": "Design", "taxonomy_slug": "track" }]
}
```

`page_types` always lists the caller's whole read scope. Naming a type outside
that scope in `types` answers `403 forbidden_page_type`. `sensitive_fields` lists
only types that have some, and `tags` appears only when asked for.

### 9.11 Tags and taxonomies

`POST /tags/ensure` takes `{ "tags": [{ "taxonomy": "track", "name": "Design" }] }`
with at most 200 entries. `taxonomy` is a slug. It answers
`{ "tags": [{ taxonomy, name, id }], "errors": [] }`, with item errors
`name_required` and `unknown_taxonomy`. It needs write scope for at least one
type.

`POST /taxonomies/ensure` takes `{ "names": ["Track"] }`, at most 100 names of up
to 200 characters (`400 invalid_taxonomy_name`). It answers
`{ "taxonomies": [{ name, slug }] }`. It needs the
approved capability `taxonomy:create`; otherwise the host answers
`403 { "error": "forbidden_capability", "capability": "taxonomy:create" }`.

### 9.12 Ids and uuids

The `id` of a page or tag belongs inside the host's database, see core protocol
[4.4](cms-core-protocol.md#44-id-and-uuid). Plugins name pages and tags by `uuid`. Ids came
first, so version 1 supports both, and the examples in this document still show ids.

This section is OPTIONAL for a host in version 1, and RECOMMENDED. A host that follows it
lists `uuids` in `/protocol` (16.2). On any other host only ids work.

**Requests.** Wherever a page or tag id is expected, in a path, a query, a header or a body,
the host MUST accept the `uuid` in its place. In JSON, a uuid is a string and an id is a
number. One list MAY hold both. This covers `:id`, `ids`, `page_id`, `parent_page_id`,
`source_page_id`, `target_page_id`, `tags` and `tag_ids`, and also the host paths in 13.7
and 13.9. The errors stay the same, such as `invalid_id`.

**Answers.** Hosts MUST give the uuid next to every id of a page or tag that exists, in
answers, hooks, snapshots and view requests:

| Id | Uuid |
| --- | --- |
| `id` of a page or tag, `tagId` | `uuid` |
| `page_id` of a `Page`, `parent_tag` of a tag | `parent_uuid` |
| `page_id` anywhere else | `page_uuid` |
| `tag_id` | `tag_uuid` |
| `ids` (8.7) | `uuids`, in the same order |
| `tags`, when it is a list of ids (9.4) | `tag_uuids`, in the same order |
| `published` (10.1) | `published_uuids`, in the same order |

**Pointers.** A plugin without `uuids: true` in its manifest (5.2) can still read and write
pointers that hold an `id`, as a string. Therefore:

- A `pointer_value` that is the `id` or `uuid` of a page MUST find the pointers in both
  forms. The same applies to a quota with the scope `per_pointer` (10.5).
- An id has only digits, and a uuid has hyphens. A plugin that reads pointers SHOULD accept
  both.
- A host SHOULD replace the ids in the `_pointers` of a page type by uuids once every
  plugin that owns, reads or writes the type has `uuids: true`. It leaves an id that
  matches no page as it is.
- What the host publishes holds uuids in every case, see the publish protocol,
  [section 4](cms-publish-protocol.md#4-the-snapshot).

**Plugins.** On a host that lists `uuids`:

- A new plugin MUST use uuids only, and ignore the ids that it gets.
- An older plugin SHOULD replace the ids that it has stored: in its own storage, in state
  (10.2), and in lect fields outside `_pointers`, which the host cannot recognize as ids.
- A signed link SHOULD name pages by `uuid`. A plugin SHOULD go on accepting the links with
  ids that it sent before.

A `uuid` proves nothing about who sends it. Permission checks and signatures stay as they
are.

## 10. Host API: optional modules

### 10.1 Publishing

`POST /pages/publish` makes drafts public, so it needs the approved capability
`publish:trigger` as well as write scope for each page. Without it the host answers
`403 { "error": "forbidden_capability", "capability": "publish:trigger" }`. It takes
`{ "ids": [...] }`, at most 100:

```json
{
  "published": [1201],
  "errors": [{ "index": 1, "id": 1202, "error": "publish_failed", "failed_targets": ["plugin:search"] }],
  "count": 1
}
```

Item errors: `invalid_id`, `duplicate_id`, `not_found`, `forbidden_page_type`,
`no_publish_targets`, `publish_failed`, `submission_publish_refused`,
`regulated_publish_refused`, `publish_rules_unavailable`. The last one means that
the plugin that owns the type is away and its rules are not known (5.7), so it can
work later. `failed_targets` names destinations that did not confirm. Others may
have succeeded.

`POST /ingest/submissions` asks the host to import the records of submission types (5.7)
that a public site wrote straight to the published store. It requires the `submission` hook, or the
host answers `403 submission_hook_required`. It answers
`{ "ok": true, "scanned": 40, "created": 8, "more": true }`. Each call does a
bounded amount of work. Repeat while `more` is true.

### 10.2 State

Small JSON records describing this plugin's relationship with this host, such as
a connected account.

| Request | Response |
| --- | --- |
| `GET /state?prefix=` | `{ "state": [{ key, value, updated_at }] }` |
| `GET /state/:key` | `{ key, value, updated_at }` or `404` |
| `PUT /state/:key` with `{ "value": ... }` | `{ "ok": true, "key": "..." }` |
| `DELETE /state/:key` | `{ "ok": true, "key": "..." }` |

Keys match `^[a-z0-9._-]{1,64}$`. A host MUST support values of at least 64 KiB
and at least 100 keys per plugin. Errors: 400 `invalid_key`, `invalid_prefix`,
`missing_value`, `unserializable_value`; 409 `too_many_keys` with `max_keys`; 413 `value_too_large` with
`max_bytes`.

State is **not** a secret store. A plugin MUST treat only a `404` as absence. Any
other failure means the state is unknown.

### 10.3 Sequences

Atomic counters for numbering.

Keys follow the same pattern as state keys.

- `GET /sequences/:key` answers `{ "key": "invoice", "value": 0 }`. An unused
  sequence reads as 0.
- `POST /sequences/:key/next` increments and answers the new value.

Concurrent calls MUST receive different values. Gaps are allowed, because a
caller can fail after it takes a number. Sequences SHOULD survive removal of the
plugin. A host MAY cap the count with `409 too_many_sequences`.

### 10.4 Files

Files live in the host's storage under approved prefixes.

| Request | Response |
| --- | --- |
| `GET /files?prefix=&delimiter=/&limit=&cursor=` | Listing |
| `GET /files?key=` | The bytes |
| `HEAD /files?key=` | Metadata headers |
| `PUT /files?key=` with a raw body | `{ "ok": true, "key": "...", "size": 1024 }` |

```json
{
  "objects": [{
    "key": "reports/a.csv", "size": 1024, "etag": "...", "http_etag": "\"...\"",
    "uploaded": "2026-04-01T09:00:00.000Z", "content_type": "text/csv"
  }],
  "delimited_prefixes": [],
  "truncated": false
}
```

`limit` is 1 to 1000. When `truncated` is true, pass `cursor` to continue. This
version defines no delete.

| Status | `error` |
| --- | --- |
| 400 | `invalid_key`, `invalid_prefix`, `invalid_delimiter`, `invalid_limit`, `conflicting_query` |
| 403 | `file_storage_not_enabled` (not declared), `file_storage_not_approved` |
| 409 | `file_upload_policy_changed` |
| 413 | `file_too_large` with `max_bytes` |
| 422 | `file_scan_rejected` |
| 501 | `file_storage_unavailable` |
| 503 | `file_scan_unavailable`, `file_upload_unconfirmed` with `operation_id` |

After `file_upload_unconfirmed` the plugin SHOULD check with `HEAD` before it
uploads again.

### 10.5 Limits

A plugin declares quotas. The host lets an admin set them and enforces them on
every way of creating a page, including its own editor.

```ts
{
  key: string,                 // ^[a-z0-9_]{1,64}$
  label?: string, description?: string,
  page_type?: string,          // required except for per_second
  scope: "total" | "per_parent" | "per_pointer" | "per_second",
  pointer_key?: string,        // required for per_pointer
  default?: number
}
```

At most 20 are honored. `per_second` is advisory pacing for the plugin's own
work. The host reports it but does not enforce it.

`GET /limits?page_id=&pointer_value=` answers:

```json
{
  "limits": [{
    "key": "guests_per_event", "label": "Guests per event", "description": "",
    "page_type": "guest", "scope": "per_parent", "pointer_key": null,
    "value": 500, "configured": true, "usage": 120
  }]
}
```

`value` is null when unlimited. `usage` is null when the request does not name
the parent or pointer needed to count it.

### 10.6 Credits

Prices for plugin actions, paid from host-managed balances. Which wallet pays, and when
recurring costs are due, is in the features protocol,
[section 7](cms-features-protocol.md#7-credits).

```ts
{
  key: string,                 // ^[a-z0-9_]{1,64}$
  label?: string, description?: string, unit?: string,
  charge: "page_create" | "metered" | "recurring",
  currency?: string,           // default "credit"
  page_type?: string,          // required for page_create
  default?: number,
  per?: number, period?: "month", billing?: "advance" | "arrears",   // recurring
  plugin_only?: boolean        // pay only from the plugin's own wallet
}
```

At most 40 are honored. An entry with an unknown currency MUST be dropped and
never billed in another currency. The host charges `page_create` itself. The
plugin charges `metered` costs and reports usage for `recurring` ones.

A user pays only when `x-acting-user-token` proves them (4.6). If the request names
a user by `x-acting-user-id` alone, the host MUST NOT take credits for it, from any
wallet:

- `POST /credits/charge` answers `401 acting_token_required`.
- Creating or copying a page that has a price answers the same, and creates
  nothing. A page type without a price is not affected.
- `POST /credits/usage` answers the same when it would start or restart a
  subscription. A scheduled report without a token can only update one that the
  user already has.

A page created with no acting user at all, such as from a public form, is not
charged.

**`GET /credits`** answers `{ balance, shared_balance, balances, shared_balances,
plugin_balances, credits: [...] }`. The plural fields are keyed by currency. Each
credit has `key`, `label`, `description`, `charge`, `currency`, `page_type`,
`unit`, `value`, `configured`, `plugin_only`, and for recurring costs `per` and
`billing`.

**`GET /credits/quote?key=&quantity=`** answers `{ key, currency, unit_cost,
quantity, total, balance, shared_balance, plugin_balance, plugin_only,
affordable }`.

**`POST /credits/charge`** takes `{ key, quantity, charge_id, entity_type?,
entity_id?, note? }` and needs a proven acting user. It answers `{ ok, charged,
currency, balance, source? }`.

- `quantity` is 1 to 1,000,000.
- `charge_id` matches `^[A-Za-z0-9._:-]{1,128}$` and makes the charge idempotent.
  Plugins MUST send one. Reuse for a different charge answers
  `409 charge_id_conflict`.
- A charge MUST be paid in full from one wallet or not at all.

A shortfall answers `402`:

```json
{
  "error": "insufficient_credits",
  "credit": {
    "currency": "credit", "required": 50, "balance": 10,
    "shared_balance": 0, "plugin_balance": 0
  }
}
```

Errors (400): `key_required`, `invalid_quantity`, `invalid_charge_id`,
`unknown_acting_user`, `unknown_credit_key`,
`not_metered`. Error (401): `acting_token_required`.

**`POST /credits/plugin-grant`** adjusts the plugin's own wallet. It takes
`{ amount, currency?, grant_id, note? }`, where `amount` is a non-zero integer
and `grant_id` matches `^[A-Za-z0-9._:-]{1,100}$`. It answers `{ ok, duplicate,
currency, amount, plugin_balance }`, or `409 grant_conflict` on a change to amount, currency or note. When a negative
amount exceeds the balance it answers `402 { "error": "insufficient_credits",
"balance": 10, "required": 50 }`. Errors (400): `invalid_amount`,
`invalid_grant_id`, `unknown_currency`.

**`POST /credits/usage`** takes `{ key, quantity, user_id? }` with the current
total for a recurring cost, not a delta. Without `user_id` it applies to the
acting user, and a proven acting user cannot report for someone else. It answers
`{ ok, currency, subscription }`. Errors (400): `key_required`,
`invalid_quantity`, `unknown_credit_key`, `not_recurring`, `user_required`,
`unknown_user`, `acting_user_conflict`. Error (401): `acting_token_required`.

**`GET /credits/subscriptions?user_id=`** answers `{ subscriptions: [{ key,
user_id, quantity, peak_quantity, status, next_charge_at, last_charged_at }] }`, or
`400 invalid_user_id`.

### 10.7 Audit and holds

**`POST /audit/events`** records that a plugin showed or exported content through
its own interface.

```json
{
  "events": [{
    "action": "report.viewed", "page_id": 1201,
    "event_class": "read", "detail": { "rows": 40 }
  }]
}
```

- 1 to 100 events. `action` matches `^[a-z][a-z0-9_.-]{0,63}$`. `event_class` is
  `read` (default) or `export`.
- `detail` is flat: at most 20 keys matching `^[a-z][a-z0-9_]{0,39}$`, strings up
  to 200 characters, and 2000 characters of JSON in all. It MUST NOT contain
  email addresses or other personal data.
- Validation errors are `400 { error, index }`: `invalid_event`,
  `invalid_action`, `invalid_page_id`, `invalid_event_class`, `invalid_detail`,
  `detail_contains_email`.

The response is `{ recorded, errors }`. Item errors include `not_found` and
`forbidden_page_type`.

**`GET /audit/events?page_id=&limit=&before=`** answers `{ events: [...], next }`,
newest first and at most 200 at a time. Each event has `seq`, `event_id`,
`occurred_at`, `action`, `event_class`, `outcome`, `actor_user_id`, `actor_name`,
`actor_email` and `detail`. The two actor display fields MAY always be null.

**`POST /holds`** keeps pages from being permanently erased before a date.

```json
{ "holds": [{ "page_id": 1201, "keep_until": "2033-12-31", "reason": "Tax record" }] }
```

At most 100 distinct pages, with `reason` of 1 to 500 characters. The response is
`{ holds: [{ page_id, status, keep_until? }] }`, where `status` is `placed`,
`extended`, `unchanged`, `held_by_other`, `not_found` or `forbidden_page_type`. A
plugin can lengthen a hold but MUST NOT be able to shorten one.

## 11. Lifecycle hooks

*Module: Hooks.* For each subscribed event the host sends
`POST /__plugin/hooks/<event>`:

```json
{
  "event": "update",
  "page": { "id": 1201, "uuid": "...", "page_type": "event" },
  "pages": [{ "id": 1201, "uuid": "...", "page_type": "event" }],
  "user": { "id": 42, "email": "***", "name": "***", "role": "editor" }
}
```

| Event | When |
| --- | --- |
| `create` | A page was created |
| `submission` | A record from a public site was imported |
| `update` | A page was saved |
| `publish`, `unpublish` | Publication changed |
| `delete` | A page was moved to trash |

- `pages` holds up to 100 entries. `page` is always the first of them. Plugins
  MUST process `pages` when it is present.
- `user` is null for background work.
- Hooks are notifications. Delivery is asynchronous, best effort and unordered.
  A failure MUST NOT undo the change.
- The payload carries no content. A plugin that needs the page reads it with
  `GET /pages/:id`, which applies its approved scope.
- A host MUST withhold access-restricted pages from plugins whose approved scope
  does not cover their type.
- Plugins MUST be idempotent on `x-cms-operation-id`, SHOULD answer any `2xx`
  quickly, and SHOULD queue slow work.
- Writing to the host from a hook can trigger another hook. Plugins MUST guard
  against loops.

## 12. Publish targets

*Module: Publishing.* A plugin with `publishTarget: true` can receive published
content, once an admin approves it (12.1). These calls are **awaited**. A non-2xx answer is reported to the editor
as a failed target. What a snapshot holds, and when a page is published or withdrawn, is
in the [CMS Publish Protocol](cms-publish-protocol.md).

| Request | Body | Required |
| --- | --- | --- |
| `POST /__plugin/publish/page` | Snapshot | Yes |
| `POST /__plugin/publish/remove` | `{ "uuid": "..." }` | Yes |
| `POST /__plugin/publish/tags` | `{ "tags": Tag[] }` | No, `404` is ignored |
| `POST /__plugin/publish/remove-tag` | `{ "tagId": 4, "uuid": "..." }` | No, `404` is ignored |

```json
{
  "page": { "id": 1201, "uuid": "...", "parent_uuid": null, "page_type": "event", "lect": "{\"date\":\"2026-05-01\"}" },
  "tags": [{ "uuid": "link-uuid", "tag_id": 4, "tag_uuid": "tag-uuid", "weight": 0, "slug": "design", "name": "Design" }],
  "tagCatalogue": [{
    "id": 4, "uuid": "tag-uuid", "name": "Design", "slug": "design", "weight": 0,
    "taxonomy_slug": "track", "parent_tag": null, "parent_uuid": null, "lect": null
  }],
  "publishedAt": "2026-04-02T10:30:00.000Z"
}
```

- **`page.lect` is a JSON-encoded string or null here**, unlike the host API,
  where it is an object. The same applies to `lect` in a tag.
- `tags` are the page's *links*. Their `uuid` identifies the link, and `tag_uuid` the tag.
  `tagCatalogue` holds the *tags* themselves.
- A target MUST find and link pages and tags by `uuid`. The ids are for targets from before
  9.12.
- `page` MAY contain further host columns, such as `creator` and `editors`.
  Plugins MUST NOT republish columns they do not recognize.
- The host MUST apply `publishLect` and `sensitiveFields` before sending, also when
  the plugin that declared them cannot be reached (5.7).
- Operations MUST be idempotent. The same `x-cms-operation-id` means the same
  operation. `publish/page` is an upsert by `uuid`, and removing an unknown
  `uuid` succeeds.
- A target that stores tags separately SHOULD implement `publish/tags`.
  Otherwise a renamed tag stays stale until its pages are published again.

### 12.1 What a target receives

`publishTarget` is a request. It does not say which pages the plugin wants, so the
admin decides, separately from any read access:

- **Page types.** The host MUST NOT send a page unless an admin approved its type,
  or all types, for this target. It MUST NOT send the tag catalogue to a target
  with no approved type.
- **Contact details.** The host MUST mask emails and phone numbers in `lect` with
  `***`, in pages and in tags, unless an admin approved them for this target. The
  page's own `name` and `slug` are sent as they are.
- **Removals.** `publish/remove` and `publish/remove-tag` MUST always be sent, even
  to a target with no approval, so that taking a page down works everywhere.

A page that no target may receive is reported as `no_publish_targets`, not as
published.

## 13. Admin UI

*Module: Admin UI.*

### 13.1 Routing

The host maps `/admin/plugins/<id>/<rest>?<query>` to
`/__plugin/admin/<rest>?<query>` with the same method and body.

- The user MUST be signed in and allowed to use this plugin before the host
  proxies anything.
- The host MUST forward only these request headers: `accept`,
  `accept-language`, `content-type`, `content-length`, `user-agent` and
  `x-requested-with`, plus those in 4.3. It MUST NOT forward cookies or
  authorization headers.
- The host MUST remove `set-cookie` from plugin responses, apply its own content
  security policy, and send `cache-control: no-store`.
- The host MUST check the content type without regard to case, and send only the
  type it checked. A response with several types is treated as its first.

| Plugin sends | Host does |
| --- | --- |
| `text/html` | Sanitizes it (13.3) and sends it as UTF-8 |
| JSON, PDF, plain text, CSV, Office files, archives, PNG, JPEG, GIF, WebP, audio, video | Passes it on |
| JavaScript | Sends it as `text/plain`. Scripts come only from approved assets (5.6) |
| SVG, XHTML, XML, an unknown type or none | Sends it with a policy that blocks scripts, such as `default-src 'none'; sandbox`. It still works as an image or a download |
- Redirects from the plugin SHOULD be paths under `/admin/plugins/<id>/`.

### 13.2 Response modes

| Mode | Plugin sends | Host does |
| --- | --- | --- |
| Document | HTML | Sanitizes and returns it |
| Fragment | HTML and `x-cms-chrome: 1` | Sanitizes it and wraps it in the admin layout |
| Client view | JSON, `x-cms-client-view: 1` and `x-cms-view-path` | Renders the JSON with the plugin's template in the browser |

| Response header | Meaning |
| --- | --- |
| `x-cms-title` | Page title, percent-encoded UTF-8 |
| `x-cms-view-path` | Starts with `/templates/` or `/sections/`, ends in `.json` or `.liquid`, contains no `..` |
| `x-cms-frame` | `1` allows framing by the same origin |
| `x-cms-permissions` | `camera` asks for camera access on this page |
| `x-cms-editor-page-id` | Joins the host's collaborative editing for that page. The plugin MUST own its type |

### 13.3 Sanitizing

The host MUST remove from plugin HTML: `<script>` elements that do not refer to
an approved asset, inline script bodies, `on*` and `srcdoc` attributes, and `javascript:`,
`vbscript:` and non-image `data:` URLs. For approved scripts and stylesheets it
MUST set the integrity hash itself.

Removing scripts is not enough on its own. HTML that is parsed, cleaned, written
out and parsed again can turn harmless text into a new script element. So:

- A host that allows scripts by a CSP nonce MUST NOT give the nonce to plugin
  templates, their data or any other plugin HTML.
- When the host adds HTML to a page and then runs its scripts, it MUST decide by its
  own list of approved assets, and set the nonce and integrity hash on the element
  it creates. It MUST NOT trust an attribute found in the HTML.
- It MUST also refuse a script of its own whose tag was taken over by an unclosed
  plugin attribute, as browsers do for nonces.

Plugins MUST NOT depend on inline scripts, inline event handlers or inline
styles. A host's policy can block all three. Put behavior and styling in
approved assets.

### 13.4 Templates

A plugin that uses client views MUST serve its templates at **both** paths:

| Path | Requested by |
| --- | --- |
| `/__plugin/admin/views/<path>` | The browser, through the admin proxy. Authenticated |
| `/__plugin/views/<path>` | The host. Public |

A JSON template lists sections in order:

```json
{
  "sections": {
    "main": { "type": "event-list", "settings": { "heading": "{{ title }}" } }
  },
  "order": ["main"]
}
```

Each `type` names `/sections/<type>.liquid`. Templates use the Liquid language:

- Output MUST be HTML-escaped by default. `| raw` opts out. An explicit
  `| escape` would escape twice.
- The response JSON is the template's data. Within a section, `section.id`,
  `section.settings` and `section.blocks` are also available.
- The host provides the filters `t` (translate a key), `l10n_number` and
  `l10n_date`, and the variables `uiLocale` and `uiDirection`. It does not provide
  its CSP nonce (13.3). If a `nonce` variable exists, it is empty.
- With `i18n: true`, translations come from `/locales/<code>.json`. Keys SHOULD
  be prefixed with the plugin id.

Templates contain no data and are cached, so they MUST NOT contain anything
confidential.

Templates are not approved like assets, so the host MUST make sure that they can
only be read as data. Through the admin proxy it MUST serve only `.json` and
`.liquid` files, only for a `trusted-ui` plugin, as `application/json` or
`text/plain`, and without passing on the plugin's response headers.

### 13.5 Forms

The host MAY add a hidden `_cms_once` field to forms to stop double submission. A
second submission with the same token answers `409` for scripted requests, or a
redirect. Plugins MUST ignore unknown form fields. A token SHOULD be released
after a `5xx`, so the user can try again. This field is on plugin pages too, so it
MUST NOT count as the proof that approvals need (6.3).

### 13.6 Field types

`fieldTypes: [{ "type": "map" }]` provides the editor control for blueprint
entries such as `"location:map"`. The plugin serves it at
`/__plugin/views/snippets/pagefield/map/basic.liquid`. Names SHOULD be prefixed
with the plugin id to avoid collisions.

### 13.7 Host pages and actions

Plugin pages link to the host's own screens and post to its actions. These paths
belong to the *Admin UI* module. They work from `trusted-ui` pages, where the
browser sends the user's session. A `sandboxed-ui` page has an opaque origin and
MUST NOT rely on them.

**Screens** (`GET`)

| Path | Shows | Query |
| --- | --- | --- |
| `/admin` | The admin home | none |
| `/admin/pages/list` | All pages | none |
| `/admin/pages/list/<type>` | Pages of one type | none |
| `/admin/pages/new` | The create form | `page_type`, `return_to` |
| `/admin/pages/<id>/edit` | The editor. A user who can only read is sent to the read view with the same query | `return_to`, `language`, `native` |
| `/admin/pages/<id>/read` | The read view | `return_to`, `language`, `native` |
| `/admin/advanced-search` | Search over all types | See below |
| `/admin/advanced-search/<type>` | Search within one type | See below |

- `native=1` asks for the host's own view where a plugin has replaced it
  (section 14). A host SHOULD accept `editor=cms` as an older spelling of it.
- Search takes numbered criteria: `search1` is the text, `path1` a field path as in
  9.10 (empty means every field) and `tags1` a comma-separated list of tag ids. Then
  `search2`, and so on. `operator` is `AND`, `OR` or `NOT`. `pagesize` is 1 to 100,
  `page` starts at 1, `order` is `ASC` or `DESC`, and `sort` is `id`, `name`,
  `slug`, `weight`, `created_at` or `updated_at`. Unknown values fall back to the
  host's defaults.

**Actions** (`POST`)

| Path | Input | Success |
| --- | --- | --- |
| `/admin/pages/<id>/publish` | `return_to` in the query | Redirect to `return_to` |
| `/admin/pages/<id>/unpublish` | `return_to` in the query | Redirect to `return_to` |
| `/admin/pages/<id>/delete` | none | Moves the page to trash, withdraws its published copy and redirects to a host page |
| `/admin/pages/batch-weight` | JSON `{ "updates": [{ "id": 1201, "weight": 5 }] }` | `{ "success": true }` |

- `batch-weight` sets the sort order of drafts. The host MUST accept at least 1000
  updates in one call and answers `400` when an id is repeated or a value is not a
  number. It applies all of them or none.
- The host MUST check the user's own permission on every action and answer `403` or
  `404` without it. `x-cms-user` lists only the plugin's permissions, so a plugin
  cannot know in advance whether the user may publish.
- The host MUST refuse an action that does not come from its own origin. A plain
  form or a same-origin `fetch` is enough.
- These actions act as the signed-in user, not as the plugin. Work that the plugin
  does itself belongs on the host API (section 9).
- A host without publishing or search answers those paths with `404`.

**`return_to`** is a percent-encoded path on the host that starts with `/admin`,
such as `/admin/plugins/events/list`. The host MUST ignore any other value and use
its admin home. The editor keeps it across saves for its back link.

**Notices.** The host can add its own parameters to the address it returns to, such
as `flash`. A host MUST NOT show text from a query as its own message unless it can
prove that it wrote it. Plugins therefore cannot set a host message this way.

**Content types.** A host that lets admins define types SHOULD offer the forms
`/admin/page_types` and `/admin/block_types`. `GET` lists the types. `POST` creates
one from the form fields `name`, `slug`, `blueprint` (JSON, see 8.3) and `weight`,
and for page types also `block_lists` and `taxonomy_lists` (both repeated). Success
is a redirect. A rejected form comes back with a `200`, so a script MUST check
`response.redirected`. The list is a page for people. A plugin that needs to know
its types reads `GET /content-meta` (9.10).

### 13.8 Shared assets and templates

**Icons.** The host serves an SVG sprite at `/assets/icons.svg`:

```html
<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
  <use href="{{ iconHrefPrefix }}#trash"></use>
</svg>
```

Client views get the sprite's address in `iconHrefPrefix`, with a cache key when the
host uses one. The host MUST define at least these symbols, drawn for a 24 by 24
view box: `arrow-left`, `calendar`, `check-circle`, `chevron-down`, `chevron-right`,
`cloud-upload`, `code`, `coins`, `document`, `download`, `duplicate`, `eye`,
`eye-off`, `folder`, `list`, `mail-check`, `menu`, `pencil-square`, `plus`,
`search`, `settings`, `tag`, `trash`, `trash-can`, `upload`, `user`, `user-group`
and `users`. A missing symbol draws nothing, so a plugin MUST NOT use an icon as a
control's only label.

**Templates.** A client view can render two kinds of host template by name. The host
MUST resolve these names itself, before it asks the plugin. The plugin does not serve
or redirect them.

| Name | Data |
| --- | --- |
| `color-tag-picker`, also `snippets/color-tag-picker` | `value`, `label`, `action`, `returnTo` |
| `snippets/pagefield/<type>/basic` | `field` with `id`, `inputName`, `label`, `value`, `placeholder` and `required` |

- `color-tag-picker` shows a color dot. With `action` it is a menu that posts `color`
  and, when given, `return_to` to that address. The colors are `red`, `orange`,
  `yellow`, `green`, `blue`, `purple`, `gray` and empty for none.
- `snippets/pagefield/<type>/basic` is the host's editor control. `inputName` is a
  field name as in section 14. The host MUST offer `picture`, and SHOULD offer the
  other types its editor supports. A type that a plugin adds through 13.6 has the
  same form of name.

**Translations.** `GET /admin/i18n/catalog/<locale>` answers one flat JSON object of
message keys and texts, including those of the plugins. Client views use it through
`t`. A script MAY fetch it. An unknown locale gets the host's default one.

**Media.** A media value in a lect can be a path on the host, such as
`/media/2026/cover.jpg`. A host with media storage MUST serve public media there
without sign-in.
A plugin that shows it on another site MUST put the host's origin in front. Uploading and
serving are in the features protocol, [section 4](cms-features-protocol.md#4-media).

**Liquid.** On pages in the admin layout, a host that renders Liquid in the browser
SHOULD expose LiquidJS as `window.liquidjs`. A plugin that needs a certain version
MUST ship its own as an approved asset.

**Styles.** Pages in the admin layout also get the host's stylesheet. This version
defines no class names, so a plugin that relies on the host's classes can look
unstyled on another host. A portable plugin ships its own approved stylesheet.

### 13.9 Presence and live editing

OPTIONAL. A host MAY show who else has a page open and which field they are in. These
paths need the user's right to that page. A plugin MUST work without them and MUST
treat any error as "nobody else is here".

| Request | Body | Response |
| --- | --- | --- |
| `GET /admin/api/presence/<id>` | none | Array of `{ user_id, user_name, user_avatar, last_seen, last_active }` |
| `POST /admin/api/presence/<id>` | `{ "lastActive": "2026-04-01T09:00:00.000Z" }` | `{ "ok": true }` |
| `DELETE /admin/api/presence/<id>` | none | `{ "ok": true }` |

A client posts about every 30 seconds while the page is open and deletes its entry
when it leaves. The host takes the user from the session, never from the body, and
drops entries that are not renewed.

`GET /admin/api/sync/<id>` opens a WebSocket. The host MUST check its `Origin`.
Messages are JSON, `path` is the name of a form field, and receivers MUST ignore
types they do not know:

| Direction | Message | Meaning |
| --- | --- | --- |
| Both | `{ "type": "focus", "path" }` | A user entered a field |
| Both | `{ "type": "blur", "path" }` | A user left it. From the host, `clearAll: true` without a `path` means all their fields |
| Both | `{ "type": "op", "path", "value", "hlc", "opId" }` | An unsaved value. The greatest `hlc` wins |
| To host | `{ "type": "sync" }` | Asks for a snapshot |
| From host | `{ "type": "snapshot", "ops": [] }` | All unsaved values, each like an `op` |
| From host | `{ "type": "reset", "entries": [] }` | Someone left without saving. Each entry has a `path` with a `value` and `hlc`, or `baseline: true` for the saved value |
| From host | `{ "type": "saved" }` | The page was saved. Current values are the new baseline |

The host adds `userId` to relayed messages, and `userName` to `focus` and `op`. `hlc`
is a string that sorts by time: `<milliseconds>.<counter>.<user id>`. A host MAY also
merge long text with further message types.

A page that sends `x-cms-editor-page-id` (13.2) does not open the socket itself. The
host's client does, and matches inputs by `name`. An input that posts under another
name states its field in `data-cms-sync-path`.

## 14. Editor, create and read views

*Module: Editor views.* A plugin can replace the host's editor for its approved
page types. These calls require granted `trusted-ui`.

| Manifest field | Request |
| --- | --- |
| `editViews` | `POST /__plugin/edit` with `mode: "edit"`. Also handles creation when `newViews` is absent |
| `newViews` | `POST /__plugin/edit` with `mode: "new"` |
| `readViews` | `POST /__plugin/read` |

Request body for `/__plugin/edit`:

```ts
{
  mode: "new" | "edit",
  action: string,                 // where the form MUST post
  backHref: string,
  language: string, uiLocale: string, uiDirection: "ltr" | "rtl",
  pageType: string,
  page: {
    id: number | "", uuid: string,  // both empty for a new page
    name: string, slug: string, pageType: string,
    weight: number, start: string | null, end: string | null,
    timezone: string | null, editors: string | null,
    lect: string                  // JSON-encoded
  },
  versions: { id: number, created_at: string, action: string }[],
  flash?: string, errors?: string[]
}
```

`/__plugin/read` receives the same context with `editHref` in place of `mode` and
`action`.

The response is a fragment or client view as in 13.2. The plugin answers `404` to
decline. On a decline, an error or an unusable response, the host MUST fall back
to its own view, so editors are never locked out.

The form posts to `action` on the host. The host saves it. The plugin does not
write the page itself.

**Page fields:** `name`, `slug`, `weight`, `start`, `end`, `timezone`,
`page_type`, `page_id`, `editors`, `tag_ids` (repeated), `language`, `return_to`.
`action` selects an operation and is empty for a plain save, or `publish`.

**Content fields:**

| Field name | Writes to |
| --- | --- |
| `@date` | Attribute `date` |
| `*venue` | Pointer `venue` |
| `.title\|en` | `title.en` |
| `.speakers[0]@email` | Attribute of a repeatable item |
| `.speakers[0].name\|en` | Localized field of a repeatable item |
| `.speakers[0]*company` | Pointer of a repeatable item |
| `.days[0].slots[1]@time` | Nested repeatables |
| `#0.body\|en` | Field of block 0 |

Repeatables nest at most two levels deep in a form. When the language suffix is
absent, the value goes to the form's `language`. A double underscore is part of the
name, so `.link__label|en` writes to `link__label.en`. The host merges the posted
content into the stored lect by the rules in 8.4. A form that shows a repeatable
MUST therefore post all of its items.

## 15. Errors, limits and retries

### 15.1 Error format

Every error from `/__cms` is JSON with a stable machine-readable code:

```json
{ "error": "code", "message": "Optional text for people" }
```

Clients MUST branch on the status and `error`, never on `message`. They MUST
treat an unknown code according to its status.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_body` | Not the expected JSON shape |
| 404 | `not_found` | No such record, or an unsupported module |
| 413 | `body_too_large` with `max_bytes` | Request too large |
| 413 | `batch_too_large` with `max` | Too many items |
| 503 | `service_mutation_unavailable`, `audit_unavailable` | The host could not complete or record the work |
| 503 | `regulated_writes_unavailable` | Writes are paused by host policy |

### 15.2 Minimum limits

A conforming host MUST accept at least these sizes. It MAY accept more, but a
portable plugin MUST NOT exceed them.

| Item | Limit |
| --- | --- |
| Manifest | 256 KiB |
| Page list | 500 per call |
| Batch create, update, delete, publish | 100 items |
| List batch | 20 queries and 500 pages |
| Duplicate, delete children | 1000 pages per call, resumable |
| Tags per page | 5000 |
| Tags per ensure call | 200 |
| Request body | 25 MiB unless stated otherwise |

### 15.3 Retries

- `4xx` answers other than `429` MUST NOT be retried unchanged.
- After a `5xx` or a timeout on a write, the outcome is **unknown**. The write may
  have been committed. A plugin MUST check before it repeats a write that is not
  idempotent.
- Safe to repeat: reads, `tags/ensure`, `taxonomies/ensure`, `PUT /state/:key`,
  `DELETE`, a charge with a `charge_id`, and an update with `if_lect`.
- Not safe to repeat blindly: `POST /pages` without an `id`, `POST
  /pages/duplicate`, and `POST /sequences/:key/next`.

## 16. Versioning and extension

This is protocol version 1. The rules for evolving it are:

- New optional fields, headers, error codes, routes and modules MAY be added
  within a version. Receivers MUST ignore fields and headers they do not know.
- Removing or changing the meaning of anything here requires a new version.
- Private manifest fields SHOULD start with `x-` followed by a vendor name, such
  as `x-acme-theme`. Private routes SHOULD be under `/__cms/x/<vendor>/` or
  `/__plugin/x/<vendor>/`.

### 16.1 The plugin states its version

The manifest field `protocolVersion` is a positive integer naming the protocol
version the plugin speaks. A missing field means 1.

- A host MUST NOT run a plugin whose version it does not support. It SHOULD tell
  the admin or the operator why.
- When a host does run a plugin, it MUST speak the version that plugin declared,
  even if the host also supports newer ones.
- A value that is not a positive integer makes the manifest invalid.

### 16.2 The host states its version

`GET /__cms/protocol` needs the headers in 4.5 and answers:

```json
{ "version": 1, "modules": ["core", "hooks", "state"] }
```

`version` is the highest version the host supports. `modules` lists what this
deployment can serve now. Names defined by this version:

`core`, `enrollment`, `hooks`, `publishing`, `admin-ui`, `editor-views`, `state`,
`sequences`, `files`, `limits`, `credits`, `audit-holds`, and `uuids` for hosts that follow
9.12.

- A host MUST list a module only if it implements it, and MUST always list
  `core`.
- A listed module can still need an approval. For example, `files` says nothing
  about which prefixes this plugin may use.
- Plugins MUST ignore names they do not know.
- Hosts that predate this route answer `404`. A plugin MUST then assume version 1
  and treat the modules as unknown, not absent.

## 17. Security considerations

**For hosts**

- *Server-side request forgery.* Plugin URLs are admin input. Apply 4.1 on every
  call, including after DNS resolution where possible.
- *Least privilege.* Check declared **and** approved scope on every request.
- *Identity takeover.* Without the binding in 6.2, a plugin could adopt another
  plugin's approvals by serving its id.
- *Changed code.* Without hash pinning, approving an asset once would approve
  everything the plugin serves there later.
- *Untrusted markup.* Treat all plugin HTML, template output and headers as
  untrusted, even from a trusted plugin. Expect cleaned HTML to change when it is
  parsed again, and never let plugin HTML see the CSP nonce (13.3).
- *Rules that live in the plugin.* What stays private must not depend on the plugin
  being online or staying honest. Keep a copy of its rules, refuse to publish
  without one, and ask an admin before weakening a label (5.7).
- *Data minimization.* Mask personal data by default and send identifiers, not
  content, in hooks. Keep labelled fields out of searches too (8.6), and send a
  publish target only what was approved for it (12.1).
- *Scripts outside approved assets.* Every other route that returns plugin bytes
  on the host's origin is a way to run an unapproved script. Apply 13.1 and 13.4
  to all of them.
- *Forged admin actions.* A plugin page needs no script to act as the admin: one
  disguised button can submit a form to a host route. Require the proof in 6.3 for
  approvals, and for any other route that hands out access, such as users, roles
  and settings: a new admin can approve the plugin. Do the same for routes that
  destroy data or lower its protection. A JSON body is not proof,
  because a host script may post JSON to an address it finds in the page. An
  approved script can read any admin page, so this does not limit one.
- *Spending on a claim.* A plugin can name any user in `x-acting-user-id`. Charge
  only a user proven by a token (10.6).

**For plugins**

- Check the secret before anything else, including before parsing `x-cms-user`.
- Keep tenants apart. Partition every cache, queue and stored record by tenant
  id.
- Never use input to choose the host URL, and never follow a redirect with the
  pairwise secret.
- Never return a stored setting or credential, not even to the host that set it.
- Check permissions on each admin action. Navigation visibility is not access
  control.
- Public endpoints need their own signatures, made with a key other than the
  pairwise secret.
- Keep credentials in the plugin platform's secret store, not in host state or
  page content.

A plugin with `trusted-ui`, approved assets or `writeTypes: ["*"]` can do great
harm. Hosts SHOULD make that plain at the moment of approval.

## Appendix A: minimal plugin

A complete server-only plugin, in standard web APIs. It labels each new event by
reading and updating it through the host API.

```js
const MANIFEST = {
  id: 'labeler',
  name: 'Labeler',
  version: '1.0.0',
  protocolVersion: 1,
  trustLevel: 'server-only',
  hooks: ['create'],
  contentTypes: { writeTypes: ['event'] },
};

function sameSecret(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i += 1) diff |= (x[i] ?? 0) ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/__plugin/manifest') return Response.json(MANIFEST);
    if (pathname !== '/__plugin/hooks/create' || request.method !== 'POST') {
      return new Response('not found', { status: 404 });
    }

    if (!env.PLUGIN_SECRET) return new Response('not configured', { status: 500 });
    if (!sameSecret(request.headers.get('x-plugin-secret') ?? '', env.PLUGIN_SECRET)) {
      return new Response('forbidden', { status: 403 });
    }

    const headers = {
      'content-type': 'application/json',
      'x-plugin-id': MANIFEST.id,
      'x-plugin-secret': env.PLUGIN_SECRET,
    };
    const { pages } = await request.json();
    for (const { id, page_type: type } of pages) {
      if (type !== 'event') continue;
      const response = await fetch(`${env.CMS_URL}/__cms/pages/${id}`, {
        method: 'PATCH',
        headers,
        redirect: 'manual',
        body: JSON.stringify({ lect: { label: 'new' }, version_action: 'labeled' }),
      });
      if (!response.ok) return new Response('update failed', { status: 502 });
    }
    return new Response(null, { status: 204 });
  },
};
```

To run it: deploy it, register its URL on the host, store the generated secret as
`PLUGIN_SECRET` and the host's canonical origin as `CMS_URL`, approve write
access to `event`, then enable it. It subscribes only to `create`, so its own
update cannot trigger it again.

## Appendix B: implementation checklists

**Core host**

- [ ] Fetches and validates manifests within the size limit (5, 5.10)
- [ ] Rejects internal plugin URLs and does not follow redirects (4.1)
- [ ] Creates one secret per plugin and compares it in constant time (4.2)
- [ ] Binds manifest ids and takes changed ids offline (6.2)
- [ ] Stores approvals and checks them on every request (6.3)
- [ ] Accepts an approval only with proof that plugin pages never receive (6.3)
- [ ] Charges only users proven by an acting token (10.6), if it has credits
- [ ] Refuses plugins that need an unsupported version and serves `/protocol` (16)
- [ ] Implements every route in section 9 with the stated error codes
- [ ] Accepts and gives uuids wherever it uses ids, if it lists `uuids` (9.12)
- [ ] Follows the core protocol, including its test vectors (8)
- [ ] Preserves stored values when a mask is written back (8.5)
- [ ] Refuses filters and searches that would give away labelled fields (8.6)
- [ ] Offers email lookup only with its own approval, a limit and a log, if at all (8.7)
- [ ] Shows real contact details only with an approval per type, and only to users who may see them (8.8)
- [ ] Sends a user's email to a plugin only with its approval, and never one that users share (8.9)
- [ ] Runs no plugin script that was not approved, whatever its type or path (13.1, 13.4)
- [ ] Keeps its CSP nonce out of plugin templates and HTML (13.3)
- [ ] Serves the host pages, actions, icons and shared templates that plugin pages use, if it has the admin UI (13.7, 13.8)
- [ ] Ignores a `return_to` outside its admin, and query text it did not write itself (13.7)
- [ ] Publishes by its own copy of a plugin's rules, and refuses types without one (5.7)
- [ ] Weakens or removes a privacy label only after an admin approves it (5.7)
- [ ] Sends publish targets only approved page types, with contact details masked (12.1)
- [ ] Answers `404` for modules it lacks (3)

**Core plugin**

- [ ] Serves a valid public manifest without secrets, with `protocolVersion` (5, 16.1)
- [ ] Rejects every other `/__plugin` route that lacks a valid secret (4.3)
- [ ] Resolves tenant, secret and host URL from one record (4.3)
- [ ] Enrolls only listed origins and never returns a setting (7.2, 7.4)
- [ ] Does not follow redirects from the host (4.1)
- [ ] Returns `acting_token` when it serves a signed-in user (4.6)
- [ ] Handles `forbidden_page_type` and missing modules clearly (3, 6.3)
- [ ] Inspects per-item `errors` in `200` batch responses (9.6)
- [ ] Names pages and tags by uuid on a host that lists `uuids` (9.12)
- [ ] Ignores empty seeded items (8.3)
- [ ] Treats write timeouts as unknown outcomes (15.3)
- [ ] Uses only host paths and shared templates listed here (13.7, 13.8), and works without presence (13.9)
- [ ] Treats a masked name or email as nobody, and refuses decisions that depend on it (8.9)

## Appendix C: reference host notes

*Informative.* These describe Worker CMS and are not requirements.

- It runs on Cloudflare Workers with D1. The protocol needs neither.
- Its implementation guide is [plugin-api.md](plugin-api.md). Where plugins load
  their templates from is covered in
  [plugin-view-loading.md](plugin-view-loading.md).
- It masks `name` in `x-cms-user` in every case, and `email` unless `identity:email`
  (8.9) is approved. People with sub-accounts share one address, so theirs stays masked.
- It supports protocol version 1 only. A plugin that needs a newer version stays
  unavailable and the reason is written to the host's log.
- It caches manifests for about 60 seconds and times out plugin calls after 15.
- It keeps its copy of a plugin's rules (5.7) in `plugin_type_rules`. The first copy is
  taken from the manifest as served then. Weaker labels are approved under Admin →
  Plugins → Page types.
- It supports the currencies `credit` and `diamond`.
- Its proof for approvals (6.3) is the form field `_cms_form` or the header
  `X-CMS-Form-Token`. Every change under `/admin/plugins-manage`, `/admin/users`,
  `/admin/roles`, `/admin/settings`, `/admin/erasure` and `/admin/audit/classes`
  needs it. Scripts read it from that response
  header on `GET /admin/plugins-manage/proposals`. It works for the whole session.
- A permitted user (8.6) has the `pii:reveal` permission. Each user can make 600
  searches of labelled fields an hour through one plugin.
- It allows 300 email lookups (8.7) an hour for each plugin, and another 300 for each
  signed-in user of it.
- It masks emails, phones and the names beside them by the name of the field, and
  labelled fields by their label. Only labelled fields are kept out of searches.
  Form settings are not masked by name: those that start with `label_`, such as
  `label_email`, and the switch `require_email`.
- Publishing approvals are under Plugins, on the plugin's page types screen.
- Where it masks contact details, it also masks the names stored beside them, such
  as `first_name`.
- `batch-weight` (13.7) accepts 5000 updates. The delete action always returns to the
  admin home. It signs its notices for the user they were written for.
- Its stylesheet is built with Tailwind and holds only the classes its own screens use.
- Presence entries (13.9) end after 10 minutes without renewal. Long text is merged
  with Yjs, through the messages `text-sync` and `text-update`.
- It also accepts compiled section templates listed in `assets` under
  `/assets/sections/`. Portable plugins should ship Liquid sections.
- Besides the records of the types in `submissionTypes` (5.7), it still imports every
  record with a negative `id`, whatever its type is.
- It lists `uuids` and replaces the ids in stored pointers (9.12) from its timer, at most
  10 pages each time. When it has looked at every page, it starts again a day later. For a
  plugin that is disabled or does not answer, it cannot see `uuids: true`, so the page
  types of that plugin wait. A plugin that may use every type holds all of them. The
  host's log names the types and the plugins. It does not replace ids in older versions or
  in the trash.
