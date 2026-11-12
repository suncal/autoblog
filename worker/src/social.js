import { withAccounts } from "./accounts.js";

// Social auto-posting: queue rows on publish, post them from the cron one platform at a time.
// Credentials are Worker secrets (one JSON secret per site + platform) and are never logged or rendered.

export const PLATFORMS = {
  x: { name: "X", gapMin: 60, perDay: 12, max: 280 },
  linkedin: { name: "LinkedIn Page", gapMin: 120, perDay: 6, max: 3000 },
  facebook: { name: "Facebook Page", gapMin: 60, perDay: 12, max: 5000 },
  instagram: { name: "Instagram", gapMin: 120, perDay: 10, max: 2200, needsImage: true },
  threads: { name: "Threads", gapMin: 60, perDay: 12, max: 500 },
  bluesky: { name: "Bluesky", gapMin: 30, perDay: 24, max: 300 },
  telegram: { name: "Telegram", gapMin: 10, perDay: 48, max: 1024 },
  pinterest: { name: "Pinterest", gapMin: 120, perDay: 8, max: 800, needsImage: true },
  stocktwits: { name: "StockTwits", gapMin: 60, perDay: 12, max: 1000 },
};
// What each secret's JSON must hold (SOCIAL_SETUP.md lists the same).
export const SECRET_KEYS = {
  x: ["api_key", "api_secret", "access_token", "access_secret"],
  linkedin: ["access_token", "org_id"],
  facebook: ["page_id", "page_token"],
  instagram: ["ig_user_id", "page_token"],
  threads: ["user_id", "access_token"],
  bluesky: ["handle", "app_password"],
  telegram: ["bot_token", "chat_id"],
  pinterest: ["access_token", "board_id"],
  stocktwits: ["access_token"],
};
const BASE_SET = ["x", "linkedin", "facebook", "instagram", "threads", "bluesky", "telegram"];
const EXTRA = { ps: ["pinterest"], aw: ["pinterest"], ld: ["stocktwits"], cr: ["stocktwits"] };
// Finance sites: no price predictions and no buy/sell calls in anything we post.
export const FINANCE_SITES = new Set(["cr", "ld", "ps"]);
const GRAPH = "https://graph.facebook.com/v23.0";
const LINKEDIN_VERSION = "202510";
const STALE_MS = 48 * 3600e3;
export const MAX_ATTEMPTS = 3;

export const secretName = (site, pf) => `SOCIAL_${site.toUpperCase()}_${pf.toUpperCase()}`;
export const platformsFor = (site) => [...BASE_SET, ...(EXTRA[site] || [])];
export function defaultConfig(site) {
  return { enabled: false, platforms: Object.fromEntries(platformsFor(site).map((p) => [p, { on: false, secret: secretName(site, p) }])) };
}
// Reads sites.social; anything missing or malformed falls back to OFF.
export function socialConfig(s) {
  let c = null;
  try { c = JSON.parse(s?.social || "null"); } catch {}
  const d = defaultConfig(s.id);
  if (!c || typeof c !== "object") return d;
  const platforms = {};
  for (const p of Object.keys(d.platforms)) platforms[p] = { ...d.platforms[p], ...(c.platforms?.[p] || {}) };
  return { enabled: c.enabled === true, platforms };
}
// An account connected in /admin/social (preloaded by withAccounts) wins over a Worker secret.
export function creds(env, cfg, pf) {
  const name = cfg.platforms[pf]?.secret;
  let o = env.__acct?.[name] || null;
  if (!o) {
    const raw = env[name];
    if (!raw) return null;
    try { o = JSON.parse(raw); } catch { return null; }
  }
  if (pf === "x" && o?.bearer) return o; // OAuth 2.0 user token from Connect
  return SECRET_KEYS[pf].every((k) => o?.[k]) ? o : null;
}
// A platform is live only when the site switch, the platform switch and complete credentials are all present.
export const isLive = (env, cfg, pf) => cfg.enabled && !!cfg.platforms[pf]?.on && !!creds(env, cfg, pf);

// ---------- post text ----------
export function utmUrl(url, pf) {
  const u = new URL(url);
  u.searchParams.set("utm_source", pf);
  u.searchParams.set("utm_medium", "social");
  return u.toString();
}
const PREDICT = /\b(price (target|prediction|forecast)s?|will (hit|reach|top|soar|surge|moon|crash|plunge|double|triple)|(could|set to|poised to|expected to|about to) (hit|reach|soar|surge|double|triple|crash|plunge|moon)|to the moon|\d+x (gains?|returns?)|guaranteed (returns?|profits?|gains?)|next \d+x)\b/i;
const CALLS = /\b(strong buy|strong sell|go long|go short|buy signal|sell signal|time to (buy|sell)|(buy|sell|short|dump) (it|them|now|the dip|this|these|before)|load up on|you should (buy|sell))\b/i;
// Returns why a finance post can't go out, or "".
export function complianceIssue(site, text) {
  if (!FINANCE_SITES.has(site)) return "";
  const m = PREDICT.exec(text) || CALLS.exec(text);
  return m ? `Held: "${m[0]}" reads as a price prediction or buy/sell call, which finance sites never post.` : "";
}
export const isSponsored = (d) => !!(d?.sponsored || /^(sponsored|ad|advertisement|press release|partner)$/i.test(String(d?.label || "")));
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).replace(/\s+\S*$/, "")}…`);
// Bluesky's topic feeds pick posts up by hashtag: one site tag plus up to two topic tags from the story.
const HASHTAGS = {
  cr: { site: "crypto", topics: [[/\bbitcoin|\bbtc\b/i, "Bitcoin"], [/\bethereum|\bether\b|\beth\b/i, "Ethereum"], [/\bsolana\b|\bsol\b/i, "Solana"], [/\bxrp\b|\bripple\b/i, "XRP"], [/\bdefi\b/i, "DeFi"], [/\bstablecoins?\b|\busdt\b|\busdc\b|\btether\b/i, "Stablecoins"], [/\bnfts?\b/i, "NFT"], [/\bsec\b|\bregulat|\bcftc\b|\blawmakers?\b|\bcongress\b/i, "CryptoRegulation"], [/\betfs?\b/i, "ETF"]] },
};
export function hashtags(site, pf, text) {
  const h = HASHTAGS[site];
  if (!h || pf !== "bluesky") return [];
  return [h.site, ...h.topics.filter(([re]) => re.test(text)).map(([, t]) => t).slice(0, 2)];
}
// Headline + one-line dek + hashtags + UTM link, fitted to the platform's limit (the URL is never cut).
export function buildText(pf, post, url, sponsored, tags = []) {
  const lim = PLATFORMS[pf].max;
  const tag = sponsored ? (["x", "threads", "bluesky"].includes(pf) ? " #ad" : " #ad · Sponsored") : "";
  const urlLen = pf === "x" ? 23 : url.length; // X counts every link as 23 chars
  const title = String(post.title || "").trim(), dek = String(post.dek || "").split("\n")[0].trim();
  const line = tags.length ? `\n${tags.map((t) => `#${t}`).join(" ")}` : "";
  const room = lim - urlLen - tag.length - line.length - 1;
  let body = clip(title, room);
  if (dek && room - body.length - 1 > 20) body += `\n${clip(dek, room - body.length - 1)}`;
  return `${body}${tag}${line}\n${url}`;
}

// ---------- adapters: each takes (creds, post) and returns { id } or throws ----------
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
async function hmacSha1B64(key, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
  return btoa(String.fromCharCode(...sig));
}
// OAuth 1.0a user-context header (X). A JSON body is not part of the signature.
export async function oauth1Header(method, url, params, c, nonce, ts) {
  const o = { oauth_consumer_key: c.api_key, oauth_nonce: nonce, oauth_signature_method: "HMAC-SHA1", oauth_timestamp: String(ts), oauth_token: c.access_token, oauth_version: "1.0" };
  const all = { ...params, ...o };
  const norm = Object.keys(all).sort().map((k) => `${enc(k)}=${enc(all[k])}`).join("&");
  o.oauth_signature = await hmacSha1B64(`${enc(c.api_secret)}&${enc(c.access_secret)}`, `${method}&${enc(url)}&${enc(norm)}`);
  return "OAuth " + Object.keys(o).sort().map((k) => `${enc(k)}="${enc(o[k])}"`).join(", ");
}
async function ok(r, what) {
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch {}
  if (!r.ok || j?.error || j?.ok === false) {
    const msg = j?.error?.message || j?.error_description || j?.description || j?.detail || j?.message || (typeof j?.error === "string" ? j.error : "") || j?.errors?.[0]?.message || t.slice(0, 160);
    throw new Error(`${what} HTTP ${r.status}: ${msg}`);
  }
  return j || {};
}
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== ""));
const json = (h = {}) => ({ ...h, "content-type": "application/json" });
const noLink = (p) => p.text.replace(`\n${p.url}`, "");

export const ADAPTERS = {
  async x(c, p) {
    // Text only: X builds the card (hero image) from the article's og: tags.
    const url = "https://api.x.com/2/tweets";
    const auth = c.bearer ? `Bearer ${c.bearer}` : await oauth1Header("POST", url, {}, c, crypto.randomUUID().replace(/-/g, ""), Math.floor(Date.now() / 1000));
    const r = await fetch(url, { method: "POST", headers: json({ authorization: auth }), body: JSON.stringify({ text: p.text }) });
    return { id: (await ok(r, "X")).data?.id };
  },
  async linkedin(c, p) {
    const body = {
      author: `urn:li:organization:${c.org_id}`, commentary: noLink(p).replace(/[(){}\[\]<>@|~_*#\\]/g, (m) => `\\${m}`), visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      content: { article: { source: p.url, title: p.title.slice(0, 200), description: (p.dek || "").slice(0, 250) } },
      lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
    };
    const r = await fetch("https://api.linkedin.com/rest/posts", { method: "POST", headers: json({ authorization: `Bearer ${c.access_token}`, "linkedin-version": LINKEDIN_VERSION, "x-restli-protocol-version": "2.0.0" }), body: JSON.stringify(body) });
    if (r.status !== 201) await ok(r, "LinkedIn");
    return { id: r.headers.get("x-restli-id") || "" };
  },
  async facebook(c, p) {
    // Link post: Facebook builds the card (hero image included) from og: tags.
    const r = await fetch(`${GRAPH}/${c.page_id}/feed`, { method: "POST", body: form({ message: noLink(p), link: p.url, access_token: c.page_token }) });
    return { id: (await ok(r, "Facebook")).id };
  },
  async instagram(c, p) {
    if (!p.image) throw new Error("Instagram needs an image and this story has none.");
    const m = await ok(await fetch(`${GRAPH}/${c.ig_user_id}/media`, { method: "POST", body: form({ image_url: p.image, caption: p.text, access_token: c.page_token }) }), "Instagram media");
    const r = await fetch(`${GRAPH}/${c.ig_user_id}/media_publish`, { method: "POST", body: form({ creation_id: m.id, access_token: c.page_token }) });
    return { id: (await ok(r, "Instagram publish")).id };
  },
  async threads(c, p) {
    const t = "https://graph.threads.net/v1.0";
    const fields = p.image ? { media_type: "IMAGE", image_url: p.image, text: p.text } : { media_type: "TEXT", text: p.text, link_attachment: p.url };
    const m = await ok(await fetch(`${t}/${c.user_id}/threads`, { method: "POST", body: form({ ...fields, access_token: c.access_token }) }), "Threads container");
    const r = await fetch(`${t}/${c.user_id}/threads_publish`, { method: "POST", body: form({ creation_id: m.id, access_token: c.access_token }) });
    return { id: (await ok(r, "Threads publish")).id };
  },
  async bluesky(c, p) {
    const pds = (c.pds || "https://bsky.social").replace(/\/$/, "");
    const sess = await ok(await fetch(`${pds}/xrpc/com.atproto.server.createSession`, { method: "POST", headers: json(), body: JSON.stringify({ identifier: c.handle, password: c.app_password }) }), "Bluesky login");
    const auth = { authorization: `Bearer ${sess.accessJwt}` };
    let thumb;
    if (p.image) {
      const img = await fetch(p.image);
      const bytes = img.ok ? await img.arrayBuffer() : null;
      if (bytes && bytes.byteLength <= 976000) thumb = (await ok(await fetch(`${pds}/xrpc/com.atproto.repo.uploadBlob`, { method: "POST", headers: { ...auth, "content-type": img.headers.get("content-type") || "image/jpeg" }, body: bytes }), "Bluesky image")).blob;
    }
    const te = new TextEncoder(), i = p.text.lastIndexOf(p.url);
    const start = te.encode(p.text.slice(0, i)).length;
    const record = {
      $type: "app.bsky.feed.post", text: p.text, createdAt: new Date().toISOString(), langs: ["en"],
      facets: [...(i < 0 ? [] : [{ index: { byteStart: start, byteEnd: start + te.encode(p.url).length }, features: [{ $type: "app.bsky.richtext.facet#link", uri: p.url }] }]),
        ...[...p.text.slice(0, i < 0 ? undefined : i).matchAll(/(^|\s)#([A-Za-z][A-Za-z0-9_]{0,63})/g)].map((m) => {
          const b = te.encode(p.text.slice(0, m.index + m[1].length)).length;
          return { index: { byteStart: b, byteEnd: b + te.encode(`#${m[2]}`).length }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: m[2] }] };
        })],
      embed: { $type: "app.bsky.embed.external", external: { uri: p.url, title: p.title.slice(0, 300), description: (p.dek || "").slice(0, 300), ...(thumb ? { thumb } : {}) } },
    };
    const r = await fetch(`${pds}/xrpc/com.atproto.repo.createRecord`, { method: "POST", headers: json(auth), body: JSON.stringify({ repo: sess.did, collection: "app.bsky.feed.post", record }) });
    return { id: (await ok(r, "Bluesky post")).uri };
  },
  async telegram(c, p) {
    const api = `https://api.telegram.org/bot${c.bot_token}`;
    const r = p.image
      ? await fetch(`${api}/sendPhoto`, { method: "POST", headers: json(), body: JSON.stringify({ chat_id: c.chat_id, photo: p.image, caption: p.text }) })
      : await fetch(`${api}/sendMessage`, { method: "POST", headers: json(), body: JSON.stringify({ chat_id: c.chat_id, text: p.text }) });
    return { id: String((await ok(r, "Telegram")).result?.message_id ?? "") };
  },
  async pinterest(c, p) {
    if (!p.image) throw new Error("Pinterest needs an image and this story has none.");
    const body = { board_id: c.board_id, title: p.title.slice(0, 100), description: noLink(p).slice(0, 800), link: p.url, alt_text: p.title.slice(0, 500), media_source: { source_type: "image_url", url: p.image } };
    const r = await fetch("https://api.pinterest.com/v5/pins", { method: "POST", headers: json({ authorization: `Bearer ${c.access_token}` }), body: JSON.stringify(body) });
    return { id: (await ok(r, "Pinterest")).id };
  },
  async stocktwits(c, p) {
    // No sentiment field: we never tag a post bullish or bearish.
    const r = await fetch("https://api.stocktwits.com/api/2/messages/create.json", { method: "POST", headers: { authorization: `OAuth ${c.access_token}` }, body: form({ body: p.text }) });
    return { id: String((await ok(r, "StockTwits")).message?.id ?? "") };
  },
};

// Never let a credential reach the database or the admin page.
export function scrub(msg, c) {
  let s = String(msg?.message || msg || "error");
  for (const v of Object.values(c || {})) if (typeof v === "string" && v.length >= 6) s = s.split(v).join("[secret]");
  return s.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[secret]").slice(0, 300);
}

// ---------- queue ----------
const nowISO = () => new Date().toISOString();

// Called from the publish path. Queues one row per live platform; finance posts that break the rules are queued as held.
export async function enqueueSocial(env, s, post) {
  env = await withAccounts(env);
  if (!s?.base_url || !post?.slug) return 0;
  const cfg = socialConfig(s);
  let d = {};
  try { d = JSON.parse(post.data || "{}"); } catch {}
  const base = s.base_url.replace(/\/$/, "");
  const image = post.image_id ? `${base}/img/${post.image_id}` : "";
  const issue = complianceIssue(s.id, `${post.title || ""}\n${post.dek || ""}`);
  let n = 0;
  for (const pf of Object.keys(cfg.platforms)) {
    if (!isLive(env, cfg, pf)) continue;
    const url = utmUrl(`${base}/${post.slug}`, pf);
    const r = await env.DB.prepare("INSERT OR IGNORE INTO social_queue (site, post_id, platform, status, text, url, image, created_at, error) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(s.id, post.id, pf, issue ? "held" : "queued", buildText(pf, post, url, isSponsored(d), hashtags(s.id, pf, `${post.title || ""} ${post.dek || ""}`)), url, image, nowISO(), issue).run();
    n += r.meta?.changes || 0;
  }
  return n;
}

// Publish path: queue, then post straight away so social goes out with the story, not on the next cron.
// Gaps and daily caps still apply; anything that can't go now waits for the cron.
export async function publishSocial(env, s, post, opts) {
  const n = await enqueueSocial(env, s, post);
  return n ? processSocial(env, opts) : [];
}

// Cron (and publishSocial): newest story first, one platform at a time, at most one post per site+platform per run, inside each platform's gap and daily cap.
export async function processSocial(env, { adapters = ADAPTERS, now = Date.now() } = {}) {
  env = await withAccounts(env);
  const sites = (await env.DB.prepare("SELECT * FROM sites").all()).results;
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const iso = (ms) => new Date(ms).toISOString(), log = [];
  // A run that died mid-post leaves 'posting'; hand it back as failed after 15 minutes.
  await env.DB.prepare("UPDATE social_queue SET status='failed', error='Interrupted while posting' WHERE status='posting' AND tried_at < ?").bind(iso(now - 15 * 60e3)).run();
  await env.DB.prepare("UPDATE social_queue SET status='skipped', error='Story was more than 48h old before it could post' WHERE (status='queued' OR (status='failed' AND attempts<?)) AND created_at < ?").bind(MAX_ATTEMPTS, iso(now - STALE_MS)).run();
  for (const pf of Object.keys(PLATFORMS)) {
    const rows = (await env.DB.prepare("SELECT * FROM social_queue WHERE platform=? AND (status='queued' OR (status='failed' AND attempts<?)) ORDER BY id DESC").bind(pf, MAX_ATTEMPTS).all()).results;
    const done = new Set();
    for (const row of rows) {
      if (done.has(row.site)) continue;
      done.add(row.site);
      const s = byId[row.site];
      const cfg = s && socialConfig(s);
      if (!cfg || !isLive(env, cfg, pf)) continue; // switched off or creds removed: wait, don't fail
      const last = await env.DB.prepare("SELECT MAX(posted_at) at, SUM(posted_at > ?) day FROM social_queue WHERE site=? AND platform=? AND status='posted'").bind(iso(now - 864e5), row.site, pf).first();
      if (last?.at && now - Date.parse(last.at) < PLATFORMS[pf].gapMin * 60e3) continue;
      if ((last?.day || 0) >= PLATFORMS[pf].perDay) continue;
      const claim = await env.DB.prepare("UPDATE social_queue SET status='posting', attempts=attempts+1, tried_at=? WHERE id=? AND status IN ('queued','failed')").bind(iso(now), row.id).run();
      if (!claim.meta?.changes) continue;
      const c = creds(env, cfg, pf);
      // post_id 0 is a site-level post (an intro, an announcement): the link card shows the site itself, not a story.
      const post = row.post_id > 0 ? (await env.DB.prepare("SELECT title, dek, status FROM posts WHERE id=?").bind(row.post_id).first()) || {}
        : { title: s.name, dek: `The day's ${s.beat}, sourced and edited.`, status: "published" };
      if (post.status !== "published") {
        await env.DB.prepare("UPDATE social_queue SET status='skipped', error='Story is no longer published' WHERE id=?").bind(row.id).run();
        continue;
      }
      try {
        const out = await adapters[pf](c, { text: row.text, url: row.url, image: row.image, title: post.title || "", dek: post.dek || "" });
        await env.DB.prepare("UPDATE social_queue SET status='posted', posted_at=?, error='', external_id=? WHERE id=?").bind(iso(now), String(out?.id || ""), row.id).run();
        log.push({ id: row.id, platform: pf, status: "posted" });
      } catch (e) {
        const err = scrub(e, c);
        await env.DB.prepare("UPDATE social_queue SET status='failed', error=? WHERE id=?").bind(err, row.id).run();
        log.push({ id: row.id, platform: pf, status: "failed", error: err });
      }
    }
  }
  return log;
}
