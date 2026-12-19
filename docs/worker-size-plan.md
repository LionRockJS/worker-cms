# Worker size report and refactor plan

Run `npm run size` to build the current `cms.features.json` profile through a local Wrangler dry run with `wrangler.example.toml`. This regenerates normal build outputs, including the tracked build revision. It does not deploy. CI prints the same report after the tests. There is no size gate.

The report shows the minified entry file, its gzip size, and all files under `dist/views` separately. Source maps are excluded. The input groups use esbuild's `bytesInOutput` so their sum excludes bundle overhead. Gzip sizes are measured for the whole Worker because compression savings overlap between modules.

## First pass

Measured against `0bee7c6` with Wrangler 4.172.1 and Node 22.13.1. All features other than the collaboration switch stayed enabled. Each column is in bytes.

| Profile | Worker before | Worker after | Gzip before | Gzip after | Views before | Views after |
|---|---:|---:|---:|---:|---:|---:|
| Collaboration on | 1,151,721 | 1,145,683 | 354,114 | 353,198 | 1,479,899 | 1,486,770 |
| Collaboration off | 1,052,545 | 1,046,507 | 323,939 | 322,958 | 1,364,880 | 1,371,751 |

The refactor saved 6,038 Worker bytes in each profile. The separate 99,176-byte difference between profiles comes from the existing collaboration switch. The smaller build is 2,069 bytes below 1 MiB and needs another 46,508 bytes of savings to get below 1,000,000 bytes.

1. **Reporting.** `tools/worker-size-baseline.json` records the reference commit, SHA-256 of the lockfile, and totals keyed by sorted enabled feature IDs. Deltas appear only for matching profiles and lockfiles. When renewing the baseline, measure the reference revision with the same Node version and config, then update the commit, lock digest and all matching totals together.
2. **Plugin approvals.** Eight POST routes now share request parsing, mutation dispatch and response handling. Each route still declares its action. Bulk requests skip form reads, and page-type requests retain the access field.
3. **Page evidence.** Create, update and duplicate share matching column lists in `page-evidence-columns.ts`. Create keeps its own link projection because new links lack IDs. Authorization, transactions and audit recording remain operation-specific.
4. **Sub-accounts.** The verified manager panel uses a feature-owned Liquid section and PIN field snippet. Only the display model crosses into the view. PIN verification, recovery codes and mutation checks stay in their original handlers. This moves markup into two separately fetched, cacheable assets. Combined uncompressed Worker and view bytes rose by 833.

## Next review

Focus on actual duplication in plugins (230,637 minified bytes) and core compliance (105,905 bytes). Compare repeated validation and snapshot preparation before sharing helpers. Require matching denial, rollback and audit behavior in tests. Measure both profiles after each change. Moving more markup can reduce the Worker while increasing total transfer, so check asset requests and bytes as well.
