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

On 19 December 2026 UTC, Codex ran the patched build twice on the host in disposable Docker containers with networking disabled, loopback HTTP, fresh migrations, a temporary signing key and synthetic fixtures. No live volumes, sign-in credentials or records were used. The checks inspected HTTP responses and rendered HTML source. The live browser checks below cover the rendered screens, saved files and reverse proxy.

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

## Live browser acceptance on eventuai.local

Codex tested the signed-in CMS through Chrome over HTTPS on 19 December 2026 UTC. The pre-deployment Profile had no label and Users returned HTTP 500. The first rollout fixed Users, but Chrome removed the banner when the client replaced the bootstrap document. The corrected renderer carries the server-provided node into the final layout. The regression test in `tools/test-section-engines.mjs` checks PII, PHI and absence of a label. All four tests in that file passed.

The final deployment started at 18:44 UTC. On 20 December UTC the running Docker image and both asset hashes still matched. The image was assembled from the tested artifacts on base `09c2301`, with the renderer fix layered on top. The classification source was subsequently committed in `403cfe7`. The login revision alone cannot identify the deployed patch.

| Deployment identifier | Value |
|---|---|
| Compose image | `local/worker-cms:a513-689a7ad05ab3-r2` |
| Image ID | `sha256:d90db34d7f05f5d0e0c2c022fba21e753e18f7de06a6b7cf59b0db71026e2c93` |
| Worker SHA-256 | `689a7ad05ab3508fc5e79f9efde8ede8d17223a158f745fb91454a310d930e02` |
| Client renderer SHA-256 | `53c042218349af616ce2a47067bfca1bdf2ded5c1f48e25484d3a005870e8929` |

| Browser check | Result |
|---|---|
| Profile and Users | PII remained visible after client rendering. The Users screen and its CSV download opened successfully. |
| Settings transfer | The initial selection screen showed no label. The classified import result showed PHI. |
| Access review | Chrome saved `PII-access-review-2026-12-19.csv`. Both rows contained PII in the classification column. The CSV was checked on the first rollout. The second rollout changed only the renderer. |
| Tags only | Chrome saved `PHI-cms-settings-2026-12-19-part-001.json` and `-002.json`. Both reopened with top-level PHI. Parts held 64 and 1 records. The 65 names, slugs and taxonomy references matched the synthetic input exactly. |
| Files | PHI banner on the mixed list with separate PHI and PII row labels. The PHI link used authenticated media delivery. |
| Saved attachments | Both filenames began with the expected class. Reopened files matched the 35-byte PHI and 29-byte PII synthetic originals byte for byte. |
| Anonymous requests over HTTPS | PHI returned 404. PII returned 200 with the PII filename and classification header, consistent with the public PII media policy. |
| Audit evidence | Classified export, file listing and file read events were present for the synthetic keys. Read counts include export lookahead. |

The approved synthetic fixtures remain on the local instance for review. The taxonomy and page type use `a513-synthetic-689a7ad`. No page was saved. The taxonomy has 65 tags. Pages that load these tag options can display PHI even with no page records. Both text files were classified by exact key after upload, so this exercise verified the read policy for existing files. New-upload R2 metadata is covered by the automated media tests. The saved access-review CSV contains account details and must stay out of the repository.

## Independent review

The host browser checks passed. The only approved plugin file prefix belonged to `enterprise-form` and had no matching plugin or media classification. Classified plugin delivery has automated coverage only. Separately generated plugin exports, direct bucket access and backfilling old object metadata remain outside this browser result. The owner and independent reviewer should confirm applicability and handling of these paths, review the evidence above and record the decision before marking the control effective.
