-- Full current schema. Safe to run on an empty or an existing database.
-- Existing deployments should use `wrangler d1 migrations apply` (see migrations/).

CREATE TABLE IF NOT EXISTS accounts (
  email_normalized TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  actor_id TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_accounts_actor_id ON accounts(actor_id);

CREATE TABLE IF NOT EXISTS otp_challenges (
  challenge_id TEXT PRIMARY KEY,
  email_normalized TEXT NOT NULL,
  email TEXT NOT NULL,
  desired_handle TEXT,
  display_name TEXT,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_otp_email_created ON otp_challenges(email_normalized, created_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS key_accounts (
  public_key TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_key_accounts_actor_id ON key_accounts(actor_id);

CREATE TABLE IF NOT EXISTS auth_challenges (
  challenge_id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  purpose TEXT NOT NULL,
  public_key TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- #41: rate-limit keys are now HMAC values prefixed `v2:`. Older keys hold raw email
-- and IP addresses. They are short-lived counters, so removing them only resets limits.
DELETE FROM rate_limits WHERE bucket NOT LIKE 'v2:%';

-- #32: at most one live email code per address. Older codes of an address are removed
-- first, so the unique index can be created on an existing database.
DELETE FROM otp_challenges WHERE rowid NOT IN (
  SELECT rowid FROM (
    SELECT rowid, ROW_NUMBER() OVER (
      PARTITION BY email_normalized ORDER BY created_at DESC, rowid DESC
    ) AS position
    FROM otp_challenges
  ) WHERE position = 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_otp_one_live_code ON otp_challenges(email_normalized);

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
