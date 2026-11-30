-- Locked notes: encrypted note envelopes and per-method wrapped lock keys.
ALTER TABLE notes ADD COLUMN locked TEXT;

CREATE TABLE lock_wraps (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kid TEXT NOT NULL,
  kind TEXT NOT NULL,
  credential_id TEXT,
  salt TEXT NOT NULL,
  params TEXT,
  wrapped TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_lock_wraps_user ON lock_wraps(user_id);
CREATE UNIQUE INDEX idx_lock_wraps_user_singleton
  ON lock_wraps(user_id, kind) WHERE kind IN ('password', 'recovery');
CREATE UNIQUE INDEX idx_lock_wraps_user_cred
  ON lock_wraps(user_id, credential_id) WHERE credential_id IS NOT NULL;
