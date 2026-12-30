# Service grants for unattended plugin jobs

Use one grant per administrator-approved job and tenant. Keep a record of who approved the job, its purpose, scope, expiry, renewals and revocation. The grant narrows the plugin's existing manifest and host approvals. Pairwise request signing still applies.

## Supported operations

| Action | Required scope | Restrictions |
| --- | --- | --- |
| `page-create` | `types` | Single and batch creates with an explicit page type, no positive fee and no publication window |
| `page-update` | `types` and `records` | Existing page UUIDs only, including batch edits. No change to publication windows |
| `file-upload` | `prefixes` | PUT within approved directories |
| `file-delete` | `prefixes` | DELETE within approved directories with an operation ID |

Service calls to other actions return 403. This includes duplicate, page deletion, publication, disclosure of real values, holds and usage reports. An ordinary masked read uses a separate client without the service token. Do not grant an unattended job access to limited pages or use it to retry a denied user action.

## Issue and install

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

## Cutover

A registration declaring this capability or present in the grant array requires proof for protected mutations, even if its grant expired or was revoked. Removing its last entry and the manifest requirement together can restore legacy behavior. Unprovisioned legacy registrations still allow some signed mutations without verified user proof by default.

Inventory interactive clients and public, scheduled and queued jobs before enabling `PLUGIN_ACTING_USER_STRICT = "true"` in host variables. Check that user calls carry a verified acting token, job calls are separately approved and unsupported jobs have been stopped or migrated. Verify rejection of pairwise-only writes for every registration. The host does not yet advertise full `acting-user-required` conformance.

For file deletion, investigate `file_delete_unconfirmed` using the operation ID, audit events and current object metadata. Do not repeat with a fresh ID until the original outcome and current generation are known. The bucket and the audit database commit independently.
