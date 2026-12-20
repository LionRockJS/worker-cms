# Purchase-order routing remediation on 20 December 2026 UTC

Enterprise Form commit `9d1f585` contains the routing fix and regression tests. Verification used the eventuai.local deployment with earlier identity and masking changes also present.

Enterprise Form now blocks submission when an applicable required purchasing review lacks a department head or executive signer. An explicit fallback must resolve when needed. Optional further levels may still be skipped. The resolver also covers purchase variations and checks individual required sources in all-signers stages.

The four initial regression cases failed before the fix. After the fix, type checking and all 627 local tests passed. All 49 purchasing tests passed on eventuai.local in an isolated test tree. Linked request and order tests using the simulated CMS confirmed that either or both executive groups missing left the order in draft and the request ledger unchanged.

The Enterprise Form service restarted with bundle SHA-256 `018c1d968052015ee80f2ac2494aca73a6f5cccc846dfbff14d8de0953e4efa3` verified in the Worker configuration. The manifest returned HTTP 200 and anonymous dashboard access returned HTTP 403. Before and after restart, the deployed resolver ran in memory against the deleted purchase-order definition and read-only settings with synthetic inputs and fetch disabled.

| Scenario | Result |
|---|---|
| HKD 51,000 order against HKD 1 remaining, cumulative HKD 51,000 with no signers | Three blocking errors for department head, CFO and CEO |
| Head only, or head and one executive | Two or one blocking errors respectively |
| Order equals remaining amount | No additional approval required |
| Over remaining amount with head and cumulative HKD 50,000 | Head only |
| Same with cumulative HKD 50,000.01 | Both missing executives blocked submission |
| Prior signers or synthetic executive fallback members with a head | Head, CFO and CEO routed in order |

No live order was submitted. All seven templates remain deleted and all eleven groups remain empty. Keep the restoration hold for membership, masked identity and end-to-end restricted account checks.
