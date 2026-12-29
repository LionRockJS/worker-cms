# Worker CMS migration to version 1, draft revision 1

The target is the English [protocol suite](https://github.com/LionRockJS/worker-cms-protocol/tree/main/en) in the sibling checkout at `../cms-protocol/en`. Its `plugin-api.md` describes legacy behavior. The four older guides in this repository still supply test vectors and rendered references. The English slug, window, initialization and merge rules, appendix examples, and selected plugin sections have been updated locally. Translations still describe the previous behavior.

This is a partial migration. The draft identifier in discovery names the revision being implemented. It does not certify conformance. Do not enable a plugin on the strength of that identifier alone.

## Comparison and implementation

| Area | Older Worker behavior | Changes in this workspace | Outstanding checks |
| --- | --- | --- | --- |
| Core §§4–6 | Rejected malformed slugs, ignored unreadable dates, seeded blank rows and merged by index | Bounded slug allocation, strict dates and offsets, empty repeatables, stable IDs in page saves, identity-aware merging and numeric weight order | C10, C14–C18, legacy item migration, replace-on-restore, access and parent cycles |
| Features §§2, 7, 10 | Rounded quantities and prices, accepted unkeyed charges, ignored grant note changes | Integer validation, required charge receipts, verified payer and grant conflict checks | F09–F11, F16–F23, refunds, shared-wallet authority, registration-scoped grant lifetime, audit fingerprints and disabled profiles |
| Publish §§5–12 | Invalid windows could be live and deleting children skipped withdrawal | Single and bulk publication reject invalid windows. All plugin deletion modes attempt removal and report pending failures | P01–P31 across D1, R2 and external targets, durable removal, per-page revisions, restricted tags, submission cleanup and reader enforcement |
| Plugin §§5–9, 13, 16 | Implicit trust, absent control negotiation, legacy parent names, no conditional writes | Explicit trust, required controls, safer HTML, personal-data grant checks, parent aliases, strict list filters, strong page validators and POST deletion aliases | H17, H50–H59 under concurrent writes and outages, cursor binding, hooks, live editing, pageName and per-class masking |
| Security §§2–8 | No dedicated local protocol. The host and SDK exchanged a secret header | Security discovery, registration checks and SDK checks before dependent calls. Only sandboxed-ui is offered | H04–H13 and H27–H30, signed transport in both directions, replay storage, session revocation, user permission checks, service grants and action-bound confirmation |
| Conformance §§3–8 | Local appendix tests covered selected examples | Additional Worker tests for C01, C08, C09, C11–C13, C16, C19, H02, H30, H50–H53, H61, F12, F14, F16 and F17. SDK tests include H03 | Run isolated role and cross-implementation checks. A simulated peer does not demonstrate interoperability |

## Rollout order

1. Inventory every registration for explicit trust and required controls. Form now requests trusted UI. The host still requires separate operator approval. Upgrade Events, Wedding Planner and the credits decorator before enforcing mandatory charge IDs. For a retried business operation, persist and pass one stable chargeId. The generated default covers a single invocation.
2. Release the host before distributing the SDK that sends parent_id and POST requests to the new deletion routes. Legacy page_id and parent_page_id inputs remain accepted during migration. Existing plugin packages pinned to published SDK versions need a separate release and dependency update.
3. Validate the same GET and PATCH variant with getVersioned and patchVersioned. Reconcile a 412 against a fresh read. The D1 mutation guards the captured draft and links. Live status comes from a separate store and can change between comparison and commit. A competing transaction can still surface as a service failure. Verify these races before relying on H51–H52.
4. Complete the coordinated authentication cutover across the host, SDK, direct file clients, tenant callbacks, hooks, admin proxies and both publish targets. Use the §4.7 vectors and shared replay storage for every receiver. Migrate unattended jobs to explicit grants and check signed-in users at commit. Never treat the existing credential header as signed proof.
5. Add an atomic withdrawal queue with target acknowledgments and restart tests. Today pending signals an unconfirmed attempt. Do not repeat deletion to recover delivery. Require ordered revisions and stale-write rejection on each target before claiming reliable withdrawal.
6. Complete the remaining role checks above, including refund receipts and approval of automatic publishing. Keep optional replication unadvertised until the independent peer tests pass. Record build, configuration, store forms, capabilities and failures per Conformance §8.

## Verification

Run `npm run type-check` and `npm test -- --maxWorkers=4` in the host. Run `npm run typecheck` and `npm test` in each changed sibling project. The host tests use isolated synthetic data. No live registrations or published stores are required.

The local migration run passed 125 Node checks and 4,737 Worker tests in 160 files, plus the host type check. The sibling type checks and tests passed for the shared SDK (95), credit decorator (7), Events (499), Wedding Planner (33) and Form (27). This evidence covers local tests only. No production deployment, independent peer run or full draft conformance claim is included.
