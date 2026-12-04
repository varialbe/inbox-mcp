CREATE TABLE IF NOT EXISTS login_links (
  sha256 TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_links_expires ON login_links (expires_at);

CREATE TABLE IF NOT EXISTS login_sessions (
  sha256 TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_sessions_expires ON login_sessions (expires_at);
