// node --test test/ : coin pages (stats, chart, FAQ, browser code), with CoinLore, Coinbase Exchange and Kraken mocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as P from "../src/coins.js";

const ok = (body) => ({ ok: true, json: async () => body });
const NOW = Date.parse("2026-11-12T12:00:00Z"), END = NOW / 1000, D = 86400;
const lore = [{ id: "90", symbol: "BTC", price_usd: "100000", market_cap_usd: "1980000000000", volume24: 5e10, csupply: "19800000", tsupply: "19800000", msupply: "21000000", percent_change_24h: "-1.50", percent_change_7d: "3" }];
// Kraken daily candles for the past `n` days, oldest first; close = 50000 + 100 * index, high/low +-10%.
const krakenDays = (n, key = "XXBTZUSD") => { const rows = []; for (let i = n; i >= 0; i--) { const c = 50000 + 100 * (n - i); rows.push([END - END % D - i * D, String(c), String(c * 1.1), String(c * 0.9), String(c), "0", "1", 5]); } return { error: [], result: { [key]: rows, last: END } }; };
const route = (map) => async (u) => { for (const [k, v] of Object.entries(map)) if (u.includes(k)) return typeof v === "function" ? v(u) : v; throw new Error("unexpected " + u); };

test("coin stats merge CoinLore, Coinbase and Kraken, and work out 52-week range and changes from daily closes", async () => {
  const fetcher = route({ coinlore: ok(lore), coinbase: ok({ open: "98000", low: "97000", high: "101500", last: "99990" }), kraken: ok(krakenDays(400)) });
  const st = await P.coinStats("BTC", { fetcher, now: NOW });
  assert.equal(st.price, 100000); assert.equal(st.cap, 1.98e12); assert.equal(st.circ, 19.8e6); assert.equal(st.max, 21e6);
  assert.deepEqual([st.lo, st.hi], [97000, 101500]); assert.deepEqual(st.src, { coinlore: true, coinbase: true, kraken: true });
  assert.equal(st.ch.d1, -1.5);
  const last = 50000 + 100 * 400; // newest close
  assert.ok(Math.abs(st.ch.d30 - (last / (last - 3000) - 1) * 100) < 1e-9);
  assert.ok(Math.abs(st.ch.y1 - (last / (last - 36500) - 1) * 100) < 1e-9);
  assert.equal(st.hi52, last * 1.1); assert.equal(st.full52, true);
  assert.ok(st.lo52 > (50000 + 100 * 34) * 0.9 - 1e-6 && st.lo52 < (50000 + 100 * 36) * 0.9 + 1e-6); // only the past year's lows
});

test("Litecoin (not on CoinLore) still gets price, ranges and changes; nothing is invented for cap or supply", async () => {
  const urls = [], fetcher = async (u) => { urls.push(u); return u.includes("coinbase") ? ok({ open: "80", low: "78", high: "84", last: "82" }) : ok(krakenDays(100, "XLTCZUSD")); };
  const st = await P.coinStats("LTC", { fetcher, now: NOW });
  assert.ok(!urls.some((u) => u.includes("coinlore")));
  assert.equal(st.price, 82); assert.equal(st.cap, null); assert.equal(st.circ, null); assert.equal(st.vol, null); assert.equal(st.max, null);
  assert.ok(Math.abs(st.ch.d1 - 2.5) < 1e-9); assert.equal(st.ch.y1, null); assert.equal(st.full52, false); // Kraken has only 100 days
  const html = P.coinPanel({ esc: (s) => s, base: "", name: "Litecoin", sym: "LTC", st, faq: [] }).top;
  assert.match(html, /aren't available for LTC/); assert.match(html, /since listing/);
});

test("coin stats return null when every source fails, and for unknown coins", async () => {
  assert.equal(await P.coinStats("ETH", { fetcher: async () => { throw new Error("down"); } }), null);
  assert.equal(await P.coinStats("ETH", { fetcher: async () => ({ ok: false, status: 429 }) }), null);
  assert.equal(await P.coinStats("NOPE", { fetcher: async () => ok({}) }), null);
});

test("chart reads Kraken closes for the range and drops candles before it", async () => {
  const urls = [], fetcher = async (u) => { urls.push(u); return ok(krakenDays(720)); };
  const c = await P.coinChart("BTC", "1y", { fetcher, now: NOW });
  assert.equal(urls.length, 1); assert.match(urls[0], /pair=XBTUSD&interval=1440&since=/);
  assert.equal(c.src, "Kraken"); assert.ok(c.pts[0][0] >= END - 365 * D); assert.ok(c.pts.length >= 365 && c.pts.length <= 366);
  const ts = c.pts.map((p) => p[0]); assert.deepEqual(ts, [...ts].sort((x, y) => x - y));
  await P.coinChart("DOGE", "1d", { fetcher, now: NOW }); assert.ok(urls.some((u) => /pair=XDGUSD&interval=15&/.test(u)));
  assert.equal(await P.coinChart("BTC", "5y", { fetcher, now: NOW }), null);
});

test("chart falls back to Coinbase candles, merged oldest first without duplicates, when Kraken fails", async () => {
  const urls = [], fetcher = async (u) => { urls.push(u); if (u.includes("kraken")) return ok({ error: ["EGeneral:Too many requests"] });
    const q = new URL(u).searchParams, a = Date.parse(q.get("start")) / 1000, b = Date.parse(q.get("end")) / 1000;
    const rows = []; for (let t = b; t >= a; t -= 86400) rows.push([t, 1, 2, 1, t / 1e6, 9]); return ok(rows); }; // newest first, window edges overlap
  const c = await P.coinChart("BTC", "1y", { fetcher, now: NOW });
  assert.equal(urls.filter((u) => u.includes("coinbase")).length, 2); assert.match(urls[1], /granularity=86400/);
  const ts = c.pts.map((p) => p[0]);
  assert.deepEqual(ts, [...ts].sort((x, y) => x - y)); assert.equal(new Set(ts).size, ts.length);
  assert.equal(ts.length, 366); assert.equal(c.src, "Coinbase Exchange");
});

test("FAQ answers only what the stats support, and its JSON-LD is valid FAQPage", () => {
  const st = { price: 100000, cap: 1.98e12, hi52: 126000, lo52: 74000, full52: true, circ: 19.8e6, max: 21e6, at: "2026-11-12T10:00:00Z", ch: { d1: -1.5 }, src: { coinlore: true, coinbase: true, kraken: true } };
  const faq = P.coinFaq({ name: "Bitcoin", sym: "BTC", blurb: "The first cryptocurrency.", st, base: "https://x.test" });
  const qs = faq.map(([q]) => q).join("|"), as = faq.map(([, a]) => a).join(" ");
  assert.match(qs, /What is Bitcoin/); assert.match(qs, /52-week high/i); assert.match(as, /according to CoinLore/); assert.doesNotMatch(as, /will (rise|reach|hit)|all-time/i);
  const bare = P.coinFaq({ name: "Bitcoin", sym: "BTC", blurb: "x", st: null, base: "" });
  assert.ok(bare.length < faq.length); assert.doesNotMatch(bare.map(([q]) => q).join("|"), /52-week/i);
  const ld = P.faqLd(faq, "https://x.test/bitcoin"), j = JSON.parse(ld.replace(/^<script[^>]*>|<\/script>$/g, ""));
  assert.equal(j["@type"], "FAQPage"); assert.equal(j.mainEntity.length, faq.length); assert.equal(j.mainEntity[0].acceptedAnswer["@type"], "Answer");
});

test("coin page browser code parses", () => {
  assert.doesNotThrow(() => new Function(P.COIN_JS));
});
