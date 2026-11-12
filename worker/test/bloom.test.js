// node --test test/ : Market Bloom crawler + merge, with CoinGecko mocked and D1 as node:sqlite.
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
const coin = (i, cap) => ({ id: `c${i}`, symbol: `s${i}`, name: `Coin ${i}`, current_price: 1.23456789, market_cap: cap, total_volume: 10, price_change_percentage_1h_in_currency: 0.123, price_change_percentage_24h_in_currency: -2.345, price_change_percentage_7d_in_currency: 5, market_cap_rank: cap ? i : null });
// A fake market of `total` coins; pages past the end return []. `limit` makes calls after N fail with 429.
function fake(total, limit = 1e9) {
  let calls = 0;
  return { calls: () => calls, fetcher: async (u) => { calls++; if (calls > limit) return { ok: false, status: 429 }; const p = +new URL(u).searchParams.get("page");
    const rows = []; for (let i = (p - 1) * B.PER + 1; i <= Math.min(total, p * B.PER); i++) rows.push(coin(i, i > total - 30 ? 0 : 1e9 / i));
    return { ok: true, json: async () => rows }; } };
}
const nap = async () => {};

test("compact keeps the fields the bloom needs, rounded", () => {
  assert.deepEqual(B.compact(coin(3, 5e8)), ["c3", "S3", "Coin 3", 1.23457, 500000000, 10, 0.12, -2.35, 5, 3]);
});

test("crawl stores head pages, rotates tail, and finds the end of the list", async () => {
  const env = { DB: d1() }, f = fake(B.PER * 6 + 40); // 7 pages, the last one short
  const r1 = await B.crawlMarket(env, { tail: 2, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r1.done, [1, 2, 3, 4, 5, 6]);
  const r2 = await B.crawlMarket(env, { tail: 2, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r2.done, [1, 2, 3, 4, 7]); assert.equal(r2.last, 7);
  const m = await B.bloomData(env);
  assert.equal(m.coins.length, B.PER * 6 + 40); assert.equal(m.complete, true); assert.equal(m.noCap, 30);
  assert.equal(m.coins[0][0], "c1"); assert.equal(m.coins.at(-1)[4], 0); // largest first, no-cap coins last
});

test("crawl stops on a rate limit and resumes from the same page next run", async () => {
  const env = { DB: d1() }, f = fake(B.PER * 20, 5);
  const r = await B.crawlMarket(env, { tail: 3, fetcher: f.fetcher, sleep: nap });
  assert.deepEqual(r.done, [1, 2, 3, 4, 5]); assert.equal(r.cursor, 6); assert.equal(r.stopped, 429); // page 6 failed, so the next run starts there
  const m = await B.bloomData(env); assert.equal(m.complete, false); assert.equal(m.pages, 5);
});

test("merge drops duplicates when the list shifted between page fetches", () => {
  const row = (p, ids) => ({ page: p, at: `2026-11-12T0${p}:00:00Z`, data: JSON.stringify(ids.map((id, i) => [id, id, id, 1, 100 - i - p * 10, 0, 0, 0, 0, i])) });
  const m = B.merge([row(1, ["a", "b"]), row(2, ["b", "c"])]);
  assert.deepEqual(m.coins.map((c) => c[0]), ["a", "b", "c"]); assert.equal(m.headAt, "2026-11-12T01:00:00Z"); assert.equal(m.newest, "2026-11-12T02:00:00Z");
});
