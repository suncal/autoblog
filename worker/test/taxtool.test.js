import { test } from "node:test";
import assert from "node:assert/strict";
import { daResult, daBody, DA_SOURCES } from "../src/taxtool.js";

const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

test("no sales means no form", () => assert.equal(daResult({ sold: "no" }).verdict, "unlikely"));
test("self-custody only means no form, boxes I and L", () => {
  const r = daResult({ sold: "yes", where: "self" });
  assert.equal(r.verdict, "unlikely");
  assert.ok(r.points.some((p) => p.includes("box I") && p.includes("box L")));
});
test("broker + covered coins point to boxes G and J", () => {
  const r = daResult({ sold: "yes", where: "broker", what: "coins", bought: "in" });
  assert.equal(r.verdict, "likely");
  assert.ok(r.points.some((p) => p.includes("box G") && p.includes("box J")));
});
test("noncovered coins point to boxes H and K; stablecoin and NFT thresholds shown for a mix", () => {
  const r = daResult({ sold: "yes", where: "unsure", what: "mix", bought: "out" });
  assert.equal(r.verdict, "maybe");
  const all = r.points.join(" ");
  for (const s of ["box H", "box K", "$10,000", "$600"]) assert.ok(all.includes(s), s);
});
test("daResult survives toString for the browser", () => {
  const f = new Function(`return (${daResult.toString()})`)();
  assert.deepEqual(f({ sold: "yes", where: "both", what: "coins", bought: "mix" }), daResult({ sold: "yes", where: "both", what: "coins", bought: "mix" }));
});
test("page has questions, signup, FAQ schema, IRS sources and the not-advice note", () => {
  const h = daBody({ esc, base: "https://cryptoborne.com", signup: "<aside class=nl>SIGNUP</aside>" });
  assert.ok(h.includes("SIGNUP") && h.includes('"FAQPage"') && h.includes("not tax, legal or investment advice"));
  assert.equal((h.match(/<fieldset/g) || []).length, 4);
  for (const [, u] of DA_SOURCES) { assert.ok(u.startsWith("https://www.irs.gov/")); assert.ok(h.includes(u)); }
});
