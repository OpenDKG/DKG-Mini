-- #38: one handle namespace for email and key accounts. Every account claims its handle
-- here through a trigger, in the same statement that creates the account, so the primary
-- key rejects a second owner whatever the code checked before.
CREATE TABLE IF NOT EXISTS handles (
  handle TEXT PRIMARY KEY COLLATE NOCASE,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL
);

-- Existing accounts claim their handles, oldest first. If both tables already hold the
-- same handle, both accounts keep working and the older one owns the claim.
INSERT OR IGNORE INTO handles (handle, owner_kind, owner_id)
SELECT handle, owner_kind, owner_id FROM (
  SELECT handle, 'email' AS owner_kind, actor_id AS owner_id, created_at FROM accounts
  UNION ALL
  SELECT handle, 'key' AS owner_kind, actor_id AS owner_id, created_at FROM key_accounts
) ORDER BY created_at;

CREATE TRIGGER IF NOT EXISTS accounts_claim_handle AFTER INSERT ON accounts
BEGIN
  INSERT INTO handles (handle, owner_kind, owner_id) VALUES (NEW.handle, 'email', NEW.actor_id);
END;

CREATE TRIGGER IF NOT EXISTS key_accounts_claim_handle AFTER INSERT ON key_accounts
BEGIN
  INSERT INTO handles (handle, owner_kind, owner_id) VALUES (NEW.handle, 'key', NEW.actor_id);
END;

CREATE TRIGGER IF NOT EXISTS accounts_rename_handle AFTER UPDATE OF handle ON accounts
BEGIN
  UPDATE handles SET handle = NEW.handle WHERE handle = OLD.handle AND owner_id = OLD.actor_id;
END;

CREATE TRIGGER IF NOT EXISTS key_accounts_rename_handle AFTER UPDATE OF handle ON key_accounts
BEGIN
  UPDATE handles SET handle = NEW.handle WHERE handle = OLD.handle AND owner_id = OLD.actor_id;
END;

CREATE TRIGGER IF NOT EXISTS accounts_release_handle AFTER DELETE ON accounts
BEGIN
  DELETE FROM handles WHERE handle = OLD.handle AND owner_id = OLD.actor_id;
END;

CREATE TRIGGER IF NOT EXISTS key_accounts_release_handle AFTER DELETE ON key_accounts
BEGIN
  DELETE FROM handles WHERE handle = OLD.handle AND owner_id = OLD.actor_id;
END;
