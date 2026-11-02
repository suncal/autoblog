import { test } from "node:test";
import assert from "node:assert/strict";
import { isJunk, suggest, siteTerms, rankKeywords, postKeyword, posPts, hasKw, firstSentence, pickKeyword, sameFacts, keywordNeeds, topical } from "../src/keywords.js";

const NOW = Date.parse("2026-11-02T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600000).toISOString();
const site = { id: "ld", name: "LeapsDesk", keywords: JSON.stringify(["leaps options", "stock market"]), gnews: "[]" };
const post = (id, kw, h, title = `Why ${kw} matters today`) => ({ id, site: "ld", slug: `s${id}`, title, published_at: ago(h), data: JSON.stringify({ focus_keyword: kw }) });

test("junk keywords are detected", () => {
  for (const k of ["hurt", "market here", "the", ""]) assert.equal(isJunk(k), true, k);
  for (const k of ["leaps options", "nvidia earnings beat", "bitcoin 2026"]) assert.equal(isJunk(k), false, k);
});

test("postKeyword falls back to the qc gate keyword", () => {
  assert.equal(postKeyword({ data: "{}", qc: 'gate 10: keyword \\"Fed Rate Cut\\" found' }), "fed rate cut");
  assert.equal(postKeyword({ data: JSON.stringify({ focus_keyword: "none" }) }), "");
});

test("suggest prefers a tracked phrase in the headline", () => {
  assert.equal(suggest("Buying LEAPS options after a dip", siteTerms(site)), "leaps options");
});

test("force ranking is strict, with striking distance first and junk last", () => {
  const posts = [post(1, "leaps options", 60), post(2, "hurt", 1), post(3, "stock market rally", 60), post(4, "stock market crash", 60), post(5, "apple leaps", 2)];
  const ranks = [
    { site: "ld", engine: "bingweb", query: "leaps options", position: 6, url: "x" },
    { site: "ld", engine: "bingweb", query: "stock market rally", position: null, url: "" },
    { site: "ld", engine: "bingweb", query: "stock market crash", position: null, url: "" },
  ];
  const out = rankKeywords({ sites: [site], posts, ranks, now: NOW });
  assert.deepEqual(out.map((r) => r.rank), [1, 2, 3, 4, 5]);
  assert.equal(out[0].keyword, "leaps options");
  assert.equal(out[0].action.tag, "push");
  assert.equal(out.at(-1).keyword, "hurt");
  assert.equal(out.at(-1).action.tag, "fix");
  assert.equal(out.find((r) => r.keyword === "stock market rally").action.tag, "build");
  assert.equal(out.find((r) => r.keyword === "apple leaps").action.tag, "wait");
  // identical scores still get distinct ranks
  assert.equal(new Set(out.map((r) => r.rank)).size, out.length);
});

test("position points favour 4-10 over the top 3", () => {
  assert.ok(posPts(6) > posPts(2) && posPts(15) > posPts(40) && posPts(null) === 0);
});

test("short real words are not filler", () => {
  for (const k of ["us economy", "datavault ai"]) assert.equal(isJunk(k), false, k);
});

const ST = { phrases: ["meta ads", "fed rates"], terms: new Set(["meta", "ads", "fed", "rates"]) };

test("hasKw matches whole words only", () => {
  assert.ok(hasKw("Meta Ads costs jump 20%", "meta ads"));
  assert.ok(!hasKw("Metamorphic adsorption", "meta ads"));
  assert.ok(!hasKw("anything", ""));
});

test("firstSentence stops at the first sentence end", () => {
  assert.equal(firstSentence("The Fed held rates. Markets rose 2.5% after."), "The Fed held rates.");
  assert.equal(firstSentence("No period here"), "No period here");
});

test("pickKeyword keeps a good keyword, replaces a vague one from the headline", () => {
  assert.equal(pickKeyword("Meta Ads costs jump in Q3", ST, "meta ads costs"), "meta ads costs");
  assert.equal(pickKeyword("Why Meta Ads costs jump in Q3", ST, "market here"), "meta ads");
  const k = pickKeyword("Bitcoin miners sell reserves as prices slide", { phrases: [], terms: new Set() }, "hurt");
  assert.ok(k && hasKw("Bitcoin miners sell reserves as prices slide", k) && k.split(" ").length >= 2);
});

test("sameFacts rejects rewrites that change numbers or citations", () => {
  assert.ok(sameFacts("Rates rose 0.25% [1].", "Fed rates rose 0.25% [1]."));
  assert.ok(!sameFacts("Rates rose 0.25% [1].", "Fed rates rose 0.5% [1]."));
  assert.ok(!sameFacts("Rates rose 0.25% [1].", "Fed rates rose 0.25%."));
});

test("keywordNeeds flags a missing first-sentence and meta keyword", () => {
  const post = { title: "Fed rates hold steady in November", data: { focus_keyword: "fed rates", meta_description: "The central bank paused.", sections: [{ h: "x", paras: ["The central bank paused. Fed rates stay put."] }] } };
  const n = keywordNeeds(post, ST);
  assert.equal(n.kw, "fed rates");
  assert.ok(n.needLead && n.needMeta && !n.changedKw);
});

test("topical prefers shared headline words, then recency", () => {
  const post = { id: 1, title: "Fed rates hold steady", data: {} };
  const rows = [
    { id: 2, title: "Bitcoin slides", published_at: "2026-11-02" },
    { id: 3, title: "What fed rates mean for mortgages", published_at: "2026-10-01" },
    { id: 4, title: "Rates and the dollar", published_at: "2026-10-20" },
    { id: 1, title: "Fed rates hold steady", published_at: "2026-11-01" },
  ];
  assert.deepEqual(topical(post, rows, 3).map((r) => r.id), [3, 4, 2]);
});
