# W7 — release and evidence closure

Release record for W7 in [the compliance plan](../plans/compliance-implementation-plan-2026-10-30.md): fault injection, staging verification, migration and rollback drills, and matrix updates (A.8.29, A.8.32). Started 3 November 2026. **No release has been tested, staged or deployed. W7 cannot close yet.**

## Candidate and dependencies · 28 November 2026

The proposed staging input is the first-milestone working tree based on `development@f36423369264`. A releasable candidate requires the resulting reviewed commit and artifact digest. The deployed revision, staging environment and accountable tester/reviewer are pending. Record them in the restricted release record before staging.

W0–W4a still await the P0 exercise. W4b R3–R6 remain open in the [writer register](../plans/w4b-remaining-scope-2026-11-02.md). W5 archive independence and W6 regulated inactivity require deployment evidence.

## Migration and rollback drill

Run `npm run check:upgrade -- --from <deployed-revision>`. The current drill reconstructs both schemas, applies subsequent numbered migrations in order, compares against fresh installs and reports rollback hazards. CI uses `acc57d7` as its comparison revision. Identify and reconcile any older hand-applied schema on a staging copy before treating it as a supported starting point.

On 28 November the local drill from `acc57d7` identified private migrations 0010 and 0011, no published migrations, matching fresh schemas and zero reported rollback hazards. Re-run from the actual deployed revision. Use the target schema check before promotion and exercise real application writes after rollback.

### Local upgrade rehearsal on 30 November 2026

| Starting revision | Private migrations applied in order | Result |
|---|---|---|
| `b123ea7c144b` | `0012_enable_publish.sql`, `0013_user_sign_ins.sql` | Both schemas matched a fresh install. Zero rollback hazards and zero triggers to review. |
| `acc57d7` (CI baseline) | `0010_enable_plugin_capabilities.sql`, `0011_enable_plugin_charge_receipts.sql`, `0012_enable_publish.sql`, `0013_user_sign_ins.sql` | Both schemas matched a fresh install. Zero rollback hazards and zero triggers to review. |

Both local rehearsals required zero published migrations. Migration 0013 adds the last sign-in table for existing private databases. A local SQLite check confirmed that reapplying it preserves recorded sign-ins and that deleting a user removes their sign-in row. The release checklist still requires a rehearsal against a staging copy of the actual deployed database.

### Local first-milestone checks on 28 November

Type-check, feature profiles, import boundaries, generated files, inventory and requirement checks passed. All 11 Node checks for keepalive and schema validation passed. A local SQLite exercise of the ingestion code verified successful ingestion, PHI retention, retry without duplication and rollback after ignored version, read-evidence or mutation-evidence inserts. Across the broader Node suite, 36 of 37 passed. The self-hosted plugin-view test and the focused Worker suites could not start their loopback listeners in this environment. Worker CI and staging acceptance remain pending.

### R6 verification matrix for the next candidate

Type checking, repository checks and local SQLite fault exercises cover the source changes below. The upgrade drill from `5da5cd8` found matching private and published schemas and no rollback hazards. The Worker suite could not start its loopback listener here. Record Worker and staging results against the artifact and deployment profile under review.

| Batch | Local evidence | Candidate verification |
|---|---|---|
| 1. Metered debit | Rollback and successful debit from plugin, user and shared wallets | Run receipt fault and funding-order tests against D1. |
| 2. Metered replay | Keyed retry, conflict and zero-price receipt | Exercise overlapping keyed retries and credential rotation during replay. |
| 3. Paid recurring settlement | Atomic debit, ledger and period rollback and retry | Run paid settlement, concurrent sweeps and billing-mode switches. |
| 4. Schedule-only outcomes | Decline, zero-debit period and deferral rollback and retry | Stage cancellation and concurrent usage before the period boundary. |
| 5. Job payload retention | Payload clear rolled back when its receipt was refused | Verify archive visibility, cutoff behavior and bounded cron throughput. |
| 6. Queued plugin dispatch | Stale claim withheld before plugin delivery | Revoke a role or plugin registration between lookup and dispatch. |
| 7. Queued publication dispatch | Authority refusal withheld destination writes | Exercise grant revocation across D1, R2 and plugin adapters. |
| 8. Job continuation | Only the stale previously claimed queued job was re-signaled | Delay queue messages, inject a failed send and verify one claim per slice. |
| 9. Publication outcomes | Correlated D1 publication, withdrawal and withheld receipts | Reconcile returned and uncertain outcomes with each destination. Measure the subrequest budget at peak fan-out. |
| 10. Release evidence | Release and writer registers updated with these checks | Record the reviewed commit, artifact digest and deployed attempt before marking checks passed. |

### Results on 3 November (working tree at `f391688`)

| From | Files to apply | Upgraded schema | Rollback |
|---|---|---|---|
| `f9719a3` (before the audit log) | 7 manual, then `0006`, `0007` | Matches fresh | 0 hazards, 13 triggers to review |
| `ac27e68` (control-matrix baseline) | 5 manual, then `0007` | Matches fresh | 0 hazards, 18 triggers to review |
| `456493a` (1 Nov coverage review) | 3 manual, then `0007` | Matches fresh | 0 hazards, 6 triggers to review |
| `0837bd7` (before the outbox) | 3 manual, then `0007` | Matches fresh | 0 hazards, 6 triggers to review |
| `506ac54` (W5 merge) | `2026-11-02_session_last_activity.sql` | Matches fresh | No findings |
| `0302052` (before W6) | `2026-11-02_session_last_activity.sql` | Matches fresh | No findings |

The published database had no changes from any of these revisions.

A negative check confirmed the drill catches drift: with the W6 manual file removed, it reported `sessions.last_activity_at` missing and exited 1.

**The rollback review items are intended, but they change what a rollback means.** They are the sensitivity-floor and classification-version triggers. The plan requires rollback to keep new default-deny boundaries, so these stay. But older code that writes `pages`, `tags`, `page_tags`, `taxonomies` or `data_classes` will be refused or will raise classification versions it doesn't know about. A rollback past `edee9a7` is therefore not a clean return to old behaviour. The rollback drill below has to exercise those writes.

## Release checklist

Fill one copy per release candidate, in the deployment's restricted evidence system. Keep only references and digests here. Each row is **not run**, **pass**, **fail** or **blocked**, with UTC time, tester and reviewer. A blocked or unrun row cannot close a package.

### Identify the release

Use the identification table in the [P0 acceptance record](../plans/p0-manual-acceptance-2026-10-31.md#identify-the-tested-release). Add:

| Field | Record |
|---|---|
| Revision currently deployed (the drill's `--from`) | Pending |
| Drill output for that revision, with the printed apply list | Pending |
| CI run for the release commit (verify, upgrade-path, CodeQL) | Pending |

### Migration and rollback drill (staging)

| # | Step | Result |
|---|---|---|
| M1 | Restore a copy of the deployed private and published databases to staging, using synthetic or approved data | Not run |
| M2 | Before applying anything, compare the copy's schema with a fresh install of the deployed revision, to find skipped manual files | Not run |
| M3 | Apply the drill's printed files in its order, then deploy the release artifact. Confirm sign-in, refresh, logout and an admin read | Not run |
| M4 | Rollback: redeploy the previous artifact without reverting schema. Confirm sign-in and reads. Attempt a page save, tag move and classification change, and record each outcome against the drill's review items | Not run |
| M5 | Roll forward again and confirm no data written during M4 is lost or misclassified | Not run |

### Package acceptance

| Package | What must pass | Where it is defined | Result |
|---|---|---|---|
| W0–W4a | Each package's test sequence and disposition | [P0 acceptance record](../plans/p0-manual-acceptance-2026-10-31.md#test-sequence) | Not run |
| W4b | R6 coverage reconciliation, fault, concurrency and recovery acceptance | [scope register](../plans/w4b-remaining-scope-2026-11-02.md) | Blocked: R3–R6 open |
| W5 | Production `AUDIT_BUCKET` binding and private access; bucket lock refuses overwrite and delete of a sealed segment; `/checkpoints` receiver stores write-once and answers 409 on conflict; a test `archive` incident reaches its owner and is acknowledged; backlog drains at peak load; `0007_enable_audit.sql` applied before deploy | [W5 record](w5-archive-protection.md#still-needs-deployment-evidence-w7) | Not run |
| W6 | `SESSION_IDLE_TTL` set to the approved value; target schema includes sessions.last_activity_at; an untouched visible regulated admin tab loses access at the deadline, including with an older cached keepalive; verify sign-in redirect on the next refresh; a tab in use stays signed in; an open editor socket closes within 60 seconds of the deadline | [W6 record](w6-session-inactivity.md) | Not run; idle value not yet approved |
| W16 | Match the protected-run verification receipt to the deployed Worker version. Capture correlated receiver and operator acknowledgements and prove direct production upload is restricted. See the [W16 plan](../plans/compliance-implementation-plan-2026-10-30.md#w16-deployment-and-release-verification). | Not run |
| W17 | Exercise emergency access and revocation, reconcile and respond to a synthetic disclosure request, and retain the approved breach tabletop evidence. See the [W17 runbook](../runbooks/hipaa-operating-procedures.md). | Not run |

### W15–W17 local acceptance · 1 December 2026

Checked `development@008aaf3b64733290759f87e3e2f10fb2917346a1`. These results document the local rehearsal. Deployment sign-off is tracked in the table above.

| Package | Result | Evidence still needed |
|---|---|---|
| W15 | The repository check validated revision 1 and discovered all six linked assertions. The current draft digest is `6a39699f6479abe913e085404b7adf71beaeca7234711f0225dc295cbbc8909c`. Seven validator tests passed, including wrong-profile, stale and unauthorized approvals. | Confirm W8 deployment scope, assign the three risk owners, three control owners and independent reviewers with review dates, and assign the seven referenced asset owners. Capture approval of the resulting digest and show that a new commit dismisses an existing approval on a trial PR. |
| W16 | Built an isolated archive of the committed revision and ran 69 Worker tests with a passing JSON report. A regulated Wrangler dry run accepted fixture artifact `sha256:a2bd245c4bf136521c89adf527de4d666c5f02ccce782ec5b880c2c835c0a08a` and refused the modified bundle. The fixture used synthetic approvals and simulated scan conclusions. Five verifier tests passed. The local upgrade from `acc57d7` matched fresh private and published schemas with zero reported rollback hazards. | Verified GitHub evidence, staging and production credential isolation, and receiver/operator receipts from the deployed version. GitHub returned zero environments and `release.yml` was absent on `main`. The branch rule requires code-owner review and dismissal of stale approvals once valid CODEOWNERS entries are in effect. |
| W17 | Four local tests passed. The CLI prepared a private written accounting and recorded a synthetic response. Fixtures covered a confirmed transfer and retry, manual entries, exclusions, suspensions, cross-tenant refusal, and refusal to record delivery against a changed report. | Reconcile historical sources with the privacy owner, conduct the named-responder emergency exercise, and hold the breach tabletop with the designated roles. Capture reviewed closure evidence in the restricted case system. |

For the W17 tabletop, use two synthetic cases. In the first, the business associate confirms disclosure of unsecured PHI affecting 520 residents of one jurisdiction. Have the liaison hand off discovery and verified scope to the covered entity, then have the responsible roles prepare simulated individual, HHS and media notices. In the second, have privacy and legal document the evidence supporting a no-notice decision and then reassess after learning that the recipient did acquire the material. Record who decided, what evidence they used and when the decision changed. See the [W17 runbook](../runbooks/hipaa-operating-procedures.md).


### Fault injection

Local suites cover these, and each passed in the full suite on the merged revisions:

| Area | Local suite |
|---|---|
| Archive crash, duplicate sweep and storage outage | `test/audit-archive-protection.test.ts` |
| Idle expiry and background refresh | `test/session-idle.test.ts` |
| Socket closure on revocation and idle | `test/security-hardening.test.ts` |
| Audit-write failure for mutations | the W4b evidence suites |

Staging must repeat these against real bindings:

| # | Fault | Expected | Result |
|---|---|---|---|
| F1 | Audit write rejected during a regulated mutation | Mutation does not commit; incident raised | Not run |
| F2 | Archive bucket unavailable for one sweep | No seal or prune; one `archive` incident; clears on recovery | Not run |
| F3 | Checkpoint receiver down, then up | Checkpoints pending, then anchored in order | Not run |
| F4 | Classification lookup unavailable on a classified read | Response refused (503), not served unlogged | Not run |

### Close

| Field | Record |
|---|---|
| Open defects and their disposition | Pending |
| Matrix rows updated, with exact scope demonstrated | Pending; source-only status is in the [3 November coverage update](../reviews/iso-27001-coverage-review-2026-11-03.md) |
| Release approver and date | Pending |

## Known issue carried into W7

The full test suite intermittently logs a Worker request cancellation ("the Workers runtime canceled this request because it detected that your Worker's code had hung"), even when every test passes. W4b's R6 tracks it. A release run that shows it should record it, not count it as clean.
