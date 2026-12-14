-- Feature: profiles — family sub-accounts that share one login
-- (docs/sub-account-plan.md, stage 2).
-- feature: profiles
-- Without it, a login account in 'profiles' mode cannot sign in at all;
-- individual accounts are unaffected.

-- One PIN per member, as an HMAC under a server-side key (memberPinKey) that
-- never enters the database. Retry state survives a new browser session.
CREATE TABLE IF NOT EXISTS profile_pins(
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    pin_hash TEXT NOT NULL CHECK(length(pin_hash) = 64),
    key_version INTEGER NOT NULL CHECK(key_version > 0),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK(failed_attempts >= 0),
    next_attempt_at DATETIME,
    alerted_at DATETIME,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Single-use recovery codes for managers, hashed like PINs.
CREATE TABLE IF NOT EXISTS profile_recovery_codes(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE CHECK(length(code_hash) = 64),
    key_version INTEGER NOT NULL CHECK(key_version > 0),
    used_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profile_recovery_codes_user ON profile_recovery_codes(user_id);

-- "Who's signing in?" A provider sign-in to a family account issues one of
-- these in a short-lived HttpOnly cookie; a member's PIN consumes it exactly
-- once, in the same batch that opens the member's session.
CREATE TABLE IF NOT EXISTS login_challenges(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
    login_account_id INTEGER NOT NULL REFERENCES login_accounts(id) ON DELETE CASCADE,
    expires_at DATETIME NOT NULL,
    consumed_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_challenges_account ON login_challenges(login_account_id, expires_at);
