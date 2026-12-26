# 0xCMS ISO 27001 implementation scope

Reviewed 30 November 2026 against the [control register](../../compliance/control-register.json) at `b123ea7c144b` and the current [implementation plan](../plans/compliance-implementation-plan-2026-10-30.md).

## How the 93 Annex A controls are accounted for

The repository plan tracks **59 of 93 controls**. Its scope includes existing safeguards, engineering work, and evidence needed to verify whether controls operate effectively.

| Controls | Scope |
|---:|---|
| 27 | Original controls assessed against the CMS source. Some already have safeguards in place. |
| 13 | Additional repository-led controls. Work can include application code, CI, configuration, or tests. |
| 19 | Additional hybrid controls. The CMS contributes alongside deployment settings, organizational procedures, or supplier evidence. |
| 34 | Outside the current repository plan. The feasibility review identified 17 as mainly documentation or process work and 17 as mainly external to the repository. Each still needs a formal applicability decision. |

See the [earlier coverage review](iso-27001-coverage-review-2026-11-03.md) and the [remaining-controls feasibility evaluation](iso-27001-remaining-controls-evaluation-2026-10-30.md).

## Documented application-code gaps

**At least six controls** have documented code gaps for the planned regulated deployment. Four engineering work items account for those six controls.

| Code update | Controls affected |
|---|---|
| Persist publication schema and destination approvals and enforce them before regulated transfers. [Implementation plan](../plans/compliance-implementation-plan-2026-10-30.md#current-milestone--28-november-2026) | A.5.14 Transfers, A.5.34 Privacy, A.8.12 Leakage prevention |
| Finish durable audit coverage for remaining writers and external effects, including retry and recovery. [Remaining writer scope](../plans/w4b-remaining-scope-2026-11-02.md) | A.8.15 Logging |
| Extend server-side masking to applicable plugin views, exports, and API responses. [Coverage review](iso-27001-coverage-review-2026-11-03.md) | A.8.11 Data masking |
| Add upload quarantine and scanner integration where required for the workload. [Implementation plan](../plans/compliance-implementation-plan-2026-10-30.md#delivery-groups-priorities-and-ownership) | A.8.7 Malware defenses |

The final code count depends on which features and services are in scope and what controls the deployment already provides. The register has 24 controls marked `not-assessed` in source.

### Implementation follow-up

- **Publication approvals.** Apply private migration `0012_enable_publish.sql` on deployments with publishing enabled. An administrator can read the current revision with `GET /admin/settings/publication-approvals` and replace it with an authenticated same-origin `POST` carrying `{"version":0,"rules":[]}`, where `version` is the last observed revision. The `POST` must return the `X-CMS-Form-Token` header value from that `GET`. Set `PUBLISH_APPROVALS_REQUIRED = "true"` to enforce the approved rules. An empty rules list revokes every destination. The existing regulated write and PHI publication gates still apply.
- **Rule format.** Each rule has `destination`, `scope` (`page` or `taxonomy`), `key` (the page type or taxonomy, with `default` for an unspecified type), and `shape`. An object shape lists allowed keys. A single-element array describes each item of an array. `["nullable", shape]` also accepts null. Scalar shapes are `string`, `number`, `boolean`, and `null`. A page rule describes `page`, `tags`, and `publishedAt`. Each included catalogue tag also needs a taxonomy rule. Lect values are checked as decoded JSON. Destination keys are `d1`, `r2`, or `plugin:<manifest-id>:<sha256>`, with the lowercase hex digest taken over the UTF-8 JSON array `[registrationUuid, configuredUrl]`. Review allowed values and recipient access before activating a schema.
- **Logging.** Admin media registration now commits with its classified audit receipt. Private plugin file writes record evidence before and after the storage call, with an operation ID available when completion is uncertain. Remaining external-effect recovery and destination-side reconciliation are tracked in the [writer register](../plans/w4b-remaining-scope-2026-11-02.md).
- **Masking.** The host masks account details on the role-edit form and recognizable contact fields on read-only page views for users without `pii:reveal`. Covered page reads use the native renderer for masked responses. Writable editors and independently authorized plugin APIs and exports still need a field-level disclosure policy.
- **Upload screening.** Configure an approved `MEDIA_SCANNER` service binding and set `MEDIA_SCAN_REQUIRED = "true"` for environments requiring scanning. Both upload routes hold the file in the request while the service scans its bytes at `POST /scan`. A clean verdict is a bodyless `204` with the echoed `x-cms-scan-id` and the lowercase hex SHA-256 digest of the scanned bytes in `x-cms-scan-sha256`. A `422` with the matching ID rejects the file. Missing, late, mismatched, or other verdicts withhold storage. The scanner sees file contents, so confirm its eligibility and retention before binding it. Exercise the actual scanner and verify direct bucket access in staging. [Cloudflare service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/http/) · [Cloudflare Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)

## Evidence needed to pass a control

At this review, 12 of the 59 controls were marked implemented in source and zero were recorded as effective. All 59 lacked recorded external evidence, an owner, and a reviewer.

For each control, assign an accountable owner and an independent reviewer, then use the register's `closure` field as the acceptance criteria. Record the exact deployment and release, verify the applicable safeguards, and retain the result and an evidence reference. After reviewer sign-off, set `external` to `verified` and `effective` to `true`, and record the next review date. Use the [P0 staging checklist](../plans/p0-manual-acceptance-2026-10-31.md#test-sequence) for shared regulated-deployment evidence and the [register workstream](../workstreams/w8-inventory-and-register.md) for ownership and reconciliation.
