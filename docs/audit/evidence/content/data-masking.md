# A.8.11 data masking

The [approved disclosure rules](../../decisions/2026-12-01-blocking-decisions.html) distinguish a user's permission to reveal personal information from a plugin's approval to process a classification. The [control register](../../../compliance/control-register.json) tracks independent review.

## Scope of the change

| Surface | Expected behavior | Tests |
|---|---|---|
| Native page read and edit | Without `pii:reveal`, the server masks recognized contacts and declared sealed fields before rendering the draft, history, preview and diff. Contact page titles and slugs are protected. Restricted editors can submit complete replacements. Echoing the mask preserves the stored value. | `pii-reveal.test.ts`, `field-crypto-pages.test.ts` |
| Access review CSV and settings JSON | Without reveal, the CSV masks user identities and the JSON masks recognized contact values in tag content. Both responses prohibit caching. | `pii-reveal.test.ts`, `config-transfer.test.ts` |
| Plugin page API | Page-type access grants no cleartext disclosure. Responses mask recognized contacts and sealed fields. Comparisons use the masked representation. Sealed filters and searches return no protected matches. | `cms-api.test.ts`, `field-crypto-pages.test.ts`, `field-crypto-search.test.ts` |
| Plugin integration | Sensitive editors use native views without plugin editor scripts. The user header masks name and email. Lifecycle hooks supply stable page references and mask the acting user's name and email. | `plugins.test.ts` |

## Verification on 20 December 2026 UTC

The staged source used revision `af4aae6` plus the masking patch. The separate uncommitted page-list query optimization was excluded. All 4,367 tests across 140 Vitest files passed against this isolated tree. Type checking, profiles, boundaries and generated-file checks passed in the workspace.

An isolated container on `eventuai.local` ran the candidate with networking disabled, a fresh database and synthetic accounts. No deployment secrets or live user records were used. From 02:37:24 to 02:38:24 UTC, the harness checked 15 HTTP responses and stored values after each save.

| Request | Observation |
|---|---|
| Read, edit, preview, CSV and tag JSON for both roles | Ten HTTP 200 responses with PII labels and `no-store`. Restricted bodies contained masks and none of the synthetic originals. Authorized bodies included the expected originals. |
| Invalid restricted save | HTTP 422 with `no-store` and no original values |
| Restricted save with unchanged masks, then replacement | Two HTTP 302 responses with `no-store`. The original name, slug and nested phone survived both saves. The email changed only on replacement. |
| Both roles reload | Two HTTP 200 responses with PII labels and `no-store`. Only the authorized response included the replacement. |

These were HTTP response and database checks. Plugin behavior was verified by automated tests with synthetic plugin registrations. No live third-party plugin was given personal information for testing.

## Deployed build

The CMS service started at 02:38:49 UTC with its original volume. The previous Compose override and a gzip-tested backup of the stopped volume were retained on the host. The running Worker matched the candidate. An HTTPS login request returned 200 and an anonymous access-review request returned 302. The role comparison above used the disposable container, not real user sessions.

- Image `local/worker-cms:a811-7349c647c97d`
- Image SHA-256 `7748c7d4fc6a87267f518ac6ceb3e40dfbac070a537e9a331b18caec58d5f0da`
- Worker SHA-256 `7349c647c97d5e76f2984a3b3d58aeb13c6d16430757341eb60def3d9feb1b62`

## Chromium verification on 20 December 2026 UTC

Headless Chromium driven by Playwright Core 1.65.0 used a loopback relay over SSH to a disposable network-isolated container on `eventuai.local`. The image and Worker digest matched the deployed service. The relay selected a synthetic session for each browser context. The CMS performed its own permission checks. No live account, production volume, or OAuth session was used. This covers browser rendering and CMS authorization. It does not exercise the live sign-in or reverse proxy.

The restricted editor held `content:read`, `content:write`, `users:manage`, `menu:manage` and `tag:write` without `pii:reveal`. The fixture included a contact card with text inputs, a distinct previous email, a nested phone, a second user's identity, and a tag with a mobile number.

| Browser action | Observation |
|---|---|
| Open Users, contact read view, previous version and draft | The restricted responses and DOM omitted the synthetic originals. The editor showed a PII banner and masks for the title, slug, localized name and email. Document responses had `Cache-Control: no-store`. |
| Replace the email and click Save Changes | The POST returned 302. The restricted editor showed `***` again after reloading. The admin saw the replacement in the draft, the old version email in the preview, and the preserved name and phone in the stored content. |
| Download Users access review | Both browser contexts downloaded `PII-access-review-2026-12-20.csv` with HTTP 200. Only the admin file contained the test identity's original email. Native downloads initially omitted the relay's custom headers. The successful rerun used a short-lived synthetic session selector cookie. |
| Download the tag JSON through Settings | Chromium saved a PII-labelled bundle in both contexts. Only the admin file contained the synthetic mobile number. The restricted file contained the mask. |

[Restricted editor screenshot](a811-restricted-editor.png) · SHA-256 `55b44786d02bde102fd253d535ca0536b28e8f2ac54dc70244b6ef1857c86c0a`

## Initial plugin compatibility findings on 20 December 2026 UTC

All three enabled plugins returned HTTP 200 and version 0.1.0 from their manifests through the CMS container's configured `LOCAL_PLUGIN_ROUTES`. Each plugin runs on the host. Direct connections inside the container to its own loopback address do not exercise those routes.

The checks used copies of the deployed JavaScript bundles, verified against the hashes below. The offline harness exposed internal functions for synthetic inputs and disabled network fetches. Import/Export used inert substitutes for two Cloudflare base classes. These are focused compatibility tests, not live plugin operations. No plugin permissions or deployed code changed during verification.

| Plugin | Result | Observed behavior and next action |
|---|---|---|
| Enterprise Form | Blocked | With a valid synthetic email, the admin had nine duties and a separate requester had the request duty. With the CMS header email set to `***`, both lost every duty and the admin dashboard handler returned 403. The plugin checks email syntax before granting duties. Bind authenticated staff to the stable CMS user ID and verify email-dependent approvals separately. The hook handler checks page type, which remains present in hook references. |
| Contacts | Partial | A reader retained read access without reveal or write access. The recipient selector accepted `***` as a primary email. A mock save returned 303 and attempted to submit that mask. Disable recipient selection and email operations for unavailable addresses. No live write or email was sent. |
| Import/Export | Partial | Both restricted CSV handlers returned 403. The CSV formatter preserved masked name, slug and email fields and an ordinary status. A user with reveal still receives masked contact data through the plugin page API. This CSV cannot provide a complete backup. Verify round-trip imports separately. |

| Deployed plugin | Worker SHA-256 |
|---|---|
| Contacts | `bac129bab30f94da4cb552406e5b7dca13bd20c35f7acaab1338e99a2b6e0cfa` |
| Enterprise Form | `7719a4b1f020fef387cc3a106e699178766ab6b78e017b5e8736940577b36933` |
| Import/Export | `c028a8a831b91676af9652e43452cfc501c67387178058240caf10148665a328` |

## Enterprise Form and Contacts retest on 20 December 2026 UTC

The two plugins were backed up, rebuilt and restarted individually on `eventuai.local`. The CMS and Import/Export deployments were unchanged. Both live manifests returned 200 and direct unauthenticated dashboard requests returned 403. The following handler checks ran on the host with synthetic inputs against the bundled JavaScript embedded in each plugin's workerd configuration. No live contact was edited and no email was sent.

| Plugin | Result | Deployed Worker SHA-256 |
|---|---|---|
| Enterprise Form | Passed the masked identity checks. A masked admin had all nine duties, a requester had only their assigned duty and a viewer with no grants had none. Empty IDs were refused. | `1ae15354d4377e9f42b60f29415d7655c4f9c03a513a3a175f4f1bc39143a790` |
| Contacts | Passed the email checks. Masked primary selection and status change returned 400. Clearing a hidden primary returned 403. No mock writes occurred. Selecting a visible fixture address returned 303 with one mock write. | `b99ebbe92e59e8075c337337e47b4b98334ada9c3c1b15e55bbd0133d35a7d4d` |

Enterprise Form used base `4ab3d48`. All 35 permission tests passed on the host, including HTTP 200 for the synthetic admin and requester dashboards with a fake CMS. Local type checking passed and 611 tests passed with two optional native PDF tests skipped. A masked account uses a stable `cms-user:<id>` key for legacy identity comparisons. The mail sender rejects these keys and the shared mask. The key does not establish ownership of historical records assigned by email. Those workflows require separate verification.

Contacts used base `19eb4b0` plus the email handling patch. All 57 tests passed on the host, and type checking passed locally. The separate working tree with ongoing profile and verifier edits passed all 83 tests. Those unrelated changes and the local-only profile badge adjustment were excluded from deployment.

## Signed-in browser verification and historical assignments on 20 December 2026 UTC

After Microsoft sign-in, Chrome rendered all four routes through the live `eventuai.local` CMS proxy. The checks were read-only. No approval, restoration, import, or external email verification was submitted.

| Live admin route | Observed result |
|---|---|
| [Enterprise Form dashboard](https://eventuai.local/admin/plugins/enterprise-form/dashboard) | E-forms, Waiting for you, recent forms and Setup rendered. No waiting or recent forms appeared. |
| [Forms](https://eventuai.local/admin/plugins/enterprise-form/forms) | The All forms filter showed no forms. |
| [Contacts](https://eventuai.local/admin/plugins/contacts/contacts) | The contact list rendered with zero contacts. |
| [Email Quality](https://eventuai.local/admin/plugins/contacts/email-quality) | The screen rendered with zero unverified addresses. Live recipient selection was not exercised because the active list was empty. |

### Stored data

Read-only counts from the CMS database found no active or trashed `eform` instances, no associated versions, and no retained `plugin.form.*` audit rows. There were no active form definitions. The seven deleted definitions contained 20 approval steps, ten of which referenced empty groups. Their 16 historical snapshots contained 50 approval steps, 24 of which referenced empty groups. These counts describe template versions, not separate approval requests. All eleven configured groups had zero email entries. The approval matrix was disabled, with no rows or readers, and there were no approval profiles. No email addresses were found in saved workflow and initiator rules, groups, lists, profiles or the matrix. No assignment migration was performed. These observations apply to the inspected database, not external backups or other tenants.

### Historical assignment compatibility before mapping

A read-only test on the host loaded the deployed Enterprise Form bundle with SHA-256 `1ae15354d4377e9f42b60f29415d7655c4f9c03a513a3a175f4f1bc39143a790`. Network calls were disabled. A synthetic in-progress form had an approval step assigned to an email address. The test evaluated visibility, inbox membership and permission to decide without submitting a decision.

| Synthetic identity | Can view | In inbox | Can decide |
|---|---|---|---|
| Named email and approve duty | Yes | Yes | Yes |
| Same CMS ID and approve duty after masking | No | No | No |
| Different masked account with approve duty | No | No | No |
| Masked admin | Yes | No | No |
| Named email without approve duty | Yes | No | No |

Blank, masked and unrelated assignees also denied the masked approver. The dashboard access fix restores role-based duties. An email-only assignment has no verified association with the new `cms-user:<id>` key. Before importing such assignments, establish an audited mapping from verified historical email ownership to CMS IDs, or obtain explicit reassignment. Confirm the intended approver regains access while unrelated accounts remain excluded. Populate and review group membership before reactivating deleted templates.

## Verified historical approval mapping on 20 December 2026 UTC

Enterprise Form on eventuai.local now supports an expiring mapping for a single pending approval. An operator must verify ownership at the time of assignment and retain the review evidence. The read-only verifier in `scripts/verify-approval-ids.mjs` checks the review reference format, active CMS identity, unique matching email, OAuth provider and subject, requester and pending step at issuance. See the Enterprise Form runbook in `docs/historical-approvals.md`. Each request checks the masked CMS ID, approve duty, tenant, form, update timestamp, round, step, assigned address and expiry. Decisions retain the CMS actor.

The local type check and 622 tests passed. All 44 targeted permission and identity tests passed on the host with isolated data, including a simulated decision. In a separate network-disabled check of deployed bundle SHA-256 `83a3f808b1882bb1073872ba4ba9eb585640acfb145ff2e6360e5ead66bb7734`, a synthetic mapped approver could view, see the inbox item and decide. All three checks denied access for a missing mapping, different user, different tenant, missing duty or expired mapping.

The live manifest returned HTTP 200 and the unauthenticated dashboard returned HTTP 403. Signed-in Chrome showed an empty inbox and forms list. Read-only inventory found zero active, pending or trashed forms. No live mappings were issued or decisions submitted. Repeat ownership review and account checks for any future import.

## Enterprise Form routing review on 20 December 2026 UTC

**Hold restoration of all seven templates.** The eventuai.local trash records retain active status. The live CMS has no active definitions. All eleven settings groups have zero addresses. None of the 21 department options has a head. The 16 version snapshots add no further named assignment groups. The review used read-only SQLite queries and the deployed bundle identified above with fetch disabled. No settings, memberships or templates changed. No mail or approvals were sent.

| Deleted template | Required routing and other uses | Result with current settings |
|---|---|---|
| Staff onboarding | `it` and `hr` checklists, `hr` completion notice | Both teams had unassigned work. |
| Staff off-boarding | `it` and `hr` clearance, `hr` completion notice | Both teams had unassigned work. |
| Petty cash reimbursement | Department head and `hr` processing | Both required reviews failed. The runtime adds the department review. |
| E-procurement | Department head, then `cfo` and `ceo` above 30,000 contract price. Completion goes to `hr_team` and `procurement`. Procurement can close orders. | One routing error at 30,000 and three at 30,001. The completion notice was skipped. |
| Purchase order | `procurement` initiation, prior signers or conditional `cfo` and `ceo` fallbacks, `finance` notification and closure | Ordinary requester blocked. The original resolver skipped missing executive fallbacks. See the remediation below. |
| Goods received note | Department head from the selected option | No named group dependency. Required review failed for every department. |
| Payment request | Department manager, selected executives from `agm_pm`, `cio`, `cfo`, `coo`, `gm`, `ceo`, then `finance` processing and notice | Two baseline errors. Each executive selection tested separately added one error. |

### Simulation and restoration conditions

- In memory, vary the department across all 21 options. Petty cash, e-procurement, goods received and payment requests each failed for 21 of 21 options. Adding synthetic heads and group members to a copy resolved the route errors and produced a head step in every case. Both staff workflows also resolved with synthetic members. These checks exercised route construction only.
- For a purchase order with `order_total_hkd = 51000`, `pr_remaining = 1` and `pr_ordered_after = 51000`, both executive conditions held. Without source signers or fallback members, the resolver skipped all four source stages and returned zero errors. Supplying prior executive signers or populated fallback groups produced both executive steps. Preserve legitimate optional source skips while blocking missing required fallbacks. Test both threshold boundaries and a real linked workflow in isolation before release.
- A synthetic procurement address passed the requester's start check when listed. A masked CMS ID with the same request duty failed. Historical mappings cover a pending approval only. Extend verified identity matching to new routing, checklist, initiation and closure checks before relying on masked accounts. Test with authorized and unrelated restricted users.
- Obtain owner-approved membership for the eleven groups and head assignments for each enabled department. Keep `hr_team` completion recipients separate from `hr` processors. Confirm notification recipients and closure rights separately. Review the wider Finance, HR and IT permissions before granting membership. Verify each restored template in isolation before exposing it to staff.

## Purchase-order routing remediation on 20 December 2026 UTC

The [purchase-order verification report](purchase-order-routing.md) records the deployed fix, threshold tests and remaining restoration conditions.

## Verified CMS routing on 20 December 2026 UTC

Enterprise Form deployed to eventuai.local with Worker SHA-256 `964a0602012d7e693da762366b1909c286245c5785d38f9a6dd544f4c6f55fc9`. The operator verifier now supports `--groups`. The private `VERIFIED_ROUTING_GROUPS` binding is separate from historical approval grants. See Enterprise Form's `docs/verified-routing.md` for issuance and revocation.

- Type checking and 633 local tests passed. On the host, 99 tests passed in an isolated tree with synthetic data. A linked purchase request and order test exercised a masked buyer, permission removal before submission, retained draft ownership and successful authorized submission against a mock CMS.
- Before and after restart the compiled Worker passed in-memory checks using read-only copies of the deleted purchase order, staff onboarding and staff off-boarding definitions. Synthetic procurement members could start an order. Wrong group, tenant, missing duty, absent grant, expiry and removal failed. CFO and CEO fallback steps required the correct approver and denied self-approval. HR and IT could act only for their own checklist teams. The earlier missing-approver and threshold regression checks also passed.
- The running manifest returned HTTP 200 and exposed both group match fields and the requester ID field. Anonymous dashboard access returned 403. Signed-in Chrome showed empty Forms and dashboard views. No live user received a grant, no live orders were submitted and no template was restored.
- All 11 groups remain empty. Before restoration, verify owner-approved members and department heads, exercise real restricted accounts through the CMS proxy, and confirm the new attributes survive masked reads and writes. Department option matching and order closure are outside this change. Keep A.8.11 partial.

## Verified department heads on 20 December 2026 UTC

The Enterprise Form Worker on eventuai.local has SHA-256 `b5c505fd6ea8edafee0124460b67278b38109cac3554734ab3a05247acee4fc9`. The operator verifier accepts reviewed departments and groups together with `--routing`. Group-only reviews no longer require historical form metadata. Department grants depend on the tenant, exact option value, configured address and verified CMS ID. The approved account must still have the approve duty, match the assignment snapshot and remain a head for that option. See the Enterprise Form runbook `docs/verified-routing.md`.

Type checking and 638 local tests passed. Six isolated host suites passed all 122 tests. Tests covered shared addresses, profile-selected heads, staff choices, removal and decision history. The following checks ran against the compiled Worker before and after restart with network fetch disabled. They used read-only copies of the four deleted definitions and all 21 stored option values. A temporary SQLite fixture supplied 21 synthetic individual identities and OAuth links. Supporting groups were populated only in memory.

| Deleted template | Department checks passed |
|---|---|
| Petty cash reimbursement | 21 of 21 |
| E-procurement | 21 of 21 |
| Goods received note | 21 of 21 |
| Payment request | 21 of 21 |

For every combination the intended head could view the form, see the pending step and pass the decision check. Another department, absent or expired grants, removed membership, missing duty and another tenant failed all three checks. Self-approval was refused. Empty department lists produced routing errors. The initial deployment check rolled back when the test fixture omitted Finance. An isolated comparison confirmed that payment requests independently require Finance. Both complete runs then passed with the corrected fixture. The manifest returned HTTP 200 and the unauthenticated dashboard returned HTTP 403.

No live grants, approvals or membership changes were made. All 21 options still lack heads, all 11 groups are empty and seven definitions remain deleted. Before restoration, obtain reviewed assignments and exercise actual restricted accounts through the CMS proxy, including persistence of assignment snapshots. A.8.11 remains partial.

## Remaining review

No existing page-type or capability approval explicitly authorizes disclosure by classification. No plugin has been granted new access. Plugins relying on cleartext contact details, header identity strings, hook titles or slugs, or searches over sealed fields need compatibility review. Masked snapshots cannot distinguish concurrent edits that change only hidden values.

The field rules recognize structured contact keys and declared paths. They do not detect arbitrary personal data in prose, arbitrary configuration strings or unrelated field names. Review tenant-specific fields, search inference on unsealed text, plugin-owned views and exports, and imports of masked bundles before closure. A masked export is unsuitable as a complete backup. The owner and independent reviewer must assess the remaining paths and record their acceptance.
