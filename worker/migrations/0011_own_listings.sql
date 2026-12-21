-- The owner's own listings. A conversation about one of them is with a prospective tenant (role interessent).
CREATE TABLE IF NOT EXISTS own_listings (
  platform TEXT NOT NULL CHECK(platform IN ('kleinanzeigen','wggesucht','immoscout')),
  listing_ref TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  seen_at INTEGER NOT NULL,
  PRIMARY KEY(platform, listing_ref)
);
