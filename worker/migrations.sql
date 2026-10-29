CREATE TABLE IF NOT EXISTS views(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, day TEXT, at TEXT, path TEXT, src TEXT, ref TEXT, country TEXT);
CREATE INDEX IF NOT EXISTS views_site_day ON views(site, day);
CREATE TABLE IF NOT EXISTS gn_ranks(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, at TEXT, query TEXT, position INTEGER, title TEXT, post_id INTEGER);
CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, kind TEXT, to_email TEXT, subject TEXT, post_ids TEXT, status TEXT, created_at TEXT, sent_at TEXT, sent_count INTEGER);
ALTER TABLE subscribers ADD COLUMN status TEXT DEFAULT 'active';
ALTER TABLE sites ADD COLUMN from_email TEXT DEFAULT '';
ALTER TABLE sites ADD COLUMN postal_address TEXT DEFAULT '';
