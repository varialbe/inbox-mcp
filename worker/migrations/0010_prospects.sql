-- Central table of every rental contact (Mietinteressent) across all platforms, with pipeline stage and history.
-- One row per platform conversation; filled automatically from the inbox cache and edited by the AI/owner.
CREATE TABLE IF NOT EXISTS prospects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  listing_ref TEXT,
  listing_title TEXT NOT NULL DEFAULT '',
  listing_url TEXT,
  -- interessent: the person contacted the owner's ad; vermieter: the owner contacted their ad
  role TEXT NOT NULL DEFAULT 'unknown' CHECK(role IN ('interessent','vermieter','unknown')),
  stage TEXT NOT NULL DEFAULT 'neu' CHECK(stage IN (
    'neu','in_kontakt','besichtigung_geplant','besichtigt','unterlagen_angefragt','unterlagen_erhalten',
    'zusage','vertrag','absage_von_mir','absage_vom_kontakt','archiviert')),
  rating INTEGER CHECK(rating IS NULL OR rating BETWEEN 1 AND 5),
  email TEXT,
  phone TEXT,
  move_in TEXT,
  household TEXT,
  occupation_income TEXT,
  documents TEXT,
  viewing_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  first_message_at TEXT,
  last_message_at TEXT,
  last_inbound_at TEXT,
  last_outbound_at TEXT,
  unread INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  stage_changed_at INTEGER NOT NULL,
  UNIQUE(platform, conversation_id)
);
CREATE INDEX IF NOT EXISTS prospects_stage ON prospects(stage, last_message_at DESC);
CREATE INDEX IF NOT EXISTS prospects_listing ON prospects(listing_ref, stage);

CREATE TABLE IF NOT EXISTS prospect_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prospect_id INTEGER NOT NULL REFERENCES prospects(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('created','stage','update','note')),
  from_stage TEXT,
  to_stage TEXT,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system' CHECK(actor IN ('system','ai','owner'))
);
CREATE INDEX IF NOT EXISTS prospect_events_prospect ON prospect_events(prospect_id, at);
