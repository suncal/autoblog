// AutoBlog worker: storage, AI proxy, approval dashboard and public /news pages.
// Heavy work (feeds, clustering, QC) runs in pipeline/cycle.py on GitHub Actions.
import CSS from "./site.css";

const WRITE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const CHECK_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const FONTS = "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500&family=Public+Sans:wght@400;600;700&family=Source+Serif+4:ital,opsz,wght@0,8..60,400;0,8..60,500;0,8..60,650;0,8..60,700;1,8..60,500&display=swap";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const now = () => new Date().toISOString();
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const fmtET = (iso, opts = { dateStyle: "medium", timeStyle: "short" }) =>
  iso ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...opts }).format(new Date(iso)) + " ET" : "";

// ---------- auth ----------
const bearerOk = (req, env) => env.RUN_SECRET && req.headers.get("authorization") === `Bearer ${env.RUN_SECRET}`;

async function hmac(env, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`${env.ADMIN_PIN}|${env.RUN_SECRET}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function adminOk(req, env) {
  const m = (req.headers.get("cookie") || "").match(/ab_admin=(\d+)\.([0-9a-f]{64})/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return (await hmac(env, `admin|${m[1]}`)) === m[2];
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- data ----------
const getSite = (env, id) => env.DB.prepare("SELECT * FROM sites WHERE id=?").bind(id).first();
const allSites = async (env) => (await env.DB.prepare("SELECT * FROM sites ORDER BY rowid").all()).results;
const siteBase = (req, s) => (s.base_url || `${new URL(req.url).origin}/news/${s.id}`).replace(/\/$/, "");
const indexable = (s) => !!s.base_url;
// Images and forms live under the public base so they work when the site is mounted on a real domain.
const imgBase = (req, s) => (s.base_url ? siteBase(req, s) : "");
const basePath = (s) => new URL(s.base_url).pathname.replace(/\/$/, "");

// ---------- rendering ----------
// Index: append the next page when the "More stories" link nears the viewport. The link stays as the crawlable fallback.
const FEED_JS = "(()=>{const f=document.querySelector('.feed');if(!f||!('IntersectionObserver'in window))return;let busy=0;const io=new IntersectionObserver(async e=>{const a=f.querySelector('a.more');if(!e[0].isIntersecting||busy||!a)return;busy=1;a.classList.add('ld');a.textContent='Loading more stories';try{const u=new URL(a.href);u.searchParams.set('partial','1');const r=await fetch(u);if(!r.ok)throw 0;const t=document.createElement('template');t.innerHTML=await r.text();io.unobserve(a);a.replaceWith(t.content);const n=f.querySelector('a.more');if(n)io.observe(n)}catch(_){a.classList.remove('ld');a.textContent='More stories'}busy=0},{rootMargin:'800px 0px'});const a=f.querySelector('a.more');if(a)io.observe(a)})()";
// Article: progress bar + TOC for whichever story is on screen, then load the next older story underneath (max 5).
const READ_JS = "(()=>{const b=document.querySelector('.prog i');let n=0,busy=0,cur=null;const arts=()=>[...document.querySelectorAll('.art')];const tick=()=>{const as=arts();let a=as[0];for(const x of as)if(x.getBoundingClientRect().top<innerHeight*0.4)a=x;const r=a.getBoundingClientRect(),p=Math.min(1,Math.max(0,-r.top/Math.max(1,r.height-innerHeight)));if(b)b.style.transform='scaleX('+p+')';if(a!==cur){cur=a;if(a.dataset.url&&location.href!==a.dataset.url)history.replaceState(null,'',a.dataset.url);if(a.dataset.title)document.title=a.dataset.title}const m=a.closest('main');const l=[...m.querySelectorAll('.rail a')];let c=null;for(const x of l){const t=document.getElementById(x.getAttribute('href').slice(1));if(t&&t.getBoundingClientRect().top<120)c=x}l.forEach(x=>x.classList.toggle('on',x===c))};addEventListener('scroll',tick,{passive:true});if(!('IntersectionObserver'in window)||!window.DOMParser)return;const io=new IntersectionObserver(async e=>{const s=e[0];if(!s.isIntersecting||busy)return;const last=arts().pop(),nx=last.dataset.next;const lk=document.querySelector('a.more.nx');if(!nx||n>=5){io.disconnect();return}busy=1;try{const r=await fetch(nx);if(!r.ok)throw 0;const d=new DOMParser().parseFromString(await r.text(),'text/html');const m=d.querySelector('main.ag');if(!m)throw 0;n++;const k='n'+n+'-';m.removeAttribute('id');m.querySelectorAll('[id]').forEach(x=>x.id=k+x.id);m.querySelectorAll('a[href^=\"#\"]').forEach(x=>x.setAttribute('href','#'+k+x.getAttribute('href').slice(1)));m.querySelectorAll('.nl,.band,.sad').forEach(x=>x.remove());const sep=document.createElement('div');sep.className='nxt-sep';sep.setAttribute('role','separator');sep.innerHTML='<span>Next story</span>';const at=lk||document.querySelectorAll('main.ag')[n-1];at.after(sep,m);if(lk){const nl=d.querySelector('a.more.nx');if(nl)m.after(nl);lk.remove()}io.unobserve(s);const z=document.querySelector('a.more.nx');if(z&&n<5)io.observe(z)}catch(_){io.disconnect()}busy=0},{rootMargin:'1200px 0px'});const z=document.querySelector('a.more.nx');if(z)io.observe(z);tick()})()";

function shell({ s, title, desc, canonical, body, head = "", noindex }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${desc ? `<meta name="description" content="${esc(desc)}">` : ""}
${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ""}${noindex ? '<meta name="robots" content="noindex,nofollow">' : '<meta name="robots" content="index,follow,max-image-preview:large">'}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${FONTS}">
<style>${CSS}</style>${head}</head>
<body class="site" style="--ac:${esc(s?.accent || "#1d5bd6")};--ac-d:${esc(s?.accent_d || "#7aa7ff")}"><a class="skip" href="#main">Skip to content</a>${body}</body></html>`;
}

// House ads: one truthful offer per site. UTM tags only on the brand's own domain, never on partner links.
const PROMO = {
  bp: { kicker: "BrightPeak Ads", h: "Is your Meta ad spend working as hard as it should?", feats: ["Ad account setup review", "Tracking and pixel check", "Short written report"], cta: "Get my free audit", url: "https://brightpeakads.com/#audit", note: "Free · No obligation", art: "bars" },
  ld: { kicker: "LeapsDesk Pro", h: "Find long-dated calls worth holding.", feats: ["Daily LEAPS candidate scores", "Valuation, earnings and drawdown checks", "Built for 1 to 2 year positions"], cta: "See today's scores", url: "https://leapsdesk.com/", note: "$29/mo", art: "curve" },
  cb: { kicker: "CaratBase alerts", h: "Know the moment your stone's price moves.", feats: ["Pick your exact spec", "We email you when prices move", "Free to set up"], cta: "Set a free price alert", url: "https://caratbase.com/", note: "Free", art: "gem" },
};
const promo = (s) => PROMO[s.id] || { kicker: s.name, h: s.cta_h, feats: [], cta: s.cta_text, url: s.cta_url, note: "", art: "bars" };
function utm(u, s, medium) {
  try {
    const x = new URL(u), own = String(s.domain || "").replace(/^www\./, "");
    if (own && x.hostname.replace(/^www\./, "").endsWith(own)) { x.searchParams.set("utm_source", `${s.id}-news`); x.searchParams.set("utm_medium", medium); x.searchParams.set("utm_campaign", "house-ad"); }
    return x.toString();
  } catch { return u; }
}
const ART = {
  bars: `<svg viewBox="0 0 120 64" aria-hidden="true"><rect x="6" y="40" width="16" height="20" rx="3"/><rect x="30" y="30" width="16" height="30" rx="3"/><rect x="54" y="34" width="16" height="26" rx="3"/><rect x="78" y="18" width="16" height="42" rx="3"/><rect x="102" y="6" width="16" height="54" rx="3"/><path d="M8 34 L38 24 L62 28 L86 12 L112 2"/></svg>`,
  curve: `<svg viewBox="0 0 120 64" aria-hidden="true"><path class="ar" d="M2 54 C24 52 30 30 46 36 S70 50 82 26 S104 8 118 6 L118 62 L2 62Z"/><path d="M2 54 C24 52 30 30 46 36 S70 50 82 26 S104 8 118 6"/><circle cx="118" cy="6" r="3.5"/></svg>`,
  gem: `<svg viewBox="0 0 120 64" aria-hidden="true"><path class="ar" d="M40 6 H80 L100 22 L60 60 L20 22Z"/><path d="M40 6 H80 L100 22 L60 60 L20 22Z M20 22 H100 M40 6 L50 22 L60 60 L70 22 L80 6"/></svg>`,
};
function sideAd(s, v) {
  const p = promo(s), u = esc(utm(p.url, s, v === "mini" ? "rail" : "side"));
  if (v === "mini") return `<a class="sad mini" href="${u}"><span class="sad-l">From ${esc(s.name)}</span><b>${esc(p.h)}</b><span class="sad-c">${esc(p.cta)} →</span></a>`;
  return `<aside class="sad tall" aria-label="From ${esc(s.name)}"><span class="sad-l">From ${esc(s.name)}</span><div class="sad-art">${ART[p.art] || ART.bars}</div><span class="eyebrow">${esc(p.kicker)}</span><b>${esc(p.h)}</b>${p.feats.length ? `<ul>${p.feats.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}<a class="btn" href="${u}">${esc(p.cta)}</a>${p.note ? `<small>${esc(p.note)}</small>` : ""}</aside>`;
}
function header(s, base) {
  const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
  return `<div class="ub"><div class="ub-in"><time>${day}</time><span><a href="https://${esc(s.domain)}/">${esc(s.domain)}</a><a href="${esc(base)}/contribute?kind=ad">Advertise</a><a class="ub-s" href="#brief">Subscribe free</a></span></div></div><header class="sh"><div class="sh-in"><a class="logo" href="${esc(base)}/">${esc(s.name)}<span>News</span></a><nav aria-label="Sections"><a href="${esc(base)}/">Latest</a><a href="${esc(base)}/#top">Top stories</a><a href="${esc(base)}/feed.xml">RSS</a><a href="${esc(base)}/contribute">Write or advertise</a></nav><a class="btn sm" href="#brief">Get the Daily Brief</a></div></header>`;
}
function contributePage(s, base, kind, msg = "") {
  const ad = kind === "ad";
  const opt = (v, l) => `<label class="ct-opt"><input type="radio" name="kind" value="${v}"${(v === "ad") === ad ? " checked" : ""}> ${l}</label>`;
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Work with ${esc(s.name)}</span><h1>Submit an article or advertise</h1><p class="dek">Pitch a story for our ${esc(s.beat || "news")} desk, or ask about placing your product in front of our readers. An editor reads every message and replies by email.</p>${msg ? `<p class="fail">${esc(msg)}</p>` : ""}
<form class="ct-f" method="post" action="${esc(base)}/contribute"><fieldset><legend>I want to</legend>${opt("article", "Submit an article or story tip")}${opt("ad", "Advertise a product or service")}</fieldset>
<label>Your name<input name="name" required maxlength="120" autocomplete="name"></label><label>Email<input type="email" name="email" required maxlength="200" autocomplete="email"></label>
<label>Company <span class="muted">(optional)</span><input name="company" maxlength="160" autocomplete="organization"></label><label>Website or link to your draft <span class="muted">(optional)</span><input type="url" name="link" maxlength="400" placeholder="https://"></label>
<label>Message<textarea name="message" required maxlength="5000" rows="7" placeholder="For articles: the angle, your sources and why it matters now. For ads: the product, who it's for and your timing."></textarea></label>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"><button class="btn">Send to the editors</button>
<p class="nl-fine">Guest articles go through the same sourcing and fact checks as our own stories. Sponsored placements are always labeled as ads. We use your details only to reply.</p></form></main>${footer(s, base)}`;
}
const NL_FINE = "Free. We use your address only for the Brief and never share it.";
const subForm = (s, btn = "Subscribe") => `<form method="post" action="${s.base_url ? esc(s.base_url.replace(/\/$/, "")) : ""}/subscribe"><input type="hidden" name="site" value="${esc(s.id)}"><input type="email" name="email" required placeholder="you@company.com" aria-label="Email address"><button class="btn">${esc(btn)}</button></form>`;
function footer(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`;
  const aff = s.id === "cb" ? " Partner links are labeled and never shape coverage." : "";
  return `<footer class="sf"><div class="sf-nl" id="brief"><div class="sf-nl-in"><div><span class="eyebrow">The Daily Brief</span><b>The day's ${esc(s.beat || "news")}, in one short email.</b><p>${NL_FINE}</p></div>${subForm(s, "Sign me up")}</div></div><div class="sf-in"><div class="sf-brand"><a class="logo" href="${esc(base)}/">${esc(s.name)}<span>News</span></a><p>The day's ${esc(s.beat || "news")}, sourced from at least three independent publishers and checked by an editor before it runs.</p></div><nav class="sf-col" aria-label="Sections"><b>Sections</b><a href="${esc(base)}/">Latest news</a><a href="${esc(base)}/#top">Top stories</a><a href="${esc(base)}/feed.xml">RSS feed</a></nav><nav class="sf-col" aria-label="Company"><b>Company</b><a href="https://${esc(s.domain)}/">About ${esc(s.name)}</a><a href="${esc(base)}/contribute">Submit an article</a><a href="${esc(base)}/contribute?kind=ad">Advertise with us</a><a href="mailto:${esc(mail)}">Corrections</a></nav><div class="sf-col"><b>Standards</b><p>Every figure is cited. Drafted with AI assistance, edited by people.${aff}</p></div></div><div class="sf-bar"><span>© ${new Date().getFullYear()} ${esc(s.name)}. All rights reserved.</span><span>Corrections: <a href="mailto:${esc(mail)}">${esc(mail)}</a></span></div></footer>`;
}
// Newsletter card; the preview shows real recent headlines, nothing invented.
const nlForm = (s, id, h, p, heads = []) => `<aside class="nl${heads.length ? " has-mock" : ""}"${id ? ` id="${id}"` : ""}><div class="nl-h"><span class="eyebrow">The Daily Brief · ${esc(s.name)}</span><b>${esc(h)}</b><p>${esc(p)}</p>${subForm(s)}<p class="nl-fine">${NL_FINE}</p></div>${heads.length ? `<div class="nl-mock" aria-hidden="true"><div class="nl-bar"><i></i><i></i><i></i><span>The Daily Brief</span></div><small>Recent stories</small><ol>${heads.slice(0, 3).map((t) => `<li>${esc(t)}</li>`).join("")}</ol></div>` : ""}</aside>`;

// Blue Nile affiliate deep link — same params and shape slugs as caratbase/assets/partners.js
const BN_AFF = "a_aid=o3pbbkxavl0np&utm_source=pap&utm_medium=affiliates";
const BN_SHAPE = { round: "round-cut", oval: "oval-cut", princess: "princess-cut", cushion: "cushion-cut", emerald: "emerald-cut", pear: "pear-shaped", marquise: "marquise-cut", radiant: "radiant-cut", asscher: "asscher-cut", heart: "heart-shaped" };
function bnLink(o, lab) {
  const q = new URLSearchParams();
  const shape = BN_SHAPE[String(o.shape || "").toLowerCase()];
  if (shape) q.set("Shape", shape);
  const a = parseFloat(o.carat_from), b = parseFloat(o.carat_to);
  if (a > 0 && a < 20) q.set("CaratFrom", a.toFixed(2));
  if (b > 0 && b < 20 && b >= (a || 0)) q.set("CaratTo", b.toFixed(2));
  q.set("Color", "G,F,E,D"); q.set("Clarity", "VS2,VS1,VVS2,VVS1,IF,FL");
  return `https://www.bluenile.com${lab ? "/diamonds/lab-grown-diamonds" : "/diamonds"}?${q}&${BN_AFF}`;
}
function blueNileBox(d) {
  const o = d.shop || {};
  const lab = o.lab !== false;
  const shape = BN_SHAPE[String(o.shape || "").toLowerCase()] ? String(o.shape).toLowerCase() : "";
  const ct = parseFloat(o.carat_from) > 0 ? `${parseFloat(o.carat_from).toFixed(1)}${parseFloat(o.carat_to) > parseFloat(o.carat_from) ? `–${parseFloat(o.carat_to).toFixed(1)}` : ""} ct ` : "";
  const spec = `${ct}${shape || "any shape"} · G color and up · VS2 and up`;
  const btn = (l, cls) => `<a class="btn${cls}" href="${esc(bnLink(o, l))}" rel="sponsored nofollow noopener" target="_blank">${l ? "Lab-grown" : "Natural"} at Blue Nile</a>`;
  return `<aside class="shop"><div class="shop-top"><span class="eyebrow">Shop the story</span><span class="shop-tag">Partner · Blue Nile</span></div><b>Compare real stones that match this story</b><p class="shop-spec">${esc(spec)}</p><p class="shop-sub">Live inventory, pre-filtered to the specs above.</p><div class="row">${btn(lab, "")}${btn(!lab, " ghost")}</div><p class="ftc">Affiliate disclosure: we may earn a commission if you buy through these links, at no extra cost to you. It never affects what we report.</p></aside>`;
}
const shareBar = (url, title) => {
  const u = encodeURIComponent(url), t = encodeURIComponent(title);
  return `<div class="share" aria-label="Share"><a href="https://x.com/intent/post?url=${u}&text=${t}" target="_blank" rel="noopener">X</a><a href="https://www.linkedin.com/sharing/share-offsite/?url=${u}" target="_blank" rel="noopener">LinkedIn</a><a href="https://www.facebook.com/sharer/sharer.php?u=${u}" target="_blank" rel="noopener">Facebook</a><a href="mailto:?subject=${t}&body=${u}">Email</a><button type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText('${esc(url)}');this.textContent='Copied'">Copy link</button></div>`;
};

const cap = (t) => { t = String(t || "").trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
function cite(text, nSources) {
  return esc(text).replace(/\[(\d{1,2})\]/g, (m, n) => (Number(n) >= 1 && Number(n) <= nSources ? `<sup><a href="#src-${n}">${n}</a></sup>` : ""));
}

function renderArticle(req, s, post, related, opts = {}) {
  const d = parse(post.data, {});
  const sources = parse(post.sources, []);
  const base = siteBase(req, s);
  const url = `${base}/${post.slug}`;
  const pub = post.published_at || post.created_at;
  const upd = post.updated_at || pub;
  const sections = d.sections || [];
  const faq = (d.faq || []).filter((f) => f && f.q && f.a).slice(0, 5);
  const toc = sections.map((x, i) => `<li><a href="#s${i}">${esc(cap(x.h))}</a></li>`).join("") + (faq.length ? `<li><a href="#faq">FAQ</a></li>` : "");
  const faqHtml = faq.length ? `<section class="faq"><h2 id="faq">Frequently asked questions</h2>${faq.map((f) => `<details><summary>${esc(f.q)}</summary><p>${cite(f.a, sources.length)}</p></details>`).join("")}</section>` : "";
  const body = sections.map((x, i) => {
    let h = `<h2 id="s${i}">${esc(cap(x.h))}</h2>` + (x.paras || []).map((p) => `<p>${cite(p, sources.length)}</p>`).join("");
    if (i === 0 && d.table && d.table.headers?.length) {
      h += `<div class="tw"><table><caption class="muted small">${esc(d.table.caption || "")}</caption><thead><tr>${d.table.headers.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${(d.table.rows || []).map((r) => `<tr>${r.map((c) => `<td>${cite(c, sources.length)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    }
    if (i === 0 && d.pull) h += `<blockquote class="pq">${esc(String(d.pull).replace(/\s*\[\d+\]/g, ""))}</blockquote>`;
    if (i === 3 && s.id === "cb") h += blueNileBox(d);
    if (i === 1) h += `<aside class="cta-card"><div><b>${esc(s.cta_h)}</b><p>${esc(s.cta_p)}</p></div><a class="btn" href="${esc(s.cta_url)}">${esc(s.cta_text)}</a></aside>`;
    if (i === 2) h += nlForm(s, "", "The stories that matter, in one email", `The day's ${s.beat || "news"} in five minutes, with sources on every story.`);
    return h;
  }).join("");
  const words = JSON.stringify(sections).split(/\s+/).length;
  const read = Math.max(3, Math.round(words / 230));
  const img = post.image_id ? `${s.base_url ? base : new URL(req.url).origin}/img/${post.image_id}` : "";
  const src = sources.map((x, i) => `<li id="src-${i + 1}"><a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.name)}: ${esc(x.title || "")}</a> <span class="muted">· ${esc(fmtET(x.date, { dateStyle: "medium" }))}</span></li>`).join("");
  const log = (d.log || [[pub, "Published."]]).map(([t, x]) => `<li><time datetime="${esc(t)}">${esc(fmtET(t))}</time> ${esc(x)}</li>`).join("");
  const rel = related.map((r) => `<a class="rel" href="${esc(base)}/${esc(r.slug)}">${r.image_id ? `<img src="${imgBase(req, s)}/img/${esc(r.image_id)}" alt="" loading="lazy" width="320" height="180">` : ""}<span class="chip">${esc(s.section)}</span><b>${esc(r.title)}</b><span class="muted small">${esc(fmtET(r.published_at, { dateStyle: "medium" }))}</span></a>`).join("");
  const ld = [{
    "@context": "https://schema.org", "@type": "NewsArticle", headline: post.title, description: d.meta_description || post.dek,
    image: img ? [img] : undefined, datePublished: pub, dateModified: upd, mainEntityOfPage: url,
    author: { "@type": "Organization", name: `${s.name} Newsroom`, url: `https://${s.domain}/` },
    publisher: { "@type": "Organization", name: s.name, url: `https://${s.domain}/` },
    citation: sources.map((x) => x.url), keywords: (d.tags || []).join(", "),
  }, {
    "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
      { "@type": "ListItem", position: 1, name: "Home", item: `https://${s.domain}/` },
      { "@type": "ListItem", position: 2, name: "News", item: `${base}/` },
      { "@type": "ListItem", position: 3, name: post.title, item: url }],
  }];
  if (faq.length) ld.push({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faq.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: String(f.a).replace(/\s*\[\d+\]/g, "") } })) });
  const head = `<meta property="og:type" content="article"><meta property="og:title" content="${esc(post.title)}"><meta property="og:description" content="${esc(d.meta_description || post.dek)}">${img ? `<meta property="og:image" content="${esc(img)}"><meta name="twitter:card" content="summary_large_image">` : ""}
<link rel="alternate" type="application/rss+xml" href="${esc(base)}/feed.xml"><script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`;
  const by = `<b>${esc(s.name)} Newsroom</b>${s.editor ? ` · Edited by ${esc(s.editor)}` : ""} · Published <time datetime="${esc(pub)}">${esc(fmtET(pub))}</time>${upd !== pub ? ` · Updated <time datetime="${esc(upd)}">${esc(fmtET(upd, { timeStyle: "short" }))}</time>` : ""} · ${read} min read`;
  const html = `${opts.banner || ""}<div class="prog" aria-hidden="true"><i></i></div>${header(s, base)}<main class="ag" id="main"><div>${sideAd(s, "tall")}</div><article class="art" data-url="${esc(url)}" data-title="${esc(`${post.title} | ${s.name}`)}"${opts.next ? ` data-next="${esc(base)}/${esc(opts.next.slug)}"` : ""}>
<nav class="crumb" aria-label="Breadcrumb"><a href="https://${esc(s.domain)}/">Home</a> › <a href="${esc(base)}/">News</a> › <span>${esc(s.section)}</span></nav>
<span class="chip">${esc(s.section)}</span><h1>${esc(post.title)}</h1><p class="dek">${esc(post.dek)}</p>
<div class="by">${by}</div>${shareBar(url, post.title)}
${img ? `<figure><img src="${imgBase(req, s)}/img/${post.image_id}" alt="${esc(d.image_alt || post.title)}" width="1024" height="576"><figcaption>${esc(d.caption || "")} <span class="muted">Image: ${esc(s.name)} / AI-generated illustration</span></figcaption></figure>` : ""}
<div class="kt"><b>Key takeaways</b><ul>${(d.takeaways || []).map((k) => `<li>${cite(k, sources.length)}</li>`).join("")}</ul></div>
<details class="toc"><summary>In this article</summary><ol>${toc}</ol></details>
${body}
${faqHtml}
<details class="method"><summary>About this article</summary><p>Our system reads ${esc(s.beat)} coverage from established publishers every hour. A story is only written when at least three independent outlets report it. Every figure must appear in a cited source, and each draft passes automated checks for accuracy, originality and readability before a human editor approves it. Drafted with AI assistance from the sources listed. Not financial or professional advice.</p></details>
<div class="log"><b>Update log</b><ul>${log}</ul></div>
<div class="srcs"><b>Sources</b><ol>${src}</ol></div>
<div class="author"><b>About the ${esc(s.name)} Newsroom</b><p>Our desk tracks ${esc(s.beat)} every day. Each story cites at least three independent publishers and is checked by a human editor before it goes live. Spotted an error? Email ${esc(s.corrections || `corrections@${s.domain}`)}.</p></div>
${nlForm(s, "", "Get the next one in your inbox", `The day's ${s.beat || "news"} in five minutes, with sources on every story.`, related.map((r) => r.title))}
${rel ? `<h3>Related</h3><div class="rels">${rel}</div>` : ""}
</article><aside class="rail"><nav><b>In this article</b><ol>${toc}</ol>${sideAd(s, "mini")}</nav></aside></main>
${opts.next ? `<a class="more nx" href="${esc(base)}/${esc(opts.next.slug)}">Next story: ${esc(opts.next.title)}</a>` : ""}<script>${READ_JS}</script>
<div class="band"><div class="band-in"><div class="band-art">${ART[promo(s).art] || ART.bars}</div><div><span class="sad-l">From ${esc(s.name)}</span><b>${esc(promo(s).h)}</b><p>${esc(s.cta_p)}</p></div><a class="btn inv" href="${esc(utm(promo(s).url, s, "band"))}">${esc(promo(s).cta)}</a></div></div>
${footer(s, base)}`;
  return shell({ s, title: `${post.title} | ${s.name}`, desc: d.meta_description || post.dek, canonical: url, body: html, head, noindex: opts.noindex ?? !indexable(s) });
}

const PER = 12;
const card = (req, s, base, r, lead) => `<a class="card-l${lead ? " lead" : ""}" href="${esc(base)}/${esc(r.slug)}">${r.image_id ? `<img src="${imgBase(req, s)}/img/${r.image_id}" alt="" width="${lead ? 1024 : 400}" height="${lead ? 576 : 225}"${lead ? ' fetchpriority="high"' : ' loading="lazy"'}>` : "<span></span>"}<div><span class="chip">${esc(s.section)}</span><b>${esc(r.title)}</b><p>${esc(r.dek)}</p><span class="muted small"><time datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at))}</time></span></div></a>`;

async function renderIndex(req, env, s, page = 1, partial = false) {
  const base = siteBase(req, s);
  const rows = (await env.DB.prepare("SELECT id,slug,title,dek,image_id,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT ? OFFSET ?").bind(s.id, PER + 1, (page - 1) * PER).all()).results;
  const more = rows.length > PER;
  const items = rows.slice(0, PER);
  const pageUrl = (n) => n > 1 ? `${base}/?page=${n}` : `${base}/`;
  const front = page === 1 && !partial ? items.slice(0, 8) : [];
  const list = items.slice(front.length).map((r) => card(req, s, base, r, false)).join("");
  const tail = more ? `<a class="more" rel="next" href="${esc(pageUrl(page + 1))}">More stories</a>` : (page > 1 || items.length ? `<p class="end muted">You're all caught up.</p>` : "");
  if (partial) return list + tail;
  const feed = (list || (front.length ? "" : `<p class="muted">No stories published yet.</p>`)) + tail;
  const img = (r, w, h, pri) => r.image_id ? `<img src="${imgBase(req, s)}/img/${esc(r.image_id)}" alt="" width="${w}" height="${h}"${pri ? ' fetchpriority="high"' : ' loading="lazy"'}>` : "<span class=\"ph\"></span>";
  const when = (r) => `<time datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at))}</time>`;
  const [lead, ...rest] = front;
  const sec = rest.slice(0, 2), tops = rest.slice(2);
  const frontHtml = lead ? `<section class="front${front.length === 1 ? " n1" : front.length < 4 ? " nt" : ""}"><a class="hero" href="${esc(base)}/${esc(lead.slug)}">${img(lead, 1024, 576, true)}<span class="chip">${esc(s.section)}</span><h2>${esc(lead.title)}</h2><p>${esc(lead.dek)}</p>${when(lead)}</a>${sec.length ? `<div class="stack">${sec.map((r) => `<a class="sec" href="${esc(base)}/${esc(r.slug)}">${img(r, 400, 225)}<b>${esc(r.title)}</b>${when(r)}</a>`).join("")}</div>` : ""}${tops.length ? `<aside class="tops" id="top"><h2 class="kick">Top stories</h2><ol>${tops.map((r) => `<li><a href="${esc(base)}/${esc(r.slug)}"><b>${esc(r.title)}</b>${when(r)}</a></li>`).join("")}</ol></aside>` : ""}</section>` : "";
  const intro = page === 1 ? `<span class="chip">${esc(s.section)}</span><h1>${esc(s.name)} News</h1><p class="dek">The day's ${esc(s.beat)}, sourced and edited.</p>` : `<h1>${esc(s.name)} News <span class="muted">· page ${page}</span></h1>`;
  const body = `${header(s, base)}<div class="home-w"><main class="idx home" id="main">${intro}${frontHtml}${front.length ? nlForm(s, "", "Start your day already briefed", `The day's ${s.beat}, with sources on every story.`, front.map((r) => r.title)) : ""}${list ? `<h2 class="kick river-h">More news</h2>` : ""}<div class="feed" aria-live="polite">${feed}</div>${front.length ? "" : nlForm(s, "", "Start your day already briefed", `The day's ${s.beat}, with sources on every story.`)}</main><div class="home-ad">${sideAd(s, "tall")}</div></div>${footer(s, base)}<script>${FEED_JS}</script>`;
  return shell({ s, title: `${s.name} News: ${s.beat}${page > 1 ? ` (page ${page})` : ""}`, desc: `Daily ${s.beat} news from the ${s.name} newsroom, with sources on every story.`, canonical: pageUrl(page), body, noindex: !indexable(s),
    head: `<link rel="alternate" type="application/rss+xml" href="${esc(base)}/feed.xml">${page > 1 ? `<link rel="prev" href="${esc(pageUrl(page - 1))}">` : ""}${more ? `<link rel="next" href="${esc(pageUrl(page + 1))}">` : ""}` });
}

async function renderFeed(req, env, s) {
  const base = siteBase(req, s);
  const rows = (await env.DB.prepare("SELECT slug,title,dek,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 30").bind(s.id).all()).results;
  const items = rows.map((r) => `<item><title>${esc(r.title)}</title><link>${esc(base)}/${esc(r.slug)}</link><guid>${esc(base)}/${esc(r.slug)}</guid><pubDate>${new Date(r.published_at).toUTCString()}</pubDate><description>${esc(r.dek)}</description></item>`).join("");
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${esc(s.name)} News</title><link>${esc(base)}/</link><atom:link rel="self" href="${esc(base)}/feed.xml"/><atom:link rel="hub" href="${WEBSUB_HUB}"/><description>${esc(s.beat)}</description>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
}

async function renderSitemap(req, env, only) {
  const sites = (only ? [only] : await allSites(env)).filter(indexable);
  let urls = [];
  for (const s of sites) {
    const base = siteBase(req, s);
    urls.push(`<url><loc>${esc(base)}/</loc></url>`);
    const rows = (await env.DB.prepare("SELECT slug,updated_at,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 1000").bind(s.id).all()).results;
    urls = urls.concat(rows.map((r) => `<url><loc>${esc(base)}/${esc(r.slug)}</loc><lastmod>${esc(r.updated_at || r.published_at)}</lastmod></url>`));
  }
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>`, { headers: { "content-type": "application/xml" } });
}

// Google News sitemap: only stories from the last 48 hours, per Google's spec.
async function renderNewsSitemap(req, env, only) {
  const sites = (only ? [only] : await allSites(env)).filter(indexable);
  const since = new Date(Date.now() - 48 * 3600e3).toISOString();
  let urls = [];
  for (const s of sites) {
    const base = siteBase(req, s);
    const rows = (await env.DB.prepare("SELECT slug,title,published_at FROM posts WHERE site=? AND status='published' AND published_at>=? ORDER BY published_at DESC LIMIT 1000").bind(s.id, since).all()).results;
    urls = urls.concat(rows.map((r) => `<url><loc>${esc(base)}/${esc(r.slug)}</loc><news:news><news:publication><news:name>${esc(s.name)}</news:name><news:language>${esc((s.hl || "en").slice(0, 2))}</news:language></news:publication><news:publication_date>${esc(r.published_at)}</news:publication_date><news:title>${esc(r.title)}</news:title></news:news></url>`));
  }
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${urls.join("")}</urlset>`, { headers: { "content-type": "application/xml" } });
}

// ---------- distribution ----------
// Runs on approve. Search engines only accept pings for a real domain, so until base_url is set we just log it.
const WEBSUB_HUB = "https://pubsubhubbub.appspot.com/";
const indexNowKey = async (env) => (await hmac(env, "indexnow")).slice(0, 32);
const logDist = (env, postId, channel, status, detail = "") =>
  env.DB.prepare("INSERT INTO distribution (post_id, at, channel, status, detail) VALUES (?,?,?,?,?)").bind(postId, now(), channel, status, String(detail).slice(0, 300)).run();

async function distribute(req, env, id) {
  const post = await env.DB.prepare("SELECT id,site,slug FROM posts WHERE id=? AND status='published'").bind(id).first();
  if (!post) return;
  const s = await getSite(env, post.site);
  if (!indexable(s)) return logDist(env, id, "all", "waiting", "No domain set (base_url empty), so nothing was pinged.");
  const base = siteBase(req, s), url = `${base}/${post.slug}`, host = new URL(base).host;
  const key = await indexNowKey(env);
  const jobs = [
    ["indexnow", fetch("https://api.indexnow.org/indexnow", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host, key, keyLocation: `${base}/${key}.txt`, urlList: [url, `${base}/`] }) })],
    ["websub", fetch(WEBSUB_HUB, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ "hub.mode": "publish", "hub.url": `${base}/feed.xml` }) })],
  ];
  for (const [ch, pr] of jobs) {
    try { const r = await pr; await logDist(env, id, ch, r.ok ? "ok" : "error", `HTTP ${r.status}`); }
    catch (e) { await logDist(env, id, ch, "error", e?.message || e); }
  }
  await logDist(env, id, "google-news", "ok", `Listed in ${base}/news-sitemap.xml (needs Publisher Center / Search Console verification once).`);
}

// ---------- admin ----------
const adminShell = (title, body) => shell({ s: { accent: "#1d5bd6", accent_d: "#7aa7ff" }, title, noindex: true,
  head: `<style>.adm{max-width:1100px;margin:0 auto;padding:24px 16px}.adm h1{font:700 28px 'Source Serif 4',serif;margin:0 0 4px}.pill{font:500 12px 'IBM Plex Mono',monospace;padding:2px 8px;border-radius:99px;background:var(--s-soft);border:1px solid var(--s-line)}.pass{color:#1a7f37}.fail{color:#c62828}.warn{color:#9a6700}.adm form.inline{display:inline}.adm input,.adm select{font:inherit;padding:7px 9px;border:1px solid var(--s-line);border-radius:6px;background:var(--s-bg);color:var(--s-ink);max-width:100%}.adm .btn.ghost{background:transparent;color:var(--s-ink);border:1px solid var(--s-line)}.adm nav.top{display:flex;gap:14px;margin:10px 0 20px;flex-wrap:wrap}.prevbar{position:sticky;top:0;z-index:5;background:#111;color:#fff;padding:10px 16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.prevbar .btn{background:#fff;color:#111}.prevbar .btn.rej{background:#c62828;color:#fff}.qc{max-width:900px;margin:0 auto;padding:16px}</style>`,
  body });

const loginPage = (msg = "") => adminShell("AutoBlog admin", `<main class="adm"><h1>AutoBlog</h1><p class="muted">Enter the admin PIN.</p>${msg ? `<p class="fail">${esc(msg)}</p>` : ""}<form method="post" action="/admin/login"><input type="password" name="pin" autocomplete="current-password" aria-label="PIN" required> <button class="btn">Sign in</button></form></main>`);

function qcTable(qc) {
  const gates = qc?.gates || [];
  return `<div class="tw"><table><thead><tr><th>Gate</th><th>Result</th><th>Detail</th></tr></thead><tbody>${gates.map((g) => `<tr><td>${esc(g.name)}</td><td class="${g.pass ? "pass" : g.warn ? "warn" : "fail"}">${g.pass ? "Pass" : g.warn ? "Check" : "Fail"}</td><td class="small">${esc(g.detail || "")}</td></tr>`).join("")}</tbody></table></div>`;
}

async function adminHome(req, env) {
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "pending_review";
  const sites = await allSites(env);
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const counts = Object.fromEntries((await env.DB.prepare("SELECT status, COUNT(*) n FROM posts GROUP BY status").all()).results.map((r) => [r.status, r.n]));
  const rows = (await env.DB.prepare("SELECT id,site,title,status,created_at,published_at,qc,note FROM posts WHERE status=? ORDER BY created_at DESC LIMIT 100").bind(status).all()).results;
  const tabs = ["pending_review", "published", "rejected_qc", "rejected"].map((t) => `<a href="/admin?status=${t}" ${t === status ? 'aria-current="page" style="font-weight:700"' : ""}>${t.replace("_", " ")} (${counts[t] || 0})</a>`).join("");
  const list = rows.map((r) => {
    const qc = parse(r.qc, {});
    const passed = (qc.gates || []).filter((g) => g.pass).length;
    return `<tr><td><span class="pill">${esc(byId[r.site]?.name || r.site)}</span></td><td><a href="/admin/p/${r.id}"><b>${esc(r.title)}</b></a>${r.note ? `<div class="small muted">${esc(r.note)}</div>` : ""}</td><td class="small">${passed}/${(qc.gates || []).length}</td><td class="small">${esc(fmtET(r.published_at || r.created_at))}</td>
<td>${r.status === "pending_review" ? `<form class="inline" method="post" action="/admin/p/${r.id}/approve"><button class="btn sm">Approve</button></form> <form class="inline" method="post" action="/admin/p/${r.id}/reject"><button class="btn sm ghost">Reject</button></form>` : r.status === "published" ? `<a href="/news/${esc(r.site)}/" class="small">live</a> <form class="inline" method="post" action="/admin/p/${r.id}/unpublish"><button class="btn sm ghost">Unpublish</button></form>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="5" class="muted">Nothing here.</td></tr>`;
  const runs = (await env.DB.prepare("SELECT at,site,summary FROM runs ORDER BY id DESC LIMIT 12").all()).results;
  const runList = runs.map((r) => `<tr><td class="small">${esc(fmtET(r.at))}</td><td><span class="pill">${esc(r.site)}</span></td><td class="small">${esc(r.summary)}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">No cycles yet.</td></tr>`;
  return adminShell("AutoBlog queue", `<main class="adm"><h1>AutoBlog</h1><p class="muted">Every draft waits here for a human. Nothing publishes without Approve.</p>
<nav class="top">${tabs}<a href="/admin/sites">Site settings</a><a href="/admin/subscribers">Subscribers</a><a href="/admin/inquiries">Submissions</a></nav>
<div class="tw"><table><thead><tr><th>Site</th><th>Story</th><th>QC</th><th>Time</th><th></th></tr></thead><tbody>${list}</tbody></table></div>
<h3 style="margin-top:32px">Recent cycles</h3><div class="tw"><table><tbody>${runList}</tbody></table></div></main>`);
}

const distTable = (rows) => !rows.length ? "" : `<details class="qc" open><summary><b>Distribution</b></summary><table>${rows.map((r) =>
  `<tr><td>${esc(fmtET(r.at))}</td><td>${esc(r.channel)}</td><td class="${r.status === "ok" ? "pass" : r.status === "error" ? "fail" : ""}">${esc(r.status)}</td><td>${esc(r.detail)}</td></tr>`).join("")}</table></details>`;

async function adminPreview(req, env, id) {
  const post = await env.DB.prepare("SELECT * FROM posts WHERE id=?").bind(id).first();
  if (!post) return new Response("Not found", { status: 404 });
  const s = await getSite(env, post.site);
  const qc = parse(post.qc, {});
  const dist = (await env.DB.prepare("SELECT at,channel,status,detail FROM distribution WHERE post_id=? ORDER BY id").bind(id).all()).results;
  const actions = post.status === "pending_review"
    ? `<form class="inline" method="post" action="/admin/p/${post.id}/approve"><button class="btn sm">Approve and publish</button></form><form class="inline" method="post" action="/admin/p/${post.id}/reject"><button class="btn sm rej">Reject</button></form>`
    : post.status === "published" ? `<form class="inline" method="post" action="/admin/p/${post.id}/unpublish"><button class="btn sm rej">Unpublish</button></form>` : "";
  const banner = `<div class="prevbar"><a href="/admin" style="color:#fff">← Queue</a><b>${esc(post.status.replace("_", " "))}</b><span class="small">QC ${(qc.gates || []).filter((g) => g.pass).length}/${(qc.gates || []).length} · topic score ${esc(qc.score ?? "")}</span>${actions}</div>
<details class="qc" open><summary><b>QC report</b> (check the image yourself: gate 7 is visual)</summary>${qcTable(qc)}</details>${distTable(dist)}`;
  const html = renderArticle(req, s, { ...post, published_at: post.published_at || post.created_at }, [], { banner, noindex: true });
  return new Response(html.replace("<style>", `<style>.prevbar{position:sticky;top:0;z-index:5;background:#111;color:#fff;padding:10px 16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.prevbar form{display:inline}.prevbar .btn{background:#fff;color:#111}.prevbar .rej{background:#c62828;color:#fff}.qc{max-width:900px;margin:0 auto;padding:16px}.pass{color:#1a7f37}.fail{color:#c62828}.warn{color:#9a6700}`), { headers: { "content-type": "text/html; charset=utf-8" } });
}

const SITE_FIELDS = ["name", "domain", "accent", "accent_d", "ppd", "country", "lang", "hl", "gl", "range_hours", "feeds", "gnews", "keywords", "section", "beat", "cta_text", "cta_url", "cta_h", "cta_p", "enabled", "base_url", "editor", "corrections"];
async function adminSites(env, msg = "") {
  const sites = await allSites(env);
  const forms = sites.map((s) => `<section style="border-top:1px solid var(--s-line);padding:18px 0"><h3 style="margin:0 0 10px"><span class="pill" style="border-color:${esc(s.accent)}">${esc(s.id)}</span> ${esc(s.name)}</h3>
<form method="post" action="/admin/sites/${esc(s.id)}"><div class="tw"><table><tbody>${SITE_FIELDS.map((f) => `<tr><th><label for="${s.id}-${f}">${f}</label></th><td><input id="${s.id}-${f}" name="${f}" value="${esc(s[f])}" style="width:100%"></td></tr>`).join("")}
<tr><th>require_approval</th><td>On (locked)</td></tr></tbody></table></div><button class="btn sm">Save ${esc(s.name)}</button></form></section>`).join("");
  return adminShell("AutoBlog sites", `<main class="adm"><h1>Site settings</h1><nav class="top"><a href="/admin">← Queue</a></nav>${msg ? `<p class="pass">${esc(msg)}</p>` : ""}
<p class="muted small">ppd = posts per day. range_hours = how fresh every source must be. feeds / gnews / keywords are JSON arrays. Leave base_url empty to keep pages noindex on workers.dev; set it only after the site is mounted on the real domain.</p>${forms}</main>`);
}

async function adminSubscribers(env) {
  const rows = (await env.DB.prepare("SELECT site, COUNT(*) n, MAX(created_at) last FROM subscribers GROUP BY site").all()).results;
  return adminShell("Subscribers", `<main class="adm"><h1>Subscribers</h1><nav class="top"><a href="/admin">← Queue</a></nav><p class="muted">Stored only. No newsletter is sent until a sending provider is connected.</p><table><tbody>${rows.map((r) => `<tr><td>${esc(r.site)}</td><td>${r.n}</td><td class="small">${esc(fmtET(r.last))}</td></tr>`).join("") || '<tr><td class="muted">None yet.</td></tr>'}</tbody></table></main>`);
}

// ---------- router ----------
async function handle(req, env, ctx) {
  const url = new URL(req.url);
  let p = url.pathname;
  const m = req.method;
  const html = (h, status = 200, extra = {}) => new Response(h, { status, headers: { "content-type": "text/html; charset=utf-8", ...extra } });

  // Real domains (base_url like https://leapsdesk.com/news) map onto the internal /news/<id>/ routes.
  // Admin and the pipeline API answer on workers.dev only.
  if (!url.hostname.endsWith(".workers.dev")) {
    const s = (await allSites(env)).find((x) => x.base_url && new URL(x.base_url).host === url.host && (p + "/").startsWith(basePath(x) + "/"));
    if (!s) return html("Not found", 404);
    const rest = p.slice(basePath(s).length);
    if (rest === "") return Response.redirect(`${siteBase(req, s)}/`, 301);
    if (rest === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nSitemap: ${siteBase(req, s)}/sitemap.xml\nSitemap: ${siteBase(req, s)}/news-sitemap.xml\n`);
    if (rest === "/sitemap.xml") return renderSitemap(req, env, s);
    p = /^\/img\/\d+$/.test(rest) || rest === "/subscribe" || /^\/[0-9a-f]{32}\.txt$/.test(rest) ? rest : `/news/${s.id}${rest}`;
  }

  // pipeline API
  if (p.startsWith("/api/")) {
    if (!bearerOk(req, env)) return json({ error: "unauthorized" }, 401);
    if (p === "/api/ai/chat" && m === "POST") {
      const b = await req.json();
      const model = b.model === "check" ? CHECK_MODEL : WRITE_MODEL;
      const r = await env.AI.run(model, { messages: b.messages, max_tokens: b.max_tokens || 2048, temperature: b.temperature ?? 0.4, ...(b.response_format ? { response_format: b.response_format } : {}) });
      return json({ text: typeof r.response === "string" ? r.response : JSON.stringify(r.response), usage: r.usage || null });
    }
    if (p === "/api/ai/image" && m === "POST") {
      const b = await req.json();
      const r = await env.AI.run(IMAGE_MODEL, { prompt: b.prompt, steps: 8 });
      return json({ image: r.image });
    }
    if (p === "/api/ai/vision" && m === "POST") {
      // image QC: a vision model looks at the generated picture and answers the checklist in b.prompt
      const b = await req.json();
      const r = await env.AI.run(VISION_MODEL, { messages: [{ role: "user", content: [{ type: "text", text: b.prompt }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b.image}` } }] }], max_tokens: b.max_tokens || 300, temperature: 0 });
      return json({ text: typeof r.response === "string" ? r.response : JSON.stringify(r.response) });
    }
    if (p === "/api/images" && m === "POST") {
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength < 1000 || bytes.byteLength > 1900000) return json({ error: "bad size" }, 400);
      const r = await env.DB.prepare("INSERT INTO images (mime, bytes, created_at) VALUES (?,?,?)").bind(req.headers.get("content-type") || "image/jpeg", bytes, now()).run();
      return json({ id: r.meta.last_row_id });
    }
    if (p === "/api/sites") return json(await allSites(env));
    if (p === "/api/recent") {
      const site = url.searchParams.get("site");
      const since = new Date(Date.now() - 864e5 * Number(url.searchParams.get("days") || 7)).toISOString();
      const rows = (await env.DB.prepare("SELECT title, topic_key, status, created_at, sources FROM posts WHERE site=? AND created_at>? ORDER BY created_at DESC").bind(site, since).all()).results;
      const dayStart = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
      dayStart.setHours(0, 0, 0, 0);
      const offset = new Date().getTime() - new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })).getTime();
      const dayIso = new Date(dayStart.getTime() + offset).toISOString();
      const today = rows.filter((r) => r.created_at >= dayIso && r.status !== "rejected_qc").length;
      return json({ today, day_start: dayIso, recent: rows.map((r) => ({ title: r.title, topic_key: r.topic_key, status: r.status, urls: parse(r.sources, []).map((x) => x.url) })) });
    }
    if (p === "/api/drafts" && m === "POST") {
      const b = await req.json();
      const status = b.status === "rejected_qc" ? "rejected_qc" : "pending_review"; // the pipeline can never publish
      let slug = String(b.slug || "story").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
      if (await env.DB.prepare("SELECT 1 FROM posts WHERE site=? AND slug=?").bind(b.site, slug).first()) slug += "-" + Date.now().toString(36).slice(-4);
      const r = await env.DB.prepare("INSERT INTO posts (site,slug,title,dek,status,created_at,data,qc,image_id,topic_key,sources,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(b.site, slug, b.title, b.dek, status, now(), JSON.stringify(b.data || {}), JSON.stringify(b.qc || {}), b.image_id || null, b.topic_key || "", JSON.stringify(b.sources || []), b.note || "").run();
      return json({ id: r.meta.last_row_id, slug, status });
    }
    if (p === "/api/runs" && m === "POST") {
      const b = await req.json();
      await env.DB.prepare("INSERT INTO runs (at, site, summary) VALUES (?,?,?)").bind(now(), b.site || "-", String(b.summary || "").slice(0, 500)).run();
      await env.DB.prepare("DELETE FROM runs WHERE id < (SELECT MAX(id) - 500 FROM runs)").run();
      return json({ ok: true });
    }
    return json({ error: "not found" }, 404);
  }

  // admin
  if (p === "/admin/login" && m === "POST") {
    const f = await req.formData();
    if (!env.ADMIN_PIN || !safeEq(String(f.get("pin") || ""), env.ADMIN_PIN)) return html(loginPage("Wrong PIN."), 401);
    const exp = Date.now() + 7 * 864e5;
    return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": `ab_admin=${exp}.${await hmac(env, `admin|${exp}`)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800` } });
  }
  if (p === "/admin" || p.startsWith("/admin/")) {
    if (!(await adminOk(req, env))) return html(loginPage(), 401, { "x-robots-tag": "noindex" });
    if (p === "/admin") return html(await adminHome(req, env));
    if (p === "/admin/sites" && m === "GET") return html(await adminSites(env));
    if (p === "/admin/subscribers") return html(await adminSubscribers(env));
    if (p === "/admin/inquiries") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, site TEXT, kind TEXT, name TEXT, email TEXT, company TEXT, link TEXT, message TEXT, created_at TEXT)").run();
      const rows = (await env.DB.prepare("SELECT * FROM inquiries ORDER BY id DESC LIMIT 200").all()).results;
      return html(adminShell("Submissions", `<main class="adm"><h1>Article and ad submissions</h1><nav class="top"><a href="/admin">← Queue</a></nav><table><tbody>${rows.map((r) => `<tr><td>${esc(r.site)}</td><td><span class="pill">${r.kind === "ad" ? "Ad" : "Article"}</span></td><td><b>${esc(r.name)}</b><br><a href="mailto:${esc(r.email)}">${esc(r.email)}</a>${r.company ? `<br>${esc(r.company)}` : ""}${r.link ? `<br><a href="${esc(r.link)}" rel="nofollow noopener" target="_blank">${esc(r.link)}</a>` : ""}</td><td class="small" style="white-space:pre-wrap">${esc(r.message)}</td><td class="small">${esc(fmtET(r.created_at))}</td></tr>`).join("") || '<tr><td class="muted">None yet.</td></tr>'}</tbody></table></main>`));
    }
    let mm = p.match(/^\/admin\/sites\/([a-z0-9]+)$/);
    if (mm && m === "POST") {
      const f = await req.formData();
      const sets = [], vals = [];
      for (const k of SITE_FIELDS) {
        if (!f.has(k)) continue;
        let v = String(f.get(k)).trim();
        if (["feeds", "gnews", "keywords"].includes(k) && !Array.isArray(parse(v, null))) return html(await adminSites(env, `${k} must be a JSON array; nothing saved.`), 400);
        if (["ppd", "range_hours", "enabled"].includes(k)) v = Math.max(0, Math.min(k === "range_hours" ? 720 : 48, parseInt(v, 10) || 0));
        sets.push(`${k}=?`); vals.push(v);
      }
      await env.DB.prepare(`UPDATE sites SET ${sets.join(",")}, require_approval=1 WHERE id=?`).bind(...vals, mm[1]).run();
      return html(await adminSites(env, `Saved ${mm[1]}.`));
    }
    mm = p.match(/^\/admin\/p\/(\d+)$/);
    if (mm) return adminPreview(req, env, Number(mm[1]));
    mm = p.match(/^\/admin\/p\/(\d+)\/(approve|reject|unpublish)$/);
    if (mm && m === "POST") {
      const [id, act] = [Number(mm[1]), mm[2]];
      if (act === "approve") {
        const r = await env.DB.prepare("UPDATE posts SET status='published', published_at=?, updated_at=? WHERE id=? AND status='pending_review'").bind(now(), now(), id).run();
        if (r.meta?.changes) ctx.waitUntil(distribute(req, env, id));
      }
      if (act === "reject") await env.DB.prepare("UPDATE posts SET status='rejected', updated_at=? WHERE id=? AND status='pending_review'").bind(now(), id).run();
      if (act === "unpublish") await env.DB.prepare("UPDATE posts SET status='pending_review', updated_at=? WHERE id=? AND status='published'").bind(now(), id).run();
      return new Response(null, { status: 303, headers: { location: req.headers.get("referer")?.includes("/admin/p/") && act !== "reject" ? `/admin/p/${id}` : "/admin" } });
    }
    return html("Not found", 404);
  }

  // public
  if (p === "/subscribe" && m === "POST") {
    const f = await req.formData();
    const email = String(f.get("email") || "").trim().toLowerCase();
    const s = await getSite(env, String(f.get("site") || ""));
    if (!s || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return html(shell({ s, title: "Check your email address", body: `<main class="idx"><h1>That email address doesn't look right.</h1><p><a href="javascript:history.back()">Go back</a></p></main>`, noindex: true }), 400);
    await env.DB.prepare("INSERT OR IGNORE INTO subscribers (site, email, created_at) VALUES (?,?,?)").bind(s.id, email, now()).run();
    const base = siteBase(req, s);
    return html(shell({ s, title: "You're subscribed", noindex: true, body: `${header(s, base)}<main class="idx"><h1>You're on the list.</h1><p class="dek">The ${esc(s.name)} Daily Brief will reach ${esc(email)} once it launches.</p><p><a href="${esc(base)}/">Back to the news</a></p></main>${footer(s, base)}` }));
  }
  let mm = p.match(/^\/img\/(\d+)$/);
  if (mm) {
    const r = await env.DB.prepare("SELECT mime, bytes FROM images WHERE id=?").bind(Number(mm[1])).first();
    if (!r) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(r.bytes), { headers: { "content-type": r.mime, "cache-control": "public, max-age=31536000, immutable" } });
  }
  if (p === "/sitemap.xml") return renderSitemap(req, env);
  if (p === "/news-sitemap.xml") return renderNewsSitemap(req, env);
  if (p === "/robots.txt") return new Response(`User-agent: *\nDisallow: /admin\nDisallow: /api/\nSitemap: ${url.origin}/sitemap.xml\nSitemap: ${url.origin}/news-sitemap.xml\n`);
  if (/^\/[0-9a-f]{32}\.txt$/.test(p) && p.slice(1, 33) === (await indexNowKey(env))) return new Response(p.slice(1, 33));
  mm = p.match(/^\/news\/([a-z0-9]+)(?:\/(.*))?$/);
  if (mm) {
    const s = await getSite(env, mm[1]);
    if (!s) return html("Not found", 404);
    const rest = (mm[2] || "").replace(/\/$/, "");
    const robots = indexable(s) ? {} : { "x-robots-tag": "noindex" };
    if (indexable(s) && url.hostname.endsWith(".workers.dev")) return Response.redirect(`${siteBase(req, s)}/${rest}`, 301);
    if (mm[2] === undefined) return Response.redirect(`${url.origin}/news/${s.id}/`, 301);
    if (rest === "") {
      const page = Math.min(500, Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1));
      if (url.searchParams.get("partial") === "1") return html(await renderIndex(req, env, s, page, true), 200, { "x-robots-tag": "noindex" });
      return html(await renderIndex(req, env, s, page), 200, robots);
    }
    if (rest === "feed.xml") return renderFeed(req, env, s);
    if (rest === "contribute") {
      const base = siteBase(req, s);
      if (m !== "POST") return html(shell({ s, title: `Write for or advertise with ${s.name}`, body: contributePage(s, base, url.searchParams.get("kind")) }), 200, robots);
      const f = await req.formData();
      const g = (k, n) => String(f.get(k) || "").trim().slice(0, n);
      const kind = g("kind", 10) === "ad" ? "ad" : "article", email = g("email", 200).toLowerCase(), name = g("name", 120), msg = g("message", 5000);
      if (g("website", 10)) return html(shell({ s, title: "Thanks", noindex: true, body: `${header(s, base)}<main class="idx"><h1>Thanks, we got it.</h1></main>${footer(s, base)}` }));
      if (!name || !msg || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return html(shell({ s, title: "Check the form", noindex: true, body: contributePage(s, base, kind, "Please add your name, a valid email and a message.") }), 400);
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, site TEXT, kind TEXT, name TEXT, email TEXT, company TEXT, link TEXT, message TEXT, created_at TEXT)").run();
      await env.DB.prepare("INSERT INTO inquiries (site,kind,name,email,company,link,message,created_at) VALUES (?,?,?,?,?,?,?,?)").bind(s.id, kind, name, email, g("company", 160), g("link", 400), msg, now()).run();
      return html(shell({ s, title: "Thanks, the editors have it", noindex: true, body: `${header(s, base)}<main class="idx"><span class="eyebrow">Received</span><h1>Thanks, ${esc(name.split(" ")[0])}. The editors have it.</h1><p class="dek">We read every ${kind === "ad" ? "advertising request" : "pitch"} and reply to ${esc(email)} if it's a fit.</p><p><a href="${esc(base)}/">Back to the news</a></p></main>${footer(s, base)}` }));
    }
    if (rest === "news-sitemap.xml") return renderNewsSitemap(req, env, s);
    const post = await env.DB.prepare("SELECT * FROM posts WHERE site=? AND slug=? AND status='published'").bind(s.id, rest).first();
    if (!post) return html(shell({ s, title: "Story not found", body: `${header(s, siteBase(req, s))}<main class="idx"><h1>Story not found</h1><p><a href="${esc(siteBase(req, s))}/">See the latest news</a></p></main>`, noindex: true }), 404);
    const related = (await env.DB.prepare("SELECT slug,title,image_id,published_at FROM posts WHERE site=? AND status='published' AND id<>? ORDER BY published_at DESC LIMIT 3").bind(s.id, post.id).all()).results;
    const next = await env.DB.prepare("SELECT slug,title FROM posts WHERE site=? AND status='published' AND published_at<? ORDER BY published_at DESC LIMIT 1").bind(s.id, post.published_at).first();
    return html(renderArticle(req, s, post, related, { next }), 200, robots);
  }
  if (p === "/") {
    const sites = await allSites(env);
    return html(shell({ s: null, title: "AutoBlog", noindex: true, body: `<main class="idx"><h1>AutoBlog newsrooms</h1>${sites.map((s) => `<p><a href="/news/${esc(s.id)}/">${esc(s.name)} News</a> <span class="muted">· ${esc(s.beat)}</span></p>`).join("")}</main>` }), 200, { "x-robots-tag": "noindex" });
  }
  return html("Not found", 404);
}

export default {
  async fetch(req, env, ctx) {
    try { return await handle(req, env, ctx); }
    catch (e) { return json({ error: String(e?.message || e) }, 500); }
  },
};
