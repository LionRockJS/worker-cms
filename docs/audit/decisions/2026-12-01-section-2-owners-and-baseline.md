# Owner decisions: owners, baseline and evaluations, 1 December 2026

Decisions for section 2 of the [owner action checklist](../../owner-action-checklist.html).

- **Decided by:** Colin Leung (owner, @digi3colin), 1 December 2026.
- **Independent reviewer:** @kohanajs. **Review pending.**

## Asset, control and risk owners (A.5.9)

| Record | Owner | Reviewer | Next review |
|---|---|---|---|
| All 130 assets in [asset-inventory.json](../../compliance/asset-inventory.json) | Colin Leung | n/a | at each quarterly evaluation |
| All 9 suppliers in [supplier-register.json](../../compliance/supplier-register.json) | Colin Leung | n/a | set in the section 5 supplier review |
| All 59 in-scope controls in [control-register.json](../../compliance/control-register.json) | Colin Leung | @kohanajs | 1 March 2027 |
| W15 controls ASC-01 to ASC-03 and risks RISK-01 to RISK-03 | Colin Leung | @kohanajs (controls) | 1 March 2027 |

Inventory upkeep examples:

- **Add:** `c65fdfc` added the workforce-report asset with the G7 change, and `check:inventory` reconciled it in the same commit.
- **Change:** this decision changed the owner of every asset.
- **Retire:** no asset has been retired yet. Record the first retirement here when it happens. Until then, this checklist item stays open.

## Application security baseline (A.8.26 · ISO 27034)

| Item | Decision |
|---|---|
| Deployment in scope | **cowise production** (`cms.cowise.com.hk`), a self-hosted 0xCMS on an older version. The `cowise.com.hk/cms` clone's `wrangler.toml` was never deployed ([section 4](2026-12-01-section-4-production.md)). Verify its live configuration before relying on this approval. The eventuai deployment (`wrangler.production.toml` in this checkout) and the self-hosted Pi instances are outside this baseline |
| Target profile | `regulated`: the cowise config sets `REGULATED_MODE = "true"`. No PHI is processed yet, and regulated mode protects personal data |
| Required controls | ASC-01 (reject invalid or revoked admin credentials), ASC-02 (PHI publication gate) and ASC-03 (regulated admission), each passing all its tests |
| Residual risk | RISK-01 to RISK-03 are treated by ASC-01 to ASC-03. No risk is accepted |
| Library | W15 r1, the seed library, approved as it stands rather than expanded first |
| Target approval | Approved by @digi3colin for digest `5b5c5d0cb8aa05d1a65a59bda054ca63bdae4019ed38d211c83b1df91ea12e11`, as computed in this checkout |

*Corrected 1 December 2026:* an earlier version of this record named `wrangler.production.toml` and the `ordinary` profile. That file is the eventuai deployment, and cowise runs in regulated mode. The `ordinary` approval is withdrawn and replaced by the `regulated` approval above.

The digest covers the baseline file, `cms.features.json`, the referenced assets, and the referenced Annex A titles. A change to any of them needs a new approval. **The cowise clone is at `0837bd7` (2 November), and its `cms.features.json` differs from this checkout (it has no `publish` key).** After the clone is updated, run `npm run check:application-security` there and re-issue both approvals against the digest it prints.

**Still open:**

1. @kohanajs approves the library (scope `library`) against the digest the updated cowise checkout prints.
2. Set the approvals file as the `CMS_RELEASE_REVIEWS_JSON` repository secret. The release workflow needs it, and it does not exist yet.
3. Link requirements to release acceptance evidence at the first verified release (section 6).

The approvals file is kept outside the repository, as the plan requires.

### Repository review settings, checked 1 December 2026

Read through the GitHub API as @digi3colin:

- **Ruleset:** `main protection` (id 26515992) is `active` on the default branch. Its rules match [.github/rulesets/main.json](../../../.github/rulesets/main.json) exactly. It has no bypass actors, and `current_user_can_bypass` is `never`.
- **Pull request rule:** 1 approval, code-owner review required, stale reviews dismissed on push, last-push approval required, and threads must be resolved.
- **Required checks:** `verify`, `upgrade-path`, `audit` and `analyze`, with strict status-check policy.
- **Access:**
  - Repository collaborators: `digi3colin` (admin) and `kohanajs` (write).
  - Organization members: `digi3colin` only, who is also the only org admin. `kohanajs` is an outside collaborator.
- **Environments:** there are no GitHub environments, and there are no repository Actions secrets. This is an open finding for section 4.

## HIPAA enterprise risk analysis (§164.308(a)(1)(ii)(A–B))

The organization does not create, receive, keep or transmit ePHI today. The enterprise ePHI risk analysis is **not applicable now**. It is **required before the first ePHI is processed**, and before `REGULATED_MODE` is enabled on any deployment. Revisit this at each annual evaluation.

## Periodic compliance evaluations (A.5.36 · §164.308(a)(8))

| Evaluation | When | Covers | Reviewer |
|---|---|---|---|
| Quarterly technical | March, June, September, December, starting 1 March 2027 | `npm test` registers, the vulnerability audit with `--deployed`, configuration drift with `--deployed`, the GitHub ruleset and admin lists, and backlog warnings | @kohanajs |
| Annual full | Each December, starting December 2027 | Every control and operating procedure, the risk acceptances (including the A.6.7 gateway acceptance), suppliers, and ePHI applicability | @kohanajs |

Keep dated results in `docs/audit/reviews/`.
