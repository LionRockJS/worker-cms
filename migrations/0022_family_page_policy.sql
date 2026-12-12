-- A page owned by a family member stays private to that member: group and
-- others digits 0 and no group role. Share it through page_edit_grants.
-- Every writer (admin route, plugins, imports) is held to this.
CREATE TRIGGER IF NOT EXISTS family_page_policy_insert BEFORE INSERT ON page_access_policies
WHEN (NEW.mode % 100 <> 0 OR NEW.group_role IS NOT NULL) AND EXISTS (SELECT 1 FROM users u
  JOIN login_accounts a ON a.id = u.login_account_id WHERE u.id = NEW.owner_id AND a.login_mode = 'profiles') BEGIN
  SELECT RAISE(ABORT, 'family_page_policy');
END;
CREATE TRIGGER IF NOT EXISTS family_page_policy_update BEFORE UPDATE ON page_access_policies
WHEN (NEW.mode % 100 <> 0 OR NEW.group_role IS NOT NULL) AND EXISTS (SELECT 1 FROM users u
  JOIN login_accounts a ON a.id = u.login_account_id WHERE u.id = NEW.owner_id AND a.login_mode = 'profiles') BEGIN
  SELECT RAISE(ABORT, 'family_page_policy');
END;
