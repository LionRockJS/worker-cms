# W17 HIPAA operating procedures

The deployment owner assigns the primary and backup roles below, records their approved contacts in the restricted case system, and signs off after the exercises. Use W0 to identify the covered entity, business associates, ePHI flows and contractual handoffs. Keep the contact list and case evidence accessible during the modeled outage.

## Emergency access

The incident lead authorizes activation. The security lead verifies the named responder through an approved independent identity channel and confirms their emergency role. Deputies assume these duties when the primary is unavailable. The responder records the incident reference, reason, records needed, approver, start time and expiry before accessing data. The independent reviewer reconciles the resulting records.

1. Open a W13 incident and establish whether ordinary identity, application or storage access has failed. Obtain the minimum information needed for the immediate purpose and choose the approved path for that failure.
2. If the CMS and its required safeguards are healthy, use the deployment's approved emergency identity path with named accounts and MFA. Grant access only to the relevant records and read permissions for the approved interval. Record who granted and used the access.
3. If the CMS, normal identity provider or primary storage is unavailable, use the separately authenticated, encrypted recovery environment and a verified W11 backup. Confirm the recovery copy's point in time, access restrictions, deletion and hold rules, and key availability. Restore the minimum approved data where feasible. Have the recovery custodian mediate access when the restore itself requires wider privileges. Keep the responder's access read-only and scoped. Capture record references and audit events in the independent case system so evidence survives the same outage.
4. At expiry or resolution, remove the emergency grant, revoke live sessions, close recovery access and confirm a subsequent access attempt is denied. Secure or dispose of temporary copies according to the approved retention and hold rules. Record activation, reads, revocation and the denial result.
5. The independent reviewer compares identity, purpose, record scope and elapsed access against the grant. Escalate unexplained access, missing audit records or delayed revocation through W13 and retain the disposition.

**Staging exercise.** Disable the ordinary access path, keep required safeguards active, and have a named responder retrieve one synthetic record. Attempt a read outside the granted scope. Revoke the grant and test access again. Have the reviewer reconcile timestamps and records. If the alternate identity, keys, recovery data or logging cannot survive the modeled failure, record the missing dependency and keep the procedure pending.

[Emergency access procedure under §164.312](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-C/section-164.312)

## Disclosure accounting

The privacy office receives requests, verifies the requester or their representative, records the receipt time and due date, and maps the requester to an opaque subject reference. The covered entity owns the response, with evidence supplied by its business associates as agreed. The privacy reviewer approves the scope, applicability decisions, report and delivery channel. Assign a backup for intake, review and delivery.

1. Confirm the requested range, ordinarily the six years preceding the request or the shorter period requested. Calendar the response within 60 days of receipt. Where an extension applies, document the reasons and promised date in a written notice within the initial deadline. The rule permits one extension of up to 30 days. Apply the applicable fee and advance-notice rules for repeat requests. [45 CFR §164.528](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-E/section-164.528)
2. Reconcile the subject and period with W4 hot audit rows, verified archive segments, business associate records and disclosures outside the CMS. Verify the actual recipients and purpose. Record the reviewer, relevant archive and record references, and limitations in the case record. Treat intent-only, uncertain, or unavailable evidence as a reconciliation item. Use independent delivery evidence where needed. An empty register alone cannot establish that no disclosures occurred.
3. Record each verified disclosure with its date, recipient and address if known, a brief description and purpose, and an explicit privacy decision to include or exclude it. Apply the §164.528(a) exceptions to each disclosure. If an oversight or law enforcement suspension applies, record the scope, basis and expiry, and confirm it remains active before release. Have privacy review any gaps or disputed entries before approving the coverage reference.
4. Prepare the written draft, compare it with the reconciled evidence and review the exact report for release. If the reconciled scope, entries or suspensions change after preparation, retain the old draft as superseded in the case record and prepare a new request reference. Resolve any inaccurate ledger entry with the privacy custodian before reuse. Deliver the approved accounting through the verified channel and retain the response date, delivery proof and exact copy. Escalate incomplete evidence or a missed deadline to privacy and legal.

### Private register

Run the local Node 22+ tool under the named privacy custodian's restricted OS account, on approved encrypted storage outside the workspace. Use a distinct private ledger and approved evidence source per deployment. Keep inputs, SQLite sidecars, backups, and reports in the same restricted storage boundary. The tool checks file ownership and permissions. Use the case system for reviewer identities, retention, legal holds, backup and authorized disposition. The tool performs no expiry or transmission. Use opaque case and subject references in filenames and arguments.

```sh
node --no-warnings tools/disclosure-accounting.mjs init "$LEDGER_DIR" "$TENANT"
node --no-warnings tools/disclosure-accounting.mjs record "$LEDGER_DIR" "$TENANT" "$ENTRY_FILE"
node --no-warnings tools/disclosure-accounting.mjs prepare "$LEDGER_DIR" "$TENANT" "$REQUEST_FILE"
node --no-warnings tools/disclosure-accounting.mjs respond "$LEDGER_DIR" "$TENANT" "$RESPONSE_FILE"
```

Create JSON inputs with owner-only permissions. Use UTC dates as `YYYY-MM-DD` and UTC timestamps with milliseconds. Every input includes `tenant`.

| Command | Additional input | Result |
|---|---|---|
| `record` | `subject`, `reference` (logical disclosure ID), `disclosedOn`, `recipient`, optional `address`, `description`, `purpose`, `disposition` (`include` or `exclude`), `exclusion` rationale if excluded, and `evidence` | Adds an attributable, reconciled entry to the private register |
| `prepare` | `subject`, `reference` (request ID), `from`, `through` (inclusive), `receivedAt`, `coverageRef` (approved reconciliation), optional `suspended` list of disclosure `reference` and `reviewRef` pairs | Saves the written draft in `accounting-<reference>.txt` and freezes its contents for replay |
| `respond` | `reference` (request ID), `respondedAt`, `deliveryRef` | Records delivery against a prepared draft |

For CMS publication use `evidence.source: "publication"`, `reviewRef` and the matching raw `intent` and `outcome` rows from the same deployment. Each row includes `action`, `event_id`, `target_id`, `outcome`, `occurred_at` and `detail`. A matched successful return establishes that the adapter returned. The reviewer confirms that the underlying disclosure was reportable, maps the destination to its actual recipient and links it to the right individual. For other independently verified disclosures use `evidence.source: "manual"`, a stable `sourceId` for the evidence and `reviewRef`. Keep the reviewed source evidence in the case system. Reuse the same logical disclosure reference for attempts confirmed to represent one disclosure. Record separately each actual disclosure, including repeated disclosures to the same recipient.

**Acceptance exercise.** Use synthetic records for two people and two deployments. Reconcile one confirmed transfer, a retry, a manual disclosure, an excluded or suspended disclosure, and intent-only or uncertain evidence. Request one person's accounting for a bounded period and verify the other person's and deployment's records are absent. Approve the draft, simulate secure delivery and verify the response date and receipt. Test older archive coverage separately with the privacy owner.

## Breach assessment and notification

The W13 incident lead opens the case and preserves evidence. Privacy leads the assessment and determines applicability with legal. The covered entity's designated notice owner approves and sends notices. The business associate liaison owns covered-entity escalation. Assign a named backup for each decision and handoff.

### Discovery and assessment worksheet

| Field | Record in the restricted case |
|---|---|
| Discovery | Earliest actual or constructive discovery date and rationale, reporter, affected deployment, role, incident reference and UTC timeline |
| Facts and containment | Systems, data types and identifiers, affected population and jurisdiction counts, safeguards including key exposure, recipient, evidence digests and mitigation steps |
| Decision | Whether an impermissible use or disclosure involved unsecured PHI. Record applicable exceptions, or assess the nature and identifiability of PHI, unauthorized recipient, evidence of acquisition or viewing, and mitigation. Record supporting facts, decision, reviewer and approval time |
| Action | Required notices and channels, due dates, sender and backup, contractual deadlines, delivery evidence and any remaining follow-up |

Treat impermissible uses or disclosures as presumed breaches unless the documented decision supports an applicable exception or low probability of compromise. Privacy and legal can choose notification without completing the low-probability assessment. Preserve the basis for any no-notice decision and reopen it if new facts change the assessment. Record a qualifying law-enforcement delay and restart notices when it ends. [HHS Breach Notification Rule](https://www.hhs.gov/hipaa/for-professionals/breach-notification/index.html) · [45 CFR §164.412](https://www.ecfr.gov/current/title-45/subtitle-A/subchapter-C/part-164/subpart-D/section-164.412)

### Notice decisions and templates

For each required notice record the adopted deadline, including any shorter contract term, channel, approver, send time and delivery or submission receipt. Use approved secure channels for individual identities and case details.

| Audience | Decision and draft content for approval |
|---|---|
| Covered entity from business associate | Notify without unreasonable delay and within the applicable discovery-based limit of 60 days or a shorter agreement deadline. Draft with discovery date, event summary, impacted data and containment, estimated count, secure reference to available affected-person identities, case contact and next update. Supplement as facts become available |
| Affected individuals | Notify without unreasonable delay and within 60 days of discovery. Draft with what happened and the relevant dates, types of information involved, steps the person can take, what the organization is doing, and contact methods. Review delivery consent, special cases and any required substitute notice |
| HHS | For 500 or more affected individuals, report without unreasonable delay and within 60 days of discovery. Track smaller breaches for reporting within 60 days after the end of the discovery calendar year. Prepare the case summary, discovery date, total count, data types, mitigation and contact for the official submission |
| Media | Review the threshold of more than 500 affected residents of a state or jurisdiction. When required, notify prominent media serving that area without unreasonable delay and within 60 days of discovery. Use approved individual-notice content suitable for public distribution |

[HHS notice requirements and submission guidance](https://www.hhs.gov/hipaa/for-professionals/breach-notification/index.html)

**Tabletop.** Use a synthetic incident with a business associate and covered entity. Capture discovery and escalation times, confirm receipt, work through individual, HHS and media decisions and generate simulated notices with approved channels and deadlines. Add a second scenario with a documented no-notice decision and a fact change that requires reassessment. Retain the worksheet, approved templates, receipts and corrective actions with W13 and W7 evidence.
