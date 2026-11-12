import test from "node:test";
import assert from "node:assert/strict";
import { MAGNETS, CROSS, SOURCES, cleanSource, cleanPost, cleanTopic, isBot, magnetFor, guideBody, confirmEmail } from "../src/signup.js";

const SITES = ["bp", "ld", "cb", "cr", "aw", "ps", "as"];

test("every site has a lead magnet", () => {
  for (const id of SITES) assert.ok(MAGNETS[id]?.title, id);
});

test("hosted guides carry sections, sources and a disclaimer", () => {
  for (const [id, m] of Object.entries(MAGNETS)) {
    if (m.url) continue;
    assert.ok(m.sections.length >= 2, id);
    assert.ok(m.sources.length >= 2, id);
    assert.ok(m.note.length > 20, id);
    for (const [, u] of m.sources) assert.match(u, /^https:\/\//);
  }
});

test("guides use no links that failed the link check", () => {
  const all = JSON.stringify(MAGNETS);
  for (const b of ["consumer.ftc.gov", "ftc.gov/business-guidance", "healthy-sleep-habits", "gia.edu/4cs", "4cs.gia.edu"]) assert.ok(!all.includes(b), b);
});

test("magnet link uses the site's own guide page unless it has its own", () => {
  assert.equal(magnetFor({ id: "ps" }, "https://paysums.com/news/").url, "https://paysums.com/news/guide");
  assert.equal(magnetFor({ id: "ld" }, "https://leapsdesk.com/news").url, "https://leapsdesk.com/free");
  assert.equal(magnetFor({ id: "zz" }, "https://example.com"), null);
});

test("cross-site offers point at real sites and never at themselves", () => {
  for (const [from, list] of Object.entries(CROSS)) {
    assert.ok(SITES.includes(from));
    for (const to of list) { assert.ok(SITES.includes(to)); assert.notEqual(to, from); }
  }
});

test("source is allow-listed", () => {
  for (const s of SOURCES) assert.equal(cleanSource(s), s);
  assert.equal(cleanSource("<script>"), "other");
  assert.equal(cleanSource(undefined), "other");
});

test("post id must be a positive integer", () => {
  assert.equal(cleanPost("42"), 42);
  for (const v of ["0", "-1", "1.5", "abc", null, undefined, ""]) assert.equal(cleanPost(v), null);
});

test("topic must be one of the site's desks", () => {
  assert.equal(cleanTopic("Taxes", ["Taxes", "Wages"]), "Taxes");
  assert.equal(cleanTopic("Hacks", ["Taxes"]), null);
  assert.equal(cleanTopic("", ["Taxes"]), null);
});

test("honeypot flags only a filled field", () => {
  assert.equal(isBot(""), false);
  assert.equal(isBot(null), false);
  assert.equal(isBot("x"), true);
});

test("guide page escapes content and includes the signup block", () => {
  const html = guideBody({ name: "A<b" }, { title: "T", pitch: "p", sections: [{ h: "H", items: ["i"] }], sources: [["S", "https://e.com"]], note: "N" }, "<form></form>");
  assert.ok(html.includes("A&lt;b"));
  assert.ok(html.includes("<form></form>"));
  assert.ok(html.includes("window.print()"));
});

test("confirmation email has the link, postal address and an opt-out line", () => {
  const e = confirmEmail({ id: "ps", name: "PaySums", accent: "#123456", postal_address: "1 Main St" }, "https://paysums.com/news/confirm?u=1&t=abc");
  assert.ok(e.html.includes("confirm?u=1&amp;t=abc"));
  assert.ok(e.text.includes("confirm?u=1&t=abc"));
  for (const b of [e.html, e.text]) { assert.ok(b.includes("1 Main St")); assert.ok(b.includes("ignore this email")); }
});

test("reminder email says it is a reminder and the only one, with the same link", () => {
  const s = { id: "ps", name: "PaySums", accent: "#123456", postal_address: "1 Main St" };
  const first = confirmEmail(s, "https://paysums.com/news/confirm?u=1&t=abc");
  const r = confirmEmail(s, "https://paysums.com/news/confirm?u=1&t=abc", true);
  assert.ok(r.subject.startsWith("Reminder:"));
  assert.ok(!first.subject.startsWith("Reminder:"));
  for (const b of [r.html, r.text]) { assert.ok(b.includes("only reminder")); assert.ok(b.includes("1 Main St")); }
  assert.ok(r.html.includes("confirm?u=1&amp;t=abc"));
  assert.ok(first.text.includes("one reminder at most"));
});

import { suggestEmail, isDisposable } from "../src/signup.js";

test("common domain typos get a suggestion, real domains do not", () => {
  assert.equal(suggestEmail("jane.doe@gmial.com"), "jane.doe@gmail.com");
  assert.equal(suggestEmail("a@hotmail.con"), "a@hotmail.com");
  assert.equal(suggestEmail("a@gmail.com"), null);
  assert.equal(suggestEmail("a@company.io"), null);
});

test("throwaway inboxes are flagged, normal ones are not", () => {
  assert.ok(isDisposable("x@mailinator.com"));
  assert.ok(isDisposable("x@eu.yopmail.com"));
  assert.ok(!isDisposable("x@gmail.com"));
  assert.ok(!isDisposable("x@notmailinator.com"));
});
