// node --test test/ : opinion columns (parsing, validation, labels).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as O from "../src/opinion.js";

const form = (o) => ({ get: (k) => o[k] ?? null });
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

test("body text splits into sections and paragraphs", () => {
  const s = O.opinionSections("Lead para\nwraps here.\n\n## The case\nFirst point.\n\nSecond point.\r\n\r\n##   Empty\n\n\n");
  assert.deepEqual(s, [
    { h: "", paras: ["Lead para wraps here."] },
    { h: "The case", paras: ["First point.", "Second point."] },
    { h: "Empty", paras: [] },
  ]);
  assert.deepEqual(O.opinionSections(""), []);
});

test("slug is clean, capped and never empty", () => {
  assert.equal(O.opSlug("Why Bitcoin’s ETF Era Isn't Over!"), "why-bitcoins-etf-era-isnt-over");
  assert.equal(O.opSlug("???"), "opinion");
  assert.ok(O.opSlug("a ".repeat(100)).length <= 80);
});

test("a post only counts as opinion with a named author", () => {
  assert.equal(O.opinionOf({ opinion: { author: "  " } }), null);
  assert.equal(O.opinionOf({}), null);
  assert.equal(O.opinionOf(null), null);
  assert.equal(O.opinionOf({ opinion: { author: "Ana Ruiz" } }).author, "Ana Ruiz");
});

test("the note names the author, says it isn't advice, and adds any disclosure", () => {
  const s = { name: "CryptoBorne" };
  assert.equal(O.opinionNote(s, { author: "Ana" }), "The views here are Ana's own, not CryptoBorne's. This is not investment advice.");
  assert.match(O.opinionNote(s, { author: "Ana", disclosure: "Holds ETH." }), /advice\. Disclosure: Holds ETH\.$/);
});

test("the admin form is checked before anything is stored", () => {
  const ok = { site: "cr", title: "Stablecoins need audits", author: "Ana Ruiz", body: `## Why\n${words(160)}` };
  assert.equal(O.parseOpinion(form({ ...ok, site: "ld" })).err, "Pick a site."); // only opinion sites
  assert.match(O.parseOpinion(form({ ...ok, author: "" })).err, /headline and an author/);
  assert.match(O.parseOpinion(form({ ...ok, url: "http://x.com" })).err, /https/);
  assert.match(O.parseOpinion(form({ ...ok, url: 'https://x.com/"><script>' })).err, /https/);
  assert.match(O.parseOpinion(form({ ...ok, body: words(149) })).err, /under 150 words/);
  const r = O.parseOpinion(form({ ...ok, role: "Founder", disclosure: "" }));
  assert.equal(r.err, undefined);
  assert.deepEqual(r.data.opinion, { author: "Ana Ruiz", role: "Founder" }); // empty fields dropped
  assert.deepEqual(r.data.tags, ["opinion"]); assert.equal(r.data.sections[0].h, "Why");
  assert.equal(r.data.meta_description.length, 160); // falls back to the first paragraph, capped
  assert.equal(O.parseOpinion(form({ ...ok, dek: "Short dek" })).data.meta_description, "Short dek");
});
