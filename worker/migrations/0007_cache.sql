CREATE TABLE IF NOT EXISTS conversations (
  platform TEXT NOT NULL, remote_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', listing_ref TEXT,
  listing_url TEXT, counterpart TEXT NOT NULL DEFAULT '', last_message_at TEXT, last_snippet TEXT NOT NULL DEFAULT '',
  unread INTEGER NOT NULL DEFAULT 0, url TEXT, fetched_at INTEGER NOT NULL, thread_fetched_at INTEGER, thread_last_message_at TEXT,
  raw_json TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(platform, remote_id)
);
CREATE INDEX IF NOT EXISTS conversations_recent ON conversations(last_message_at DESC);
CREATE INDEX IF NOT EXISTS conversations_unread ON conversations(platform, unread, last_message_at DESC);
CREATE TABLE IF NOT EXISTS messages (
  platform TEXT NOT NULL, conversation_id TEXT NOT NULL, remote_id TEXT NOT NULL, sender TEXT NOT NULL CHECK(sender IN ('me','them')),
  sent_at TEXT, text TEXT NOT NULL DEFAULT '', PRIMARY KEY(platform, conversation_id, remote_id),
  FOREIGN KEY(platform, conversation_id) REFERENCES conversations(platform, remote_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS messages_recent ON messages(sent_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, counterpart, listing_title, platform UNINDEXED, conversation_id UNINDEXED, remote_id UNINDEXED, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, counterpart, listing_title, platform, conversation_id, remote_id)
  VALUES (new.rowid, new.text, COALESCE((SELECT counterpart FROM conversations WHERE platform=new.platform AND remote_id=new.conversation_id), ''),
    COALESCE((SELECT title FROM conversations WHERE platform=new.platform AND remote_id=new.conversation_id), ''), new.platform, new.conversation_id, new.remote_id);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN DELETE FROM messages_fts WHERE rowid=old.rowid; END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid=old.rowid;
  INSERT INTO messages_fts(rowid, text, counterpart, listing_title, platform, conversation_id, remote_id)
  VALUES (new.rowid, new.text, COALESCE((SELECT counterpart FROM conversations WHERE platform=new.platform AND remote_id=new.conversation_id), ''),
    COALESCE((SELECT title FROM conversations WHERE platform=new.platform AND remote_id=new.conversation_id), ''), new.platform, new.conversation_id, new.remote_id);
END;
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL DEFAULT '',
  remote_ref TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'application/octet-stream', size INTEGER,
  source_url TEXT NOT NULL, UNIQUE(platform, conversation_id, message_id, remote_ref)
);
CREATE TABLE IF NOT EXISTS sync_state (
  platform TEXT PRIMARY KEY, next_run_at INTEGER, backoff_until INTEGER, last_error TEXT, last_ok_at INTEGER,
  last_manual_at INTEGER, backoff_ms INTEGER, last_list_check_at INTEGER
);
