-- Login accounts (docs/sub-account-plan.md, stage 1).
-- The table is also in the baseline (src/core/schema.sql), so it is created
-- idempotently here. The users columns exist only in this migration: SQLite
-- cannot add a column idempotently, and a fresh install applies this file too.
CREATE TABLE IF NOT EXISTS login_accounts(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    login_mode TEXT NOT NULL DEFAULT 'individual' CHECK(login_mode IN ('individual', 'profiles')),
    disabled_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
);
ALTER TABLE users ADD COLUMN login_account_id INTEGER REFERENCES login_accounts(id);
ALTER TABLE users ADD COLUMN can_manage_profiles INTEGER NOT NULL DEFAULT 0 CHECK(can_manage_profiles IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_users_login_account ON users(login_account_id);
-- One individual account per existing user, reusing the user's id so the
-- mapping is obvious and rerunning the backfill is a no-op.
INSERT INTO login_accounts (id, email, created_at)
  SELECT id, email, created_at FROM users
  WHERE login_account_id IS NULL AND NOT EXISTS (SELECT 1 FROM login_accounts a WHERE a.id = users.id OR a.email = users.email);
UPDATE users SET login_account_id = id
  WHERE login_account_id IS NULL AND EXISTS (SELECT 1 FROM login_accounts a WHERE a.id = users.id AND a.email = users.email);
