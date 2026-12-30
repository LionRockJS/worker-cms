# Retained sensitivity and historical content

The host retains the highest observed classification until it is declassified. Removing an active policy row, a tag association or a record does not erase its protection; only a declassification lowers it (see below). This is containment for COV-10, not an approval to enable regulated writes or a general declassification workflow.

## Classes

From loosest to strictest. A page under several classes gets only the strictest, so each class is at least as strict as the one before it. The rules live in one table, `CLASS_RULES` in [`model.ts`](../../../src/core/compliance/classification/model.ts).

| Class | For | Level | Read audit | Publication and public files | Live sync |
|---|---|---|---|---|---|
| `pii` | Personal data: names, contact details | 10 | Recorded | Allowed. Declared fields are removed or encrypted | Yes |
| `confidential` | Business content not for the public: contracts, prices, drafts | 20 | Recorded | Refused | Yes |
| `spi` | Sensitive personal data: identity documents, religion, bank accounts | 30 | Must be stored first, or the read is refused | Refused | No |
| `phi` | Health data | 40 | Must be stored first, or the read is refused | Refused | No |

An administrator who marks a page type `confidential` therefore stops its publication. Pages already published stay public until they are unpublished.

## Implementation

- `data_class_floors` retains each container's highest assigned level. Policy resolution validates both active rows and floors, deduplicates container keys and takes the higher level. A narrower media prefix cannot lower a broader retained boundary.
- `page_sensitivity_floors` retains the highest derived level by UUID, without a foreign key that would erase it on deletion. Core SQL triggers capture page types, tag associations, classification assignments and UUID changes in the statement that changes the source. Feature-owned trash triggers do the same for trash-only content. Core never depends on optional trash tables.
- Retyping a protected page into a lower-class type, or moving a classified tag into a lower-class taxonomy, is refused by SQL triggers. Taxonomy renames retain classification under the new slug. Policy removal/reduction is refused by the admin API; stale/lower direct policy writes still cannot override the retained floor.
- The classification screen shows retained policy-only entries and effective classes. Their reads use the existing classification-policy audit boundary and preserve any stricter policy on the floor metadata itself.
- Declassification (`POST /admin/audit/classes/declassify`, or lowering a class in the edit form) needs `classes:declassify` and a reason of up to 500 characters; the person doing it is recorded as its reviewer, and may be the only reviewer. One D1 batch lowers or removes the policy row and the container floor, recomputes every draft and trash page currently under a page type or taxonomy from the classified sources it still has, and commits a `data_class.declassify` event carrying the previous and new class, the reason, the reviewer and the number of pages under the container. A page level that came from a copy or ingestion pin is lowered with it. A page type cannot go below the class its declared sensitive fields require. Pages that left the container earlier keep their level, and published or CDN copies are not touched.
- Read preparation applies UUID floors to draft/trash rows, page versions, live/published UUIDs and deferred metadata with known UUID provenance. Counts and zero-result probes over types containing floored records also retain that protection. Lookups are grouped by source, preserving bounded bulk round trips.
- Publication and live-sync gates consume the floor. A public container declaration cannot override a retained private UUID. Include these exceptions in the actual deployment data inventory; a public type name alone is not evidence that every historic record is public.
- Inline clones copy the source floor in the same D1 batch as the new page/version. Manual published pulls pin the actual audited source class in the copy batch. Ingestion pins observed published-source UUIDs before materializing them, including classifications from a different published tag catalogue. Same-UUID trash/restore and purge retain the existing floor.

Floor metadata contains identities and levels, not document bodies. It remains private operational data. New read evidence uses existing bounded manifests and actor attribution. Mutation receipts and audit/business atomicity remain W4b; classification preservation does not replace them.

## Upgrade to four classes

Until December 2026 there were two classes, stored as levels 1 (PII) and 2 (PHI). `0027_data_class_levels.sql` converts them to 10 and 40, and `0028_enable_trash_data_class_levels.sql` does the trash half.

1. Apply the migrations, then deploy straight away. Until the new code runs, the old code reads the new levels as invalid: with any container classified, it refuses classified reads, publication and public media. Without one, nothing changes.
2. A site that turned the trash feature off but still has the trash tables does not receive `0028`. Apply `migrations/feature-enables/0028_enable_trash_data_class_levels.sql` by hand, or classification refuses to resolve.
3. Do not roll the code back past this change without converting the levels back: the old code refuses, it does not fall open.
4. Update plugins last. A host without `spi` refuses a manifest that declares it.

## Existing deployment upgrade

Fresh installations receive the schema from the rebuilt baseline. Rebuilding `0001_initial_schema.sql` does **not** upgrade a database that already applied that migration. The reviewed upgrade files were removed from the tree on 22 November 2026 ([Schema changes](../../../README.md#schema-changes)). For a database created before this change, retrieve them from revision `acc57d7` and apply them by hand:

1. Back up and rehearse against a representative staging copy. Inventory known historic retyping, policy deletion, tag removal, copies and published recipients. Preserve evidence before making changes.
2. Contain affected reads, writes, publication and direct public storage/consumer routes throughout the change. Do not split traffic between old workers that ignore floors and new workers that use them.
3. Apply the core upgrade (`git show acc57d7:migrations/manual/2026-10-31_sensitivity_core.sql`) using the deployment's reviewed D1 SQL execution procedure. It creates the core tables, views and triggers, then backfills current observable policy/type/tag sensitivity.
4. On deployments with trash tables, apply the trash upgrade (`git show acc57d7:migrations/manual/2026-10-31_sensitivity_trash.sql`) **after core**. Do not run the trash file against a lean schema without those tables. When enabling trash later, use the normal feature-enable migration generated from the updated fragment.
5. Deploy the matching code before releasing containment. Verify storage/schema failure refusal, active/retained policy resolution, PHI read withholding, history, clone/copy floors, private media and public publication refusal. Verify both core-only and installed-trash behavior as applicable.
6. Update regulated inventory to include retained container keys, including old/new names after taxonomy renames. Verify declared classes against the effective policy. A profile with incomplete or conflicting declarations must stay unavailable; do not automatically turn it off to repair admission.

The upgrade is idempotent, including backfill. Tests execute the actual manual files twice against a simulated pre-upgrade core/trash database and verify retained classifications. This is local migration evidence; no live database was upgraded by this work.

## Historic uncertainty and operating evidence

Backfill establishes floors from classifications and associations **still observable at upgrade**. It cannot reconstruct a policy, source type or association erased before installation, or infer sensitivity from unlabelled bodies. Review backups, previous evidence and recipient inventories. Quarantine unknown history/copies, restore reviewed source classification or apply an approved additive floor backfill from verified UUIDs before accepting regulated use. Never reset/lower existing floors to perform that backfill. Without operator containment, legacy content lacking any remaining classification evidence can still follow its current unclassified container policy; the migration cannot identify those cases automatically. Do not release containment on that assumption.

Read preparation protects observed/source-identified records. Dashboard draft, advanced-search, contributor page-list, quota, clone-estimate and trash counts now capture sensitivity in the same SQL statement as their total, including zero-result probes and grouped trash summaries. Published-dashboard projections, manual pulls and ingestion retain the source type and taxonomy set in the same query as their rows. Copy producers persist that source evidence and propagate the resulting floor. This protects the listed source-change races; it does not claim one transaction spanning source storage, audit, every producer and the response.

Existing public R2/CDN objects and direct published-DB consumers do not acquire protection merely because the CMS retains a floor. Contain/remove or reconcile those copies through their owners. Live-source provenance checks and PHI publication denial remain in force; do not republish PHI to repair metadata.

Floor storage is mandatory for the new code. Classification admission checks the presence of required core tables/views/capture triggers, and trash capture objects whenever trash tables exist. Missing objects or invalid policy/floor values withhold affected reads/publication; the regulated profile also refuses global admission. These are presence checks, not proof against a privileged attacker replacing trigger definitions or deleting metadata. Protect the objects from unreviewed privileged changes and include them in backups, restore drills and access review. Production trigger behavior, migration duration/load, actual copy cleanup and effective inventory still need verification.

There is no automatic rollback that drops floors or removes the new safeguards. Keep containment if rolling code back; older code can ignore retained floors. Clearing floor rows is a governed data/policy transition that needs complete copy/history evidence, authorization, durable audit and approved retention handling. The privileged fixture resets in tests are not a supported production procedure. Retention and controlled floor retirement remain owner/W4b/W5 work; no universal retention period is asserted.
