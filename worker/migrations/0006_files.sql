-- Short-lived, single-use download links for attachments and screenshots.
CREATE TABLE IF NOT EXISTS files (
  token_sha256 TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  downloads_left INTEGER NOT NULL,
  mime TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS files_expires ON files (expires);
