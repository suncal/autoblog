CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY, name TEXT, domain TEXT, accent TEXT, accent_d TEXT,
  ppd INTEGER DEFAULT 3, country TEXT DEFAULT 'United States', lang TEXT DEFAULT 'English',
  hl TEXT DEFAULT 'en-US', gl TEXT DEFAULT 'US', range_hours INTEGER DEFAULT 24,
  feeds TEXT DEFAULT '[]', gnews TEXT DEFAULT '[]', keywords TEXT DEFAULT '[]',
  section TEXT, beat TEXT, cta_text TEXT, cta_url TEXT, cta_h TEXT, cta_p TEXT,
  enabled INTEGER DEFAULT 1, require_approval INTEGER DEFAULT 1,
  base_url TEXT DEFAULT '', editor TEXT DEFAULT '', corrections TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, slug TEXT, title TEXT, dek TEXT,
  status TEXT, created_at TEXT, published_at TEXT, updated_at TEXT,
  data TEXT, qc TEXT, image_id INTEGER, topic_key TEXT, sources TEXT, note TEXT,
  UNIQUE(site, slug)
);
CREATE INDEX IF NOT EXISTS posts_site_status ON posts(site, status, published_at);
CREATE TABLE IF NOT EXISTS images (id INTEGER PRIMARY KEY AUTOINCREMENT, mime TEXT, bytes BLOB, created_at TEXT);
CREATE TABLE IF NOT EXISTS subscribers (site TEXT, email TEXT, created_at TEXT, UNIQUE(site, email));
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, site TEXT, summary TEXT);

INSERT OR IGNORE INTO sites (id,name,domain,accent,accent_d,ppd,range_hours,feeds,gnews,keywords,section,beat,cta_text,cta_url,cta_h,cta_p) VALUES
('bp','BrightPeak Ads','brightpeakads.com','#1d5bd6','#7aa7ff',3,24,
 '["https://about.fb.com/news/feed/","https://www.socialmediatoday.com/feeds/news/","https://searchengineland.com/feed","https://www.searchenginejournal.com/feed/","https://techcrunch.com/tag/meta/feed/"]',
 '["Meta ads","Facebook ads","Instagram ads","Advantage+ Meta"]',
 '["meta","facebook","instagram","advantage","ads","advertisers","reels","threads","whatsapp","pixel","conversions"]',
 'Meta Ads','Meta, Facebook and Instagram advertising','Free Meta ads audit','https://brightpeakads.com/#audit',
 'Not sure how this affects your account?','We review your Meta ads setup and tracking for free and send you a short written report.'),
('ld','LeapsDesk','leapsdesk.com','#a8740a','#e6b450',6,12,
 '["https://www.cnbc.com/id/100003114/device/rss/rss.html","https://www.cnbc.com/id/20910258/device/rss/rss.html","https://feeds.content.dowjones.io/public/rss/mw_topstories","https://finance.yahoo.com/news/rssindex","https://www.investing.com/rss/news_25.rss"]',
 '["stock market","earnings","options market","Federal Reserve"]',
 '["stock","stocks","shares","earnings","fed","rates","s&p","nasdaq","dow","options","market","investors","inflation","treasury"]',
 'Markets','US stocks, earnings and options','LeapsDesk Pro, $29/mo','https://leapsdesk.com/',
 'Looking at long-dated calls after this move?','LeapsDesk Pro scores LEAPS candidates on valuation, earnings and drawdown every day.'),
('cb','CaratBase','caratbase.com','#0e7a6c','#4fd1bd',2,168,
 '["https://www.jckonline.com/feed/","https://www.rapaport.com/feed/"]',
 '["lab-grown diamond","diamond prices","De Beers","natural diamond market"]',
 '["diamond","diamonds","lab-grown","carat","de beers","jewelry","jeweler","gem","rapaport","engagement"]',
 'Diamond Market','diamond prices and the lab-grown market','Free price alert','https://caratbase.com/',
 'Shopping for a stone?','Set a free CaratBase price alert and we email you when prices for your spec move.');
CREATE TABLE IF NOT EXISTS distribution (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER, at TEXT, channel TEXT, status TEXT, detail TEXT);

CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, site TEXT, kind TEXT, name TEXT, email TEXT, company TEXT, link TEXT, message TEXT, created_at TEXT);

-- added 2026-10-29: traffic beacon, Google News ranks, email campaigns
CREATE TABLE IF NOT EXISTS views(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, day TEXT, at TEXT, path TEXT, src TEXT, ref TEXT, country TEXT);
CREATE INDEX IF NOT EXISTS views_site_day ON views(site, day);
CREATE INDEX IF NOT EXISTS views_day ON views(day);
CREATE TABLE IF NOT EXISTS gn_ranks(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, at TEXT, query TEXT, position INTEGER, title TEXT, post_id INTEGER, engine TEXT DEFAULT 'gnews', url TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS gn_ranks_se ON gn_ranks(site, engine, query);
CREATE INDEX IF NOT EXISTS gn_ranks_at ON gn_ranks(at);
CREATE TABLE IF NOT EXISTS rank_last (site TEXT, query TEXT, engine TEXT, at TEXT, ok INTEGER, PRIMARY KEY (site, query, engine));
CREATE TABLE IF NOT EXISTS campaigns(id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, kind TEXT, to_email TEXT, subject TEXT, post_ids TEXT, status TEXT, created_at TEXT, sent_at TEXT, sent_count INTEGER);
ALTER TABLE subscribers ADD COLUMN status TEXT DEFAULT 'active';
ALTER TABLE sites ADD COLUMN from_email TEXT DEFAULT '';
ALTER TABLE sites ADD COLUMN postal_address TEXT DEFAULT '';
ALTER TABLE campaigns ADD COLUMN last_error TEXT DEFAULT '';

CREATE TABLE IF NOT EXISTS social_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT, post_id INTEGER, platform TEXT, status TEXT, text TEXT, url TEXT, image TEXT DEFAULT '', created_at TEXT, tried_at TEXT, posted_at TEXT, error TEXT DEFAULT '', attempts INTEGER DEFAULT 0, external_id TEXT DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS social_queue_post_pf ON social_queue(post_id, platform);
CREATE INDEX IF NOT EXISTS social_queue_status ON social_queue(status, platform);
-- Accounts connected from /admin/social; data and pending are AES-GCM encrypted (accounts.js).
CREATE TABLE IF NOT EXISTS social_accounts (site TEXT NOT NULL, platform TEXT NOT NULL, data TEXT DEFAULT '', account TEXT DEFAULT '', expires_at TEXT DEFAULT '', connected_at TEXT, pending TEXT DEFAULT '', PRIMARY KEY(site, platform));

-- Signup tracking and double opt-in
ALTER TABLE subscribers ADD COLUMN source TEXT;
ALTER TABLE subscribers ADD COLUMN source_post INTEGER;
ALTER TABLE subscribers ADD COLUMN topic TEXT;
ALTER TABLE subscribers ADD COLUMN confirmed_at TEXT;
ALTER TABLE subscribers ADD COLUMN confirm_sent_at TEXT;
ALTER TABLE subscribers ADD COLUMN remind_sent_at TEXT;
ALTER TABLE subscribers ADD COLUMN ip_hash TEXT;

-- Market Bloom: full CoinGecko list, crawled page by page by the cron (page 0 = crawl cursor)
CREATE TABLE IF NOT EXISTS mkt_pages (page INTEGER PRIMARY KEY, at TEXT, n INTEGER, data TEXT);
