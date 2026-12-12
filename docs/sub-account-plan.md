# Shared-email sub-accounts

**Proposed for 0xCMS · 12 December 2026**

A customer can share one OAuth login across a family. Each person chooses a **sub-account** after sign-in and unlocks it with their own credential. The CMS uses that person's existing kind of numeric user ID for permissions, record ownership, plugin calls, and audit history. Enable the feature per login account and pilot it with Mindmap.

## Sign-in and family management

1. An individual account signs in as it does today. For an enrolled family, OAuth identifies the shared account and opens **Who's signing in?** Using different phones or authenticators at the OAuth provider still identifies the same login when the provider returns the same subject.
2. A child selects their name and enters a personal PIN. The CMS checks it against that member of the authenticated family and rate-limits attempts. A parent unlocks family management with a passkey on a device they control. Give the parent private, single-use recovery codes. Access to the shared mailbox alone must never unlock or recover the parent's sub-account.
3. After verification, the CMS issues a session for that member and opens their dashboard. On a shared device, **Switch sub-account** ends the active member session and returns to the chooser. Each device has its own session. Refresh, back navigation, and open tabs must respect the switch.
4. Under **Sub-accounts**, the parent can add or disable children and reset a child's PIN within that family. A reset revokes the child's existing sessions. Family management grants no site administration, role escalation, or access to another family's records. Require an existing authorized manager to enroll additional managers.
5. A site administrator enrolls a family's first manager and switches the login account to `profiles` mode. Members cannot change `login_mode`. In the first version, a login account whose members hold `admin` or `editor` cannot use `profiles` mode, so a child never shares a login with staff authority.

## Private database schema

The current schema requires a unique email and OAuth ID on every user. Sessions, named page grants, and credit records already reference a numeric user ID. Keep that ID as the identity of the person performing an action. The first version assumes each person belongs to one login account. [Core schema](../src/core/schema.sql) · [Credit schema](../src/features/credits/schema.sql)

| Table | Proposed change |
| --- | --- |
| `login_accounts` | Add `id` as primary key, unique required `email`, `login_mode` constrained to `individual` or `profiles`, and nullable `disabled_at`. Default to `individual`. Apply the `ALLOWED_EMAIL_DOMAINS` sign-up allowlist to this email. |
| `users` | Preserve `id`, display fields, roles, IP policy, and disabled state. Add required indexed `login_account_id` referencing `login_accounts.id` and boolean `can_manage_profiles` defaulting to false. Move the shared email and OAuth identity to their owning tables. |
| `account_oauth_identities` | Migrate `user_oauth_identities` to reference the login account. Preserve unique `oauth_id` and unique `(provider, provider_user_id)`. Resolve login by verified provider identity. Use email for contact and registration collision checks. |
| Member credentials | Key `profile_pins`, `profile_passkeys`, and `profile_recovery_codes` to `users.id`. Store a salted PIN hash plus persistent retry state, unique passkey credential IDs and public keys, and hashed recovery codes with a consumption timestamp. |
| `sessions` and `user_sign_ins` | Keep `user_id` as the verified member. Before unlock, use a short-lived, single-use account challenge valid only for the chooser. `sessions.user_id` is required, so keep the challenge out of `sessions`: use a signed cookie like the existing `oauth_state` cookie that only the chooser accepts. Add the login account ID to the CMS access and refresh tokens. Check both account and member status when issuing, refreshing, and accepting sessions. |
| `audit_events` | Add nullable `actor_login_account_id`. Record the login account on OAuth completion and both IDs on member actions. Record the affected user separately on a reset or disable. Carry the same actor through audited plugin writes and queued audit delivery. Preserve historical events. |

For example, Alex, Sam, and Jo share login account 42. Alex keeps user ID 101 and can manage the family. Sam and Jo get IDs 102 and 103. A private map created by Sam has owner 102. If Alex should edit it, grant access to 101. Jo can hold the same Mindmap role as Sam and still have a different list of maps. The current page access tables support this ownership and named editor grant. [Page access storage](page-access.md)

### Code that reads `users.email`

Moving email to `login_accounts` changes every place that expects one email per user. Resolve a member's contact address through one helper that returns the login account's email, so no code falls back to `users.email`.

| Consumer | Change |
| --- | --- |
| `User`, `AuthDbUser`, and `JWTPayload` email fields | Fill from the login account. A member's token carries the shared address for display and delivery, never for identity. [Types](../src/types.ts) |
| Session guards | The OAuth account snapshot and session evidence compare `email`. Compare the login account's email, or drop email from the guard and compare the account ID. [OAuth account](../src/core/auth/accounts/oauth-account.ts) |
| Plugin `x-cms-user` header | `pluginUserHeader` sends `email`. Keep sending the shared address and add the login account ID, so a plugin never treats email as the member key. [Plugin proxy](../src/features/plugins/proxy.ts) |
| Credit transfer | Recipients are found by email, which matches several members of a family. Pick the recipient by member, not by email. [Credit panels](../src/features/credits/routes/panels.ts) |
| `audit_log.user_email` | Legacy table that nothing writes. It is `NOT NULL`; leave it untouched in the migration. |
| User administration | Show the member name with the account email. Search by email returns the whole family. |

## Worker plugin contract

The host already sends `x-cms-user` to plugin admin routes and custom editors. The return path uses the plugin's own credential and approved page types. The SDK's optional `actingUserId` is also used for attribution and some charges. A plugin needs the active member's access enforced in **both directions** before it can serve a shared account. [Admin proxy](../src/features/plugins/routes/admin-proxy.ts) · [Custom editor](../src/features/plugins/edit-view.ts) · [Plugin API authentication](../src/features/plugins/api/auth.ts)

- **CMS to plugin.** Forward the active member's ID, name, roles, manifest permissions, and personal-data reveal permission. Apply the same checks to admin pages, custom editors, and direct URLs. Treat the shared email as a delivery address. Gate shared-account access per reviewed plugin version.
- **Plugin to CMS.** Issue a short-lived host-verifiable credential bound to the tenant, plugin, session, and member. Have the SDK use it on interactive calls. Enforce the intersection of plugin grants, member permissions, and record access before listing, counting, searching, downloading, or mutating data. A missing, expired, or revoked member credential must deny the interactive call. Reserve service authority for separately authenticated hooks, jobs, and publish deliveries.
- **Records and charges.** Create private records and their access policies atomically. Apply the same access rule to attachments, batch operations, and native CMS entry points. Require an explicit payer decision for each metered workflow before enabling family spending. Preserve the member as the actor when someone else pays.

Two current gaps need fixing whether or not sub-accounts ship:

- **Unverified payer.** The host reads `actingUserId` from the plugin's `x-acting-user-id` header without verifying it, and uses it as the payer for page-create reservations. Any registered plugin can name any user as payer. The member credential above closes this; until then, treat the header as attribution only. [Acting user](../src/features/plugins/api/create.ts)
- **Mindmap fails open.** `mindmapAccessForRequest` grants full access when `x-cms-user` is missing, unreadable, or has no role. Deny instead, and give tests and local tooling an explicit opt-in. [Mindmap permissions](../../cms-plugin-mindmap/src/permissions.ts)

| Workflow | Rollout decision |
| --- | --- |
| Mindmap | Pilot first. Its list currently requests up to 200 maps by type, and its permission helper grants full access for an absent role (fix this first, see above). Require a verified member for interactive routes and filter lists and direct access by ownership or grant. Exclude legacy maps without an assigned policy from the family pilot. |
| Wedding Planner, Form, Check-in | Review each workflow's record boundary, such as a wedding, form, event, or guest list. Enable a plugin after its list, detail, attachment, and mutation paths pass isolation tests. |
| Procurement, Enterprise Form | Keep individual logins until requester, approver, signature, and delegated-action checks use stable member IDs. An approval sent to a shared inbox must require the intended member to authenticate before acting. Resolve ambiguous historical assignments explicitly. |
| Import/Export, Google Sheet, publish targets | Limit bulk transfer and integration configuration to explicitly authorized operators. Keep background delivery under service credentials. Review interactive export permissions before granting family access. |

These decisions come from a source review of representative local Worker plugins. Verify each deployed version before enabling it. [Plugin API reference](plugin-api.md)

## Implementation and migration

1. **Expand and backfill.** Create the account tables and add a transitional nullable account reference to users. Backfill one individual account per existing user, preserve all user IDs, copy linked identities, and reconcile identities stored only in legacy `users.oauth_id`. Make the backfill safe to rerun and stop on conflicting mappings. Put `login_accounts` and identity resolution in core, since every sign-in uses them. Ship the chooser, member credentials, and family management as an optional feature in `cms.features.json`, so an install without families can leave it out. [OAuth lookup](../src/routes/auth.ts)
2. **Switch identity resolution.** Update registration, linking, self-service, user administration, token handling, audit writes, and every consumer listed under "Code that reads `users.email`". Cut over during a short controlled write pause. The user base is small, so a pause is simpler and safer than keeping old and new representations consistent while both code versions write. Verify every user and identity maps exactly once, including disabled accounts. Check foreign keys, ownership, grants, wallet balances, and audit history on a migrated database copy. Then enforce the required account reference and retire legacy columns. SQLite cannot `DROP COLUMN` a `UNIQUE` column, and both `users.email` and `users.oauth_id` are unique, so this step rebuilds `users`: create the new table, copy rows with their IDs, drop the old one, and rename. Nine foreign keys reference `users`: four in core and five in credits; run the rebuild with `PRAGMA defer_foreign_keys = true` on D1 and run `PRAGMA foreign_key_check` before committing. Ship a private database migration for existing installations as well as the fresh-install schema.
3. **Enroll the pilot family.** Verify the intended parent through a trusted enrollment process before sharing the login. Enroll and verify the parent's passkey and recovery method. Activate profile selection and revoke earlier account sessions together so a pre-enrollment session cannot bypass selection. Create child members with explicit roles.
4. **Enable Mindmap and expand by plugin.** Ship the host and SDK contract, then enable the reviewed pilot version. If a plugin fails isolation checks, withdraw shared-account access to that plugin while keeping member records, credentials, and ownership intact.

## Open decisions for the first version

| Decision | Option | Trade-off |
| --- | --- | --- |
| Parent credential | Ship a strong parent PIN or password with recovery codes first; add passkeys later. | Passkeys need WebAuthn registration and verification that the CMS does not have yet. A separate parent secret already stops children who know the shared OAuth login from opening family management. |
| Plugin-to-CMS member credential | For the Mindmap pilot only, let Mindmap filter maps by the member ID in `x-cms-user`. Require the host-verified credential before enabling any other plugin. | The credential is the largest and riskiest piece. Plugin-side filtering trusts a first-party plugin to enforce isolation, so the host does not yet stop a faulty plugin from listing another member's maps. |

## Acceptance tests

Use two families, two siblings with identical plugin roles, and separate parent and child devices.

- OAuth completion alone can reach the chooser. A normal CMS or plugin session requires member verification. PIN retry limits survive new browser sessions. The shared inbox cannot recover the parent credential.
- Sam and Jo see different private maps in lists, counts, and search. Direct URLs, attachments, custom editors, and batch writes obey the same grants. Alex can access explicitly granted maps. Members of the second family cannot read or alter them.
- Switching members invalidates the previous session and delegated plugin credential. Concurrent refresh cannot restore them. Switching on one device leaves independent sessions on other devices usable. Disabling a member revokes their access, and disabling the account revokes access for the family.
- Missing member context denies interactive plugin access, including a Mindmap request with no `x-cms-user` header or no role. Authorized service hooks still run.
- A credit transfer cannot reach a family member by the shared email alone. A login account with an `admin` or `editor` member cannot switch to `profiles` mode. Each audited member action identifies the login account and member, including actions on another family member's behalf.
- A migrated individual account can sign in with each previously linked provider and retain its user ID, roles, IP policy, page grants, and credit balance. Existing installations and fresh databases both reach the intended schema.
