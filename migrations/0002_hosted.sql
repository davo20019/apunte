ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN paid_until INTEGER;
ALTER TABLE users ADD COLUMN billing_customer_id TEXT;
ALTER TABLE users ADD COLUMN billing_sub_id TEXT;
ALTER TABLE users ADD COLUMN bytes_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN lapsed_at INTEGER;
ALTER TABLE users ADD COLUMN finish_sent_at INTEGER;
ALTER TABLE users ADD COLUMN delete_warned_at INTEGER;
-- The subscription whose payment was refunded or disputed; a late payment event for it is void.
ALTER TABLE users ADD COLUMN reversed_sub_id TEXT;

CREATE UNIQUE INDEX idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX idx_users_billing_customer ON users(billing_customer_id) WHERE billing_customer_id IS NOT NULL;

CREATE TABLE links (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT,
  kind TEXT NOT NULL,
  ref TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX idx_links_user ON links(user_id);

CREATE TABLE billing_events (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

CREATE TABLE deleted_accounts (
  billing_customer_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

CREATE INDEX idx_rate_limits_window ON rate_limits(window_start);
