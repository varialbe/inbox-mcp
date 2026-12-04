CREATE TABLE IF NOT EXISTS owner_auth_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_totp_step INTEGER NOT NULL DEFAULT -1
);
INSERT OR IGNORE INTO owner_auth_state (id, last_totp_step) VALUES (1, -1);
ALTER TABLE oauth_finishes ADD COLUMN resource TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_codes ADD COLUMN resource TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_tokens ADD COLUMN resource TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created INTEGER NOT NULL,
  tool TEXT NOT NULL,
  platform TEXT NOT NULL,
  target TEXT NOT NULL,
  text TEXT NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log (created);
