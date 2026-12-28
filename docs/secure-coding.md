# Secure coding and architecture

The patterns every change to the CMS keeps (ISO 27001 A.8.27, A.8.28). Each is enforced by a check in `npm test`, by negative tests, or by review. Detection is a backstop: passing checks do not prove a change is safe, so reviewers still read each new trust decision.

## Trust boundaries (A.8.27)

[`docs/compliance/trust-boundaries.json`](compliance/trust-boundaries.json) lists every place data or control crosses into or out of the Worker:

- **Inbound:** the front door, sign-in, the admin interface, the plugin API, public media, public static files, live sync, form tokens, the queue and cron.
- **Outbound:** plugin Workers, identity providers, the media scanner, the audit monitor, the image resizer and self-hosted plugin views.
- **Data flow:** publication to the public copy.

Each entry names who is on the other side, how the Worker decides to trust it, the guards that enforce that, and negative tests that prove a refusal.

`tools/check-trust-boundaries.mjs` discovers the entry points from source and fails when any of these drift:

- a new route, handler or Durable Object has no boundary;
- a root-mounted feature router, server-side `fetch` or `Fetcher` binding has no boundary;
- a guard is gone;
- a named test is gone.

When you add one, register it in the same change: say what crosses, how it is trusted, and add a test that shows a refusal.

Architecture rules that the boundaries depend on:

- `core/` never imports a feature, and features never import each other (`tools/check-boundaries.mjs`).
- Every admin route sits behind `authMiddleware` and a `requirePermission` capability. Plugin API routes go through `authenticatePlugin` and the host-approved scopes.
- All plugin traffic goes through the registry fetcher, with no redirects, a deadline and size bounds. Do not call a plugin URL directly.
- Classified data (PII, confidential, SPI and PHI) leaves only through the publication projection and the audited disclosure paths.

## Coding patterns (A.8.28)

| ID | Pattern | Enforced by |
|---|---|---|
| SC-01 | Bind SQL values with `?`. Interpolate only SQL fragments built in code. `ORDER BY`, `LIMIT` and `OFFSET` take an allowlisted column or a constant, never request input. | `check-secure-patterns.mjs`; allowlist tests |
| SC-02 | In browser code, build DOM with `textContent` and attributes. Use HTML strings only for static markup, server-escaped views or `DOMPurify.sanitize` output. | `check-secure-patterns.mjs`; escaping tests |
| SC-03 | Liquid views auto-escape, so never add `| escape`. Use `| raw` only for HTML the server built with `escHtml` around every value. JSON inside a `<script>` element goes through `jsonScript`, never bare `JSON.stringify`. | `check-secure-patterns.mjs`; script-JSON test |
| SC-04 | No `eval`, `new Function` or string timers. Plugin scripts reach pages only through the approval and SRI pipeline. | `check-secure-patterns.mjs` (none allowed) |
| SC-05 | Tokens, ids and nonces come from `crypto` (`randomUUID`, `getRandomValues`), never `Math.random`. | `check-secure-patterns.mjs` (none allowed) |
| SC-06 | Every state-changing route is same-origin. The front-door guard refuses cross-origin mutations, and handlers must not opt out. | TB-01 tests |
| SC-07 | Request bodies are size-limited before parsing, and parsers refuse malformed or oversized input rather than truncate. | TB-01 tests; `refuses oversized …` evidence tests |
| SC-08 | Outbound fetches use fixed or registered destinations, `redirect: 'manual'`, a timeout and a size bound. The Worker runs with `global_fetch_strictly_public`. | TB-20–TB-25; configuration baseline CB-03 |
| SC-09 | Secrets live in Worker secrets, never `[vars]` or source. Provider and plugin errors are normalized before they reach logs, evidence or redirects. | Configuration baseline CB-08; TB-21 tests |
| SC-10 | Tests use synthetic data on reserved domains, run against local bindings only, and never reach the network. | `check-test-data.mjs`; `isolate-tests.mjs` |

### When a check fails

- **A new occurrence of SC-01 to SC-03:** use the safe pattern above. If the occurrence is safe, add an allowance to [`docs/compliance/secure-patterns.json`](compliance/secure-patterns.json) with the reason, and let review decide.
- **An allowance that is now too high:** lower it, so the next new use is caught.
- **A new trust boundary:** register it as described above.

### Review of representative changes

Review a security-relevant change against this page:

- which boundary it touches;
- whether its guards and negative tests changed with it;
- whether any new allowance is justified.

Record the review on the pull request. The organisation owns sampling and records of these reviews.
