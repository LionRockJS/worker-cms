# A.5.13 classification labels

The [label decision](../../decisions/2026-12-01-blocking-decisions.html) covers admin screens and exports. The [control register](../../../compliance/control-register.json) tracks independent verification.

## Handling

PII identifies personal information. Restrict it to authorized recipients and approved storage. PHI identifies protected health information. Use only the approved regulated workflow for PHI. If a label is missing or appears too low, stop the transfer and ask the data owner to review the source classification. Keep labels when moving or renaming files. A label does not authorize disclosure. Treat mixed content according to its highest class.

## Source checks

The Worker uses the strongest classified read across audit flushes. A page can inherit a label from a linked taxonomy. Reads used to build a screen or prepare the next export part may conservatively raise the label. Account details and the access review have a PII minimum. A settings bundle marked `none` has no detected class and still requires review before sharing. Imported labels cannot change the destination policy.

| Surface | Expected result | Regression coverage |
|---|---|---|
| Admin shell and Files | Visible PII or PHI banner above the client view and individual labels on classified file rows | `test/access-log.test.ts`, `test/media-regulated.test.ts` |
| Settings transfer | Classified part has a prefixed filename and a top-level `classification` value. Numbered parts remain importable within the existing byte limit | `test/config-transfer.test.ts` |
| Access review | Prefixed filename and a final `classification` column on every account row | `test/access-log.test.ts` |
| Media and private plugin files | Classified downloads have a prefixed suggested filename and unchanged bytes. New classified uploads store `cmsClassification` in R2 custom metadata | `test/media-regulated.test.ts`, `test/cms-files.test.ts` |

Classified responses on these paths carry `X-CMS-Classification`. Labels depend on the read inventory and source policy. Old objects have no metadata backfill. Direct bucket access and independently generated plugin exports require separate checks. Binary files rely on their filename after download.

## External test on eventuai.local

On 19 December 2026 UTC, Codex ran the patched build twice on the host in disposable Docker containers with networking disabled, loopback HTTP, fresh migrations, a temporary signing key and synthetic fixtures. No live volumes, sign-in credentials or records were used. The checks inspected HTTP responses and rendered HTML source. Browser rendering, saved files on a client device and the live reverse proxy still require acceptance.

| Identifier | Value |
|---|---|
| Test start times | 18:24:33 and 18:26:07 UTC |
| Base revision | `09c2301` plus workspace changes |
| Runtime image ID | `sha256:dcb1f709ebf9e6531ea4bc8c2f56a5e73f4245e18da86032ee2d266d0baef84b` |
| Worker SHA-256 | `689a7ad05ab3508fc5e79f9efde8ede8d17223a158f745fb91454a310d930e02` |
| Files section SHA-256 | `0444168291784a19223e560b363c75a4ae92d741df4e2336ed211221986a20cf` |

| Check | Observed |
|---|---|
| Profile and Users with a synthetic admin lacking a legacy OAuth ID | Both returned 200 with PII response headers and banner markup |
| Access review | 200, PII header, PII filename prefix and classification column containing PII |
| Taxonomy and tag transfer | 200, PHI header, filename and JSON field. Two numbered parts contained 70 distinct synthetic tags |
| Files after PHI text and PII image uploads | 200, PHI banner and both classifications in the view data |
| Authenticated PHI text download | 200, PHI header and attachment filename, unchanged sample text. Anonymous request returned 404 |
| PII image | 200, PII header and inline filename prefix |

## Live deployment acceptance pending

On 19 December 2026 UTC, the eventuai.local login page reported base revision `09c2301`. The authenticated profile showed no PII banner, Users returned HTTP 500, Files showed an empty bucket and the transfer screen loaded. The running revision could not be tied to the uncommitted changes. No live export or classified download was verified. The server logged a null `indexOf` error. The patch handles a missing legacy OAuth ID on the Users and CSV routes. Confirm the original failure is resolved after rollout.

1. Record the deployed revision or artifact digest, environment, date and tester. Confirm the Users route works and use synthetic accounts and media.
2. Check Profile and Users for PII. Open a mixed PII and PHI page and verify PHI wins. Compare a page with no classified reads.
3. Save an access review and a classified multipart settings export. Check the response header, saved names, CSV column and JSON field after reopening each file.
4. Upload approved synthetic fixtures to classified prefixes. Check Files, R2 metadata, download headers, saved names and unchanged bytes. Verify anonymous PHI access is denied. Repeat for enabled plugin file integrations.
5. Keep redacted results and any exceptions in the restricted evidence store. Link the evidence reference and obtain independent review before changing effectiveness.
