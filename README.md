# worker-cms
Content management system on Workers

## Features

- **OAuth 2.1** login via Eventuai, GitHub, Google, Microsoft, or Apple with PKCE (Proof Key for Code Exchange); Apple ID tokens are signature- and nonce-verified
- **Dual JWT** security – short-lived access tokens (15 min) + rotatable refresh tokens (7 days, terminated after 8 idle hours by default) stored as httpOnly cookies; refresh tokens are hashed and stored in D1 for revocation
- **Capability-based access** – routes enforce granular permissions resolved from built-in or custom roles; delegated user/role managers cannot grant authority they do not already hold
- **Separated D1 content stores** – the CMS database keeps auth, sessions, draft, trash, taxonomy, and media metadata; the published database keeps only live content (pages, tag links and the tag catalogue) for public reads. Both call the page tables `pages` / `page_tags` — same name, same shape — so a published database can serve as the next host's working set; this repo disambiguates by binding (`DB.pages` vs `PUBLISHED_DB.pages`)
- **Page versioning** – `pages.lect` is the working copy and the single source of truth for a draft; every save appends a `page_versions` row. The log is an append-only backup: the newest row mirrors `pages.lect`, older rows are restore candidates. There is deliberately no current-version pointer
- **Live collaborative editing** – Markdown richtext fields use a Yjs `Y.Text`
  sequence CRDT, so concurrent character-level edits merge; ordinary form
  fields use explicit field-level LWW registers. `PageSyncDO` persists both
  overlays plus editor presence in Durable Object SQLite and clears them on save.
- **Private R2 media uploads** – picture fields upload to a private R2 bucket and are served back through the Worker at `/media/...`
- **Tailwind CSS + VanillaJS** admin UI rendered from Liquid views; the rich-text field keeps a contenteditable preview, its Markdown source, and the submitted HTML in sync (`marked` + `turndown`, bundled by esbuild)
- **Plugins** – extend the CMS with separate Worker plugins (lifecycle hooks, content types, fields/blocks, admin pages, publish targets). See [Plugins](#plugins).
- **Pluggable publish targets** – publishing fans out to one or more adapters: the published D1 database (default), static JSON in an R2 bucket, or any plugin Worker (IPFS, webhooks, search indexes). See [Publish targets](#publish-targets).
- **Credits & diamonds** – two independent per-user currencies that meter chargeable plugin actions; atomic, overdraft-proof, ledger-audited, each with admin grants, user-to-user transfers, and a shared site-wide pool that covers users who run out. See [Credits](#credits).
- **Self-hosting** – runs off Cloudflare under Miniflare or standalone workerd, or as a Docker image (`ghcr.io/lionrockjs/0xcms`, amd64 and arm64). See [Docker](#docker).

---

## Quick start

### 1. Install dependencies

```bash
npm install
```

For a local Wrangler instance, run `npm run setup` and accept **Set up this
clone for local development with Wrangler?** on a fresh setup. The wizard
creates `wrangler.toml` from the example, sets the localhost origin and callback in the
gitignored `.dev.vars`, generates a signing key if needed, and applies the D1
migrations for the enabled databases. It also offers to set up OAuth sign-in:
register `http://localhost:8787/auth/callback` with each provider, then enter
the providers, client IDs, and secrets, which go to `.dev.vars`. Then run
`npm run dev` and open **http://localhost:8787**.

If you already have `wrangler.toml`, choose **continue** to create or complete
`.dev.vars` with your existing settings. The wizard keeps `wrangler.toml`,
generates a local signing key if needed, and offers the same OAuth provider
setup as a fresh local setup. Providers and client IDs already in `.dev.vars`
or `wrangler.toml` are shown as defaults you can keep, change, or drop. Standard Wrangler development defaults to
`http://localhost:8787` when the existing config has a public origin. Use
`npm run setup -- --local` to reuse that public origin for local hosting.

Choose **start over** to save the previous config files under
`.wrangler/setup-backup-*/` and open the fresh setup wizard. Local database
files and Cloudflare resources are preserved.

Decline the Wrangler development option to open the full hosting wizard.
It interactively configures resources, migrations, OAuth, and the
default timezone for new page schedules. It can also grant the first
administrator role on sign-in. When the plugins feature is enabled, setup
offers an optional private R2 cache for plugin views
(`PLUGIN_VIEWS_BUCKET`, named `<namespace>-plugin-views` by default). To do them by hand, start
this clone's config from the template. `wrangler.toml` is gitignored, so each
clone keeps its own and a pull never overwrites it:

```bash
cp wrangler.example.toml wrangler.toml
```

### 2. Create the D1 databases

```bash
npx wrangler d1 create cms
npx wrangler d1 create cms-published
```

Copy the `database_id` values printed by the commands into `wrangler.toml`:

- `cms` -> `DB`
- `cms-published` -> `PUBLISHED_DB`

`DB` is the private CMS/admin database. It stores users, sessions, drafts,
trash, taxonomy, page versions, and media metadata.

`PUBLISHED_DB` is the published-content database. It stores the `pages`,
`page_tags` and `tags` rows used by public readers — the `tags` catalogue is
mirrored from `DB.tags` by the publish path, so a reader can resolve a tag link
to a name and a grouping without the CMS database. A separate public Worker can be
deployed with only this binding, so it has no access to CMS users, sessions,
drafts, or trash.

For an existing deployment, keep the existing `DB` binding and create the new
`PUBLISHED_DB`. Rows are not moved automatically; publish the pages again, or
copy the current published rows into `cms-published`.

> **Breaking rename (August 2026).** `draft_pages` → `pages`,
> `draft_page_tags` → `page_tags` in `DB`, and `live_pages` → `pages`,
> `live_page_tags` → `page_tags` in `PUBLISHED_DB`. The generated baselines
> below create the new names; a database created before the rename must be
> migrated by hand (`ALTER TABLE ... RENAME TO ...` plus its indexes and
> triggers) before deploying a Worker that reads them. Since both bindings now
> use the same table name, a query aimed at the wrong binding no longer fails
> loudly — check the binding first when page reads or writes land somewhere
> unexpected. An upgraded CMS database may also still carry legacy `live_*`
> tables; current routes ignore them and use `PUBLISHED_DB` instead.

### 3. Run migrations

```bash
npm run build:migrations
npx wrangler d1 migrations apply cms
npx wrangler d1 migrations apply cms-published
```

For local development, the checked-in script applies both local databases:

```bash
npm run db:migrate
```

For a deployed site, name its Wrangler config explicitly:

```bash
npm run db:migrate:remote -- -c wrangler.production.toml
```

This prints the target Worker and databases, applies `DB` (and `PUBLISHED_DB`
with the publish feature) after Wrangler's confirmation, and records the run in
`.audit/privileged-utilities.jsonl`. Deploy, remote migration and the remote
schema check have no default target (ISO 27001 A.8.18); each use appends a
started and a finished entry with the operator, commit, target, config digest
and option names, never option values. Setup's remote steps are recorded the
same way. Keep the file with the release record; the Cloudflare account audit
log is the provider-side record.

The `cms` migrations create auth tables plus draft, trash, taxonomy,
versioning, media tables, and (with the `jobs` feature installed) the
`admin_jobs` table for durable background admin actions such as long plugin
duplicate/delete requests. The `cms-published` migrations create only the three
published content tables (`pages`, `page_tags`, `tags`). They do not
automatically import rows from other D1 databases.

The baseline migrations are generated from the `schema.sql` fragments beside
the code they belong to — edit those, not `migrations/*.sql`, and run
`npm run build:migrations`. See [Feature profiles](#feature-profiles) for
choosing which features a deployment installs.

#### Schema changes

While the CMS is in alpha, a change to a core table goes into its `schema.sql`
fragment, and so into the regenerated baseline, and nowhere else. There are no
hand-applied upgrade files. A database created before the change does not get
it from `wrangler d1 migrations apply`, because it has already recorded
`0001`: recreate that database, or apply the change to it by hand, before
deploying code that needs it. The code fails closed (sign-in included) on a
missing table or column.

`0027_data_class_levels.sql` makes room for the `confidential` and `spi` data
classes. Deploy right after applying it: on a site with classified content, the
old code refuses classified reads, publishing and public media until then. See
[Upgrade to four classes](docs/audit/runbooks/sensitivity-floors.md#upgrade-to-four-classes).

`npm run check:schema -- -c <wrangler config>` reads each database's schema
(one read-only query, no rows) and lists what is missing compared with this
clone's baseline; add `--local` for the local databases, where `-c` defaults
to `wrangler.toml`. A remote check needs `-c`. `npm run deploy` runs
it last and refuses to deploy onto a database that is missing something.

#### Existing-installation release check

From the release candidate checkout, look up the currently deployed Worker's
Git commit in its version tag and run the upgrade drill from that commit:

```bash
npm run check:upgrade -- --from <deployed-commit>
```

Repeat for each distinct deployed revision you plan to upgrade. The drill
lists numbered migrations for the private and published databases in apply
order, checks that both upgraded schemas match a fresh install, and reports
rollback hazards for review. A mismatch means the numbered migrations alone
cannot bring that revision up to date. Use the reported differences to plan
the database changes before deploying.

The drill reconstructs the old revision in local SQLite. Check the actual
target databases with `npm run check:schema -- -c <wrangler config>` after
applying any required database changes. Use the same Wrangler config for the
check and the deploy.

### 4. Create and bind the private R2 media bucket

Picture fields upload files to the `MEDIA_BUCKET` R2 binding. R2 buckets are not public by default; this CMS keeps the bucket private and serves objects through the Worker at `/media/<key>`.

Create the bucket:

```bash
npx wrangler r2 bucket create worker-cms-media
```

Bind it in `wrangler.toml`:

```toml
[[r2_buckets]]
binding = "MEDIA_BUCKET"
bucket_name = "worker-cms-media"
```

`wrangler.example.toml` already contains this binding. If you choose another bucket name, update both the create command and `bucket_name`.

The editor and plugin file API accept up to **25 MiB per file** by default.
Set `MAX_UPLOAD_MB=50` in `.env` for standalone workerd, `cms.env` for Docker,
or `.dev.vars` for local Wrangler development. For a deployed Worker, set
`MAX_UPLOAD_MB = "50"` under `[vars]` in the target Wrangler configuration.
Restart or redeploy to apply changes. Missing or invalid values fall back to
25 MiB. Use a positive whole number of MiB.

The editor limits the entire multipart request to the per-file limit plus
7 MiB. If you raise the limit, check the proxy and hosting limits too.
The sample nginx config sets `client_max_body_size 30m`. For a 50 MiB file
limit, use `57m` to allow the full editor request.

A settings import applies **25 changes per request** by default, and the page
sends requests until none are left. Set `MAX_IMPORT_CHANGES` in the same places
to change that: lower it if imports reach the Cloudflare Worker limits, or raise
it on a self-hosted CMS. Missing or invalid values fall back to 25.

This `/admin/upload` endpoint is the signed-in editor workflow: it validates
browser image uploads and records `media_files` metadata. Plugin Workers use
the separate authenticated `/__cms/files` API documented below when they need
generic host-owned binary storage.

If uploads return a Cloudflare challenge page such as `Just a moment... Enable JavaScript and cookies to continue`, create a narrow Cloudflare skip rule for the authenticated upload endpoint. The Worker still requires a valid CMS session and editor role before writing to R2.

In the Cloudflare dashboard:

1. Go to **Security rules** or **Security > WAF > Custom rules**.
2. Create a custom rule named `Skip CMS upload challenge`.
3. Use this expression:
   ```text
(http.host eq "cms.eventuai.com" and http.request.uri.path eq "/admin/upload" and http.request.method eq "POST")
   ```
4. Set **Action** to **Skip**.
5. Select the product that appears in **Security > Events** for the failed upload, commonly **All managed rules**, **All Super Bot Fight Mode rules**, **Browser Integrity Check**, or **Security Level**.
6. Save the rule and retry the upload.

Cloudflare Bot Fight Mode on the Free plan cannot be skipped by a custom rule. If Security Events shows Bot Fight Mode, disable Bot Fight Mode for the zone or move to Super Bot Fight Mode/Bot Management so this endpoint can be exempted.

The page editor uses a Worker-owned preview route for picture field thumbnails:

```text
/media-preview/<key>
```

It reads the object from R2 and resizes it to a 100×100 WebP square through the
Cloudflare **Images binding**, then caches the result:

```toml
[images]
binding = "IMAGES"
```

The binding works on `workers.dev` — no zone, custom domain, or **Images >
Transformations** zone setting required. The route serves the original
`/media/<key>` object instead whenever the transform cannot or should not run:
no `IMAGES` binding, a missing object, a non-image content type, an input over
20 MB, or a decode failure. Remove the binding to always serve full-size
originals.

#### Optional: the audit archive bucket

The `audit` feature's cron sweep seals audit events to R2 as gzipped NDJSON and
is also the only thing that **prunes** them from D1. Without the bucket the
audit log is still written and still queryable at `/admin/audit` — it is just
never archived or trimmed, so `audit_events` grows for the life of the
deployment.

`npm run setup` offers to create it. By hand:

```bash
npx wrangler r2 bucket create worker-cms-audit
```

Then uncomment the binding `wrangler.toml` ships commented out:

```toml
[[r2_buckets]]
binding = "AUDIT_BUCKET"
bucket_name = "worker-cms-audit"
```

It ships commented out on purpose: an active binding to a bucket that does not
exist fails the deploy, and the sweep is inert without one — so unset is safe
rather than silently lossy. Enable **Object Lock** on the bucket if the
retention has to be one an operator cannot shorten; the seal chain makes
tampering detectable, Object Lock makes it impossible.

Self-hosted with Docker, set `AUDIT_BUCKET_NAME=worker-cms-audit` in `cms.env`
instead: the container binds `AUDIT_BUCKET` to a local bucket of that name in
the data volume, without editing `wrangler.toml`. A local bucket sits on the
same disk as the database and has no Object Lock, so it bounds the database's
size rather than protecting the trail; `docker/d1-snapshot.sh` copies its
segments into each nightly snapshot.

### 5. Configure secrets

```bash
# Random 32-byte secret for signing JWTs – e.g. openssl rand -hex 32
npx wrangler secret put JWT_SECRET
```

Then add a secret for each provider you enable (see step 6).

Create a `.dev.vars` file for local development (see `.dev.vars.example`).

### 6. Enable OAuth providers

For an existing Cloudflare Worker, run `npm run upgrade` from the checkout
whose `wrangler.toml` names that Worker. The wizard reads the deployed callback
URL and provider list, then prompts for the new provider's credentials.
It applies the OAuth variables and secret together through the
[Worker settings API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/script_and_version_settings/methods/edit/)
without building or uploading Worker code. After Cloudflare accepts the update,
the wizard saves the provider list and public settings in `wrangler.toml`.
Sign in with `npx wrangler login` or use a Cloudflare API token with Workers
Scripts Write permission. If the credentials can access multiple accounts,
select one with `account_id` in `wrangler.toml` or `CLOUDFLARE_ACCOUNT_ID`.

Set `ENABLED_PROVIDERS` in `wrangler.toml` to a comma-separated list of the
providers you want to offer on the login page when configuring them manually:

```toml
ENABLED_PROVIDERS = "eventuai,github,google,microsoft,apple"
```

Users will see one sign-in button per listed provider, in that order.
Add the Client ID and secret for every provider you enable.

To link an additional OAuth provider to the same CMS account, sign in first,
then start that provider's flow from the profile page (or use
`/auth/start?provider=google&link=1`).
The callback attaches the new provider identity to the current user; it will
not silently merge logged-out accounts just because their emails match.

#### Eventuai (self-hosted OAuth worker)

1. Register the CMS as a client on your OAuth worker — see the OAuth worker README for the `POST /admin/setup-clients` call.
2. Copy the generated `clientId` into `wrangler.toml`:
   ```toml
   EVENTUAI_CLIENT_ID = "<client-id>"
   ```
3. Store the matching secret:
   ```bash
   npx wrangler secret put EVENTUAI_CLIENT_SECRET
   ```

#### GitHub

1. Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Set **Authorization callback URL** to your `OAUTH_REDIRECT_URI` (e.g. `https://cms.example.com/auth/callback`).
3. Copy the **Client ID** into `wrangler.toml`:
   ```toml
   GITHUB_CLIENT_ID = "<client-id>"
   ```
4. Generate a **Client Secret** and store it:
   ```bash
   npx wrangler secret put GITHUB_CLIENT_SECRET
   ```

#### Google

1. Open [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services → Credentials**.
2. Click **Create Credentials → OAuth 2.0 Client ID** (type: *Web application*).
3. Add your `OAUTH_REDIRECT_URI` as an authorised redirect URI.
4. Copy the **Client ID** into `wrangler.toml`:
   ```toml
   GOOGLE_CLIENT_ID = "<client-id>"
   ```
5. Store the **Client Secret**:
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

#### Microsoft

1. Open **Microsoft Entra admin center → App registrations → New registration**.
2. Add your `OAUTH_REDIRECT_URI` as a web redirect URI.
3. Copy the **Application (client) ID** into `wrangler.toml`:
   ```toml
   MICROSOFT_CLIENT_ID = "<client-id>"
   ```
4. Optionally set `MICROSOFT_TENANT` to `common`, `organizations`, `consumers`, or a tenant ID/domain. It defaults to `common`.
5. Store the client secret:
   ```bash
   npx wrangler secret put MICROSOFT_CLIENT_SECRET
   ```

#### Apple

1. In Apple Developer, configure **Sign in with Apple** for your Services ID.
2. Add your `OAUTH_REDIRECT_URI` as a return URL.
3. Copy the Services ID into `wrangler.toml`:
   ```toml
   APPLE_CLIENT_ID = "<services-id>"
   ```
4. Apple has no static client secret. `APPLE_CLIENT_SECRET` is an ES256 JWT
   signed with the `.p8` key from
   [Keys](https://developer.apple.com/account/resources/authkeys/list). `npm run setup`
   asks for the key file, key ID, and team ID and uploads the signed JWT for you.
   To mint one outside the wizard:
   ```bash
   npm run apple:client-secret -- \
     --key-file ./AuthKey_XXXXXXXXXX.p8 \
     --team-id <team-id> \
     --client-id <services-id>
   npx wrangler secret put APPLE_CLIENT_SECRET
   ```
   `--key-id` defaults to the ID in the `AuthKey_<key-id>.p8` filename. Apple caps
   the lifetime at six months (`--expires-in-days`, default 180), so re-run this
   and re-upload the secret before it expires or Apple sign-in starts failing.

> **Note:** New accounts default to `viewer`, regardless of the OAuth provider's
> role claims. Predefine initial roles as described below, or promote the first
> account with the SQL command in step 7.

### 7. Set the first user's role

`npm run setup` and `npm run setup -- --local` can grant `admin` on account
creation. Choose an enabled OAuth provider and enter its stable account subject
(`sub`), or the numeric user ID for GitHub. For Google and Apple you can enter
the account's email instead, which matches when the provider reports it as
verified. The wizard saves the grant in
`.dev.vars` for local setup or uploads it after a Cloudflare deployment. Local
setup keeps existing grants in `.dev.vars`. For Cloudflare, accepting the prompt
replaces the existing `INITIAL_USER_ROLES` secret if one is set.

To grant roles on first sign-in, set the optional `INITIAL_USER_ROLES` secret
to a JSON array before the user creates their account:

```json
[
  { "provider": "eventuai", "providerUserId": "your-provider-user-id", "roles": ["admin"] },
  { "provider": "google", "email": "writer@example.com", "roles": ["editor", "moderator"] }
]
```

Upload the JSON with `npx wrangler secret put INITIAL_USER_ROLES`. For local
development, put the JSON on one line in the gitignored `.dev.vars` file (see
`.dev.vars.example`). Keep personal identities out of committed configuration.

Each entry requires a supported `provider`, exactly one of `providerUserId` or
`email`, and a nonempty `roles` array. `providerUserId` is the exact, case-sensitive
OAuth subject (`sub`), or GitHub numeric user ID represented as a string; it is
not a username or the CMS user ID. Email matching trims whitespace, ignores case,
and requires the provider's affirmative `email_verified` claim. Google and Apple
support this claim; Eventuai currently reports it as false. GitHub's `/user`
response and Microsoft profile email do not provide trusted verification for
this purpose, so use `providerUserId` for them. Google email verification can
reflect past ownership of a third-party mailbox; prefer a stable provider ID
for privileged grants, especially outside Gmail or Google Workspace.

Matching entries contribute the union of their roles. Built-in roles and existing
custom role slugs are accepted. Malformed configuration or a missing matched
custom role refuses new-account creation without issuing a session. Unset, empty,
or unmatched configuration uses `viewer`. `ALLOWED_EMAIL_DOMAINS` still controls
registration eligibility independently; initial roles do not bypass it.

The configured roles and their audit evidence commit with account creation.
Later sign-ins preserve the stored roles, including a demotion to `viewer`.
Adding an existing user to this setting does not promote them; use Users
administration for existing accounts. Removing an entry does not revoke a grant
already applied. This works without the optional Users/Roles admin feature.

To promote an account created without a grant, update its role to `admin` in the CMS database. Multiple roles can be stored as a comma-separated list, for example `admin,viewer`. A direct database change bypasses the audit log, so record who made it and when in your change record:

```bash
npx wrangler d1 execute cms --remote \
  --command "UPDATE users SET role='admin,viewer' WHERE email='you@example.com'"
```

#### Pending users

Apply the admin DB migrations through `0023_pending_users.sql` before updating
the Worker. With the users-roles feature enabled, administrators can open
**Admin → Users → Pending users** to reserve roles for a new account, import
a UTF-8 CSV, or revoke an unclaimed entry. Existing users keep their assigned
roles. Create custom roles first. Use the role slug, not its display label.

```csv
email,name,roles,provider,provider_user_id,tenant_id,expires_at
amy@example.invalid,Amy,staff,microsoft,11111111-1111-4111-8111-111111111111,,
peter@example.invalid,Peter,"staff,manager",microsoft,22222222-2222-4222-8222-222222222222,33333333-3333-4333-8333-333333333333,
sam@example.invalid,Sam,editor,google,,,
dev@example.invalid,Developer,editor,github,12345,,
```

Only `email` and `roles` are required columns. A blank provider inherits the
provider selected on the form. Select **Microsoft** for a staff email list
without a provider column. Upload up to 500 rows / 500 KiB, one record per
line. Quote commas and double any embedded quotes. An invalid row or duplicate
rejects the entire batch. Dates use YYYY-MM-DD and expire at 00:00 UTC that day.
Revoke an expired or incorrect entry before replacing it.

- **Microsoft** supports `MICROSOFT_TENANT = "common"`. Supply the Entra
  object GUID (Graph user `id`) as `provider_user_id`. Optionally add
  `tenant_id` to restrict that entry to a specific tenant GUID. Each supplied
  ID must match signed claims and the profile email must match the entry.
  For tenant-scoped email matching without object IDs, set
  `MICROSOFT_PENDING_EMAIL = "true"` and enter the client's tenant GUID once
  on the import form. The CSV then needs only `email` and `roles` with Microsoft
  selected. An explicit `tenant_id` on a row overrides the form default.
  A configured single-tenant GUID remains the default for that deployment.
  A Microsoft entry with neither ID is rejected. Revoke stale reservations
  when addresses change or staff leave.
- **Google** and **Apple** accept a verified email or an exact OpenID `sub`.
  For Apple, enter the address shared with this app, including a relay address
  if applicable. Prefer IDs for Google accounts using third-party mailboxes.
- **GitHub** uses the numeric user ID. Email matching uses the verified primary
  address from the authenticated emails endpoint with the `user:email` scope.
- **any** accepts verified Google, Apple or GitHub email only. Select one
  provider when supplying an ID. All pinned entries require the email to match
  too. The built-in `admin` role requires a provider ID. Pin sensitive custom
  roles as well.

The list grants roles. It does not close registration. Normal domain restrictions
still apply. An unlisted user follows the usual `INITIAL_USER_ROLES` or viewer
path. A reserved email with the wrong provider, ID or verification state, or
an expired entry, blocks signup. Revocation releases that reservation.
A matching entry takes precedence over the deployment's initial role settings.
The account, linked OAuth identity, pending claim and creation audit evidence
commit together. Import and revocation are audited. Claimed and revoked records
remain in the private database for review. Later logins use the linked OAuth
identity. Manage subsequent access under **Users**.

#### Page access

Open **Page access** from the built-in page editor. For pages with a custom
editor, append `?native=1` to the edit URL to open the built-in editor.
The creator starts as owner,
and the owner or a site admin can transfer ownership. New pages created in the
CMS editor start at `600`. Existing pages continue to use site-wide roles
until the owner or a site admin selects **Enable page access**. Previous editor
labels can be reviewed and converted during enrollment.

The three digits represent the owner, members of one selected CMS role, and
other signed-in users. Use `0` for no access, `4` for read, and `6` for read
and edit. **Add user** grants read and edit on that page. Publishing and deleting
also require their site-wide capability. The page policy applies to drafts and
survives trash and restore. Published visibility follows the publish workflow.
Pages with page access enabled use the built-in editor and are excluded from
plugin service requests and lifecycle hooks.

Permissions are stored in their own tables, not in the page's `lect`; see
[docs/page-access.md](docs/page-access.md) for why.

Apply `migrations/0008_page_access.sql` to the private CMS database before deploying
this version. The published database schema is unchanged.

### 8. Run locally

```bash
npm run dev
```

Visit **http://localhost:8787** → redirects to the login page.

#### Self-hosting on this machine (workerd)

`scripts/build-workerd.mjs` builds the bundle and writes a standalone
`config.capnp` using the installed Miniflare binding implementations, then
exits. `scripts/workerd.sh` serves that config on plain workerd, with no Node or
Miniflare process left resident:

```bash
npm run selfhost:build   # build and bundle, then write config.capnp
npm run selfhost         # serve it on http://127.0.0.1:8787
```

`node scripts/build-workerd.mjs --no-bundle` rewrites the config from the last
bundle without rebuilding. The generator reads `wrangler.toml`, `.dev.vars`, and
`.env` (`HOST` and `PORT`, default `127.0.0.1:8787`; `CRON_PORT`, default
`8788`; `RESIZE_PORT`, `LOCAL_PLUGIN_ROUTES`, `PLUGIN_VIEWS_DIR`); variables
already set in the shell win. The config embeds the bundle, bindings, local
secrets, and absolute file/state paths; it is written with private permissions
and ignored by Git. Regenerate it after changing code, bindings, secrets, or
server settings, then restart `scripts/workerd.sh` (`SIGUSR2` restarts workerd
in place). Keep the installed `node_modules/workerd` package for its binary and
configuration schema.

D1, R2, Durable Objects, queues, rate limits, and disk-backed views run within
workerd. State uses `.wrangler/state/v3`, shared with `npm run dev`; stop that
before running this. Apply the local database migrations with
`npm run db:migrate` before the first run. Queue messages are held in memory and
do not survive a restart. Plain workerd has no Images binding: with
`RESIZE_PORT` set at build time, `IMAGE_RESIZER` is bound to
[docker/resize.mjs](docker/resize.mjs) on that port, and `scripts/workerd.sh`
runs it when the same `RESIZE_PORT` is in its environment; without it, media
previews serve the originals.

Workerd does not fire Wrangler cron triggers itself. The generator adds a
loopback-only socket on `CRON_PORT` that runs every configured cron handler on
POST, and `scripts/workerd.sh` POSTs to it every `CRON_SECONDS` (default 300,
matching the `*/5 * * * *` trigger; `0` turns it off, for example to use the
system crontab instead). `scripts/workerd.sh` reads `CRON_PORT`, `CRON_SECONDS`
and `RESIZE_PORT` from its environment, not from `.env`, so under systemd pass
`.env` as an `EnvironmentFile`.

To serve a public domain from this machine, run `npm run setup -- --local` (or
answer yes to "Run it on this machine") and enter the https origin, for example
`https://cms.example.com`. This writes `CANONICAL_ORIGIN` and `OAUTH_REDIRECT_URI`
to `.dev.vars`. When `CANONICAL_ORIGIN` is not localhost, the generated config
rewrites each request to that origin, so the Worker behaves as it does on
Cloudflare (https, `__Host-` cookies, canonical-host and Origin checks). Put a
tunnel or reverse proxy in front that terminates HTTPS, forwards the domain to
`127.0.0.1:8787`, and sends the client address as `CF-Connecting-IP`. Cloudflare
Tunnel does this already; with nginx, add
`proxy_set_header CF-Connecting-IP $remote_addr;`. Without it, every visitor
shares one sign-in rate limit. Keep the port reachable only from the proxy.

For local plugin view files, set `PLUGIN_VIEWS_DIR` in the server `.env` and
regenerate. Plugins → Edit → View loading → Local files includes directory and
Nginx examples; see [plugin view loading](docs/plugin-view-loading.md). Nginx
delivery is optional: set `PLUGIN_VIEWS_NGINX=true` only after installing its
internal file location.

The generator uses Miniflare's debug configuration export and validates the
expected service layout; recheck this path when upgrading Miniflare/Wrangler.

#### Docker

The [Dockerfile](Dockerfile) runs the CMS on plain workerd in one container. The
image holds only the built bundle (`dist/`), the migrations, `wrangler.toml`,
`cms.features.json`, the self-host scripts and Wrangler (which brings Miniflare
and workerd); no source code ships in it. A [workflow](.github/workflows/docker.yml) publishes it for
`linux/amd64` and `linux/arm64` on every push to `development` and `main`,
once the commit passes CI:

| Tag | Meaning |
| --- | --- |
| `ghcr.io/lionrockjs/0xcms:development` | The newest build of `development`; what `compose.yaml` pulls by default |
| `ghcr.io/lionrockjs/0xcms:latest` | The newest build of `main`, so each merged pull request |
| `ghcr.io/lionrockjs/0xcms:sha-<commit>` | That exact build. It never moves, so pin or roll back to it |

The published image is built from `wrangler.example.toml` and the committed
`cms.features.json`. A local `--build` uses this clone's `wrangler.toml`
instead, so its non-secret vars end up in that image.

**Setup.** Put the compose settings in `.env` next to `compose.yaml`, and the
Worker secrets in `cms.env` (both gitignored):

```bash
echo 'BASE_URL=https://cms.example.com' > .env
cp cms.env.example cms.env && chmod 600 cms.env
```

`BASE_URL` is the origin browsers use. At start the entrypoint derives
`CANONICAL_ORIGIN` and `OAUTH_REDIRECT_URI` (`<BASE_URL>/auth/callback`) from it,
so one image serves any host. Optional compose settings: `CMS_TAG` (image tag,
default `development`), `CMS_PORT` (host port, default `8787`),
`CMS_MEMORY_LIMIT` (hard memory cap, default `1g`; past it the CMS is killed
and restarted) and `LOCAL_PLUGIN_ROUTES` (plugins on the same host registered as `http://localhost:<port>`, for example
`localhost:8790=host.docker.internal:8790`; see
[Plugins on the same host](docs/install/raspberry-pi.md#plugins-on-the-same-host)).

**Runtime.** At start, Node writes a standalone config with
[scripts/build-workerd.mjs](scripts/build-workerd.mjs) and exits, and
[scripts/workerd.sh](scripts/workerd.sh) keeps workerd running without
Miniflare (see [Self-hosting on this machine](#self-hosting-on-this-machine-workerd)).
It also runs the scheduled jobs and restarts workerd in place on `SIGUSR2`.
Plain workerd has no Images binding, so [docker/resize.mjs](docker/resize.mjs),
a small Node server that loads `sharp` on first use, resizes media previews
behind the `IMAGE_RESIZER` binding; `RESIZE_PORT=0` turns it off, and previews
then fall back to the originals, as they do whenever the resizer fails. On a
Raspberry Pi 4 the container idles at about 80 MiB (about 110 MiB once previews
have been resized). The `CMS_RUNTIME` setting and the Miniflare runtime
(`server.mjs`) are gone; a leftover `CMS_RUNTIME` in `.env` is ignored.

In `cms.env`, set `JWT_SECRET` (the container refuses to start without it), then
uncomment `ENABLED_PROVIDERS` and the credentials for each provider. The file
links each provider's registration page and says which reject `.local`
callbacks (Google and Apple). It also takes `INITIAL_USER_ROLES` and
`ALLOWED_EMAIL_DOMAINS`, as in [steps 6–7](#6-enable-oauth-providers). The
container reads these from its environment (`CLOUDFLARE_INCLUDE_PROCESS_ENV`), not
from `.dev.vars`.

**Run.**

```bash
docker compose pull && docker compose up -d
```

Build from this checkout instead of pulling:

```bash
docker compose up -d --build
```

After editing `cms.env`, apply it without a rebuild:

```bash
docker compose up -d --force-recreate
```

On every start the entrypoint applies the D1 migrations to `DB` (and to
`PUBLISHED_DB` when the `publish` feature is on), then serves. D1, R2, Durable
Objects and queue state live in the `cms-state` volume (`/app/.wrangler/state`),
so they survive updates and recreation; back up that volume.
`scripts/workerd.sh` fires the cron triggers every `CRON_SECONDS` (default 300).

**Operations.** Four scripts run on the host, from the checkout:

| Script | Does |
| --- | --- |
| [docker/update.sh](docker/update.sh) | Pulls the checkout and the image, recreates the container only if the image changed, waits until the CMS answers, and prints the commits it moved between |
| [docker/d1-snapshot.sh](docker/d1-snapshot.sh) | Copies the live D1 databases to standalone SQLite files in a dated folder (`VACUUM INTO`, CMS keeps running) and deletes snapshots older than 30 days; for a nightly cron job |
| [docker/memory-check.sh](docker/memory-check.sh) | Once the container uses 720 MiB, sends `SIGUSR2`, which makes `scripts/workerd.sh` replace its workerd runtime in place (serving again in seconds, container kept); at most once per 15 minutes; for a cron job every 5 minutes |
| [docker/audit-rules.sh](docker/audit-rules.sh) | Prints auditd rules that record people opening the data volume, the snapshots or `cms.env` on the host; with [docker/audit/](docker/audit/), see [host database access logging](docs/audit/runbooks/host-database-access-logging.md) |

[docs/install/raspberry-pi.md](docs/install/raspberry-pi.md) sets all of this up on a
Raspberry Pi running Ubuntu, including the crontab, nginx and a self-signed
certificate for `https://cms.local`.

**Reverse proxy.** `compose.yaml` publishes the port on `127.0.0.1` only, because
Docker's published ports bypass the host firewall. Put an HTTPS proxy on the
same host in front of it. [docker/nginx/cms.conf](docker/nginx/cms.conf) is a
working nginx config for `cms.local`: it redirects HTTP to HTTPS, raises the
body limit for the default 25 MiB media uploads, passes the websocket upgrade the page editor
uses, and overwrites `CF-Connecting-IP` with the client address so a client
cannot choose its own (rate limits and the audit log key on it). For another
host, change `server_name`, the redirect and the certificate paths.

To use [local plugin view files](docs/plugin-view-loading.md#local-files-self-hosted)
in the container, bind-mount the directory read-only and set `PLUGIN_VIEWS_DIR`
in `cms.env` to the path inside the container.

### 9. Deploy

```bash
npm run deploy -- -c wrangler.production.toml
```

This deploys only a committed revision that has been pushed to its upstream branch. It runs the type check and the full test suite first, and tags the Worker version with the commit. The Wrangler config is required: there is no default target, so a clone that deploys from its own `wrangler.toml` passes `-c wrangler.toml`. The resolved Worker and databases are printed first and the run is recorded in `.audit/privileged-utilities.jsonl`. Pass further Wrangler options after the config.

The first gate is `npm run check:config -- -c <config>`, which checks the config against the configuration baseline (rules CB-01 to CB-15 in [tools/check-config.mjs](tools/check-config.mjs)): an https `CANONICAL_ORIGIN` and matching callback, `global_fetch_strictly_public`, Worker-first assets, both rate limiters, real D1 ids, no `keep_vars` and no secret-like names in `[vars]`. Run it yourself with more options:

```bash
npm run check:config -- -c wrangler.production.toml --deployed
```

```bash
npm run check:config -- -c wrangler.production.toml -c wrangler.staging.toml
```

`--deployed` reads the live Worker's settings (read-only, recorded like the other privileged tools) and reports drift by name: compatibility settings, variables, storage bindings, missing required secrets and workers.dev state. Naming several configs also checks that the environments share no Worker, D1 database, R2 bucket, queue or origin, and that each pins `account_id`. See [docs/audit/workstreams/w14-secure-development.md](docs/audit/workstreams/w14-secure-development.md) for rollback.

Dependencies follow [docs/compliance/dependency-policy.json](docs/compliance/dependency-policy.json). `npm test` checks licences and that `THIRD_PARTY_NOTICES.md` is current (`npm run build:notices` regenerates it after a dependency change). `npm run check:vulnerabilities` runs `npm audit` under the policy's severity thresholds and time-bounded exceptions; CI requires it. To see what the live Worker actually runs, audit its deployed commit:

```bash
npm run check:dependencies -- --deployed -c wrangler.production.toml
```

---

## Plugins

The CMS can be extended with **plugins**, each of which is a separate Cloudflare
Worker registered at runtime by HTTPS URL. Registration, enable/disable,
credential rotation, delegated page-type scopes, assets, quotas, and credits are
managed under **Admin → Plugins** without redeploying the CMS.

See [Plugin API features and limits](docs/plugin-api.md) for the endpoint
catalogue, approval requirements, batch sizes, storage caps and quotas.

**Two-person approval (ISO 27001 A.5.3).** With `REGULATED_MODE=true`, or
`INDEPENDENT_APPROVAL_REQUIRED=true` on an ordinary site, a plugin trust grant
is recorded as a proposal instead of being applied. Trust grants are:
identity, scripts and assets, file prefixes, page-type access and
capabilities. Another administrator must approve the proposal:

- list proposals with `GET /admin/plugins-manage/proposals`;
- approve with `POST …/proposals/<id>/approve`, or reject with `…/reject`. Send
  the `X-CMS-Form-Token` header with the value from the list response.

Every change under `/admin/plugins-manage`, `/admin/users`, `/admin/roles`,
`/admin/settings`, `/admin/erasure` and `/admin/audit/classes` needs that token,
so a form inside a plugin's page cannot approve the plugin, make someone an admin,
erase data or lower a data class. The CMS adds it to its own forms. A
script reads it once per session from a JSON list, such as the one above or
`GET /admin/settings/publication-operations`.

The proposer cannot approve their own proposal, and a proposal goes stale if
the plugin's registration changes first. Revocations apply at once. Leave the
setting off on a site with a single administrator.

Every new manifest should declare one browser trust level with `trustLevel`
(or `trust_level` in static JSON):

| Level | Browser behavior | Intended use |
|-------|------------------|--------------|
| `server-only` | No admin nav, browser assets, or custom page views are allowed | Hooks, APIs, publish targets, content types |
| `sandboxed-ui` | Admin pages run in an iframe without `allow-same-origin`; the document has an opaque origin and cannot reach CMS DOM/session authority | Read-only or independently authenticated third-party UI |
| `trusted-ui` | Approved assets and proxied pages may execute in CMS chrome on the CMS origin | Audited first-party UI that must integrate deeply with the editor |

`sandboxed-ui` deliberately has no direct CMS-authenticated mutation bridge yet,
and it cannot declare `editViews`, `newViews`, or `readViews`; use
`trusted-ui` only after code review when those capabilities are required.
Legacy manifests remain compatible by defaulting to `trusted-ui`. Older plugins
could expose unlisted admin routes, so the CMS cannot safely infer that a
manifest without nav or assets is server-only. The Plugins admin screen shows
the effective level so this fallback is visible rather than silent.

A plugin can add six things:

- **Lifecycle hooks** – run on page `create`/`update`/`publish`/`unpublish`/`delete`
  plus `submission` when a live-only page is mirrored into draft (webhooks,
  external search indexing, cache purge, notifications). Hooks are best-effort
  and never block the editor.
- **Content types** – register new `blueprint`/`blocks`/`blockLists`/`taxonomies`/`taxonomyLists`
  that merge into the editor's config. Plugin-contributed page types, block
  types, and taxonomies appear (read-only) in **Admin → Page Types / Block Types / Taxonomies**, badged with
  the contributing plugin's name. A companion plugin can also request delegated
  access with `readTypes`/`writeTypes` to use existing page types through the
  `/__cms` API without contributing their blueprints; an admin must approve
  those delegated scopes in plugin management before they are honored. Use `"*"`
  in `readTypes` or `writeTypes` to request access to all concrete page types.
- **Fields & blocks** – register new pagefield types and serve their Liquid
  snippets, which render through the CMS editor.
- **Edit, create & read views** – list page-type slugs in the manifest
  `editViews`, `newViews` (and/or `readViews`) to render the *whole* edit form,
  create form, or read-only view for those types yourself, instead of the
  built-in structured editor.
  See [Plugin edit views](#plugin-edit-views).
- **Admin routes + nav** – add an admin page (proxied at
  `/admin/plugins/<id>/...`) and a navigation entry. A nav item may set
  `group: 'settings'` to nest under the sidebar's **Settings** group instead of
  the top level; `roles` restricts who sees it. Plugin admin pages render in the
  CMS origin, so besides `admin` they are reachable only by a role holding both
  `plugin:access` (granted in the CMS) and one of the permissions that plugin
  declares — neither key alone opens the page, and a plugin that declares no
  permissions stays admin-only.
- **Publish targets** – declare `publishTarget: true` in the manifest to receive
  full page snapshots whenever a page is published or unpublished (pin to IPFS,
  push to a search index, trigger a static-site rebuild). Unlike hooks, publish
  calls are awaited and failures surface in the editor. See
  [Publish targets](#publish-targets).

A manifest may also declare, all admin-configured rather than plugin-enforced:
`permissions` (extra permission types offered in the Roles admin, each of which
must be namespaced to the plugin's own id — `events:manage`, never
`content:write` or another plugin's name), `assets`
(JS/CSS the plugin wants to run inside CMS chrome — each path must be approved
and content-hash pinned before it survives sanitization), `limits` (quotas the
CMS enforces on page creation), `credits` (chargeable actions and their
wallet), `autoPublishTypes` (owned types republished on save once already
live), `contentTypes.publishLect` (fields stripped at publish time — see
[Publish targets](#publish-targets)), `i18n: true` (the plugin serves its own
locale catalogs; admin requests carry the user's interface language as
`x-cms-ui-locale` for text the plugin builds itself), and `autoTenant: true` (see
[Automatic tenant registration](#automatic-tenant-registration)).

For a plugin that uses the shared SDK's enrollment helper, `tenantVars` may
list environment variable names to copy into a newly enrolled tenant record's
`vars` object. The CMS reads this declaration from the plugin manifest and
forwards the names as `tenant_vars` during Connect; the plugin SDK copies the
matching non-empty Worker env values after the ticket is redeemed. Existing
tenant-specific `vars` win on rotation, so an operator's override is not
silently replaced. Do not list the connection fields (`CMS_URL`,
`PLUGIN_SECRET`, `SIGN_KEY`, or the tenant metadata fields); those are reserved
by the SDK.

For example:

```json
{
  "autoTenant": true,
  "tenantVars": [
    "GITHUB_APP_ID",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_SECRET"
  ]
}
```

With no plugins registered, the system is inert and adds no plugin traffic.

### Section template engines

Admin views start with `views/templates/<name>.json`. Each entry in `sections` names a
`type`, and `order` controls placement. In a core or enabled feature's `views/sections/`
directory, provide one file per type. For a section named `summary`, any one of
these files can render its title:

| File | Template |
| --- | --- |
| `summary.liquid` | `<h2>{{ section.settings.title }}</h2>` |
| `summary.hbs` or `summary.handlebars` | `<h2>{{section.settings.title}}</h2>` |
| `summary.ejs` | `<h2><%= section.settings.title %></h2>` |

JSON settings can use Liquid expressions and filters with any section engine.
Each section receives page data, render globals, and its own `section` with resolved
settings and ordered blocks. The build precompiles standalone EJS and Handlebars
sections. The browser loads each compiled section on first use, shares one
Handlebars runtime, and loads Liquid when a section, setting, snippet, or layout
needs it. The default admin layout uses Liquid. EJS templates are executable
developer-authored code.

### Plugin sections

A trusted UI plugin can mix these same file types in `views/sections/` and reference
them by extensionless type in its usual `views/templates/*.json` entry point.
During the plugin build, run the host's compiler against the plugin views directory:

```sh
node ../cms/tools/build-plugin-sections.mjs ./views
```

The compiler writes one script per EJS or Handlebars section under
`views/assets/sections/` and prints the corresponding manifest `assets` entries.
For example, `sections/summary.hbs` produces `{"path":"/assets/sections/summary.hbs.js"}`.
Merge those entries with your existing asset declarations, remove declarations for
retired sections, and serve the generated files at those bare asset paths on the
plugin Worker. Admins approve the compiled files through the existing plugin asset
screen and re-approve them when the bytes change.

The browser resolves section types against the current plugin's declared section
assets and loads each approved script on first use with its pinned integrity hash.
Declared scripts require approval before rendering. Other types use the existing
Liquid lookup. Handlebars uses the lazy host runtime.
All three engines pass their plugin output through the plugin HTML sanitizer.
Plugin templates do not receive the page's CSP `nonce` (it is empty). Only approved
assets run, matched against the CMS's own list and pinned to the approved hash.

### Localized Liquid views

Core and plugin Liquid views share the CMS translation catalog. Use a namespaced
key:

```liquid
{{ "plugin.events.guest_list" | t }}
```

> **Views auto-escape.** Sections are rendered in the browser by
> `client-render.js` with LiquidJS `outputEscape: 'escape'`, so every `{{ … }}`
> is HTML-escaped by default — adding `| escape` double-escapes the text and
> shows `&amp;lt;` in the UI. Values that are deliberately HTML (a server-built
> fragment, an inline SVG icon) need an explicit `| raw`.

Bundled defaults live in `src/core/views/locales/<locale>.json`, plus a fragment
per feature at `src/features/<id>/views/locales/<locale>.json`; the build merges
them into the single catalog the browser fetches. Administrators can add
supported content/UI locales and override or extend keys at **Settings →
Languages → Translations**; database values win over bundled JSON. Missing keys
fall back through the locale's configured fallback, then English, then render as
the key itself. Plugin keys should use `plugin.<plugin-id>.*` to avoid collisions.

The `language` value used by content remains separate from the signed-in user's
`uiLocale`. `mis` is the protected default content language meaning “language
unspecified” and cannot be enabled as a UI locale. Liquid views can also use
`l10n_number` and `l10n_date`; `uiLocale` and `uiDirection` are available as
render globals for locale-aware plugin behavior.

### How it works

Each plugin Worker implements a small HTTP contract under the reserved
`/__plugin` prefix (`/manifest`, `/views/*`, `/admin/*`, `/edit`, `/hooks/<event>`).
The CMS discovers enabled plugins from its `plugins` table, fetches and validates
their manifests (including a 256 KiB response limit), forwards the signed-in user
plus that plugin's dedicated secret on outbound calls, and merges approved
contributions into the editor. The reverse `/__cms` API requires `x-plugin-id`
and the matching plugin row's own `x-plugin-secret`; the legacy environment
`PLUGIN_SECRET` is never accepted for inbound authentication.

Optionally set a decoy with `npx wrangler secret put CANARY_PLUGIN_SECRET` (a
random value no plugin holds) and plant that value where a leak would expose it.
Any `/__cms` request presenting it gets the usual wrong-secret response, but is
recorded as an `auth.access` denial with reason `canary_credential` and its IP is
refused on `/auth/*` for an hour. Treat a recorded canary as a leak: rotate the
real secrets, then replace the canary.

A registry row is identified by its URL, but every capability the CMS grants a
plugin — asset, page-type and file-prefix approvals, host-held `plugin_state`,
tenant enrollment, limit and credit settings, and the admin proxy's permission
gate — is keyed by the `manifest.id` the plugin asserts about itself. The CMS
therefore **pins** that id to the row on first resolution and enforces it after:
a second plugin serving an id another row owns is ignored, and a plugin whose id
changes stops resolving until an admin re-approves it under Plugins → (plugin) →
edit. Re-approval deliberately revokes the previous identity's approvals (its
host-held state moves across), and deleting a plugin releases its id along with
everything keyed to it — including when the plugin is offline at the time.

### Plugin edit views

By default every page is edited and created through the built-in structured
editor. A plugin can take over the whole edit form, create/new form, or both for
the page types it owns by listing their slugs in the manifest:

```js
const MANIFEST = {
  id: 'events',
  // …
  contentTypes: { blueprint: { event: ['@date', 'venue'] } },
  editViews: ['event'],
  newViews: ['event'],
};
```

For a page of one of those types the CMS `POST`s the editor context to the
plugin's `/__plugin/edit` endpoint (JSON body + `x-plugin-secret` + `x-cms-user`).
`editViews` owns existing-page edit forms; `newViews` owns create forms. Existing
plugins that only declare `editViews` continue to own both edit and create forms
for backwards compatibility.

```jsonc
{
  "mode": "edit",                 // or "new"
  "action": "/admin/pages/42",    // where the plugin's <form> must POST back
  "backHref": "/admin",
  "language": "en",
  "uiLocale": "zh-hant",        // CMS controls; separate from content language
  "uiDirection": "ltr",
  "pageType": "event",
  "page": { "id": 42, "name": "…", "slug": "…", "weight": 5,
            "start": null, "end": null, "timezone": "+0800",
            "editors": null, "lect": "{…stringified lect JSON…}" },
  "versions": [{ "id": 9, "created_at": "…", "action": "update" }],
  "flash": "…", "errors": ["…"]
}
```

The plugin returns an **HTML fragment** with `x-cms-chrome: 1` (and optionally a
percent-encoded `x-cms-title`); the CMS wraps it in the standard admin chrome and
serves it under the CMS origin. The fragment's `<form>` posts back to `action`
using the normal CMS field-name conventions (`@attr`, `.field|<lang>`, `*pointer`,
plus `name`/`slug`/`weight`/`page_type`/`action`), so save, versioning, and
publish all flow through the CMS's existing handler unchanged. Returning `404`
(or any error / non-HTML response) makes the CMS fall back to the built-in editor,
so a half-built plugin can never lock an editor out of a page. Like proxied admin
pages, the wrapped fragment runs under the CMS's strict nonce CSP — contribute
any field markup through Liquid snippets / view files rather than inline scripts.

To bypass a plugin edit view and use the built-in structured editor for a single
page, append **`?native=1`** (or `?editor=cms`) to the edit URL, e.g.
`/admin/pages/42/edit?native=1`. The flag is carried through the editor's form
action and post-save redirect, so it survives validation errors and reloads.

#### Read views

Every page also has a built-in **read-only view** at `/admin/pages/<id>/read`
(the eye icon on the dashboard, or *View* in the editor header): the same
structured content rendered as static text instead of inputs. A plugin can take
over that view for the page types it owns exactly like the edit view — list the
slugs under `readViews` (independent of `editViews`; a plugin may own the edit
view, the read view, both, or neither):

```js
const MANIFEST = {
  id: 'events',
  // …
  editViews: ['event'],
  newViews: ['event'],
  readViews: ['event'],
};
```

For a page of one of those types the CMS `POST`s a read context to the plugin's
`/__plugin/read` endpoint (JSON body + `x-plugin-secret` + `x-cms-user`). It
mirrors the edit context but omits the form-submission fields (`mode`, `action`,
`flash`, `errors`) and adds `editHref` — a link back to the CMS editor:

```jsonc
{
  "editHref": "/admin/pages/42/edit",
  "backHref": "/admin",
  "language": "en",
  "pageType": "event",
  "page": { "id": 42, "name": "…", "slug": "…", "weight": 5,
            "start": null, "end": null, "timezone": "+0800",
            "editors": null, "lect": "{…stringified lect JSON…}" },
  "versions": [{ "id": 9, "created_at": "…", "action": "update" }]
}
```

The plugin returns an **HTML fragment** with `x-cms-chrome: 1` (and optionally a
percent-encoded `x-cms-title`), wrapped in the standard admin chrome under the
strict nonce CSP — just like the edit view. Returning `404` (or any error /
non-HTML response) falls back to the built-in read view, and `?native=1`
(or `?editor=cms`) forces it, so a half-built plugin can never hide a page.

Admin responses are `X-Frame-Options: DENY` by default. A plugin **full-document**
admin response (no `x-cms-chrome`) may opt into being shown in a same-origin
`<iframe>` by setting `x-cms-frame: 1`; the proxy translates it to
`X-Frame-Options: SAMEORIGIN` with `frame-ancestors 'self'` (e.g. an EDM editor
embedding its own email preview). It is same-origin only — the response is still
served on the CMS origin.

### Adding a plugin

1. Build/deploy the plugin Worker (see [`docs/examples/plugin-events`](docs/examples/plugin-events)
   for a complete reference implementing all six capabilities).
2. Open **Admin → Plugins → Register plugin**, enter its public HTTPS base URL,
   and leave it disabled until you have reviewed its manifest and code.
3. Copy the generated dedicated secret from the plugin edit screen and store it
   on the plugin Worker with `wrangler secret put PLUGIN_SECRET`.
4. Enable the plugin and explicitly approve only the assets and delegated
   `readTypes`/`writeTypes` it needs.

> **Trust boundary:** server-side Worker separation limits database and secret
> access; it does not automatically isolate browser code. `server-only` has no
> browser surface, `sandboxed-ui` uses an opaque-origin iframe, and
> `trusted-ui` executes with CMS same-origin authority. SRI pins the reviewed
> bytes but does not make those bytes benign. Review trusted UI source, grant
> least privilege, and rotate/revoke its dedicated secret if compromised.

### Automatic tenant registration

A multi-tenant plugin Worker serves several CMS hosts and keeps one
`tenant:<cms origin>` record per host in its own `TENANTS` KV namespace, holding
that pair's secret. Steps 3 above (copy the secret by hand) becomes a button
when the plugin's manifest declares `"autoTenant": true`: **Admin → Plugins →
(plugin) → Connect plugin**. Rotating the secret re-pushes it automatically.

The handshake never puts the secret on an unauthenticated wire, and never lets a
caller talk this CMS into registering someone else:

1. The CMS mints a single-use ticket (256-bit, 5-minute TTL), stores only its
   SHA-256 in `settings`, and POSTs `{tenant, plugin_id, ticket}` plus the
   optional manifest-declared `tenant_vars` names to the plugin's
   `/__plugin/tenants/enroll`. **No secret or variable value is in this
   request.**
2. The plugin redeems the ticket by calling `POST {tenant}/__cms/tenant/claim`
   — dialing the named origin *itself*, so a request that lies about which CMS
   it is can never be redeemed. Only this response carries the secret.
3. The CMS destroys the ticket (compare-and-delete, so a wrong guess cannot burn
   a pending enrollment and two racing claims cannot both win) and audits the
   outcome as `plugin.tenant.connect`.

Requirements: `CANONICAL_ORIGIN` must be set — it is both the tenant id and the
origin the plugin verifies against — and the plugin must have a dedicated
secret. If `tenantVars` is present in the manifest, the plugin SDK copies the
matching non-empty Worker env values into the new tenant's `vars` object after
the claim; existing tenant-specific values win during rotation. **Disconnect**
asks the plugin to drop this CMS's record, authenticated with the pairwise
secret, so it can only ever remove its own row.

Plugins that expose the shared authenticated tenant configuration endpoint at
`/__plugin/tenants/config` also get editable `tenantVars` fields on this page
after the CMS is connected. The CMS reads the declared values with the
pairwise secret and sends partial `PUT` updates; blank fields remove a value.
Undeclared variables and connection fields are preserved and cannot be changed
through this UI.

### Plugin write-back authentication

Server-to-server calls from a plugin to `/__cms/*` must send:

```http
x-plugin-id: events
x-plugin-secret: <that plugin's dedicated secret>
```

Owned blueprint types are writable. Manifest `readTypes` and `writeTypes` stay
inert until an administrator approves them, including wildcard `"*"` requests.
Responses under `/__cms` use `Cache-Control: no-store`. Existing plugin rows
whose `secret` is `NULL` must be rotated in the admin before they can call this
API; they fail closed with `503 plugin_api_unavailable`.

### Authenticated file API

Plugins that declare `filePrefixes` in their manifest may request use of the
host's private `MEDIA_BUCKET` without binding that bucket into a multi-tenant
plugin Worker. A CMS administrator must approve each declared prefix in the
plugin's **Files** configuration screen first. Approval reserves that prefix
globally, including nested paths, so one plugin cannot overwrite another
plugin's folder. The API has no theme-specific behavior. The same plugin
authentication headers are required:

```http
x-plugin-id: theme-editor
x-plugin-secret: <that plugin's dedicated secret>
```

For example, a plugin that stores themes and generated documents can declare:

```json
{
  "filePrefixes": ["themes/", "plugin-data/"]
}
```

The API uses only the intersection of declared and approved prefixes; before
approval it returns `403 file_storage_not_approved`.

The generic API is:

```http
GET  /__cms/files?prefix=<approved-prefix>&delimiter=/  → list folders/files
GET  /__cms/files?key=<approved-key>                    → stream one file
HEAD /__cms/files?key=<approved-key>                    → existence check
PUT  /__cms/files?key=<approved-key>                    → write request bytes
```

`PUT` preserves the request content type and is capped at 50 MiB. List results
include `objects`, `delimited_prefixes`, `truncated`, and a continuation
`cursor` when needed. A list without `prefix` uses the first approved prefix.
Keys and list prefixes must stay inside one of the approved prefixes; traversal,
backslashes, and file keys ending in `/` are rejected. The API currently has no
delete operation; a plugin must not assume host-backed files can be removed
through this surface.

The host owns the bucket and the plugin owns only its authenticated request.
Do not add a direct `MEDIA_BUCKET` binding to a plugin that serves multiple CMS
tenants: one binding cannot select a different host's bucket per request.

### Plugin state

A plugin Worker typically serves several CMS hosts. Anything describing **one
host's** relationship with the outside world — a connected GitHub App
installation, a linked account, a per-host preference — belongs to that host,
not to the plugin: a copy kept plugin-side outlives the host it describes, is
invisible to that host's admins, and is readable by whoever operates the plugin.

`/__cms/state` is where that lives:

```http
GET    /__cms/state?prefix=github.     → { state: [{ key, value, updated_at }] }
GET    /__cms/state/github.connection  → { key, value, updated_at }  (404 if absent)
PUT    /__cms/state/github.connection    { "value": { … } }
DELETE /__cms/state/github.connection
```

Entries are namespaced by the **authenticated caller's manifest id**, taken from
the credential rather than from the request, so one plugin cannot address
another's keys. Keys match `^[a-z0-9._-]{1,64}$`, values are JSON capped at
64 KB, and a plugin may hold 100 keys. `value` is opaque — the CMS stores and
returns it without parsing.

**Not a secret store.** Rows live in D1, which is plaintext at rest. Credentials
belong in the plugin's own Worker secrets; only non-secret metadata goes here.

Unregistering a plugin drops its state along with its asset and page-type
approvals. All three are keyed by manifest id, so the cleanup needs the plugin
to be resolvable when it is deleted; removing one that is disabled or
unreachable deletes the row and logs what was left behind.

The `@lionrockjs/worker-cms-plugin` SDK wraps this as `PluginState`
(`pluginState(env, pluginId)`), which caches hits per isolate, scoped to the
tenant. A missing key reads as `null`; an unreachable host throws, so "nothing
stored" is never confused with "could not ask".

### Plugin sequences

Atomic counters for document numbers (`PO-2026-0001`). Plugin KV and
`/__cms/state` cannot do this safely — two concurrent callers would read the
same value — so the advance is one D1 upsert with `RETURNING`:

```http
GET  /__cms/sequences/po.2026       → { key, value }  (0 if never advanced)
POST /__cms/sequences/po.2026/next  → { key, value }  (first call returns 1)
```

Counters are namespaced by the caller's manifest id like state, keys share the
state-key shape, and a plugin may hold 1000. They are **not** dropped when a
plugin is unregistered, so re-registering never reissues a number.

### Plugin record holds

A plugin keeps its own records from being purged for a retention period (for
example a completed form kept 7 years) by placing a record hold with a last
day:

```http
POST /__cms/holds
{ "holds": [{ "page_id": 123, "keep_until": "2033-06-30", "reason": "Completed form: 7-year retention" }] }
→ { "holds": [{ "page_id": 123, "status": "placed", "keep_until": "2033-06-30" }] }
```

Up to 100 pages per call, each a page of a type the plugin owns or may write.
`status` is `placed`, `extended` (a later date), `unchanged` (the plugin's hold
already lasts as long), `held_by_other` (someone else's hold, left alone),
`not_found` or `forbidden_page_type`. A hold only counts through its
`keep_until` day, so nothing needs releasing when retention ends. Admins with
`records:hold` see the plugin's holds under **Admin → Holds** (the page editor
shows a banner on held pages), and can change their date or release them early.

### Plugin access events

A plugin records access the host cannot see — a page it rendered, a file it
streamed, a no-login link someone opened — into the host audit log, the same
`audit_events` stream as the host's own reads:

```http
POST /__cms/audit/events
x-acting-user-id: 42          (omit for someone with no CMS account)
{ "events": [{ "action": "form.download", "page_id": 123, "detail": { "file": "a1b2.pdf" } }] }
→ { "recorded": 1, "errors": [] }

GET /__cms/audit/events?page_id=123&limit=50&before=<seq>
→ { "events": [{ "seq", "occurred_at", "action": "form.download", "event_class", "actor_user_id",
                 "actor_name", "actor_email", "detail" }], "next": <seq or null> }
```

- Up to 100 events per call, each on a page the plugin may read; others come
  back in `errors` (`not_found`, `forbidden_page_type`). `event_class` is
  `read` (default) or `export`.
- The stored action is `plugin.<action>` with the plugin in `acting_via`, so a
  plugin cannot write events the host's own signals trust. The acting user is
  the plugin's assertion and is marked unverified in the detail.
- `detail` is up to 20 flat scalars (text up to 200 characters). A value that
  looks like an email is refused (`detail_contains_email`): the trail never
  holds one. Name a no-login link by a hash of its token instead.
- A classified page keeps its class's retention, and `spi` and `phi` fail
  closed (503: serve nothing). An unclassified page still records, under the
  `plugin_access` retention class (365 days in D1).
- Reading returns only the calling plugin's own events on that page and is
  recorded as `audit.read`. `actor_user_id` is included when available.
  `actor_name` and `actor_email` are `null`.

### List filters on lect fields

Besides `pointer_key`/`pointer_value(s)`, `GET /__cms/pages` filters on one
top-level lect scalar:

- `field_key=status&field_value=issued` or `field_values=issued,acknowledged`
  (text comparison, up to 50 values);
- `range_key=deadline&range_from=2026-01-01&range_to=2026-12-31` (inclusive;
  numeric bounds compare as numbers, anything else as text).

Keys match `^[a-z][a-z0-9_]{0,63}$`. These filters run after the `page_type`
index narrows the rows, so they need no index of their own at ordinary
volumes.

---

## Security model and release checklist

- Keep `JWT_SECRET` and OAuth client secrets in Cloudflare secrets (or
  `.dev.vars` locally), never in `wrangler.toml` or source control. Cloudflare
  account, zone, route, D1, R2, and OAuth client IDs are identifiers, not bearer
  credentials.
- Set `CANONICAL_ORIGIN` and use HTTPS. Configure `ALLOWED_EMAIL_DOMAINS` when
  the CMS is not intended to allow open viewer registration.
- Access JWTs last 15 minutes and reference a revocable database session. Each
  authenticated request checks the session and current user role. A session is
  terminated after `SESSION_IDLE_TTL` without activity from its user (8 hours
  by default, minimum 15 minutes), with an absolute 30-day lifetime and a
  seven-day cap on the refresh token itself. The admin keepalive and presence
  polling refresh in the background and do not count: an open, untouched tab
  goes idle. Activity is observed when the access token is refreshed, so a
  session can be refused before its nominal deadline, never after it. A
  regulated deployment must set the value explicitly. See
  [docs/audit/workstreams/w6-session-inactivity.md](docs/audit/workstreams/w6-session-inactivity.md).
  Existing sockets recheck authorization, including the idle deadline, before
  messages and deliveries, and sweep connections every 60 seconds.
- Personal data (names, email, phone) is masked **server-side** on the users
  and contact-page lists. Only `pii:reveal` gets the cleartext in the response;
  without it the values never leave the Worker, and the browser-side reveal
  toggle is a convenience for an already-authorized viewer rather than the
  control. Serving cleartext is recorded as its own audit action
  (`user.pii-reveal`, `page.pii-reveal`). No role but `admin` holds
  `pii:reveal` by default.
- Public media delivery requires a `media_files` registration. Plugin file API
  writes are private, including files whose keys overlap an existing media row.
- All plugin blueprint types require explicit write approval under Plugins →
  Page types. Trusted plugin UI also requires host approval in the plugin edit
  form. Unapproved UI is sandboxed; custom page editors remain unavailable
  until both UI trust and page access are approved.
- See [security update rollout](docs/audit/reviews/security-update-2026-09-07.md) before
  deploying this update, especially for cache invalidation and plugin setup.
- Plugin URL validation rejects obvious private-address literals, but it is not
  a complete DNS-rebinding defense. Only users with `plugin:manage` should
  register audited plugin origins.
- Run `npm test`, `npm run type-check`, and `npm audit` before release. The July
  2026 security review covered OAuth, sessions, RBAC, cross-origin mutations,
  plugins, uploads/media, rendering/CSP, structured JSON, publishing, and
  dependencies; it is not a substitute for an independent penetration test.
- For upgrades, run the [existing-installation release check](#existing-installation-release-check)
  using the currently deployed revision.

---

## Credits

Some actions cost **credits**, a per-user balance the host meters and charges.
Plugins declare their chargeable actions in the manifest (`credits`); an admin
sets prices under **Plugins → Credits**. `page_create` costs are charged
automatically by the host every time a page of that type is created (both the
`/__cms` write-back API and the built-in editor); `metered` costs are reported
by the plugin via `POST /__cms/credits/charge`, which needs the signed
`x-acting-user-token` of the user who pays; `recurring` costs bill reported
usage monthly through the cron sweep (see
[Recurring subscriptions](#recurring-subscriptions)). Charging is atomic and
overdraft-proof — a balance can never go below zero — and every change is
appended to the `credit_ledger` audit trail shown on the profile page.

**Managing balances (admin).** From **Users → _(a user)_ → Credits**, an admin
grants or deducts credits with a mandatory note. Deductions use the same
overdraft guard as spends.

**Transferring credits (any admin-area user).** From your own **Profile →
Credits**, you can send credits to another user by email. The move is atomic
and overdraft-guarded, and writes a paired ledger row on each side
(`transfer:send` / `transfer:receive`). Two rules apply: you cannot send to
yourself, and you cannot send to an administrator — admins manage credits
through the users admin above rather than by receiving transfers.

**Shared pool.** Besides per-user balances each currency has one site-wide
pool (`shared_credits`) with its own append-only ledger — it belongs to all users.
When a charged action costs more than the acting user's own balance, the pool
pays the **full** amount instead (all-or-nothing per pool, never split),
recorded in the shared ledger with that user as beneficiary; a spend fails
with 402 only when neither balance covers it. Credits flow **into** the pool
two ways: any user can donate their own credits from their **Profile**
(`shared:donate`, paired rows on both ledgers), and admins top it up — or
claw it back, note required — from the **Users** admin. Credits flow **out**
only through the automatic fallback above or through the privileged grant:
holders of the `credits:share` permission ("Transfer shared credits to a
user") get a **Grant from shared pool** form on a user's edit page that moves
pool credits into that user's balance (`shared:send` / `shared:receive`) —
users can never pull pool credits into their own account themselves. Admins
always hold the permission, and it can be granted to any custom role under
**Roles**.

**Plugin wallets.** A plugin's creator can supply credits to the site through
`POST /__cms/credits/plugin-grant`. They land in that plugin's own wallet
(`plugin_credits`, one per plugin and currency, with its own append-only
`plugin_credit_ledger`) and pay **only that plugin's** costs. Its `metered`
charges, its `recurring` subscriptions and its share of a `page_create` cost
try the plugin wallet first, for the full amount or not at all, before the
member's balance and the shared pool. When a page type is priced by several
plugins, each plugin's share is offered to its own wallet and whatever is
left is charged to the member as one spend. Plugin credits never move to a
member or the pool, so a plugin minting them can only waive its own fees.
A cost declared with `plugin_only: true` in the manifest is paid **only**
from the plugin's wallet: when the wallet is short the action is refused
with 402 (`plugin_only: true` in the payload) instead of falling back to the
member or the pool — for features a plugin gives away only as far as its own
credits go. Such costs are marked "Plugin credits only" on the pricing screen.
Admins see the balance and ledger under **Plugins → Credits**, read-only.
Unregistering the plugin forfeits the wallet (`plugin:forfeit`), so a Worker
that later claims the same id inherits nothing.

### Currencies: credits and diamonds

There are two wallets, and they never convert into one another:

| Currency | Balance | Shared pool | For |
|---|---|---|---|
| `credit` | `credit_wallets` row | `shared_credits` row | ordinary metered actions — page creates, EDM sends |
| `diamond` | `credit_wallets` row | `shared_credits` row | premium actions the operator pays real money for — SMS and WhatsApp delivery |

A cost picks its wallet in the manifest with `"currency": "diamond"`; omitting
the field means credits, so every existing manifest keeps its meaning. An
unrecognised currency **drops** the cost rather than defaulting, so a typo can
never silently bill the wrong wallet.

Everything else is per currency and symmetric: balances, the shared pool and
its fallback, transfers, donations, admin adjustments, the ledger (each row
carries its `currency`), and recurring subscriptions (billed in whatever
currency the cost declares at sweep time). A diamond charge is refused when
the diamond balance and the diamond pool are both short — however many credits
the payer holds, and vice versa. The plugin API reports which wallet fell
short: a 402 carries `credit.currency`, so a plugin can say "buy diamonds"
rather than "buy credits". A single page type priced by two plugins in two
currencies costs both at once, all-or-nothing: if the second wallet is short,
the first is refunded before the create is refused.

The supported currency catalog lives in
`src/features/credits/currencies.ts`. The profile, user edit screen, users
admin and sidebar all render contributed wallet arrays. Balances and shared
pools are keyed by currency rows, so adding another currency needs only a
catalog entry, translations, and optional styling — no core TypeScript or SQL
change.

Balances live in `credit_wallets` (one row per user per currency), not in
columns on `users`. Fresh installs get that shape from the generated baseline.
Databases that predate it were migrated by one-off scripts that have since been
removed from the tree; a database still carrying the legacy balance columns
must copy them into `credit_wallets` by hand before deploying a Worker that
reads it. Legacy columns are simply unused afterwards, and fresh databases
never create them.

### Recurring subscriptions

A cost declared with `"charge": "recurring"` bills a plugin-reported usage
quantity once a month instead of per action. The plugin reports usage with
`POST /__cms/credits/usage`; the host keeps one `credit_subscriptions` row per
(user, plugin, cost) and the cron sweep bills due rows through the same
`spendCredits()` path as every other charge — same ledger rows, same shared-pool
fallback, same currency rules.

- `billing: "advance"` charges `ceil(quantity / per) * price` for the coming
  month, starting on the first sweep after the subscription is created.
- `billing: "arrears"` charges the **peak** usage since the last charge, one
  month after creation, so usage cannot dodge the bill by shrinking just before
  the boundary.

The debit, ledger entry, and advance of `next_charge_at` commit together.
The wallet writes check the subscription's billing fields so concurrent sweeps
can only settle the period once. Insufficient credits flip the row to
`past_due` and retry daily; an unreachable plugin defers it an hour; a manifest
that no longer declares the cost cancels the row. An unexpected failure leaves
that subscription due, logs its ID, and lets the sweep continue.

---

## Database schema

With every feature enabled, the generated initial migrations create **33
application D1 tables**: 31 in the private CMS database and 2 in the published
database. Live page editing also uses 2 SQLite tables inside each page's
Durable Object; these are not D1 tables.

The counts below exclude D1/SQLite internal tables and Durable Object storage,
and assume the default profile in `cms.features.json` — a smaller profile
creates fewer tables.

The migration history is flattened into one initial file per D1 database, and
these baselines are intended for **fresh databases**. Wrangler will not re-run
a modified `0001` that a database has already recorded, so an existing
installation picks up neither newly enabled features (see
[Feature profiles](#feature-profiles) for the additive-migration flow) nor the
August 2026 table rename, which has to be applied by hand.

An upgraded deployment may show additional legacy `live_*` tables in `DB`;
current CMS routes ignore those tables and use `PUBLISHED_DB` instead.

### Moving settings between CMS installations

In **System → Export / import**, select the sections and click **Download settings**. If more records remain, click **Download next part** until **Export complete** appears. Import numbered files in order and finish applying each file before starting the next. Parent tags and fallback languages travel before their dependants.

Each JSON file contains at most 2,000,000 UTF-8 bytes and 64 records. The download link lets you save the most recent file again. A failed request can be retried from the same position. Changing the selection starts a new export. The cursor expires after 24 hours of inactivity. Settings are read live, so keep the source stable during a transfer. If a single record exceeds the byte limit, the screen names the record and its section.

### Sub-account schema naming

Use `family` for the sub-account feature in the database schema. Prefix new
feature-specific SQL objects with `family_`, following the existing
`family_page_policy_insert` and `family_page_policy_update` triggers.
Use **Sub-accounts** in the admin UI.

A family shares one `login_accounts` row with `login_mode = 'profiles'`.
Each member has a separate `users.id` linked by `users.login_account_id`.
Keep the existing SQL identifiers and stored values when writing queries.
See the [sub-account schema](docs/sub-account-plan.md#private-database-schema)
for the table names and migration details.

### Feature profiles

`cms.features.json` is the single switch per feature. Editing it and running
`npm run build` regenerates the code registries, schema and view assets
for the selected features.

**Code.** `tools/build-features.mjs` writes `src/generated/` from
the profile, discovering each slice by convention (`feature.ts` exports one
`CmsFeature`; `routes.ts` / `routes/*.ts` export `*Routes`). Because those
generated files are the only thing importing a slice, dropping a feature takes
its modules out of the bundle.

**Shared screens.** A standalone `{% feature_fragment publish/editor-schedule %}`
line in a Liquid source view includes `src/features/publish/views/fragments/editor-schedule.liquid`
when publishing is enabled. The view build removes the line when the feature is
disabled. Fragments inherit the surrounding Liquid scope and require no additional
requests from the browser.

**Schema.** Each feature keeps its SQL fragment next to its code —
`src/features/trash/schema.sql`, `src/features/plugins/schema.sql`, and so on —
and `tools/build-migrations.mjs` concatenates the enabled ones into the flat
files Wrangler applies:

```
src/core/schema.sql + every enabled fragment  →  migrations/0001_initial_schema.sql
src/features/publish/published.sql                   →  migrations/published/0001_published_schema.sql
```

This exists because Wrangler allows exactly one `migrations_dir` per D1
database and has no CLI override — features cannot each own a folder that
Wrangler walks. Features share the private database. Publishing also owns the optional
published database baseline.

A feature may own code, tables, or both.

| Feature | Owns |
|---|---|
| `plugins` | The plugin platform: registry, hooks, proxy, manage UI, `/__cms` API — plus `plugins`, `plugin_asset_approvals`, `plugin_file_prefix_approvals`, `plugin_page_type_approvals`, `plugin_state` (+4 indexes) |
| `collaboration` | Live page editing and presence for native and plugin editors. Enabled by default. |
| `credits` | Metered billing (credits and diamonds) and the credit summary screen — plus `credit_wallets`, `credit_ledger`, `shared_credits`, `shared_credit_ledger`, `credit_subscriptions` (+4 indexes) |
| `publish` | Publish and withdraw pages, read live status, mirror tags, ingest public submissions, and retry source erasures. Owns the published D1 baseline and the private `submission_erasures` table. |
| `search` | The advanced-search screen and bulk actions (code only; the query builder is core) |
| `users-roles` | The user and role admin screens (code only; the tables and permission resolver are core) |
| `i18n` | The languages and translations screens (code only; see the note below) |
| `trash` | Soft-delete, restore, and purge. Disabling it preserves retained trash records and refuses page deletion across admin, bulk jobs, and plugin APIs. |
| `runtime-content-types` | `page_types`, `block_types` (+1 trigger) |
| `media` | R2 uploads, `/media` delivery, the Files browser — plus `media_files` |
| `plugin-pointer-indexes` | the 4 `idx_pages_pointer_*` expression indexes (requires `plugins`) — schema only, in its own slice directory |
| `jobs` | Durable background execution for long plugin actions and bulk page actions — the queue consumer, the runner, plus `admin_jobs` (+2 indexes) |

After editing `cms.features.json`:

```bash
npm run build
```

#### Editing without collaboration

Set `"collaboration": false` in `cms.features.json` and run `npm run build`.
The Worker drops the sync and presence routes, Yjs and lib0. The view build
omits the live editor scripts and presence bar. Ordinary page edits and saves
remain available. Save outstanding shared edits before switching profiles.
The existing `PAGE_SYNC` binding and SQLite migration stay in place with an
inactive `PageSyncDO`. Switching back to `true` and rebuilding restores live
editing without a migration.

#### Internal DMS build

Publishing is enabled by default. For an internal document management system,
set `"publish": false` under `features` in `cms.features.json` and run
`npm run build`. The setup wizard skips the published D1 database and
disables both `PUBLISHED_DB` and `PUBLISH_BUCKET` in its Wrangler config.
When publishing is re-enabled, rerun setup to restore the D1 binding and
any R2 binding marked as disabled by setup. If an older setup commented out
your `PUBLISH_BUCKET` binding, uncomment that block manually.
If you manage Wrangler configuration directly, remove those bindings and
the `PUBLISH_TARGETS` variable from the deployment configuration.
`npm run db:migrate` applies only the private database migrations in this
profile. The cron trigger remains available for session, audit, and other
feature maintenance.

The DMS build uses private records for editing, history, tags, and search.
Publish and withdrawal, live status, pull-to-draft, public submission ingest,
and the publication endpoints in `/__cms` are unavailable. Plugins can
continue using the private content API.

For an existing deployment, stop external submission writers, complete
pending submission erasures, and withdraw any copies that should no longer be
served before disabling the feature. Flipping the switch leaves existing D1
and R2 data and external copies in place. A legacy submission mirror cannot
be permanently purged in the DMS build because its public source may still
need to be erased.

To add publishing to a database first installed in DMS mode, enable the feature
and run `npm run build:migrations` to assemble the existing publish enable
migration. Configure the publish bindings and apply the private migrations and
the published database baseline. Run
`npm run check:dms-profile` to verify the disabled build with isolated
local bindings.

No code feature depends directly on another. Feature-owned runtime behavior is
composed through `src/features/services.ts`, whose concrete entries are
generated from `cms.features.json` just like `src/features/routers.ts`.
Contracts stay with their owning feature; callers use a local structural view
of a named service operation. An absent service is inert — pages are free
without `credits`, the Import/Export buttons disappear without the
import-export plugin, and the role editor lists only built-in permissions
without `plugins`. Core-wide platform hooks still use
`src/core/extensions.ts`. `feature.ts` supports `requires` for a genuine
dependency, validated by `assertFeatureRegistry` at startup; today none
declares one.

`npm run check:boundaries` enforces this. Nothing outside `src/features/` may
import a feature — not `src/core/`, not `src/routes/`, not `src/index.ts` —
and no feature may import a sibling it has not declared.
Type-only imports count, because `tsc` fails on those too: an `import type`
reaching into a feature is exactly how a feature stays undroppable while
looking clean.

A fragment is any `src/**/schema.sql` (or `*.schema.sql`) declaring
`-- feature: <id>` in its header — the id, not the path, is what
`cms.features.json` switches on. A fragment also declares its dependencies as
`-- requires: <ids>`; the assembler orders fragments accordingly and refuses a
profile that enables a feature whose dependency is off.

**Turning a feature off never drops tables.** It only stops creating them on
fresh installs, so existing data is never at risk. Conversely, a database that
already applied the baseline will not pick up a newly enabled feature from a
regenerated baseline — D1 tracks migrations by filename, so a rewritten `0001`
is skipped. Emit an additive migration instead:

```bash
npm run build:migrations -- --enable credits
```

That writes `migrations/feature-enables/000N_enable_credits.sql` from the same
fragment. The normal migration build copies it into Wrangler's flat directory
only when credits are enabled. The fragments are idempotent
(`CREATE ... IF NOT EXISTS`, `INSERT OR IGNORE`), so applying one to a database
that already has the tables is a no-op.

Because all features share one `d1_migrations` table, **migration filenames
must be globally unique** — a second `0002_add_index.sql` from a different
feature would be silently treated as already applied. Prefix migration files
with the feature id.

`npm run check:profiles` checks schema ownership and assembles valid profiles in
in-memory SQLite as part of `npm test`. Run `npm run check:feature-off` to
regenerate and bundle each single-feature-off profile and the all-off profile
in a temporary workspace and exercise requests against each Worker. The all-off
Worker is also tested against the retained full schema.

Run `npm run size` for a local Wrangler dry run of the current profile. CI
prints the same [Worker size report](docs/worker-size-plan.md), including
minified bytes by feature, gzip size and separate view asset totals.
Use `npm run size -- --smoke` to also start the bundle in a local runtime.

Wrangler bundles `src/index.ts` directly. Set `main = "src/index.ts"`,
`minify = true` and `keep_names = false` in existing configs to match
`wrangler.example.toml`. Keep the `npm run build` command for generated
registries and view assets.

`locales` and `locale_messages` are **core**, not a fragment: the admin chrome
resolves the viewer's locale on every render, so the CMS cannot serve a page
without them. The optional part is the `i18n` *code* feature — the screens for
editing locales and translations. Serving the UI's own catalog
(`GET /admin/i18n/catalog/:locale`) stays core too.

The credits fragment owns `credit_wallets`, the ledgers, shared pools, plugin
wallets, and subscriptions. Disabling the feature therefore leaves no credit-specific
objects in a fresh core-only database.

#### Deleting a feature's source

Switching a feature off keeps its code in the tree (out of the bundle, but
still there to read and audit). To remove it outright, delete the directory
**and** its key in `cms.features.json` — with the key still listed,
`build:migrations` refuses the build rather than silently treating the feature
as schema-only:

```bash
rm -rf src/features/trash
```

Then drop `"trash"` from `cms.features.json` and run `npm run build`. Every
switchable feature now has a directory to delete, so this works for all of
them. One detail: `plugin-pointer-indexes` declares `-- requires: plugins`, so
dropping the platform means dropping that slice in the same edit.

A key listed with no directory *and* no schema fragment fails the build rather
than being treated as a code-free feature — that is deliberate, because a
silently ignored key is how a table goes missing.

Views go with the slice: a feature's Liquid sections, template maps, snippets,
browser scripts and locale fragments live in `src/features/<id>/views/`, and
`npm run build:views` assembles only the enabled ones into `dist/views/` (what
wrangler uploads). Turning a feature off drops its screens and its translations
from the bundle without deleting anything.

What deletion does not clean up: the feature's `test/*.test.ts`. Remove those by
hand.

### CMS database (`DB`) — 36 tables

The private schema is divided into five feature categories:

- **Content (13)**
  - Page lifecycle: `pages`, `page_versions`, `trash_pages`, `trash_page_versions`
  - Classification: `taxonomies`, `tags`, `page_tags`, `trash_page_tags`
  - Content model and media: `page_types`, `block_types`, `media_files`
  - Localization: `locales`, `locale_messages`
- **Identity and access (5)**
  - `users`, `user_oauth_identities`, `sessions`, `roles`, `role_permissions`
- **Credits (5)**
  - `credit_wallets`, `credit_ledger`, `shared_credits`, `shared_credit_ledger`, `credit_subscriptions`
- **Plugin (9)**
  - `plugins`, `plugin_asset_approvals`, `plugin_file_prefix_approvals`, `plugin_identity_approvals`, `plugin_page_type_approvals`, `plugin_sequences`, `plugin_state`, `settings`, `admin_jobs`
- **Compliance (4)**
  - `audit_events`, `data_classes`, `audit_seals`, `audit_log`

`admin_jobs` is grouped with Plugin because it coordinates long-running plugin
admin actions, although it also runs advanced-search bulk actions. The general
`settings` table is grouped there because it stores runtime CMS and plugin
configuration.

### Published database (`PUBLISHED_DB`) — 3 tables

| Table | Purpose |
|-------|---------|
| `pages` | Published page metadata and structured `lect` content |
| `page_tags` | Published page ↔ tag relationships |
| `tags` | Published tag catalogue (name, slug, weight, `taxonomy_slug`, `lect`) |

The three tables carry the same names and shapes as their `DB` counterparts, so
a published database can be handed to another host as its working set (publish
A → B, then B → C). `taxonomies` deliberately stays CMS-only: published pages
group by tag, and the grouping key travels on the tag as `taxonomy_slug`.
`tags` is written only by the publish path — tag create, edit and delete push
immediately, so a rename reaches readers without republishing every page that
uses it, and **Admin → Tags → Sync published** backfills a database whose
catalogue predates this table. Rows here are partitioned by writer: this Worker only
upserts and deletes rows keyed by uuids it minted, while external submission
Workers are INSERT-only. See [`src/features/publish/README.md`](src/features/publish/README.md).

Keeping public content in this separate database allows a public Worker to read
published pages without receiving access to users, sessions, drafts, trash,
plugin configuration, or other private CMS state.

### Live editing Durable Object — 3 tables per page object

| Table | Purpose |
|-------|---------|
| `lww_field_ops` | Unsaved per-user LWW register operations for ordinary form fields; a disconnect can remove that user's uncommitted values |
| `crdt_text_docs` | Compacted Yjs state for Markdown richtext fields; concurrent insert/delete operations merge and remain until save |
| `presence` | Currently connected editors and their last-seen/last-active state |

These tables are created by `PageSyncDO` in Durable Object SQLite storage, not
by the D1 migration directories. A save serializes the converged richtext HTML
through the normal form handler, appends the page version, then clears both live
overlays. Connected editors then initialize a fresh Yjs document epoch from the
committed Markdown, so later incremental updates do not depend on discarded
history. Unlike ordinary LWW values, a disconnected user's Yjs operations are
not selectively removed: removing causally integrated sequence operations would
break CRDT semantics. They remain visible for another editor to save.

### Publish / un-publish flow

```
                       ┌──▶  d1      PUBLISHED_DB.pages (default)
DB.pages ── Publish ───┼──▶  r2      PUBLISH_BUCKET pages/<uuid>.json + index.json
                       └──▶  plugin  /__plugin/publish/* (IPFS, webhooks, …)
```

Publish builds one snapshot from `DB.pages` (page row, denormalized tag links,
and the tag rows behind them) and fans it out to every configured
**publish target**; un-publish and page
deletion remove the page from every target the same way. See
[Publish targets](#publish-targets).

The default `d1` target upserts the snapshot into `PUBLISHED_DB.pages` by
`uuid` and replaces its `page_tags` links; un-publish deletes both. The same
write also upserts the tags that page uses into `PUBLISHED_DB.tags`, by `uuid`
too. The published database gives its rows ids of their own: an id is never the
one of the draft, and must not be carried from one database to the other. Tag
edits push on their own too, so a rename reaches readers without republishing
every page that carries the tag, and a tag delete removes the catalogue row
along with its links.

**Data minimization.** A plugin may declare `contentTypes.publishLect` rules
for page types it owns — `keep` (allow-list) or `drop` (deny-list) of top-level
`lect` fields — so PII, operational history, or secrets never reach the
published database or any other target. The same projection is applied to the
draft side wherever draft and live are compared, so projected types do not show
as permanently "modified since publish".

The CMS keeps its own copy of these rules, in `plugin_type_rules`, so they still
apply while the plugin is unreachable or disabled. If a plugin is away and the CMS
has never recorded its rules, publishing the page types it may write is refused
until it answers. Deleting a plugin deletes its rules too: unpublish or delete its
pages first if they hold private fields.

**Submission mirrors are never published or unpublished.** A published row
without a draft counterpart is ingested back into `DB.pages` as a submission
(cron-driven, or on demand via `POST /__cms/ingest/submissions`) and fires the
`submission` hook; publishing one would overwrite the original live row and
unpublishing one would delete it, so both are refused before reaching an
adapter.

## Publish targets

Publishing is adapter-based (`src/features/publish/`). Built-in targets are selected with
the `PUBLISH_TARGETS` var (comma-separated, defaults to `"d1"`):

| Target | Requires | What it does |
|--------|----------|--------------|
| `d1` | `PUBLISHED_DB` binding | Upserts `pages` / `page_tags` / `tags` in the published database (the original flow) |
| `r2` | `PUBLISH_BUCKET` binding | Writes static JSON: `pages/<uuid>.json` (full snapshot, `lect` parsed) plus `index.json` (listing of all live pages) |

```toml
[[r2_buckets]]
binding = "PUBLISH_BUCKET"
bucket_name = "worker-cms-published"

[vars]
PUBLISH_TARGETS = "d1,r2"
```

**Plugin targets** are not listed in `PUBLISH_TARGETS`; any plugin whose
manifest declares `publishTarget: true` automatically receives publish traffic
using that registration's dedicated secret. Two ready-to-deploy plugins:

- [`plugin-publish-ipfs`](https://github.com/zeroxcms/plugin-publish-ipfs) — pins
  each published page to IPFS via the Pinata API, tracks `uuid → CID` in KV so
  un-publish unpins.
- [`plugin-publish-webhook`](https://github.com/zeroxcms/plugin-publish-webhook) —
  forwards publish events to external URLs as HMAC-signed JSON webhooks (search
  indexers, static-site rebuilds, deploy hooks).

The contract is three POST endpoints, JSON body, `x-plugin-secret` header:

| Endpoint | Body | When |
|----------|------|------|
| `/__plugin/publish/page` | `{ page, tags, tagCatalogue, publishedAt }` | page published (`tagCatalogue` holds the full tag rows behind `tags`) |
| `/__plugin/publish/remove` | `{ uuid }` | page unpublished or deleted |
| `/__plugin/publish/tags` | `{ tags }` | tags created or edited (optional — a 404 is ignored) |
| `/__plugin/publish/remove-tag` | `{ tagId }` | tag deleted (optional — a 404 is ignored) |

All targets are awaited on publish; per-target failures are logged and reported
in the editor flash message (`Page published, but these targets failed: …`)
without blocking the targets that succeeded.

The admin UI's publish-status badges read live state from the first configured
target that supports reads (`d1`, or `r2` when `d1` is absent). Plugin targets
are write-only.

---

## Project structure

The codebase is split along one line: **`core/` is what every deployment has,
`features/` is what a deployment chooses.** Nothing in `core/` imports a
feature implementation or feature-owned contract. Installed feature routers
and runtime services are selected by generated registries, while genuinely
core-wide platform hooks use `core/extensions.ts`.
`tools/check-boundaries.mjs` enforces this and fails the build when it is
violated; see [Feature profiles](#feature-profiles) for the switch that turns
features on and off.

```
├── cms.features.json      # One switch per feature — the profile for this deployment
├── migrations/            # GENERATED from the schema.sql fragments; do not edit
│   ├── 0001_initial_schema.sql
│   └── published/0001_published_schema.sql
├── tools/                 # Node-side generators and guards; never shipped
│   ├── build-features.mjs     # cms.features.json -> src/generated/*
│   ├── build-migrations.mjs   # schema.sql fragments -> migrations/*
│   ├── build-views.mjs        # views/ fragments -> dist/views/*
│   ├── check-boundaries.mjs   # import-layering rules
│   ├── check-profiles.mjs     # every feature profile executes and is removable
│   ├── write-if-changed.mjs   # generator helper: only rewrite changed output
│   └── install.mjs            # `npm run setup` wizard
├── src/
│   ├── index.ts           # Worker entry: fetch, queue, scheduled, DO exports
│   ├── types.ts           # Env bindings and shared content types
│   ├── contracts/publish.ts  # Shared types for publish targets and plugin contributors
│   ├── cms-config.ts      # Compiled base blueprint, blocks and taxonomies
│   ├── core/              # Never optional
│   │   ├── extensions.ts  # What core will call if a feature provides it
│   │   ├── feature.ts     # The CmsFeature manifest contract
│   │   ├── schema.sql     # Core tables (users, pages, tags, roles, locales…)
│   │   ├── views/         # The core slice of the view tree — layout, sections,
│   │   │                  #   template maps, snippets, locales, browser scripts
│   │   ├── view-models/   # Prepares data for the core admin screens
│   │   ├── http/          # Request context, forms, body limits, response helpers
│   │   ├── security/      # Security headers, origin checks, IP policy, rate limits
│   │   ├── compliance/    # Regulated policy, classification, record holds,
│   │   │                  #   audit recording and mutation evidence
│   │   │   ├── classification/    # Policy resolution, transaction guards, and retained floors
│   │   │   ├── evidence/pages/     # Draft content, batch edits, and tag associations
│   │   │   ├── evidence/taxonomy/  # Taxonomy snapshots and tag and taxonomy writes
│   │   │   └── regulated/          # Deployment inventory, write containment, and protected pages
│   │   ├── auth/          # Admin authentication and authorization
│   │   │   ├── accounts/  # OAuth, registration, and self-service profiles
│   │   │   │   └── database/  # User display lookups
│   │   │   ├── sessions/  # Authentication middleware, sessions, tokens, cookies
│   │   │   └── access/    # Access guards, roles, permissions, and sync grants
│   │   ├── db/            # Shared D1 sessions, transaction guards, mutation snapshots, ID allocation
│   │   ├── render/        # Liquid, layout, admin chrome (buildBaseProps/renderPage)
│   │   ├── pages/         # Lect, editing, draft metadata, validation, reordering, bulk actions
│   │   │   ├── lect/      # Content model, field access, storage, and conversions
│   │   │   └── database/  # Page queries, counts, and mutation snapshots
│   │   ├── content-types/ # Effective content config and admin listings
│   │   │   └── database/  # Page-type and block-type stores
│   │   ├── search/        # Shared search and Chinese text matching
│   │   │   └── database/  # Page search query builder and execution
│   │   ├── settings/      # Branding, icons, sidebar, and admin preferences
│   │   │   └── database/  # Shared settings reads and writes
│   │   └── durable-objects/  # Live editing, page-sync client, and form tokens
│   ├── generated/         # GENERATED feature registries; do not edit
│   ├── features/          # Optional; each directory is one switchable feature
│   │   ├── publish/       # Publication pipeline, targets, routes and view fragments
│   │   ├── plugins/       # The plugin platform: registry, hooks, proxy,
│   │   │                  #   manage UI, and the /__cms write-back API
│   │   ├── credits/       # Metered billing and the credit summary screen
│   │   ├── search/        # Advanced search screen and bulk actions
│   │   ├── media/         # R2 uploads, /media delivery, the Files browser
│   │   ├── trash/         # Soft-delete holding area
│   │   ├── jobs/          # Queue-backed runner for long admin/plugin actions
│   │   ├── runtime-content-types/  # Admin for DB-defined page/block types
│   │   ├── i18n/          # Languages and translations admin
│   │   ├── plugin-pointer-indexes/ # Schema-only slice: pointer expression indexes
│   │   └── users-roles/   # User and role administration
│   └── routes/            # The composition root: the only hand-written code
│       ├── auth.ts        #   that mounts feature routers and calls feature
│       └── admin/         #   services. OAuth 2.1 login / callback / logout /
│                          #   refresh, and the capability-protected admin
│                          #   routes (pages, tags, settings, profile, JSON API)
├── assets-source/         # Sources compiled into dist/views/assets/ — kept OUT
│   ├── admin.css          #   of the view tree because wrangler serves the
│   ├── richtext-md.js     #   assets directory publicly. tailwind-sources.css
│   └── tailwind-sources.css  # is GENERATED by build:views from the profile,
│                          #   so the stylesheet prunes disabled features
├── dist/views/            # GENERATED by `npm run build:views`: src/core/views
│                          #   plus the enabled features'. This is the directory
│                          #   wrangler uploads — never edit it.
├── dictionary/            # OpenCC tables for Chinese search (copied into dist/views)
├── scripts/
│   ├── build-workerd.mjs  # Self-hosting: bundle, then write a standalone config.capnp
│   └── workerd.sh         # Self-hosting: run workerd, the resizer, cron and restarts
├── Dockerfile             # Self-hosting image: dist/ + Wrangler, no source
├── compose.yaml           # Runs ghcr.io/lionrockjs/0xcms behind a local proxy
├── cms.env.example        # Container secrets template -> cms.env (gitignored)
├── docker/
│   ├── entrypoint.sh      # BASE_URL -> origin settings, migrations, then serve
│   ├── resize.mjs         # Thumbnail service behind IMAGE_RESIZER (self-hosting)
│   ├── runtime-lock.mjs   # Wrangler's slice of package-lock.json for the image
│   ├── update.sh          # Host: pull the newest image and restart if it changed
│   ├── d1-snapshot.sh     # Host (cron): dated D1 snapshots, 30-day retention
│   ├── d1-snapshot.mjs    # Writes the snapshots; run inside a throwaway container
│   ├── memory-check.sh    # Host (cron): restart workerd in place past 720 MiB
│   ├── audit-rules.sh     # Host: auditd rules for direct access to the data
│   ├── audit/             # Host-wide auditd rules: command log and lock
│   └── nginx/cms.conf     # TLS reverse proxy example for the container
├── .github/workflows/docker.yml  # Publishes the multi-arch image to GHCR
├── package.json
├── tsconfig.json
├── wrangler.example.toml  # config template; tests run against it
└── wrangler.toml          # gitignored: this clone's config, made by setup
```

### A feature directory

Every feature reads the same way, so a slice is self-describing:

```
src/features/trash/
├── feature.ts     # The CmsFeature manifest: id, requires, navKeys, baseProps
├── routes.ts      # Admin router (or routes/<name>.ts when it owns several)
├── template.ts    # Server renderer (or templates/<name>.ts)
├── schema.sql     # Its tables, declaring `-- feature: trash`
└── views/         # Its Liquid sections, template maps, snippets, browser
                   #   scripts and locale fragments — same layout as
                   #   src/core/views, merged into dist/views when enabled
```

`feature.ts` is the only thing core sees. Routers are registered separately
(`src/features/routers.ts`) because a router reaches back into the admin chrome
through `renderPage`, and listing them alongside the manifests would make the
import graph cyclic.

A feature may depend on another only by declaring it in `requires`, which is
validated at startup and enforced by the boundary guard. **Today no code feature
declares one.** Each slice installs alone and an absent one is inert:

| Would-be dependency | How it is avoided instead |
|---|---|
| `users-roles` → `credits` | The wallet panels arrive as contributed base props through the generated feature-service registry |
| `users-roles` → `plugins` | Plugin-contributed permissions reach the role editor the same way; without `plugins` it lists only built-in ones |
| `credits` → `plugins` | Priced actions cross the service boundary as untrusted structural shapes the credits feature validates itself |
| `runtime-content-types` → `plugins` | The "owned by" column reads core's `contentTypeContributors` |
| `search` → the import/export provider | The CSV export button reads `importExportHrefs` and hides when nobody provides it |

The only real declared dependency anywhere is in schema: the
`plugin-pointer-indexes` fragment states `-- requires: plugins`, so a profile
that enables it without the plugin platform fails the build. (The credits
fragment's `-- requires: core` is a no-op — `core` is implicit and ignored by
the assembler.)

### Capacity checks

The cron tick logs one `cms.backlog` line with the queues the CMS drains itself:
the audit outbox, open external operations, queued jobs and pending submission
erasures. It warns with `cms.backlog-over-budget` when one passes its budget in
[docs/compliance/capacity-budgets.json](docs/compliance/capacity-budgets.json)
(proposed values, pending approval). Route that warning to an alert.

To measure latency, run a read-only load test against a staging Worker:

```bash
npm run load-test -- -c wrangler.staging.toml --requests 200 --concurrency 10
```

It sends only GET requests to the public paths listed in the budgets file. It
refuses production configs and any site address without a test-environment
label (staging, test, dev, qa, preview, sandbox), and records the run in `.audit/`.

## Regulated deployments

For the opt-in readiness, explicit container inventory and write containment pending durable mutation evidence, see [Regulated deployment profile](docs/audit/runbooks/regulated-profile.md). Regulated mode currently permits protected reads and designated containment/maintenance operations; content/configuration writes, queued jobs, ingestion and recurring billing stay held. Prepare queue consumers and required pinned plugin identities before activation. See [P0 progress](docs/audit/reviews/compliance-p0-progress-2026-10-30.md) for implemented safeguards, verification and remaining coverage.
