// node --test test/ : Market Bloom crawler + merge, with CoinLore mocked and D1 as node:sqlite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import * as B from "../src/bloom.js";

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE mkt_pages (page INTEGER PRIMARY KEY, at TEXT, n INTEGER, data TEXT);");
  const st = (sql, args = []) => ({ bind: (...a) => st(sql, a), first: async () => db.prepare(sql).get(...args) ?? null, all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => db.prepare(sql).run(...args) });
  return { prepare: (sql) => st(sql), db };
}
const coin = (i, cap) => ({ id: String(i), nameid: `c${i}`, symbol: `s${i}`, name: `Coin ${i}`, price_usd: "1.23456789", market_cap_usd: cap ? String(cap) : "0?", volume24: 10, percent_change_1h: "0.123", percent_change_24h: "-2.345", percent_change_7d: "5", rank: i });
// A fake market of `total` coins; pages past the end return []. `limit` makes calls after N fail with 429.
function fake(total, limit = 1e9) {
  let calls = 0;
  return { calls: () => calls, fetcher: async (u) => { calls++; if (calls > limit) return { ok: false, status: 429 }; const p = +new URL(u).searchParams.get("start") / B.PER + 1;
    const rows = []; for (let i = (p - 1) * B.PER + 1; i <= Math.min(total, p * B.PER); i++) rows.push(coin(i, i > total - 30 ? 0 : 1e9 / i));
    return { ok: true, json: async () => ({ data: rows }) }; } };
}
const nap = async () => {};

test("compact keeps the fields the bloom needs, rounded", () => {
  assert.deepEqual(B.compact(coin(3, 5e8)), ["c3", "S3", "Coin 3", 1.23457, 500000000, 10, 0.12, -2.35, 5, 3]);
});

test("crawl stores head pages, rotates tail, and finds the end of the list", async () => {
  const env = { DB: d1() }, f = fake(B.PER * (B.HEAD + 2) + 40); // HEAD+3 pages, the last one short
  const r1 = await B.crawlMarket(env, { tail: 2, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r1.done, [...Array(B.HEAD + 2)].map((_, i) => i + 1));
  const r2 = await B.crawlMarket(env, { tail: 2, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r2.done, [...Array(B.HEAD)].map((_, i) => i + 1).concat(B.HEAD + 3)); assert.equal(r2.last, B.HEAD + 3);
  const m = await B.bloomData(env);
  assert.equal(m.coins.length, B.PER * (B.HEAD + 2) + 40); assert.equal(m.complete, true); assert.equal(m.noCap, 30);
  assert.equal(m.coins[0][0], "c1"); assert.equal(m.coins.at(-1)[4], 0); // largest first, no-cap coins last
});

test("crawl stops on a rate limit and resumes from the same page next run", async () => {
  const env = { DB: d1() }, f = fake(B.PER * 30, B.HEAD + 2);
  const r = await B.crawlMarket(env, { tail: 3, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r.done, [...Array(B.HEAD + 2)].map((_, i) => i + 1)); assert.equal(r.cursor, B.HEAD + 3); assert.equal(r.stopped, 429); // page 6 failed, so the next run starts there
  const m = await B.bloomData(env); assert.equal(m.complete, false); assert.equal(m.pages, B.HEAD + 2);
});

test("merge drops duplicates when the list shifted between page fetches", () => {
  const row = (p, ids) => ({ page: p, at: `2026-11-12T0${p}:00:00Z`, data: JSON.stringify(ids.map((id, i) => [id, id, id, 1, 100 - i - p * 10, 0, 0, 0, 0, i])) });
  const m = B.merge([row(1, ["a", "b"]), row(2, ["b", "c"])]);
  assert.deepEqual(m.coins.map((c) => c[0]), ["a", "b", "c"]); assert.equal(m.headAt, "2026-11-12T01:00:00Z"); assert.equal(m.newest, "2026-11-12T02:00:00Z");
});

test("a page view starts at most one crawl per 10 minutes, and every run records how it ended", async () => {
  const env = { DB: d1() }, f = fake(B.PER * 40);
  const a = await B.maybeCrawl(env, { fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(a.done, [...Array(B.HEAD + 10)].map((_, i) => i + 1));
  assert.equal(await B.maybeCrawl(env, { fetcher: f.fetcher, sleep: nap }), null); // claimed just now
  const m = await B.bloomData(env); assert.equal(m.crawl.got, B.HEAD + 10); assert.equal(m.crawl.stopped, null);
  const bad = await B.crawlMarket(env, { fetcher: async () => { throw new Error("subrequest limit"); }, sleep: nap });
  assert.equal(bad.err, "subrequest limit"); assert.equal((await B.bloomData(env)).crawl.err, "subrequest limit");
});

test("ticker data keeps the first coin per symbol and reads the global totals", async () => {
  const rows = (start) => start === "0" ? [coin(1, 5e8), { ...coin(2, 4e8), symbol: "matic", price_usd: "0.37" }] : [{ ...coin(3, 1e3), symbol: "s1", price_usd: "9" }];
  const fetcher = async (u) => ({ ok: true, json: async () => u.includes("/global/") ? [{ total_mcap: 2.4e12, mcap_change: "-0.52", btc_d: "60.27" }] : { data: rows(new URL(u).searchParams.get("start")) } });
  const t = await B.tickerData({ fetcher });
  assert.deepEqual(t.p.S1, [1.23457, -2.35]); assert.deepEqual(t.p.MATIC, [0.37, -2.35]); assert.equal(t.p.POL, undefined); // CoinLore's MATIC row is stale, never alias it to POL
  assert.deepEqual(t.g, { cap: 2.4e12, ch: -0.52, btc: 60.27 });
});

test("merge ignores a market cap that contradicts the coin's own rank", () => {
  const rows = [{ page: 1, at: "2026-11-12T01:00:00Z", data: JSON.stringify([["btc", "BTC", "Bitcoin", 1, 1.4e12, 1e11, 0, 0, 0, 1], ["feg", "FEG", "FEG", 1, 1.08e12, 7e4, 0, 0, 0, 2761], ["eth", "ETH", "Ether", 1, 2.5e11, 7e9, 0, 0, 0, 2]]) }];
  const m = B.merge(rows);
  assert.deepEqual(m.coins.map((c) => c[0]), ["btc", "eth", "feg"]); assert.equal(m.coins[2][4], 0); assert.equal(m.noCap, 1);
});

import * as C from "../src/compass.js";
const row = (sym, cap, h1, h24, d7) => [sym.toLowerCase(), sym, sym, 1, cap, 0, h1, h24, d7, 0];

test("compass puts each coin in its corner and weighs corners by market value", () => {
  const coins = [row("BTC", 600, 0.1, 2, 5), row("ETH", 300, -0.2, -1, 8), row("SOL", 80, 1, 3, -4), row("DOGE", 20, -1, -5, -9), row("ZERO", 0, 0, 0, 0)];
  const r = C.compass(coins);
  assert.equal(r.count, 4); // no-cap coin left out
  assert.deepEqual(r.pts.map((p) => p.k), ["lead", "fade", "rev", "lag"]);
  assert.equal(r.share.lead, 0.6); assert.equal(r.share.fade, 0.3); assert.equal(r.top, "lead");
  assert.match(C.verdict(r), /^Money is moving in\. 60% of market value/);
  const top2 = C.compass(coins, { top: 2 }); assert.equal(top2.count, 2);
});

test("compass vs BTC measures each coin against Bitcoin's own move", () => {
  const coins = [row("BTC", 600, 0, 10, 10), row("ETH", 300, 0, 5, 21)];
  const r = C.compass(coins, { vsBtc: true });
  assert.equal(r.pts[0].k, "lead"); // BTC vs itself sits on the origin
  assert.equal(r.pts[1].k, "fade"); assert.ok(Math.abs(r.pts[1].x - 10) < 1e-9); // 1.21/1.10 - 1 = +10%
  assert.deepEqual(r.who.lead, []); // BTC is not listed as beating itself
});

test("compass page embeds working browser code", () => {
  const html = C.compassBody({ esc: (s) => s, base: "https://x.test" });
  assert.match(html, /aria-current="page">Compass/);
  const js = html.split("<script>")[1].split("</script>")[0];
  assert.doesNotThrow(() => new Function(js)); // parses
});

test("compass keeps one fresh snapshot per hour and prunes history past 8 days", async () => {
  const env = { DB: d1() }, T = Date.parse("2026-11-12T12:00:00Z"), H = 3600e3;
  const data = (at) => ({ coins: [row("BTC", 600, 0.1, 2, 5), row("ETH", 300, -0.2, -1, 8)], headAt: new Date(at).toISOString() });
  assert.equal(await C.snapshot(env, { now: T - 9 * 864e5, data: data(T - 9 * 864e5) }), new Date(T - 9 * 864e5).toISOString());
  assert.ok(await C.snapshot(env, { now: T - 2 * H, data: data(T - 2 * H) }));
  assert.equal(await C.snapshot(env, { now: T - 2 * H + 30 * 60e3, data: data(T - 2 * H) }), null); // same hour
  assert.equal(await C.snapshot(env, { now: T, data: data(T - 2 * H) }), null); // market data too old to record
  assert.ok(await C.snapshot(env, { now: T, data: data(T - 10 * 60e3) })); // also prunes the 9-day-old row
  const h = await C.historyData(env);
  assert.deepEqual(h.rows.map((r) => r.at), [new Date(T - 2 * H).toISOString(), new Date(T).toISOString()]);
  assert.ok(h.rows[1].s && h.rows[1].b); assert.deepEqual(h.rows[1].c[0], ["BTC", 5, 2, 0.1]);
});

import * as K from "../src/crypto.js";
test("market data falls back to the last saved snapshot when every live source is down", async () => {
  const db = d1(); const env = { DB: db };
  const live = { coins: [{ symbol: "btc", name: "Bitcoin", current_price: 1, sparkline_in_7d: { price: [1, 2] } }], global: null, at: new Date("2026-11-12T10:00:00Z"), src: "coinlore" };
  assert.equal((await K.marketData(env, { live: async () => live })).src, "coinlore");
  const down = await K.marketData(env, { live: async () => null });
  assert.equal(down.stale, true); assert.equal(down.coins[0].name, "Bitcoin"); assert.equal(down.coins[0].sparkline_in_7d, undefined);
  assert.equal(down.at.toISOString(), "2026-11-12T10:00:00.000Z");
  assert.match(K.pricesBody({ esc: (s) => s, base: "", md: down, local: {} }), /last saved 2026-11-12 10:00 UTC/);
  assert.equal((await K.marketData({ DB: d1() }, { live: async () => { throw new Error("x"); } })).coins, null); // nothing saved yet: honest empty
});
