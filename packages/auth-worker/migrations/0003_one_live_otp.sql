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
