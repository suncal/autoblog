#!/usr/bin/env python3
"""AutoBlog cycle: feed -> cluster -> write -> QC -> image -> draft (pending human approval).

Stdlib only. Runs hourly on GitHub Actions. The worker never lets this script publish:
a clean pass auto-publishes, a pass with warnings lands as pending_review, a failure as rejected_qc.

  AUTOBLOG_URL=... AUTOBLOG_SECRET=... python3 pipeline/cycle.py [--site bp] [--force] [--dry]
"""
import argparse, base64, concurrent.futures, datetime as dt, email.utils, html, html.parser, io, json, math, os, re, sys, threading, time
import urllib.error, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from zoneinfo import ZoneInfo

URL = os.environ.get("AUTOBLOG_URL", "https://autoblog.sunnyatlanta20.workers.dev").rstrip("/")
SECRET = os.environ.get("AUTOBLOG_SECRET", "")
UA = "Mozilla/5.0 (compatible; AutoBlogNewsroom/1.0; +https://brightpeakads.com/)"
ET_TZ = ZoneInfo("America/New_York")
NOW = dt.datetime.now(dt.timezone.utc)

STOP = set("""a an and are as at be been but by for from has have he her his how in into is it its
new news of on or our over says said she than that the their them they this to up was were what
when where which who why will with after about more most just amid could would should report
reports week today year years first other also into make makes made best update""".split())
HYPE = ["game-changer", "game changer", "revolutionary", "groundbreaking", "unprecedented", "skyrocket",
        "mind-blowing", "jaw-dropping", "you won't believe", "must-see", "insane", "huge news",
        "breaking:", "explosive", "stunning", "shocking", "massive win", "to the moon", "in today's fast-paced",
        "delve", "landscape of", "it's important to note", "in conclusion", "buckle up", "secret weapon"]


# ---------- http ----------
def http(url, data=None, headers=None, timeout=20):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def api(path, body=None, raw=None, ctype="application/json", timeout=120):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"authorization": f"Bearer {SECRET}", "content-type": ctype}
    return json.loads(http(URL + path, data=data, headers=h, timeout=timeout))


# ---------- feeds ----------
def parse_date(s):
    if not s:
        return None
    s = s.strip()
    try:
        d = email.utils.parsedate_to_datetime(s)
    except Exception:
        try:
            d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        except Exception:
            return None
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)


def strip_tags(s):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip()


def local(tag):
    return tag.rsplit("}", 1)[-1]


def read_feed(url, publisher_hint=None):
    """Parse RSS or Atom into item dicts."""
    try:
        root = ET.fromstring(http(url))
    except Exception as e:
        print(f"  feed fail {url[:70]}: {e}")
        return []
    out = []
    for it in root.iter():
        if local(it.tag) not in ("item", "entry"):
            continue
        f = {local(c.tag): c for c in it}
        title = strip_tags((f.get("title").text if f.get("title") is not None else "") or "")
        link = ""
        if f.get("link") is not None:
            link = f["link"].text or f["link"].get("href") or ""
        date = parse_date(next((f[k].text for k in ("pubDate", "published", "updated", "date") if f.get(k) is not None), None))
        desc = strip_tags(next((f[k].text for k in ("description", "summary", "content") if f.get(k) is not None and f[k].text), ""))
        src = f.get("source")
        name = (src.text if src is not None and src.text else None) or publisher_hint
        if src is not None and " - " in title and name and title.endswith(name):
            title = title[: -len(name)].rstrip(" -")
        if title and link and date:
            out.append({"title": title, "url": link.strip(), "date": date, "desc": desc[:600], "publisher": name or host(link), "gnews": "news.google.com" in link})
    return out


def host(u):
    h = urllib.parse.urlparse(u).netloc.lower()
    return h[4:] if h.startswith("www.") else h


def gnews_url(q, s, hours):
    days = max(1, math.ceil(hours / 24))
    hl, gl = s.get("hl") or "en-US", s.get("gl") or "US"
    return "https://news.google.com/rss/search?" + urllib.parse.urlencode({"q": f"{q} when:{days}d", "hl": hl, "gl": gl, "ceid": f"{gl}:{hl.split('-')[0]}"})


PUB_NAMES = {"cnbc.com": "CNBC", "marketwatch.com": "MarketWatch", "finance.yahoo.com": "Yahoo Finance", "investing.com": "Investing.com",
             "about.fb.com": "Meta Newsroom", "socialmediatoday.com": "Social Media Today", "searchengineland.com": "Search Engine Land",
             "searchenginejournal.com": "Search Engine Journal", "techcrunch.com": "TechCrunch", "jckonline.com": "JCK", "rapaport.com": "Rapaport",
             "seroundtable.com": "Search Engine Roundtable", "ppc.land": "PPC Land", "adweek.com": "Adweek", "digiday.com": "Digiday",
             "marketingdive.com": "Marketing Dive", "adexchanger.com": "AdExchanger", "theverge.com": "The Verge", "modernretail.co": "Modern Retail",
             "benzinga.com": "Benzinga", "fortune.com": "Fortune", "seekingalpha.com": "Seeking Alpha", "wsj.com": "The Wall Street Journal",
             "feeds.a.dj.com": "The Wall Street Journal", "feeds.content.dowjones.io": "MarketWatch", "nasdaq.com": "Nasdaq", "kiplinger.com": "Kiplinger",
             "instoremag.com": "InStore", "thejewelleryeditor.com": "The Jewellery Editor", "retail-jeweller.com": "Retail Jeweller",
             "businessoffashion.com": "The Business of Fashion", "mining.com": "MINING.COM", "prnewswire.com": "PR Newswire"}


def gather(s):
    hours = int(s["range_hours"])
    cutoff = NOW - dt.timedelta(hours=hours)
    kws = [k.lower() for k in json.loads(s["keywords"] or "[]")]
    items = []
    for f in json.loads(s["feeds"] or "[]"):
        hint = PUB_NAMES.get(host(f), host(f))
        for it in read_feed(f, hint):
            it["publisher"] = PUB_NAMES.get(host(it["url"]), hint)
            text = (it["title"] + " " + it["desc"]).lower()
            if kws and not any(k in text for k in kws):
                continue
            items.append(it)
    for q in json.loads(s["gnews"] or "[]"):
        items += read_feed(gnews_url(q, s, hours))
    items = [i for i in items if cutoff <= i["date"] <= NOW + dt.timedelta(hours=1)]
    seen, uniq = set(), []
    for i in sorted(items, key=lambda x: x["date"], reverse=True):
        k = re.sub(r"\W+", "", i["title"].lower())[:80]
        if k not in seen:
            seen.add(k)
            uniq.append(i)
    return uniq


# ---------- clustering ----------
def toks(t):
    return {w for w in re.findall(r"[a-z0-9$%]+", t.lower()) if len(w) > 2 and w not in STOP}


def related(a, b):
    inter = len(a & b)
    return inter >= 3 or (a and b and inter / len(a | b) >= 0.3)


INDIAN_CUR = re.compile(r"\b(?:crores?|lakhs?|Rs\.?|INR)\b|₹")
# major international outlets: a story they all carry is important world news, so it ranks higher
WIRES = re.compile(r"reuters|associated press|apnews|bloomberg|bbc|financial times|ft\.com|wsj|wall street journal|cnbc|nytimes|new york times|the economist|washington post", re.I)


def cluster(items, recent):
    clusters = []
    for it in items:
        tk = toks(it["title"])
        for c in clusters:
            if related(tk, c["tokens"]):
                c["items"].append(it)
                c["tokens"] |= tk if len(c["items"]) < 3 else set()
                break
        else:
            clusters.append({"items": [it], "tokens": set(tk), "seed": tk})
    recent_urls = {u for r in recent for u in r.get("urls", [])}
    recent_toks = [toks(r["title"]) | set((r.get("topic_key") or "").split()) for r in recent]
    out = []
    for c in clusters:
        pubs = {i["publisher"] for i in c["items"]}
        if len(pubs) < 3:
            continue
        if any(i["url"] in recent_urls for i in c["items"]):
            continue
        if any(rt and len(c["seed"] & rt) / max(1, len(c["seed"] | rt)) >= 0.35 or len(c["seed"] & rt) >= 4 for rt in recent_toks):
            continue
        # world news is welcome, but a story whose headline figure is in rupees can't be told in US dollars
        if INDIAN_CUR.search(" ".join(i["title"] for i in c["items"])):
            continue
        wires = sum(bool(WIRES.search(i["publisher"] + " " + i["url"])) for i in c["items"])
        age_h = (NOW - max(i["date"] for i in c["items"])).total_seconds() / 3600
        # breaking first: the story qualifies the moment its 3rd publisher reports it, so a story that only just
        # crossed that line is one we can be early on; anything that qualified hours ago, others already covered
        first = sorted(min(i["date"] for i in c["items"] if i["publisher"] == p) for p in pubs)
        since_h = (NOW - first[2]).total_seconds() / 3600
        fresh = len({i["publisher"] for i in c["items"] if (NOW - i["date"]).total_seconds() < 3 * 3600})
        breaking = 8 if since_h < 2 else 4 if since_h < 6 else 0
        # coverage is capped so a day-old story with 19 outlets can't bury one that broke an hour ago
        c["score"] = round(min(len(pubs), 8) * 2 + min(len(c["items"]), 12) * 0.5 + min(wires, 3) * 1.5 + min(fresh, 5)
                           + breaking - age_h * 0.8 - since_h * 0.5, 2)
        c["since_h"] = round(since_h, 1)
        c["pubs"] = pubs
        out.append(c)
    return sorted(out, key=lambda c: c["score"], reverse=True)


# ---------- search demand (free: Google Trends daily RSS + Google autocomplete) ----------
_CACHE = {}
LOCAL = threading.local()


def trending(geo="US"):
    """Today's trending searches: [{term, traffic, toks}] including the news headlines Google attaches to each."""
    if geo in _CACHE:
        return _CACHE[geo]
    out = []
    try:
        root = ET.fromstring(http(f"https://trends.google.com/trending/rss?geo={geo}", timeout=15))
        for it in root.iter("item"):
            term = (it.findtext("title") or "").strip()
            tr = next((x.text for x in it if local(x.tag) == "approx_traffic"), "") or ""
            heads = " ".join(y.text or "" for x in it if local(x.tag) == "news_item" for y in x if local(y.tag) == "news_item_title")
            out.append({"term": term, "traffic": int(re.sub(r"\D", "", tr) or 0), "toks": toks(term), "news": toks(heads)})
    except Exception as e:
        print(f"  trends fail {geo}: {type(e).__name__}")
    _CACHE[geo] = out
    return out


def suggest(q):
    """What people type after q in Google search (US English)."""
    if ("s", q) in _CACHE:
        return _CACHE[("s", q)]
    try:
        r = json.loads(http("https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=us&q=" + urllib.parse.quote(q), timeout=10))
        out = [x for x in r[1] if isinstance(x, str)]
    except Exception:
        out = []
    _CACHE[("s", q)] = out
    return out


def seeds(c):
    """Two or three search-style seed phrases from the words the cluster's headlines share most, kept in headline order."""
    freq = {}
    for i in c["items"]:
        for w in toks(i["title"]):
            if not re.fullmatch(r"[\d$%]+", w):
                freq[w] = freq.get(w, 0) + 1
    top = [w for w, n in sorted(freq.items(), key=lambda x: -x[1]) if n >= 2][:4]
    lead = c["items"][0]["title"].lower()
    order = lambda ws: " ".join(sorted(ws, key=lambda w: lead.find(w) if w in lead else 99))
    out = [order(top[:2]), top[0] if top else "", order(top[:3])]
    return [x for i, x in enumerate(out) if x and x not in out[:i]]


def demand(c, geo="US"):
    """Score how much people are searching for this story right now, and pick the keyword the headline should lead with."""
    hit = None
    for t in trending(geo):
        if t["toks"] and (t["toks"] <= c["tokens"] or len(t["news"] & c["seed"]) >= 3):
            hit = t if not hit or t["traffic"] > hit["traffic"] else hit
    rel, kw = [], ""
    for q in seeds(c)[:2]:
        sug = [x for x in suggest(q) if len(toks(x) & c["tokens"]) >= min(2, len(toks(x)))]
        rel += [x for x in sug if x not in rel]
        if sug and not kw:
            # a real search phrase reads better in a headline than a raw seed bigram ("holds rates")
            nat = [x for x in sug if 2 <= len(toks(x)) <= 4 and toks(x) <= c["tokens"]]
            kw = min(nat, key=len) if nat else q
    if hit:
        kw = hit["term"]
    boost = (min(8, round(math.log10(max(10, hit["traffic"])) * 2, 1)) if hit else 0) + min(4, len(rel) * 0.4)
    return {"keyword": kw, "trend": hit["term"] if hit else "", "traffic": hit["traffic"] if hit else 0, "related": rel[:8], "boost": round(boost, 2)}


def rank_by_demand(cl, geo="US", n=8):
    """Re-rank the top candidates by publisher coverage plus live search demand."""
    for c in cl[:n]:
        c["demand"] = demand(c, geo)
        c["score"] = round(c["score"] + c["demand"]["boost"], 2)
    for c in cl[n:]:
        c["demand"] = {"keyword": "", "trend": "", "traffic": 0, "related": [], "boost": 0}
    return sorted(cl, key=lambda c: c["score"], reverse=True)


def keyword_lead(d, dem):
    """Make the headline and meta description carry the phrase people search, without changing the facts.
    Tries the model up to 3 times; if it still misses, switches to a related real search phrase the headline
    already contains; otherwise the headline stays as written and gate 10 flags it."""
    kw = (dem or {}).get("keyword", "")
    if not kw:
        return d
    has = lambda t, k=None: toks(k or kw) <= toks(t)
    title, md = d.get("title", ""), d.get("meta_description", "")
    facts = f"{d.get('dek', '')} {' '.join(d.get('takeaways') or [])}"
    ok_facts = lambda t: numbers(t) <= numbers(title + " " + md + " " + facts)
    words = ", ".join(sorted(toks(kw)))
    for n in range(3):
        if has(d["title"][:70]) and has(d.get("meta_description", "")):
            break
        msg = (f'Search keyword: "{kw}". People also search: {", ".join(dem.get("related") or [])}.\n'
               f"Headline: {d['title']}\nMeta description: {d.get('meta_description', '')}\nFacts: {facts}\n\n"
               f"Rewrite the headline (55-90 characters). It MUST contain each of these words within its first 60 characters: {words}. "
               "Write it the way page-one Google News headlines are written: lead with the named company, person or asset, then a strong verb, "
               "then the single most specific number from the facts (dollar amount, percent, count or date) if there is one. "
               "Put the keyword words naturally into that sentence, never as a label in front of it, and never repeat a word. "
               "Sentence case, no clickbait, no question marks, no colon. "
               "Rewrite the meta description (120-155 characters) so it includes the keyword and says what happened. Use only facts given. "
               'Return ONLY JSON: {"title": "...", "meta_description": "..."}')
        try:
            r = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 200, "temperature": 0.3 + 0.2 * n}, timeout=60)
            j = extract_json(r["text"])
        except Exception as e:
            print(f"  keyword headline try {n + 1} failed: {type(e).__name__}")
            continue
        t2, m2 = recase(str(j.get("title") or "").strip().strip('"')), fit_meta(str(j.get("meta_description") or ""))
        if not has(d["title"][:70]) and has(t2[:70]) and 45 <= len(t2) <= 110 and ok_facts(t2):
            d["title"] = t2
        if not has(d.get("meta_description", "")) and has(m2) and 70 <= len(m2) <= 160 and ok_facts(m2):
            d["meta_description"] = m2
    if not has(d["title"][:70]):
        alt = [x for x in dem.get("related") or [] if 2 <= len(toks(x)) <= 5 and has(d["title"][:70], x)]
        if alt:
            kw = dem["keyword"] = max(alt, key=lambda x: len(toks(x)))
            print(f'  keyword switched to related search "{kw}" already in the headline')
        # never bolt the keyword on as a "keyword: headline" label; it read as spam
        # ("Blackrock bitcoin: datavault AI…") and page-one headlines never do it. Gate 10 flags the miss instead.
    d["focus_keyword"] = kw
    print(f'  keyword "{kw}": title {"yes" if has(d["title"][:70]) else "no"}, meta {"yes" if has(d.get("meta_description", "")) else "no"}')
    return d


def demand_gate(d, dem):
    """Advisory gate: flags stories nobody is searching for, or headlines that miss the searched phrase. Never blocks."""
    kw, live = dem.get("keyword", ""), bool(dem.get("trend")) or len(dem.get("related") or []) >= 3
    in_title = bool(kw) and toks(kw) <= toks(d.get("title", "")[:70])
    sig = (f'trending "{dem["trend"]}" ~{dem["traffic"]:,}+ searches today' if dem.get("trend") else "not in today's Google Trends") + \
          f'; {len(dem.get("related") or [])} matching autocomplete searches'
    detail = f'{sig}; keyword "{kw or "none"}" {"leads the headline" if in_title else "not in headline"}'
    return {"name": "10 Search demand", "pass": live and in_title, "warn": True, "detail": detail}


# ---------- article text ----------
class PText(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.paras, self.buf, self.inp, self.skip = [], [], 0, 0

    def handle_starttag(self, tag, a):
        if tag in ("script", "style", "nav", "footer", "aside", "form"):
            self.skip += 1
        if tag == "p":
            self.inp, self.buf = 1, []

    def handle_endtag(self, tag):
        if tag in ("script", "style", "nav", "footer", "aside", "form") and self.skip:
            self.skip -= 1
        if tag == "p" and self.inp:
            t = re.sub(r"\s+", " ", "".join(self.buf)).strip()
            if len(t) > 60:
                self.paras.append(t)
            self.inp = 0

    def handle_data(self, d):
        if self.inp and not self.skip:
            self.buf.append(d)


BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36"


def gnews_decode(url):
    """Resolve a news.google.com/rss/articles link to the publisher URL (same two calls the Google News web app makes)."""
    try:
        gid = url.split("/articles/")[1].split("?")[0]
        h = http(f"https://news.google.com/rss/articles/{gid}", headers={"User-Agent": BROWSER_UA}, timeout=15).decode("utf-8", "ignore")
        sg, ts = re.search(r'data-n-a-sg="([^"]+)"', h).group(1), re.search(r'data-n-a-ts="([^"]+)"', h).group(1)
        inner = json.dumps(["garturlreq", [["X", "X", ["X", "X"], None, None, 1, 1, "US:en", None, 1, None, None, None, None, None, 0, 1],
                                            "X", "X", 1, [1, 1, 1], 1, 1, None, 0, 0, None, 0], gid, int(ts), sg], separators=(",", ":"))
        body = "f.req=" + urllib.parse.quote(json.dumps([[["Fbv4je", inner, None, "generic"]]], separators=(",", ":")))
        r = http("https://news.google.com/_/DotsSplashUi/data/batchexecute", data=body.encode(),
                 headers={"User-Agent": BROWSER_UA, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"}, timeout=15).decode()
        real = json.loads(json.loads(r.split("\n\n")[1])[0][2])[1]
        return real if real.startswith("http") else None
    except Exception:
        return None


def article_text(url):
    if "news.google.com" in url:
        return ""
    try:
        p = PText()
        p.feed(http(url, timeout=15).decode("utf-8", "ignore"))
        return " ".join(p.paras)[:3500]
    except Exception:
        return ""


TRUSTED = set(PUB_NAMES.values()) | {
    "Reuters", "Bloomberg", "Bloomberg.com", "Associated Press", "AP News", "The New York Times", "The Washington Post", "Financial Times",
    "CNN", "CBS News", "NBC News", "ABC News", "Fox Business", "BBC", "The Guardian", "Axios", "Business Insider", "Forbes", "Barron's",
    "Morningstar", "TheStreet", "Barchart.com", "Yahoo Finance", "Investopedia", "The Motley Fool", "IDEX Online", "National Jeweler",
    "Rapaport", "JCK", "Vogue", "Town & Country", "The Verge", "Wired", "The Information", "Marketing Week", "Campaign"}
BLOCKED = {"EIN Presswire", "openPR.com", "OpenPR", "Digital Journal", "Taiwan News", "MarketScreener"}


def source_rank(i):
    # direct feeds first (text is fetchable), then known newsrooms, then the rest; newest first inside each tier
    return (not i.get("official"), i["gnews"], i["publisher"] not in TRUSTED, -i["date"].timestamp())


def build_sources(c):
    chosen, pubs = [], set()
    for it in sorted(c["items"], key=source_rank):
        if it["publisher"] in pubs or it["publisher"] in BLOCKED or not it["publisher"].isascii():
            continue
        pubs.add(it["publisher"])
        chosen.append(it)
        if len(chosen) == 6:
            break
    for it in chosen:
        if it["gnews"]:
            it["url"] = gnews_decode(it["url"]) or it["url"]
        it["text"] = it.get("text") or article_text(it["url"]) or it["desc"]
        it["full"] = len(it["text"]) >= 400
    return chosen


# ---------- primary sources: official documents we can report first ----------
CRYPTO_RE = r"crypto|bitcoin|ether|digital asset|stablecoin|token|blockchain|defi|virtual currenc"
SEC = "https://www.sec.gov/news/pressreleases.rss"
BEA = "https://apps.bea.gov/rss/rss.xml"
BLS = "https://www.bls.gov/feed/bls_latest.rss"
FTC = "https://www.ftc.gov/feeds/press-release.xml"
# (feed, publisher, optional title/summary filter). Only feeds tested to return readable full text.
PRIMARY = {"ld": [(SEC, "U.S. SEC", None), ("https://www.federalreserve.gov/feeds/press_all.xml", "Federal Reserve", None),
                  (BEA, "BEA", None), (BLS, "BLS", None)],
           "cr": [(SEC, "U.S. SEC", CRYPTO_RE), ("https://www.cftc.gov/RSS/RSSGP/rssgp.xml", "CFTC", CRYPTO_RE)],
           "ps": [(BEA, "BEA", r"income|wage|spending|price|inflation|employment"), (BLS, "BLS", None),
                  (FTC, "FTC", r"fee|wage|pay|tax|scam|debt|credit|loan")],
           "as": [("https://www.uscis.gov/news/rss-feed/59144", "USCIS", None)],
           "bp": [("https://about.fb.com/news/feed/", "Meta Newsroom", r"ads?\b|advertis|business|instagram|whatsapp|threads|creator|ai\b"),
                  (FTC, "FTC", r"advertis|marketing|influencer|review|endorse|social media")]}
PRIMARY_HOURS = 12


def covered(seed, urls, recent):
    recent_urls = {u for r in recent for u in r.get("urls", [])}
    if any(u in recent_urls for u in urls):
        return True
    for r in recent:
        rt = toks(r["title"]) | set((r.get("topic_key") or "").split())
        if rt and (len(seed & rt) / max(1, len(seed | rt)) >= 0.35 or len(seed & rt) >= 4):
            return True
    return False


def primary_candidates(s, recent, items):
    """Official releases (SEC, Fed, BEA, BLS, CFTC, USCIS, FTC, Meta) under 12h old that nobody else on the site has
    covered yet. The document itself is the source of record; any news coverage we already gathered corroborates it."""
    out, seen = [], set()
    for url, name, flt in PRIMARY.get(s["id"], []):
        try:
            docs = read_feed(url, name)
        except Exception as e:
            print(f"  primary feed {name} failed: {type(e).__name__}")
            continue
        for doc in docs:
            age_h = (NOW - doc["date"]).total_seconds() / 3600
            if doc["url"] in seen or not doc["title"].isascii() or not 0 <= age_h <= PRIMARY_HOURS:
                continue
            if re.search(r"latest numbers|^(news|press) releases?$|schedule|calendar", doc["title"], re.I):
                continue
            if flt and not re.search(flt, doc["title"] + " " + doc["desc"], re.I):
                continue
            seed = toks(doc["title"])
            if len(seed) < 3 or covered(seed, [doc["url"]], recent):
                continue
            seen.add(doc["url"])
            doc["text"] = article_text(doc["url"])
            if len(doc["text"]) < 1200:
                continue
            doc.update(publisher=name, gnews=False, official=True, full=True)
            news = [i for i in items if i["publisher"] != name and related(toks(i["title"]), seed)]
            out.append({"items": [doc] + news, "tokens": set(seed), "seed": seed, "primary": True,
                        "pubs": {name} | {i["publisher"] for i in news}, "since_h": round(age_h, 1),
                        # first-to-publish: the fewer outlets already on it, the bigger the head start
                        "score": round(40 - age_h * 2 - min(len(news), 8), 2)})
    return out


# ---------- our own data: live figures from public market data (labelled delayed) ----------
def coingecko():
    try:
        p = json.loads(http("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true"))
    except Exception:
        return None
    at = NOW.astimezone(ET_TZ)
    lines = [f"{label} traded at ${p[k]['usd']:,.2f}, a 24-hour change of {p[k]['usd_24h_change']:+.1f}%."
             for k, label in (("bitcoin", "Bitcoin"), ("ethereum", "Ether")) if k in p]
    return {"publisher": "CoinGecko market data (delayed)", "title": f"Bitcoin and Ether prices at {at:%b %d, %Y %H:%M} ET",
            "url": "https://www.coingecko.com/", "date": NOW, "gnews": False, "data": True, "full": True,
            "text": f"Snapshot taken {at:%b %d, %Y at %H:%M} ET by the {{site}} data desk. " + " ".join(lines)}


TICKER = re.compile(r"\((?:NASDAQ|Nasdaq|NYSE|NYSE American|Cboe)?:?\s*([A-Z]{1,5})\)|\$([A-Z]{2,5})\b")


def nasdaq_quote(sym):
    r = json.loads(http(f"https://api.nasdaq.com/api/quote/{urllib.parse.quote(sym)}/info?assetclass=stocks",
                        headers={"User-Agent": BROWSER_UA, "Accept": "application/json"}, timeout=12))
    d = r.get("data") or {}
    p = d.get("primaryData") or {}
    if not p.get("lastSalePrice", "").startswith("$"):
        return None
    name = re.sub(r"\s+(Common Stock|Class [A-C].*|Ordinary Shares.*|American Depositary.*)$", "", d.get("companyName") or sym)
    t = f"{name} ({sym}) last traded at {p['lastSalePrice']}, {p.get('percentageChange') or 'unchanged'} on the session ({p.get('lastTradeTimestamp')})"
    rng = ((d.get("keyStats") or {}).get("fiftyTwoWeekHighLow") or {}).get("value", "")
    lo_hi = re.findall(r"[\d.]+", rng)
    t += f"; 52-week range ${lo_hi[0]} to ${lo_hi[1]}." if len(lo_hi) == 2 else "."
    return t


def market_data(sources):
    text = " ".join(x["title"] + " " + x["text"] for x in sources)
    syms = []
    for a, b in TICKER.findall(text):
        t = a or b
        if t not in syms and t not in {"US", "SEC", "CEO", "ETF", "GDP", "CPI", "AI", "USD", "FOMC", "IPO", "EPS"}:
            syms.append(t)
    lines = []
    for sym in syms[:3]:
        try:
            q = nasdaq_quote(sym)
        except Exception:
            q = None
        if q:
            lines.append(q)
    if not lines:
        return None
    at = NOW.astimezone(ET_TZ)
    return {"publisher": "Nasdaq market data (delayed)", "title": f"Market snapshot at {at:%b %d, %Y %H:%M} ET",
            "url": "https://www.nasdaq.com/market-activity/quotes", "date": NOW, "gnews": False, "data": True, "full": True,
            "text": f"Snapshot taken {at:%b %d, %Y at %H:%M} ET by the {{site}} data desk. " + " ".join(lines)}


def own_data(s, sources):
    d = coingecko() if s["id"] == "cr" else market_data(sources) if s["id"] == "ld" else None
    if d:
        d["text"] = d["text"].replace("{site}", s["name"])
    return d


# ---------- writing ----------
SYSTEM = """You are a senior news editor at {name}, writing for {beat}.
Write one original, factual news article in clear American English using ONLY the numbered sources.
Rules:
- Every factual claim carries a citation like [1] or [2][3] matching the source numbers. Every section cites at least once.
- Never state a number, date, price or percentage that does not appear in the sources. If unsure, leave the number out.
- Write in your own words. Do not copy sentences from the sources.
- Neutral third person. No "I", "we", "our". No hype, no clichés, no predictions presented as fact, no investment advice.
- Short paragraphs (2-4 sentences), plain words, average sentence under 22 words.
- Write like a seasoned human reporter, not a template. Vary how paragraphs open: never start two paragraphs in a row with the same word or subject, and never reuse a paragraph opener anywhere in the article. Rotate openers: a time phrase ("On Tuesday,"), a figure, an attribution ("According to Reuters,"), a consequence, a contrast ("Still,", "Even so,"), a different actor, or a pronoun.
- After the first mention, refer to companies, people and agencies with pronouns or short forms ("the company", "the search giant", "the Fed", "policymakers"). Do not start consecutive sentences with the same word.
- Mix short punchy sentences with longer ones so the rhythm reads naturally.
- Length is strict: exactly 5 sections, each with exactly 3 paragraphs, each paragraph 3-4 sentences (about 750 words total). Drafts under 600 words are rejected.
- Section headings are specific, informative, sentence case.
- Explain why it matters for {audience}.
- Depth over speed-reading: if a source is an official document (SEC, Federal Reserve, BLS, BEA, CFTC, FTC, USCIS or a company newsroom), lead with what that document itself says, state its exact rule, figure or date, and cite it first. Name who is affected and when it takes effect.
- Include a section headed "What it means for readers" with the practical consequences, and a section headed "What isn't known yet" listing open questions the sources leave unanswered. Never fill gaps with guesses.
- A source whose publisher ends in "market data (delayed)" is the newsroom's own snapshot: use its figures with the time stamp, say the prices are delayed, and never present them as a forecast.
- Readers are mainly in the United States, then worldwide. Important world news is welcome, told for that reader. State money ONLY in US dollars ($). If a source gives a figure only in another currency (rupees, pounds, euros, yen...), leave that figure out; never convert it yourself. Never use crore, lakh or Indian number formats.
Return ONLY a JSON object, no markdown fence:
{{"title": "full news headline, 50-95 chars: subject + verb + the key fact or number, no clickbait",
 "dek": "one-sentence summary, 20-35 words",
 "meta_description": "120-155 characters",
 "takeaways": ["3-4 bullets, each one sentence with a citation"],
 "sections": [{{"h": "heading", "paras": ["paragraph 1 with [n] citations", "paragraph 2", "paragraph 3"]}}, ... 5 sections],
 "table": {{"caption": "...", "headers": ["..."], "rows": [["..."]]}} or null (only if the sources give comparable figures),
 "image_prompt": "a striking magazine-cover photo idea: ONE bold symbolic object, product, machine or building large in the centre, vivid colour, dramatic light, surprising angle; NO people, faces or hands, no text, no logos",
 "image_alt": "short alt text", "caption": "one-line figure caption",
 "pull": "one striking sentence from your own article body, under 30 words, to use as a pull quote",
 "faq": [{{"q": "a question a reader would search for", "a": "2-3 sentence answer with [n] citations"}}, ... 3 items],
 "tags": ["3-6 lowercase tags"]{shop}}}"""

SHOP = (',\n "shop": {"shape": "round|oval|emerald|cushion|pear|princess|radiant|marquise|asscher|heart or null", '
        '"carat_from": number or null, "carat_to": number or null, "lab": true if the story is about lab-grown, false if natural}')

AUDIENCE = {"bp": "small-business owners and e-commerce brands running Meta ads",
            "ld": "retail investors who trade long-dated options",
            "cb": "people shopping for diamonds and fine jewelry",
            "cr": "US crypto investors and builders who want the news fast and straight (report facts only: no price predictions, no buy or sell calls, no token promotion)",
            "aw": "everyday US readers who want to sleep better and wake up on time (cite the research plainly; no medical diagnosis or treatment advice)",
            "ps": "US workers who want to understand their paycheck, taxes and pay (explain the numbers plainly; general information, not tax advice)",
            "as": "skilled workers looking for visa-sponsored jobs abroad (state the official rule and its source; not legal advice)"}


LD_BRIEF = """

LEAPSDESK HOUSE RULES (Senior Financial & Options Editor). These override any conflicting instruction above.
- Voice: institutional, data-first, objective. Every story must connect the news to long-dated options (LEAPS), implied volatility, drawdown and a 12-24 month valuation view.
- Never give financial advice, price targets, or buy/sell/hold calls. Never write "you should", "we recommend", "buy now" or "sell now". Explain mechanics, not trades.
- Banned phrases: "In conclusion", "It remains to be seen", "Navigating the waters".
- Never invent a LEAPS score, implied-volatility figure, option price, Greek value or 52-week figure. Use a number only if a source prints it; otherwise explain the mechanism in words. Never output brackets, placeholders or template tokens such as [INSERT_...], TBD or XX.
- Weave in naturally: the company name and ticker, "long-dated calls", "0.70-delta LEAPS", "IV crush", "intrinsic value", "drawdown check".
- "takeaways" must be exactly 3 bullets, starting "The Catalyst:", "The Market Reaction:" and "The LEAPS Takeaway:".
- "sections" must be exactly these 5 headings, in this order:
  1. "What Happened (The Facts)" - the news, figures and dates, cited.
  2. "Valuation & Drawdown Check" - where the stock sits versus its 52-week range (only if a source gives it) and what the news means for a 12-24 month holding horizon.
  3. "LEAPS Options & Implied Volatility Impact" - how the event moves implied volatility, vega exposure and IV crush risk, and how deep in-the-money 0.70-0.80 delta calls behave versus owning shares.
  4. "Key Risks & Catalysts Ahead" - 2-3 specific upcoming events with dates when a source gives them (earnings, regulatory rulings, product launches, macro data).
  5. "What Isn't Known Yet" - open questions the sources leave unanswered.
- Add these JSON keys: "seo_title": under 60 characters, containing the ticker and an options angle; "slug": lowercase-hyphenated; "primary_keyword": one search phrase; "long_tail_keywords": 3 longer search phrases. "meta_description" must be 145-155 characters and include the ticker and the LEAPS angle.
"""
LD_HEADS = ["What Happened", "Valuation & Drawdown", "Implied Volatility", "Risks & Catalysts"]
LD_BANNED = ["in conclusion", "it remains to be seen", "navigating the waters"]
LD_ADVICE = r"\b(?:price target|target price|you should (?:buy|sell|hold)|should buy|buy now|sell now|we recommend|strong buy|we rate)\b"
LD_PLACEHOLDER = r"\[(?!\d+\])[^\]]*\]|\bINSERT_|\bTBD\b|\bXX\b"


def ld_gate(d):
    """LeapsDesk editor brief: hard rules fail the draft, SEO sizes only warn."""
    txt = all_text(d) + " " + " ".join(str(d.get(k) or "") for k in ("seo_title", "slug", "primary_keyword"))
    heads = " | ".join(str(x.get("h", "")) for x in d.get("sections") or [])
    tk = d.get("takeaways") or []
    prob = [f"missing section '{h}'" for h in LD_HEADS if h.lower() not in heads.lower()]
    prob += [f"banned phrase '{b}'" for b in LD_BANNED if b in txt.lower()]
    prob += [f"advice language '{m}'" for m in sorted(set(re.findall(LD_ADVICE, txt, flags=re.I)))]
    prob += [f"placeholder '{m}'" for m in sorted(set(re.findall(LD_PLACEHOLDER, txt)))]
    for lab in ("The Catalyst:", "The Market Reaction:", "The LEAPS Takeaway:"):
        if not any(str(t).strip().startswith(lab) for t in tk):
            prob.append(f"takeaway '{lab}' missing")
    st, md = str(d.get("seo_title") or ""), str(d.get("meta_description") or "")
    seo = ([f"seo_title {len(st)} chars (need 1-59)"] if not 0 < len(st) < 60 else []) + \
          ([f"meta {len(md)} chars (brief wants 145-155)"] if not 145 <= len(md) <= 155 else []) + \
          ([f"long_tail_keywords {len(d.get('long_tail_keywords') or [])} (need 3)"] if len(d.get("long_tail_keywords") or []) != 3 else [])
    return ({"name": "L LeapsDesk brief", "pass": not prob, "detail": "; ".join(prob) or "structure, tone and no-advice rules met"},
            {"name": "L2 LeapsDesk SEO", "pass": not seo, "warn": True, "detail": "; ".join(seo) or f"seo_title {len(st)} chars, meta {len(md)} chars"})


def extract_json(t):
    t = re.sub(r"^```(?:json)?|```$", "", t.strip(), flags=re.M).strip()
    i, j = t.find("{"), t.rfind("}")
    if i < 0 or j < 0:
        raise ValueError("no JSON in model output")
    t = t[i : j + 1]
    try:
        return json.loads(t, strict=False)
    except json.JSONDecodeError:
        return json.loads(repair_json(t), strict=False)


def repair_json(t):
    """Escape stray quotes inside strings and drop trailing commas (common model slips)."""
    out, ins, k = [], False, 0
    while k < len(t):
        c = t[k]
        if ins and c == "\\":
            out.append(t[k:k + 2]); k += 2; continue
        if c == '"':
            if not ins:
                ins = True
            else:
                nxt = t[k + 1:].lstrip()[:1]
                if nxt and nxt not in ",:}]":
                    out.append('\\"'); k += 1; continue
                ins = False
        out.append(c); k += 1
    return re.sub(r",\s*([}\]])", r"\1", "".join(out))


def write(s, sources, feedback=None):
    src = "\n\n".join(f"[{n}] {x['publisher']} — \"{x['title']}\" ({x['date'].astimezone(ET_TZ):%b %d, %Y %H:%M} ET)\n{x['text']}" for n, x in enumerate(sources, 1))
    msgs = [{"role": "system", "content": SYSTEM.format(name=s["name"], beat=s["beat"], audience=AUDIENCE.get(s["id"], "readers"), shop=SHOP if s["id"] == "cb" else "") + (LD_BRIEF if s["id"] == "ld" else "")},
            {"role": "user", "content": f"SOURCES\n\n{src}\n\nWrite the article now: 5 sections x 3 paragraphs x 3-4 sentences."}]
    if feedback:
        msgs += [{"role": "assistant", "content": json.dumps(feedback["draft"])},
                 {"role": "user", "content": "An editor rejected this draft. Fix every problem and return the full corrected JSON, keeping 5 sections x 3 paragraphs x 3-4 short sentences:\n- " + "\n- ".join(feedback["problems"])}]
    r = api("/api/ai/chat", {"messages": msgs, "max_tokens": 3600, "temperature": 0.3 if feedback else 0.45}, timeout=180)
    try:
        return extract_json(r["text"]), r.get("usage") or {}
    except (ValueError, json.JSONDecodeError) as e:
        msgs += [{"role": "assistant", "content": r["text"]},
                 {"role": "user", "content": f"That was not valid JSON ({e}). Return the same article as one valid JSON object. Escape any double quote inside a string as \\\" or use single quotes."}]
        r = api("/api/ai/chat", {"messages": msgs, "max_tokens": 3600, "temperature": 0.2}, timeout=180)
        return extract_json(r["text"]), r.get("usage") or {}


def expand(s, sources, d):
    """Llama stops near 300 words on long JSON; grow each thin section in its own small call."""
    usage = {}
    for sec in d.get("sections") or []:
        paras = sec.get("paras") or []
        if len(" ".join(paras).split()) >= 120:
            continue
        cited = sorted({int(n) for n in re.findall(r"\[(\d+)\]", " ".join(paras)) if 0 < int(n) <= len(sources)} | {1})
        src = "\n\n".join(f"[{n}] {sources[n - 1]['publisher']}\n{sources[n - 1]['text'][:2500]}" for n in cited)
        msgs = [{"role": "system", "content": SYSTEM.split("Return ONLY")[0].format(name=s["name"], beat=s["beat"], audience=AUDIENCE.get(s["id"], "readers")) + (LD_BRIEF.split("- \"takeaways\"")[0] if s["id"] == "ld" else "")},
                {"role": "user", "content": f"SOURCES\n\n{src}\n\nArticle: {d.get('title', '')}\nSection heading: {sec.get('h', '')}\nCurrent draft: {json.dumps(paras)}\n\n"
                 "Rewrite this section as exactly 3 paragraphs. Each paragraph has 3-4 complete sentences (50-65 words) and at least one [n] citation using the numbers above. "
                 "Add concrete facts, names and figures from the sources; do not repeat other sections. Return ONLY JSON: {\"paras\": [\"...\", \"...\", \"...\"]}"}]
        try:
            r = api("/api/ai/chat", {"messages": msgs, "max_tokens": 900, "temperature": 0.4}, timeout=120)
            new = extract_json(r["text"]).get("paras") or []
            if len(" ".join(new).split()) > len(" ".join(paras).split()):
                sec["paras"] = [str(x) for x in new[:4]]
            for k, v in (r.get("usage") or {}).items():
                usage[k] = usage.get(k, 0) + (v if isinstance(v, (int, float)) else 0)
        except Exception as e:
            print(f"  expand failed: {e}")
    return d, usage


def fit_meta(t):
    t = re.sub(r"\s*\[\d+\]", "", t or "").strip()
    if len(t) <= 158:
        return t
    t = t[:155].rsplit(" ", 1)[0].rstrip(",;:-")
    return t if t.endswith(".") else t + "."


ARTICLES = {"the", "a", "an", "this", "that", "its", "their"}


def opener(p):
    """First content word of a paragraph or sentence, so 'The Federal Reserve' and 'Federal Reserve' match."""
    w = [x.replace("’", "'").removesuffix("'s") for x in re.findall(r"[A-Za-z][A-Za-z'’-]*", clean(p))[:3]]
    w = [x.lower() for x in w if x.lower() not in ARTICLES]
    return w[0] if w else ""


def opener_problems(d):
    """Paragraph indexes (section, para) whose opening repeats, and a human-readable list."""
    flagged, seen, prev, notes = [], {}, None, []
    for i, sec in enumerate(d.get("sections") or []):
        for j, p in enumerate(sec.get("paras") or []):
            k = opener(p)
            sents = [x for x in re.split(r"(?<=[.!?])\s+", clean(p)) if x.strip()]
            same_sent = any(opener(a) and opener(a) == opener(b) for a, b in zip(sents, sents[1:]))
            if k and (k == prev or seen.get(k, 0) >= 1) or same_sent:
                flagged.append((i, j))
                notes.append(f'"{k}"' + (" (back-to-back sentences)" if same_sent and not (k == prev or seen.get(k, 0)) else ""))
            if k:
                seen[k] = seen.get(k, 0) + 1
            prev = k
    return flagged, notes


def vary_openers(s, d):
    """Rewrite only the paragraphs whose opening repeats an earlier one; keep facts and citations identical."""
    flagged, _ = opener_problems(d)
    if not flagged:
        return d
    secs = d["sections"]
    used = sorted({opener(p) for sec in secs for p in sec.get("paras") or []} - {""})
    items = [{"id": n, "previous": clean(secs[i]["paras"][j - 1]) if j else "", "paragraph": secs[i]["paras"][j]} for n, (i, j) in enumerate(flagged)]
    msg = ("You are a copy editor making a news article read like a human reporter wrote it. Each paragraph below opens the same way as another paragraph "
           f"(openers already used: {', '.join(used)}). Rewrite each one so its FIRST WORD is different from all of those and from the previous paragraph, and so no two "
           "sentences in a row start with the same word. Use openers like a time phrase, a figure, an attribution, a contrast (Still, Even so, Meanwhile), a consequence, "
           "or a pronoun / short form (the company, the Fed, policymakers). Keep every fact, number, name and [n] citation exactly; do not add facts. Keep the same length.\n\n"
           + json.dumps(items, ensure_ascii=False) + '\n\nReturn ONLY JSON: {"paras": [{"id": 0, "text": "..."}, ...]}')
    try:
        r = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 2400, "temperature": 0.6}, timeout=150)
        out = {int(x["id"]): str(x["text"]) for x in extract_json(r["text"]).get("paras") or [] if "id" in x and "text" in x}
    except Exception as e:
        print(f"  opener rewrite failed: {type(e).__name__}")
        return d
    fixed = 0
    for n, (i, j) in enumerate(flagged):
        old, new = secs[i]["paras"][j], out.get(n, "")
        same_cites = set(re.findall(r"\[\d+\]", old)) <= set(re.findall(r"\[\d+\]", new))
        same_nums = numbers(new) <= numbers(old)
        prev = opener(secs[i]["paras"][j - 1]) if j else (opener(secs[i - 1]["paras"][-1]) if i else "")
        if new and same_cites and same_nums and 0.7 <= len(new) / max(1, len(old)) <= 1.4 and opener(new) not in {prev, opener(old)}:
            secs[i]["paras"][j] = new
            fixed += 1
    print(f"  varied {fixed}/{len(flagged)} repeated paragraph openings")
    return d


def phrase_problems(d):
    """4-word phrases used 4+ times and 3-word sentence starts used 3+ times, across the whole article."""
    words = re.findall(r"[a-z']+", clean(body_text(d)).lower())
    grams = {}
    for i in range(len(words) - 3):
        k = " ".join(words[i:i + 4])
        grams[k] = grams.get(k, 0) + 1
    rep = sorted((k for k, c in grams.items() if c >= 4), key=lambda k: -grams[k])
    opens = {}
    for sent in re.split(r"(?<=[.!?])\s+", clean(body_text(d))):
        k = " ".join(re.findall(r"[a-z']+", sent.lower())[:3])
        if k: opens[k] = opens.get(k, 0) + 1
    return rep, [k for k, c in opens.items() if c >= 3]


def vary_phrases(s, d):
    """Rewrite paragraphs that reuse a stock phrase or sentence start; the first use of each stays."""
    rep, rep_open = phrase_problems(d)
    if not rep and not rep_open:
        return d
    secs, seen, flagged = d["sections"], set(), []
    for i, sec in enumerate(secs):
        for j, p in enumerate(sec.get("paras") or []):
            low = " ".join(re.findall(r"[a-z']+", clean(p).lower()))
            starts = {" ".join(re.findall(r"[a-z']+", x.lower())[:3]) for x in re.split(r"(?<=[.!?])\s+", clean(p))}
            hits = [k for k in rep if k in low] + [k for k in rep_open if k in starts]
            if any(k in seen for k in hits):
                flagged.append((i, j, [k for k in hits if k in seen]))
            seen |= set(hits)
    if not flagged:
        return d
    items = [{"id": n, "avoid": hs, "paragraph": secs[i]["paras"][j]} for n, (i, j, hs) in enumerate(flagged)]
    msg = ("You are a copy editor making a news article read like a human reporter wrote it. Each paragraph below repeats wording already used earlier in the "
           "article. Rewrite each one so it does NOT contain any phrase in its \"avoid\" list and no sentence starts with those words. Say the same thing in fresh, "
           "plain words: use a pronoun or short name instead of repeating a full name, and replace filler links like \"as a result\" or \"this has led to\" with a "
           "specific verb. Keep every fact, number, name and [n] citation exactly; do not add facts. Keep the same length and keep the first word different from "
           "the original's first word only if needed.\n\n"
           + json.dumps(items, ensure_ascii=False) + '\n\nReturn ONLY JSON: {"paras": [{"id": 0, "text": "..."}, ...]}')
    try:
        r = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 3000, "temperature": 0.6}, timeout=150)
        out = {int(x["id"]): str(x["text"]) for x in extract_json(r["text"]).get("paras") or [] if "id" in x and "text" in x}
    except Exception as e:
        print(f"  phrase rewrite failed: {type(e).__name__}")
        return d
    fixed = 0
    for n, (i, j, hs) in enumerate(flagged):
        old, new = secs[i]["paras"][j], out.get(n, "")
        low = " ".join(re.findall(r"[a-z']+", clean(new).lower()))
        same_cites = set(re.findall(r"\[\d+\]", old)) <= set(re.findall(r"\[\d+\]", new))
        if new and same_cites and numbers(new) <= numbers(old) and 0.7 <= len(new) / max(1, len(old)) <= 1.4 and not any(k in low for k in hs):
            secs[i]["paras"][j] = new
            fixed += 1
    print(f"  rephrased {fixed}/{len(flagged)} paragraphs with repeated wording")
    return d


def neutral_heading(h):
    """Gate 6 bans first person in headings too, so a stock heading the model writes from habit never costs a whole article."""
    h = re.sub(r"\bwhat (?:we|I) (?:still )?(?:don['’]t|do not) (?:yet )?know(?: yet)?\b", "What isn't known yet", str(h), flags=re.I)
    return re.sub(r"\bwhat (?:we|I) (?:do )?know\b", "What is known", h, flags=re.I)


def polish(s, d):
    """Mechanical fixes the model keeps missing, so QC judges the writing, not the formatting."""
    m = fit_meta(d.get("meta_description"))
    if len(m) < 110:
        m = fit_meta(" ".join(x for x in [d.get("dek", "")] + list(d.get("takeaways") or []) if x))
    d["meta_description"] = m
    for sec in d.get("sections") or []:
        sec["paras"] = [re.sub(r"\b(In conclusion|In summary|To sum up|Overall),\s*(\w)", lambda k: k.group(2).upper(), str(p)) for p in sec.get("paras") or []]
    fix_headline(d)
    d["title"] = recase(d.get("title", ""))
    for sec in d.get("sections") or []:
        sec["h"] = recase(neutral_heading(sec.get("h", "")))
    return vary_openers(s, vary_openers(s, vary_phrases(s, vary_phrases(s, d))))


ACRONYMS = ["US", "U.S.", "UK", "EU", "GDP", "CPI", "ETF", "ETFs", "SEC", "CFTC", "IRS", "IPO", "AI", "CEO", "CFO", "DeFi", "NFT", "NFTs", "BTC", "ETH", "XRP", "SOL", "USDC", "USDT", "FOMC", "Fed", "Federal Reserve", "Treasury", "Congress", "Senate", "Nasdaq", "S&P"]


def recase(t):
    """Sentence-case output from the model drops acronyms and proper nouns ("us economic data", "Gdp"); put them back."""
    for a in ACRONYMS:
        t = re.sub(rf"(?<![\w.]){re.escape(a)}(?![\w])", a, t, flags=re.I)
    return t[:1].upper() + t[1:]


def fix_headline(d):
    """Headlines outside 45-110 characters fail schema; ask for a better one instead of rewriting the article."""
    for _ in range(2):
        n = len(d.get("title", ""))
        if 45 <= n <= 110:
            return d
        want = "a full headline of 55-90 characters: subject + verb + the key fact or number" if n < 45 else "a shorter headline of 60-95 characters that keeps the subject, verb and key fact"
        try:
            r = api("/api/ai/chat", {"messages": [{"role": "user", "content": f"Rewrite this news headline as {want}, sentence case, no clickbait, only facts from the summary." + (f" Keep the words '{d['focus_keyword']}' in the first 60 characters." if d.get("focus_keyword") else "") + f" Return only the headline.\nHeadline: {d.get('title', '')}\nSummary: {d.get('dek', '')} {' '.join(d.get('takeaways') or [])}"}], "max_tokens": 60, "temperature": 0.3}, timeout=60)
            t = re.sub(r"\s*\[\d+\]", "", r["text"]).strip().strip('"').strip()
            kw = d.get("focus_keyword", "")
            if 45 <= len(t) <= 110 and (not kw or toks(kw) <= toks(t[:70]) or not toks(kw) <= toks(d.get("title", "")[:70])):
                d["title"] = recase(t)
        except Exception as e:
            print(f"  headline fix failed: {e}")
    return d


def fix_schema(d):
    """Final title/meta lengths, run after keyword_lead so a good article is never lost to a character count."""
    m = fit_meta(d.get("meta_description"))
    if len(m) < 110:
        parts = [m] if m else []
        for x in [d.get("dek", "")] + list(d.get("takeaways") or []) + [clean(p) for sec in d.get("sections") or [] for p in (sec.get("paras") or [])[:1]]:
            x = re.sub(r"\s*\[\d+\]", "", x or "").strip()
            if x and x.lower() not in " ".join(parts).lower():
                parts.append(x if x.endswith((".", "!", "?")) else x + ".")
            if len(" ".join(parts)) >= 120:
                break
        m = fit_meta(" ".join(parts))
    d["meta_description"] = m
    return fix_headline(d)


FOREIGN = r"[£€¥₹]|\b(?:crores?|lakhs?|Rs\.?|INR|GBP|EUR|JPY|CNY|AED|euros?|pounds sterling|yen|yuan|dirhams?)\b"


def simplify(s, d):
    """Split long sentences in the paragraphs that drag readability down; facts and citations stay."""
    flagged = [(i, j) for i, sec in enumerate(d.get("sections") or []) for j, p in enumerate(sec.get("paras") or [])
               if (lambda f: f[0] < 40 or f[1] > 22)(flesch(clean(p)))]
    if not flagged:
        return d
    items = [{"id": n, "paragraph": d["sections"][i]["paras"][j]} for n, (i, j) in enumerate(flagged[:10])]
    msg = ("You are a copy editor. Rewrite each paragraph in plain news English: split every sentence longer than 20 words into two, prefer short common words, "
           "keep every fact, number, name and [n] citation exactly, add nothing, keep about the same length.\n\n"
           + json.dumps(items, ensure_ascii=False) + '\n\nReturn ONLY JSON: {"paras": [{"id": 0, "text": "..."}, ...]}')
    try:
        r = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 2400, "temperature": 0.3}, timeout=150)
        out = {int(x["id"]): str(x["text"]) for x in extract_json(r["text"]).get("paras") or [] if "id" in x and "text" in x}
    except Exception as e:
        print(f"  simplify failed: {type(e).__name__}")
        return d
    for n, (i, j) in enumerate(flagged[:10]):
        new = out.get(n)
        old = d["sections"][i]["paras"][j]
        if new and numbers(new) <= numbers(old) and len(new.split()) >= 0.8 * len(old.split()):
            d["sections"][i]["paras"][j] = new
    return d


def repair(s, d, sources, fails):
    """Targeted fixes for the gates a whole rewrite tends to break again: length, readability, style, currency, schema."""
    names = {x["name"][0] for x in fails}
    if "C" in names:
        for sec in d.get("sections") or []:
            sec["paras"] = [" ".join(x for x in re.split(r"(?<=[.!?])\s+", str(p)) if not re.search(FOREIGN, x)) for p in sec.get("paras") or []]
        d["takeaways"] = [x for x in d.get("takeaways") or [] if not re.search(FOREIGN, x)]
    if "5" in names:
        if len(body_text(d).split()) < 560 and len(d.get("sections") or []) >= 3:
            d = expand(s, sources, d)[0]
        d = simplify(s, d)
    if names & {"5", "6", "C"}:
        d = vary_openers(s, vary_phrases(s, d))
    return fix_schema(d)


def draft(s, sources, feedback=None):
    d, usage = write(s, sources, feedback)
    if len(d.get("sections") or []) >= 3 and len(body_text(d).split()) < 560:
        d, u2 = expand(s, sources, d)
        usage = {k: usage.get(k, 0) + u2.get(k, 0) for k in set(usage) | set(u2) if isinstance(usage.get(k, 0), (int, float))}
    return polish(s, d), usage


# ---------- QC ----------
def all_text(d):
    parts = [d.get("title", ""), d.get("dek", "")] + list(d.get("takeaways") or [])
    for sec in d.get("sections") or []:
        parts += [sec.get("h", "")] + list(sec.get("paras") or [])
    t = d.get("table") or {}
    for r in t.get("rows") or []:
        parts += [str(c) for c in r]
    return "\n".join(parts)


def body_text(d):
    return "\n".join(p for sec in d.get("sections") or [] for p in sec.get("paras") or [])


def clean(t):
    return re.sub(r"\[\d+\]", "", t)


def numbers(t):
    out = set()
    for m in re.finditer(r"(?<![\w.])\$?\d[\d,]*(?:\.\d+)?%?", clean(t)):
        raw = m.group(0).lstrip("$").rstrip("%").replace(",", "")
        try:
            v = float(raw)
        except ValueError:
            continue
        if v.is_integer() and 0 <= v <= 10:
            continue
        out.add(raw.rstrip("0").rstrip(".") if "." in raw else raw)
    return out


def syllables(w):
    w = w.lower()
    n = len(re.findall(r"[aeiouy]+", w))
    if w.endswith("e") and not w.endswith("le") and n > 1:
        n -= 1
    return max(1, n)


def flesch(t):
    sents = [x for x in re.split(r"(?<=[.!?])\s+", t) if re.search(r"[A-Za-z]", x)]
    words = re.findall(r"[A-Za-z][A-Za-z'-]*", t)
    if not sents or not words:
        return 0, 0
    asl = len(words) / len(sents)
    return round(206.835 - 1.015 * asl - 84.6 * sum(map(syllables, words)) / len(words), 1), round(asl, 1)


def shingles(t, n=8):
    w = re.findall(r"[a-z0-9']+", clean(t).lower())
    return {" ".join(w[i : i + n]) for i in range(len(w) - n + 1)}


HINTS = {"3": "Remove or correct every number listed; use only figures printed in the sources.",
         "4": "Rewrite in your own words; do not reuse source phrasing.",
         "5": "Body must be 650-900 words: 5 sections x 3 paragraphs x 3-4 sentences, each sentence under 22 words.",
         "6": "Remove the flagged words and keep a neutral, cited tone. Never repeat a phrase or reuse a sentence opening; each paragraph must add a new fact, name, number or consequence, not restate the last one.",
         "C": "Write money only in US dollars as the sources state it. Delete every rupee/pound/euro/yen figure and any crore/lakh wording instead of converting it.",
         "L": "Follow the LeapsDesk house rules exactly: the 5 required section headings, the 3 labelled takeaways, no advice or price targets, no banned phrases, and delete every bracketed placeholder or invented option/IV figure.",
 "8": "title 50-95 chars as a full news headline (subject, verb, key fact), meta_description 120-155 characters, 4-6 sections."}


def qc(s, d, sources):
    g = []
    add = lambda name, ok, detail="": g.append({"name": name, "pass": bool(ok), "detail": detail})
    hours = int(s["range_hours"])
    oldest = min(x["date"] for x in sources)
    add("1 Freshness", (NOW - oldest).total_seconds() <= hours * 3600, f"oldest source {round((NOW - oldest).total_seconds() / 3600, 1)}h old, limit {hours}h")
    pubs = sorted({x["publisher"] for x in sources if not x.get("data")})
    official = [x["publisher"] for x in sources if x.get("official")]
    # an official release (SEC, Fed, BLS...) is the source of record itself, so it stands without three reprints of it
    add("2 Independent sources", len(pubs) >= 3 or bool(official),
        f"official primary document: {official[0]}; {len(pubs)} publishers" if official else f"{len(pubs)} publishers: {', '.join(pubs)}")
    corpus = " ".join(x["title"] + " " + x["text"] for x in sources)
    src_nums = numbers(corpus)
    src_flat = corpus.replace(",", "")
    bad = sorted(n for n in numbers(all_text(d)) if n not in src_nums and n not in src_flat)
    add("3 Facts match sources", not bad, "unsourced numbers: " + ", ".join(bad[:12]) if bad else "every number appears in a source")
    sh, src_sh = shingles(body_text(d)), shingles(corpus)
    ov = len(sh & src_sh) / max(1, len(sh))
    add("4 Original wording", ov < 0.15, f"{round(ov * 100, 1)}% of 8-word runs match sources (limit 15%)")
    fk, asl = flesch(clean(body_text(d)))
    wc = len(re.findall(r"\w+", clean(body_text(d))))
    add("5 Readability", fk >= 30 and asl <= 26 and wc >= 550, f"Flesch {fk}, avg sentence {asl} words, {wc} words")
    low = all_text(d).lower()
    hype = [h for h in HYPE if h in low]
    nocite = [sec.get("h", "?") for sec in d.get("sections") or [] if not re.search(r"\[\d+\]", " ".join(sec.get("paras") or []))]
    badcite = sorted({int(n) for n in re.findall(r"\[(\d+)\]", all_text(d)) if not 1 <= int(n) <= len(sources)})
    fp = re.findall(r"\b(I|we|We|our|Our|my|My|us)\b", clean(all_text(d)))
    prob = ([f"hype: {', '.join(hype)}"] if hype else []) + ([f"no citation in: {'; '.join(nocite)}"] if nocite else []) + \
           ([f"citations to missing sources: {badcite}"] if badcite else []) + ([f"first person: {', '.join(sorted(set(fp)))}"] if fp else [])
    rep, rep_open = phrase_problems(d)
    para_rep = opener_problems(d)[1]
    if len(para_rep) >= 2:
        prob.append(f"paragraphs keep opening with the same word: {', '.join(para_rep[:6])}")
    prob += ([f"repeated phrases: {'; '.join(rep[:5])}"] if rep else []) + ([f"sentences keep starting with: {'; '.join(rep_open[:5])}"] if rep_open else [])
    add("6 Editorial style", not prob, "; ".join(prob) or "neutral, cited, no hype")
    md, title = d.get("meta_description") or "", d.get("title") or ""
    secs = d.get("sections") or []
    schema_prob = ([f"meta description {len(md)} chars (70-160)"] if not 70 <= len(md) <= 160 else []) + \
                  ([f"title {len(title)} chars (need 45-110, a full news headline with subject, verb and the key fact)"] if not 45 <= len(title) <= 110 else []) + \
                  (["needs 4+ sections"] if len(secs) < 4 else []) + (["needs 3+ takeaways"] if len(d.get("takeaways") or []) < 3 else [])
    txt = all_text(d)
    indian = re.findall(r"\b(?:crores?|lakhs?|Rs\.?|INR)\b|₹", txt)
    foreign = re.findall(r"[£€¥]|\b(?:GBP|EUR|JPY|CNY|AED|euros?|pounds sterling|yen|yuan|dirhams?)\b", txt)
    cur_prob = ([f"Indian currency/number format: {', '.join(sorted(set(indian)))}"] if indian else []) + \
               ([f"non-US currency: {', '.join(sorted(set(foreign)))}"] if foreign else [])
    add("C Currency (US readers)", not cur_prob, "; ".join(cur_prob) or "money in US dollars")
    add("8 Schema and metadata", not schema_prob, "; ".join(schema_prob) or f"title {len(title)} chars, meta {len(md)} chars, {len(secs)} sections")
    if s["id"] == "ld":
        g.extend(ld_gate(d))
    return g


# ---------- images ----------
PEOPLE = r"\b(person|people|man|men|woman|women|child|children|kid|crowd|worker|workers|employee|executive|ceo|founder|trader|investor|businessman|businesswoman|face|faces|expression|smiling|portrait|hand|hands|someone|team|staff|customer|shopper|user|he|she|his|her|their)\b"
STYLE = ("Award-winning editorial magazine-cover photograph, wide 16:9 frame, one bold hero subject large and centred, filling the middle of the frame, "
         "tack-sharp focus on the subject with soft background bokeh, dramatic cinematic lighting (golden hour, rim light or moody spotlight), "
         "rich vivid saturated colour with strong contrast, clean uncluttered composition, shot on a full-frame camera, 50mm, realistic textures. "
         "Empty, deserted, no pedestrians: no humans, no faces, no hands. No text, no letters, no numbers, no logos, no screens showing writing, no watermark, "
         "no coins, tokens, banknotes, cards or currency symbols.")
IMG_CHECK = ('Inspect this image for a news article headlined "{t}". Answer ONLY JSON: {{"people": true/false (any human, face, hand or body part), '
             '"cartoon": true/false (illustration, cartoon, 3D render, painting or plastic AI look instead of a real photograph), '
             '"text": true/false (any readable letters, words, numbers or logos), "distorted": true/false (warped, melted or impossible objects), '
             '"relevance": 1-5 (5 = shows the actual subject of the story, e.g. the named company\'s building or product, the named place, the real object involved; '
             '3 = a generic symbol of the industry; 1 = unrelated, or a literal pun on words in the headline such as a green envelope for a US green card), '
             '"appeal": 1-5 (how striking and eye-catching it is: bold clear subject, vivid colour, dramatic light; 1 = dull, dark, blurry or cluttered), '
             '"centered": true/false (the main subject sits clearly in the middle of the frame, not cut off at an edge), "describe": "one short sentence"}}')


def scene(d, avoid=""):
    """Art-direct a people-free, photographable scene for the story (objects, places, buildings, products)."""
    msg = (f"Headline: {d.get('title', '')}\nSummary: {d.get('dek', '')}\nWriter's idea: {d.get('image_prompt', '')}\n{avoid}\n\n"
           "First decide what this story is actually about in the real world (the named company, institution, place, product or event) and what a "
           "reader would picture for it. Show THAT literally, never a pun on the words in the headline (a US green card story is the US immigration "
           "office building seen from a low angle, not a green envelope; statues count as people, so never a statue; an Alphabet earnings story is Google's headquarters, not a helicopter). "
           "Describe ONE real-world scene a news photographer could shoot to illustrate this story, in 25-45 words. "
           "Make it a striking, scroll-stopping image a magazine would put on its cover: ONE bold, instantly readable hero subject "
           "(a symbolic object, product, machine, building or landmark) shown large in the centre of the frame, with a surprising "
           "angle or visual metaphor, dramatic light and vivid colour. Never a dull, dim or generic office, desk or diner scene. NO people of any kind, and avoid anything that carries writing: no signs, billboards, screens, "
           "documents, newspapers, charts or packaging. Never coins, tokens, banknotes, medals, badges, cards, price tags or currency symbols: "
           "image generators always engrave letters and numbers on them. For money, crypto or markets show a text-free subject instead "
           "(a landmark building, trading-floor architecture, a vault door, server racks glowing in the dark, a power grid, a harbour of "
           "container ships, gold bars stacked plain and unmarked, a storm over a city skyline). "
           "Be concrete about the subject, its colours, the light and the camera angle. Return only the description.")
    try:
        t = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 120, "temperature": 0.7}, timeout=60)["text"]
    except Exception:
        t = ""
    t = re.sub(PEOPLE, "", t.strip().strip('"'), flags=re.I)
    return re.sub(r"\s{2,}", " ", t) or "A city skyline of glass towers under a dramatic storm sky at dusk, one tower lit gold in the centre of the frame"


def check_image(d, b64):
    """Vision QC: returns (hard, soft, verdict). Hard faults (people, cartoon, distorted) rule an image out;
    soft ones (stray text, weak relevance) only lower its rank."""
    try:
        v = extract_json(api("/api/ai/vision", {"prompt": IMG_CHECK.format(t=d.get("title", "").replace('"', "'")), "image": b64}, timeout=90)["text"])
    except Exception as e:
        return [f"vision check failed ({type(e).__name__})"], [], {}
    hard = [k for k in ("people", "cartoon", "distorted") if v.get(k) is True]
    soft = ["text"] if v.get("text") is True else []
    rel = int(v.get("relevance") or 0)
    if rel < 4:
        soft.append(f"off-topic ({rel}/5)")
    if int(v.get("appeal") or 0) and int(v.get("appeal") or 0) < 3:
        soft.append(f"dull ({v.get('appeal')}/5)")
    if v.get("centered") is False:
        soft.append("subject off-centre")
    return hard, soft, v


FREE_LICENSE = re.compile(r"^(cc0|cc by(-sa)?( \d\.\d)?|public domain|pd\b)", re.I)


def wiki_json(url):
    return json.loads(http(url, timeout=20))


def named_person(d):
    """The one real, named person a story is mainly about, or "" when it isn't about a person."""
    msg = ("Who is the single real, named person this news story is mainly about? Reply with only their full name "
           f"as it appears on Wikipedia, or NONE if the story is about a company, market or policy rather than a person.\n\n"
           f"Title: {d.get('title', '')}\nSummary: {d.get('dek', '')}")
    try:
        t = api("/api/ai/chat", {"messages": [{"role": "user", "content": msg}], "max_tokens": 20, "temperature": 0}, timeout=60)["text"]
    except Exception:
        return ""
    t = t.strip().strip('."\'').split("\n")[0].strip()
    text = (d.get("title", "") + " " + body_text(d)).lower()
    surname = t.split()[-1].lower() if t else ""
    return t if t.upper() != "NONE" and 1 < len(t.split()) <= 4 and surname in text else ""


def face_focus(raw):
    """Where the face sits in a photo, as a fraction of its height (eyes line), from the vision model; None if unknown."""
    try:
        import io
        from PIL import Image, ImageOps
        im = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
        im.thumbnail((768, 768))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=85)
        q = ('Answer ONLY JSON: {"eyes_y": number} where eyes_y is how far down the image the main person\'s eyes are, '
             'as a fraction of the image height (0 = top edge, 1 = bottom edge).')
        y = float(extract_json(api("/api/ai/vision", {"prompt": q, "image": base64.b64encode(buf.getvalue()).decode()}, timeout=90)["text"])["eyes_y"])
        return y if 0.05 <= y <= 0.95 else None
    except Exception as e:
        print(f"  face focus unknown ({type(e).__name__})")
        return None


def crop_wide(raw, ratio=16 / 9, top=0.25, focus=None):
    """Crop a photo to 16:9, keeping the upper part (where faces are) the way the
    site's object-position 50% 25% does, so email clients without object-fit get
    the same frame. Returns the input unchanged if Pillow is missing or it fails."""
    try:
        import io
        from PIL import Image, ImageOps
        im = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
        w, h = im.size
        if abs(w / h - ratio) < 0.02:
            return raw
        if w / h < ratio:
            nh = round(w / ratio)
            # with a known eye line, put it 40% down the frame so the whole face, chin included, stays in
            y = round((h - nh) * top) if focus is None else min(max(round(focus * h - 0.4 * nh), 0), h - nh)
            im = im.crop((0, y, w, y + nh))
        else:
            nw = round(h * ratio)
            x = (w - nw) // 2
            im = im.crop((x, 0, x + nw, h))
        if im.width > 1280:
            im = im.resize((1280, round(1280 / ratio)), Image.LANCZOS)
        out = io.BytesIO()
        im.save(out, "JPEG", quality=86, optimize=True)
        return out.getvalue()
    except Exception as e:
        print(f"  crop skipped: {e}")
        return raw


def person_photo(d):
    """A freely licensed Wikimedia Commons portrait of the story's main person, with its credit, or None.
    Only Commons files under CC0, CC BY, CC BY-SA or public domain qualify; fair-use and non-free files never do."""
    name = named_person(d)
    if not name:
        return None
    try:
        sm = wiki_json("https://en.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(name.replace(" ", "_")))
        src = (sm.get("originalimage") or {}).get("source", "")
        if sm.get("type") != "standard" or "/wikipedia/commons/" not in src:
            print(f"  person photo: {name}: no free Commons portrait")
            return None
        fname = urllib.parse.unquote(src.split("?")[0].rsplit("/", 1)[-1])
        q = urllib.parse.urlencode({"action": "query", "format": "json", "prop": "imageinfo", "titles": "File:" + fname,
                                    "iiprop": "url|extmetadata", "iiurlwidth": 1280})
        ii = next(iter(wiki_json("https://en.wikipedia.org/w/api.php?" + q)["query"]["pages"].values()))["imageinfo"][0]
        md = {k: strip_tags(str((v or {}).get("value", ""))) for k, v in (ii.get("extmetadata") or {}).items()}
        lic = md.get("LicenseShortName", "")
        if not FREE_LICENSE.match(lic) or md.get("NonFree", "").lower() == "true":
            print(f"  person photo: {name}: license '{lic}' not free")
            return None
        raw = http(ii.get("thumburl") or ii["url"], timeout=30)
        if not 1000 < len(raw) < 1_900_000:
            print(f"  person photo: {name}: file size {len(raw) // 1024} KB out of range")
            return None
    except Exception as e:
        print(f"  person photo: {name}: lookup failed ({type(e).__name__}: {str(e)[:80]})")
        return None
    credit = {"person": name, "author": (md.get("Artist") or "Unknown")[:120], "license": lic, "license_url": md.get("LicenseUrl", ""),
              "source_url": ii.get("descriptionurl", "")}
    print(f"  person photo: {name}: {lic} by {credit['author']}")
    return raw, credit


def make_image(s, d, tries=6, want_rel=4):
    """Generate, inspect with a vision model, and retry with a new scene until a clean photo that clearly fits the story
    (relevance >= want_rel) passes; an off-topic try steers the next scene toward the story's own subject.
    Returns (id, bytes, tries, problems, verdict, status) where status is pass, warn (best usable try) or fail."""
    avoid, best, ontopic = "", None, ""
    for n in range(1, tries + 1):
        prompt = scene(d, avoid)
        try:
            r = api("/api/ai/image", {"prompt": (prompt + ". " + STYLE)[:900]}, timeout=120)
        except Exception as e:
            print(f"  image try {n}: generation error {getattr(e, 'code', type(e).__name__)}")
            avoid = "Choose a simpler, different subject."
            time.sleep(5 * n)  # the image model 500s under load; give it a moment before the next try
            continue
        hard, soft, v = check_image(d, r["image"])
        why = hard + soft
        print(f"  image try {n}: {'pass' if not why else 'reject ' + ', '.join(why)} | {v.get('describe', '')[:90]}")
        rel = int(v.get("relevance") or 0)
        rank = (not hard, not soft, rel >= want_rel, rel * 2 + int(v.get("appeal") or 0))
        if best is None or rank > best[0]:
            best = (rank, r["image"], why, v, prompt, "fail" if hard else "warn" if soft else "pass")
        if not why and rel >= want_rel:
            break
        if rel >= want_rel and not hard:
            ontopic = v.get("describe", "") or ontopic  # remember a subject that fits; later tries reframe it instead of swapping it
        fixes = []
        if rel < want_rel and ontopic:
            # swapping subjects to dodge signage is what kept landing on generic, off-topic scenes
            fixes.append(f"it scored {rel}/5 for fitting this story; go back to this subject, which fitted: {ontopic[:160]}")
        elif rel < want_rel:
            fixes.append(f"it scored {rel}/5 for fitting this story, so choose a different subject that a reader would connect to THIS story at a glance "
                         "(the specific company, institution, place, product or event in the headline), not a generic symbol of the industry")
        if "text" in why and (rel >= want_rel or ontopic):
            fixes.append("it had readable lettering or numbers on it; keep the same subject but frame it so no sign, inscription, screen or label is in shot: "
                         "a tight crop of columns, stonework, a dome or a facade texture, a low angle against the sky, or a dusk silhouette, with every sign outside the frame")
        elif "text" in why:
            fixes.append("it had readable lettering or numbers on it, so choose a subject that carries no writing at all by nature (architecture, landscape, machinery, weather, light)")
        if "cartoon" in why:
            fixes.append("it looked like a 3D render, so choose a real place or object a photographer could shoot on location")
        rest = [w for w in why if w != "text" and w != "cartoon" and not w.startswith("off-topic")]
        if rest:
            fixes.append(f"it was rejected for: {', '.join(rest)}")
        avoid = f"A previous image showed: {v.get('describe', 'an unrelated scene')}. Fix this: " + "; ".join(fixes) + "." if fixes else ""
    if not best:
        raise RuntimeError(f"image generation failed {tries} times")
    _, b64, why, v, prompt, status = best
    raw = crop_wide(base64.b64decode(b64), top=0.5)  # centred 16:9 so the email frame shows the whole subject
    iid = api("/api/images", raw=raw, ctype="image/jpeg")["id"]
    d["image_prompt"], d["image_check"] = prompt, {"tries": n, "problems": why, **v}
    return iid, len(raw), n, why, v, status


# ---------- cycle ----------
def slugify(t):
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", t.lower())).strip("-")[:80]


def due(s, today, force):
    # news as it comes: write whenever a new story breaks; ppd is only a daily safety ceiling
    return int(s["ppd"]) - today


def run_site(s, args):
    rec = api(f"/api/recent?site={s['id']}")
    need = due(s, rec["today"], args.force)
    if need <= 0:
        return f"on schedule ({rec['today']}/{s['ppd']} today)"
    items = gather(s)
    prim = primary_candidates(s, rec["recent"], items)
    # a news cluster about the same release as an official document is folded into that document's story
    news = [c for c in cluster(items, rec["recent"]) if not any(related(c["seed"], p["seed"]) for p in prim)]
    cl = rank_by_demand(prim + news)
    if prim:
        print(f"  {len(prim)} fresh official document(s): " + " | ".join(p["items"][0]["title"][:60] for p in prim))
    print(f"  {len(items)} fresh items, {len(cl)} candidate stories (official or 3+ publishers), {len(trending())} trending searches today")
    if not cl:
        return f"no qualifying story ({len(items)} items, no fresh official document and none with 3+ publishers that isn't already covered)"
    writes, done, goal = 0, [], min(need, 2)  # depth over volume: at most two deep stories per site per cycle
    for c in cl[:8]:  # thin stories are skipped free; up to three good posts and five writes per site per cycle (Workers AI free budget)
        sources = build_sources(c)
        # Google News items only corroborate; at least two sources need readable article text
        official = any(x.get("official") for x in sources)
        if not official and (sum(x["full"] for x in sources) < 2 or sum(len(x["text"]) for x in sources) < 1200):
            print(f"  skip: source text too thin ({sum(x['full'] for x in sources)} readable)")
            continue
        try:
            od = own_data(s, sources)
        except Exception as e:
            od = None
            print(f"  own data unavailable: {type(e).__name__}")
        if od:
            sources.append(od)
        dem = c["demand"]
        print(f"  story: {sources[0]['title'][:90]} | {len(sources)} sources | score {c['score']} | qualified {c['since_h']}h ago")
        print(f'  demand: +{dem["boost"]} keyword "{dem["keyword"]}" trend "{dem["trend"]}" ~{dem["traffic"]} | {len(dem["related"])} autocomplete')
        if args.dry:
            return "dry run: " + sources[0]["title"][:120]
        if writes == 5 or len(done) >= goal:
            break
        writes += 1
        try:
            d, usage = draft(s, sources)
            if len(d.get("sections") or []) < 3 or len(body_text(d).split()) < 350:
                print("  stub draft, writing again")
                d, usage = draft(s, sources)
            d = fix_schema(keyword_lead(d, dem))
        except Exception as e:
            print(f"  write failed, next story: {type(e).__name__}: {str(e)[:120]}")
            continue
        gates = qc(s, d, sources)
        tries = 1
        fails = [x for x in gates if not x["pass"] and not x["name"].startswith(("1", "2"))]
        words1 = len(body_text(d).split())
        # cheap targeted repair first: most losses are length, readability, style or schema, which a full rewrite tends to break again
        if fails and not any(x["name"][0] in "34" for x in fails):
            try:
                d2 = repair(s, json.loads(json.dumps(d)), sources, fails)
                g2 = qc(s, d2, sources)
                if sum(x["pass"] for x in g2) >= sum(x["pass"] for x in gates):
                    d, gates = d2, g2
                    fails = [x for x in gates if not x["pass"] and not x["name"].startswith(("1", "2"))]
                    print(f"  repaired, {len(fails)} gate(s) left")
            except Exception as e:
                print(f"  repair failed: {type(e).__name__}")
        # up to two rewrites, each fed only the problems still left
        while fails and tries < 3:
            # a stub draft anchors the model if fed back, so rewrite those from scratch
            fb = None if len(body_text(d).split()) < 350 else {"draft": d, "problems": [f"{x['name']}: {x['detail']}. {HINTS.get(x['name'][0], '')}" for x in fails]}
            try:
                d2, usage = draft(s, sources, fb)
                d2 = fix_schema(keyword_lead(d2, dem))
                g2 = qc(s, d2, sources)
                f2 = [x for x in g2 if not x["pass"] and not x["name"].startswith(("1", "2"))]
                if f2 and not any(x["name"][0] in "34" for x in f2):
                    d2 = repair(s, d2, sources, f2)
            except Exception as e:
                print(f"  redraft failed: {type(e).__name__}")
                d2 = d
            g2 = qc(s, d2, sources)
            tries += 1
            if sum(x["pass"] for x in g2) >= sum(x["pass"] for x in gates):
                d, gates = d2, g2
            fails = [x for x in gates if not x["pass"] and not x["name"].startswith(("1", "2"))]
        ok = all(x["pass"] for x in gates)
        image_id = None
        if ok:
            pp = person_photo(d)
            if pp:
                try:
                    cropped = crop_wide(pp[0], focus=face_focus(pp[0]))
                    image_id = api("/api/images", raw=cropped, ctype="image/png" if cropped[:4] == b"\x89PNG" else "image/jpeg")["id"]
                except Exception as e:
                    print(f"  person photo upload failed ({type(e).__name__}), using a generated scene")
                    pp = None
            if pp:
                raw, credit = pp
                d["image_credit"], d["image_alt"] = credit, credit["person"]
                gates.insert(6, {"name": "7 Image", "pass": True, "detail": f"Licensed photo of {credit['person']} from Wikimedia Commons ({credit['license']}, {credit['author']}), {len(raw) // 1024} KB"})
            else:
                try:
                    image_id, size, n, why, v, status = make_image(s, d)
                    seen = f"vision check: {v.get('describe', 'no description')} relevance {v.get('relevance', '?')}/5, {n} tr{'y' if n == 1 else 'ies'}"
                    if status == "fail":
                        gates.insert(6, {"name": "7 Image", "pass": False, "detail": f"rejected after {n} tries ({', '.join(why)}); {seen}"})
                        ok = False
                    elif status == "warn":
                        gates.insert(6, {"name": "7 Image", "pass": True, "warn": True, "detail": f"Best of {n} tries, no people, minor issue: {', '.join(why)}; {seen}"})
                    else:
                        gates.insert(6, {"name": "7 Image", "pass": True, "detail": f"Photo, no people, no text, not cartoon ({size // 1024} KB); {seen}"})
                except Exception as e:
                    gates.insert(6, {"name": "7 Image", "pass": False, "detail": f"image failed: {e}"})
                    ok = False
        else:
            gates.insert(6, {"name": "7 Image", "pass": False, "detail": "skipped: text failed QC"})
        gates.append(demand_gate(d, dem))
        gates.append({"name": "9 Human approval", "pass": False, "warn": True, "detail": "waiting for an editor"})
        d["log"] = [[NOW.isoformat(), "Published."]]
        srcs = [{"name": x["publisher"], "url": x["url"], "title": x["title"], "date": x["date"].isoformat()} for x in sources]
        failed = [x["name"] for x in gates if not x["pass"] and not x.get("warn")]
        res = api("/api/drafts", {"site": s["id"], "slug": slugify((d.get("slug") if s["id"] == "ld" else "") or d.get("title", "story")), "title": d.get("title", "Untitled"), "dek": d.get("dek", ""),
                                 "status": "pending_review" if ok else "rejected_qc", "data": d, "image_id": image_id, "sources": srcs,
                                 "topic_key": " ".join(sorted(c["seed"]))[:300],
                                 "qc": {"gates": gates, "score": c["score"], "demand": dem, "tries": tries, "words_first": words1, "usage": usage},
                                 "note": "" if ok else "failed: " + ", ".join(failed)})
        print(f"  -> draft #{res['id']} {res['status']}")
        if ok:
            done.append(f"{'published' if res['status'] == 'published' else 'drafted for review'} #{res['id']}: {d.get('title', '')[:90]}")
    if done:
        return " | ".join(done)
    return "attempted, drafts failed QC (see rejected_qc)" if writes else "no story with enough readable source text"


def gnews_ranks(n=60):
    """Google News blocks Cloudflare IPs, so the Worker hands its Google News rank checks to this run
    (plus a share of the Bing checks, which the Worker's cron alone can't get through): fetch each RSS
    search here and post the raw XML back; the Worker does the matching and storing."""
    jobs = api("/api/rank-jobs?n=%d&engines=gnews,bingnews,bingweb" % n).get("jobs", [])
    results = []
    for j in jobs:
        r = {"site": j["site"], "query": j["query"], "engine": j.get("engine", "gnews")}
        for wait in (5, 15, None):  # Google rate-limits the shared Actions IP with 503/429; back off and retry
            r.pop("error", None)
            try:
                r["xml"] = http(j["url"], headers={"Accept": "application/rss+xml,text/xml"}, timeout=15).decode("utf-8", "replace")[:400000]
                break
            except urllib.error.HTTPError as e:
                r["error"] = f"HTTP {e.code}"
                if e.code not in (429, 503) or wait is None:
                    break
            except Exception as e:
                r["error"] = type(e).__name__
                if wait is None:
                    break
            time.sleep(wait)
        results.append(r)
        time.sleep(1.5)
    saved = api("/api/ranks", {"results": results}).get("n", 0) if results else 0
    bad = sum(1 for r in results if "error" in r)
    return f"ranks: {saved} checked, {bad} failed"


def reimage(site=None):
    """Give every held draft a better image: a licensed photo when a person is named, otherwise up to 10 tries for a clean
    5/5 scene. A new image replaces the old one when it is not a fail and fits the story better (a warn is recorded as a warn); the Worker then
    re-scores the draft and publishes it if every gate now clears."""
    for p in api("/api/pending"):
        if site and p["site"] != site:
            continue
        d, gates = p["data"], p["qc"].get("gates", [])
        g7 = next((g for g in gates if g.get("name", "").startswith("7")), {})
        if "Licensed photo" in g7.get("detail", ""):
            continue
        m = re.search(r"relevance (\d)/5", g7.get("detail", ""))
        old = int(m.group(1)) if m and g7.get("pass") else 0
        old_clean = bool(g7.get("pass")) and not g7.get("warn")
        if old >= 5 and old_clean:
            continue
        print(f"[{p['site']}] #{p['id']} {p['title'][:80]} (image now {old or 'weak'}/5{'' if old_clean else ', warn'})")
        gate, extra = None, {}
        pp = person_photo(d)
        if pp:
            raw, credit = pp
            try:
                cropped = crop_wide(raw, focus=face_focus(raw))
                iid = api("/api/images", raw=cropped, ctype="image/png" if cropped[:4] == b"\x89PNG" else "image/jpeg")["id"]
                extra = {"image_credit": credit, "image_alt": credit["person"]}
                gate = {"name": "7 Image", "pass": True, "detail": f"Licensed photo of {credit['person']} from Wikimedia Commons ({credit['license']}, {credit['author']}), {len(raw) // 1024} KB"}
            except Exception as e:
                print(f"  person photo upload failed ({type(e).__name__})")
        if not gate:
            try:
                iid, size, n, why, v, status = make_image({"id": p["site"]}, d, tries=10, want_rel=5)
            except Exception as e:
                print(f"  image failed: {e}")
                continue
            rel = int(v.get("relevance") or 0)
            # a fail is never kept; otherwise the new image wins on relevance, and on a tie a clean pass beats a warn
            if status == "fail" or (rel, status == "pass") <= (old, old_clean):
                print(f"  kept the old image (best new try: {status}, relevance {rel}/5)")
                continue
            extra = {"image_prompt": d["image_prompt"], "image_check": d["image_check"]}
            seen = f"vision check: {v.get('describe', 'no description')} relevance {rel}/5, {n} tr{'y' if n == 1 else 'ies'}"
            if status == "warn":
                gate = {"name": "7 Image", "pass": True, "warn": True, "detail": f"Best of {n} tries, no people, minor issue: {', '.join(why)}; {seen}"}
            else:
                gate = {"name": "7 Image", "pass": True, "detail": f"Photo, no people, no text, not cartoon ({size // 1024} KB); {seen}"}
        r = api(f"/api/drafts/{p['id']}/image", {"image_id": iid, "gate": gate, "data": extra})
        print(f"  new image #{iid}: {gate['detail'][:120]} -> score {r['score']}, {r['status']}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site")
    ap.add_argument("--force", action="store_true", help="ignore the through-the-day pacing")
    ap.add_argument("--dry", action="store_true", help="pick stories but don't write")
    ap.add_argument("--reimage", action="store_true", help="only re-shoot images for drafts waiting for review")
    args = ap.parse_args()
    if not SECRET:
        sys.exit("AUTOBLOG_SECRET missing")
    if args.reimage:
        return reimage(args.site)
    sites = [s for s in api("/api/sites") if (s["id"] == args.site if args.site else int(s["enabled"]))]
    real = sys.stdout

    class Out:  # each site thread logs to its own buffer so the Actions log stays readable
        def write(self, t):
            (getattr(LOCAL, "buf", None) or real).write(t)

        def flush(self):
            real.flush()

    def one(s):
        LOCAL.buf = io.StringIO()
        print(f"[{s['id']}] {s['name']}")
        try:
            summary = run_site(s, args)
        except Exception as e:
            summary = f"error: {type(e).__name__}: {str(e)[:200]}"
        print("  " + summary)
        if not args.dry:
            try:
                api("/api/runs", {"site": s["id"], "summary": summary})
            except Exception as e:
                print(f"  run log failed: {e}")
        out, LOCAL.buf = LOCAL.buf.getvalue(), None
        real.write(out)
        real.flush()

    def ranks():
        LOCAL.buf = io.StringIO()
        try:
            print("[ranks] " + gnews_ranks())
        except Exception as e:
            print(f"[ranks] Google News check failed: {type(e).__name__}: {str(e)[:200]}")
        out, LOCAL.buf = LOCAL.buf.getvalue(), None
        real.write(out)
        real.flush()

    sys.stdout = Out()
    rank_t = None if args.dry else threading.Thread(target=ranks, daemon=True)
    if rank_t:
        rank_t.start()
    # sites run side by side: the wait is network and Workers AI, so this cuts Actions minutes roughly by the site count
    with concurrent.futures.ThreadPoolExecutor(max_workers=int(os.environ.get("SITE_WORKERS", "7"))) as ex:
        list(ex.map(one, sites))
    if rank_t:
        rank_t.join(timeout=300)
    sys.stdout = real


if __name__ == "__main__":
    main()
