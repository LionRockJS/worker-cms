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

## Restricted-user browser verification for routing on 20 December 2026 UTC

**Keep all seven templates deleted.** Authorization controls behaved as expected in the isolated checks. The Procedure section exposed synthetic routing addresses in 98 of 100 authorized detail views with `pii_reveal: false`. All 84 department views and 14 group views displayed at least one fixture address. The two completed notification views omitted the procedure. The test demonstrates a disclosure path. It does not establish that real addresses were disclosed on the live site.

### Scope and method

The host loaded Enterprise Form bundle `b5c505fd6ea8edafee0124460b67278b38109cac3554734ab3a05247acee4fc9` and read the seven deleted definitions and configured option values from eventuai.local in a read-only transaction. The test used a separate in-memory CMS, synthetic grants, masked non-admin identities and fixture addresses. The plugin resolved routes and handled admin GET requests. The plugin's Liquid test renderer produced HTML for each identity separately. Chrome displayed the results in batches over a loopback SSH tunnel with scripts and submissions disabled. Counts refer to rendered views. The test did not exercise live sign-in, the CMS proxy, client scripts, stored writes, outbound mail or approval submission.

### Results

- The 35 dashboards covered 21 heads, 11 routing groups and three negative controls. Each head saw exactly the four expected pending items for their department. The three negative controls had no fixture links. All 97 unrelated direct form requests showed Form not found with no action buttons or fixture addresses.
- The second pass used only approve duty for approval steps and request duty for checklists and completed notices. The same 100 views were checked with an unrelated or insufficient duty and again after removing the configured addresses while retaining the grants. Each negative pass denied all 100 views. After removal the Procurement purchase-order editor also returned HTTP 403.

| Restricted identity | Visible outcome at minimum duty |
|---|---|
| All 21 department heads | Approve enabled on each of petty cash, e-procurement, goods received and payment request, 84 views total |
| CFO and CEO | Approve on their respective e-procurement and payment steps, four views |
| AGM PM, CIO, COO and GM | Approve on the selected payment step, four views |
| HR and Finance | Complete review for petty cash and payment processing respectively |
| HR and IT | Only their own team checklist on onboarding and offboarding, four views |
| HR team and Procurement | Completed procurement appeared as a notification. Only Procurement saw Create purchase order. |

The purchase-order editor opened for Procurement. HR team, an unrelated account and a Procurement member lacking request duty received HTTP 403. Order closure was outside this check. The two test listeners were stopped and the live manifest returned HTTP 200. No live records, memberships, assignments or templates changed.

### Required remediation before restoration

Enterprise Form `src/pages.ts` sends chain and flow data to the detail view. In `src/flow.ts`, `formChain` joins assignee and reviewer addresses into strings, and `views/snippets/chain.liquid` displays those strings. Restrict the data sent to the browser and check alternate flow views and reviewer fields. Repeat the permission and masking tests through the CMS proxy with restricted sessions. Obtain owner-approved assignments for all enabled groups and department options before activating workflows.

## Procedure masking fix and local proxy verification on 20 December 2026 UTC

**Deployed to eventuai.local. The live restricted-user check is still outstanding.** It was deployed from the Enterprise Form working tree on base `60c437d`, and later committed with the masking changes below as `701d25a`. Keep all seven templates deleted.

Enterprise Form now reads `pii_reveal` from the CMS identity header. Without it, the server replaces every address in the Procedure route, flowchart, reviewer and endorsement fields with `***` before the view data is sent. This covers submitted forms, draft editors, the builder overview and the builder preview. Type checking and 642 tests passed. The six new tests failed on the previous source.

The browser check used disposable copies of CMS commit `6b70561` and the fixed plugin on a development Mac, with a new database, synthetic accounts, synthetic grants and fixture addresses. Requests passed through the CMS session, permission and plugin proxy code. The definitions were the plugin's starter versions of the seven templates plus one with fixed addresses, not the copies stored on eventuai.local.

| Identity | Views with a Procedure | With route addresses, previous source | With route addresses, fixed source |
|---|---|---|---|
| Applicant, submitted forms | 16 | 16 | 0 |
| Department head and team member, pending forms | 6 | 6 | 0 |
| Manager without `pii:reveal`, submitted forms | 16 | 16 | 0 |
| Manager with `pii:reveal`, submitted forms (control) | 16 | 16 | 16 |
| Unrelated account | 0 | 0 | 0 |

These counts scan the view data in the proxied response. Chrome then rendered the e-procurement and staff onboarding forms for the restricted department head. Approvers and reviewers showed `***`, the page contained no fixture address, and Approve and Reject remained available. Nothing was submitted.

Outside the Procedure, draft editors and builder previews still send configured addresses to restricted users in `people` and `approvers`, which supply the address pickers. Masking those values would stop applicants choosing approvers, so they need a separate decision. The approver-level editor and the email history were not populated in this test.

Before deployment, all 235 compared source, view, script and configuration files on eventuai.local matched `60c437d`. The previous source, bundle and configuration were backed up on the host. All 77 tests in the three targeted suites passed there before the restart. Only the Enterprise Form process was restarted. Its manifest returned HTTP 200 and the unauthenticated dashboard returned HTTP 403. The deployed Worker SHA-256 is `64a36aec2023b0539992d1fbd26526f64d8ef8ab4a40472b154ec7cf09ca0848`.

A first live attempt stopped before any Procedure was displayed. With a signed-in builder account, creating a test template returned `401 acting_token_required`, and the builder still listed no forms. The CMS requires a signed acting token when the user belongs to a login account in `profiles` mode. Enterprise Form does not send one. This rule was already in the deployed CMS and is unrelated to the masking change. The check was then repeated with individual accounts. The live dashboard also reports that email delivery is not configured.

**Live proxy result.** An administrator created and published one test template, `zz_mask_test` (ID `23403875776390`), with five made-up `example.invalid` addresses: two approvers, one checklist team, one notice recipient and one reviewer. The administrator's builder overview showed all five, which confirms that the template held real values to mask. A second account, which could start forms, received HTTP 403 from the builder and saw its own name and email as `***`, then created and submitted one form (ID `23403909531498`, number `ZZT-2026-0001`). No email was delivered.

| Page seen by the restricted applicant | Addresses in proxied response | Addresses in browser page | Result |
| --- | ---: | ---: | --- |
| New form, including Procedure | 0 | 0 | Pass |
| Saved draft, including Procedure | 0 | 0 | Pass |
| Submitted form, including Procedure and email history | 0 | 0 in these sections | Pass |
| Banner shown directly after submitting | Not applicable | 3 | **Fail** |
| Print page | 1 | Not rendered | **Fail** |

The Procedure fix works live for the applicant. The department head, approver and manager views were checked only in the local proxy test above. The live check found two disclosures outside the Procedure. Both were then fixed, as recorded below:

1. When notification emails fail, `emailNote` in `src/notify.ts` puts the recipients' full addresses in the confirmation message. The message is passed in the page URL, so the addresses can also reach browser history and request logs.
2. The print view in `src/print.ts` prints reviewer addresses without checking `pii:reveal`. The PDF uses the same view, and the versions comparison also lists reviewers. Both were identified by reading the code, not tested.

**Banner, print and versions fix.** The failed-email message now gives only a count, for every user. For viewers without `pii:reveal`, addresses are also removed from every other message an admin action passes in the URL, from the people named in print and PDF output, and from the approvers and reviewers in the versions comparison. Answers entered on a form are unchanged. Records kept by the system (completed PDFs, generated documents and SharePoint copies) and pages opened from emailed links still carry full addresses.

Typecheck passed, and the full suite passed with 647 tests and 2 skipped. The new print, versions and message tests failed when their masking was switched off. On eventuai.local, 82 tests in the three targeted suites passed before the restart. The manifest returned HTTP 200 and the unauthenticated dashboard returned HTTP 403. The deployed Worker SHA-256 is `a64f4e04d22e86d7858717c46eadd054bd9b27969e3f543ae1cd04b0a4691136`.

The same restricted applicant then repeated the check on form `ZZT-2026-0001`:

| Page | Fixture addresses | Result |
| --- | ---: | --- |
| Submitted form | 0 | Pass |
| Print page | 0 | Pass |
| Versions comparison, with split text rejoined | 0 | Pass |
| Banner and page URL after adding a comment | 0 | Pass, "emails not sent: 1" |

Not covered live: resending an email, because the test browser cannot accept its confirmation prompt (covered by an automated test); a generated PDF, because this host returned the print page as HTML; and a second submission, although submitting uses the same message function as commenting.

**Certificate fix.** Reading the code also showed that the certificate of completion listed the applicant's and signers' addresses without checking `pii:reveal`. These are now masked for viewers without it. Signers' display names, the seal check and file fingerprints are unchanged. The new test failed before the change. Afterwards typecheck passed and the full suite passed with 648 tests and 2 skipped. On eventuai.local, 83 targeted tests passed before the restart, and the manifest and unauthenticated dashboard returned HTTP 200 and 403. The deployed Worker SHA-256, replacing the one above, is `ff359086625e506bd0e32d2b7b035c24a754a9bb01333ac7ac50683b6b5c2687`.

The restricted applicant's live certificate page returned HTTP 200 and contained no address. This is not proof of the certificate masking: only that masked account had acted on the form, so there was no address to hide. The masking itself is shown by the automated test. The submitted form, print page and versions comparison were rechecked on this build and contained no address.

**Partial masks.** At the owner's request, Enterprise Form now shows a partial address, such as `co***n@ou***k.com`, in place of `***`, so staff can tell people apart. It follows the same rule as `maskPrivateValue` in the CMS's `src/core/render/privacy.ts`. The domain suffix stays readable, as do up to three characters of each masked part. This applies wherever the sections above say Enterprise Form masks an address. It discloses more than `***`, and a colleague who knows the staff list may recognize the person. Two similar addresses can also produce the same mask.

Because a partial mask still has the shape of an address, the plugin's shared address check and its mail sender now refuse any value containing `***`. The test for this failed when the guard was removed. Typecheck passed, and the full suite passed with 655 tests and 2 skipped. On eventuai.local, 90 targeted tests passed before the restart. The deployed Worker SHA-256, replacing the one above, is `b6c30e78d626f4ad7289bb24eeec4630d18c310036e5c497fe1ff0cc30a023f7`.

The restricted applicant rechecked the new form, submitted form, print, versions and certificate pages live. None contained a full address. All except the certificate, which had no address to mask, showed partial masks such as `te***r@ex***e.invalid`.

Values the CMS withholds before they reach the plugin, including the applicant, form title and email history, still show `***`. The CMS uses that exact value to restore the original when a restricted user saves, so changing it needs separate work.

The test template and test form were still on eventuai.local when this was written, pending approval to delete them.

## Partial masks in the CMS on 21 December 2026 UTC

At the owner's request, the CMS page editor and read view now show a viewer without `pii:reveal` a partial name, address or number, such as `Co***a C***` or `co***n@ou***k.com`, instead of `***`. This shows more than before: up to three characters of each part, and the domain suffix. These stay `***`:

- Any other text stored under a contact field, such as email subjects and bodies.
- Encrypted (sealed) fields, page slugs, the identity header sent to plugins, and tag exports.

**Plugins.** The plugin API still returns `***` by default, because a partial mask has the shape of an address and a plugin could try to email it. A plugin can request partial masks with the header `x-mask-style: partial`. Only Enterprise Form does, and it refuses any address containing `***`. The header changes how a value is masked. It never returns a full value.

**Saving.** Any submitted contact value, name or slug containing `***` keeps the stored value. An edited mask is therefore ignored and never saved as data.

**Restore fault in the previous source.** List entries without an `_id` were matched to stored entries by position. If a plugin removed one entry and saved the rest, the remaining entries could receive each other's addresses. Whether this ever changed a live record was not checked.

**First deployment, withdrawn.** Image `local/worker-cms:a811-partial-087eb10e3bda` ran on eventuai.local from about 16:07 to 16:30 UTC on 20 December. Display was correct: no full address appeared on the test form or its print, versions and certificate pages. A test comment was then saved, and the stored record compared before and after. One older email-history entry had been overwritten with a copy of the first entry. The first version of the matching fix caused this: Enterprise Form blanks a masked field it cannot read, so the entry no longer matched its own stored value and was matched to another.

The previous image was restored. The data volume was kept, so nothing saved in between was lost. The only page changed while the withdrawn version ran was the test form. Each version switch took the CMS offline for just under 30 seconds.

**Corrected matching.** A list is now matched as a whole, and two edited entries cannot take the same stored entry. Seven new tests, including this exact case, failed on the withdrawn version. In a separate stress test, 20,000 random sequences of removing, adding, editing and reordering entries gave no wrong address. Replaying the saved test record through Enterprise Form's own log code no longer mixed up entries. Entries that carry no readable difference still fall back to position. Typecheck and all repository checks passed, and the full suite passed with 4,381 tests.

**Open fault in Enterprise Form, also in the previous version.** The CMS masks every value in the email history, including entry IDs, link types and the sent flag. When Enterprise Form saves the history it writes its own reading of the sent flag and link type, so a sent email can become "not sent". By code reading, Resend also cannot tell which entry was chosen. Neither is fixed.

**Status.** The corrected version is not deployed. The release copy holds commit `6b70561` plus this change only. Enterprise Form (Worker SHA-256 `7c6f3e57738ec66a974e760322937111b270873c18fd9f5bfec788c25164dabf`) is live and works with either CMS version.

## Remaining review

No existing page-type or capability approval explicitly authorizes disclosure by classification. No plugin has been granted new access. Plugins relying on cleartext contact details, header identity strings, hook titles or slugs, or searches over sealed fields need compatibility review. Masked snapshots cannot distinguish concurrent edits that change only hidden values.

The field rules recognize structured contact keys and declared paths. They do not detect arbitrary personal data in prose, arbitrary configuration strings or unrelated field names. Review tenant-specific fields, search inference on unsealed text, plugin-owned views and exports, and imports of masked bundles before closure. A masked export is unsuitable as a complete backup. The owner and independent reviewer must assess the remaining paths and record their acceptance.
