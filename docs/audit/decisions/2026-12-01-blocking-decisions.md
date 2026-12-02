# Owner decisions: the four blockers, 1 December 2026

Decisions for section 1 of the [owner action checklist](../../owner-action-checklist.html). They unblock W11 (backups), G3 (masking and labels), G4 (remote access) and G6 (recovery and capacity).

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.** Add the review date and outcome here when it is done.
- **Revision when decided:** `96caa3e`.

## 1. Backup destination (W11 · A.5.30, A.8.13)

| Item | Decision |
|---|---|
| Destination | A dedicated on-premises NAS, separate from the `cms.local` Pi that runs the self-hosted CMS and staging |
| Scope | Private D1 (`DB`), published D1 (`PUBLISHED_DB`), R2 `MEDIA_BUCKET`, `PUBLISH_BUCKET`, `AUDIT_BUCKET` and `AUDIT_OUTAGE_BUCKET`, and the events plugin data |
| Frequency | Daily |
| Retention | 30 daily copies plus 12 month-end copies |

Conditions that follow from the decision:

- Copies are taken with a read-only Cloudflare token used only for backup. The NAS holds its own credentials, which are not stored in Cloudflare.
- R2 copies must keep custom metadata (`cmsPrivate`), as the W11 restore procedure requires.
- An export holds every row, including personal data and any PHI. The NAS needs encryption at rest and access limited to the operations owner. Record how the encryption key is held.
- The month-end copies mean erased personal data can remain in backups for up to 12 months. The W12 retention notice and the individual-request procedure (checklist section 7) must say so. A restore must re-apply erasures (W11 restore step 5).
- The NAS is one physical site. Record that limit in the risk register. Off-site rotation is not decided here.

Still to do: automate the export and copy, then run the timed restore drill in checklist section 8.

## 2. Field-level disclosure rules (G3 · A.8.11, A.5.13)

| Audience | Personal-data fields (PII/PHI classes) |
|---|---|
| Admin users with `pii:reveal` | Clear values on screen and in exports |
| Admin users without `pii:reveal`: read-only views | Masked (current behaviour) |
| Admin users without `pii:reveal`: editors | **Masked, replace-only.** The server never sends the original value. The user may type a complete new value but cannot see or partly edit the old one |
| Exports (CSV/JSON) | Masked unless the exporting user has `pii:reveal` |
| Plugin APIs | Clear values only when the plugin's approved trust grant names that classification; masked otherwise |
| Public site | Never: the PHI publish gate and sensitivity floors stay as they are |

**Labels:** admin screens and exported files carry the PII/PHI classification label.

Still to do (code, G3): replace-only masking in writable editors, masking in exports and plugin APIs according to the grant, and label propagation, each with tests showing that originals never reach unauthorized responses, DOM attributes, JSON, exports or caches.

## 3. Remote-access gateway (G4 · A.6.7, A.8.20)

**Decision: no gateway.** Admin access relies on application sign-in plus the per-role [IP allowlist](../../account-ip-access.md).

This is a **risk acceptance**. A.6.7 stays partial.

- **Condition:** every role with `users:manage`, `roles:manage`, `plugin:manage` or `audit:read` has a nonempty IP allowlist in each production deployment. Any **No IP limit** user exemption is listed and justified. Verify this in checklist section 4.
- **Accepted until:** December 2027. Review at the annual compliance evaluation, or earlier if a deployment starts processing PHI.
- Device checks are not enforced by any gateway. Workstation rules are decided in checklist section 3.

## 4. Recovery and capacity targets (G6, W11 · A.5.29, A.8.6 · HIPAA §164.308(a)(7))

**Critical services and data** (all are covered by the targets below):

1. Admin CMS and the private database
2. Public site and the published database
3. Media and audit archive (R2)
4. Events plugin data (cms-plugin-events keeps its own backup, which must meet the same targets)

**Recovery targets** (approved as proposed in [W11](../workstreams/w11-backup-continuity.md)):

| Scenario | Recovery route | RPO | RTO |
|---|---|---|---|
| Bad change, bad import or mistaken deletion in D1 | Time Travel restore | 1 minute | 2 hours |
| Media or snapshot object deleted or corrupted | Restore from the NAS copy | 24 hours | 4 hours |
| Cloudflare account lost or database deleted | New account and resources from the NAS copies | 24 hours | 2 working days |
| Cloudflare regional or global outage | Wait; no second provider | n/a | Cloudflare's own restoration |

**Emergency read-only mode: required.** During recovery, editors can still read and every write is refused. This is new code. Until it exists, a restore means taking the CMS offline.

**Capacity budgets:** approved as proposed in [capacity-budgets.json](../../compliance/capacity-budgets.json):

- Backlog warnings: audit outbox 50, open external operations 100, queued jobs 100, pending erasures 500.
- Load-test p95: `/auth/login` 400 ms, layout view 250 ms, favicon 150 ms.
- Error rate: at most 1%.

These targets are the pass criteria for the restore drill and load test in checklist section 8.
