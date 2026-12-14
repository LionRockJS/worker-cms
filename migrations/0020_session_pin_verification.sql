-- Family profiles (docs/sub-account-plan.md, stage 2): when the member
-- entered their PIN in this session. Fresh verification for family management
-- reads this session's value, never a per-member time. SQLite cannot add a
-- column idempotently, so it lives only here; a fresh install applies it too.
ALTER TABLE sessions ADD COLUMN pin_verified_at DATETIME;
