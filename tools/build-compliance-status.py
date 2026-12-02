# Builds docs/compliance-status.html: ISO 27001 Annex A (93), ISO 27034 and HIPAA
# implementation status, with out-of-scope rows greyed out and a Plan column.
# In-scope ISO statuses come from docs/compliance/control-register.json; every other
# note, status and plan below is hand-maintained. Re-check them against the code,
# the workstream records and the register before regenerating for a new review.
#
# Usage: python3 tools/build-compliance-status.py [out.html] [control-register.json]
import html, json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
E = html.escape
OUT = sys.argv[1] if len(sys.argv) > 1 else ROOT / 'docs/compliance-status.html'
REG = json.load(open(sys.argv[2] if len(sys.argv) > 2 else ROOT / 'docs/compliance/control-register.json'))
reg = {c['id']: c for c in REG['controls']}

# ---------------------------------------------------------------- ISO 27001
# (id, title, status, note, close, delta) for in-scope; status overrides register only where code moved on.
iso_in = {
 'A.5.3': ('Capability roles exist; publication approvals record <code>approved_by</code>. <b>Since the register:</b> with <code>REGULATED_MODE</code> or <code>INDEPENDENT_APPROVAL_REQUIRED</code> on, plugin trust grants (identity, scripts and assets, file prefixes, page-type access, capabilities) become proposals that a different administrator must approve; self-approval is refused and recorded, a proposal is stale once the plugin registration changes, and the grant runs through its audited writer as the approver (SR-23). Classification lowering is refused for everyone.', 'Matrix approved 1 Dec 2026 (two or more admins; plugin grants need a second admin). Still needed: INDEPENDENT_APPROVAL_REQUIRED on eventuai; effective matrix export per deployment.'),
 'A.5.7': ('Dependabot and CodeQL supply advisories. <b>Since the register:</b> <code>tools/check-dependencies.mjs</code> <code>--deployed -c &lt;config&gt;</code> reads the commit the live Worker runs from its version tag, audits that commit\'s lockfile and lists each finding as still in HEAD or fixed pending redeploy, with any exception.', 'Triage owner named and weekly deployed audit scheduled (1 Dec 2026). Still needed: dispositions recorded per finding; eventuai redeployed with a commit tag so it can be audited.'),
 'A.5.9': ('<code>docs/compliance/asset-inventory.json</code> (126 assets) is reconciled against bindings and schema by <code>tools/check-inventory.mjs</code>. Every asset has an owner (assigned 1 Dec 2026).', 'An asset-retirement example; add and change examples are recorded.'),
 'A.5.12': ('PII/PHI container classification, sensitivity floors, and classification lookup that fails closed (finding F2 closed).', 'Approved classification inventory and controlled reclassification.'),
 'A.5.13': ('Classes exist on containers but are not carried into exports, file metadata or every admin screen.', 'Approved label scheme with propagation tests.'),
 'A.5.14': ('Publication projection and PHI publish gate. <b>Since the register (551d117):</b> destination/shape approval rules in <code>src/features/publish/approvals.ts</code>, enforced when <code>PUBLISH_APPROVALS_REQUIRED=true</code> (migration 0012).', 'Approved destinations and purposes; deployed complete-snapshot tests.'),
 'A.5.15': ('Every route requires a capability via <code>requirePermission</code>; role overrides and custom roles; page ownership and edit grants for record-level access.', 'Default matrix approved 1 Dec 2026; allowed and denied actions evidenced on staging. Still needed: effective production matrix per deployment.'),
 'A.5.16': ('Unique internal user IDs linked to OAuth accounts; account disable. <b>Since the register (551d117):</b> last sign-in per account (migration 0013) for access review.', 'Joiner, mover and leaver rehearsed on staging 1 Dec 2026. Still needed: ALLOWED_EMAIL_DOMAINS set in production.'),
 'A.5.17': ('Signed tokens with minimum secret length, hashed refresh-token IDs, rotation; secrets held in Worker env.', 'JWT_SECRET rotation rehearsed 1 Dec 2026; key policy approved. Still needed: kek rotation and compromise-procedure rehearsal.'),
 'A.5.18': ('Roles evaluated live on every request; demotion and removal revoke sessions; role changes audited in the same transaction.', 'Offboarding took effect on the next request (staging, 1 Dec 2026). Still needed: a production access review record.'),
 'A.5.19': ('<code>supplier-register.json</code> lists 11 suppliers and is validated by the inventory check. Risk assessments and December 2027 reviews recorded 1 Dec 2026.', 'Third-party plugin and Alibaba Cloud agreements; cloud-service assurances.'),
 'A.5.20': ('Seven supplier agreements are <code>not-evidenced</code>; two are <code>not-required</code> with reasons.', 'Cloudflare and GitHub terms recorded 1 Dec 2026; no PHI, so no BAA. Still needed: Alibaba Cloud and third-party plugin agreements.'),
 'A.5.21': ('Lockfile, Dependabot, SRI hash-pinned plugin assets with approval. <b>Since the register:</b> the verified release writes a CycloneDX SBOM of shipped packages (<code>npm run sbom</code>) beside its receipt and attests build provenance for the bundle and SBOM (<code>actions/attest-build-provenance</code>) before deploying.', 'Reviewed dependency and plugin intake; provenance verified at deploy.'),
 'A.5.23': ('Wrangler configs, a shared-responsibility matrix (W10) and a local exit drill (<code>npm run check:export</code>).', 'D1 provider exit shown 1 Dec 2026 (export loads in plain SQLite). Still needed: approved service configuration; R2 exit.'),
 'A.5.24': ('Draft response plan (W13) and a completed technical alert-to-investigation exercise.', 'Plan, roles, objectives approved and tabletop run 1 Dec 2026. Still needed: notice template approval; @kohanajs review.'),
 'A.5.25': ('Audit signals, a signal review screen and canary/bait-path events.', 'Severity decision recorded in the 1 Dec 2026 tabletop. Still needed: decisions on real signals at the monthly review.'),
 'A.5.26': ('Session revocation, account disable and plugin approval revocation serve as containment tools.', 'Containment and recovery decided in the tabletop; actions rehearsed on staging. Still needed: a live case record when one occurs.'),
 'A.5.28': ('Hash-chained seals sent to an external <code>/checkpoints</code> receiver; each archived object carries its chain link.', 'Deployed receiver the CMS cannot write; bucket lock; retrieval exercise.'),
 'A.5.29': ('Regulated readiness returns 503 when prerequisites fail; W11 disruption tests show it fails closed.', 'Read-only mode required (decided 1 Dec 2026). Still needed: build it; approve the procedure.'),
 'A.5.30': ('D1 export integrity check and one local restore drill. No RPO/RTO and no copy outside the platform.', 'Objectives approved and D1 restore drill passed 1 Dec 2026. Still needed: NAS copies and an R2 restore.'),
 'A.5.32': ('<b>Since the register:</b> <code>tools/check-dependencies.mjs</code> checks every lockfile licence in <code>npm test</code>: shipped packages must use an allowlisted licence, tooling may not use GPL/AGPL/SSPL; <code>THIRD_PARTY_NOTICES.md</code> is generated from installed licence files and must stay current.', 'Legal confirmation of the licence policy and notices.'),
 'A.5.33': ('Retention classes, record holds, archive-before-prune with read-back verification. Ordinary deployments can still run without an archive.', 'Retention schedule approved 1 Dec 2026; audit bucket lock set on staging. Still needed: periods set in production.'),
 'A.5.34': ('Classification, PHI publish gate, server-side masking, a deletion map (W12) and publication approvals (551d117).', 'Approved 1 Dec 2026 (PDPO timelines). Still needed: request log in use.'),
 'A.5.36': ('Machine-checkable gates in <code>npm test</code> and CI: profiles, boundaries, generated output, inventory, requirements, the application-security baseline. <b>Since the register:</b> dependency exceptions need an owner and reason, expire within 90 days, fail once expired and fail when stale (<code>tools/check-dependencies.mjs</code>).', 'Quarterly technical and annual full evaluations scheduled (from 1 Mar 2027). Still needed: the first dated review.'),
 'A.6.7': ('HSTS, CSP and per-account IP restrictions. No identity-aware gateway or device posture check.', 'No gateway: risk accepted to Dec 2027 with IP allowlists on privileged roles. Still needed: verify the allowlists in production.'),
 'A.6.8': ('Signals cover machine events. <b>Since the register:</b> anyone signed in, viewers included, can report a security concern from the sidebar (<code>/admin/profile/security-report</code>) and gets a reference at once. The report reaches the incident receiver as reference and category only (the description stays behind <code>audit:read</code>), is retried until routed, and escalates once if unacknowledged after 24 hours. Audit readers acknowledge it with a severity and assignee and close it with an outcome and case reference, each audited (SR-28).', 'Named responders; a demonstrated report-to-resolution exercise.'),
 'A.7.7': ('Inactivity logout (W6) and client-side table concealment.', 'Disk encryption, export-handling and clear-desk rules approved 1 Dec 2026 (no screen-lock rule). Still needed: device evidence.'),
 'A.8.2': ('<code>admin</code> holds every capability; privileged role changes are audited and revoke sessions.', 'Cloudflare and GitHub admin lists reviewed; the administrator without 2FA was removed (2 Dec 2026). Still needed: a production access review record.'),
 'A.8.3': ('Private media is authorized before delivery (W2, finding F3 closed); page ownership and edit grants.', 'Deployed verification of private delivery.'),
 'A.8.4': ('<code>.github/rulesets/main.json</code>: PR review, last-push approval, required checks, no force-push or deletion. <code>CODEOWNERS</code> names owners for compliance-sensitive paths (auth, security, compliance, audit, publish, plugins, migrations).', 'Ruleset, bypass list and membership verified 1 Dec 2026. Still needed: trial pull request evidence.'),
 'A.8.5': ('OAuth sign-in, signed tokens validated against live sessions, inactivity timeout measured from user input (W6), IP restrictions. No host MFA or step-up.', 'MFA at the provider required and idle intervals approved 1 Dec 2026. Still needed: tenant MFA evidence and a bypass test.'),
 'A.8.6': ('Body size limits, rate limiter, plugin deadlines and bounded batches. <b>Since the register:</b> proposed budgets in <code>docs/compliance/capacity-budgets.json</code>; every cron tick logs <code>cms.backlog</code> and warns <code>cms.backlog-over-budget</code>; bulk publication has a round-trip budget; <code>npm run load-test</code> measures p95 and error rate against a labelled staging origin only (SR-27).', 'Budgets approved 1 Dec 2026; alerts go to security@cowise.co. Still needed: staging load test; route the over-budget warning.'),
 'A.8.7': ('<b>Since the register (551d117):</b> <code>src/core/security/upload-scan.ts</code> holds uploads in the request until a <code>MEDIA_SCANNER</code> binding returns a 204 with a matching SHA-256 when <code>MEDIA_SCAN_REQUIRED=true</code>. Magic-byte and MIME checks. Register still says <i>gap</i>.', 'Approved scanner bound and exercised in staging.'),
 'A.8.8': ('CodeQL and Dependabot. <b>Since the register:</b> the required <code>audit</code> check runs <code>npm run check:vulnerabilities</code>: critical/high in shipped packages and critical in tooling block unless an owned, unexpired exception covers them; lower severities are listed with fix windows (7/30/90/180 days).', 'Fix windows and triage owner approved; weekly deployed audit scheduled (1 Dec 2026). Still needed: eventuai redeployed with a commit tag.'),
 'A.8.9': ('Profile, boundary and generated-output checks; the deploy gate reads the target database schema. <b>Since the register:</b> <code>tools/check-config.mjs</code> holds a Wrangler configuration baseline (CB-01–CB-15: origin, callback, strict-public fetch, Worker-first assets, rate limiters, no plain-text secrets, no <code>keep_vars</code>) that <code>npm run deploy</code> enforces first, and <code>--deployed</code> compares the live Worker\'s settings, bindings and required secret names with the config.', 'Drift checked 1 Dec 2026; staging clean. Still needed: reconcile eventuai drift (3 variables); read the self-hosted cowise config.'),
 'A.8.10': ('Trash, deletion map, holds, opt-in retention and a synthetic lifecycle test.', 'Deletion exercised on staging 1 Dec 2026 (all CMS copies removed). Still needed: encrypted-field erasure exercise; backup expiry once NAS copies exist.'),
 'A.8.11': ('<code>src/core/render/privacy.ts</code> masks server-side on the users list, dashboard, role-edit form and read-only page views unless the user holds <code>pii:reveal</code>. Declared sealed lect fields are masked in admin page views and the editor on the same terms. Plugin views and exports are not covered, and the plugin API returns declared fields in clear after its scope check.', 'Disclosure rules approved 1 Dec 2026 (replace-only masking, labels). Still needed: implement editor, export and plugin masking.'),
 'A.8.12': ('Public/private boundary, PHI publication refusal and destination approvals (551d117).', 'Negative disclosure tests in deployment.'),
 'A.8.13': ('Cloudflare D1 Time Travel only. No independent copy of D1 or R2 media.', 'NAS destination approved; measured D1 restore passed 1 Dec 2026. Still needed: automated NAS copies.'),
 'A.8.14': ('Platform-provided redundancy. <b>Since the register:</b> dependency-failure tests show safe refusal or degradation with nothing half-written: published database, media storage, scanner, resizer, plugins, audit archive and each cron step; lost external effects are reconciled (W4b R5) (SR-26).', 'Still needed: Cloudflare assurance report; R6 failover scenarios on staging.'),
 'A.8.15': ('W4b commits most writers with their audit receipt in one transaction; jobs, ingestion and billing too. <b>Since the register:</b> <code>tools/check-writers.mjs</code> requires every D1 writer to carry its own evidence or be classified in <code>docs/compliance/writer-register.json</code> (R3). Publication, plugin hooks, queued plugin dispatch and first job signals leave <code>external_operations</code> records; uncertain ones are looked up and reconciled or queued for an operator (R4, R5).', 'R6 F1–F4 passed on staging and operation-record retention set to 365 days (1 Dec 2026). Still needed: F5–F9, rollback rehearsal, pruning code.'),
 'A.8.16': ('Audit outage monitor, archive incidents, alert delivery, bait-path events. A restricted release drill sends a synthetic alert and checks the receiver acknowledgement.', 'Alert reaches an owner; acknowledgements retained.'),
 'A.8.17': ('Server timestamps and event sequences; host clocks are provider-managed. <b>Since the register:</b> job resubmission and operation supersession order by insertion, not wall clock; identity-provider tokens are refused beyond a 60-second <code>nbf</code>/<code>iat</code> skew (SR-25).', 'Provider clock assurance.'),
 'A.8.18': ('<b>Since the register:</b> deploy, remote migration (<code>npm run db:migrate:remote</code>) and the remote schema check refuse to run without an explicit <code>-c</code> config and print the resolved Worker and databases. They, setup\'s remote steps and the OAuth upgrade append started/finished entries to <code>.audit/privileged-utilities.jsonl</code> (<code>tools/privileged-utility.mjs</code>), with operator, commit, target, config digest and option names but no values.', 'Restricted cloud/DB/CI credentials; records kept with releases and checked against the Cloudflare audit log.'),
 'A.8.19': ('<code>tools/deploy.mjs</code> refuses a dirty tree or unpushed commit, runs type-check, tests and schema check, and tags the version with the commit. The verified release workflow (<code>release.yml</code>) deploys a digest-checked bundle from <code>main</code> only after scans, tests and the approved target pass. <code>wrangler deploy</code> can still be run directly until credentials are restricted.', 'Recorded laptop deploy approved as the release path. Still needed: a scoped deploy token in place of the OAuth login.'),
 'A.8.20': ('Origin checks, HTTPS-only plugin URLs, fetch deadlines, <code>redirect: manual</code>, <code>global_fetch_strictly_public</code>. <b>Since the register:</b> plugin hosts are parsed rather than pattern-matched (IPv4 forms, IPv6 with embedded IPv4, reserved and multicast ranges) and rechecked at every call; self-hosted workerd declares a public-only outbound network (SR-24).', 'No gateway (risk accepted); Pi containers inspected 1 Dec 2026. Still needed: host firewall egress rules.'),
 'A.8.21': ('Authenticated plugin transport with per-registration shared secrets.', 'Provider assurance and service review.'),
 'A.8.22': ('Separate D1/R2 bindings per purpose. <b>Since the register:</b> <code>npm run check:config</code> with one config per environment refuses a shared Worker, D1 database, R2 bucket, queue or canonical origin, and requires each to pin its account.', 'account_id pinned and separation check passes (1 Dec 2026). Still needed: scoped per-environment credentials.'),
 'A.8.24': ('HMAC-signed tokens with minimum key length, SHA-256 hashing of refresh IDs and tickets, HSTS preload. Declared lect fields are encrypted with per-page AES-256-GCM keys, wrapped by a versioned key-encryption key (AES-KW). A scheduled sweep re-wraps page keys under the current key-encryption key and re-indexes blind tokens from older index versions. D1/R2 storage encryption is platform-managed.', 'Key policy approved 1 Dec 2026 (roots offline, yearly rotation). Still needed: kek rotation rehearsal.'),
 'A.8.25': ('W14 gates, CI type-check and tests on every PR, one change walked from requirement to rollback.', 'Threat review operating on real changes.'),
 'A.8.26': ('<code>security-requirements.json</code> (16 requirements) checked by <code>tools/check-requirements.mjs</code> in <code>npm test</code>. The W15 baseline links controls and risks to required tests, checked in CI.', 'Requirements approved and linked to acceptance evidence.'),
 'A.8.27': ('Feature boundaries enforced by <code>check-boundaries.mjs</code>. <b>Since the register:</b> <code>docs/compliance/trust-boundaries.json</code> records 17 trust boundaries (inbound, outbound and publication) with their guards and negative tests; <code>check-trust-boundaries.mjs</code> discovers every route, handler, Durable Object, public router, server-side fetch and Fetcher binding and fails on any not registered, any guard removed or any test missing. See <code>docs/secure-coding.md</code>.', '@kohanajs named as reviewer (1 Dec 2026). Still needed: their review recorded in the register.'),
 'A.8.28': ('Bound SQL parameters, CSP nonces, origin guards, sanitization, size limits; CodeQL. <b>Since the register:</b> <code>docs/secure-coding.md</code> states patterns SC-01–SC-10; <code>check-secure-patterns.mjs</code> ratchets interpolated ORDER BY/LIMIT, DOM HTML sinks and Liquid <code>| raw</code> against reviewed allowances and forbids <code>eval</code> and <code>Math.random</code>. New negative tests cover sort allowlists, script-safe JSON and stored markup; advanced search now encodes its script JSON with <code>jsonScript</code>.', 'Standard adopted and sample reviews kept (PRs #35, #36). Still needed: threat notes in pull requests.'),
 'A.8.29': ('Vitest suites for identity, CSP, regulated profile, publication, audit outages and more; required in CI and in the deploy gate. The verified release records each required control\'s test result.', 'First acceptance record (staging, 6810259): all four ISO 27034 checks pass. Still needed: a record per production release.'),
 'A.8.30': ('Applies only if development is outsourced; plugin contributions go through review.', 'Vendor terms where applicable.'),
 'A.8.31': ('Tests run in the local Workers runtime. <b>Since the register:</b> <code>tools/isolate-tests.mjs</code> refuses any test config other than <code>wrangler.example.toml</code> or one under <code>test/</code>, refuses remote bindings, and blocks all outbound network from the test runtime (SR-22).', 'Separate staging Worker and resources created and verified 1 Dec 2026. Still needed: separate credentials.'),
 'A.8.32': ('Gated deploy, upgrade-path check, schema check and rollback-hazard listing. The verified release ties the deployed artifact to its commit, tests and scans.', 'Staging rehearsal and exercised rollback.'),
 'A.8.33': ('Synthetic fixtures. <b>Since the register:</b> <code>npm test</code> runs <code>tools/check-test-data.mjs</code>, which fails on private keys, provider tokens, emails outside reserved test domains and issuable SSNs in tests and probes.', 'Test-data rule approved 1 Dec 2026 (production copies only for drills, deleted within 7 days; drill copies deleted). Still needed: nothing beyond keeping to it.'),
 'A.8.34': ('The security probes run only inside the Worker test runtime. <b>Since the register:</b> that runtime is confined to local bindings with outbound network blocked (SR-22), and probes clean up their synthetic rows.', 'Authorized audit-test scope; safeguards for any test against a deployed target.'),
}
status_override = {'A.5.3': 'partial', 'A.6.8': 'partial', 'A.5.7': 'partial', 'A.8.6': 'partial', 'A.8.14': 'partial', 'A.8.17': 'partial', 'A.8.20': 'partial', 'A.5.21': 'partial', 'A.5.32': 'partial', 'A.5.36': 'partial', 'A.8.7': 'partial', 'A.8.9': 'partial', 'A.8.18': 'partial', 'A.8.22': 'partial', 'A.8.27': 'partial', 'A.8.28': 'partial', 'A.8.31': 'partial', 'A.8.33': 'partial', 'A.8.34': 'partial'}
working_tree = {'A.5.3', 'A.6.8', 'A.5.7', 'A.8.6', 'A.8.14', 'A.8.17', 'A.8.20', 'A.5.14', 'A.5.16', 'A.5.21', 'A.5.32', 'A.5.34', 'A.5.36', 'A.8.8', 'A.8.7', 'A.8.9', 'A.8.12', 'A.8.18', 'A.8.22', 'A.8.27', 'A.8.28', 'A.8.31', 'A.8.33', 'A.8.34'}

DOC = 'Documentation / process'
EXT = 'External control'
iso_out = [
 ('A.5.1', 'Policies for information security', DOC, 'Management approves and communicates policy. A file in the repo is not approval.'),
 ('A.5.2', 'Information security roles and responsibilities', DOC, 'Management assigns authority. The repo can only hold the register.'),
 ('A.5.4', 'Management responsibilities', DOC, 'Managers enforce duties; no application behaviour involved.'),
 ('A.5.5', 'Contact with authorities', DOC, 'Authorized staff keep contacts and notify regulators.'),
 ('A.5.6', 'Contact with special interest groups', DOC, 'Staff membership of security communities.'),
 ('A.5.8', 'Information security in project management', DOC, 'Project owners apply risk milestones; templates only.'),
 ('A.5.10', 'Acceptable use of information and assets', DOC, 'Workforce acknowledgement and enforcement happen outside the CMS.'),
 ('A.5.11', 'Return of assets', DOC, 'IT/HR collect devices. Session revocation is covered under A.5.18.'),
 ('A.5.22', 'Monitoring and review of supplier services', DOC, 'Supplier owner reviews service changes; register already covered by A.5.19.'),
 ('A.5.27', 'Learning from incidents', DOC, 'Post-incident reviews are a people process.'),
 ('A.5.31', 'Legal, statutory, regulatory and contractual requirements', DOC, 'Legal/privacy determine obligations and jurisdiction.'),
 ('A.5.35', 'Independent review of information security', DOC, 'Needs a qualified independent reviewer; self-tests cannot establish independence.'),
 ('A.5.37', 'Documented operating procedures', DOC, 'Operators execute runbooks and record outcomes.'),
 ('A.6.1', 'Screening', EXT, 'HR performs background checks. No CMS enforcement is appropriate.'),
 ('A.6.2', 'Terms and conditions of employment', DOC, 'HR/legal execute contracts; they must not live in the repo.'),
 ('A.6.3', 'Awareness, education and training', DOC, 'Training delivery and attendance records.'),
 ('A.6.4', 'Disciplinary process', EXT, 'HR and management own it.'),
 ('A.6.5', 'Responsibilities after termination or change of employment', DOC, 'HR/legal communicate continuing duties; access removal is A.5.18.'),
 ('A.6.6', 'Confidentiality or non-disclosure agreements', DOC, 'Legal executes NDAs; code cannot make them enforceable.'),
 ('A.7.1', 'Physical security perimeters', EXT, 'Serverless on Cloudflare; facilities are the provider\'s and the customer\'s.'),
 ('A.7.2', 'Physical entry', EXT, 'Building access control and records.'),
 ('A.7.3', 'Securing offices, rooms and facilities', EXT, 'Facility safeguards.'),
 ('A.7.4', 'Physical security monitoring', EXT, 'CCTV and alarms.'),
 ('A.7.5', 'Protecting against physical and environmental threats', EXT, 'Provider/customer fire and flood protection.'),
 ('A.7.6', 'Working in secure areas', EXT, 'Facility rules and supervision.'),
 ('A.7.8', 'Equipment siting and protection', EXT, 'IT/facility safeguards.'),
 ('A.7.9', 'Security of assets off-premises', EXT, 'Device custody, encryption and loss procedures.'),
 ('A.7.10', 'Storage media', EXT, 'Physical media lifecycle. Logical deletion is A.8.10.'),
 ('A.7.11', 'Supporting utilities', EXT, 'Power and cooling are provider-managed.'),
 ('A.7.12', 'Cabling security', EXT, 'Provider/customer installation.'),
 ('A.7.13', 'Equipment maintenance', EXT, 'Hardware maintenance records.'),
 ('A.7.14', 'Secure disposal or re-use of equipment', EXT, 'Physical sanitization. Logical deletion is not a substitute.'),
 ('A.8.1', 'User endpoint devices', EXT, 'Endpoint management (MDM, encryption, patching). CMS headers only support it.'),
 ('A.8.23', 'Web filtering', EXT, 'Corporate DNS/proxy filtering. SSRF protection in the CMS is a different control (A.8.20).'),
]
assert len(iso_in) == 59 and len(iso_out) == 34

def theme(cid):
    return {'5': 'Organizational', '6': 'People', '7': 'Physical', '8': 'Technological'}[cid.split('.')[1]]

def key(cid):
    return tuple(int(x) for x in cid[2:].split('.'))

iso_rows = []
for cid, (note, close) in iso_in.items():
    c = reg[cid]
    st = status_override.get(cid, c['source'])
    group = {'original': 'Original 27', 'repo-led': 'Repo-led', 'hybrid': 'Hybrid'}[c['group']]
    iso_rows.append(dict(id=cid, title=c['title'], theme=theme(cid), scope=group, status=st,
                         reg=c['source'], note=note, close=close, wt=cid in working_tree))
for cid, title, kind, reason in iso_out:
    iso_rows.append(dict(id=cid, title=title, theme=theme(cid), scope=kind, status='out', reg=None,
                         note=reason, close='', wt=False))
iso_rows.sort(key=lambda r: key(r['id']))
assert len(iso_rows) == 93 and len({r['id'] for r in iso_rows}) == 93

# ---------------------------------------------------------------- plan column
# kind: code = code still to write and planned; deploy = built, awaiting deployment acceptance;
#       owner = only owner decisions or evidence left; none = no plan covers it.
PLAN_DOC = 'audit/plans/compliance-implementation-plan-2026-10-30.md'
WS = {'W5': 'w5-archive-protection', 'W6': 'w6-session-inactivity', 'W7': 'w7-release-acceptance',
      'W8': 'w8-inventory-and-register', 'W9': 'w9-identity-access-crypto', 'W10': 'w10-supplier-cloud-governance',
      'W11': 'w11-backup-continuity', 'W12': 'w12-privacy-retention-deletion', 'W13': 'w13-incident-readiness',
      'W14': 'w14-secure-development'}
EXTRA = {'W15': PLAN_DOC + '#w15-application-security-baseline',
         'W16': PLAN_DOC + '#w16-deployment-and-release-verification',
         'W17': PLAN_DOC + '#w17-hipaa-operating-procedures-and-disclosure-accounting',
         'R3–R6': 'audit/plans/w4b-remaining-scope-2026-11-02.md',
         '27034 remediation': 'audit/reviews/iso-27034-code-matrix.md#remediation-plan'}

def pkg_link(p):
    if p in WS:
        return f'<a href="audit/workstreams/{WS[p]}.md">{p}</a>'
    if p in EXTRA:
        return f'<a href="{EXTRA[p]}">{p}</a>'
    return f'<a href="{PLAN_DOC}">{p}</a>'

iso_plan = {
 'A.5.3': ('owner', 'Approve the conflicting-duties policy and the high-risk change list.'),
 'A.5.7': ('owner', 'Name the triage owner; run <code>--deployed</code> weekly and record dispositions.'),
 'A.5.9': ('owner', 'Assign an owner to each asset; sample one new, changed and retired asset.'),
 'A.5.12': ('deploy', 'Approve the classification inventory; staging acceptance.'),
 'A.5.13': ('code', 'Carry labels into exports, file metadata and remaining screens.'),
 'A.5.14': ('deploy', 'Approve destination rules, set <code>PUBLISH_APPROVALS_REQUIRED</code>, run staging tests.'),
 'A.5.15': ('owner', 'Access owner approves each deployment\'s role matrix.'),
 'A.5.16': ('owner', 'Exercise joiner/mover/leaver; set <code>ALLOWED_EMAIL_DOMAINS</code>.'),
 'A.5.17': ('owner', 'Rotate <code>JWT_SECRET</code> once in staging; give every plugin its own secret.'),
 'A.5.18': ('owner', 'Run one access review using the new last-sign-in data.'),
 'A.5.19': ('owner', 'Supplier risk assessments and review schedule.'),
 'A.5.20': ('owner', 'Execute agreements, and BAAs where PHI flows.'),
 'A.5.21': ('owner', 'Review dependency and plugin intake; verify attestations for deployed releases.'),
 'A.5.23': ('owner', 'Approve the service configuration; exit drill from a production export.'),
 'A.5.24': ('owner', 'Approve the response plan and contacts; run a tabletop.'),
 'A.5.25': ('owner', 'Severity criteria and a triage exercise. Incident-system integration is optional code.'),
 'A.5.26': ('owner', 'Exercise audited containment with an authorized incident lead.'),
 'A.5.28': ('deploy', 'Deploy the checkpoint receiver and bucket lock; retrieval exercise.'),
 'A.5.29': ('owner', 'Approve emergency operation; decide whether a read-only mode is needed.'),
 'A.5.30': ('code', 'Automate independent D1 and R2 copies once the destination is chosen; staged restore.'),
 'A.5.32': ('owner', 'Legal confirms the licence policy and notices.'),
 'A.5.33': ('deploy', 'Bind <code>AUDIT_BUCKET</code>, set bucket lock, approve retention periods.'),
 'A.5.34': ('owner', 'Approve purposes, retention and the individual-request procedure.'),
 'A.5.36': ('owner', 'Schedule periodic compliance reviews.'),
 'A.6.7': ('code', 'Integrate an approved identity/device gateway; test alternate-origin bypass.'),
 'A.6.8': ('owner', 'Name responders, configure the incident receiver, and run a report-to-resolution exercise.'),
 'A.7.7': ('owner', 'Clear-desk and workstation rules; approve the idle interval.'),
 'A.8.2': ('owner', 'List Cloudflare and GitHub admins; review privileged membership.'),
 'A.8.3': ('deploy', 'Verify private delivery and <code>CANONICAL_ORIGIN</code> in each deployment.'),
 'A.8.4': ('owner', 'Verify GitHub membership and the ruleset bypass list; confirm code-owner review on a trial pull request.'),
 'A.8.5': ('owner', 'Decide MFA policy (W9 finding 1). MFA in the Eventuai provider would be code in <code>oauth/</code>.'),
 'A.8.6': ('owner', 'Approve the budgets; run the staging load test; route the over-budget warning to an alert.'),
 'A.8.7': ('deploy', 'Choose and bind an approved scanner; exercise it in staging.'),
 'A.8.8': ('owner', 'Approve the fix windows and name the triage owner.'),
 'A.8.9': ('owner', 'Approve the baseline; run <code>--deployed</code> per release and on a schedule.'),
 'A.8.10': ('owner', 'Approve retention; run the lifecycle on staging.'),
 'A.8.11': ('code', 'Extend masking to plugin views, exports and APIs. Waits on a field-level disclosure policy.'),
 'A.8.12': ('deploy', 'Negative disclosure tests against the deployed approvals.'),
 'A.8.13': ('code', 'Scheduled D1 exports plus an R2 copy with a read-only token. Waits on the destination choice.'),
 'A.8.14': ('owner', 'Collect provider redundancy evidence; run the R6 fault scenarios on staging.'),
 'A.8.15': ('owner', 'Run the <a href="audit/runbooks/w4b-r6-acceptance.md">R6 acceptance</a> on a staging release candidate; decide operation-record retention.'),
 'A.8.16': ('deploy', 'A test incident reaches an owner and is acknowledged.'),
 'A.8.17': ('owner', 'Record provider clock-synchronisation evidence.'),
 'A.8.18': ('owner', 'Restrict utility credentials; retain the operator records and reconcile them with the provider audit log.'),
 'A.8.19': ('owner', 'Configure the protected GitHub environments; restrict production credentials to the verified release.'),
 'A.8.20': ('owner', 'Verify gateway and egress rules in the deployment.'),
 'A.8.21': ('owner', 'Provider assurance and service review.'),
 'A.8.22': ('owner', 'Pin account_id per environment and verify credential separation in Cloudflare.'),
 'A.8.24': ('owner', 'Approve the key policy; confirm platform TLS and at-rest encryption. Provision field-encryption keys per deployment and rehearse a key rotation.'),
 'A.8.25': ('owner', 'Verify branch and deployment authorization in GitHub and Cloudflare.'),
 'A.8.26': ('owner', 'Owners approve the requirements, the W15 baseline and its release targets.'),
 'A.8.27': ('owner', 'Review and approve the trust-boundary register.'),
 'A.8.28': ('owner', 'Adopt the coding standard; record reviews of sampled changes.'),
 'A.8.29': ('owner', 'Retain release-specific results and defect disposition.'),
 'A.8.30': ('owner', 'Confirm whether development is outsourced.'),
 'A.8.31': ('owner', 'Verify separate resources and credentials per environment in the deployment.'),
 'A.8.32': ('deploy', 'Staging rollback rehearsal (W7 checklist).'),
 'A.8.33': ('owner', 'Approve the test-data lifecycle.'),
 'A.8.34': ('owner', 'Authorize the audit-test scope; any test against a deployed target needs its own allowlist.'),
}
assert set(iso_plan) == set(iso_in)
for r in iso_rows:
    if r['status'] != 'out':
        c = reg[r['id']]
        pk = ([c['workGroup']] if c.get('workGroup') else []) + c['packages']
        pk += {'A.8.15': ['R3–R6'], 'A.8.16': ['W16'], 'A.8.19': ['W16'], 'A.8.26': ['W15'],
               'A.8.29': ['W16'], 'A.8.32': ['W16']}.get(r['id'], [])
        r['plan'] = iso_plan[r['id']] + (pk,)

# ---------------------------------------------------------------- ISO 27034
iso34 = [
 ('Part 2 · Organization Normative Framework', 'Framework', 'partial',
  'A revisioned control library links objectives, Annex A controls, implementation and tests. CI validates references and review dates.',
  'Owners and reviewers assigned and repository review settings verified (1 Dec 2026). Library approval by the reviewer is still needed.'),
 ('Part 3 §6.1 · Application requirements, environment and risks', 'Framework', 'partial',
  'The risk register links threats and treatments to inventory assets and release profiles. CI rejects unknown references and expired acceptances.',
  'Review deployment scope, assign risk owners and approve any residual risk.'),
 ('Part 3 §6.2 · Targeted Level of Trust', 'Framework', 'partial',
  'Draft ordinary and regulated targets specify required controls. The checker matches trusted approval to the profile and baseline digest.',
  'Approve each in-scope release target.'),
 ('Part 3 §6.3 · Application Normative Framework and ASC selection', 'Framework', 'partial',
  'Profile selections link risks to control owners, implementation and discoverable tests with a defined passing criterion.',
  'Confirm applicability and ownership for the intended deployment.'),
 ('Part 3 §6.4 · Implement and operate controls', 'Framework', 'partial',
  'A restricted audit drill compares the live profile, commit and Worker version, then verifies the W13 receiver acknowledgement.',
  'Exercise the deployed receiver and retain its receipt with the operator acknowledgement.'),
 ('Part 3 §6.5 · Verify controls and achieved trust', 'Framework', 'partial',
  'The protected release workflow verifies W15 approval, required test outcomes and scans, then uploads the digest-checked bundle and assets.',
  'Configure protected environments and verify direct deployment is restricted.'),
 ('ASC · Reject invalid or revoked admin credentials', 'Control activity', 'implemented',
  'Admin router mounts auth middleware; guard checks token type and live session or rotates refresh token.',
  'Covered by <code>test/identity-assurance.test.ts</code>.'),
 ('ASC · Restrict browser script execution', 'Control activity', 'implemented',
  'Per-request CSP nonce and response security headers (<code>src/core/security/request/response-headers.ts</code>).',
  'Covered by <code>test/csp-jwt.test.ts</code>.'),
 ('ASC · Refuse service when regulated prerequisites fail', 'Control activity', 'implemented',
  'Readiness requires audit feature, archive binding, secret length, idle timeout, canonical HTTPS origin and consistent classification; returns 503.',
  'Implemented when regulated mode is enabled. <code>test/regulated-profile.test.ts</code>.'),
 ('ASC · Prevent publication of PHI', 'Control activity', 'implemented',
  'Classification gate on single and bulk publish. Destination/shape approvals added in 551d117.',
  '<code>test/publish-regulated.test.ts</code>. Approvals need deployment acceptance.'),
 ('ASC · Detect and reconcile audit outages', 'Control activity', 'implemented',
  'Outage monitor probes audit store and journal; review records reconcile incidents.',
  'Implemented when monitoring is enabled. <code>test/audit-outages.test.ts</code>.'),
 ('ASC · Detect vulnerable changes and dependencies', 'Control activity', 'partial',
  'CodeQL; the required <code>audit</code> check applies <code>docs/compliance/dependency-policy.json</code>: severity thresholds by scope, owned exceptions that expire within 90 days.',
  'Approved fix windows and recorded dispositions.'),
 ('ASC · Keep the security baseline consistent across builds', 'Control activity', 'implemented',
  'Profile, boundary and generated-output checkers run in <code>npm test</code>.',
  'Checks consistency, not release trust.'),
]
iso34_out = [
 ('Part 5 · Protocols and ASC data structure', 'Out of scope',
  'Defines an XML structure for exchanging ASC libraries between organizations. We do not exchange control libraries.'),
 ('Part 6 · Case studies', 'Out of scope', 'Informative examples only; no requirements to implement.'),
 ('Part 7 · Assurance prediction framework', 'Out of scope',
  'Predicts trust for a new application from an existing validated one. We assess the CMS directly.'),
]

# ---------------------------------------------------------------- HIPAA
hipaa = [
 ('§164.308(a)(1)(ii)(A–B)', 'Risk analysis and management', 'supporting',
  'Asset inventory (126 assets) reconciled in CI; the W15 risk register links application threats and treatments to those assets.',
  'Enterprise ePHI risk analysis and treatment decisions with owners.'),
 ('§164.308(a)(1)(ii)(D)', 'Information system activity review', 'partial',
  'Audit viewer, signal review screen, bait-path events, outage monitoring; writers durable or classified, external effects recorded and reconciled (W4b R3–R5).',
  'Review schedule and records; W4b R6 staging acceptance.'),
 ('§164.308(a)(3)', 'Workforce security', 'implemented',
  'Roles, account disable, session revocation on removal or demotion; last sign-in tracking (551d117).',
  'Termination timing and clearance evidence.'),
 ('§164.308(a)(4)', 'Information access management', 'implemented',
  'Capability guards, live role evaluation, page ownership and edit grants.',
  'Approved job-duty access matrix.'),
 ('§164.308(a)(6)', 'Security incident procedures', 'supporting',
  'Attributable audit trail, alert delivery, technical incident exercise (W13).',
  'Approved response plan and tabletop.'),
 ('§164.308(a)(7)(ii)(A)', 'Data backup plan', 'supporting',
  'Page versions; D1 export integrity check; platform Time Travel.',
  'Independent copies of D1 and R2 media with restore evidence.'),
 ('§164.308(a)(7)(ii)(B–C)', 'Disaster recovery and emergency mode', 'supporting',
  'Regulated mode fails closed (503) when prerequisites are missing; disruption tests.',
  'Approved recovery plan, RPO/RTO and drill.'),
 ('§164.308(a)(7)(ii)(D–E)', 'Contingency testing and criticality', 'supporting',
  'One local restore drill (W11).',
  'Criticality analysis and production-like exercise.'),
 ('§164.308(a)(8)', 'Evaluation', 'supporting',
  'CI, CodeQL, security test suites and these reviews.',
  'Periodic technical and non-technical evaluation.'),
 ('§164.312(a)(1)', 'Access control', 'implemented',
  'Private media authorized before delivery (F3 closed), capability guards, record-level grants.',
  'Deployed negative tests.'),
 ('§164.312(a)(2)(i)', 'Unique user identification', 'implemented',
  'Internal user IDs and session-linked audit actors.',
  'No shared accounts in practice.'),
 ('§164.312(a)(2)(ii)', 'Emergency access procedure', 'not-evidenced',
  'W17 documents named, scoped access through an approved identity or isolated recovery path, with revocation and independent review.',
  'Approve the recovery path and rehearse scoped access, revocation and audit review.'),
 ('§164.312(a)(2)(iii)', 'Automatic logoff', 'implemented',
  'Inactivity measured from user input; keepalives and hidden tabs do not extend it; tokens and sockets stop at the deadline (F6 closed in source).',
  'Approve the idle interval; verify on the release candidate.'),
 ('§164.312(a)(2)(iv)', 'Encryption and decryption', 'partial',
  'Declared lect fields are sealed per page on every write, opened or masked on read, searchable through a blind token index, and stripped or kept as ciphertext on publish (<code>src/core/compliance/field-crypto/</code>). A scheduled sweep seals values written before a field was declared, across pages, versions, trash and published copies (<code>src/core/pages/sealed-field-sweep.ts</code>). D1/R2 encryption at rest is platform-managed.',
  'Declare fields and provision keys per deployment; confirm the sweep completes; addressable-spec decision.'),
 ('§164.312(b)', 'Audit controls', 'partial',
  'Classification fails closed, transactional audit receipts, archive with external checkpoints.',
  'W4b R6 staging acceptance; archive binding deployed.'),
 ('§164.312(c)(1–2)', 'Integrity of ePHI', 'supporting',
  'Page versions; hash chain protects audit evidence, not content.',
  'Integrity checks on transfer and restore.'),
 ('§164.312(d)', 'Person or entity authentication', 'partial',
  'OAuth, signed tokens, live session validation, IP restrictions. No host MFA.',
  'IdP MFA evidence and bypass tests.'),
 ('§164.312(e)(1–2)', 'Transmission security', 'implemented',
  'Canonical HTTPS origin, HSTS preload, authenticated plugin transport.',
  'TLS on every deployed ePHI path verified.'),
 ('§§164.502, 164.514(d)', 'Permitted uses and minimum necessary', 'partial',
  'PHI publish gate, destination/shape approvals (551d117), server-side masking on core screens.',
  'Approved purposes; masking for plugin views, exports and APIs.'),
 ('§§164.524, 164.526', 'Individual access and amendment', 'supporting',
  'Editing and version history.',
  'Request handling procedure and timelines.'),
 ('§164.528', 'Accounting of disclosures', 'supporting',
  'A private register validates confirmed publication evidence and manual disclosures, prepares an individual accounting and records response delivery.',
  'Reconcile historical coverage and validate one full request in the deployment.'),
 ('§§164.400–414', 'Breach notification', 'supporting',
  'W17 provides a discovery and assessment worksheet, role-specific notice decisions and a tabletop.',
  'Approve roles, deadlines and notice templates. Run the tabletop.'),
]
hipaa_out = [
 ('§164.308(a)(2)', 'Assigned security responsibility', 'Naming a security official is an organizational appointment; no code path.'),
 ('§164.308(a)(5)', 'Security awareness and training', 'Workforce training. Log-in monitoring, the one technical part, is covered by §164.308(a)(1)(ii)(D).'),
 ('§§164.308(b), 164.314(a)', 'Business associate agreements', 'Contracts held by legal. The supplier register tracks status under ISO A.5.20.'),
 ('§164.310(a)', 'Facility access controls', 'Physical safeguard; facilities belong to Cloudflare and the customer.'),
 ('§164.310(b–c)', 'Workstation use and security', 'Endpoint policy and physical workstation safeguards are IT-managed.'),
 ('§164.310(d)', 'Device and media controls', 'Physical device and media custody. Logical deletion is covered under ISO A.8.10.'),
 ('§164.316(a–b)', 'Policies, procedures and documentation', 'Approved policies and six-year retention are organizational records.'),
]


# HIPAA / 27034 plan: (kind, text, packages)
hipaa_plan = {
 '§164.308(a)(1)(ii)(A–B)': ('owner', 'Enterprise ePHI risk analysis. W15 covers the application risk records.', ['W8', 'W15']),
 '§164.308(a)(1)(ii)(D)': ('owner', 'Run the R6 acceptance; set a review schedule.', ['W4', 'R3–R6', 'W13']),
 '§164.308(a)(3)': ('owner', 'Exercise the account lifecycle in a deployment.', ['W9']),
 '§164.308(a)(4)': ('owner', 'Approve the job-duty access matrix.', ['W9']),
 '§164.308(a)(6)': ('owner', 'Approve the response plan; run a tabletop.', ['W13']),
 '§164.308(a)(7)(ii)(A)': ('code', 'Automate independent D1 and R2 copies once the destination is chosen.', ['W11']),
 '§164.308(a)(7)(ii)(B–C)': ('owner', 'Approve RPO/RTO; decide on an emergency read-only mode.', ['W11']),
 '§164.308(a)(7)(ii)(D–E)': ('owner', 'Staged restore from a production copy, timed against the RTO.', ['W11']),
 '§164.308(a)(8)': ('owner', 'Periodic evaluation records.', ['W7', 'W14']),
 '§164.312(a)(1)': ('deploy', 'Deployed negative tests for private delivery.', ['W2', 'W9']),
 '§164.312(a)(2)(i)': ('owner', 'Confirm no shared accounts in each deployment.', ['W9']),
 '§164.312(a)(2)(ii)': ('owner', 'Approve the recovery path and rehearse scoped access, revocation and audit review.', ['W17']),
 '§164.312(a)(2)(iii)': ('deploy', 'Approve the idle interval; verify on the release candidate.', ['W6']),
 '§164.312(a)(2)(iv)': ('deploy', 'Declare fields and provision keys in each deployment, let the sweep finish and rehearse a key rotation. The field-encryption design is not yet written into <code>docs/audit</code>.', ['W9']),
 '§164.312(b)': ('owner', 'Run the R6 acceptance; deploy the archive binding and bucket lock.', ['W4', 'R3–R6', 'W5']),
 '§164.312(c)(1–2)': ('owner', 'Integrity checks are part of the staged restore drill.', ['W11']),
 '§164.312(d)': ('owner', 'Decide MFA policy (W9 finding 1); MFA in the Eventuai provider would be code in <code>oauth/</code>.', ['W9']),
 '§164.312(e)(1–2)': ('deploy', 'Verify TLS and <code>CANONICAL_ORIGIN</code> on every deployed path.', ['W9']),
 '§§164.502, 164.514(d)': ('code', 'Masking for plugin views, exports and APIs; approve purposes and destination rules.', ['G3', 'W3', 'W12']),
 '§§164.524, 164.526': ('owner', 'Write the individual-request procedure.', ['W12']),
 '§164.528': ('deploy', 'Reconcile historical coverage and validate one full request in the deployment.', ['W17']),
 '§§164.400–414': ('owner', 'Approve roles, deadlines and notice templates. Run the tabletop.', ['W17']),
}
assert set(hipaa_plan) == {h[0] for h in hipaa}, set(hipaa_plan) ^ {h[0] for h in hipaa}
iso34_plan = {
 'Part 2': ('owner', 'Library approval by the reviewer; owners, reviewers and repository review settings done 1 Dec 2026.', ['W15']),
 'Part 3 §6.1': ('owner', 'Review deployment scope, assign risk owners and approve any residual risk.', ['W15']),
 'Part 3 §6.2': ('owner', 'Approve each in-scope release target.', ['W15']),
 'Part 3 §6.3': ('owner', 'Confirm applicability and ownership for the intended deployment.', ['W15']),
 'Part 3 §6.4': ('deploy', 'Exercise the deployed receiver and retain its receipt with the operator acknowledgement.', ['W16']),
 'Part 3 §6.5': ('deploy', 'Configure protected environments and verify direct deployment is restricted.', ['W16']),
 'Reject invalid or revoked admin credentials': ('owner', 'Release acceptance evidence.', ['W7', 'W9']),
 'Restrict browser script execution': ('owner', 'Release acceptance evidence.', ['W7']),
 'Refuse service when regulated prerequisites fail': ('owner', 'Release acceptance evidence.', ['W7']),
 'Prevent publication of PHI': ('deploy', 'Approve destination rules; staging tests.', ['W3']),
 'Detect and reconcile audit outages': ('deploy', 'Alert reaches an owner and is acknowledged.', ['W5', 'W13']),
 'Detect vulnerable changes and dependencies': ('owner', 'Approve the fix windows; record each finding\'s disposition.', ['G1', 'W14']),
 'Keep the security baseline consistent across builds': ('owner', 'Release acceptance evidence.', ['W7']),
}

# ---------------------------------------------------------------- render (code-layers.html style)
LABEL = {'implemented': 'Implemented', 'partial': 'Partial', 'supporting': 'Supporting only',
         'gap': 'Gap', 'not-evidenced': 'Not evidenced', 'not-assessed': 'Not assessed', 'out': 'Out of scope'}
COLOR = {'implemented': 'green', 'partial': 'gold', 'supporting': 'blue', 'gap': 'pink',
         'not-evidenced': 'purple', 'not-assessed': 'orange', 'out': 'dim'}
ORDER = ['implemented', 'partial', 'supporting', 'gap', 'not-evidenced', 'not-assessed', 'out']

def badge(s):
    return f'<span class="badge" style="--c: var(--{COLOR[s]})">{LABEL[s]}</span>'

def filters(statuses, table_id, themes=False):
    btns = ''.join(
        f'<button type="button" class="pill" data-status="{s}" style="--c: var(--{COLOR[s]})">'
        f'<span class="dot"></span>{LABEL[s]} <b>{statuses.count(s)}</b></button>'
        for s in ORDER if statuses.count(s))
    theme = ('<label class="ctl">Theme <select class="theme"><option value="">All</option><option>Organizational</option>'
             '<option>People</option><option>Physical</option><option>Technological</option></select></label>') if themes else ''
    return (f'<div class="filters" data-for="{table_id}">{btns}'
            f'<label class="ctl"><input type="checkbox" class="show-out" checked> Show out of scope</label>{theme}</div>')

def bar(statuses):
    return '<div class="bar">' + ''.join(
        f'<span style="flex:{statuses.count(s)}; background: var(--{COLOR[s]})" title="{LABEL[s]}: {statuses.count(s)}"></span>'
        for s in ORDER if statuses.count(s)) + '</div>'

PKIND = {'code': ('Code planned', 'cyan'), 'deploy': ('Built · deploy pending', 'green'),
         'owner': ('Owner action', 'soft'), 'none': ('Not planned', 'pink')}

def plan_cell(plan):
    kind, text, pk = plan
    label, color = PKIND[kind]
    links = ' '.join(pkg_link(x) for x in pk)
    return (f'<td class="plan"><span class="pk" style="--c: var(--{color})">{label}</span> {text}'
            + (f'<small class="pkgs">{links}</small>' if links else '') + '</td>')

def iso_table():
    rows = []
    for r in iso_rows:
        out = r['status'] == 'out'
        wt = ' <span class="wt" title="Committed after the register baseline (551d117); register not yet updated">Δ</span>' if r['wt'] else ''
        regnote = f'<small>register: {LABEL[r["reg"]].lower()}</small>' if r['reg'] and r['reg'] != r['status'] else ''
        detail = (f'<td colspan="3"><span class="why">Why out of scope</span> {r["note"]}</td>' if out
                  else f'<td>{r["note"]}</td><td>{r["close"]}</td>{plan_cell(r["plan"])}')
        rows.append(f'<tr class="{"out" if out else ""}" data-status="{r["status"]}" data-theme="{r["theme"]}">'
                    f'<td class="id">{r["id"]}{wt}</td><td class="name">{E(r["title"])}<small>{r["theme"]} · {E(r["scope"])}</small></td>'
                    f'<td>{badge(r["status"])}{regnote}</td>{detail}</tr>')
    return ('<table class="matrix"><thead><tr><th>Control</th><th>Title</th><th>Status</th>'
            '<th>What the code does today</th><th>Still needed to close</th><th>Plan</th></tr></thead><tbody>' + ''.join(rows) + '</tbody></table>')

def simple_table(items, outs, head1, plans, by_title=False):
    rows = []
    for ref, title, st, now, left in items:
        plan = plans[title if by_title and ref == 'ASC' else ref]
        rows.append(f'<tr data-status="{st}"><td class="id">{ref}</td><td class="name">{title}</td><td>{badge(st)}</td><td>{now}</td><td>{left}</td>{plan_cell(plan)}</tr>')
    for ref, title, why in outs:
        rows.append(f'<tr class="out" data-status="out"><td class="id">{ref}</td><td class="name">{title}</td><td>{badge("out")}</td>'
                    f'<td colspan="3"><span class="why">Why out of scope</span> {why}</td></tr>')
    return (f'<table class="matrix"><thead><tr><th>{head1}</th><th>Area</th><th>Status</th><th>What the code does today</th>'
            '<th>Still needed</th><th>Plan</th></tr></thead><tbody>' + ''.join(rows) + '</tbody></table>')

iso_st = [r['status'] for r in iso_rows]
i34_st = [x[2] for x in iso34] + ['out'] * len(iso34_out)
h_st = [x[2] for x in hipaa] + ['out'] * len(hipaa_out)
i34_render = [(a.split(' · ')[0], a.split(' · ')[1], s, n, l) for (a, kind, s, n, l) in iso34]
i34_out_render = [(a.split(' · ')[0], a.split(' · ')[1], why) for (a, _, why) in iso34_out]
in_iso = [r for r in iso_rows if r['status'] != 'out']
impl = sum(1 for r in in_iso if r['status'] == 'implemented')

# Agreed delivery order for the "Code planned" rows. Hand-maintained; update the State column as packages land.
ORDER_HTML = '''  <div class="section-head" id="order">
    <h2>Delivery order for “Code planned” rows</h2>
    <p>About 30 rows marked Code planned reduce to nine packages. The order follows the <a href="audit/plans/compliance-implementation-plan-2026-10-30.md">implementation plan</a>: guard environments and test tooling before running probes, load tests or remediation automation. Agreed 1 Dec 2026.</p>
  </div>
  <div class="fix" id="t-order"><table class="matrix"><thead><tr><th>Step</th><th>Package</th><th>Rows</th><th>Code to write</th><th>State</th></tr></thead><tbody>
    <tr><td class="id">1</td><td class="name">G2 + G5 · safe delivery guards<small>Environment, privileged-tool and test boundaries</small></td><td><code>A.8.31</code> <code>A.8.34</code> <code>A.8.33</code> <code>A.8.18</code>; groundwork for <code>A.8.9</code> <code>A.8.22</code> <code>A.8.27</code> <code>A.8.28</code></td><td><b>Done in source:</b> the test runtime refuses deployment configs and remote bindings and blocks outbound network, which also confines the probes (A.8.31, A.8.34). <code>npm test</code> scans fixtures for secrets and PHI (A.8.33). Deploy, remote migration and the remote schema check need an explicit target and leave an operator record (A.8.18). A configuration baseline gates deploy, with deployed drift and cross-environment separation checks (A.8.9, A.8.22). A checked trust-boundary register and a secure-coding ratchet with negative tests (A.8.27, A.8.28). <b>Left:</b> owner review and deployment evidence only.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> Owner actions remain.</td></tr>
    <tr><td class="id">2</td><td class="name">G1 · supply chain and vulnerability policy<small>One CI policy check</small></td><td><code>A.5.7</code> <code>A.5.21</code> <code>A.5.32</code> <code>A.8.8</code> <code>A.5.36</code> ASC</td><td><b>Done in source:</b> <code>tools/check-dependencies.mjs</code> applies <code>docs/compliance/dependency-policy.json</code>: severity thresholds by scope with owned, expiring exceptions (required <code>audit</code> check); licence policy and generated <code>THIRD_PARTY_NOTICES.md</code> in <code>npm test</code>; CycloneDX SBOM and build provenance in the verified release; <code>--deployed</code> audits the commit the live Worker runs. <b>Left:</b> fix windows and triage owner approved 1 Dec 2026 and a weekly deployed audit scheduled; eventuai must be redeployed with a commit tag to be audited.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> Owner actions remain.</td></tr>
    <tr><td class="id">3</td><td class="name">W4b R3–R6 · durable writer evidence<small>Longest package</small></td><td><code>A.8.15</code> §164.308(a)(1)(ii)(D) §164.312(b)</td><td><b>Done in source:</b> R3 (every D1 writer has its own evidence or a checked entry in the <a href="compliance/writer-register.json">writer register</a>), R4 (plugin hooks, queued plugin dispatch and first job signals recorded as external operations) and R5 (the <a href="audit/plans/w4b-r5-operation-contract-2026-12-01.md">operation contract</a>: destination lookups, reconciliation, operator API). <b>Left:</b> R6 on the Cloudflare staging Worker: F1–F4 passed 1 Dec 2026, F5–F9 and the rollback rehearsal remain (<a href="audit/runbooks/w4b-r6-acceptance.md">runbook</a>). Operation records are kept 365 days (owner decision); pruning code is still to write.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> R6 needs a staging release.</td></tr>
    <tr><td class="id">4</td><td class="name">G4 · approval separation and egress<small>Code-only parts</small></td><td><code>A.5.3</code> <code>A.8.20</code></td><td><b>Done in source:</b> independent approval of plugin trust grants under <code>REGULATED_MODE</code> or <code>INDEPENDENT_APPROVAL_REQUIRED</code>, with self-approval and stale proposals refused. Classification lowering stays refused for everyone (a governed declassification path is a separate decision). Plugin hosts parsed and rechecked at every call; public-only outbound network for self-hosted workerd. <b>Left:</b> A.6.7 runs without a gateway under a risk acceptance (IP allowlists on privileged roles), to be verified in deployment.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> Owner actions remain.</td></tr>
    <tr><td class="id">5</td><td class="name">G6 · time, failure and capacity tests</td><td><code>A.8.17</code> <code>A.8.14</code> <code>A.8.6</code></td><td><b>Done in source:</b> insertion-order and token-skew tests; dependency-failure tests; backlog metrics on every cron tick with proposed budgets; a guarded staging load test. <b>Left:</b> run the load test on staging against the budgets approved on 1 Dec 2026.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> Load test remains.</td></tr>
    <tr><td class="id">6</td><td class="name">G7 · workforce reporting</td><td><code>A.6.8</code></td><td><b>Done in source:</b> a report form for everyone signed in, with an immediate reference; routing to the incident receiver without report text, retry and one-time escalation; acknowledgement and closure by audit readers, each audited. <b>Left:</b> responders named 1 Dec 2026 (Colin Leung, deputy @kohanajs; alerts to security@cowise.co); a report-to-resolution exercise on staging.</td><td><span class="pk" style="--c: var(--green)">Done in source</span> Owner actions remain.</td></tr>
    <tr><td class="id">—</td><td class="name">Owner decisions taken 1 Dec 2026<small><a href="audit/decisions/2026-12-01-blocking-decisions.html">Decision record</a></small></td><td><code>A.5.30</code> <code>A.8.13</code> <code>A.8.11</code> <code>A.5.13</code> <code>A.6.7</code> §164.308(a)(7) §164.502</td><td>W11: independent copies on a dedicated on-premises NAS, daily, 30 daily plus 12 month-end. G3: replace-only masking in editors; exports and plugin APIs masked unless <code>pii:reveal</code> or an approved grant; PII/PHI labels on screens and files. G4: no gateway; per-role IP allowlists under a risk acceptance until Dec 2027. G6: W11 RPO/RTO and capacity budgets approved; emergency read-only mode required. <b>Left:</b> independent review by @kohanajs; backup automation, read-only mode and G3 masking code.</td><td><span class="pk" style="--c: var(--orange)">Decided</span> Code and review remain.</td></tr>
  </tbody></table></div>

'''

legend = ''.join(f'<span>{badge(s)} {d}</span>' for s, d in [
    ('implemented', 'the cited code path does it; deployment evidence still needed'),
    ('partial', 'implemented with a named gap'),
    ('supporting', 'a feature helps; the control is mainly a process'),
    ('not-evidenced', 'no evidence reviewed, not a finding of absence'),
    ('not-assessed', 'code may contribute; not yet assessed'),
    ('out', 'no meaningful CMS enforcement'),
]) + ''.join(f'<span><span class="pk" style="--c: var(--{PKIND[k][1]}); display:inline; margin:0">{PKIND[k][0]}</span> {d}</span>' for k, d in [
    ('code', 'code still to write, in a work package'),
    ('deploy', 'code done; needs deployment acceptance'),
    ('owner', 'only decisions or evidence left'),
    ('none', 'no plan covers it'),
]) + '<span><span class="wt">Δ</span> committed after the register baseline; register not yet updated</span>'

page = f'''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CMS Compliance Status</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Semi+Condensed:wght@300;400;500&display=swap">
<style>
/* Where the code stands against ISO 27001 Annex A, ISO 27034 and HIPAA.
   Reviewed from the repository on 2026-12-01; in-scope ISO statuses come from
   docs/compliance/control-register.json. "Implemented" means implemented in source. */
:root {{
  --ink: #0d0d10; --panel: #17171c; --page: #000;
  --text: #fff; --soft: #c9c9d1; --muted: #8f8f9b; --dim: #5d5d68; --hair: rgba(255,255,255,.1);
  --pink: #ff0062; --orange: #fda602; --cyan: #7ce7f9; --green: #7cf9bf; --purple: #a97cf9; --blue: #7c9ef9; --gold: #ffc93c;
  --font: "Barlow Semi Condensed", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: dark;
}}
* {{ box-sizing: border-box; }}
body {{ margin: 0; background: var(--page); color: var(--text); font-family: var(--font); -webkit-font-smoothing: antialiased; padding: 32px 16px 64px; }}
main {{ width: min(100%, 1180px); margin-inline: auto; }}
a {{ color: inherit; }}

header .tag {{ display: flex; align-items: center; gap: 12px; font-size: 13px; letter-spacing: .18em; text-transform: uppercase; color: var(--soft); }}
header .tag .rule {{ width: 44px; height: 2px; background: var(--cyan); }}
h1 {{ margin: 14px 0 0; font-size: clamp(34px, 5vw, 56px); font-weight: 300; line-height: 1.02; letter-spacing: -.015em; }}
header p {{ margin: 12px 0 0; max-width: 780px; font-size: 18px; font-weight: 300; line-height: 1.45; color: var(--soft); }}
header b {{ color: var(--text); font-weight: 500; }}
h2 {{ margin: 0; font-size: 26px; font-weight: 400; }}
code {{ font: 13px var(--mono); color: var(--text); }}

.section-head {{ display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin: 48px 0 14px; flex-wrap: wrap; }}
.section-head p {{ margin: 0; color: var(--muted); font-size: 15px; max-width: 640px; }}

/* ── summary ── */
.rules {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; margin-top: 28px; }}
.rule-card {{ background: var(--panel); border-radius: 16px; padding: 16px 18px; box-shadow: inset 0 0 0 1.5px var(--hair); text-decoration: none; display: block; }}
a.rule-card:hover {{ box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--cyan) 55%, transparent); }}
.rule-card .n {{ font-size: 13px; font-weight: 500; letter-spacing: .16em; text-transform: uppercase; color: var(--cyan); }}
.rule-card .big {{ margin-top: 4px; font-size: 44px; font-weight: 300; line-height: 1; font-variant-numeric: tabular-nums; }}
.rule-card .big small {{ font-size: 20px; color: var(--muted); }}
.rule-card p {{ margin: 6px 0 0; font-size: 16px; font-weight: 300; line-height: 1.45; color: var(--soft); }}
.rule-card b {{ color: var(--text); font-weight: 500; }}
.bar {{ display: flex; gap: 2px; height: 6px; margin-top: 12px; border-radius: 3px; overflow: hidden; }}
.bar span {{ display: block; min-width: 3px; }}

.callout {{ margin-top: 12px; background: var(--panel); border-radius: 16px; padding: 16px 18px; box-shadow: inset 0 0 0 1.5px var(--hair); border-left: 4px solid var(--gold); }}
.callout p {{ margin: 0; font-size: 16px; font-weight: 300; line-height: 1.5; color: var(--soft); max-width: 960px; }}
.callout p + p {{ margin-top: 8px; }}
.callout b {{ color: var(--text); font-weight: 500; }}

.badge {{ display: inline-block; font-size: 12px; font-weight: 500; letter-spacing: .06em; padding: 1px 8px; border-radius: 999px; color: var(--c); box-shadow: inset 0 0 0 1.2px currentColor; white-space: nowrap; }}
.wt {{ display: inline-block; font: 500 11px var(--mono); color: var(--cyan); padding: 0 5px; border-radius: 6px; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cyan) 50%, transparent); cursor: help; vertical-align: 1px; }}
.legend {{ display: flex; flex-wrap: wrap; gap: 10px 18px; margin-top: 14px; font-size: 14px; color: var(--muted); }}
.legend span {{ display: inline-flex; align-items: center; gap: 8px; }}

/* ── filters ── */
.filters {{ display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 10px; }}
.pill {{ font: 13px var(--font); color: var(--soft); background: rgba(255,255,255,.05); border: 0; border-radius: 999px; padding: 4px 11px; box-shadow: inset 0 0 0 1px var(--hair); cursor: pointer; display: inline-flex; align-items: center; gap: 7px; }}
.pill b {{ color: var(--text); font-weight: 500; font-variant-numeric: tabular-nums; }}
.pill .dot {{ width: 8px; height: 8px; border-radius: 50%; background: var(--c); }}
.pill[aria-pressed="true"] {{ box-shadow: inset 0 0 0 1.5px var(--c); color: var(--text); }}
.ctl {{ margin-left: 10px; font-size: 14px; color: var(--muted); display: inline-flex; align-items: center; gap: 6px; }}
.ctl select {{ font: 13px var(--font); background: var(--panel); color: var(--text); border: 0; border-radius: 8px; padding: 3px 8px; box-shadow: inset 0 0 0 1px var(--hair); }}

/* ── matrices ── */
.fix {{ background: var(--panel); border-radius: 16px; padding: 6px 20px 10px; box-shadow: inset 0 0 0 1.5px var(--hair); }}
.matrix {{ width: 100%; border-collapse: collapse; font-size: 14.5px; }}
.matrix th, .matrix td {{ padding: 9px 10px; text-align: left; vertical-align: top; border-top: 1px solid var(--hair); }}
.matrix thead th {{ font-size: 12px; font-weight: 500; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); border-top: 0; }}
.matrix td {{ font-weight: 300; color: var(--soft); line-height: 1.45; }}
.matrix td code {{ overflow-wrap: anywhere; }}
.matrix td b {{ color: var(--text); font-weight: 500; }}
.matrix td small {{ display: block; margin-top: 3px; font-size: 13px; color: var(--muted); }}
.matrix .id {{ font: 13px var(--mono); color: var(--cyan); overflow-wrap: normal; word-break: keep-all; }}
.matrix .name {{ color: var(--text); font-weight: 400; min-width: 170px; }}
.matrix th:nth-child(4), .matrix td:nth-child(4) {{ width: 28%; }}
.matrix th:nth-child(5), .matrix td:nth-child(5) {{ width: 18%; }}
.matrix th:nth-child(6), .matrix td:nth-child(6) {{ width: 22%; }}
.pk {{ display: block; margin-bottom: 3px; font-size: 12px; font-weight: 500; letter-spacing: .1em; text-transform: uppercase; color: var(--c); }}
.matrix .pkgs a {{ font: 12px var(--mono); color: var(--muted); margin-right: 6px; }}
.matrix .pkgs a:hover {{ color: var(--text); }}
.matrix tr.out td {{ color: var(--dim); background: rgba(255,255,255,.015); }}
.matrix tr.out .id, .matrix tr.out .name {{ color: var(--dim); text-decoration: line-through; text-decoration-color: rgba(255,255,255,.18); }}
.matrix tr.out .name small {{ color: var(--dim); }}
.matrix tr.out td[colspan] {{ color: var(--muted); }}
.matrix tr.out .why {{ color: var(--dim); }}
.matrix tr.out code {{ color: var(--muted); }}
.why {{ display: inline-block; margin-right: 6px; font-size: 12px; font-weight: 500; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); }}
.hidden {{ display: none; }}

.note {{ margin: 12px 0 0; font-size: 14px; color: var(--muted); line-height: 1.5; max-width: 880px; }}
footer {{ margin-top: 44px; font-size: 14px; color: var(--dim); line-height: 1.55; max-width: 880px; }}
footer code {{ color: var(--muted); }}
footer a {{ color: var(--muted); }}

@media (max-width: 820px) {{
  .matrix thead {{ display: none; }}
  .matrix, .matrix tbody, .matrix tr, .matrix td {{ display: block; width: auto !important; }}
  .matrix td {{ border: 0; padding: 2px 0; }}
  .matrix tr {{ border-top: 1px solid var(--hair); padding: 10px 0; }}
  .ctl {{ margin-left: 0; }}
}}
@media print {{
  body {{ background: #fff; color: #000; }}
  .filters {{ display: none; }}
}}
</style>
</head>
<body>
<main>
  <header>
    <div class="tag"><span class="rule"></span>0xCMS · Compliance status</div>
    <h1>What the code implements today</h1>
    <p>The <b>93 ISO/IEC 27001:2022 Annex A controls</b>, the <b>ISO/IEC 27034</b> application-security process and the <b>HIPAA</b> requirement areas we track, each with its current status in source. <b>Grey rows are outside the CMS implementation scope</b>, and each one says why.</p>
  </header>

  <div class="rules">
    <a class="rule-card" href="#iso27001"><div class="n">ISO 27001 Annex A</div><div class="big">{len(in_iso)}<small> / 93 in scope</small></div><p><b>{impl}</b> implemented in source · <b>0</b> effective</p>{bar(iso_st)}</a>
    <a class="rule-card" href="#iso27034"><div class="n">ISO 27034</div><div class="big">{len(iso34)}<small> / {len(iso34)+len(iso34_out)} in scope</small></div><p><b>{i34_st.count('implemented')}</b> implemented · process rows and code controls</p>{bar(i34_st)}</a>
    <a class="rule-card" href="#hipaa"><div class="n">HIPAA</div><div class="big">{len(hipaa)}<small> / {len(hipaa)+len(hipaa_out)} in scope</small></div><p><b>{h_st.count('implemented')}</b> implemented · Security and Privacy Rule areas</p>{bar(h_st)}</a>
  </div>

  <div class="callout">
    <p><b>Owner decisions</b> taken on 1 December 2026 are recorded in <a href="audit/decisions/">docs/audit/decisions/</a>, one record per checklist section.</p>
    <p><b>Implemented means implemented in source.</b> No control is effective yet. All 59 in-scope ISO controls have an owner and an independent reviewer (assigned 1 Dec 2026) but still need verified deployment evidence in the <a href="compliance/control-register.json">control register</a>.</p>
    <p><b>Out of scope is not an SoA exclusion.</b> It means this repository cannot implement the control. Each grey control still needs an applicability decision from its organizational owner. Titles are paraphrased; confirm them against the licensed standards.</p>
  </div>

  <div class="legend">{legend}</div>
  <p><a href="owner-action-checklist.html">Owner action checklist</a> · Decisions, approvals and evidence grouped by task.</p>

{ORDER_HTML}  <div class="section-head" id="iso27001">
    <h2>ISO/IEC 27001:2022 Annex A · 93 controls</h2>
    <p>59 in the repository plan: 27 originally assessed, 13 repo-led, 19 hybrid. The other 34 are 17 documentation or process controls and 17 external controls (<a href="audit/reviews/iso-27001-remaining-controls-evaluation-2026-10-30.md">feasibility evaluation</a>).</p>
  </div>
  {filters(iso_st, 't-iso', themes=True)}
  <div class="fix" id="t-iso">{iso_table()}</div>

  <div class="section-head" id="iso27034">
    <h2>ISO/IEC 27034 · application security</h2>
    <p>Process rows map to 27034-2 and 27034-3 §§6.1–6.5; the rest are application security controls in the code. Refreshed from the <a href="audit/reviews/iso-27034-code-matrix.md">4 November matrix</a>. W15 adds a versioned baseline and W16 a verified release workflow and release drill; what remains is owner approval and deployment configuration.</p>
  </div>
  {filters(i34_st, 't-34')}
  <div class="fix" id="t-34">{simple_table(i34_render, i34_out_render, 'Reference', iso34_plan, by_title=True)}</div>

  <div class="section-head" id="hipaa">
    <h2>HIPAA · Security and Privacy Rule</h2>
    <p>Refreshed from the <a href="audit/reviews/hipaa-control-matrix-2026-10-30.md">30 October matrix</a>. F2, F3 and F6 are closed in source; F1 publication approvals landed in 551d117; F4 is partly open. W17 adds operating procedures and a private disclosure register. Applicability depends on the covered-entity or business-associate role.</p>
  </div>
  {filters(h_st, 't-hipaa')}
  <div class="fix" id="t-hipaa">{simple_table(hipaa, hipaa_out, 'Citation', hipaa_plan)}</div>

  <footer>
    Reviewed on 1 Dec 2026 at <code>94ed442</code>. In-scope ISO statuses come from <a href="compliance/control-register.json"><code>compliance/control-register.json</code></a> (baseline <code>b123ea7</code>); rows marked Δ reflect code committed after that baseline (551d117), and A.8.7 is shown as partial where the register still says gap. Also drawn from the <a href="audit/reviews/iso-27001-implementation-scope-2026-11-30.md">30 November scope review</a>, the <a href="audit/reviews/iso-27001-coverage-review-2026-11-03.md">3 November coverage review</a>, the <a href="audit/plans/compliance-implementation-plan-2026-10-30.md">implementation plan</a> and the W5–W14 workstream records under <code>docs/audit/workstreams/</code>.
  </footer>
</main>
<script>
document.querySelectorAll('.filters').forEach(bar => {{
  const table = document.getElementById(bar.dataset.for);
  let status = '';
  const apply = () => {{
    const showOut = bar.querySelector('.show-out').checked;
    const theme = bar.querySelector('.theme')?.value || '';
    table.querySelectorAll('tbody tr').forEach(tr => {{
      const s = tr.dataset.status;
      tr.classList.toggle('hidden', (status && s !== status) || (!showOut && s === 'out') || (theme && tr.dataset.theme !== theme));
    }});
    bar.querySelectorAll('.pill').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.status === status)));
  }};
  bar.addEventListener('click', e => {{
    const b = e.target.closest('.pill');
    if (!b) return;
    status = status === b.dataset.status ? '' : b.dataset.status;
    apply();
  }});
  bar.addEventListener('change', apply);
  apply();
}});
</script>
</body>
</html>
'''
open(OUT, 'w').write(page)
print('ok', len(in_iso), impl, {s: iso_st.count(s) for s in ORDER})
