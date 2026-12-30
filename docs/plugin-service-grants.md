# Service grants for unattended plugin jobs

Use one grant per administrator-approved job and tenant. Keep a record of who approved the job, its purpose, scope, expiry, renewals and revocation. The grant narrows the plugin's existing manifest and host approvals. Pairwise request signing still applies.

## Supported operations

| Action | Required scope | Restrictions |
| --- | --- | --- |
| `page-create` | `types` | Single and batch creates and copies with an explicit page type. A positive fee returns `401 acting_token_required` |
| `page-update` | `types`, and `records` or `wholeTypes` | Single and batch edits |
| `page-delete` | `types`, and `records` or `wholeTypes` | Moves pages to trash by every deletion route. The grant must cover each page the call trashes |
| `page-publish` | `types`, and `records` or `wholeTypes` | Publish, unpublish, and publication windows on creates and edits the job may make |
| `place-hold` | `types`, and `records` or `wholeTypes` | `POST /holds` |
| `page-read` | `types`, `reveal`, `destination`, and `records` or `wholeTypes` | Shows ordinary contact values on page reads. See below |
| `file-upload` | `prefixes` | PUT within approved directories |
| `file-delete` | `prefixes` | DELETE within approved directories with an operation ID |
| `usage-report` | `credits` | `POST /credits/usage` for the listed recurring credit keys |

`records` lists page UUIDs. `wholeTypes` lists types from `types` whose every page the job may touch, now and later. Use it only for a job that sweeps a type, such as an hourly reminder, and say so in the approval record. If one page in a request is outside the grant, the whole request returns `403 forbidden_service_action` and nothing changes. Every other action, such as tags, also returns 403.

A job without a user never reaches a page with limited access. Do not use a job to retry a denied user action.

### Real values for a job

Plugins are sent `***` for contact values. An unattended job sees the real ones only when all of this holds:

- the grant has `page-read`, the type is in `reveal`, and `destination` names where the values go
- the page is within the grant
- an administrator has approved `reveal:<type>` for the plugin

Pages outside the grant are still returned, with `***`. Fields classed `spi` or `phi` are never shown to a job, and neither are values in the answer to a write. Use one grant per destination. The audit log records each disclosure under `plugin:<id>:job:<job>`. A job that needs no real values reads without the service token.

## Allow a job from the CMS

If the plugin lists its jobs in `serviceJobs`, open **Plugins → Edit → Service access** and press **Allow**. The CMS makes the token, stores its digest and the scope you saw, and sends the token to the plugin. There is nothing to copy or restart. Grants last 90 days, and the CMS renews them by itself until you revoke them. **Renew** does the same at once. Either way the old token stays valid for ten minutes. **Revoke** ends every token issued here for the job at once.

- Allowing a job needs `plugin:manage`, and also `pii:reveal` if the job reads real contact details. The `reveal:<type>` approvals under Page types are still separate.
- With independent approval on, another administrator must approve the job. A renewal with the same scope does not wait.
- Automatic renewal starts 30 days before expiry, in the CMS's scheduled work, one job per run. If the plugin does not confirm the new token, the old one keeps working and the CMS tries again a day later. The page says when a renewal is unconfirmed, or when 14 days or less are left.
- Only an unchanged grant is renewed. The audit log shows `plugin.service_job.renew` by `system:service-renewal`. A disabled plugin's jobs are not renewed. Without scheduled work (`CRON_SECONDS=0` when self-hosted), renew by hand.
- If a new plugin version asks for different access, the page says so and the job keeps its earlier scope until you allow it again.
- The grant belongs to this CMS's origin and the plugin's URL. Changing either stops the job until you allow it again.
- Grants in `PLUGIN_SERVICE_GRANTS` keep working and show as "set on the server". Once a job is allowed here, remove its old entry from the secret: **Revoke** does not touch it.

Use the steps below for a plugin without `serviceJobs`, or for a job limited to single pages.

## Issue and install by hand

1. Declare `"requiresSecurity": ["scoped-service-identity"]` in the public manifest, preserving existing requirements. Check the tenant origin and the durable registration UUID in `plugins.uuid`. A replacement registration needs fresh approval.
2. Prepare a private JSON policy outside the checkout. Replace the example values and choose a short expiry in future Unix **seconds**.

```json
{
  "tenant": "https://cms.example.test",
  "registration": "replace-with-registration-uuid",
  "plugin": "example-plugin",
  "job": "reports",
  "expires": 1893456000,
  "actions": ["file-upload"],
  "prefixes": ["reports/"]
}
```

3. Run the offline issuer from the host checkout with a new output directory under a protected parent.

```sh
node tools/issue-plugin-service-grant.mjs /private/path/policy.json /private/path/new-grant
```

4. The issuer creates a directory with mode 0700 and two files with mode 0600. Merge the single entry from `host.json` into the existing JSON array in the host deployment secret `PLUGIN_SERVICE_GRANTS`. Preserve other grants. Store only the digest and policy on the host. Transfer `plugin.token` over a protected channel into the secret store for that plugin, job and tenant. Keep both files out of source control and remove temporary copies after installation.
5. With SDK 0.6.2, construct a dedicated `new CmsClient({ cmsUrl, pluginId, pluginSecret, serviceToken })` at execution time. Discovery runs without the service token. Do not put credentials in URLs, browsers, logs or queued payloads. Never combine user and service headers. Test allowed and denied calls in staging, including revocation and expiry.
6. Rotate by issuing a fresh grant, updating the job, and setting `revoked` to true on the old entry. Revocation takes effect as the new policy reaches each host instance. Check that the old token fails. Preserve the revoked entry until strict enforcement is active or the registration is retired.

## Jobs in the sibling plugins

Taken from the code and from test runs against a CMS double that enforces proof. `wholeTypes` is the same as `types`. Store each token under the name shown: in `vars` of the plugin's `TENANTS` record for that CMS, or as a Worker secret when the plugin has a single CMS set with `CMS_URL`.

| Plugin | Job | Token name | `actions` | `types` | `reveal` |
| --- | --- | --- | --- | --- | --- |
| Eventbrite | 15-minute sync and webhook | `SERVICE_TOKEN_SYNC` | `page-create`, `page-update`, `page-publish` (event dates) | `event`, `mail_list`, `guest`, `eb_connection` | none |
| Event Action | scheduled actions | `SERVICE_TOKEN_ACTIONS` | `page-read`, `page-update` | `event_action`, `guest` | `event_action`, `guest` |
| Media Watch | sweep | `SERVICE_TOKEN_SWEEP` | `page-create`, `page-update`, `page-publish` if a watch publishes or sets dates | `media_watch` and the watched pages' types | none |
| Google Sheet | edit callback | `SERVICE_TOKEN_IMPORT` | `page-read`, `page-update`, `page-publish` (date columns) | the synced types | the synced types with contact details |
| Procurement | hourly deadlines | `SERVICE_TOKEN_DEADLINES` | `page-read`, `page-update` | `rfq`, `estimate_request`, `purchase_order`, `contract`, `supplier_profile` | `supplier_profile` |
| Procurement | signed links | `SERVICE_TOKEN_LINKS` | `page-read`, `page-create`, `page-update`, `file-upload` (`procurement/`) | `requisition`, `estimate_request`, `rfq`, `quote`, `purchase_order`, `supplier_profile`, `supplier_invoice`, `organization` | none |
| Enterprise Form | daily reminders | `SERVICE_TOKEN_REMINDERS` | `page-read`, `page-update` | `eform`, `eform_client` | `eform`, `eform_client` |
| Enterprise Form | scans and email | `SERVICE_TOKEN_INBOUND` | `page-read`, `page-create`, `page-update`, `file-upload` (`enterprise-form/`) | `eform` | `eform` |
| Enterprise Form | signed links and start pages | `SERVICE_TOKEN_LINKS` | `page-read`, `page-create`, `page-update`, `place-hold`, `file-upload` (`enterprise-form/`) | `eform`, `eform_expiry`, `contact` | `eform`, `contact` |

The six plugins above require `scoped-service-identity` in their manifest, so the host enforces proof for them and each job stops until its token is installed. Signed links of Procurement and Enterprise Form then answer 503. Settle these before deploying them:

- **Roles.** The host also checks each signed-in user's own role: `content:read` to open records, `content:write` to save, `media:upload` for files, `content:delete` to delete, and `content:publish` to publish or set dates. A role with only a plugin's own duties gets `403 forbidden_user_action`. This matters most for Procurement and Enterprise Form, whose requesters and approvers often have no content role. A plugin that declares `permit:own-pages` avoids it: once an administrator approves that under Plugins → Page types, `plugin:access` and one of the plugin's own permissions are enough to read, save and trash pages of its own types and to use its files. `permit:approved-reads` adds reading the other types approved for it, such as contacts. Publishing, dates, tags and `records:hold` still need the user's own permission. Enterprise Form and Procurement declare both.
- **Retention holds.** Whoever completes an Enterprise Form needs `records:hold`, which only `admin` has by default. Without it the form completes, but no hold is placed, and only the plugin's log says so.
- **Signed links.** Procurement sends service proof for public writes only. Its page reads use masked results. Do not grant disclosure to that job. Enterprise Form links show real names and addresses to whoever holds the link, by the operator's decision of 2026-12-31: approving by link needs the approver's real address. Test the public workflows with real masking enabled, including delivery of notifications and preservation of hidden fields.

Roll out one plugin and CMS at a time: this host with migrations 0035 and 0036 applied, then the grant, the token and the new plugin version together. A grant enforces proof as soon as it is installed, and its token is refused until the host has read the new manifest.

### Check-in, Ticket and Events

Use separate tenant credentials. A missing or malformed credential stops the corresponding write. The plugins require `scoped-service-identity`. Never configure disclosure for public links, orders or QR codes.

| Plugin | Credential | Scope to review |
| --- | --- | --- |
| Check-in | `SERVICE_TOKEN_CHECKIN` | Update `guest` after verifying the QR code |
| Ticket | `SERVICE_TOKEN_ORDERS` | Read checkout records, create and update `ticket_order`, update ticket counts, promos and guests |
| Ticket | `SERVICE_TOKEN_STRIPE` | Read and update the order and associated records on a verified webhook |
| Events | `SERVICE_TOKEN_RSVP` | Read and update `guest` and `rsvp_response`, create plus guests |
| Events | `SERVICE_TOKEN_TEMPLATES` | Read the event and create sample `edm` pages |
| Events | `SERVICE_TOKEN_MAIL` | Read mailing data, publish the event, list, email and guests, update `mail_list`. Sending requires separate approval for guest addresses |

A service grant cannot pay for a priced creation. Review cost settings before enabling any job that creates pages.

The Form plugin (both checkouts) has none: visitors submit to the public form Worker, which does not use this API, and its hook only writes a log line.

## Cutover

Proof is required by default. Only an explicit `PLUGIN_ACTING_USER_STRICT = "false"` enables legacy behavior. Registrations with a grant or a manifest requirement for `acting-user-required` or `scoped-service-identity` still require proof during a legacy cutover. Expired or revoked grants cannot authorize work.

Inventory interactive clients and public, scheduled and queued jobs before upgrading. Check that user calls carry a verified acting token, job calls are separately approved and unsupported jobs have been stopped or migrated. Verify rejection of pairwise-only writes for every registration. A plugin can also turn enforcement on for itself by requiring `acting-user-required` in its manifest. The host offers that control in discovery only to registrations it enforces it for.

To see what enforcement would refuse, search the Worker logs for `without user or service proof`. The host writes one line per plugin and action in each isolate, without user or page details. An empty search proves nothing until every scheduled job has run.

Where proof is enforced, the host also checks the role of a proven user on reads (`content:read`), new tags (`tag:write`) and new taxonomies (`taxonomy:write`). An approved `permit:own-pages` stands in for `content:read`, `content:write`, `content:delete` and `media:upload` on the plugin's own types and files.

For file deletion, repeat a `503` or `409 operation_in_progress` with the same operation ID. The host remembers which stored version the ID may delete, finishes an interrupted deletion and leaves a later upload alone. An interrupted attempt can hold the file for up to five minutes. An upload during that time returns `503 file_busy`. Deletions interrupted before migration 0035 have no version on record and stay at `operation_in_progress`: check the file, then use a fresh ID.
