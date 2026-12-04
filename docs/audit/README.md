# Compliance and audit records

Records for the 0xCMS ISO 27001 / HIPAA work. The machine-checked registers
(assets, controls, suppliers, security requirements) live in
[`docs/compliance/`](../compliance/) and are validated by `npm test`.

Start with the [implementation plan](plans/compliance-implementation-plan-2026-10-30.md).
Its milestone section shows the current status and links to everything else.

The [ISO 27001 implementation scope review](reviews/iso-27001-implementation-scope-2026-11-30.md)
maps the 93 Annex A controls to the repository plan and lists the documented code gaps.

| Folder | What it holds | Read it when |
|---|---|---|
| [`plans/`](plans/) | The master plan, the W4b writer register, the audited mutation runner plan, the access-logging design and the blank P0 acceptance form | You need the current status or what is left |
| [`runbooks/`](runbooks/) | Regulated profile, audit outage monitoring, mutation outbox, sensitivity floors, classification policy versions, host database access logging | You deploy or operate a regulated install |
| [`workstreams/`](workstreams/) | One record per work package, W5 to W14 | You work on or review one package |
| [`evidence/`](evidence/) | W4b durable mutation evidence. [The overview](evidence/w4b-durable-mutation-evidence.md) is the index; `identity/`, `content/` and `settings/` cover host writers, and `plugins/` covers the plugin feature | You change a writer and need its evidence record |
| [`decisions/`](decisions/index.html) | Owner decisions and exercise results, one record per section of the [owner action checklist](../owner-action-checklist.html), starting 1 December 2026 | You need what the owner approved, or the evidence from a drill |
| [`reviews/`](reviews/) | Dated assessments: the September security assessment and update, the October readiness review and ISO/HIPAA matrices, the ISO coverage reviews, the ISO 27034 matrix, the P0 progress log and the weekly vulnerability triage log | You need the history behind a finding |

Reviews are tied to the revision named in each file. Their links point at current
source files, but the findings describe the code at that revision.
