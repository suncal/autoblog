// Keyword force ranking: every target keyword from recent articles, scored and given a unique priority 1..N.
// Pure functions over rows the Worker already has (posts, gn_ranks, views) so the ordering is testable.

const STOP = new Set("a an the and or of to in on at for by with from as is are was were be been it its this that these those here there new now how why what who more most than over under after before into about up down out not no yes says said will can could may might just also".split(" "));
const DAY = 86400000;

export const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9$%&+.-]+/g, " ").replace(/\s+/g, " ").trim();
const words = (s) => norm(s).split(" ").filter(Boolean);
const parse = (s, d) => { try { return JSON.parse(s || "") ?? d; } catch { return d; } };

// gate 10 records the article's search keyword in qc; data.focus_keyword is the pipeline's copy
export function postKeyword(p) {
  const d = typeof p.data === "string" ? parse(p.data, {}) : p.data || {};
  const fk = norm(d.focus_keyword || p.fk);
  if (fk && fk !== "none") return fk;
  const k = (String(p.qc || "").match(/keyword \\?"([^"\\]+)\\?"/) || [])[1];
  return k && k !== "none" ? norm(k) : "";
}

// too vague to ever rank: one word, filler words only, or a filler word inside a two-word phrase ("market here")
export function isJunk(kw) {
  const w = words(kw), real = w.filter((x) => !STOP.has(x) && x.length > 1);
  return !w.length || w.length === 1 && !/\d/.test(w[0]) || !real.length || real.length < w.length && w.length <= 2;
}

// a better keyword from the headline: the site's tracked phrase it contains, else a site term plus its neighbour
export function suggest(title, site) {
  const t = norm(title);
  const phrase = (site.phrases || []).find((g) => g.includes(" ") && ` ${t} `.includes(` ${g} `));
  if (phrase) return phrase;
  const w = words(title);
  for (let i = 0; i < w.length; i++) {
    if (!site.terms.has(w[i])) continue;
    const nx = w.slice(i + 1).find((x) => !STOP.has(x) && x.length > 2), pv = [...w.slice(0, i)].reverse().find((x) => !STOP.has(x) && x.length > 2);
    if (nx) return `${w[i]} ${nx}`;
    if (pv) return `${pv} ${w[i]}`;
  }
  return w.filter((x) => !STOP.has(x) && x.length > 2).slice(0, 3).join(" ");
}

export function siteTerms(s) {
  const phrases = [...parse(s.gnews, []), ...parse(s.keywords, [])].map(norm).filter(Boolean);
  return { phrases, terms: new Set(phrases.flatMap(words).filter((x) => !STOP.has(x))) };
}

// position points: page-1 positions 4-10 are the cheapest to move to the top, then 11-20; the top 3 only need defending
export const posPts = (p) => p == null ? 0 : p <= 3 ? 12 : p <= 10 ? 35 : p <= 20 ? 30 : p <= 50 ? 18 : 10;

/**
 * @param sites  [{id, name, keywords, gnews}]
 * @param posts  [{id, site, slug, title, published_at, data|fk, qc}] recent published articles
 * @param ranks  [{site, engine, query, position, at, url, post_id}] latest check per site/engine/query
 * @param best   [{site, query, best}] best position in the last 30 days
 * @param views  [{site, path, n}] search-engine visits per page, last 28 days
 */
export function rankKeywords({ sites, posts, ranks = [], best = [], views = [], now = Date.now() }) {
  const S = Object.fromEntries(sites.map((s) => [s.id, { ...s, ...siteTerms(s) }]));
  const groups = new Map();
  for (const p of posts) {
    const kw = postKeyword(p);
    if (!kw || !S[p.site]) continue;
    const k = `${p.site}|${kw}`;
    if (!groups.has(k)) groups.set(k, { site: p.site, keyword: kw, posts: [] });
    groups.get(k).posts.push(p);
  }
  const rk = {}, bst = {}, vw = {};
  for (const r of ranks) {
    if (String(r.url || "").startsWith("error:")) continue;
    const k = `${r.site}|${norm(r.query)}`;
    (rk[k] ||= []).push(r);
  }
  for (const b of best) { const k = `${b.site}|${norm(b.query)}`; if (b.best != null && (bst[k] == null || b.best < bst[k])) bst[k] = b.best; }
  for (const v of views) { const slug = String(v.path || "").split("?")[0].replace(/\/+$/, "").split("/").pop(); vw[`${v.site}|${slug}`] = (vw[`${v.site}|${slug}`] || 0) + (v.n || 0); }

  const out = [...groups.values()].map((g) => {
    const s = S[g.site], key = `${g.site}|${g.keyword}`, checks = rk[key] || [];
    g.posts.sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
    const lead = g.posts[0], w = words(g.keyword), junk = isJunk(g.keyword);
    const found = checks.filter((r) => r.position != null).sort((a, b) => a.position - b.position)[0] || null;
    const pos = found?.position ?? null, bestPos = bst[key] ?? null;
    const ageH = Math.max(0, (now - Date.parse(lead.published_at)) / 3600000);
    const visits = g.posts.reduce((a, p) => a + (vw[`${g.site}|${p.slug}`] || 0), 0);
    const inTitle = g.posts.some((p) => ` ${norm(p.title)} `.includes(` ${g.keyword} `));
    const hits = w.filter((x) => s.terms.has(x)).length;
    const parts = {
      position: posPts(pos),
      fit: s.phrases.some((ph) => ph.includes(" ") && ` ${g.keyword} `.includes(` ${ph} `)) ? 20 : hits ? 12 : 0,
      quality: junk ? 0 : w.length >= 2 && w.length <= 4 ? 15 : w.length > 4 ? 10 : 6,
      fresh: Math.round(15 * Math.max(0, 1 - ageH / (7 * 24))),
      traffic: Math.min(10, Math.round(3 * Math.log2(1 + visits))),
      cluster: Math.min(5, Math.round((g.posts.length - 1) * 2.5)),
    };
    let score = Object.values(parts).reduce((a, b) => a + b, 0);
    if (junk) score = Math.round(score * 0.3); // a vague keyword can't be pushed anywhere until it is replaced
    const ageD = Math.floor(ageH / 24), sug = junk ? suggest(lead.title, s) : "";
    const action =
      junk ? { tag: "fix", text: `Replace the keyword: "${g.keyword}" is too vague to rank.${sug && sug !== g.keyword ? ` Retarget to "${sug}".` : ""}` }
      : pos != null && pos <= 3 ? { tag: "hold", text: `Hold #${pos}: refresh the article when the story moves and link to it from every new post on this topic.` }
      : pos != null && pos <= 20 ? { tag: "push", text: `Push #${pos} into the top 3: keyword in the headline and first sentence, add fresh facts, link to it from 2 to 3 related posts.` }
      : pos != null ? { tag: "build", text: `Build up from #${pos}: expand with an FAQ or data section and add internal links to it.` }
      : !inTitle ? { tag: "fix", text: `Put "${g.keyword}" in the headline and first sentence. It isn't in the title now.` }
      : !checks.length ? { tag: "wait", text: "Waiting for its first rank check (runs every 30 minutes in rotation)." }
      : ageH < 48 ? { tag: "wait", text: "Still being indexed. Link to it from 2 to 3 related posts to speed that up." }
      : { tag: "build", text: `Not ranking after ${ageD} days: publish a follow-up that targets "${g.keyword}" and links back${bestPos ? ` (it reached #${bestPos} before)` : ""}.` };
    return { site: g.site, keyword: g.keyword, score, parts, junk, pos, best: bestPos, engine: found?.engine || "", checked: checks.length > 0,
      posts: g.posts.map((p) => ({ id: p.id, slug: p.slug, title: p.title, published_at: p.published_at })), visits, ageH, inTitle, action, suggestion: sug };
  });
  // the force ranking: a strict order with no ties, so there is always exactly one #1
  out.sort((a, b) => b.score - a.score || (a.pos ?? 999) - (b.pos ?? 999) || a.ageH - b.ageH || a.keyword.localeCompare(b.keyword) || a.site.localeCompare(b.site));
  const per = {};
  out.forEach((r, i) => { r.rank = i + 1; r.siteRank = per[r.site] = (per[r.site] || 0) + 1; });
  return out;
}
