# Owner action guide

How to finish the [owner action checklist](owner-action-checklist.md). As of 2 December 2026, 13 of its 28 items are done. Every decision and exercise so far is recorded under [`audit/decisions/`](audit/decisions/).

This guide splits what is left by who acts:

- **Part 1:** @kohanajs, the independent reviewer.
- **Part 2:** Colin Leung, the owner.
- **Part 3:** engineering work. Claude Code can do it in sessions; Colin approves anything that touches production.
- **Part 4:** each open item, with the condition that lets it be ticked.

## Ground rules

- **Tick an item only when its "Tick when" condition in part 4 is met.** Tick it in a pull request that the other person approves. The `main` ruleset already requires a code-owner review from someone other than the author.
- **Evidence goes in the repository, not in chat.**
  - Decisions and drill results go in `docs/audit/decisions/`.
  - Recurring reviews and logs go in `docs/audit/reviews/`.
  - Screenshots and contracts go in the restricted evidence store. Record only a reference and a SHA-256 digest in the repository.
- **Never put a secret value, an agreement's text or personal data in a file or a pull request.**

## Part 1. @kohanajs (reviewer)

Do these in order. Steps R1 to R4 take about two hours together.

### R1. Turn on Cloudflare two-factor authentication

The Cloudflare account has an administrator, `ko***@cowise.co`, with no 2FA. If that is your account:

1. Go to **dash.cloudflare.com → My Profile → Authentication**.
2. Turn on two-factor authentication. Keep the backup codes offline.
3. Tell Colin, so the section 4 record can note it.

### R2. Review the decision records

Read each record and check that it matches what you know to be true. Look especially at:

- that each decision is one the owner can actually make;
- that nothing is recorded as done without evidence;
- that no record holds a secret or personal data.

| Record | What it covers |
|---|---|
| [Blocking decisions](audit/decisions/2026-12-01-blocking-decisions.md) | Backups, disclosure rules, the no-gateway risk acceptance, RPO/RTO and capacity |
| [Section 2](audit/decisions/2026-12-01-section-2-owners-and-baseline.md) | Owners, the security baseline, ePHI, the evaluation schedule |
| [Section 3](audit/decisions/2026-12-01-section-3-access.md) | Access matrix, MFA, keys, emergency access, and the staging rehearsals |
| [Section 4](audit/decisions/2026-12-01-section-4-production.md) | Deployments, isolation, release path, drift, the staging Worker |
| [Section 5](audit/decisions/2026-12-01-section-5-suppliers.md) | Suppliers, licences, vulnerability triage |
| [Section 6](audit/decisions/2026-12-01-section-6-release-acceptance.md) | Standards, test data, the first release acceptance record |
| [Section 7](audit/decisions/2026-12-01-section-7-privacy-audit.md) | Purposes, retention, requests, the deletion exercise, R6 F1–F4 |
| [R6 results](audit/decisions/2026-12-01-r6-acceptance-results.md) | R6 F5–F9, the rollback rehearsal, the fixes |
| [Section 8](audit/decisions/2026-12-01-section-8-incident-recovery.md) | Incident plan, tabletop, restore drill, load test |

**Record your review** in one pull request. Under each record's header, add a line: `**Reviewed by @kohanajs on YYYY-MM-DD:** approved` (or "approved with comments", with the comments, or "changes requested"). Replace the existing "Review pending" line.

### R3. Approve the W15 control library

The release workflow will not run without your approval of the library at the current digest.

1. Check out `development`, run `npm ci`, then run `npm run check:application-security`. It must print digest `5b5c5d0cb8aa05d1a65a59bda054ca63bdae4019ed38d211c83b1df91ea12e11`. If the digest differs, the baseline has changed: review what changed first.
2. Review [`docs/compliance/application-security-baseline.json`](compliance/application-security-baseline.json):
   - 3 controls: ASC-01 (credential rejection), ASC-02 (PHI publication gate) and ASC-03 (regulated admission);
   - 3 risks, and the `ordinary` and `regulated` profiles.

   Check each control's tests exist and fit its objective.
3. Add this entry to the approvals file Colin keeps outside the repository. Send it back through a private channel, never through the repository:

   ```json
   { "scope": "library", "by": "kohanajs", "digest": "<the digest from step 1>", "on": "YYYY-MM-DD", "evidence": "docs/audit/decisions/2026-12-01-section-2-owners-and-baseline.md" }
   ```

### R4. Review the trust-boundary register

1. Read [`docs/compliance/trust-boundaries.json`](compliance/trust-boundaries.json): 17 boundaries.
2. For each one, check that the guard it names is the real control and that a negative test proves a refusal. `npm run check:trust-boundaries` already confirms the guards and tests exist.
3. Pay particular attention to:
   - the plugin boundaries (TB-20 to TB-25);
   - the front door (TB-01);
   - the hook change in `f64352c`: hooks now follow page-type grants, not per-page user modes.
4. In a pull request, set `"reviewedBy": "kohanajs"` and `"reviewedOn": "YYYY-MM-DD"`, and list any concerns in its description.

### R5. Approve the trial pull request

Colin will open a small pull request that touches a code-owned path.

1. Approve it.
2. Colin then pushes one more commit. Confirm that GitHub **dismissed** your approval and that the merge is blocked until you approve again.
3. Reply on the pull request with what you saw. That is the A.8.4 evidence.

### R6. Take up the deputy role

You are deputy incident owner.

1. Read the [incident plan in section 8](audit/decisions/2026-12-01-section-8-incident-recovery.md).
2. Make sure you can read `security@cowise.co`.
3. Confirm to Colin how to reach you out of hours.

### Ongoing

- Review every closed incident case.
- Review Colin's own activity in the audit log at each quarterly evaluation. The first is on 1 March 2027.
- Act as reviewer on the quarterly technical and the annual full evaluations.

## Part 2. Colin (owner)

The quick ones come first. Each step says what evidence to keep.

### O1. Tag Workers Builds releases

1. Go to **Cloudflare dashboard → Workers → worker-cms → Settings → Build**.
2. Set the deploy command to:

   ```bash
   npx wrangler deploy -c wrangler.eventuai.toml --tag "$(echo "$WORKERS_CI_COMMIT_SHA" | cut -c1-12)" --message "$(echo "$WORKERS_CI_COMMIT_SHA" | cut -c1-12) Workers Builds"
   ```

3. Restrict builds to `main`.
4. Confirm the commit variable's name against the Workers Builds documentation.
5. After the next build, the weekly task reports the version's commit. That is the evidence.

### O2. Enforce MFA and keep the evidence

1. **Microsoft Entra:** require MFA for every user who signs in to the CMS (security defaults, or a Conditional Access policy). Take a screenshot.
2. **Google Workspace and GitHub:** turn on 2-Step Verification enforcement for the domain or organisation, if those providers are used by anyone above viewer. Take screenshots.
3. **Bypass test:** with a test account in the tenant that has no MFA registered, try to sign in to staging. Microsoft must demand MFA before the CMS session starts. Record the date and the result.
4. **Eventuai provider:** it has no MFA. Decide whether to remove `eventuai` from `ENABLED_PROVIDERS` for administrators, or keep it for viewers only.

### O3. Smaller approvals

- **Mailbox:** create or confirm `security@cowise.co`, readable by you and @kohanajs.
- **Notice templates:** approve the two in the section 8 record. Edit them if needed, then change "drafts, for approval" to "approved YYYY-MM-DD".
- **Pi firewall:** on the Pi, run the command below and send me the output for the section 4 record.

  ```bash
  sudo iptables -S DOCKER-USER
  ```

- **Device encryption:** for you and @kohanajs, keep a screenshot showing FileVault or BitLocker is on.

### O4. Credentials

1. **Scoped deploy token:** go to **Cloudflare → My Profile → API Tokens → Create**. Grant Workers Scripts edit, D1 edit and Workers R2 edit, on the Cowise Idea Lab account only. Use it for laptop deploys, as `CLOUDFLARE_API_TOKEN` in your shell profile or keychain. Stop using the broad OAuth login for deploys.
2. **Microsoft client secret rotation, on staging:**
   1. Create a new client secret on app `aa15c0f8…`.
   2. Run:

      ```bash
      npx wrangler secret put MICROSOFT_CLIENT_SECRET -c wrangler.staging.toml
      ```

   3. Sign in to staging to show the new secret works.
   4. Delete the old secret in Entra.
   5. Note the times. This rehearses the last untested step of the compromise procedure.
3. **Monthly:** match the entries in `.audit/privileged-utilities.jsonl` against the Cloudflare audit log (**Manage Account → Audit Log**), and note it in the monthly activity review.

### O5. Supplier evidence

- **Alibaba Cloud:** record which agreement and data processing terms apply to the account. The reference goes in `docs/compliance/supplier-register.json`; the text goes in the evidence store.
- **Cloudflare:** download the SOC 2 Type II report or equivalent from **dashboard → Compliance**. It covers TLS, encryption at rest, redundancy and clock synchronisation. Store it, and record the reference.
- **Third-party plugins:** once engineering lists the plugins hosted outside the account (E1), get an agreement from each operator.

### O6. Repository and release

- **Trial pull request:** open one that changes a code-owned file, for example a comment in `docs/audit/README.md`. @kohanajs approves it (R5). Then push again to show the approval is dismissed.
- **Release approvals secret:** when @kohanajs returns the library approval (R3), add your `regulated` approval at the same digest. Set the file as the repository secret, then keep the file outside the repository:

  ```bash
  gh secret set CMS_RELEASE_REVIEWS_JSON < reviews.json
  ```

  A draft holding your approval already exists on your machine. Ask Claude Code for its location, and copy it somewhere durable.
- **Pull request descriptions:** add a line "Trust boundaries and SC rules touched: …" to each one.

### O7. Access for the cowise install

cowise production is a self-hosted 0xCMS on an Alibaba Cloud VPS (nginx and Node), running an older version. Give engineering read access: an SSH host saved in your SSH config, or the config file. That unblocks the regulated baseline, drift, restore and upgrade work for cowise.

### O8. Recurring duties

- **Monthly activity review**, first due by 1 January 2027. Open the audit review screen, record the review there (the receipt is the evidence), and add a dated note to `docs/audit/reviews/`. Include the O4 credential reconciliation.
- **Weekly:** read the Monday task's entries in the [triage log](audit/reviews/vulnerability-triage-log.md) and the [drift log](audit/reviews/config-drift-log.md). Fill in every "Decision:" line.
- **Asset retirement:** the next time an asset is retired, record it as the inventory-upkeep example. The unused legacy `audit_log` table is a ready candidate. eventuai holds 74,707 rows in it, so decide their retention first.

### O9. Decisions engineering is waiting on

- **Capacity:** should the budgets be measured from a client in Hong Kong, or kept as they are? Should the per-request I/O wait be fixed before the re-test?
- **Restore procedure:** approve the W11 restore steps, and later the emergency read-only procedure once it is built.

## Part 3. Engineering work

Each of these is a self-contained task for a Claude Code session. Colin approves every production deploy.

| # | Work | Unblocks |
|---|---|---|
| E1 | **eventuai production release.** Upgrade its schema to the current baseline, which is many releases behind. Set `ALLOWED_EMAIL_DOMAINS`, `INDEPENDENT_APPROVAL_REQUIRED`, `TRASH_RETENTION_DAYS=90`, `JOB_RETENTION_DAYS=30` and `AUDIT_REVIEW_INTERVAL_DAYS=30`. Remove the shared `PLUGIN_SECRET` after confirming each plugin has its own secret. Then export the effective role matrix and the access-review CSV, and list the registered plugins | Access matrix, workforce review, key policy, supplier review, intake and provenance |
| E2 | **cowise self-hosted.** Read its live configuration, check it against the baseline, plan the upgrade, re-issue the regulated approvals at the new digest | Security baseline, isolation, restore |
| E3 | **NAS backups.** Daily encrypted D1 exports and an R2 copy that keeps metadata; 30 daily plus 12 month-end copies; then the timed R2 restore drill from the NAS | Restore and provider exit |
| E4 | **Emergency read-only mode.** Writes refused and reads still served, switched by an audited setting | Restore and provider exit (the emergency-operation procedure) |
| E5 | **G3 masking and labels.** Replace-only masking in editors; masking in exports and plugin APIs according to grants; PII/PHI labels; the full email currently shown in the user edit page's title | Section 1 follow-through |
| E6 | **Capacity.** Find and cut the 300–400 ms I/O wait per request; route `cms.backlog-over-budget` to `security@cowise.co`; have the load test record status codes; re-test | Capacity and alerting |
| E7 | **Small fixes.** Prune finished operation records after 365 days; move `split_big_inserts.py` into `tools/` and the restore runbook; fix the inline-style CSP violation; stop `npm run deploy` dirtying `build-info.ts`; complete the metadata inventory list in the regulated runbook | Restore and provider exit, R6 follow-through |

Suggested order: E1 (it moves the most items), then E6, E3 and E2.

## Part 4. Item by item

The thirteen done items are not repeated here.

| Section | Item | What is left | Who | Tick when |
|---|---|---|---|---|
| 2 | Asset owners and inventory upkeep | A retirement example | Colin (O8) | A retirement is recorded with its pull request |
| 2 | Application security baseline | Library approval; release secret; cowise approvals at its upgraded digest | @kohanajs (R3), Colin (O6), E2 | `check:application-security --profile regulated --trusted-reviews <file>` passes for the cowise release commit |
| 3 | Access matrix per deployment | Effective matrices; independent approval on eventuai | E1, then Colin signs off | Both production matrices are signed, and eventuai refuses self-approval |
| 3 | Workforce access review | Production domains; production review | E1, Colin | A dated production access review is recorded, with all administrators on 2FA |
| 3 | Authentication and workstation rules | MFA evidence, bypass test, device evidence, Eventuai decision | Colin (O2, O3), @kohanajs (R1) | Evidence filed for every provider in use and every admin device |
| 3 | Key policy and rotation | Remove `PLUGIN_SECRET`; Microsoft secret rehearsal; Cloudflare TLS and at-rest statement | E1, Colin (O4, O5) | All three are recorded |
| 4 | Environment and network isolation | Pi firewall output; cowise reviewed | Colin (O3, O7), E2 | Both are recorded in the section 4 record |
| 4 | Only authorized changes reach production | Tagged Workers Builds; trial pull request | Colin (O1, O6), @kohanajs (R5) | The trial pull request evidence and a tagged eventuai version are recorded |
| 4 | Privileged operations | Scoped deploy token; first monthly reconciliation | Colin (O4) | A token is in use and one reconciliation is recorded |
| 5 | Supplier and cloud-service review | Alibaba agreement; Cloudflare assurance; plugin list and agreements | Colin (O5), E1 | Every supplier entry has an agreement status other than `not-evidenced` |
| 5 | Software intake, licences and provenance | Plugin intake review; an audited, tagged eventuai release | E1, Colin (O1) | The weekly task audits eventuai at a commit, and every plugin's intake is reviewed |
| 6 | Engineering standards and sample changes | Register review | @kohanajs (R4) | `reviewedBy` and `reviewedOn` are set |
| 8 | Incident and breach-notification tabletop | Approve the notice templates | Colin (O3) | The templates are marked approved |
| 8 | Timed restore and provider exit | NAS and R2 restore; procedures approved | E3, E4, Colin (O9) | An R2 restore from the NAS is timed against the RTO, and the procedures are approved |
| 8 | Capacity and alerting | Fix, route the alert, re-test | E6, Colin (O9) | The re-test meets the budgets (or budgets changed by owner decision), and the alert's arrival is shown |
