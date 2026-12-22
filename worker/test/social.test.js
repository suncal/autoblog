// node --test test/  (Node 22+). All HTTP is mocked; D1 is node:sqlite behind the same prepare/bind API.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import * as S from "../src/social.js";

// ---------- D1 shim ----------
function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sites (id TEXT PRIMARY KEY, name TEXT, base_url TEXT, accent TEXT, social TEXT DEFAULT '');
    CREATE TABLE posts (id INTEGER PRIMARY KEY, site TEXT, slug TEXT, title TEXT, dek TEXT, data TEXT, image_id TEXT, status TEXT);`);
  const ddl = readFileSync(new URL("../schema.sql", import.meta.url), "utf8").split(";").filter((x) => /social_queue/.test(x));
  for (const q of ddl) db.exec(q);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { raw: db, prepare: (sql) => stmt(sql) };
}

// ---------- fetch mock ----------
let calls = [];
let responder = () => new Response("{}", { status: 200 });
globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return responder(String(url), init); };
const reply = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...headers } });
beforeEach(() => { calls = []; responder = () => reply({ id: "1" }); });

const CREDS = {
  x: { api_key: "ck_123456", api_secret: "cs_abcdef", access_token: "at_123456", access_secret: "as_abcdef" },
  linkedin: { access_token: "li_tok_123456", org_id: "42" },
  facebook: { page_id: "100", page_token: "fb_tok_123456" },
  instagram: { ig_user_id: "200", page_token: "ig_tok_123456" },
  threads: { user_id: "300", access_token: "th_tok_123456" },
  bluesky: { handle: "news.bsky.social", app_password: "abcd-efgh-ijkl" },
  telegram: { bot_token: "123456:ABCdef_ghi", chat_id: "@channel" },
  pinterest: { access_token: "pin_tok_123456", board_id: "900" },
  stocktwits: { access_token: "st_tok_123456" },
};
const P = { text: "Headline\nDek line\nhttps://ex.com/a?utm_source=x&utm_medium=social", url: "https://ex.com/a?utm_source=x&utm_medium=social", image: "https://ex.com/img/abc", title: "Headline", dek: "Dek line" };

// ---------- pure helpers ----------
test("OAuth 1.0a signature matches the Twitter documentation vector", async () => {
  const c = { api_key: "xvz1evFS4wEEPTGEFPHBog", api_secret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw", access_token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb", access_secret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE" };
  const h = await S.oauth1Header("POST", "https://api.twitter.com/1.1/statuses/update.json", { status: "Hello Ladies + Gentlemen, a signed OAuth request!", include_entities: "true" }, c, "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", 1318622958);
  assert.match(h, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

test("platforms per site: base 7, pinterest on ps/aw, stocktwits on ld/cr", () => {
  assert.equal(S.platformsFor("bp").length, 7);
  assert.ok(S.platformsFor("ps").includes("pinterest") && S.platformsFor("aw").includes("pinterest"));
  assert.ok(S.platformsFor("ld").includes("stocktwits") && S.platformsFor("cr").includes("stocktwits"));
  assert.ok(!S.platformsFor("bp").includes("pinterest") && !S.platformsFor("cb").includes("stocktwits"));
});

test("config defaults to OFF and survives junk", () => {
  for (const social of ["", "not json", "[]", "null"]) {
    const c = S.socialConfig({ id: "bp", social });
    assert.equal(c.enabled, false);
    assert.ok(Object.values(c.platforms).every((p) => p.on === false));
    assert.equal(c.platforms.x.secret, "SOCIAL_BP_X");
  }
  const c = S.socialConfig({ id: "bp", social: '{"enabled":"yes","platforms":{"x":{"on":true}}}' });
  assert.equal(c.enabled, false, "only literal true enables");
  assert.equal(c.platforms.x.on, true);
});

test("isLive needs site switch, platform switch and complete creds", () => {
  const cfg = S.socialConfig({ id: "bp", social: '{"enabled":true,"platforms":{"x":{"on":true}}}' });
  assert.equal(S.isLive({}, cfg, "x"), false);
  assert.equal(S.isLive({ SOCIAL_BP_X: '{"api_key":"a"}' }, cfg, "x"), false);
  assert.equal(S.isLive({ SOCIAL_BP_X: "{bad" }, cfg, "x"), false);
  assert.equal(S.isLive({ SOCIAL_BP_X: JSON.stringify(CREDS.x) }, cfg, "x"), true);
  assert.equal(S.isLive({ SOCIAL_BP_X: JSON.stringify(CREDS.x) }, { ...cfg, enabled: false }, "x"), false);
});

test("buildText: headline, dek, UTM url last, within limits", () => {
  const url = S.utmUrl("https://news.ex.com/story-slug", "bluesky");
  assert.equal(url, "https://news.ex.com/story-slug?utm_source=bluesky&utm_medium=social");
  const t = S.buildText("bluesky", { title: "Big headline", dek: "One line dek.\nSecond line ignored" }, url, false);
  assert.equal(t, `Big headline\nOne line dek.\n${url}`);
  const long = { title: "word ".repeat(120), dek: "dek ".repeat(200) };
  for (const pf of Object.keys(S.PLATFORMS)) {
    const u = S.utmUrl("https://news.ex.com/" + "s".repeat(60), pf);
    const out = S.buildText(pf, long, u, true);
    assert.ok(out.endsWith(`\n${u}`), pf);
    const len = pf === "x" ? out.length - u.length + 23 : [...out].length;
    assert.ok(len <= S.PLATFORMS[pf].max, `${pf} ${len}`);
    assert.match(out, /#ad/);
  }
  assert.doesNotMatch(S.buildText("x", { title: "T" }, url, false), /#ad/);
});

test("sponsored detection", () => {
  assert.equal(S.isSponsored({ sponsored: true }), true);
  assert.equal(S.isSponsored({ label: "Press release" }), true);
  assert.equal(S.isSponsored({ label: "Analysis" }), false);
  assert.equal(S.isSponsored({}), false);
});

test("compliance: finance sites hold predictions and buy/sell calls, others pass", () => {
  for (const site of ["cr", "ld", "ps"]) {
    assert.match(S.complianceIssue(site, "Bitcoin will hit $200K by spring"), /^Held:/);
    assert.match(S.complianceIssue(site, "Analyst: strong buy on NVDA"), /^Held:/);
    assert.match(S.complianceIssue(site, "Time to sell your bonds?"), /^Held:/);
    assert.equal(S.complianceIssue(site, "SEC approves new ETF rule; fees fall"), "");
  }
  assert.equal(S.complianceIssue("bp", "Bitcoin will hit $200K"), "");
});

test("scrub removes credential values and Telegram bot tokens", () => {
  const out = S.scrub(new Error("bad token fb_tok_123456 at https://api.telegram.org/bot123456:ABCdef_ghi/x"), CREDS.facebook);
  assert.doesNotMatch(out, /fb_tok_123456|ABCdef_ghi/);
  assert.match(out, /\[secret\]/);
});

// ---------- adapters ----------
test("x posts JSON text with an OAuth header", async () => {
  responder = () => reply({ data: { id: "t1" } }, 201);
  assert.deepEqual(await S.ADAPTERS.x(CREDS.x, P), { id: "t1" });
  assert.equal(calls[0].url, "https://api.x.com/2/tweets");
  assert.match(calls[0].init.headers.authorization, /^OAuth .*oauth_signature=/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: P.text });
});

test("linkedin posts an article to the organization and reads x-restli-id", async () => {
  responder = () => new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:9" } });
  assert.deepEqual(await S.ADAPTERS.linkedin(CREDS.linkedin, P), { id: "urn:li:share:9" });
  const b = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].url, "https://api.linkedin.com/rest/posts");
  assert.equal(b.author, "urn:li:organization:42");
  assert.equal(b.content.article.source, P.url);
  assert.ok(calls[0].init.headers["linkedin-version"]);
  responder = () => reply({ message: "Not enough permissions" }, 403);
  await assert.rejects(S.ADAPTERS.linkedin(CREDS.linkedin, P), /LinkedIn HTTP 403: Not enough permissions/);
});

test("facebook posts message + link to the page feed", async () => {
  responder = () => reply({ id: "100_5" });
  assert.deepEqual(await S.ADAPTERS.facebook(CREDS.facebook, P), { id: "100_5" });
  assert.match(calls[0].url, /graph\.facebook\.com\/v\d+\.0\/100\/feed$/);
  const f = new URLSearchParams(calls[0].init.body.toString());
  assert.equal(f.get("link"), P.url);
  assert.equal(f.get("message"), "Headline\nDek line");
});

test("instagram creates a media container then publishes; refuses without image", async () => {
  responder = (u) => reply({ id: u.endsWith("/media") ? "c1" : "m1" });
  assert.deepEqual(await S.ADAPTERS.instagram(CREDS.instagram, P), { id: "m1" });
  assert.match(calls[0].url, /\/200\/media$/);
  assert.equal(new URLSearchParams(calls[0].init.body.toString()).get("image_url"), P.image);
  assert.equal(new URLSearchParams(calls[1].init.body.toString()).get("creation_id"), "c1");
  await assert.rejects(S.ADAPTERS.instagram(CREDS.instagram, { ...P, image: "" }), /needs an image/);
});

test("threads container + publish", async () => {
  responder = (u) => reply({ id: u.endsWith("/threads") ? "c2" : "th1" });
  assert.deepEqual(await S.ADAPTERS.threads(CREDS.threads, P), { id: "th1" });
  assert.match(calls[0].url, /graph\.threads\.net\/v1\.0\/300\/threads$/);
  assert.match(calls[1].url, /threads_publish$/);
});

test("bluesky logs in, uploads the hero, posts with a link facet", async () => {
  responder = (u) => {
    if (u.includes("createSession")) return reply({ accessJwt: "jwt", did: "did:plc:x" });
    if (u === P.image) return new Response(new Uint8Array(1000), { headers: { "content-type": "image/jpeg" } });
    if (u.includes("uploadBlob")) return reply({ blob: { ref: "b" } });
    return reply({ uri: "at://did/post/1" });
  };
  assert.deepEqual(await S.ADAPTERS.bluesky(CREDS.bluesky, P), { id: "at://did/post/1" });
  const rec = JSON.parse(calls.at(-1).init.body).record;
  const bytes = new TextEncoder().encode(P.text);
  const f = rec.facets[0].index;
  assert.equal(new TextDecoder().decode(bytes.slice(f.byteStart, f.byteEnd)), P.url);
  assert.deepEqual(rec.embed.external.thumb, { ref: "b" });
});

test("bluesky crypto posts carry topic hashtags as tag facets, still within 300", async () => {
  const tags = S.hashtags("cr", "bluesky", "Bitcoin ETF flows climb as funds pile in");
  assert.deepEqual(tags, ["crypto", "Bitcoin", "ETF"]);
  assert.deepEqual(S.hashtags("cr", "x", "Bitcoin"), []); assert.deepEqual(S.hashtags("ld", "bluesky", "Bitcoin"), []);
  const url = S.utmUrl("https://cryptoborne.com/a-story", "bluesky");
  const text = S.buildText("bluesky", { title: "Ünïcode Bitcoin headline ".repeat(20), dek: "dek" }, url, false, tags);
  assert.ok([...text].length <= 300); assert.match(text, /\n#crypto #Bitcoin #ETF\n/); assert.ok(text.endsWith(url));
  responder = (u) => (u.includes("createSession") ? reply({ accessJwt: "jwt", did: "did:plc:x" }) : reply({ uri: "at://did/post/2" }));
  await S.ADAPTERS.bluesky(CREDS.bluesky, { ...P, text, url, image: "" });
  const rec = JSON.parse(calls.at(-1).init.body).record, bytes = new TextEncoder().encode(text);
  const got = rec.facets.map((f) => [f.features[0].$type.split("#")[1], new TextDecoder().decode(bytes.slice(f.index.byteStart, f.index.byteEnd))]);
  assert.deepEqual(got, [["link", url], ["tag", "#crypto"], ["tag", "#Bitcoin"], ["tag", "#ETF"]]);
});

test("telegram sends a photo with caption, or text without image", async () => {
  responder = () => reply({ ok: true, result: { message_id: 7 } });
  assert.deepEqual(await S.ADAPTERS.telegram(CREDS.telegram, P), { id: "7" });
  assert.match(calls[0].url, /\/sendPhoto$/);
  await S.ADAPTERS.telegram(CREDS.telegram, { ...P, image: "" });
  assert.match(calls[1].url, /\/sendMessage$/);
  responder = () => reply({ ok: false, description: "chat not found" }, 400);
  await assert.rejects(S.ADAPTERS.telegram(CREDS.telegram, P), /Telegram HTTP 400: chat not found/);
});

test("pinterest creates a pin on the board from the image url", async () => {
  responder = () => reply({ id: "pin1" }, 201);
  assert.deepEqual(await S.ADAPTERS.pinterest(CREDS.pinterest, P), { id: "pin1" });
  const b = JSON.parse(calls[0].init.body);
  assert.equal(b.board_id, "900");
  assert.equal(b.link, P.url);
  assert.equal(b.media_source.url, P.image);
});

test("stocktwits posts body with no sentiment", async () => {
  responder = () => reply({ message: { id: 55 } });
  assert.deepEqual(await S.ADAPTERS.stocktwits(CREDS.stocktwits, P), { id: "55" });
  const f = new URLSearchParams(calls[0].init.body.toString());
  assert.equal(f.get("body"), P.text);
  assert.equal(f.get("sentiment"), null);
});

// ---------- queue ----------
const LIVE_BP = JSON.stringify({ enabled: true, platforms: { x: { on: true }, telegram: { on: true } } });
function setup(social = LIVE_BP, siteId = "bp") {
  const DB = d1();
  DB.raw.prepare("INSERT INTO sites (id,name,base_url,social) VALUES (?,?,?,?)").run(siteId, "Site", "https://news.ex.com/", social);
  const env = { DB, [`SOCIAL_${siteId.toUpperCase()}_X`]: JSON.stringify(CREDS.x), [`SOCIAL_${siteId.toUpperCase()}_TELEGRAM`]: JSON.stringify(CREDS.telegram) };
  return { DB, env, site: DB.raw.prepare("SELECT * FROM sites").get() };
}
const addPost = (DB, id, site = "bp", title = "A headline", extra = {}) => {
  const p = { id, site, slug: `story-${id}`, title, dek: "A dek", data: JSON.stringify(extra), image_id: "img1", status: "published" };
  DB.raw.prepare("INSERT INTO posts (id,site,slug,title,dek,data,image_id,status) VALUES (?,?,?,?,?,?,?,?)").run(...Object.values(p));
  return p;
};
const rows = (DB) => DB.raw.prepare("SELECT * FROM social_queue ORDER BY id").all();
const fakeAdapters = (log, fail = {}) => Object.fromEntries(Object.keys(S.PLATFORMS).map((pf) => [pf, async (c, p) => { log.push({ pf, p }); if (fail[pf]) throw new Error(fail[pf]); return { id: `${pf}-ok` }; }]));

test("enqueue: nothing when everything is off (the deployed default)", async () => {
  const { DB, env, site } = setup("");
  assert.equal(await S.enqueueSocial(env, site, addPost(DB, 1)), 0);
  assert.equal(rows(DB).length, 0);
});

test("enqueue: one row per live platform, deduped, UTM + image set", async () => {
  const { DB, env, site } = setup();
  const p = addPost(DB, 1);
  assert.equal(await S.enqueueSocial(env, site, p), 2);
  assert.equal(await S.enqueueSocial(env, site, p), 0);
  const r = rows(DB);
  assert.deepEqual(r.map((x) => x.platform).sort(), ["telegram", "x"]);
  assert.ok(r.every((x) => x.status === "queued" && x.image === "https://news.ex.com/img/img1"));
  assert.match(r.find((x) => x.platform === "x").url, /story-1\?utm_source=x&utm_medium=social$/);
});

test("enqueue: platform switched on but secret missing is not queued", async () => {
  const { DB, env, site } = setup();
  delete env.SOCIAL_BP_TELEGRAM;
  assert.equal(await S.enqueueSocial(env, site, addPost(DB, 1)), 1);
});

test("enqueue: sponsored gets #ad; finance site holds prediction posts", async () => {
  const a = setup();
  await S.enqueueSocial(a.env, a.site, addPost(a.DB, 1, "bp", "Partner launch", { sponsored: true }));
  assert.ok(rows(a.DB).every((r) => /#ad/.test(r.text)));
  const b = setup(LIVE_BP, "cr");
  await S.enqueueSocial(b.env, b.site, addPost(b.DB, 2, "cr", "Bitcoin will hit $250K, says fund"));
  assert.ok(rows(b.DB).every((r) => r.status === "held" && /^Held:/.test(r.error)));
  const log = [];
  await S.processSocial(b.env, { adapters: fakeAdapters(log) });
  assert.equal(log.length, 0, "held rows never post");
});

test("process: posts, then respects the per-platform gap", async () => {
  const { DB, env, site } = setup();
  await S.enqueueSocial(env, site, addPost(DB, 1));
  await S.enqueueSocial(env, site, addPost(DB, 2));
  const log = [], t0 = Date.now();
  await S.processSocial(env, { adapters: fakeAdapters(log), now: t0 });
  assert.deepEqual(log.map((l) => l.pf).sort(), ["telegram", "x"], "one per platform per run");
  await S.processSocial(env, { adapters: fakeAdapters(log), now: t0 + 30 * 60e3 });
  assert.deepEqual(log.slice(2).map((l) => l.pf), ["telegram"], "x gap is 60 min, telegram 10");
  await S.processSocial(env, { adapters: fakeAdapters(log), now: t0 + 61 * 60e3 });
  assert.deepEqual(log.slice(3).map((l) => l.pf), ["x"]);
  assert.ok(rows(DB).every((r) => r.status === "posted" && r.external_id.endsWith("-ok")));
});

test("process: daily cap", async () => {
  const { DB, env, site } = setup(JSON.stringify({ enabled: true, platforms: { telegram: { on: true } } }));
  for (let i = 1; i <= 50; i++) await S.enqueueSocial(env, site, addPost(DB, i));
  const log = [], t0 = Date.now();
  for (let k = 0; k < 60; k++) await S.processSocial(env, { adapters: fakeAdapters(log), now: t0 + k * 11 * 60e3 });
  // 60 runs x 11 min = 11h, so all posts sit inside one 24h window; cap is 48.
  assert.equal(log.length, S.PLATFORMS.telegram.perDay);
});

test("process: failures retry up to MAX_ATTEMPTS with a scrubbed error", async () => {
  const { DB, env, site } = setup(JSON.stringify({ enabled: true, platforms: { telegram: { on: true } } }));
  await S.enqueueSocial(env, site, addPost(DB, 1));
  const log = [], t0 = Date.now();
  for (let k = 0; k < 5; k++) await S.processSocial(env, { adapters: fakeAdapters(log, { telegram: `HTTP 401 token ${CREDS.telegram.bot_token}` }), now: t0 + k * 60e3 });
  assert.equal(log.length, S.MAX_ATTEMPTS);
  const [r] = rows(DB);
  assert.equal(r.status, "failed");
  assert.equal(r.attempts, S.MAX_ATTEMPTS);
  assert.doesNotMatch(r.error, /ABCdef_ghi/);
});

test("process: kill switch and removed creds leave rows queued, not failed", async () => {
  const { DB, env, site } = setup();
  await S.enqueueSocial(env, site, addPost(DB, 1));
  DB.raw.prepare("UPDATE sites SET social=?").run(JSON.stringify({ enabled: false, platforms: { x: { on: true }, telegram: { on: true } } }));
  const log = [];
  await S.processSocial(env, { adapters: fakeAdapters(log) });
  assert.equal(log.length, 0);
  assert.ok(rows(DB).every((r) => r.status === "queued" && r.attempts === 0));
  DB.raw.prepare("UPDATE sites SET social=?").run(LIVE_BP);
  delete env.SOCIAL_BP_X;
  await S.processSocial(env, { adapters: fakeAdapters(log) });
  assert.deepEqual(log.map((l) => l.pf), ["telegram"]);
  assert.equal(rows(DB).find((r) => r.platform === "x").status, "queued");
});

test("process: stale rows skip, stuck 'posting' rows release, unpublished stories skip", async () => {
  const { DB, env, site } = setup();
  await S.enqueueSocial(env, site, addPost(DB, 1));
  await S.enqueueSocial(env, site, addPost(DB, 2));
  const old = new Date(Date.now() - 49 * 3600e3).toISOString();
  DB.raw.prepare("UPDATE social_queue SET created_at=? WHERE post_id=1").run(old);
  DB.raw.prepare("UPDATE posts SET status='pending_review' WHERE id=2").run();
  const log = [];
  await S.processSocial(env, { adapters: fakeAdapters(log) });
  assert.equal(log.length, 0);
  const r = rows(DB);
  assert.ok(r.filter((x) => x.post_id === 1).every((x) => x.status === "skipped" && /48h/.test(x.error)));
  assert.ok(r.filter((x) => x.post_id === 2).every((x) => x.status === "skipped" && /no longer published/.test(x.error)));

  const t = setup();
  await S.enqueueSocial(t.env, t.site, addPost(t.DB, 3));
  t.DB.raw.prepare("UPDATE social_queue SET status='posting', attempts=1, tried_at=?").run(new Date(Date.now() - 20 * 60e3).toISOString());
  await S.processSocial(t.env, { adapters: fakeAdapters(log) });
  assert.ok(rows(t.DB).every((x) => x.status === "posted" && x.attempts === 2));
});

test("publishSocial: posts the moment a story publishes, newest first, gap still holds", async () => {
  const { DB, env, site } = setup();
  const log = [], t0 = Date.now();
  await S.publishSocial(env, site, addPost(DB, 1), { adapters: fakeAdapters(log), now: t0 });
  assert.deepEqual(log.map((l) => l.pf).sort(), ["telegram", "x"], "posted with no cron wait");
  await S.publishSocial(env, site, addPost(DB, 2), { adapters: fakeAdapters(log), now: t0 + 5 * 60e3 });
  assert.equal(log.length, 2, "inside both gaps: waits for the cron");
  const p3 = addPost(DB, 3);
  await S.publishSocial(env, site, p3, { adapters: fakeAdapters(log), now: t0 + 11 * 60e3 });
  assert.equal(log.length, 3);
  assert.match(log[2].p.url, /story-3/, "newest story goes first");
  assert.deepEqual(await S.publishSocial(env, site, p3, { adapters: fakeAdapters(log), now: t0 + 30 * 60e3 }), [], "already queued: no extra run");
});

test("publishSocial: nothing posts when switched off (the deployed default)", async () => {
  const { DB, env, site } = setup(JSON.stringify({ enabled: false, platforms: { x: { on: true } } }));
  const log = [];
  assert.deepEqual(await S.publishSocial(env, site, addPost(DB, 1), { adapters: fakeAdapters(log) }), []);
  assert.equal(log.length, 0);
});

test("process: a site-level row (post_id 0) posts with the site itself on the link card", async () => {
  const { DB, env } = setup();
  DB.raw.prepare("INSERT INTO social_queue (site,post_id,platform,status,text,url,image,created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("bp", 0, "telegram", "queued", "Hello 👋", "https://news.ex.com/", "", new Date().toISOString());
  const log = [];
  await S.processSocial(env, { adapters: fakeAdapters(log) });
  assert.equal(log.length, 1); assert.equal(log[0].p.title, "Site"); assert.equal(log[0].p.text, "Hello 👋");
  assert.equal(rows(DB)[0].status, "posted");
});
