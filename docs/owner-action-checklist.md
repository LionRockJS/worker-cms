# Owner action checklist

Start with the four decisions flagged as blockers on the [compliance status page](compliance-status.html#order). Each checkbox groups tasks that can share an approval, review record, or exercise. References identify the corresponding controls and work packages on the status page.

**Status, 2 December 2026: 13 of 28 items done.** Every decision and exercise is recorded under [`audit/decisions/`](audit/decisions/). The step-by-step plan to finish the rest, split by who acts, is in the [owner action guide](owner-action-guide.md).

In the notes below each heading, **Colin** marks a step for the owner, **@kohanajs** a step for the independent reviewer, and **Engineering** code or operations work.

## 1. Make the decisions that unblock other work

Decided 1 December 2026; see the [decision record](audit/decisions/2026-12-01-blocking-decisions.md).

- **@kohanajs:** review the record.
- **Engineering:** three things the decisions require:
  - automate the NAS backups;
  - build the emergency read-only mode;
  - implement G3 masking and labels.

- [x] **Choose the backup destination.** Specify where independent copies of the D1 databases and R2 objects will be stored. *(W11 · A.5.30, A.8.13)*
- [x] **Approve field-level disclosure rules.** Decide which fields each audience may see, which must be masked, and which need classification labels. *(G3 · A.8.11, A.5.13)*
- [x] **Choose the remote-access gateway.** Decide which identity and device checks the gateway must enforce. Verify the deployed rules in section 4. *(G4 · A.6.7, A.8.20)*
- [x] **Set recovery and capacity targets.** Record which services and data are critical, how much data loss is acceptable (RPO), how quickly service must return (RTO), and the capacity budgets. Decide whether emergency operation requires a read-only mode. These decisions give the drills in section 8 their pass criteria. *(G6, W11 · A.5.29, A.8.6 · HIPAA §164.308(a)(7))*

## 2. Assign owners and approve the security baseline

See the [section 2 decision record](audit/decisions/2026-12-01-section-2-owners-and-baseline.md). Owners and reviewers are assigned to every asset, supplier and control. The evaluation schedule is set. ePHI analysis is not applicable until the first ePHI is processed.

- **Asset owners: needs a retirement example.**
  - **Colin:** retire one asset through a reviewed pull request. A real candidate is the legacy `audit_log` table, which the code no longer uses. eventuai still holds 74,707 rows in it, so decide their retention first.
- **Security baseline: needs the library approval.**
  - **@kohanajs:** approve the W15 library at digest `5b5c5d0c…`.
  - **Colin:** set `CMS_RELEASE_REVIEWS_JSON`.
  - **Colin:** re-issue both approvals against the commit that cowise is upgraded to.

- [ ] **Assign asset owners and demonstrate inventory upkeep.** Give each asset a named owner. Keep one example each of adding, changing, and retiring an asset. *(A.5.9)*
- [ ] **Approve the application security baseline for each deployment.** Record the deployment scope, applicable controls, requirements, control owners and reviewers, risk owners, residual-risk decisions, and target level of trust for each in-scope release. Approve the W15 control library and link requirements to release acceptance evidence. Verify repository review settings. *(A.8.26 · ISO 27034 Part 2 and Part 3 §§6.1–6.3)*
- [x] **Complete the enterprise ePHI risk analysis where applicable.** Cover the organization’s handling of electronic protected health information beyond the CMS. Record treatment decisions and who owns each one. *(HIPAA §164.308(a)(1)(ii)(A–B))*
- [x] **Schedule periodic compliance evaluations.** Assign a reviewer and retain dated results covering both technical controls and operating procedures. *(A.5.36 · HIPAA §164.308(a)(8))*

## 3. Approve access and exercise the account lifecycle

See the [section 3 decision record](audit/decisions/2026-12-01-section-3-access.md). These were rehearsed on staging: `JWT_SECRET` rotation, the account lifecycle, emergency access and `PII_KEYRING` rotation.

- **Access matrix:**
  - **Engineering:** export each production deployment's effective role matrix, and set `INDEPENDENT_APPROVAL_REQUIRED = "true"` on eventuai.
  - **Colin:** sign the exported matrix off.
- **Workforce access review:**
  - **Engineering:** set `ALLOWED_EMAIL_DOMAINS` in production.
  - **Colin:** review the production access-review CSV (last sign-in data).
  - **@kohanajs:** turn on Cloudflare two-factor authentication. The `ko***@cowise.co` administrator has none.
- **Authentication and workstation rules:**
  - **Colin:** enforce MFA in the Microsoft tenant, and keep screenshots for each provider.
  - **Colin:** run the bypass test.
  - **Colin and @kohanajs:** keep evidence of full-disk encryption on each admin device.
  - **Colin:** decide whether the Eventuai provider stays enabled for administrators. It has no MFA.
- **Key policy and rotation:**
  - **Engineering:** remove the shared `PLUGIN_SECRET` from eventuai, after confirming every plugin has its own secret.
  - **Colin:** rehearse rotating the Microsoft client secret on staging.
  - **Colin:** file Cloudflare's TLS and encryption-at-rest statement (section 5 assurance).

- [ ] **Sign off on one access matrix per deployment.** Map job duties to roles and permissions, list conflicting duties and high-risk changes requiring independent approval, and enable the approval rule where two administrators exist. Confirm users have individual accounts. Keep a deployed example of both an allowed and a denied action. *(A.5.3, A.5.15 · HIPAA §§164.308(a)(4), 164.312(a)(2)(i))*
- [ ] **Run one workforce access review.** Set `ALLOWED_EMAIL_DOMAINS`. Exercise onboarding, a job change, and offboarding. Record who approved access, what changed, and how long revocation took. Review last-sign-in data and the actual Cloudflare and GitHub administrator lists. *(A.5.16, A.5.18, A.8.2 · HIPAA §164.308(a)(3))*
- [ ] **Approve authentication and workstation rules.** Decide where MFA is required and enforced, approve the idle timeout and clear-desk/workstation rules, and retain identity-provider MFA evidence and bypass-test results. If you choose MFA inside the Eventuai provider, the page identifies a separate `oauth/` implementation dependency. *(A.7.7, A.8.5 · HIPAA §164.312(d))*
- [ ] **Approve the key policy and rehearse rotation.** Verify platform TLS and encryption at rest, give each plugin its own secret, and provision field-encryption keys per deployment. Rotate `JWT_SECRET` in staging, rehearse field-key rotation, and exercise the credential-compromise recovery procedure. *(A.5.17, A.8.24)*
- [x] **Rehearse emergency access.** Approve the recovery path, grant narrowly scoped emergency access, revoke it, and review the resulting audit trail. *(HIPAA §164.312(a)(2)(ii))*

## 4. Verify production and release permissions

See the [section 4 record](audit/decisions/2026-12-01-section-4-production.md). `account_id` is pinned and the separation check passes. The configuration baseline is approved, a weekly drift check is scheduled ([drift log](audit/reviews/config-drift-log.md)), and both Workers are clean. eventuai is released by Workers Builds from the tracked `wrangler.eventuai.toml`.

- **Isolation:** **Colin:** send the output of `sudo iptables -S DOCKER-USER` from the Pi.
- **Only authorized changes reach production:**
  - **Colin:** set the Workers Builds deploy command to tag the commit, and restrict it to `main`.
  - **Colin:** open a trial pull request. **@kohanajs** approves it; a further push must dismiss that approval.
  - **Engineering:** confirm the next eventuai version carries a commit tag.
- **Privileged operations:**
  - **Colin:** create a scoped Cloudflare API token for laptop deploys, so the full OAuth login stops being used for them.
  - **Colin:** at each monthly review, match `.audit/privileged-utilities.jsonl` against the Cloudflare audit log.
- **Drift:** the self-hosted cowise configuration has not been read yet. **Colin** to give access.

- [ ] **Verify environment and network isolation.** Pin `account_id` per environment. Check actual Cloudflare resources and credentials for development, test, and production separation. Verify deployed gateway and outbound network rules, including Docker egress if self-hosted. *(A.8.20, A.8.22, A.8.31)*
- [ ] **Prove that only authorized changes can reach production.** Set real `CODEOWNERS`, review GitHub membership and ruleset bypasses, and confirm code-owner review on a trial pull request. Configure protected GitHub environments, verify branch and deployment permissions in GitHub and Cloudflare, and restrict production credentials to the verified release path. *(A.8.4, A.8.19, A.8.25)*
- [ ] **Reconcile privileged operations.** Restrict cloud, database, and CI utility credentials. Keep operator records with the release and match them to the Cloudflare audit log. *(A.8.18)*
- [x] **Approve the configuration baseline and check drift.** Run the deployed configuration check with `--deployed` for each release and on a recurring schedule. Retain results for the actual deployment. *(A.8.9)*

## 5. Review suppliers, dependencies, and vulnerabilities

See the [section 5 decision record](audit/decisions/2026-12-01-section-5-suppliers.md). Supplier risks are rated, review dates and agreements are recorded, the licence policy is approved by the owner, and the weekly triage is scheduled ([triage log](audit/reviews/vulnerability-triage-log.md)).

- **Supplier review:**
  - **Colin:** record the Alibaba Cloud agreement.
  - **Colin:** download Cloudflare's SOC 2 report or equivalent; it covers redundancy and clock synchronisation.
  - **Engineering:** list each production deployment's registered plugins and mark the third-party ones.
  - **Colin:** get an agreement from each third-party plugin operator.
- **Intake and provenance:**
  - **Engineering:** review each registered plugin's intake (manifest, grants, secrets).
  - **Colin:** after the Workers Builds tag change, confirm the next eventuai release can be audited.

- [ ] **Complete a supplier and cloud-service review.** Assess supplier risks, set review dates, approve cloud-service configuration, and collect network-service, redundancy, and clock-synchronization assurances. Confirm whether development is outsourced and obtain applicable vendor terms. Execute security agreements, including business associate agreements where suppliers handle PHI. *(A.5.19, A.5.20, A.5.23, A.8.14, A.8.17, A.8.21, A.8.30)*
- [ ] **Approve software intake, licences, and provenance.** Review dependency and plugin intake, have Legal confirm the licence policy and third-party notices, and verify attestations for releases actually deployed. *(A.5.21, A.5.32)*
- [x] **Establish one vulnerability triage routine.** Name the triage owner, approve fix windows, run the dependency audit against the deployed version **weekly**, and record the decision for every finding, including any exception. *(A.5.7, A.8.8 · ISO 27034 ASC for vulnerable changes and dependencies)*

## 6. Collect one acceptance record per release

See the [section 6 record](audit/decisions/2026-12-01-section-6-release-acceptance.md). The standards are adopted, and the test-data rule and test-target allowlist are approved. The first acceptance record (Cloudflare staging at `6810259`) passed all four ISO 27034 checks.

- **Engineering standards:**
  - **@kohanajs:** review the trust-boundary register, then set `reviewedBy` and `reviewedOn` in `docs/compliance/trust-boundaries.json` through a pull request.
  - **Colin:** from now on, note "trust boundaries and SC rules touched" in each pull request description.
- **Every production release:** **Engineering:** keep an acceptance record for it.

- [ ] **Approve engineering standards and sample real changes.** Have a named reviewer approve the trust-boundary register. Adopt the secure-coding standard and retain representative change reviews showing that threats and coding requirements were considered. *(A.8.25, A.8.27, A.8.28)*
- [x] **Approve test data and audit-test scope.** Document the approved test-data lifecycle. Authorize the audit-test scope and give any deployed target its own explicit allowlist. *(A.8.33, A.8.34)*
- [x] **Keep release-specific security results and defect decisions.** Tie evidence to the release and its approved requirements. Include the four ISO 27034 checks marked for release acceptance. Confirm that invalid or revoked admin credentials are rejected, browser script execution is restricted, regulated mode refuses service when prerequisites fail, and the security baseline stays consistent across builds. *(A.8.26, A.8.29 · ISO 27034 ASCs)*

## 7. Approve privacy, retention, and audit procedures

See the [section 7 record](audit/decisions/2026-12-01-section-7-privacy-audit.md) and the [R6 results record](audit/decisions/2026-12-01-r6-acceptance-results.md). Purposes, retention and the PDPO request procedure are approved. Deletion was exercised on staging. R6 passed on staging, and its three findings are fixed in `f64352c` (hooks honour page-type grants; bulk close for operations; superseded jobs are closed).

Both items are done. To keep them true:

- **Colin:** keep a dated monthly activity review in `docs/audit/reviews/`. The first is due by 1 January 2027.
- **Engineering:** set the retention and review values in production. Write the pruning code for operation records.

- [x] **Approve data use, retention, and individual-request handling.** Record permitted purposes and retention periods, including retention for operation records. Write the procedure and timelines for individual access and amendment requests. Exercise deletion in staging and retain evidence covering copies and backup expiry. *(A.5.34, A.8.10, A.8.15 · HIPAA §§164.524, 164.526)*
- [x] **Run the R6 audit acceptance once for the staging release candidate.** Deploy the audit archive binding and bucket lock, retain acceptance and retention evidence, and set a schedule for reviewing system activity. Keep dated review records. This provides shared evidence for logging, audit controls, and activity review. *(A.8.15 · HIPAA §§164.308(a)(1)(ii)(D), 164.312(b))*

## 8. Run the incident and recovery exercises

See the [section 8 record](audit/decisions/2026-12-01-section-8-incident-recovery.md). The response plan, roles, severity scale and notification deadlines are approved. The tabletop was run. The D1 restore and provider-exit drill passed (76,788 rows verified).

- **Tabletop:**
  - **Colin:** approve the two notice templates in the section 8 record.
  - **Colin:** confirm the `security@cowise.co` mailbox exists.
- **Restore and provider exit:**
  - **Engineering:** automate the NAS copies, then run the R2 restore.
  - **Engineering:** move the split step into `tools/`.
  - **Engineering:** plan eventuai's schema upgrade.
  - **Colin:** approve the W11 restore procedure, and the emergency read-only procedure once it is built.
  - **Colin:** give access for a cowise restore.
- **Capacity and alerting:** the 1 December load test **failed every budget**: traffic was routed through Seattle, and the Worker waits about 300–400 ms on I/O per request.
  - **Engineering:** fix the per-request wait, and route the over-budget warning to `security@cowise.co`.
  - **Colin:** decide where the budgets are measured from.
  - **Engineering:** re-test, and keep evidence that the alert arrived.

- [ ] **Run one incident and breach-notification tabletop.** Approve the response plan, objectives, incident lead, contacts, severity criteria, notification roles, deadlines, and notice templates. In the exercise, record the human severity decision, authorized containment action, audit trail, recovery decision, and notification decision. *(A.5.24–A.5.26 · HIPAA §§164.308(a)(6), 164.400–414)*
- [ ] **Run a timed restore and provider-exit exercise.** Approve the recovery and emergency-operation procedures. Restore a production copy into staging, verify integrity during transfer and after restore, record the recovery point and elapsed time against RPO/RTO, and demonstrate that a production export supports the provider-exit procedure. Include the R6 staging fault and failover scenarios. *(A.5.23, A.5.29, A.8.14 · HIPAA §§164.308(a)(7)(ii)(B–E), 164.312(c)(1–2))*
- [ ] **Validate capacity and alerting.** Run the staging load test against the approved budgets, route the over-budget warning to an alert, and retain the test result and evidence that the alert reached its destination. *(A.8.6)*
