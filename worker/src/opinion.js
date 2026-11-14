// Opinion columns: pure helpers shared by the worker and its tests.
export const OPINION_SITES = new Set(["cr"]);
export const opinionOf = (d) => (d && d.opinion && String(d.opinion.author || "").trim() ? d.opinion : null);
export const opinionNote = (s, op) => `The views here are ${op.author}'s own, not ${s.name}'s. This is not investment advice.${op.disclosure ? ` Disclosure: ${op.disclosure}` : ""}`;
// "## " starts a section, blank lines split paragraphs, lines inside a paragraph are joined.
export function opinionSections(body) {
  const out = [];
  for (const block of String(body || "").replace(/\r/g, "").split(/\n\s*\n/)) {
    const t = block.trim(); if (!t) continue;
    const m = t.match(/^##\s+(.+?)(?:\n([\s\S]*))?$/);
    if (m) { out.push({ h: m[1].trim(), paras: m[2] ? [m[2].replace(/\s*\n\s*/g, " ").trim()] : [] }); continue; }
    if (!out.length) out.push({ h: "", paras: [] });
    out.at(-1).paras.push(t.replace(/\s*\n\s*/g, " "));
  }
  return out.filter((x) => x.h || x.paras.length);
}
export const opSlug = (t) => String(t || "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "opinion";
// Checks the admin form. Returns { err, v } or { v, data } ready to store as a draft.
export function parseOpinion(f) {
  const g = (k, n) => String(f.get(k) || "").trim().slice(0, n);
  const v = { site: g("site", 8), title: g("title", 200), dek: g("dek", 400), body: g("body", 40000), author: g("author", 120), role: g("role", 160), url: g("url", 400), bio: g("bio", 600), disclosure: g("disclosure", 600) };
  if (!OPINION_SITES.has(v.site)) return { err: "Pick a site.", v };
  if (!v.title || !v.author) return { err: "A column needs a headline and an author.", v };
  if (v.url && !/^https:\/\/[^\s"<>]+$/.test(v.url)) return { err: "The profile link must start with https://.", v };
  const sections = opinionSections(v.body);
  if (sections.reduce((n, x) => n + x.paras.join(" ").split(/\s+/).filter(Boolean).length, 0) < 150) return { err: "The body is under 150 words.", v };
  const opinion = Object.fromEntries(Object.entries({ author: v.author, role: v.role, url: v.url, bio: v.bio, disclosure: v.disclosure }).filter(([, x]) => x));
  const first = sections.find((x) => x.paras.length)?.paras[0] || "";
  const data = { sections, takeaways: [], tags: ["opinion"], faq: [], meta_description: (v.dek || first).slice(0, 160), opinion };
  return { v, data };
}
