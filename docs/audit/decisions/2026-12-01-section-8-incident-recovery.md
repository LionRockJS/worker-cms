# Owner decisions and exercises: incident, recovery and capacity, 1–2 December 2026

Decisions and exercises for section 8 of the [owner action checklist](../../owner-action-checklist.html).

- **Decided by:** Colin Leung (owner, @digi3colin).
- **Independent reviewer:** @kohanajs. **Review pending.**

## Incident response plan (A.5.24–A.5.26 · HIPAA §§164.308(a)(6), 164.400–414)

This approves the W13 [draft response plan](../workstreams/w13-incident-readiness.md#draft-response-plan) with these choices.

**Roles:**

| Role | Person |
|---|---|
| Incident owner | Colin Leung |
| Platform operator | Colin Leung |
| Privacy lead | Colin Leung |
| Deputy incident owner | @kohanajs. Acts when Colin cannot be reached, and reviews every closed case |
| Supplier contacts | From the [supplier register](../../compliance/supplier-register.json) |

**Severity and objectives** (approved as proposed):

| Level | Examples | Objective |
|---|---|---|
| 1 Critical | Confirmed disclosure of personal data; administrator account takeover; audit chain mismatch | Start within 1 hour; contain the same day; privacy assessment at once |
| 2 High | Plausible access to classified data; repeated refusals; audit outage without a recorded disposition | Start within 4 working hours |
| 3 Moderate | Likely benign signal; failed alert delivery | Next working day, decided at the review |
| 4 Low | False positive | Recorded at the review |

**Notification**, once a personal-data breach is confirmed:

- **Affected clients** (for example, event organisers who own their guest data): within **48 hours**.
- **Affected individuals, and the PCPD** (voluntary notification): within **5 working days**, where there is a real risk of harm.
- Record a decision either way, with the reasoning.

**Alert destination:** `security@cowise.co`, a shared inbox readable by Colin and @kohanajs. It receives receiver signals, overdue-review notices and `cms.backlog-over-budget` warnings.

**Still open:**

- Confirm the mailbox exists.
- Route the over-budget warning to that inbox. This needs a code change; today it is a log line only.

### Notice templates (drafts, for approval)

**To a client (within 48 hours):**

> Subject: Security incident affecting [event / site] data
>
> On [date and time, HKT] we detected [what happened]. Our investigation shows that [categories of data, for example guest names, emails and phone numbers] of [number] people in [event / dataset] were [accessed / disclosed] by [an unauthorised party / description]. We contained it at [time] by [actions]. We are [next steps]. As the data owner, please tell us by [date] whether you want us to notify the affected people on your behalf. Contact: security@cowise.co.

**To an affected individual (within 5 working days, where there is a real risk of harm):**

> Subject: Your information held for [event / organisation]
>
> We are writing to tell you that on [date] your [name, email, phone number] held for [event / organisation] was [accessed by someone who was not authorised]. We stopped this on [date] and have [actions taken]. You may receive unexpected messages that appear to come from us or from [organisation]: please do not share passwords or payment details in reply. To ask what we hold about you, or to have it corrected or erased, contact security@cowise.co. You may also contact the Office of the Privacy Commissioner for Personal Data, Hong Kong.

**Still open:** the owner's approval of the two templates.

## Tabletop exercise, 1 December 2026

The scenario was W13's suggestion. Colin Leung decided as incident owner. Claude Code facilitated and kept the record.

> **02:10 HKT.** The audit review flags an eventuai `editor` account. It read 340 classified guest-list pages in 12 minutes, from an IP address in a country staff never sign in from. The last normal sign-in was at 18:00 from the office. The owner of the account cannot be reached. Only reads are recorded: no exports, no publishes.

| Step | Decision |
|---|---|
| **Severity** (human decision at 02:10) | **1 Critical**: treated as a likely account takeover with disclosure of personal data |
| **Containment** (authorised at once) | 1. Demote the editor to `viewer` (live tokens lose access; `user.roles`). 2. Rotate `JWT_SECRET` (everyone signed out). 3. Block the IP (editor role allowlist set to office IPs, or a WAF rule). 4. Place holds on the guest-list pages (`hold.place`) |
| **Evidence** | Audit export for the period, plus archive segments from `AUDIT_BUCKET`, verified with `tools/check-export.mjs --audit` and recorded with SHA-256 digests. Case record kept outside the CMS |
| **Facts at 09:00** | The editor was asleep. Their Microsoft account shows a sign-in from that country, and MFA was not enforced on it. 340 guest records were read: names, emails and phone numbers, all from one client's event |
| **Notification** | **Notify the client within 48 hours, and the 340 guests plus the PCPD (voluntary) within 5 working days**, using the templates. Reason: contact details reached an unknown party, a real risk of phishing |
| **Recovery** | Reset the password and revoke sessions at Microsoft; then restore the editor role through an audited change |
| **Corrective actions** | 1. Enforce MFA for every CMS user in the Microsoft tenant before restoring access (section 3 rule). 2. Make the editor role's office-IP allowlist permanent (the section 1 gateway condition). 3. Add a signal threshold for bulk classified reads out of hours, alerting `security@cowise.co` (code follow-up) |

**Audit trail for the containment actions.** The tabletop did not change any system. Each containment action was performed for real during the section 3 rehearsals on staging, and its audit events are recorded there:

| Action | Audit event (section 3) |
|---|---|
| Role change | `user.roles`, 13:29 UTC |
| Account removal and session revocation | `user.delete`, with `revoked_session_ids` |
| `JWT_SECRET` rotation | `auth.access` denied with `invalid_credentials`, 13:25 UTC |

**Lessons:**

- The scenario's root cause, MFA not enforced at the provider, is the same gap found in section 3. One Cloudflare administrator also has no 2FA (section 4).
- An emergency read-only mode (section 1 decision) would have allowed "stop all writes" without an outage.

**Result:** tabletop complete. Every human decision is recorded.

**Still open:**

- The owner approves the notice templates.
- @kohanajs reviews this record.

## Timed restore and provider-exit drill, 1 December 2026 (D1 part)

Target: eventuai production D1, exported read-only. The restore went into **new, throwaway D1 databases** (`cms-restore-drill-20261202` and `cms-published-restore-drill-20261202`), not into a live staging Worker. The export holds real personal data. Under the section 6 rule, it and both throwaway databases are deleted within 7 days, and the deletion is recorded here.

| Step | Time (UTC) | Duration | Result |
|---|---|---|---|
| T0: start | 16:47:50 | | |
| Export `cms` | 16:48:00 | 10 s | 24,905,578 bytes, sha256 `a67d0ab57b15ad57…` |
| Export `cms-published` | 16:48:04 | 4 s | 24,480 bytes, sha256 `47e937c2061f1aec…` |
| Create two empty D1 databases | 16:48:14 | 10 s | |
| Import `cms-published` | 16:48:34 | 5 s | ok |
| Import `cms` (first attempt) | 16:48:29 | 15 s | **Failed with `SQLITE_TOOBIG` and rolled back cleanly.** Three `admin_jobs` rows have request bodies of about 608 kB each, over D1's 100 kB statement limit |
| Split the oversized statements (a one-off script, `split_big_inserts.py`, in the session scratchpad), then import `cms` again | 16:49:40 | 16 s | ok; 305,956 rows written, including indexes |
| **Restore complete** | 16:49:40 | **110 s from T0**, including about a minute of diagnosis | |

**Integrity verification:**

| Check | Result |
|---|---|
| Row counts per table, export compared with restored | `cms`: 30 tables, 76,788 rows, **0 mismatches**. `cms-published`: 4 tables, 22 rows, **0 mismatches** |
| Rebuilt oversized values | All three `admin_jobs` bodies (607,782 characters each) match the export by **SHA-256** |
| `tools/check-export.mjs --file` on the export, loaded into plain SQLite 3.47.2 | Integrity `ok`; **0 foreign-key violations** |

**Against the approved targets:**

| Target | Result |
|---|---|
| Account-loss RTO (2 working days) | Met by a wide margin for D1 |
| RPO | 0 for this drill. With daily NAS copies, the RPO is 24 hours, which meets the target |

**Provider exit: shown for D1.** The production export loads and passes integrity checks in plain SQLite outside Cloudflare.

**Findings:**

1. **A raw `wrangler d1 export` cannot be restored into D1** while rows hold values over 100 kB. Today those are job bodies that the approved 30-day `JOB_RETENTION_DAYS` would clear, but it is not set in production. Fix: set the retention, and add the split step to the W11 restore procedure (`split_big_inserts.py` belongs in `tools/`).
2. **eventuai production's schema is far behind the current code.** There are 34 differences from a fresh install, for example missing `page_keys`, `external_operations`, `user_sign_ins` and `roles.ip_allowlist`, plus legacy `users.credits`, `diamonds` and `presence`. eventuai runs an older release (see the untagged deployment in section 5). A restore onto current code must first apply the upgrade migrations (`npm run check:upgrade`), which adds to recovery time. Plan the eventuai upgrade.

**Production-data copies deleted** (section 6 rule: within 7 days):

| Copy | Deleted (UTC) | How |
|---|---|---|
| Throwaway D1 databases `cms-restore-drill-20261202` (`a06d18e7…`) and `cms-published-restore-drill-20261202` (`5b36854c…`) | 2026-12-01 16:54:14 | `wrangler d1 delete`; the D1 list confirms none remain. The owner confirmed the deletion |
| Local export files `cms.sql`, `cms.split.sql` and `cms-published.sql`, with logs, in the session scratchpad | 2026-12-01 16:54:30 | Directory removed |

No other copy was made. Only digests and row counts are kept in this record.

**Not yet done:**

- The R2 media and audit archive restore, which needs the NAS copy (W11 automation).
- The cowise self-hosted restore.
- The R6 staging fault and failover scenarios (separate R6 session).
- Approval of the written recovery and emergency-operation procedures (the W11 restore steps plus the read-only mode, once built).

## Capacity and alerting (A.8.6)

The budgets were approved on 1 December (section 1).

### Load test, 1 December 2026, 18:51 UTC: **fail**

Run with `node tools/load-test.mjs -c wrangler.staging.toml --requests 500 --concurrency 10` against `https://worker-cms-staging.form.workers.dev` (regulated mode, version from `eb89df6`), from the owner's Mac. The run is in the privileged-utility log.

| Path | Requests | Error rate | p50 | p95 | p99 | Budget (p95; errors ≤ 1%) |
|---|---|---|---|---|---|---|
| `/auth/login` | 500 | 0 | 674 ms | **1280 ms** | 1499 ms | 400 ms |
| `/views/layout/default.liquid` | 500 | **2.6%** | 210 ms | **900 ms** | 7819 ms | 250 ms |
| `/favicon.ico` | 500 | 0 | 532 ms | **659 ms** | 921 ms | 150 ms |

**Diagnosis:**

1. **The test location adds about 400 ms per new connection.** The Mac reaches Cloudflare through **Seattle** (`cf-ray …-SEA`): about 180 ms to connect and about 390 ms until TLS completes. The budgets did not say where to measure from. Users in Hong Kong would normally reach a nearby location.
2. **The Worker spends 260–420 ms per request waiting, with almost no CPU.** Measured with `wrangler tail`:
   - `/favicon.ico`: 259–332 ms wall time, 6–15 ms CPU;
   - `/auth/login`: 371–417 ms wall, 8–18 ms CPU;
   - the layout view: 9–20 ms.

   So the dynamic paths wait on I/O before routing, most likely the regulated-mode admission and audit reads in D1, which is primary in WNAM.
3. **The 2.6% errors on the layout view did not reproduce.** A follow-up of 60 requests at concurrency 10 returned 60 × 200. The tool does not record status codes, so the cause is unknown.

**Decisions needed:**

- Fix the server-side wait, for example by caching regulated admission per isolate or serving static paths such as the favicon before admission. Then re-test.
- Decide whether the budgets are measured from a Hong Kong client, or adjust them.
- Make the tool record status codes for errors.

**Still open:**

- **Re-test** after those changes.
- **Alert routing:** route `cms.backlog-over-budget` to `security@cowise.co` (code follow-up), then keep evidence that the alert arrived.
