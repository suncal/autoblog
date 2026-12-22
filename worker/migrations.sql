CREATE TABLE IF NOT EXISTS views(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, day TEXT, at TEXT, path TEXT, src TEXT, ref TEXT, country TEXT);
CREATE INDEX IF NOT EXISTS views_site_day ON views(site, day);
CREATE TABLE IF NOT EXISTS gn_ranks(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, at TEXT, query TEXT, position INTEGER, title TEXT, post_id INTEGER);
CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, kind TEXT, to_email TEXT, subject TEXT, post_ids TEXT, status TEXT, created_at TEXT, sent_at TEXT, sent_count INTEGER);
ALTER TABLE subscribers ADD COLUMN status TEXT DEFAULT 'active';
ALTER TABLE sites ADD COLUMN from_email TEXT DEFAULT '';
ALTER TABLE sites ADD COLUMN postal_address TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN city TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN region TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN tz TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN org TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN device TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN browser TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN os TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN kw TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN ref_url TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN utm_source TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN utm_medium TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN utm_campaign TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN sid TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN vid TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN newv INTEGER DEFAULT 0;
ALTER TABLE views ADD COLUMN lang TEXT DEFAULT '';
ALTER TABLE views ADD COLUMN screen INTEGER DEFAULT 0;
ALTER TABLE views ADD COLUMN dur INTEGER;
CREATE INDEX IF NOT EXISTS views_at ON views(at);
CREATE INDEX IF NOT EXISTS views_sid ON views(sid);
ALTER TABLE views ADD COLUMN lat REAL;
ALTER TABLE views ADD COLUMN lon REAL;

-- social auto-posting (all platforms OFF until credentials exist)
ALTER TABLE sites ADD COLUMN social TEXT DEFAULT '';
CREATE TABLE IF NOT EXISTS social_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, post_id INTEGER, platform TEXT, status TEXT, text TEXT, url TEXT, image TEXT DEFAULT '', created_at TEXT, tried_at TEXT, posted_at TEXT, error TEXT DEFAULT '', attempts INTEGER DEFAULT 0, external_id TEXT DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS social_queue_post_pf ON social_queue(post_id, platform);
CREATE INDEX IF NOT EXISTS social_queue_status ON social_queue(status, platform);

-- Signup tracking and double opt-in
ALTER TABLE subscribers ADD COLUMN source TEXT;
ALTER TABLE subscribers ADD COLUMN source_post INTEGER;
ALTER TABLE subscribers ADD COLUMN topic TEXT;
ALTER TABLE subscribers ADD COLUMN confirmed_at TEXT;
ALTER TABLE subscribers ADD COLUMN confirm_sent_at TEXT;

-- One confirm reminder after 48h
ALTER TABLE subscribers ADD COLUMN remind_sent_at TEXT;
ALTER TABLE subscribers ADD COLUMN ip_hash TEXT;

-- Market Bloom: full CoinGecko list, crawled page by page by the cron (page 0 = crawl cursor)
CREATE TABLE IF NOT EXISTS mkt_pages (page INTEGER PRIMARY KEY, at TEXT, n INTEGER, data TEXT);

-- Read-limit fix: one row per rank job instead of GROUP BY over all gn_ranks; indexes for the daily cleanups
CREATE TABLE IF NOT EXISTS rank_last (site TEXT, query TEXT, engine TEXT, at TEXT, ok INTEGER, PRIMARY KEY (site, query, engine));
CREATE INDEX IF NOT EXISTS gn_ranks_at ON gn_ranks(at);
CREATE INDEX IF NOT EXISTS views_day ON views(day);
