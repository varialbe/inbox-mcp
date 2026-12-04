-- Agent fallback job queue (single-use per-job tokens, validated JSON results).
CREATE TABLE IF NOT EXISTS agent_jobs (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  platform TEXT NOT NULL,
  task TEXT NOT NULL,
  schema_name TEXT NOT NULL,
  backend TEXT NOT NULL,
  status TEXT NOT NULL,
  token_sha256 TEXT,
  token_expires INTEGER,
  created INTEGER NOT NULL,
  started INTEGER,
  finished INTEGER,
  timeout_at INTEGER NOT NULL,
  result_json TEXT,
  error TEXT,
  steps_used INTEGER NOT NULL DEFAULT 0,
  current_url TEXT
);

CREATE INDEX IF NOT EXISTS agent_jobs_status_created ON agent_jobs (status, created);
CREATE INDEX IF NOT EXISTS agent_jobs_owner_created ON agent_jobs (owner, created);
