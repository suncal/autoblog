// AutoBlog worker: storage, AI proxy, approval dashboard and public /news pages.
// Heavy work (feeds, clustering, QC) runs in pipeline/cycle.py on GitHub Actions.
import CSS from "./site.css";
import ADMIN_CSS from "./admin.css";
import { publishSocial, processSocial, socialConfig, PLATFORMS, creds, isLive, MAX_ATTEMPTS } from "./social.js";
import { withAccounts, listAccounts } from "./accounts.js";
import { rankKeywords, siteTerms, keywordNeeds, pickKeyword, hasKw, isJunk, norm as kwNorm, firstSentence, sameFacts, topical } from "./keywords.js";
import { connectStart, connectCallback, connectPick, connectForm, connectDisconnect, accountStatus, refreshDue, FORM, missingApp } from "./connect.js";
import { marketData, pricesBody, convertBody, learnBody, learnLd, searchRows, searchBody } from "./crypto.js";
import { coinStats, coinChart, coinFaq, coinPanel, faqLd, RANGES as CHART_RANGES } from "./coins.js";
import { crawlMarket, maybeCrawl, bloomData, bloomBody, bloomPromo, tickerData } from "./bloom.js";
import { compassBody, snapshot, historyData } from "./compass.js";
import { OPINION_SITES, opinionOf, opinionNote, opSlug, parseOpinion } from "./opinion.js";
import { daBody } from "./taxtool.js";
import { tsOn, tsBox, tsScript, verifyTurnstile } from "./turnstile.js";
let TS_KEY = ""; // Turnstile site key for this request; "" while Turnstile is off
let FT = ""; // signed fill-time token put in every signup form; bots that post instantly or without it are dropped
const FT_MIN = 3000, FT_MAX = 86400000;
async function ftOk(env, v) {
  const [t, sig] = String(v || "").split(".");
  const age = Date.now() - Number(t);
  return !!sig && age >= FT_MIN && age <= FT_MAX && sig === (await hmac(env, "ft|" + t)).slice(0, 16);
}
import { cleanSource, cleanPost, cleanTopic, isBot, confirmEmail, CROSS, MAGNETS, magnetFor, guideBody, suggestEmail, isDisposable } from "./signup.js";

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

// Bing Webmaster Tools ownership tags, per site (public values, not secrets).
const BING_VERIFY = { cr: "760AAD551433F1AC90658B8E73225E57" };
// Per-site GA4 + Cloudflare Web Analytics (realtime). Keyed by site id.
const SITE_ANALYTICS = { cr: { ga: "G-RZ2M9GR902", cf: "d2262a0efe364979b2c4f22db1ba010a" } };
const analyticsTags = (s) => {
  const a = SITE_ANALYTICS[s?.id];
  if (!a) return "";
  return (a.ga ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${a.ga}"></script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());gtag('config','${a.ga}');</script>` : "")
    + (a.cf ? `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${a.cf}"}'></script>` : "");
};

function shell({ s, title, desc, canonical, body, head = "", noindex }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${BING_VERIFY[s?.id] ? `<meta name="msvalidate.01" content="${BING_VERIFY[s.id]}">` : ""}${desc ? `<meta name="description" content="${esc(desc)}">` : ""}
${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ""}${noindex ? '<meta name="robots" content="noindex,nofollow">' : '<meta name="robots" content="index,follow,max-image-preview:large">'}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${FONTS}">
<style>${CSS}</style>${s ? `<link rel="icon" href="${esc(pubBase(s))}/favicon.svg" type="image/svg+xml"><meta name="theme-color" content="${esc(s.accent || "#111")}">` : ""}${analyticsTags(s)}${head}</head>
<body class="site${LAYOUT[s?.id] ? " " + LAYOUT[s.id] : ""}${s?.id ? ` sid-${esc(s.id)}` : ""}" style="--ac:${esc(s?.accent || "#1d5bd6")};--ac-d:${esc(s?.accent_d || "#7aa7ff")}"><a class="skip" href="#main">Skip to content</a>${body}${TS_KEY && body.includes('class="cf-ts"') ? tsScript(TS_KEY) : ""}</body></html>`;
}

// Per-site homepage layout. "cd" = dark markets layout with a live price ticker.
const LAYOUT = { cr: "cd", ld: "cd", ps: "cd" };
// Official social profiles per site, linked from the masthead, footer, article end, newsletter box and emails.
const FOLLOW = { cr: [["X", "https://x.com/Crypto_Borne", "@Crypto_Borne"], ["Bluesky", "https://bsky.app/profile/cryptoborne.bsky.social", "@cryptoborne.bsky.social"]] };
const follows = (s) => FOLLOW[s.id] || [];
const followA = (s, label = (n) => n, sep = "") => follows(s).map(([n, u]) => `<a href="${u}" target="_blank" rel="me noopener" aria-label="${esc(s.name)} on ${n}">${label(n)}</a>`).join(sep);
// Brand marks. cr: a violet tile holding an open "C" ring around a block (the coin and the chain), legible at 16px.
const MARK = {
  ld: { word: "<b>Leaps<span>Desk</span></b>", svg: (id) => `<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e0a526"/><stop offset="1" stop-color="#7a5306"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#${id})"/><path d="M7 22.5 13 16.5 17 19.5 25 10.5" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M19.6 10.2H25.4V16" fill="none" stroke="#fff3d6" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>` },
  ps: { word: "<b>Pay<span>Sums</span></b>", svg: (id) => `<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--ac)"/><stop offset="1" stop-color="#0b2a22"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#${id})"/><rect x="8" y="17" width="4" height="7" rx="1" fill="#fff"/><rect x="14" y="13" width="4" height="11" rx="1" fill="#fff"/><rect x="20" y="8" width="4" height="16" rx="1" fill="#fff"/></svg>` },
  cr: { word: "<b>Crypto<span>Borne</span></b>", svg: (id) => `<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#4c1d95"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#${id})"/><path d="M22.4 9.6A9 9 0 1 0 22.4 22.4" fill="none" stroke="#fff" stroke-width="4.2"/><path d="M16 11.6 20.4 16 16 20.4 11.6 16Z" fill="#ddd6fe"/></svg>` },
};
const markSvg = (s, id = "mk") => MARK[s.id]?.svg(id) || `<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="${esc(s.accent || "#1d5bd6")}"/><text x="16" y="22.5" text-anchor="middle" font-family="Georgia,serif" font-size="19" font-weight="700" fill="#fff">${esc(s.name.charAt(0))}</text></svg>`;
const favicon = (s) => markSvg(s, "g").replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
const logoInner = (s) => `${markSvg(s, `mk${Math.random().toString(36).slice(2, 7)}`)}${MARK[s.id]?.word || `<b>${esc(s.name)}</b>`}`;
// Live coin prices straight from CoinGecko's free API in the reader's browser; the strip stays hidden if the fetch fails.
const TICKER_JS = "(()=>{const t=document.getElementById('tk');if(!t)return;const r=t.querySelector('.tk-r');const C=[['BTC','bitcoin'],['ETH','ethereum'],['XRP','ripple'],['BNB','binancecoin'],['SOL','solana'],['DOGE','dogecoin'],['ADA','cardano'],['AVAX','avalanche-2'],['LINK','chainlink'],['SUI','sui'],['XLM','stellar'],['HBAR','hedera-hashgraph'],['BCH','bitcoin-cash'],['LTC','litecoin'],['DOT','polkadot'],['SHIB','shiba-inu'],['UNI','uniswap'],['PEPE','pepe'],['AAVE','aave'],['NEAR','near'],['APT','aptos'],['ETC','ethereum-classic'],['POL','polygon-ecosystem-token'],['ATOM','cosmos'],['ARB','arbitrum'],['OP','optimism'],['FIL','filecoin']];const S={},E={};let built=false;const f=n=>n>=1000?n.toLocaleString('en-US',{maximumFractionDigits:0}):n>=1?n.toFixed(2):n>=.01?n.toFixed(4):n.toPrecision(3);function build(){const cell=s=>'<span data-s=\"'+s+'\"><b>'+s+'</b><em>$—</em><i>—</i></span>';const h=C.map(c=>cell(c[0])).join('');r.innerHTML='<div class=\"tk-t\">'+h+h+'</div>';r.querySelector('.tk-t').style.animationDuration=(C.length*4)+'s';r.querySelectorAll('span[data-s]').forEach(e=>(E[e.dataset.s]=E[e.dataset.s]||[]).push(e));built=true;t.hidden=false}function paint(s){const d=S[s];if(!d||!E[s])return;const c=d.o?(d.p-d.o)/d.o*100:d.c||0;const dir=d.last==null?0:d.p>d.last?1:d.p<d.last?-1:0;E[s].forEach(e=>{e.querySelector('em').textContent='$'+f(d.p);const i=e.querySelector('i');i.className=c<0?'dn':'up';i.textContent=(c<0?'▼':'▲')+Math.abs(c).toFixed(2)+'%';if(dir){e.classList.remove('fu','fd');void e.offsetWidth;e.classList.add(dir>0?'fu':'fd')}});d.last=d.p}async function seed(){try{const j=await(await fetch((t.dataset.base||'')+'/ticker.json')).json();C.forEach(([s])=>{const v=j.p&&j.p[s];if(!v||!v[0])return;const d=S[s]||(S[s]={});if(d.ws&&Date.now()-d.ws<120000)return;d.p=v[0];d.c=v[1];d.o=0;paint(s)});const g=j.g,G=document.getElementById('tkg');if(g&&g.cap&&G){const T=g.cap>=1e12?(g.cap/1e12).toFixed(2)+'T':(g.cap/1e9).toFixed(0)+'B',ch=+g.ch||0;G.innerHTML='<span><u>Market cap</u><b>$'+T+'</b><i class=\"'+(ch<0?'dn':'up')+'\">'+(ch<0?'▼':'▲')+Math.abs(ch).toFixed(2)+'%</i></span>'+(g.btc?'<span class=\"tk-x\"><u>BTC dom.</u><b>'+(+g.btc).toFixed(1)+'%</b></span>':'');G.hidden=false}}catch(_){}}const q={};let w,back=1000;function live(){try{w=new WebSocket('wss://ws-feed.exchange.coinbase.com')}catch(_){return}w.onopen=()=>{back=1000;w.send(JSON.stringify({type:'subscribe',product_ids:C.map(c=>c[0]+'-USD'),channels:['ticker']}))};w.onmessage=m=>{let x;try{x=JSON.parse(m.data)}catch(_){return}if(x.type!=='ticker'||!x.price)return;q[x.product_id.split('-')[0]]=x};w.onclose=()=>{setTimeout(live,back);back=Math.min(back*2,30000)}}setInterval(()=>{for(const s in q){const x=q[s];delete q[s];const d=S[s]||(S[s]={});d.p=+x.price;d.o=+x.open_24h;d.ws=Date.now();paint(s)}},600);build();const rr=()=>{document.querySelectorAll('.cd-rr [data-s],.lv[data-s]').forEach(e=>{(E[e.dataset.s]=E[e.dataset.s]||[]).push(e);paint(e.dataset.s)});document.querySelectorAll('.brk[data-t]').forEach(b=>{const a=Date.now()-new Date(b.dataset.t);if(a>=0&&a<72e5)b.hidden=false})};document.readyState==='loading'?document.addEventListener('DOMContentLoaded',rr):rr();seed();live();setInterval(seed,60000)})()";
const MO_JS = "(()=>{const m=document.getElementById('mo');if(!m)return;const row=k=>m.querySelector('[data-k=\"'+k+'\"]');const show=k=>{row(k).hidden=false;m.hidden=false};const T=n=>n>=1e12?'$'+(n/1e12).toFixed(2)+' trillion':'$'+(n/1e9).toFixed(0)+' billion';fetch((m.dataset.base||'')+'/ticker.json').then(r=>r.json()).then(j=>{const d=j&&j.g;if(!d)return;const cap=d.cap,ch=d.ch,dom=d.btc;if(cap){const r=row('cap');r.querySelector('em').textContent=T(cap);const i=r.querySelector('i');if(typeof ch==='number'){i.className=ch<0?'dn':'up';i.textContent=(ch<0?'▼':'▲')+Math.abs(ch).toFixed(2)+'% 24h'}else i.remove();show('cap')}if(dom){row('dom').querySelector('em').textContent=dom.toFixed(1)+'%';show('dom')}}).catch(()=>{});fetch('https://api.alternative.me/fng/?limit=1').then(r=>r.json()).then(j=>{const x=j&&j.data&&j.data[0];if(!x)return;const v=+x.value;if(!(v>=0&&v<=100))return;const r=row('fng');r.querySelector('em').textContent=v+' / 100';r.querySelector('small').textContent=x.value_classification;r.querySelector('.mo-bar span').style.left=v+'%';show('fng')}).catch(()=>{})})()";
const STK_JS = "(()=>{const t=document.getElementById('tk');if(!t)return;const B=t.dataset.base,L=JSON.parse(t.dataset.l);const r=t.querySelector('.tk-r');const E={},S={};const n2=v=>v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});const fm=(s,p)=>s==='^TNX'?p.toFixed(2)+'%':s[0]==='^'?n2(p):'$'+n2(p);const cell=s=>'<span data-s=\"'+s+'\"><b>'+L[s]+'</b><em>—</em><i>—</i></span>';const h=Object.keys(L).map(cell).join('');r.innerHTML='<div class=\"tk-t\">'+h+h+'</div>';r.querySelector('.tk-t').style.animationDuration=(Object.keys(L).length*4)+'s';function reg(){document.querySelectorAll('[data-s]').forEach(e=>{const s=e.dataset.s;if(!(E[s]=E[s]||[]).includes(e))E[s].push(e)})}function spk(e,k){const g=e.querySelector('svg.spk');if(!g||!k||k.length<2)return;const lo=Math.min(...k),hi=Math.max(...k),w=80,h=24;g.innerHTML='<polyline fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.6\" points=\"'+k.map((v,i)=>(i*w/(k.length-1)).toFixed(1)+','+(hi===lo?h/2:h-2-(v-lo)/(hi-lo)*(h-4)).toFixed(1)).join(' ')+'\"/>'}function paint(d){(E[d.s]||[]).forEach(e=>{const m=e.querySelector('em'),i=e.querySelector('i');if(m)m.textContent=fm(d.s,d.p);if(i&&d.c!=null){i.className=d.c<0?'dn':'up';i.textContent=(d.c<0?'▼':'▲')+Math.abs(d.c).toFixed(2)+'%'}e.classList.toggle('neg',d.c<0);spk(e,d.k);const o=S[d.s];if(o!=null&&o!==d.p){e.classList.remove('fu','fd');void e.offsetWidth;e.classList.add(d.p>o?'fu':'fd')}});S[d.s]=d.p}async function go(){reg();const sy=Object.keys(E).slice(0,30);try{const j=await(await fetch(B+'/q?s='+encodeURIComponent(sy.join(',')))).json();(j.q||[]).forEach(paint);t.hidden=false;const at=Math.max(...(j.q||[]).map(x=>x.t||0));if(at)document.querySelectorAll('[data-at]').forEach(e=>e.textContent='Delayed · as of '+new Date(at*1000).toLocaleTimeString('en-US',{timeZone:'America/New_York',hour:'numeric',minute:'2-digit'})+' ET')}catch(_){}}const brk=()=>document.querySelectorAll('.brk[data-t]').forEach(b=>{const a=Date.now()-new Date(b.dataset.t);if(a>=0&&a<72e5)b.hidden=false});const st=()=>{brk();go();setInterval(()=>{if(!document.hidden)go()},60000)};document.readyState==='loading'?document.addEventListener('DOMContentLoaded',st):st()})()";
// Stock tape for LeapsDesk and PaySums: delayed Yahoo Finance quotes through this site's /q endpoint.
const TAPE = { ld: ["^GSPC", "^IXIC", "^DJI", "^RUT", "^VIX", "^TNX", "GC=F", "CL=F", "BTC-USD", "AAPL", "MSFT", "NVDA", "GOOGL", "AMZN", "META", "TSLA", "AVGO", "JPM"], ps: ["^GSPC", "^IXIC", "^DJI", "^TNX", "GC=F", "CL=F"] };
const stkName = (sym) => (STK.get(sym) || [sym, sym])[1];
const ticker = (s, base = "") => {
  if (s.id === "cr") return `<div class="tk" id="tk" data-base="${esc(base)}" hidden><a class="tk-l" href="${esc(base)}/bloom" title="See the whole market in Market Bloom">Markets</a><div class="tk-g" id="tkg" hidden></div><div class="tk-r"></div><small>Coinbase<span>· CoinLore</span></small></div><script>${TICKER_JS}</script>`;
  const t = TAPE[s.id];
  if (!t) return "";
  const l = Object.fromEntries(t.map((x) => [x, x[0] === "^" || x.includes("=") || x.includes("-") ? stkName(x) : x]));
  return `<div class="tk stk" id="tk" hidden data-base="${esc(base)}" data-l="${esc(JSON.stringify(l))}"><span class="tk-l">Markets</span><div class="tk-r"></div><small>Yahoo Finance · <span data-at>delayed</span></small></div><script>${STK_JS}</script>`;
};

// House ads: one truthful offer per site. UTM tags only on the brand's own domain, never on partner links.
const PROMO = {
  bp: { kicker: "BrightPeak Ads", h: "Is your Meta ad spend working as hard as it should?", feats: ["Ad account setup review", "Tracking and pixel check", "Short written report"], cta: "Get my free audit", url: "https://brightpeakads.com/#audit", note: "Free · No obligation", art: "bars" },
  ld: { kicker: "LeapsDesk Pro", h: "Find long-dated calls worth holding.", feats: ["Daily LEAPS candidate scores", "Valuation, earnings and drawdown checks", "Built for 1 to 2 year positions"], cta: "See today's scores", url: "https://leapsdesk.com/", note: "$29/mo", art: "curve" },
  cr: { kicker: "Advertise on CryptoBorne", h: "Put your brand in front of crypto readers.", feats: ["Homepage and article placements", "Sponsored Daily Brief slots", "Clearly labeled, no paid coverage"], cta: "Ask about advertising", url: "/advertise", note: "Sponsorships open", art: "coin" },
  cb: { kicker: "CaratBase alerts", h: "Know the moment your stone's price moves.", feats: ["Pick your exact spec", "We email you when prices move", "Free to set up"], cta: "Set a free price alert", url: "https://caratbase.com/", note: "Free", art: "gem" },
  aw: { kicker: "AlarmWake", h: "Wake up on time, right from your browser.", feats: ["Free online alarm clock", "No app or download", "Works on any device"], cta: "Set a free alarm", url: "https://alarmwake.com/", note: "Free", art: "curve" },
  ps: { kicker: "PaySums documents", h: "Pay stubs, W-2s, 1099s and leases in minutes.", feats: ["Preview free, with a watermark", "Clean PDF from $2.99, pay once", "Made in your browser, no account"], cta: "Browse documents", url: "https://paysums.com/documents/", note: "Any 10 documents for $29", art: "doc", p: "Pay stubs, tax forms, letters and leases. Preview free, then download a clean PDF from $2.99. Pay once, no account." },
  as: { kicker: "AscentWork", h: "Find employers that sponsor work visas.", feats: ["US, UK, Canada and Europe", "Search by country and role", "Visa routes explained"], cta: "Search sponsoring employers", url: "https://ascentwork.com/", note: "Free", art: "curve" },
};
// BrightPeak's paid offers. Each part shows only once its link is set (Stripe Payment Link, Cal.com page).
const BP_OFFER = { audit_url: "", audit_price: "", book_url: "" };
function bpOfferBox(s) {
  const o = BP_OFFER, free = PROMO.bp;
  const paid = o.audit_url && o.audit_price ? `<div class="ofr-c"><span class="sad-l">Done for you</span><b>Paid Meta ads audit</b><ul><li>Events Manager, pixel and Conversions API check</li><li>Campaign and account structure review</li><li>Written report with the fixes, in order</li></ul><div class="ofr-p"><strong>${esc(o.audit_price)}</strong><span>Fixed price · pay once</span></div><a class="btn" href="${esc(o.audit_url)}" rel="noopener">Buy the audit</a></div>` : "";
  const book = o.book_url ? `<a class="btn ghost" href="${esc(o.book_url)}" rel="noopener">Book a call</a>` : "";
  return `<aside class="ofr${paid ? " two" : ""}" aria-label="From BrightPeak Ads"><div class="ofr-c"><span class="sad-l">From BrightPeak Ads</span><b>${esc(free.h)}</b><ul>${free.feats.map((f) => `<li>${esc(f)}</li>`).join("")}</ul><div class="ofr-p"><strong>Free</strong><span>No obligation</span></div><div class="ofr-r"><a class="btn" href="${esc(utm(free.url, s, "offer"))}">${esc(free.cta)}</a>${book}</div></div>${paid}</aside>`;
}
const promo = (s) => { const p = PROMO[s.id]; return p ? (p.url.startsWith("/") ? { ...p, url: pubBase(s) + p.url } : p) : promoDefault(s); };
const promoDefault = (s) => ({ kicker: s.name, h: s.cta_h, feats: [], cta: s.cta_text, url: s.cta_url, note: "", art: "bars" });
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
  coin: `<svg viewBox="0 0 120 64" aria-hidden="true"><circle class="ar" cx="60" cy="32" r="27"/><circle cx="60" cy="32" r="27" fill="none"/><circle cx="60" cy="32" r="20" fill="none"/><path d="M54 20 V44 M60 17 V21 M60 43 V47 M54 20 H64 a6 6 0 0 1 0 12 H54 M54 32 H66 a6 6 0 0 1 0 12 H54"/></svg>`,
  doc: `<svg viewBox="0 0 120 64" aria-hidden="true"><path class="ar" d="M34 4 H74 L88 18 V60 H34Z"/><path d="M34 4 H74 L88 18 V60 H34Z M74 4 V18 H88 M42 26 H80 M42 34 H80 M42 42 H66"/><circle class="ar" cx="86" cy="48" r="11"/><path d="M80 48 L84.5 52.5 L92 44"/></svg>`,
  gem: `<svg viewBox="0 0 120 64" aria-hidden="true"><path class="ar" d="M40 6 H80 L100 22 L60 60 L20 22Z"/><path d="M40 6 H80 L100 22 L60 60 L20 22Z M20 22 H100 M40 6 L50 22 L60 60 L70 22 L80 6"/></svg>`,
};
// House-ad rotation: sites with several own offers rotate them hourly; tall and mini on one page never match.
const HOUSE = {
  cr: [
    { ...PROMO.cr },
    { ...PROMO.ld, from: "LeapsDesk · sister site" },
    { kicker: "Write for CryptoBorne", h: "Have a sourced take on crypto? Pitch us.", feats: ["Analysis, explainers and op-eds", "Every figure needs a source", "Reviewed by a human editor"], cta: "Submit an article", url: "/contribute", note: "Free to submit", art: "coin" },
    { kicker: "The Daily Brief", h: "The day's crypto news in one email.", feats: ["Every story links its sources", "No price predictions", "One email a day"], cta: "Get the Brief", url: "#brief", note: "Free", art: "bars" },
  ],
};
HOUSE.ps = [
  { ...PROMO.ps },
  { kicker: "PaySums pay stubs", h: "Need proof of pay? Make a pay stub in minutes.", feats: ["Employee or 1099 contractor", "Preview free before you pay", "Clean PDF for $7.99"], cta: "Make a pay stub", url: "https://paysums.com/pay-stub-generator/", note: "$7.99 · pay once", art: "doc" },
  { kicker: "PaySums W-4", h: "Get your withholding right with a filled W-4.", feats: ["Works out your W-4 lines", "Download the filled form", "Preview free"], cta: "Fill my W-4", url: "https://paysums.com/w4-calculator/", note: "$4.99", art: "bars" },
  { kicker: "PaySums 1099-NEC", h: "Paying contractors? File 1099-NECs by January 31.", feats: ["One form or a whole batch", "Made in your browser", "Preview free"], cta: "Make 1099-NECs", url: "https://paysums.com/1099-nec-generator/", note: "$2.99 per form", art: "doc" },
  { kicker: "PaySums calculator", h: "See your take-home pay before payday.", feats: ["Federal and state tax estimates", "Hourly or salary", "Free, no sign-up"], cta: "Calculate my paycheck", url: "https://paysums.com/", note: "Free", art: "bars" },
];
// PaySums document catalogue (prices from paysums.com/documents). [path, code, name, line, price, topic regex]
const PS_DOCS = [
  ["pay-stub-generator/", "STUB", "Pay stub", "Proof of pay for employees, with taxes and year-to-date totals.", "$7.99", /pay ?stub|paycheck|wage|salary|minimum wage|pay rise|raise|overtime|earn/i],
  ["w2-generator/", "W-2", "W-2 forms", "Year-end wage statements for your employees.", "$2.99/form", /w-?2|employer|tax season|filing season|irs/i],
  ["1099-nec-generator/", "1099", "1099-NEC", "Report what you paid contractors. Due January 31.", "$2.99/form", /1099|contractor|freelanc|gig|self-employ/i],
  ["w4-calculator/", "W-4", "W-4 + filled form", "Set your withholding and download the filled form.", "$4.99", /withhold|w-?4|refund|tax bracket|tax cut|tax bill|tax law|income tax|irs/i],
  ["estimated-tax-vouchers/", "1040", "Quarterly tax vouchers", "Estimated tax for the quarter, with 1040-ES vouchers.", "$4.99", /estimated tax|quarterly|self-employ|freelanc|1040|side hustle/i],
  ["income-verification-letter/", "LTR", "Income verification letter", "A letter confirming pay, for landlords and lenders.", "$4.99", /mortgage|loan|lender|landlord|apartment|rent|credit|verify/i],
  ["lease-agreement-generator/", "LEASE", "Residential lease", "A lease for your rental, ready to sign.", "$9.99", /rent|lease|landlord|tenant|housing|home price|eviction/i],
  ["contractor-agreement-generator/", "AGMT", "Contractor agreement", "Scope, pay and terms for independent contractors.", "$9.99", /contractor|freelanc|gig|misclassif/i],
  ["offer-letter-generator/", "OFFER", "Job offer letter", "A clear offer letter with pay, start date and terms.", "$4.99", /hiring|hire|job offer|recruit|jobs report|payrolls|labor market|job market/i],
  ["compare-job-offers/", "VS", "Compare job offers", "Line up two offers after tax and benefits.", "$4.99", /job offer|switch jobs|raise|salary|benefits/i],
  ["total-compensation-statement/", "COMP", "Total compensation statement", "Show staff the full value of pay and benefits.", "$9.99", /benefits|compensation|retention|bonus/i],
  ["payroll/", "PAY", "Payroll ledger", "Run payroll and keep the ledger in one place.", "$12/mo", /small business|payroll|employer/i],
  ["uk/payslip-generator/", "UK", "UK payslip", "PAYE payslips with tax and National Insurance.", "$5.99", /uk|britain|british|hmrc|national insurance|chancellor|england|scotland|london/i],
  ["uk/p60-generator/", "P60", "P60", "The UK end-of-year pay and tax summary.", "$5.99", /uk|britain|british|hmrc|chancellor/i],
  ["in/salary-slip-generator/", "INR", "India salary slip", "Salary slips with Indian earnings and deductions.", "$1.79", /india|rupee/i],
];
const DOC_TOP = [0, 1, 2, 3, 5, 6, 7, 8];
const docCard = (s, x, m) => `<a class="dc" href="${esc(utm(`https://paysums.com/${x[0]}`, s, m))}"><span class="dc-ic" aria-hidden="true">${x[1]}</span><b>${esc(x[2])}</b><span>${esc(x[3])}</span><em>${esc(x[4])}</em></a>`;
const docFoot = (s, m) => `<p class="docs-f"><span><b>Any 10 documents for $29</b> · Preview free · Pay once, no account · Made in your browser</span><a href="${esc(utm("https://paysums.com/documents/", s, m))}">See all documents →</a></p>`;
// In-article box: documents that match the story's topic, best match first, topped up with the best sellers.
function docBox(s, post, d) {
  if (s.id !== "ps") return "";
  const h = `${post.title} ${post.dek}`, t = [...(d.tags || []), ...(d.takeaways || [])].join(" ");
  const sc = PS_DOCS.map((x, i) => [i, (x[5].test(h) ? 2 : 0) + (x[5].test(t) ? 1 : 0)]).filter((x) => x[1]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const pick = [...new Set([...sc, 0, 1, 2])].slice(0, 3);
  return `<section class="docs" aria-label="From PaySums"><span class="sad-l">From PaySums</span><h2 class="docs-h">Need the paperwork?</h2><p class="docs-p">Make it on PaySums. Preview it free, then download a clean PDF.</p><div class="docs-g">${pick.map((i) => docCard(s, PS_DOCS[i], "article")).join("")}</div>${docFoot(s, "article")}</section>`;
}
const docGrid = (s) => s.id !== "ps" ? "" : `<section class="docs wide" aria-label="From PaySums"><div class="docs-t"><div><span class="sad-l">From PaySums</span><h2 class="docs-h">Documents for pay, tax and rent</h2><p class="docs-p">Pay stubs, tax forms, letters and leases. Preview free; clean PDF from $2.99.</p></div><div class="docs-b"><b>Any 10 documents</b><strong>$29</strong><span>Pay once · no account</span><a class="btn inv" href="${esc(utm("https://paysums.com/documents/", s, "home"))}">Browse all documents</a></div></div><div class="docs-g">${DOC_TOP.map((i) => docCard(s, PS_DOCS[i], "home")).join("")}</div></section>`;
function housePick(s, v) {
  const l = HOUSE[s.id];
  if (!l) return promo(s);
  const p = l[(new Date().getUTCHours() + (v === "mini" ? 0 : 1)) % l.length];
  return p.url.startsWith("/") ? { ...p, url: pubBase(s) + p.url } : p;
}
function sideAd(s, v) {
  const p = housePick(s, v), u = esc(utm(p.url, s, v === "mini" ? "rail" : "side")), from = `From ${esc(p.from || s.name)}`;
  if (v === "mini") return `<a class="sad mini" href="${u}"><span class="sad-l">${from}</span><b>${esc(p.h)}</b><span class="sad-c">${esc(p.cta)} →</span></a>`;
  return `<aside class="sad tall" aria-label="${from}"><span class="sad-l">${from}</span><div class="sad-art">${ART[p.art] || ART.bars}</div><span class="eyebrow">${esc(p.kicker)}</span><b>${esc(p.h)}</b>${p.feats.length ? `<ul>${p.feats.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}<a class="btn" href="${u}">${esc(p.cta)}</a>${p.note ? `<small>${esc(p.note)}</small>` : ""}</aside>`;
}
// A labelled, fixed-size (IAB 300x250) advertiser slot. Until it is sold it says so and links to the advertise page; it never imitates editorial.
function adSlot(s, base) {
  return `<aside class="adslot" aria-label="Advertisement"><span class="ad-l">Advertisement</span><a class="ad-box" href="${esc(utm(base + "/advertise", s, "slot"))}"><span class="ad-k">This space is open</span><b>Reach ${esc(s.name)} readers here</b><span class="ad-m">300 × 250 · homepage rail and article pages · always labelled</span><em>See ad options →</em></a></aside>`;
}
function header(s, base) {
  const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (LAYOUT[s.id] === "cd") return cdHeader(s, base, day);
  return `<div class="ub"><div class="ub-in"><time>${day}</time><span><a href="https://${esc(s.domain)}/">${esc(s.domain)}</a><a href="${esc(base)}/advertise">Advertise</a><a class="ub-s" href="#brief">Subscribe free</a></span></div></div><header class="sh"><div class="sh-in"><a class="logo" href="${esc(base)}/">${esc(s.name)}<span>News</span></a><nav aria-label="Sections"><a href="${esc(base)}/">Latest</a><a href="${esc(base)}/#top">Top stories</a><a href="${esc(base)}/feed.xml">RSS</a><a href="${esc(base)}/contribute">Write or advertise</a></nav><a class="btn sm" href="#brief">Get the Daily Brief</a></div></header>${ticker(s, base)}`;
}
// CoinDesk-style masthead: dark utility strip, monogram wordmark, desk nav, Subscribe/Advertise, <details> menu on phones.
const deskId = (n) => `desk-${n.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
function cdHeader(s, base, day) {
  const b = esc(base);
  const links = [["Latest", `${b}/`], ...(s.id === "cr" ? [["Prices", `${b}/prices`], ["Market Bloom", `${b}/bloom`], ["Compass", `${b}/compass`]] : []), ...(DESKS[s.id] || []).map(([n]) => [n, `${b}/${deskSlug(n)}`]), ...(s.id === "cr" ? [["Opinion", `${b}/opinion`], ["Learn", `${b}/learn`]] : []), ["Write for us", `${b}/contribute`]];
  const nav = links.map(([n, u]) => `<a href="${u}">${esc(n)}</a>`).join("");
  // Desktop bar: one row, never wrapping. Market tools sit under one "Markets" menu; "Write for us" lives in the utility strip.
  const desks = (DESKS[s.id] || []).map(([n]) => [n, `${b}/${deskSlug(n)}`]);
  const mk = s.id === "cr" ? desks.find(([n]) => n === "Markets") : null;
  const tools = mk ? [["Markets news", mk[1], "The latest market stories"], ["Prices", `${b}/prices`, "Top 100 coins, live"], ["Market Bloom", `${b}/bloom`, "Every coin, sized by market value"], ["Compass", `${b}/compass`, "Where the money is moving now"], ["1099-DA checker", `${b}/1099-da`, "Will you get one, and what it means"]] : [];
  const flat = [["Latest", `${b}/`], ...desks.filter((d) => d !== mk), ...(s.id === "cr" ? [["Opinion", `${b}/opinion`], ["Learn", `${b}/learn`]] : [])];
  const drop = tools.length ? `<div class="cdm-dd"><button type="button" aria-haspopup="true" aria-expanded="false">Markets<svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true"><path d="m1 1 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button><div class="cdm-pop" role="menu">${tools.map(([n, u, d]) => `<a role="menuitem" href="${u}"><b>${esc(n)}</b><span>${esc(d)}</span></a>`).join("")}</div></div>` : "";
  const bar = `<a href="${flat[0][1]}">${esc(flat[0][0])}</a>${drop}${flat.slice(1).map(([n, u]) => `<a href="${u}">${esc(n)}</a>`).join("")}${s.id === "cr" ? "" : `<a href="${b}/contribute">Write for us</a>`}`;
  return `<div class="cdu"><div class="cdu-in"><time>${day}</time><span><a href="${b}/contribute">Submit an article</a><a href="${b}/advertise">Advertise</a><a href="${b}/feed.xml">RSS</a>${followA(s)}<a class="cdu-s" href="#brief">The Daily Brief</a></span></div></div><header class="sh cdm"><div class="sh-in"><details class="cdm-menu"><summary aria-label="Menu"><i></i><i></i><i></i></summary><nav aria-label="Menu">${nav}<a href="${b}/advertise">Advertise</a><a href="#brief">Subscribe to the Brief</a></nav></details><a class="logo cdm-logo" href="${b}/">${logoInner(s)}</a><nav class="cdm-nav" aria-label="Sections">${bar}</nav><div class="cdm-act"><a class="cdm-q" href="${b}/search" aria-label="Search"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></a><a class="btn sm cdm-gh" href="${b}/advertise">Advertise</a><a class="btn sm" href="#brief">Subscribe</a></div></div></header>${ticker(s, base)}`;
}
// Topic desks per site. A story goes to the first desk whose pattern matches its title or tags; the last desk is the fallback.
const DESKS = {
  bp: [["Creative", /creative|video|reels?\b|ugc|copywrit|design|ad formats?|carousel/i], ["Performance", /\bcp[mca]\b|roas|cost|budget|conversion|attribution|pixel|capi|benchmark|performance|bidding/i], ["Platform", /./]],
  ld: [["Earnings", /earnings|revenue|guidance|quarter|\beps\b|profit|results/i], ["Options", /\boptions? (market|trad|activity|volume|flow)|\bleaps\b|implied volatility|\bvix\b|strike price|options expir|call options|put options/i], ["Markets", /./]],
  cb: [["Lab-Grown", /lab[- ]?(grown|created)|synthetic|\bcvd\b|hpht/i], ["Trade", /tariff|export|import|de beers|\bmin(e|es|ing)\b|rough|retail|trade|sales|jewell?er/i], ["Prices", /./]],
  cr: [["Security", /\bhack|exploit|stolen|\btheft|breach|drain|scam|fraud|launder|sanction|phishing|ponzi/i], ["ETFs", /\betfs?\b|\betps?\b|exchange[- ]traded/i], ["Policy", /\bsec\b|regulat|\blaws?\b|\bbill\b|congress|senate|lawsuit|court|\btax|policy|\bban\b|\bcftc\b|treasury|lawmaker|government/i], ["DeFi", /defi|protocol|staking|\bdex\b|layer[- ]?2|stablecoin|liquidity|lending|yield|tokeniz/i], ["Markets", /./]],
  aw: [["Research", /study|studies|research|scientists|trial|journal|finds|linked/i], ["Health", /apnea|insomnia|disorder|melatonin|medic|health|heart|brain|dementia|teen|child/i], ["Sleep", /./]],
  ps: [["Taxes", /\btax|irs|withholding|bracket|deduction|refund|filing/i], ["Wages", /wage|salary|raise|overtime|minimum|pay gap|jobs report|hiring/i], ["Money", /./]],
  as: [["US Visas", /h-1b|uscis|green card|\bus\b|united states|american|trump|daca|\bopt\b/i], ["UK & Europe", /\buk\b|britain|british|home office|skilled worker|eu\b|europe|germany|netherlands|ireland|denmark|blue card/i], ["World", /./]],
};
// The headline decides first; tags only break a tie when the headline matches no specific desk.
const deskFor = (s, post, d) => { const l = DESKS[s.id]; if (!l) return ""; const pick = (t) => l.slice(0, -1).find(([, re]) => re.test(t)); return (pick(post.title) || pick((d.tags || []).join(" ")) || l[l.length - 1])[0]; };
// Opinion columns: a post whose data carries {opinion:{author, role?, bio?, url?, disclosure?}}. Written by a named author,
// created from /admin/opinion as pending_review, so nothing runs until the editor approves it.
// Topic hubs at /topic/<tag>, built from each story's tags. A hub joins the sitemap and gets linked from stories
// only once it holds TOPIC_MIN stories, so thin one-story pages stay out of search.
const TOPIC_MIN = 3;
const tagSlug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const tagName = (t) => String(t).replace(/\betfs\b/gi, "ETFs").replace(/\b[a-z]+\b/gi, (w) => (w.length <= 3 && w !== "and" && w !== "the" ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)));
async function topicRows(env, s) {
  return (await env.DB.prepare("SELECT p.slug,p.title,p.dek,p.image_id,p.published_at,p.updated_at,j.value AS tag FROM posts p, json_each(p.data,'$.tags') j WHERE p.site=? AND p.status='published' AND json_valid(p.data) ORDER BY p.published_at DESC LIMIT 3000").bind(s.id).all()).results;
}
// slug -> { name, rows } for every tag on the site, most-used first
async function topicMap(env, s) {
  const m = new Map();
  for (const r of await topicRows(env, s)) {
    const k = tagSlug(r.tag); if (!k) continue;
    const e = m.get(k) || { name: tagName(r.tag), rows: [] };
    if (!e.rows.some((x) => x.slug === r.slug)) e.rows.push(r);
    m.set(k, e);
  }
  return new Map([...m].sort((a, b) => b[1].rows.length - a[1].rows.length));
}
const hubs = (m) => [...m].filter(([, e]) => e.rows.length >= TOPIC_MIN);
const itemList = (base, rows) => ({ "@type": "ItemList", itemListElement: rows.slice(0, 30).map((r, i) => ({ "@type": "ListItem", position: i + 1, url: `${base}/${r.slug}`, name: r.title })) });
const collectionLd = (s, base, url, name, desc, rows) => `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "CollectionPage", name, description: desc, url, isPartOf: { "@type": "WebSite", name: `${s.name} News`, url: `${base}/` }, mainEntity: itemList(base, rows) }).replace(/</g, "\\u003c")}</script>`;
const topicLinks = (base, list) => list.length ? `<nav class="tagrow" aria-label="Topics"><b>Topics</b>${list.map(([k, e]) => `<a href="${esc(base)}/topic/${esc(k)}">${esc(e.name)}</a>`).join("")}</nav>` : "";
// Lead card plus a tile grid; shared by desk and topic pages.
function storyList(req, s, base, rows, name) {
  const [lead, ...rest] = rows;
  const tile = (r) => `<a href="${esc(base)}/${esc(r.slug)}">${r.image_id ? `<img src="${imgBase(req, s)}/img/${esc(r.image_id)}" alt="" width="400" height="225" loading="lazy">` : '<span class="ph"></span>'}<b>${esc(r.title)}</b><time datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at))}</time></a>`;
  return lead ? `${card(req, s, base, lead, true)}${rest.length ? `<section class="cd-row"><h2 class="kick">More ${esc(name)}</h2><div class="cd-g">${rest.map(tile).join("")}</div></section>` : ""}` : `<p class="muted">No ${esc(name)} stories yet. New ones appear here as soon as they're published. <a href="${esc(base)}/">See the latest news</a></p>`;
}
async function topicPage(req, env, s, base, slug) {
  const e = (await topicMap(env, s)).get(slug);
  if (!e) return null;
  const desc = `Every ${s.name} News story about ${e.name}, newest first, each sourced from at least three independent publishers.`;
  const body = `${header(s, base)}<main class="idx desk" id="main"><nav class="crumb" aria-label="Breadcrumb"><a href="${esc(base)}/">News</a> › <span>Topics</span></nav><span class="eyebrow">Topic</span><h1>${esc(e.name)}</h1><p class="dek">${esc(desc)}</p>${storyList(req, s, base, e.rows.slice(0, 60), e.name)}${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "section", topic: e.name })}</main>${footer(s, base)}`;
  return { name: e.name, desc, body, rows: e.rows, thin: e.rows.length < TOPIC_MIN };
}
const editorLd = (s, base) => `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "ProfilePage", url: `${base}/editor`, mainEntity: { "@type": "Person", name: s.editor, url: `${base}/editor`, description: `Pen name of the independent editor who runs ${s.name} News.`, jobTitle: "Editor", knowsAbout: s.beat, worksFor: { "@type": "NewsMediaOrganization", name: s.name, url: `https://${s.domain}/` } } }).replace(/</g, "\\u003c")}</script>`;
// Pen names are disclosed as pen names of the one editor who runs every site; this list makes the link explicit on each About page.
async function editorPage(req, env, s, base) {
  const others = (await allSites(env)).filter((x) => x.id !== s.id && x.enabled && x.editor);
  const desks = (DESKS[s.id] || []).map(([n]) => n);
  const mail = s.corrections || `corrections@${s.domain}`;
  const recent = (await env.DB.prepare("SELECT slug,title,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 20").bind(s.id).all()).results;
  const sib = others.length ? `<p>The same editor also runs ${others.map((x) => `${esc(x.name)} News${x.editor === s.editor ? " under this same pen name" : ` as ${esc(x.editor)}`}`).join(", ").replace(/, ([^,]*)$/, " and $1")}. These are pen names for one person, not a staff of different writers.</p>` : "";
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">About the editor</span><h1>${esc(s.editor)}</h1><p class="dek">${esc(s.editor)} is the pen name of the independent editor who runs ${esc(s.name)} News.</p>
<div class="method"><p>${esc(s.name)} News is run by one person. Stories are drafted with AI assistance from at least three independent publishers, then checked by automated accuracy, originality and readability gates. The editor reviews every story that a gate flags before it runs. Every figure links to the source it came from.</p>
${sib}
${desks.length ? `<p>Stories are filed under ${desks.length} desks: ${desks.map(esc).join(", ").replace(/, ([^,]*)$/, " and $1")}. The desks are topic sections, not separate teams.</p>` : ""}
<p>A pen name keeps the focus on the reporting and the sources rather than the person. There's no photo here because a stock or AI-made face would misrepresent who edits this site.</p>
<p>Spotted an error, or want to reach the editor? Email <a href="mailto:${esc(mail)}">${esc(mail)}</a>. Corrections are made openly and noted in the story's update log.</p></div>
${desks.length ? `<nav class="tagrow" aria-label="Desks"><b>Desks</b>${desks.map((n) => `<a href="${esc(base)}/${deskSlug(n)}">${esc(n)}</a>`).join("")}</nav>` : ""}${topicLinks(base, hubs(await topicMap(env, s)).slice(0, 16))}
${recent.length ? `<section class="cd-row"><h2 class="kick">Recent stories edited by ${esc(s.editor)}</h2><ol class="edlist">${recent.map((r) => `<li><a href="${esc(base)}/${esc(r.slug)}">${esc(r.title)}</a> <time class="muted small" datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at, { dateStyle: "medium" }))}</time></li>`).join("")}</ol></section>` : ""}
<p><a href="${esc(base)}/">Back to the news</a></p></main>${footer(s, base)}`;
}
// Section, About and legal pages. Every desk in DESKS gets its own page at /<desk-slug>.
const deskSlug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const deskByslug = (s, slug) => (DESKS[s.id] || []).find(([n]) => deskSlug(n) === slug);
// CryptoBorne coin pages: [symbol, name, slug, match, factual blurb]. Facts only, no price views.
const COINS = [
  ["BTC", "Bitcoin", "bitcoin", /\bbitcoin|\bbtc\b/i, "Bitcoin is the first cryptocurrency, launched in 2009 by the pseudonymous Satoshi Nakamoto. Its supply is capped at 21 million coins and its network is secured by proof-of-work mining."],
  ["ETH", "Ethereum", "ethereum", /\bethereum|\bether\b|\beth\b/i, "Ethereum launched in 2015 as a blockchain for smart contracts. Ether (ETH) pays for transactions, and the network moved from proof-of-work to proof-of-stake in September 2022."],
  ["XRP", "XRP", "xrp", /\bxrp\b|\bripple\b/i, "XRP is the native token of the XRP Ledger, launched in 2012. It is closely associated with Ripple, the payments company that uses it."],
  ["BNB", "BNB", "bnb", /\bbnb\b|binance coin/i, "BNB was created by the exchange Binance in 2017. It pays transaction fees on BNB Chain and is used across the Binance ecosystem."],
  ["SOL", "Solana", "solana", /\bsolana|\bsol\b/i, "Solana is a blockchain that launched in 2020. SOL pays network fees and is staked by validators to secure the chain."],
  ["DOGE", "Dogecoin", "dogecoin", /dogecoin|\bdoge\b/i, "Dogecoin began in 2013 as a joke based on the Doge meme. It uses proof-of-work and, unlike Bitcoin, has no cap on total supply."],
  ["ADA", "Cardano", "cardano", /cardano/i, "Cardano is a proof-of-stake blockchain that launched in 2017. It was founded by Charles Hoskinson, a co-founder of Ethereum; ADA is its token."],
  ["AVAX", "Avalanche", "avalanche", /avalanche|\bavax\b/i, "Avalanche is a smart-contract blockchain that launched in 2020, developed by Ava Labs. AVAX pays fees and is staked to secure the network."],
  ["LINK", "Chainlink", "chainlink", /chainlink/i, "Chainlink is an oracle network that feeds outside data, such as prices, into blockchains. LINK is used to pay the node operators who supply that data."],
  ["LTC", "Litecoin", "litecoin", /litecoin|\bltc\b/i, "Litecoin was created in 2011 by Charlie Lee as a faster variant of Bitcoin. It uses proof-of-work and has a supply cap of 84 million coins."],
  ["DOT", "Polkadot", "polkadot", /polkadot/i, "Polkadot launched in 2020 to connect separate blockchains, called parachains. It was founded by Gavin Wood, a co-founder of Ethereum; DOT is its token."],
];
const coinsIn = (post, d = {}) => { const t = [post.title, post.dek, ...(d.tags || []), ...(d.takeaways || [])].join(" "); return COINS.filter((c) => c[3].test(t)).slice(0, 5); };
// Stock and rate data for LeapsDesk and PaySums. Both proxy a public source through the edge cache, so readers never
// hit Yahoo or FRED directly and a failure just hides the widget. Symbols are whitelisted: this is not an open proxy.
const STOCKS = [
  ["^GSPC", "S&P 500", "", "idx"], ["^IXIC", "Nasdaq", "", "idx"], ["^DJI", "Dow", "", "idx"], ["^RUT", "Russell 2000", "", "idx"], ["^VIX", "VIX", "", "idx"], ["^TNX", "10Y yield", "", "idx"],
  ["GC=F", "Gold", "", "idx"], ["CL=F", "Crude oil", "", "idx"], ["BTC-USD", "Bitcoin", "", "idx"],
  ["AAPL", "Apple", "apple", /\bapple\b|\baapl\b|iphone/i], ["MSFT", "Microsoft", "microsoft", /microsoft|\bmsft\b/i], ["NVDA", "Nvidia", "nvidia", /nvidia|\bnvda\b/i],
  ["GOOGL", "Alphabet", "alphabet", /alphabet|google|\bgoogl?\b/i], ["AMZN", "Amazon", "amazon", /amazon|\bamzn\b/i], ["META", "Meta", "meta", /\bmeta platforms|\bmeta\b(?! ?data)|facebook/i],
  ["TSLA", "Tesla", "tesla", /tesla|\btsla\b/i], ["AMD", "AMD", "amd", /\bamd\b|advanced micro/i], ["NFLX", "Netflix", "netflix", /netflix|\bnflx\b/i],
  ["JPM", "JPMorgan", "jpmorgan", /jpmorgan|jp morgan|\bjpm\b/i], ["AVGO", "Broadcom", "broadcom", /broadcom|\bavgo\b/i], ["INTC", "Intel", "intel", /\bintel\b|\bintc\b/i],
  ["BRK-B", "Berkshire", "berkshire-hathaway", /berkshire/i], ["WMT", "Walmart", "walmart", /walmart|\bwmt\b/i], ["XOM", "Exxon", "exxon-mobil", /exxon|\bxom\b/i],
  ["RIVN", "Rivian", "rivian", /rivian|\brivn\b/i], ["F", "Ford", "ford", /\bford motor|\bford\b(?! foundation)/i], ["GM", "General Motors", "general-motors", /general motors/i],
  ["BA", "Boeing", "boeing", /boeing/i], ["DIS", "Disney", "disney", /disney/i], ["ORCL", "Oracle", "oracle", /\boracle\b|\borcl\b/i], ["PLTR", "Palantir", "palantir", /palantir|\bpltr\b/i],
];
const STK = new Map(STOCKS.map((x) => [x[0], x]));
const STK_CO = STOCKS.filter((x) => x[2]);
// Headline companies first; a rival named only in a takeaway is shown only when the headline names no listed company.
const stocksIn = (post, d = {}) => { const h = `${post.title} ${post.dek}`, t = [h, ...(d.tags || []), ...(d.takeaways || [])].join(" "); const top = STK_CO.filter((c) => c[3].test(h)); return (top.length ? top : STK_CO.filter((c) => c[3].test(t))).slice(0, 5); };
async function edgeCached(req, key, ttl, make) {
  const cache = caches.default, k = new Request(`https://cache.autoblog/${key}`);
  const hit = await cache.match(k); if (hit) return hit;
  let body;
  try { body = await make(); } catch (e) { body = null; }
  const r = new Response(JSON.stringify(body || { error: "unavailable" }), { status: body ? 200 : 503, headers: { "content-type": "application/json", "cache-control": `public, max-age=${body ? ttl : 30}`, "access-control-allow-origin": "*" } });
  if (body) await cache.put(k, r.clone());
  return r;
}
async function quotes(req, url) {
  const syms = [...new Set((url.searchParams.get("s") || "").split(",").filter((x) => STK.has(x)))].slice(0, 30);
  if (!syms.length) return new Response('{"error":"no symbols"}', { status: 400, headers: { "content-type": "application/json" } });
  return edgeCached(req, `q/${syms.join(",")}`, 60, async () => {
    const r = await fetch(`https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(syms.join(","))}&range=1d&interval=15m`, { headers: { "user-agent": "Mozilla/5.0", accept: "application/json" } });
    if (!r.ok) throw new Error(`yahoo ${r.status}`);
    const j = await r.json(), out = [];
    for (const x of (j.spark && j.spark.result) || []) {
      const z = x.response && x.response[0]; if (!z || !z.meta) continue;
      const m = z.meta, p = m.regularMarketPrice, pc = m.chartPreviousClose || m.previousClose;
      if (typeof p !== "number") continue;
      const cl = ((z.indicators && z.indicators.quote && z.indicators.quote[0].close) || []).filter((v) => typeof v === "number");
      out.push({ s: x.symbol, p, c: pc ? ((p - pc) / pc) * 100 : null, pc, t: m.regularMarketTime, k: cl.filter((_, i) => i % Math.max(1, Math.floor(cl.length / 26)) === 0).map((v) => +v.toFixed(2)) });
    }
    if (!out.length) throw new Error("empty");
    return { src: "Yahoo Finance", delayed: true, at: Date.now(), q: out };
  });
}
// PaySums rates box. Each value names its source and its date; sources chosen because they answer from Cloudflare's edge.
const isoUS = (d) => { const [m, dd, y] = d.split("/"); return `${y}-${m.padStart(2, "0")}-${dd.padStart(2, "0")}`; };
async function rates(req) {
  return edgeCached(req, "rates/v2", 21600, async () => {
    const ua = { headers: { "user-agent": "Mozilla/5.0" } };
    const pmms = async () => {
      const r = await fetch("https://www.freddiemac.com/pmms/docs/PMMS_history.csv", ua);
      if (!r.ok) return [];
      const rows = (await r.text()).trim().split("\n").slice(1).map((l) => l.split(","));
      const col = (i) => rows.filter((a) => a[i] && !isNaN(+a[i])).slice(-2);
      const src = "Freddie Mac PMMS, weekly";
      const m30 = col(1), m15 = col(3);
      return [m30.length === 2 && { id: "m30", name: "30-year mortgage", src, d: isoUS(m30[1][0]), v: +m30[1][1], prev: +m30[0][1] },
        m15.length === 2 && { id: "m15", name: "15-year mortgage", src, d: isoUS(m15[1][0]), v: +m15[1][3], prev: +m15[0][3] }];
    };
    const effr = async () => {
      const r = await fetch("https://markets.newyorkfed.org/api/rates/unsecured/effr/last/2.json", ua);
      if (!r.ok) return [];
      const x = (await r.json()).refRates || [];
      if (x.length < 2) return [];
      return [{ id: "effr", name: "Fed funds rate (effective)", src: "Federal Reserve Bank of New York, daily", d: x[0].effectiveDate, v: +x[0].percentRate, prev: +x[1].percentRate, band: x[0].targetRateFrom != null ? `${x[0].targetRateFrom}–${x[0].targetRateTo}%` : "" }];
    };
    const tsy = async () => {
      const now = new Date();
      for (let k = 0; k < 2; k++) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
        const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const r = await fetch(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/all/${ym}?type=daily_treasury_yield_curve&field_tdr_date_value_month=${ym}`, ua);
        if (!r.ok) continue;
        const lines = (await r.text()).trim().split("\n");
        const head = lines[0].split(",").map((h) => h.replace(/"/g, ""));
        const i = head.indexOf("10 Yr");
        const rows = lines.slice(1).map((l) => l.split(",")).filter((a) => a[i] && !isNaN(+a[i]));
        if (i < 0 || rows.length < 2) continue;
        return [{ id: "t10", name: "10-year Treasury yield", src: "US Treasury, daily", d: isoUS(rows[0][0]), v: +rows[0][i], prev: +rows[1][i] }];
      }
      return [];
    };
    const r = (await Promise.all([pmms(), effr(), tsy()].map((p) => p.catch(() => [])))).flat().filter(Boolean);
    if (!r.length) throw new Error("rates empty");
    return { at: Date.now(), r };
  });
}
const coinText = (r) => `${r.title} ${r.dek || ""}`;
const brk = (iso) => (iso ? `<b class="brk" data-t="${esc(iso)}" hidden>Breaking</b>` : "");
const DESK_DEK = {
  cr: { Security: "Hacks, exploits, scams, sanctions and money laundering: who was hit, how, and what happened next.", ETFs: "Spot and futures crypto ETFs: filings, approvals, launches and the flows moving through them.", Policy: "Regulation, enforcement, tax and the courts: how governments are shaping crypto.", DeFi: "Protocols, stablecoins, staking, lending and layer 2s: the on-chain economy.", Markets: "Bitcoin, Ether and the wider crypto market: prices, flows, companies and the deals moving them." },
};
async function coinPage(req, env, s, base, c) {
  const [sym, name, slug, re, blurb] = c;
  const rows = (await env.DB.prepare("SELECT slug,title,dek,image_id,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 300").bind(s.id).all()).results.filter((r) => re.test(coinText(r))).slice(0, 60);
  const dek = `${name} (${sym}) news from ${s.name}: every story that names ${name}, with sources on each one.`;
  const list = storyList(req, s, base, rows, name);
  let st = null; try { const j = await (await edgeCached(req, `coin/${sym}`, 300, () => coinStats(sym))).json(); st = j && !j.error ? j : null; } catch (e) { st = null; }
  const faq = coinFaq({ name, sym, blurb, st, base }), panel = coinPanel({ esc, base, name, sym, st, faq });
  const head = collectionLd(s, base, `${base}/${slug}`, `${name} news`, dek, rows) + faqLd(faq, `${base}/${slug}`);
  return { dek: `${name} (${sym}) price, chart, market cap and news from ${s.name}, with a source on every figure.`, thin: !st && rows.length < 3, head, body: `${header(s, base)}<main class="idx desk coin" id="main"><span class="eyebrow">Coin</span><h1>${esc(name)} (${sym}) price and news</h1><div class="cp lv" data-s="${sym}"><b>${sym}</b><em>$—</em><i>—</i><small>24h change · live from Coinbase and CoinGecko</small></div><p class="dek">${esc(blurb)}</p>${panel.top}<h2 class="kick">${esc(name)} news</h2>${list}${panel.faq}${panel.script}${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "section" })}</main>${footer(s, base)}` };
}

async function stockPage(req, env, s, base, c) {
  const [sym, name, slug, re] = c;
  const rows = (await env.DB.prepare("SELECT slug,title,dek,image_id,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 300").bind(s.id).all()).results.filter((r) => re.test(coinText(r))).slice(0, 60);
  const dek = `${name} (${sym}) stock news from ${s.name}: every story that names ${name}, with sources on each one.`;
  const list = storyList(req, s, base, rows, name);
  const head = collectionLd(s, base, `${base}/${slug}`, `${name} stock news`, dek, rows);
  return { dek, thin: rows.length < 3, head, body: `${header(s, base)}<main class="idx desk coin" id="main"><span class="eyebrow">Company</span><h1>${esc(name)} (${sym})</h1><div class="cp lv" data-s="${sym}"><b>${sym}</b><em>—</em><i>—</i><svg class="spk" viewBox="0 0 80 24" aria-hidden="true"></svg><small data-at>Delayed quote · Yahoo Finance</small></div><p class="dek">News coverage of ${esc(name)} from ${esc(s.name)}. We report the news; we don't rate stocks or tell anyone to buy or sell.</p><h2 class="kick">${esc(name)} news</h2>${list}${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "section" })}</main>${footer(s, base)}` };
}

async function deskPage(req, env, s, base, name) {
  const rows = (await env.DB.prepare("SELECT slug,title,dek,image_id,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 300").bind(s.id).all()).results.filter((r) => deskFor(s, r, {}) === name).slice(0, 60);
  const dek = (DESK_DEK[s.id] || {})[name] || `The latest ${name} stories from ${s.name} News.`;
  const list = storyList(req, s, base, rows, name);
  const head = collectionLd(s, base, `${base}/${deskSlug(name)}`, `${name} news`, dek, rows);
  return { head, body: `${header(s, base)}<main class="idx desk" id="main"><span class="eyebrow">Section</span><h1>${esc(name)}</h1><p class="dek">${esc(dek)}</p>${list}${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "section" })}</main>${footer(s, base)}` };
}
async function opinionPage(req, env, s, base) {
  const rows = (await env.DB.prepare("SELECT slug,title,dek,image_id,published_at,data FROM posts WHERE site=? AND status='published' AND data LIKE '%\"opinion\"%' ORDER BY published_at DESC LIMIT 200").bind(s.id).all()).results
    .map((r) => ({ ...r, op: opinionOf(parse(r.data, {})) })).filter((r) => r.op).slice(0, 60);
  const dek = `Signed columns from people who work in and around crypto. Each piece is the author's own view, not ${s.name}'s, and none of it is investment advice.`;
  const b = esc(base);
  const list = rows.length ? `<ul class="op-list">${rows.map((r) => `<li><a href="${b}/${esc(r.slug)}"><span class="chip op">Opinion</span><h2>${esc(r.title)}</h2>${r.dek ? `<p>${esc(r.dek)}</p>` : ""}<span class="op-by">By ${esc(r.op.author)}${r.op.role ? `, ${esc(r.op.role)}` : ""} · <time datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at))}</time></span></a></li>`).join("")}</ul>`
    : `<div class="op-empty"><h2>No columns yet</h2><p>The first ones are being edited now. Have an argument worth making about crypto, markets or policy?</p></div>`;
  const head = collectionLd(s, base, `${base}/opinion`, "Opinion", dek, rows);
  return { head, body: `${header(s, base)}<main class="idx desk" id="main"><span class="eyebrow">Section</span><h1>Opinion</h1><p class="dek">${esc(dek)}</p>${list}
<div class="op-pitch"><b>Write for Opinion</b><p>We take pitches from builders, investors, lawyers and researchers. Columns run under your own name, after the editor has read them. Tell us what you hold that's relevant to your piece and we'll print it with the column.</p><a class="btn" href="${b}/contribute">Pitch a column</a></div>
${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "section" })}</main>${footer(s, base)}` };
}
async function adminOpinion(env, msg = "", v = {}) {
  const sites = (await allSites(env)).filter((s) => OPINION_SITES.has(s.id));
  const f = (n, l, c = "", ta = 0) => `<label class="${c}">${l}${ta ? `<textarea name="${n}" rows="${ta}">${esc(v[n] || "")}</textarea>` : `<input name="${n}" value="${esc(v[n] || "")}">`}</label>`;
  return adminShell(env, "/admin/opinion", "New opinion column", "Paste a signed column. It goes to the review queue as a draft and runs only when you approve it there.",
    `${msg ? `<p class="note ${/^Saved/.test(msg) ? "ok" : "bad"}">${msg}</p>` : ""}<section class="card"><form method="post" action="/admin/opinion" class="card-b">
<fieldset class="fs"><legend>Column</legend><div class="grid"><label>Site<select name="site">${sites.map((s) => `<option value="${esc(s.id)}"${v.site === s.id ? " selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>${f("title", "Headline", "w3")}${f("dek", "One-line summary", "w4")}${f("body", "Body (## for a subheading, blank line between paragraphs)", "w4", 18)}</div></fieldset>
<fieldset class="fs"><legend>Author</legend><div class="grid">${f("author", "Name")}${f("role", "Role, e.g. Founder, Acme Labs", "w2")}${f("url", "Profile link (optional)")}${f("bio", "Short bio", "w4", 2)}${f("disclosure", "Disclosure of relevant holdings or ties (printed with the column)", "w4", 2)}</div></fieldset>
<p class="help">Opinion columns are not auto-published. Check the facts and any figures before you approve.</p><div class="save"><button class="b pri">Save as draft</button></div></form></section>`);
}
async function saveOpinion(env, f) {
  const p = parseOpinion(f); if (p.err) return p;
  const { v, data } = p;
  let slug = opSlug(v.title);
  if (await env.DB.prepare("SELECT 1 FROM posts WHERE site=? AND slug=?").bind(v.site, slug).first()) slug = `${slug}-${Date.now().toString(36)}`;
  const r = await env.DB.prepare("INSERT INTO posts (site,slug,title,dek,status,created_at,updated_at,data,qc,sources,note) VALUES (?,?,?,?, 'pending_review', ?,?,?,?,?,?)")
    .bind(v.site, slug, v.title, v.dek, now(), now(), JSON.stringify(data), "{}", "[]", `Opinion column by ${v.author}, added in admin`).run();
  return { id: r.meta?.last_row_id };
}
function aboutPage(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`, b = esc(base);
  const desks = (DESKS[s.id] || []).map(([n]) => `<a href="${b}/${deskSlug(n)}">${esc(n)}</a>`);
  const noCalls = ["cr", "ld", "ps"].includes(s.id) ? ` We report the news. We don't make ${s.id === "cr" ? "price predictions" : "market forecasts"} or tell anyone to buy or sell.` : "";
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">About</span><h1>About ${esc(s.name)} News</h1><p class="dek">${esc(s.name)} News covers ${esc(s.beat || "the news")}, fast and with sources on every story.</p>
<div class="method"><p><b>What we cover.</b> ${desks.length ? `Stories are filed under ${desks.join(", ").replace(/, ([^,]*)$/, " and $1")}.` : ""} US news comes first, then the world stories that matter to US readers.${noCalls}</p>
<p><b>How a story gets made.</b> We only write a story once at least three independent publishers have reported it. Drafts are written with AI assistance from those reports, then checked by automated gates for accuracy against the sources, originality and readability. The editor reviews every story a gate flags before it runs, and every figure links to the source it came from.</p>
${s.editor ? `<p><b>Who runs it.</b> ${esc(s.name)} News is run by one independent editor who writes as <a href="${b}/editor">${esc(s.editor)}</a>, a pen name. There's no staff of different writers behind the bylines.</p>` : ""}
<p><b>Corrections.</b> Spotted an error? Email <a href="mailto:${esc(mail)}">${esc(mail)}</a>. We fix mistakes openly and note the change in the story's update log.</p>
<p><b>Work with us.</b> <a href="${b}/contribute">Submit an article or story tip</a>, or <a href="${b}/advertise">ask about advertising</a>. Sponsored placements are always labeled as ads. Read our <a href="${b}/editorial-policy">editorial policy</a>, <a href="${b}/ads-disclosure">advertising disclosure</a> and <a href="${b}/risk-disclaimer">risk disclaimer</a>.</p></div>
<p><a href="${b}/">Back to the news</a> · <a href="${b}/editorial-policy">Editorial policy</a> · <a href="${b}/privacy">Privacy</a> · <a href="${b}/terms">Terms</a></p></main>${footer(s, base)}`;
}
function privacyPage(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`, b = esc(base);
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Legal</span><h1>Privacy policy</h1><p class="dek">What ${esc(s.name)} News collects, why, and what we never do with it.</p>
<div class="method"><p><b>No ad or tracking cookies.</b> This site sets no cookies for advertising and runs no third-party ad networks.</p>
<p><b>Reading statistics.</b> Our own first-party counter keeps a random visitor ID in your browser's local storage and a random visit ID in session storage. With each page view it records the page, the referring page, your browser language, screen width, any campaign tags in the link and time on page. Our host, Cloudflare, tells us the approximate location of the request (country, region, city and time zone), the network it came from, and the device, browser and operating system. We use this only to see which stories people read. We don't sell it or share it.</p>
<p><b>The Daily Brief.</b> If you subscribe we store your email address, the page or form you signed up from and any topic you choose. We use them only to send the Brief and to see which pages bring readers. We never share them.</p>
<p><b>Messages you send us.</b> If you use the submit-an-article or advertising form we store your name, email, company, link and message so the editor can reply. We use them for nothing else.</p>
<p><b>Other services.</b> Fonts load from Google Fonts, which receives your IP address when it serves them. Links to source articles take you to other publishers, whose own policies apply.</p>
<p><b>Your choices.</b> To have your subscriber address, form message or reading data deleted, email <a href="mailto:${esc(mail)}">${esc(mail)}</a>. Clearing your browser's site data removes the visitor ID.</p></div>
<p><a href="${b}/">Back to the news</a> · <a href="${b}/terms">Terms</a></p></main>${footer(s, base)}`;
}
function termsPage(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`, b = esc(base);
  const fin = ["cr", "ld", "ps"].includes(s.id) ? `<p><b>Not financial advice.</b> Nothing on ${esc(s.name)} is investment, tax or legal advice, and nothing here is a recommendation to buy, sell or hold any asset.${s.id === "cr" ? " Crypto assets are volatile and you can lose all of your money." : ""} Do your own research and talk to a licensed professional before you invest.</p>` : `<p><b>Information only.</b> Stories are news, not professional advice. Talk to a qualified professional before acting on anything you read here.</p>`;
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Legal</span><h1>Terms of use</h1><p class="dek">The plain-English rules for reading and using ${esc(s.name)} News.</p>
<div class="method">${fin}
<p><b>Accuracy.</b> Every story is built from at least three independent publishers and every figure is cited, but news moves fast and sources can be wrong. We correct errors openly; tell us at <a href="mailto:${esc(mail)}">${esc(mail)}</a>.</p>
<p><b>AI assistance.</b> Stories are drafted with AI assistance and checked by automated gates and the editor before they run.</p>
<p><b>Advertising.</b> Sponsored placements and house ads are always labeled. Advertisers never see or shape our stories before they run.</p>
<p><b>Using our content.</b> You're welcome to link to and quote short passages from our stories with credit and a link. Please don't republish whole articles without permission.</p>
<p><b>Links.</b> We link to other publishers so you can check our sources. We don't control those sites.</p>
<p><b>Changes.</b> We may update these terms; the current version always lives on this page.</p></div>
<p><a href="${b}/">Back to the news</a> · <a href="${b}/privacy">Privacy</a></p></main>${footer(s, base)}`;
}
// Trust pages: how stories are made and checked, how ads work, and what the market data can and can't tell you.
const trustNav = (b, here) => [["editorial-policy", "Editorial policy"], ["ads-disclosure", "Advertising disclosure"], ["risk-disclaimer", "Risk disclaimer"], ["about", "About"], ["terms", "Terms"]].filter(([p]) => p !== here).map(([p, t]) => `<a href="${b}/${p}">${t}</a>`).join(" · ");
const MKT = { cr: "crypto", ld: "stocks and options", ps: "stocks" };
function editorialPage(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`, b = esc(base), mkt = MKT[s.id];
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Standards</span><h1>Editorial policy</h1><p class="dek">How ${esc(s.name)} News decides what to cover, how stories are written and checked, and how we handle mistakes and conflicts of interest.</p>
<div class="method"><p><b>What we publish.</b> We write a story only after at least three independent publishers have reported it. We don't run single-source scoops, rumours or anonymous social posts as news.</p>
<p><b>How a story is written.</b> Drafts are written with AI assistance from those source reports. Every figure, quote and claim must trace back to a named source, and every figure links to the source it came from.</p>
<p><b>How a story is checked.</b> Before anything runs, automated gates check the draft against its sources for accuracy, and check it for originality and readability. The editor reviews every story a gate flags before it runs. A story that fails a gate doesn't publish until it's fixed or dropped.</p>
<p><b>Rules for AI use.</b> AI drafts; it is never the source. It may not invent facts, quotes, figures or people, and anything it adds that isn't in the sources is cut. We don't use AI-generated images to depict real events or real people.</p>
${s.editor ? `<p><b>Who is accountable.</b> ${esc(s.name)} News is run by one independent editor who writes as <a href="${b}/editor">${esc(s.editor)}</a>, a pen name. The editor is responsible for everything we publish.</p>` : ""}
<p><b>Conflicts of interest.</b> Advertisers, sponsors and contributors never see, approve or shape a story before it runs, and paying us doesn't buy coverage. ${mkt ? `We don't accept payment, tokens or gifts in exchange for coverage of any ${mkt === "crypto" ? "coin, token or project" : "company"}.` : "We don't accept payment or gifts in exchange for coverage."}</p>
${mkt ? `<p><b>Holdings.</b> The editor doesn't trade ${mkt === "crypto" ? "a coin or token" : "a security"} in the 48 hours before or after writing about it. If the editor holds an asset named in a story, the story says so.</p>
<p><b>No calls, no predictions.</b> We report what happened and what sources say. We don't make price predictions or tell anyone to buy, sell or hold.</p>` : ""}
<p><b>Corrections.</b> Spotted an error? Email <a href="mailto:${esc(mail)}">${esc(mail)}</a>. We fix mistakes openly: the story is corrected and the change is noted in its update log with the date. We don't silently delete or rewrite stories.</p>
<p><b>Contributed articles.</b> Submitted articles go through the same checks and the same sourcing rules, and they are clearly labeled with the contributor's name.</p></div>
<p>${trustNav(b, "editorial-policy")}</p></main>${footer(s, base)}`;
}
function adsPage(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`, b = esc(base);
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Standards</span><h1>Advertising disclosure</h1><p class="dek">How ${esc(s.name)} News makes money, and how we keep that away from the news.</p>
<div class="method"><p><b>How we're paid.</b> ${esc(s.name)} News is funded by advertising. Reading it is free.</p>
<p><b>Every ad is labeled.</b> Sponsored placements are always marked as ads, and promotions for our own products and newsletter are marked as house ads. Nothing paid is ever made to look like a news story.</p>
<p><b>Ads never shape the news.</b> Advertisers don't see, approve or influence stories before or after they run. Buying an ad doesn't buy coverage, and it doesn't stop it either. The editor decides what runs using the same sourcing rules for everyone.</p>
<p><b>What we won't advertise.</b> We turn down ads that promise guaranteed returns, ads for products we can't verify, and ads that pretend to be news.</p>
<p><b>Sponsored content.</b> If we ever publish an article an advertiser paid for, it will be labeled "Sponsored" at the top and kept out of the news feed.</p>
<p><b>Questions.</b> To advertise, see <a href="${b}/advertise">advertise with us</a>. To report an ad that looks unlabeled or misleading, email <a href="mailto:${esc(mail)}">${esc(mail)}</a>.</p></div>
<p>${trustNav(b, "ads-disclosure")}</p></main>${footer(s, base)}`;
}
function riskPage(s, base) {
  const b = esc(base), cr = s.id === "cr", asset = cr ? "crypto assets" : MKT[s.id] || "investments";
  const src = cr ? `Prices, charts, market caps and supply figures come from third-party sources, including <a href="https://www.kraken.com/prices" rel="nofollow noopener" target="_blank">Kraken</a>, <a href="https://exchange.coinbase.com/" rel="nofollow noopener" target="_blank">Coinbase Exchange</a> and <a href="https://www.coinlore.com/" rel="nofollow noopener" target="_blank">CoinLore</a>. Each page names the source and time of its data.` : "Market data comes from third-party sources named on each page.";
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Standards</span><h1>Risk disclaimer</h1><p class="dek">Please read this before acting on anything you read on ${esc(s.name)}.</p>
<div class="method"><p><b>Not financial advice.</b> ${esc(s.name)} News reports the news. Nothing here is investment, financial, legal or tax advice, and nothing is a recommendation to buy, sell or hold anything. We don't make price predictions.</p>
<p><b>You can lose money.</b> ${cr ? "Crypto assets are highly volatile. Prices can fall sharply in minutes, and you can lose everything you put in. Many tokens have failed completely. Crypto is often not protected the way bank deposits or brokerage accounts are." : `The value of ${asset} can go down as well as up, and you can lose some or all of what you invest.`}</p>
<p><b>Data can be late or wrong.</b> ${src} That data may be delayed, incomplete or wrong, and exchanges quote their own prices and fees. Don't rely on it for trading.</p>
<p><b>Past moves don't predict future ones.</b> Charts, all-time highs and percentage changes describe the past only.</p>
<p><b>Do your own research.</b> Before you invest, check primary sources and consider speaking with a licensed financial adviser who knows your situation.</p></div>
<p>${trustNav(b, "risk-disclaimer")}</p></main>${footer(s, base)}`;
}
const AD_GROUPS = [
  ["Display", "Banners that sit on our pages, sold by the week or by impressions.", [
    ["leaderboard", "Leaderboard and billboard", "728×90 · 970×250", "The wide slot at the top of the homepage and desk pages. First thing readers see."],
    ["mpu", "Medium rectangle", "300×250", "Inside articles and in the side rail. The most flexible size, works on every screen."],
    ["halfpage", "Half-page", "300×600", "A tall unit that stays in view in the article rail on desktop."],
    ["mobile", "Mobile banner", "320×50 · 320×100", "Fixed to the bottom of the screen on phones, where most readers are."],
    ["native", "In-feed card", "Native", "A story-style card inside the news feed, with your image and headline, marked Sponsored."],
    ["takeover", "Homepage takeover", "24 hours", "Every display slot on the homepage for one day, for one brand. Good for launches."],
  ]],
  ["Content", "Your story, told at length, always labeled as paid.", [
    ["sponsored", "Sponsored article", "Labeled", "A full article you supply or we write with you, published as Sponsored with your links marked as paid."],
    ["press", "Press release", "Labeled", "Your announcement published as a press release, kept apart from our reporting."],
    ["desk", "Desk sponsorship", "Weekly · monthly", "\"Presented by\" placement on one desk, such as Policy, DeFi or Markets, across its pages."],
  ]],
  ["Newsletter", "In the inbox of readers who asked for the Daily Brief.", [
    ["brief", "Daily Brief presenting sponsor", "Top slot", "Your logo and a short message at the top of the Brief, one sponsor per issue."],
    ["classified", "Brief classified", "Text line", "One or two lines with a link near the end of the Brief. Lowest cost way in."],
  ]],
  ["Partners", "For events, launches and longer deals.", [
    ["event", "Event or partner listing", "Listing", "Your conference, hackathon or product launch in our partner listings, marked as paid."],
    ["custom", "Custom package", "Mix and match", "Combine formats over a campaign, or ask for something not on this list."],
  ]],
];
const AD_FORMATS = Object.fromEntries(AD_GROUPS.flatMap((g) => g[2].map((f) => [f[0], f[1]])));
// Format previews: real latest headlines as the page, our own house offers in the slots, all marked Example.
function adMock(k, c) {
  const P = c.posts.length ? c.posts : [{ title: `${c.s.name} news`, dek: "" }], hd = (i) => esc(P[i % P.length].title), ld = PROMO.ld, own = housePick(c.s, "tall");
  const ad = (cls, l, body) => `<span class="am-ad ${cls}"><small>${l}</small>${body}</span>`, li = (n, o = 0) => `<ul class="am-ls">${Array.from({ length: n }, (_, i) => `<li>${hd(i + o)}</li>`).join("")}</ul>`;
  const you = (l) => ad("you", l, `<b>Your brand here</b>`);
  const m = {
    leaderboard: ad("lb", "Ad", `<b>${esc(ld.kicker)}</b> ${esc(ld.h)}`) + `<p class="am-hd">${hd(0)}</p>${li(2, 1)}`,
    mpu: `<div class="am-2">${li(4)}${ad("box", "Ad", `<b>${esc(own.kicker)}</b><em>${esc(own.cta)} →</em>`)}</div>`,
    halfpage: `<div class="am-2">${li(5)}${ad("box hpg", "Ad", `<b>${esc(ld.kicker)}</b><span>${esc(ld.h)}</span><em>${esc(ld.note)}</em>`)}</div>`,
    mobile: `<div class="am-ph"><p class="am-hd">${hd(0)}</p>${ad("lb", "Ad", `<b>${esc(ld.kicker)}</b>`)}<p class="am-hd s">${hd(1)}</p></div>`,
    native: `<div class="am-3"><span>${hd(0)}</span><span>${hd(1)}</span>${ad("nat", "Sponsored", `<b>Your story, in our grid</b>`)}</div>`,
    takeover: `<div class="am-to"><small>Presented by your brand</small><p class="am-hd">${hd(0)}</p>${li(2, 1)}</div>`,
    sponsored: `<span class="am-chip">Sponsored</span><p class="am-hd">Your story, written for ${esc(c.s.beat || "our")} readers</p><p class="am-tx">Planned with our team and labeled Sponsored on every page.</p>`,
    press: `<span class="am-chip">Press release</span><p class="am-hd">Your announcement, published as supplied</p><p class="am-tx">Kept apart from our reporting and labeled Press release.</p>`,
    desk: `<span class="am-chip">${esc(((DESKS[c.s.id] || [])[0] || ["Desk"])[0])} desk · presented by your brand</span>${li(3)}`,
    brief: `<span class="am-mail"><b>The Daily Brief</b>${you("Presented by")}${li(3)}</span>`,
    classified: `<span class="am-mail"><b>The Daily Brief</b>${li(3)}<em class="am-cl">Classified · Your one line here →</em></span>`,
    event: `<span class="am-chip">Partner</span><p class="am-hd">Your conference, coverage and newsletter mentions</p>${li(2)}`,
    custom: `<div class="am-pk"><span>Homepage</span><span>Daily Brief</span><span>Articles</span></div><p class="am-tx">One package, one booking, every slot labeled.</p>`,
  };
  return `<div class="am am-${k}" aria-hidden="true"><span class="am-bar"><b>${esc(c.s.name)}</b><small>Example</small></span>${m[k] || li(3)}</div>`;
}
async function advertisePage(s, base, env) {
  const b = esc(base), cr = s.id === "cr";
  const posts = (await env.DB.prepare("SELECT title,dek FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 6").bind(s.id).all()).results, ctx = { s, posts };
  const groups = AD_GROUPS.map(([g, sub, fs]) => `<section class="adv-g"><h2 class="kick">${g}</h2><p class="muted">${sub}</p><div class="adv-grid">${fs.filter((f) => f[0] !== "desk" || DESKS[s.id]).map(([k, n, size, d]) => `<article class="adv-c">${adMock(k, ctx)}<div><span class="adv-size">${esc(size)}</span><h3>${esc(n)}</h3><p>${esc(d)}</p><a class="btn sm ghost" href="${b}/contribute?kind=ad&amp;format=${k}">Ask about this</a></div></article>`).join("")}</div></section>`).join("");
  return `${header(s, base)}<main class="idx adv"><span class="eyebrow">Advertise with ${esc(s.name)}</span><h1>Reach readers who follow ${esc(s.beat || "the news")} every day.</h1><p class="dek">Display banners, sponsored articles, Daily Brief sponsorships and custom packages. Pick the formats you want and an editor replies with dates and rates.</p><p><a class="btn" href="${b}/contribute?kind=ad">Request a media kit</a> <a class="btn ghost" href="#formats">See every format</a></p>
<div class="adv-std"><div><b>Always labeled</b><p>Every paid placement is marked Ad, Sponsored or Press release, and paid links carry rel="sponsored".</p></div><div><b>No paid coverage</b><p>Advertising never buys a news story, a headline or a change to our reporting.</p></div><div><b>Rates on request</b><p>Tell us your budget, dates and goals. We reply with options and current traffic from our own analytics.</p></div></div>
<div id="formats">${groups}</div>
<section class="adv-g"><h2 class="kick">What we don't run</h2><ul class="adv-no"><li>Ads that promise returns, guaranteed yields or price targets</li><li>Anything that looks like our news stories without a Sponsored label</li>${cr ? "<li>Token sales, presales or airdrops that ask readers to send funds</li>" : ""}<li>Ads for products we can't verify are real</li></ul></section>
<section class="adv-cta"><h2>Ready to plan a campaign?</h2><p>Send the product, the audience you want and your timing. We read every request.</p><a class="btn" href="${b}/contribute?kind=ad">Start a request</a></section></main>${footer(s, base)}`;
}
function contributePage(s, base, kind, msg = "", format = "") {
  const ad = kind === "ad";
  const opt = (v, l) => `<label class="ct-opt"><input type="radio" name="kind" value="${v}"${(v === "ad") === ad ? " checked" : ""}> ${l}</label>`;
  return `${header(s, base)}<main class="idx ct"><span class="eyebrow">Work with ${esc(s.name)}</span><h1>Submit an article or advertise</h1><p class="dek">Pitch a story for our ${esc(s.beat || "news")} desk, or ask about placing your product in front of our readers. An editor reads every message and replies by email.</p>${msg ? `<p class="fail">${esc(msg)}</p>` : ""}
<form class="ct-f" method="post" action="${esc(base)}/contribute"><fieldset><legend>I want to</legend>${opt("article", "Submit an article or story tip")}${opt("ad", "Advertise a product or service")}</fieldset>
<label class="ct-fmt">Ad format <span class="muted">(<a href="${esc(base)}/advertise">see all formats</a>)</span><select name="format"><option value="">Not sure yet, send me options</option>${Object.entries(AD_FORMATS).map(([k, n]) => `<option value="${k}"${k === format ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
<label>Your name<input name="name" required maxlength="120" autocomplete="name"></label><label>Email<input type="email" name="email" required maxlength="200" autocomplete="email"></label>
<label>Company <span class="muted">(optional)</span><input name="company" maxlength="160" autocomplete="organization"></label><label>Website or link to your draft <span class="muted">(optional)</span><input type="url" name="link" maxlength="400" placeholder="https://"></label>
<label>Message<textarea name="message" required maxlength="5000" rows="7" placeholder="For articles: the angle, your sources and why it matters now. For ads: the product, who it's for and your timing."></textarea></label>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">${tsBox(TS_KEY)}<button class="btn">Send to the editor</button>
<p class="nl-fine">Guest articles go through the same sourcing and fact checks as our own stories. Sponsored placements are always labeled as ads. We use your details only to reply.</p></form></main>${footer(s, base)}`;
}
const NL_FINE = "Free. We use your address only for the Brief and never share it.";
const subForm = (s, btn = "Subscribe", o = {}) => `<form method="post" action="${s.base_url ? esc(s.base_url.replace(/\/$/, "")) : ""}/subscribe"><input type="hidden" name="ft" value="${FT}"><input type="hidden" name="site" value="${esc(s.id)}"><input type="hidden" name="form" value="${esc(o.form || "footer")}">${o.post ? `<input type="hidden" name="post" value="${esc(o.post)}">` : ""}${o.topic ? `<input type="hidden" name="topic" value="${esc(o.topic)}">` : ""}<input class="hp" type="text" name="hp_field" tabindex="-1" autocomplete="off" aria-hidden="true"><input type="email" name="email" required placeholder="you@company.com" aria-label="Email address">${tsBox(TS_KEY)}<button class="btn">${esc(btn)}</button></form>`;
const deskNames = (s) => (DESKS[s.id] || []).map(([n]) => n);
const offerLine = (s, m) => m.url ? `Get ${m.pitch}, plus the day's ${s.beat || "news"} in five minutes.` : `The guide covers ${m.pitch}. You also get the day's ${s.beat || "news"} in five minutes, with sources on every story.`;
const SP_JS = `(function(){var K="sp_off",e=document.getElementById("sp");if(!e)return;function g(){try{return +localStorage.getItem(K)||0}catch(x){return 0}}function o(){try{localStorage.setItem(K,Date.now()+12096e5)}catch(x){}}if(g()>Date.now())return;function c(){var d=document.documentElement,m=d.scrollHeight-innerHeight;if(m>0&&scrollY/m>.55){e.hidden=false;removeEventListener("scroll",c)}}addEventListener("scroll",c,{passive:true});e.querySelector(".sp-x").onclick=function(){o();e.hidden=true};e.querySelector("form").addEventListener("submit",o)})();`;
const scrollPrompt = (s, base, postId, desk) => {
  const m = magnetFor(s, base);
  return `<aside class="sp" id="sp" hidden aria-label="Newsletter signup"><button type="button" class="sp-x" aria-label="Dismiss">×</button><b>${esc(m ? `Free: ${m.title}` : `Get the ${s.name} Brief`)}</b><p>${esc(m ? `Plus the day's ${s.beat || "news"}, with sources on every story.` : `The day's ${s.beat || "news"}, with sources on every story.`)}</p>${subForm(s, "Send it", { form: "scroll", post: postId, topic: desk })}</aside><script>${SP_JS}</script>`;
};
function footer(s, base) {
  const mail = s.corrections || `corrections@${s.domain}`;
  const aff = s.id === "cb" ? " Partner links are labeled and never shape coverage." : "";
  if (LAYOUT[s.id] === "cd") return cdFooter(s, base, mail);
  return `<footer class="sf"><div class="sf-nl" id="brief"><div class="sf-nl-in"><div><span class="eyebrow">The Daily Brief</span><b>The day's ${esc(s.beat || "news")}, in one short email.</b><p>${NL_FINE}</p></div>${subForm(s, "Sign me up")}</div></div><div class="sf-in"><div class="sf-brand"><a class="logo" href="${esc(base)}/">${esc(s.name)}<span>News</span></a><p>The day's ${esc(s.beat || "news")}, sourced from at least three independent publishers and checked by an editor before it runs.</p></div><nav class="sf-col" aria-label="Sections"><b>Sections</b><a href="${esc(base)}/">Latest news</a><a href="${esc(base)}/#top">Top stories</a><a href="${esc(base)}/feed.xml">RSS feed</a></nav><nav class="sf-col" aria-label="Company"><b>Company</b><a href="https://${esc(s.domain)}/">About ${esc(s.name)}</a>${s.editor ? `<a href="${esc(base)}/editor">About the editor</a>` : ""}<a href="${esc(base)}/contribute">Submit an article</a><a href="${esc(base)}/advertise">Advertise with us</a><a href="mailto:${esc(mail)}">Corrections</a></nav><div class="sf-col"><b>Standards</b><p>Every figure is cited. Drafted with AI assistance, edited by a human editor.${aff}</p></div></div><div class="sf-bar"><span>© ${new Date().getFullYear()} ${esc(s.name)}. All rights reserved.</span><span>Corrections: <a href="mailto:${esc(mail)}">${esc(mail)}</a></span></div></footer>`;
}
function cdFooter(s, base, mail) {
  const b = esc(base), beat = esc(s.beat || "news");
  const desks = (DESKS[s.id] || []).map(([n]) => `<a href="${b}/${deskSlug(n)}">${esc(n)}</a>`).join("");
  return `<footer class="sf cdf"><div class="sf-nl" id="brief"><div class="sf-nl-in"><div><span class="eyebrow">The Daily Brief</span><b>The day's ${beat}, in one short email.</b><p>${NL_FINE}</p></div>${subForm(s, "Sign me up")}</div></div><div class="cdf-in"><div class="cdf-brand"><a class="logo cdm-logo" href="${b}/">${logoInner(s)}</a><p>The day's ${beat}, sourced from at least three independent publishers and checked by an editor before it runs.</p><a class="cdf-top" href="#">Back to top ↑</a></div><nav class="sf-col" aria-label="Coverage"><b>Coverage</b><a href="${b}/">Latest news</a>${desks}</nav><nav class="sf-col" aria-label="Company"><b>Company</b><a href="${b}/about">About ${esc(s.name)}</a>${s.editor ? `<a href="${b}/editor">About the editor</a>` : ""}<a href="${b}/contribute">Submit an article</a><a href="${b}/advertise">Advertise with us</a></nav><nav class="sf-col" aria-label="Resources"><b>Resources</b><a href="#brief">The Daily Brief</a><a href="${b}/feed.xml">RSS feed</a>${followA(s, (n) => `Follow on ${n}`)}<a href="mailto:${esc(mail)}">Report a correction</a><a href="${b}/editorial-policy">Editorial policy</a><a href="${b}/ads-disclosure">Advertising disclosure</a><a href="${b}/risk-disclaimer">Risk disclaimer</a><a href="${b}/privacy">Privacy policy</a><a href="${b}/terms">Terms of use</a></nav><div class="sf-col"><b>Standards</b><p>Every figure is cited. Drafted with AI assistance, edited by a human editor. We report the news: no price predictions, no buy or sell calls.</p></div></div><div class="cdf-bar"><span>© ${new Date().getFullYear()} ${esc(s.name)}. All rights reserved.</span><span>Not financial advice. Crypto assets are volatile; do your own research.</span><span>Corrections: <a href="mailto:${esc(mail)}">${esc(mail)}</a></span></div></footer>`;
}
// Newsletter card; the preview shows real recent headlines, nothing invented.
const nlForm = (s, id, h, p, heads = [], o = {}) => `<aside class="nl${heads.length ? " has-mock" : ""}"${id ? ` id="${id}"` : ""}><div class="nl-h"><span class="eyebrow">The Daily Brief · ${esc(s.name)}</span><b>${esc(h)}</b><p>${esc(p)}</p>${subForm(s, "Subscribe", o)}<p class="nl-fine">${NL_FINE}</p>${follows(s).length ? `<p class="nl-fine nl-fol">Not into email? Follow us on ${followA(s, (n) => n, " or ")}.</p>` : ""}</div>${heads.length ? `<div class="nl-mock" aria-hidden="true"><div class="nl-bar"><i></i><i></i><i></i><span>The Daily Brief</span></div><small>Recent stories</small><ol>${heads.slice(0, 3).map((t) => `<li>${esc(t)}</li>`).join("")}</ol></div>` : ""}</aside>`;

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
function imgCredit(s, d) {
  const c = d.image_credit;
  if (!c) return `Image: ${esc(s.name)} / AI-generated illustration`;
  const lic = c.license_url ? `<a href="${esc(c.license_url)}" rel="license nofollow noopener" target="_blank">${esc(c.license)}</a>` : esc(c.license);
  return `Photo: ${esc(c.author)}${c.source_url ? ` via <a href="${esc(c.source_url)}" rel="nofollow noopener" target="_blank">Wikimedia Commons</a>` : ""}, ${lic}`;
}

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
  const op = opinionOf(d);
  const desk = op ? "Opinion" : deskFor(s, post, d);
  const cx = s.id === "cr" ? coinsIn(post, d) : [];
  const sx = s.id === "ld" ? stocksIn(post, d) : [];
  const stockRow = sx.length ? `<div class="cxr"><span>Stocks in this story</span>${sx.map(([c, n, slug]) => `<a class="cx lv" data-s="${c}" href="${esc(base)}/${slug}" title="${esc(n)} stock news"><b>${c}</b><em>—</em><i>—</i></a>`).join("")}</div>` : "";
  const coinRow = cx.length ? `<div class="cxr"><span>Coins in this story</span>${cx.map(([c, n, slug]) => `<a class="cx lv" data-s="${c}" href="${esc(base)}/${slug}" title="${esc(n)} news"><b>${c}</b><em>$—</em><i>—</i></a>`).join("")}</div>` : "";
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
    if (i === 1) h += s.id === "bp" ? bpOfferBox(s) : `<aside class="cta-card"><div><b>${esc(s.cta_h)}</b><p>${esc(s.cta_p)}</p></div><a class="btn" href="${esc(s.cta_url)}">${esc(s.cta_text)}</a></aside>`;
    if (i === Math.min(2, sections.length - 1)) { const m = magnetFor(s, base); h += nlForm(s, "", m ? `Free: ${m.title}` : "The stories that matter, in one email", m ? offerLine(s, m) : `The day's ${s.beat || "news"} in five minutes, with sources on every story.`, [], { form: "article", post: post.id, topic: desk }); }
    return h;
  }).join("");
  const words = JSON.stringify(sections).split(/\s+/).length;
  const read = Math.max(3, Math.round(words / 230));
  const img = post.image_id ? `${s.base_url ? base : new URL(req.url).origin}/img/${post.image_id}` : "";
  const src = sources.map((x, i) => `<li id="src-${i + 1}"><a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.name)}: ${esc(x.title || "")}</a> <span class="muted">· ${esc(fmtET(x.date, { dateStyle: "medium" }))}</span></li>`).join("");
  const log = (d.log || [[pub, "Published."]]).map(([t, x]) => `<li><time datetime="${esc(t)}">${esc(fmtET(t))}</time> ${esc(x)}</li>`).join("");
  const rel = related.map((r) => `<a class="rel" href="${esc(base)}/${esc(r.slug)}">${r.image_id ? `<img src="${imgBase(req, s)}/img/${esc(r.image_id)}" alt="" loading="lazy" width="320" height="180">` : ""}<span class="chip">${esc((s.id === "cr" && deskFor(s, r, {})) || s.section)}</span><b>${esc(r.title)}</b><span class="muted small">${esc(fmtET(r.published_at, { dateStyle: "medium" }))}</span></a>`).join("");
  const ld = [{
    "@context": "https://schema.org", "@type": op ? "OpinionNewsArticle" : "NewsArticle", headline: post.title, description: d.meta_description || post.dek,
    image: img ? [img] : undefined, datePublished: pub, dateModified: upd, mainEntityOfPage: url,
    author: op ? { "@type": "Person", name: op.author, ...(op.url ? { url: op.url } : {}) } : s.editor ? { "@type": "Person", name: s.editor, url: `${base}/editor` } : { "@type": "Organization", name: `${s.name} Newsroom`, url: `https://${s.domain}/` },
    publisher: { "@type": "Organization", name: s.name, url: `https://${s.domain}/`, ...(follows(s).length ? { sameAs: follows(s).map((f) => f[1]) } : {}) },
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
  const by = op ? `<b>Opinion</b> · By ${esc(op.author)}${op.role ? `, ${esc(op.role)}` : ""} · Published <time datetime="${esc(pub)}">${esc(fmtET(pub))}</time> · ${read} min read` : `<b>${esc(s.name)}</b>${desk ? ` · ${esc(desk)} Desk` : ""}${s.editor ? ` · Edited by <a href="${esc(base)}/editor">${esc(s.editor)}</a>` : ""} · Published <time datetime="${esc(pub)}">${esc(fmtET(pub))}</time>${upd !== pub ? ` · Updated <time datetime="${esc(upd)}">${esc(fmtET(upd, { timeStyle: "short" }))}</time>` : ""} · ${read} min read`;
  const html = `${opts.banner || ""}<div class="prog" aria-hidden="true"><i></i></div>${header(s, base)}<main class="ag" id="main"><div>${sideAd(s, "tall")}</div><article class="art" data-url="${esc(url)}" data-title="${esc(`${post.title} | ${s.name}`)}"${opts.next ? ` data-next="${esc(base)}/${esc(opts.next.slug)}"` : ""}>
<nav class="crumb" aria-label="Breadcrumb"><a href="https://${esc(s.domain)}/">Home</a> › <a href="${esc(base)}/">News</a> › ${desk ? `<a href="${esc(base)}/${deskSlug(desk)}">${esc(desk)}</a>` : `<span>${esc(s.section)}</span>`}</nav>
<span class="chip${op ? " op" : ""}">${esc(desk || s.section)}</span>${s.id === "cr" && !op ? brk(pub) : ""}<h1>${esc(post.title)}</h1><p class="dek">${esc(post.dek)}</p>
<div class="by">${by}</div>${op ? `<p class="op-note"><b>Opinion.</b> ${esc(opinionNote(s, op))}</p>` : ""}${shareBar(url, post.title)}
${img ? `<figure><img src="${imgBase(req, s)}/img/${post.image_id}" alt="${esc(d.image_alt || post.title)}" width="1024" height="576"><figcaption>${esc(d.caption || "")} <span class="muted">${imgCredit(s, d)}</span></figcaption></figure>` : ""}
${coinRow}${stockRow}${(d.takeaways || []).length ? `<div class="kt"><b>Key takeaways</b><ul>${d.takeaways.map((k) => `<li>${cite(k, sources.length)}</li>`).join("")}</ul></div>` : ""}
<details class="toc"><summary>In this article</summary><ol>${toc}</ol></details>
${body}
${docBox(s, post, d)}
${faqHtml}
${topicLinks(base, opts.topics || [])}
${op ? `<details class="method"><summary>About this piece</summary><p>Opinion columns are written by the named author and read by ${esc(s.name)}'s editor before they run. ${esc(opinionNote(s, op))} Figures in the piece link to their sources.</p></details>` : `<details class="method"><summary>About this article</summary><p>Our system reads ${esc(s.beat)} coverage from established publishers every hour. A story is only written when at least three independent outlets report it. Every figure must appear in a cited source, and each draft passes automated checks for accuracy, originality and readability. Drafts that score highly on every check publish automatically; the rest wait for a human editor. Drafted with AI assistance from the sources listed. Not financial or professional advice.</p></details>`}
<div class="log"><b>Update log</b><ul>${log}</ul></div>
${src ? `<div class="srcs"><b>Sources</b><ol>${src}</ol></div>` : ""}
<div class="author">${op ? `<b>About the author</b><p>${esc(op.author)}${op.bio ? `: ${esc(op.bio)}` : ""}${op.url ? ` <a href="${esc(op.url)}" rel="nofollow noopener" target="_blank">Profile</a>` : ""}</p><p>Want to argue the other side? <a href="${esc(base)}/contribute">Pitch a response</a>.</p>` : s.editor ? `<b>About the editor</b><p>${esc(s.name)} is edited by ${esc(s.editor)}, the pen name of the independent editor who runs it. Each story cites at least three independent publishers. <a href="${esc(base)}/editor">More about the editor</a>. Spotted an error? Email ${esc(s.corrections || `corrections@${s.domain}`)}.</p>` : `<b>About the ${esc(s.name)} Newsroom</b><p>Our desk tracks ${esc(s.beat)} every day. Each story cites at least three independent publishers and is checked by a human editor before it goes live. Spotted an error? Email ${esc(s.corrections || `corrections@${s.domain}`)}.</p>`}</div>
${follows(s).length ? `<div class="fol"><b>Follow ${esc(s.name)}</b><p>Every new story, with its sources, as it publishes.</p><div class="share">${followA(s, (n) => `Follow on ${n}`)}</div></div>` : ""}
${nlForm(s, "", "Get the next one in your inbox", `The day's ${s.beat || "news"} in five minutes, with sources on every story.`, related.map((r) => r.title), { form: "article", post: post.id, topic: desk })}
${rel ? `<h3>Related</h3><div class="rels">${rel}</div>` : ""}
</article><aside class="rail"><nav><b>In this article</b><ol>${toc}</ol>${related.length ? `<b class="rl-k">More stories</b><ol class="rl">${related.slice(0, 5).map((r) => `<li><a href="${esc(base)}/${esc(r.slug)}">${esc(r.title)}</a></li>`).join("")}</ol>` : ""}${sideAd(s, "mini")}</nav></aside></main>
${opts.next ? `<a class="more nx" href="${esc(base)}/${esc(opts.next.slug)}">Next story: ${esc(opts.next.title)}</a>` : ""}<script>${READ_JS}</script>
<div class="band"><div class="band-in"><div class="band-art">${ART[promo(s).art] || ART.bars}</div><div><span class="sad-l">From ${esc(s.name)}</span><b>${esc(promo(s).h)}</b><p>${esc(promo(s).p || s.cta_p)}</p></div><div class="band-b"><a class="btn inv" href="${esc(utm(promo(s).url, s, "band"))}">${esc(promo(s).cta)}</a>${s.id === "bp" && BP_OFFER.book_url ? `<a class="btn inv ghost" href="${esc(BP_OFFER.book_url)}" rel="noopener">Book a call</a>` : ""}</div></div></div>
${footer(s, base)}${opts.prompt ? scrollPrompt(s, base, post.id, desk) : ""}`;
  return shell({ s, title: `${post.title} | ${s.name}`, desc: d.meta_description || post.dek, canonical: url, body: html, head, noindex: opts.noindex ?? !indexable(s) });
}

const PER = 12;
const card = (req, s, base, r, lead) => `<a class="card-l${lead ? " lead" : ""}" href="${esc(base)}/${esc(r.slug)}">${r.image_id ? `<img src="${imgBase(req, s)}/img/${r.image_id}" alt="" width="${lead ? 1024 : 400}" height="${lead ? 576 : 225}"${lead ? ' fetchpriority="high"' : ' loading="lazy"'}>` : "<span></span>"}<div><span class="chip">${esc((s.id === "cr" && deskFor(s, r, {})) || s.section)}</span><b>${esc(r.title)}</b><p>${esc(r.dek)}</p><span class="muted small"><time datetime="${esc(r.published_at)}">${esc(fmtET(r.published_at))}</time></span></div></a>`;

const SNAP = ["^GSPC", "^IXIC", "^DJI", "^RUT", "^VIX", "^TNX", "GC=F", "CL=F"];
const snapBox = () => `<section class="snap"><h2 class="kick">Market snapshot</h2><ul>${SNAP.map((c) => `<li data-s="${c}"><span>${esc(stkName(c))}</span><svg class="spk" viewBox="0 0 80 24" aria-hidden="true"></svg><em>—</em><i>—</i></li>`).join("")}</ul><p class="mo-src"><span data-at>Delayed quotes</span> · Source: Yahoo Finance. Five-day trend lines.</p></section>`;
async function ratesBox(req) {
  let j;
  try { j = await (await rates(req)).json(); } catch (_) { return ""; }
  if (!j || !(j.r || []).length) return "";
  const dt = (d) => { const x = new Date(`${d}T12:00:00Z`); return isNaN(x) ? esc(d) : x.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }); };
  const li = (r) => { const ch = r.prev != null ? +(r.v - r.prev).toFixed(2) : null; return `<li><span>${esc(r.name)}${r.band ? `<small>Target ${esc(r.band)}</small>` : ""}</span><em>${Number(r.v).toFixed(2)}%</em>${ch != null ? (ch === 0 ? `<i class="fl">unch.</i>` : `<i class="${ch < 0 ? "dn" : "up"}">${ch < 0 ? "▼" : "▲"}${Math.abs(ch).toFixed(2)}</i>`) : "<i></i>"}<small class="rt-s">${esc(r.src)} · ${dt(r.d)}</small></li>`; };
  return `<section class="snap rt"><h2 class="kick">Rates that move your money</h2><ul>${j.r.map(li).join("")}</ul><p class="mo-src">Change is versus the prior reading. Sources: Freddie Mac PMMS, New York Fed, U.S. Treasury.</p></section>`;
}
async function renderIndex(req, env, s, page = 1, partial = false) {
  const base = siteBase(req, s);
  const rows = (await env.DB.prepare("SELECT id,slug,title,dek,image_id,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT ? OFFSET ?").bind(s.id, PER + 1, (page - 1) * PER).all()).results;
  const more = rows.length > PER;
  const items = rows.slice(0, PER);
  const pageUrl = (n) => n > 1 ? `${base}/?page=${n}` : `${base}/`;
  const cd = LAYOUT[s.id] === "cd";
  const front = page === 1 && !partial ? items.slice(0, cd ? PER : 8) : [];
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
  let cdBody = "";
  if (cd) {
    const lnk = (r) => `${esc(base)}/${esc(r.slug)}`;
    const sm = rest[0], latest = rest.slice(1, 8), trail = rest.slice(8, 11), below = rest.slice(11);
    const groups = (DESKS[s.id] || []).map(([n]) => [n, below.filter((r) => deskFor(s, r, {}) === n)]).filter(([, l]) => l.length);
    const left = `<aside class="cd-left">${sm ? `<a class="cd-sm" href="${lnk(sm)}">${img(sm, 400, 225)}<b>${esc(sm.title)}</b></a>` : ""}<div class="cd-lat"><h2 class="kick">Latest news</h2>${latest.length ? `<ol>${latest.map((r) => `<li><a href="${lnk(r)}"><time datetime="${esc(r.published_at)}">${esc(ago(r.published_at))}</time>${brk(r.published_at)}<b>${esc(r.title)}</b></a></li>`).join("")}</ol>` : `<p class="muted">More stories are on the way.</p>`}</div></aside>`;
    const center = lead && `<div class="cd-c"><a class="cd-lead" href="${lnk(lead)}"><span class="chip">${esc(deskFor(s, lead, {}) || s.section)}</span>${brk(lead.published_at)}<h2>${esc(lead.title)}</h2><p>${esc(lead.dek)}</p>${when(lead)}${img(lead, 1024, 576, true)}</a>${trail.length ? `<div class="cd-tr">${trail.map((r) => `<a href="${lnk(r)}"><div>${brk(r.published_at)}<b>${esc(r.title)}</b>${r.dek ? `<p>${esc(r.dek)}</p>` : ""}${when(r)}</div>${img(r, 336, 189)}</a>`).join("")}</div>` : ""}</div>`;
    const sideTop = s.id === "cr" ? `<section class="mo" id="mo" data-base="${esc(base)}" hidden><h2 class="kick">Market overview</h2><dl><div data-k="cap" hidden><dt>Total market cap</dt><dd><em>—</em><i>—</i></dd></div><div data-k="dom" hidden><dt>Bitcoin dominance</dt><dd><em>—</em></dd></div><div data-k="fng" hidden><dt>Fear &amp; Greed</dt><dd><em>—</em><small>—</small></dd><span class="mo-bar"><span></span></span></div></dl><p class="mo-src">Source: <a href="https://alternative.me/crypto/fear-and-greed-index/" rel="noopener" target="_blank">alternative.me Crypto Fear &amp; Greed Index</a>; <a href="https://www.coinlore.com/" rel="noopener" target="_blank">CoinLore</a>. Updated every minute.</p></section><script>${MO_JS}</script>` : s.id === "ld" ? snapBox() : s.id === "ps" ? await ratesBox(req) : "";
    const hero = lead ? `<section class="cd-hero">${left}${center}<aside class="cd-side">${sideTop}${s.id === "cr" ? bloomPromo(esc, base) : ""}${nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "home" })}${s.id === "cr" ? "" : sideAd(s, "mini")}</aside></section>` : "";
    const rowsHtml = groups.map(([n, l]) => `<section class="cd-row" id="${deskId(n)}"><h2 class="kick"><a href="${esc(base)}/${deskSlug(n)}">${esc(n)}</a></h2><div class="cd-g">${l.slice(0, 4).map((r) => `<a href="${lnk(r)}">${img(r, 400, 225)}<b>${esc(r.title)}</b>${when(r)}</a>`).join("")}</div></section>`).join("");
    const coins = [["BTC", "Bitcoin"], ["ETH", "Ethereum"], ["SOL", "Solana"], ["XRP", "XRP"], ["BNB", "BNB"], ["DOGE", "Dogecoin"]];
    const exp = (extra = "") => DESKS[s.id] ? `<nav class="cd-ex"><h2 class="kick">Explore</h2>${DESKS[s.id].map(([n]) => `<a href="${esc(base)}/${deskSlug(n)}">${esc(n)} <span>→</span></a>`).join("")}${extra}<a href="${esc(base)}/contribute">Write for us <span>→</span></a></nav>` : "";
    const stkRow = (c) => { const x = STK.get(c); return `<li data-s="${c}"><a${x && x[2] ? ` href="${esc(base)}/${x[2]}"` : ""}><b>${esc(c[0] === "^" || c.includes("=") ? x[1] : c)}</b><small>${esc(c[0] === "^" || c.includes("=") ? "Index" : x[1])}</small><em>—</em><i>—</i></a></li>`; };
    const mkFoot = `<p class="muted" data-at>Delayed quotes from Yahoo Finance.</p>`;
    const railLd = `<aside class="cd-rr"><section class="cd-mk"><h2 class="kick">Stocks</h2><ul>${["AAPL", "MSFT", "NVDA", "GOOGL", "AMZN", "META", "TSLA", "JPM"].map(stkRow).join("")}</ul>${mkFoot}</section>${sideAd(s, "tall")}${exp(`<h2 class="kick">Companies</h2><p class="cd-cn">${STK_CO.slice(0, 12).map(([c, , slug]) => `<a href="${esc(base)}/${slug}">${c}</a>`).join("")}</p>`)}</aside>`;
    const railPs = `<aside class="cd-rr"><section class="cd-mk"><h2 class="kick">Markets</h2><ul>${["^GSPC", "^IXIC", "^DJI", "^TNX"].map(stkRow).join("")}</ul>${mkFoot}</section>${sideAd(s, "tall")}${exp()}</aside>`;
    const railCr = `<aside class="cd-rr"><section class="cd-mk"><h2 class="kick">Markets</h2><ul>${coins.map(([c, n]) => `<li data-s="${c}"><a href="${esc(base)}/${n.toLowerCase()}"><b>${c}</b><small>${n}</small><em>$—</em><i>—</i></a></li>`).join("")}</ul><a class="mk-bl" href="${esc(base)}/bloom">See every coin in Market Bloom <span>→</span></a><p class="muted">Live · Coinbase · CoinLore</p></section>${DESKS[s.id] ? `<nav class="cd-ex"><h2 class="kick">Explore</h2>${DESKS[s.id].map(([n]) => `<a href="${esc(base)}/${deskSlug(n)}">${esc(n)} <span>→</span></a>`).join("")}<h2 class="kick">Coins</h2><p class="cd-cn">${COINS.slice(0, 8).map(([c, , slug]) => `<a href="${esc(base)}/${slug}">${c}</a>`).join("")}</p><a href="${esc(base)}/contribute">Write for us <span>→</span></a></nav>` : ""}${adSlot(s, base)}</aside>`;
    const rail = s.id === "ld" ? railLd : s.id === "ps" ? railPs : railCr;
    const h1 = `<h1 class="cd-h1">${esc(s.name)} News${page > 1 ? ` <span class="muted">· page ${page}</span>` : ""}</h1>`;
    cdBody = `${header(s, base)}<main class="idx cdh" id="main">${h1}${hero}${docGrid(s)}${rowsHtml}<div class="cd-riv"><div>${list || more ? `<h2 class="kick river-h">More news</h2>` : ""}<div class="feed" aria-live="polite">${feed}</div></div>${list || more ? rail : ""}</div>${front.length ? "" : nlForm(s, "", "The Daily Brief", `The day's ${s.beat}, with sources on every story.`, [], { form: "home" })}</main>${footer(s, base)}<script>${FEED_JS}</script>`;
  }
  const body = cd ? cdBody : `${header(s, base)}<div class="home-w"><main class="idx home" id="main">${intro}${frontHtml}${front.length ? nlForm(s, "", "Start your day already briefed", `The day's ${s.beat}, with sources on every story.`, front.map((r) => r.title), { form: "home" }) : ""}${list ? `<h2 class="kick river-h">More news</h2>` : ""}<div class="feed" aria-live="polite">${feed}</div>${front.length ? "" : nlForm(s, "", "Start your day already briefed", `The day's ${s.beat}, with sources on every story.`, [], { form: "home" })}</main><div class="home-ad">${sideAd(s, "tall")}</div></div>${footer(s, base)}<script>${FEED_JS}</script>`;
  return shell({ s, title: `${s.name} News: ${s.beat}${page > 1 ? ` (page ${page})` : ""}`, desc: `Daily ${s.beat} news from the ${s.name} newsroom, with sources on every story.`, canonical: pageUrl(page), body, noindex: !indexable(s),
    head: `<link rel="alternate" type="application/rss+xml" href="${esc(base)}/feed.xml">${page > 1 ? `<link rel="prev" href="${esc(pageUrl(page - 1))}">` : ""}${more ? `<link rel="next" href="${esc(pageUrl(page + 1))}">` : ""}` });
}

async function renderFeed(req, env, s) {
  const base = siteBase(req, s);
  const rows = (await env.DB.prepare("SELECT slug,title,dek,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 30").bind(s.id).all()).results;
  const items = rows.map((r) => `<item><title>${esc(r.title)}</title><link>${esc(base)}/${esc(r.slug)}</link><guid>${esc(base)}/${esc(r.slug)}</guid><pubDate>${new Date(r.published_at).toUTCString()}</pubDate><description>${esc(r.dek)}</description></item>`).join("");
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${esc(s.name)} News</title><link>${esc(base)}/</link><atom:link rel="self" href="${esc(base)}/feed.xml"/><atom:link rel="hub" href="${WEBSUB_HUB}"/><description>${esc(s.beat)}</description>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
}

// Sitemaps need W3C datetimes; SQLite's datetime('now') gives "YYYY-MM-DD HH:MM:SS" (UTC), which Google rejects as an invalid date.
const w3cDate = (d) => (/^\d{4}-\d\d-\d\d \d/.test(d || "") ? d.replace(" ", "T") + "Z" : d);
async function renderSitemap(req, env, only) {
  const sites = (only ? [only] : await allSites(env)).filter(indexable);
  let urls = [];
  for (const s of sites) {
    const base = siteBase(req, s);
    urls.push(`<url><loc>${esc(base)}/</loc></url>`);
    if (s.editor) urls.push(`<url><loc>${esc(base)}/editor</loc></url>`);
    for (const [n] of DESKS[s.id] || []) urls.push(`<url><loc>${esc(base)}/${deskSlug(n)}</loc></url>`);
    if (OPINION_SITES.has(s.id)) urls.push(`<url><loc>${esc(base)}/opinion</loc></url>`);
    if (s.id === "cr") for (const t of ["prices", "convert", "learn", "1099-da"]) urls.push(`<url><loc>${esc(base)}/${t}</loc></url>`);
    if (s.id === "cr") { const cr = (await env.DB.prepare("SELECT title,dek FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 300").bind(s.id).all()).results; for (const c of COINS) if (cr.filter((r) => c[3].test(coinText(r))).length >= 3) urls.push(`<url><loc>${esc(base)}/${c[2]}</loc></url>`); }
    if (s.id === "ld") { const lr = (await env.DB.prepare("SELECT title,dek FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 300").bind(s.id).all()).results; for (const c of STK_CO) if (lr.filter((r) => c[3].test(coinText(r))).length >= 3) urls.push(`<url><loc>${esc(base)}/${c[2]}</loc></url>`); }
    for (const [k, e] of hubs(await topicMap(env, s))) urls.push(`<url><loc>${esc(base)}/topic/${esc(k)}</loc><lastmod>${esc(w3cDate(e.rows[0].updated_at || e.rows[0].published_at))}</lastmod></url>`);
    const rows = (await env.DB.prepare("SELECT slug,updated_at,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 1000").bind(s.id).all()).results;
    urls = urls.concat(rows.map((r) => `<url><loc>${esc(base)}/${esc(r.slug)}</loc><lastmod>${esc(w3cDate(r.updated_at || r.published_at))}</lastmod></url>`));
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
    urls = urls.concat(rows.map((r) => `<url><loc>${esc(base)}/${esc(r.slug)}</loc><news:news><news:publication><news:name>${esc(s.name)}</news:name><news:language>${esc((s.hl || "en").slice(0, 2))}</news:language></news:publication><news:publication_date>${esc(w3cDate(r.published_at))}</news:publication_date><news:title>${esc(r.title)}</news:title></news:news></url>`));
  }
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">${urls.join("")}</urlset>`, { headers: { "content-type": "application/xml" } });
}

// ---------- distribution ----------
// Runs on approve. Search engines only accept pings for a real domain, so until base_url is set we just log it.
const WEBSUB_HUB = "https://pubsubhubbub.appspot.com/";
const SEARCH_VERIFY = ["google35f8e220da744342.html"];
// Naver Search Advisor HTML-file ownership checks, keyed by host (keep served or verification lapses)
const NAVER_VERIFY = { "cryptoborne.com": ["navere5a1a3d69610c8e9b18290ef9be76b97.html"] };
const indexNowKey = async (env) => (await hmac(env, "indexnow")).slice(0, 32);
const logDist = (env, postId, channel, status, detail = "") =>
  env.DB.prepare("INSERT INTO distribution (post_id, at, channel, status, detail) VALUES (?,?,?,?,?)").bind(postId, now(), channel, status, String(detail).slice(0, 300)).run();

// ---------- QC: keyword repair ----------
// Every published story must target a specific 2-4 word search phrase that sits word-for-word in the headline,
// the first sentence and the meta description. Runs before distribution on every publish, and the cron sweeps
// older stories. The model may only rephrase: any rewrite that changes a number or a citation is thrown away.
const KW_V = 1;
const aiText = async (env, prompt, max = 200) => {
  const r = await env.AI.run(WRITE_MODEL, { messages: [{ role: "user", content: prompt }], max_tokens: max, temperature: 0.2 });
  return String(typeof r.response === "string" ? r.response : "").trim().replace(/^["“']+|["”']+$/g, "").trim();
};
async function aiKeyword(env, title, site) {
  try {
    const k = kwNorm(await aiText(env, `Headline: "${title}"\n\nWhich 2 to 4 consecutive words of this headline would a reader most likely type into Google to find this story? Prefer names, products, companies, tickers and topics over verbs and exact figures. Answer with only those words, copied exactly from the headline.`, 30));
    const n = k.split(" ").length;
    return k && n >= 2 && n <= 4 && !isJunk(k) && hasKw(title, k) ? k : "";
  } catch { return ""; }
}
async function aiWorkIn(env, text, kw, what) {
  for (let i = 0; i < 2; i++) {
    try {
      const out = await aiText(env, `Rewrite this ${what} so it naturally contains the exact phrase "${kw}" (same words, same order), ideally near the start. Keep every fact, number, name and [n] citation exactly as written. Do not add claims or hype. Reply with only the rewritten ${what}.\n\n${text}`, 220);
      if (out && hasKw(out, kw) && sameFacts(text, out) && out.length < text.length * 1.8 + 40) return out;
    } catch {}
  }
  return "";
}
async function kwRepair(env, id) {
  const post = await env.DB.prepare("SELECT id,site,slug,title,data,qc FROM posts WHERE id=? AND status='published'").bind(id).first();
  if (!post) return null;
  const s = await getSite(env, post.site), st = siteTerms(s);
  let { kw, d, lead, first, needLead, needMeta } = keywordNeeds(post, st);
  const old = d.focus_keyword || "", fixed = [];
  // a weak or missing keyword: let the model choose from the headline, the heuristic is the fallback
  if (kw !== kwNorm(old) || isJunk(kw) || !kw) {
    kw = (await aiKeyword(env, post.title, s)) || kw || pickKeyword(post.title, st, "");
    needLead = !!kw && !!lead && !hasKw(first, kw); needMeta = !!kw && !hasKw(d.meta_description || "", kw);
  }
  if (!kw) return null;
  if (kwNorm(old) !== kw) fixed.push(`keyword "${old || "none"}" -> "${kw}"`);
  if (needLead) {
    const nf = await aiWorkIn(env, first, kw, "sentence");
    if (nf) { d.sections[0].paras[0] = nf + lead.slice(first.length); fixed.push("first sentence"); }
  }
  if (needMeta && d.meta_description) {
    const nm = await aiWorkIn(env, d.meta_description, kw, "meta description");
    if (nm && nm.length <= 170) { d.meta_description = nm; fixed.push("meta description"); }
  }
  const inLead = hasKw(firstSentence(d.sections?.[0]?.paras?.[0] || ""), kw), inMeta = hasKw(d.meta_description || "", kw);
  d.focus_keyword = kw;
  // a rejected rewrite (it changed a fact) is retried on later sweeps, up to 3 tries in all
  const tries = (d.seo?.v === KW_V ? d.seo.tries || 1 : 0) + 1;
  d.seo = { v: KW_V, at: now(), keyword: kw, title: true, lead: inLead, meta: inMeta, fixed, tries };
  const qc = parse(post.qc, {}) || {}, gates = Array.isArray(qc.gates) ? qc.gates : [];
  const gate = { name: "10 Search demand", pass: inLead, warn: true,
    detail: `keyword "${kw}" in headline${inLead ? ", first sentence" : ""}${inMeta ? ", meta" : ""}${fixed.length ? ` (auto-fixed: ${fixed.join(", ")})` : ""}` };
  const gi = gates.findIndex((g) => /^10 /.test(g.name || ""));
  if (gi >= 0) gates[gi] = { ...gates[gi], ...gate }; else gates.push(gate);
  qc.gates = gates;
  const changed = fixed.length > 0;
  await env.DB.prepare(`UPDATE posts SET data=?, qc=?${changed ? ", updated_at=?" : ""} WHERE id=?`)
    .bind(...[JSON.stringify(d), JSON.stringify(qc), ...(changed ? [now()] : []), id]).run();
  return { id, site: post.site, slug: post.slug, kw, fixed, changed };
}
// cron: repair stories published before this QC step existed (or by a path that skipped it), then re-ping
// IndexNow so search engines recrawl the stronger page
async function kwSweep(env, limit = 12) {
  const rows = await qa(env, "SELECT id FROM posts WHERE status='published' AND (COALESCE(json_extract(data,'$.seo.v'),0) < ? OR ((json_extract(data,'$.seo.lead')=0 OR json_extract(data,'$.seo.meta')=0) AND COALESCE(json_extract(data,'$.seo.tries'),1) < 3)) ORDER BY COALESCE(json_extract(data,'$.seo.v'),0), published_at DESC LIMIT ?", KW_V, limit);
  const done = [];
  for (const r of rows) { try { const x = await kwRepair(env, r.id); if (x) done.push(x); } catch {} }
  const ch = done.filter((x) => x.changed), bySite = {};
  for (const x of ch) (bySite[x.site] ||= []).push(x);
  const key = await indexNowKey(env);
  for (const [sid, xs] of Object.entries(bySite)) {
    const s = await getSite(env, sid);
    if (!indexable(s)) continue;
    const base = pubBase(s);
    try {
      const res = await fetch("https://api.indexnow.org/indexnow", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ host: new URL(base).host, key, keyLocation: `${base}/${key}.txt`, urlList: xs.map((x) => `${base}/${x.slug}`) }) });
      for (const x of xs) await logDist(env, x.id, "indexnow", res.ok ? "ok" : "error", `keyword refresh, HTTP ${res.status}`);
    } catch {}
  }
  return done;
}

async function distribute(req, env, id) {
  const post = await env.DB.prepare("SELECT id,site,slug,title,dek,data,image_id FROM posts WHERE id=? AND status='published'").bind(id).first();
  if (!post) return;
  try { await kwRepair(env, id); } catch {}
  const s = await getSite(env, post.site);
  if (!indexable(s)) return logDist(env, id, "all", "waiting", "No domain set (base_url empty), so nothing was pinged.");
  // Social: queues rows only for platforms that are switched on with credentials, then posts them now
  // (within each platform's gap and daily cap); whatever can't go now is picked up by the cron.
  try { await publishSocial(env, s, post); } catch {}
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

// ---------- QC score ----------
// Starts at 100 and drops for each warning. Any failed gate blocks auto-publish outright, except the human gate and search demand on a story people do search for.
const AUTO_SCORE = 85;
const isHuman = (g) => /human approval/i.test(g?.name || "");
function qcScore(gates) {
  let sc = 100;
  for (const g of gates) {
    if (isHuman(g) || !g.warn) continue;
    if (/search demand/i.test(g.name || "")) sc -= 5;
    else if (/image/i.test(g.name || "")) { sc -= 10; const rel = /relevance\s*(\d)\s*\/\s*5/i.exec(g.detail || ""); if (rel && +rel[1] <= 2) sc -= 25; }
    else sc -= 10;
  }
  return Math.max(0, sc);
}
// Search demand fails a draft when its keyword misses the headline or nobody is searching. A missed keyword is repaired after publishing
// (kwRepair picks one from the headline), so only a story with no demand at all stays held.
const demandLive = (g) => /search demand/i.test(g.name || "") && (/trending "/i.test(g.detail || "") || +(/(\d+) matching autocomplete/i.exec(g.detail || "")?.[1] || 0) >= 3);
const autoOk = (gates) => gates.length > 1 && gates.every((g) => isHuman(g) || g.pass || demandLive(g)) && qcScore(gates) >= AUTO_SCORE;
function markAuto(gates) {
  const h = gates.find(isHuman), sc = qcScore(gates);
  if (h) Object.assign(h, { pass: true, warn: false, detail: `Auto-published: QC score ${sc}/100, no gate failed` });
}
// Cron sweep: drafts already waiting that now clear the score bar go live.
async function autoPublishHeld(env, ctx) {
  const { results } = await env.DB.prepare("SELECT id,qc FROM posts WHERE status='pending_review' ORDER BY id LIMIT 50").all();
  const req = new Request(WORKER_ORIGIN);
  for (const r of results || []) {
    let qc; try { qc = JSON.parse(r.qc || "{}"); } catch { continue; }
    const gates = Array.isArray(qc.gates) ? qc.gates : [];
    if (!autoOk(gates)) continue;
    qc.score = qcScore(gates); markAuto(gates);
    const u = await env.DB.prepare("UPDATE posts SET status='published', published_at=?, updated_at=?, qc=? WHERE id=? AND status='pending_review'").bind(now(), now(), JSON.stringify(qc), r.id).run();
    if (u.meta.changes) { ctx.waitUntil(distribute(req, env, r.id)); ctx.waitUntil(queueBrief(env, r.id).catch(() => {})); }
  }
}

// ---------- admin ----------
const WORKER_ORIGIN = "https://autoblog.sunnyatlanta20.workers.dev";
const pubBase = (s) => (s.base_url || `${WORKER_ORIGIN}/news/${s.id}`).replace(/\/$/, "");
const ico = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const IC = {
  target: ico('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>'),
  rank: ico('<path d="M4 20V13M10 20V8M16 20V4M2 20h20"/>'),
  pulse: ico('<path d="M3 12h4l3-8 4 16 3-8h4"/>'),
  share: ico('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'),
  home: ico('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'),
  queue: ico('<path d="M4 6h16M4 12h16M4 18h10"/>'),
  mail: ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  users: ico('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.4 3.4-5.5 6.5-5.5s5.7 2.1 6.5 5.5M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c1.7.7 3 2.6 3.5 5.2"/>'),
  pen: ico('<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/><path d="m14 7 3 3"/>'),
  inbox: ico('<path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>'),
  gear: ico('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  out: ico('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  ext: ico('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
};
const fmtN = (n) => Number(n || 0).toLocaleString("en-US");
const ago = (iso) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const dayISO = (offset = 0) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
const q1 = async (env, sql, ...b) => { try { return await env.DB.prepare(sql).bind(...b).first(); } catch { return null; } };
const qa = async (env, sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results; } catch { return []; } };

const adminDoc = (title, inner, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · AutoBlog</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${FONTS}"><style>${ADMIN_CSS}</style>${head}</head><body class="site">${inner}</body></html>`;

async function adminShell(env, active, title, sub, inner, head = "", actions = "") {
  const sites = await allSites(env);
  const pend = (await q1(env, "SELECT COUNT(*) n FROM posts WHERE status='pending_review'"))?.n || 0;
  const held = (await q1(env, "SELECT COUNT(*) n FROM campaigns WHERE status='held'"))?.n || 0;
  const inq = (await q1(env, "SELECT COUNT(*) n FROM inquiries WHERE COALESCE(status,'new')='new'"))?.n || 0;
  const sfail = (await q1(env, "SELECT COUNT(*) n FROM social_queue WHERE status IN ('failed','held')").catch(() => null))?.n || 0;
  const live = (await q1(env, "SELECT COUNT(DISTINCT CASE WHEN sid<>'' THEN sid ELSE id END) n FROM views WHERE at>?", new Date(Date.now() - 300000).toISOString()))?.n || 0;
  const nav = [
    ["/admin", "home", "Overview", ""],
    ["/admin/rankings", "rank", "Rankings", ""],
    ["/admin/keywords", "target", "Keyword priority", ""],
    ["/admin/traffic", "pulse", "Live traffic", live ? `<span class="ct hot">${live}</span>` : ""],
    ["/admin/queue", "queue", "Review queue", pend ? `<span class="ct hot">${pend}</span>` : ""],
    ["/admin/emails", "mail", "Emails", held ? `<span class="ct">${held}</span>` : ""],
    ["/admin/subscribers", "users", "Subscribers", ""],
    ["/admin/inquiries", "inbox", "Inquiries", inq ? `<span class="ct">${inq}</span>` : ""],
    ["/admin/opinion", "pen", "New opinion column", ""],
    ["/admin/social", "share", "Social", sfail ? `<span class="ct">${sfail}</span>` : ""],
    ["/admin/sites", "gear", "Site settings", ""],
  ].map(([h, i, l, c]) => `<a href="${h}"${active === h ? ' aria-current="page"' : ""}>${IC[i]}<span>${l}</span>${c}</a>`).join("");
  const siteNav = sites.map((s) => `<a href="/admin/s/${esc(s.id)}"${active === `/admin/s/${s.id}` ? ' aria-current="page"' : ""}><i class="dot" style="background:${esc(s.accent)}"></i><span>${esc(s.name)}</span>${s.enabled ? "" : '<span class="ct">off</span>'}</a>`).join("");
  return adminDoc(title, `<div class="ab"><aside class="ab-side"><a class="ab-brand" href="/admin"><span class="ab-mark">A</span><span>AutoBlog<small>Newsroom control</small></span></a>
<nav class="ab-nav" aria-label="Admin">${nav}</nav><p class="ab-lbl">Sites</p><nav class="ab-nav ab-sites" aria-label="Sites">${siteNav}</nav>
<div class="ab-foot"><span><i class="live-dot"></i>${fmtN(live)} active now</span><form method="post" action="/admin/logout"><button class="b sm sec">${IC.out}Sign out</button></form></div></aside>
<main class="ab-main" id="main"><header class="ab-head"><div><h1>${esc(title)}</h1>${sub ? `<p>${sub}</p>` : ""}</div>${actions}</header>${inner}</main></div>`, head);
}

const loginPage = (msg = "") => adminDoc("Sign in", `<div class="ab login"><div class="card"><div class="card-b stack"><a class="ab-brand"><span class="ab-mark">A</span><span>AutoBlog<small>Newsroom control</small></span></a>
<h1>Sign in</h1><p class="muted">Enter the admin PIN to review drafts, emails and traffic.</p>${msg ? `<p class="note bad">${esc(msg)}</p>` : ""}
<form method="post" action="/admin/login" class="stack"><label for="pin">Admin PIN</label><input id="pin" type="password" name="pin" autocomplete="current-password" required autofocus><button class="b pri lg">Sign in</button></form></div></div></div>`);

const gateCls = (g) => (g.pass ? "p" : g.warn ? "w" : "f");
function qcTable(qc) {
  const gates = qc?.gates || [];
  return `<div class="tscroll"><table class="tbl"><thead><tr><th>Gate</th><th>Result</th><th>Detail</th></tr></thead><tbody>${gates.map((g) => `<tr><td>${esc(g.name)}</td><td><span class="tag ${g.pass ? "ok" : g.warn ? "warn" : "bad"}">${g.pass ? "Pass" : g.warn ? "Check" : "Fail"}</span></td><td class="small">${esc(g.detail || "")}</td></tr>`).join("")}</tbody></table></div>`;
}
const distTable = (dist) => dist.length ? `<div class="tscroll"><table class="tbl"><thead><tr><th>Channel</th><th>Status</th><th>When</th><th>Detail</th></tr></thead><tbody>${dist.map((d) => `<tr><td>${esc(d.channel)}</td><td><span class="tag ${/ok|sent|2\d\d/.test(d.status) ? "ok" : "warn"}">${esc(d.status)}</span></td><td class="small">${esc(fmtET(d.at))}</td><td class="small mono">${esc(String(d.detail || "").slice(0, 160))}</td></tr>`).join("")}</tbody></table></div>` : '<p class="muted small">Not distributed yet. IndexNow, WebSub and the Google News sitemap fire when the story is approved.</p>';

const stat = (k, v, s = "", href = "") => `<${href ? `a href="${href}"` : "div"} class="stat"><span class="k">${k}</span><span class="v">${v}</span>${s ? `<span class="s">${s}</span>` : ""}</${href ? "a" : "div"}>`;
const SRC_LABEL = { gnews: "Google News", google: "Google Search", search: "Other search", ai: "AI search", social: "Social", direct: "Direct / email", internal: "Internal", other: "Other sites" };

async function siteStats(env, s) {
  const t = dayISO(), w = dayISO(6), five = new Date(Date.now() - 300000).toISOString();
  const [live, today, week, gn, subs, pub, pend] = await Promise.all([
    q1(env, "SELECT COUNT(*) n FROM views WHERE site=? AND at>?", s.id, five),
    q1(env, "SELECT COUNT(*) n FROM views WHERE site=? AND day=?", s.id, t),
    q1(env, "SELECT COUNT(*) n FROM views WHERE site=? AND day>=?", s.id, w),
    q1(env, "SELECT COUNT(*) n FROM views WHERE site=? AND day>=? AND src='gnews'", s.id, w),
    q1(env, "SELECT COUNT(*) n FROM subscribers WHERE site=? AND COALESCE(status,'active')='active'", s.id),
    q1(env, "SELECT COUNT(*) n FROM posts WHERE site=? AND status='published'", s.id),
    q1(env, "SELECT COUNT(*) n FROM posts WHERE site=? AND status='pending_review'", s.id),
  ]);
  return { live: live?.n || 0, today: today?.n || 0, week: week?.n || 0, gn: gn?.n || 0, subs: subs?.n || 0, pub: pub?.n || 0, pend: pend?.n || 0 };
}

async function adminHome(req, env) {
  const sites = await allSites(env);
  const stats = await Promise.all(sites.map((s) => siteStats(env, s)));
  const sum = (k) => stats.reduce((a, x) => a + x[k], 0);
  const runs = await qa(env, "SELECT at,site,summary FROM runs ORDER BY id DESC LIMIT 10");
  const stale = await staleSites(env).catch(() => []);
  const ranks = await qa(env, "SELECT site,query,position,title,at FROM gn_ranks WHERE engine='gnews' AND position IS NOT NULL AND at>? ORDER BY position LIMIT 6", new Date(Date.now() - 86400000).toISOString());
  const cards = sites.map((s, i) => { const x = stats[i]; return `<a class="card site-tile" href="/admin/s/${esc(s.id)}" style="--sc:${esc(s.accent)}"><div class="card-h"><span><i class="dot" style="background:${esc(s.accent)}"></i><b>${esc(s.name)}</b></span><span class="tag ${s.base_url ? "ok" : "warn"}">${s.base_url ? "Live" : "Not mounted"}</span></div>
<div class="card-b"><div class="mini"><span><b>${fmtN(x.live)}</b>active now</span><span><b>${fmtN(x.today)}</b>views today</span><span><b>${fmtN(x.gn)}</b>Google News 7d</span><span><b>${fmtN(x.subs)}</b>subscribers</span></div><p class="small muted">${fmtN(x.pub)} published · ${x.pend ? `<b>${x.pend} awaiting review</b>` : "queue clear"} · ${esc(s.base_url ? new URL(s.base_url).host + new URL(s.base_url).pathname.replace(/\/$/, "") : "workers.dev preview")}</p></div></a>`; }).join("");
  const tl = runs.map((r) => `<li><time>${esc(ago(r.at))}</time><b>${esc(r.site)}</b> ${esc(String(r.summary || "").slice(0, 180))}</li>`).join("");
  const rk = ranks.map((r) => `<li><span class="rank${r.position <= 3 ? " top" : ""}">#${r.position}</span><span><b>${esc(r.title)}</b><span class="small muted">“${esc(r.query)}” · ${esc(r.site)} · ${esc(ago(r.at))}</span></span></li>`).join("");
  return adminShell(env, "/admin", "Overview", `${sites.length} newsrooms · ${fmtN(sum("live"))} readers active now`,
    `${stale.length ? `<p class="note bad"><b>Not drafting:</b> ${stale.map((x) => esc(x.name)).join(", ")} have no new drafts in ${STALE_HOURS}h. See Newsroom activity below for the cause.</p>` : ""}<section class="stats">${stat("Awaiting review", fmtN(sum("pend")), "drafts that passed QC", "/admin/queue")}${stat("Views today", fmtN(sum("today")), `${fmtN(sum("week"))} in the last 7 days`)}${stat("From Google News", fmtN(sum("gn")), "views, last 7 days")}${stat("Subscribers", fmtN(sum("subs")), "active, all sites", "/admin/subscribers")}</section>
<section class="tiles">${cards}</section>
<div class="split"><section class="card"><div class="card-h"><h2>Google News positions</h2><span class="small muted">last 24h</span></div><div class="card-b">${rk ? `<ol class="feed">${rk}</ol>` : '<p class="empty"><b>No placements found yet.</b>We check each site\'s Google News queries every 30 minutes. Stories appear once Google indexes the real domain.</p>'}</div></section>
<section class="card"><div class="card-h"><h2>Newsroom activity</h2><span class="small muted">pipeline runs</span></div><div class="card-b">${tl ? `<ol class="tl">${tl}</ol>` : '<p class="empty"><b>No runs yet.</b></p>'}</div></section></div>`,
    '<meta http-equiv="refresh" content="60">');
}

async function adminQueue(req, env) {
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "pending_review";
  const site = url.searchParams.get("site") || "";
  const sites = await allSites(env);
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const counts = Object.fromEntries((await qa(env, "SELECT status, COUNT(*) n FROM posts GROUP BY status")).map((r) => [r.status, r.n]));
  const rows = await qa(env, `SELECT id,site,title,dek,status,created_at,published_at,qc,note FROM posts WHERE status=?${site ? " AND site=?" : ""} ORDER BY created_at DESC LIMIT 100`, ...(site ? [status, site] : [status]));
  const LBL = { pending_review: "Awaiting review", published: "Published", rejected_qc: "Failed QC", rejected: "Rejected", unpublished: "Unpublished" };
  const chips = Object.keys(LBL).map((t) => `<a class="chip" href="/admin/queue?status=${t}${site ? `&site=${site}` : ""}"${t === status ? ' aria-current="page"' : ""}>${LBL[t]} <span>${counts[t] || 0}</span></a>`).join("")
    + `<span class="sep"></span>` + [["", "All sites"], ...sites.map((s) => [s.id, s.name])].map(([id, n]) => `<a class="chip" href="/admin/queue?status=${status}${id ? `&site=${id}` : ""}"${id === site ? ' aria-current="page"' : ""}>${esc(n)}</a>`).join("");
  const list = rows.map((r) => {
    const s = byId[r.site] || { name: r.site, accent: "#888" };
    const qc = parse(r.qc, {});
    const g = qc.gates || [];
    const acts = r.status === "pending_review"
      ? `<form class="il" method="post" action="/admin/p/${r.id}/approve"><button class="b pri sm">Approve</button></form><form class="il" method="post" action="/admin/p/${r.id}/reject"><button class="b sec sm">Reject</button></form>`
      : r.status === "published" ? `<a class="b sec sm" href="${esc(pubBase(s))}/" target="_blank" rel="noopener">${IC.ext}Site</a>` : "";
    return `<li class="row"><i class="bar" style="background:${esc(s.accent)}"></i><div><div class="meta"><b>${esc(s.name)}</b> · #${r.id} · ${esc(ago(r.published_at || r.created_at))}<span class="gates" title="QC gates">${g.map((x) => `<i class="${gateCls(x)}"></i>`).join("")}</span>${g.length ? `<span class="small">${g.filter((x) => x.pass).length}/${g.length}</span>` : ""}</div>
<a class="t" href="/admin/p/${r.id}">${esc(r.title)}</a><p class="d">${esc(r.note || r.dek || "")}</p></div><div class="acts"><a class="b sec sm" href="/admin/p/${r.id}">Preview</a>${acts}</div></li>`;
  }).join("");
  return adminShell(env, "/admin/queue", "Review queue", "Drafts with no failed gate and a QC score of 85+ publish themselves. Everything here scored lower and waits for you.",
    `<nav class="chips">${chips}</nav><section class="card">${list ? `<ul class="rows">${list}</ul>` : `<p class="empty"><b>Nothing here.</b>${status === "pending_review" ? "The hourly cycle adds drafts when at least three independent sources cover a story." : ""}</p>`}</section>`);
}

function trafficChart(days) {
  const W = 720, H = 180, pad = 24, n = days.length, max = Math.max(4, ...days.map((d) => d.n));
  const bw = (W - pad * 2) / n;
  const bars = days.map((d, i) => {
    const x = pad + i * bw + 3, h = (d.n / max) * (H - 44), hg = (d.g / max) * (H - 44);
    return `<g><title>${d.day}: ${d.n} views, ${d.g} from Google News</title><rect class="a" x="${x.toFixed(1)}" y="${(H - 24 - h).toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${h.toFixed(1)}" rx="3"/>${d.g ? `<rect class="g" x="${x.toFixed(1)}" y="${(H - 24 - hg).toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${hg.toFixed(1)}" rx="3"/>` : ""}${i % 2 === n % 2 ? "" : `<text x="${(x + (bw - 6) / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle">${d.day.slice(5).replace("-", "/")}</text>`}</g>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Views per day, last 14 days"><line x1="${pad}" x2="${W - pad}" y1="${H - 24}" y2="${H - 24}"/><text x="${pad}" y="12">${max} views</text>${bars}</svg><p class="legend"><i class="a"></i>All views <i class="g"></i>From Google News</p>`;
}

async function adminSite(req, env, id) {
  const s = await getSite(env, id);
  if (!s) return null;
  const x = await siteStats(env, s);
  const since = dayISO(13);
  const daily = Object.fromEntries((await qa(env, "SELECT day, COUNT(*) n, SUM(src='gnews') g FROM views WHERE site=? AND day>=? GROUP BY day", s.id, since)).map((r) => [r.day, r]));
  const days = Array.from({ length: 14 }, (_, i) => { const d = dayISO(13 - i); return { day: d, n: daily[d]?.n || 0, g: daily[d]?.g || 0 }; });
  const srcs = await qa(env, "SELECT src, COUNT(*) n FROM views WHERE site=? AND day>=? GROUP BY src ORDER BY n DESC", s.id, dayISO(6));
  const tot = srcs.reduce((a, r) => a + r.n, 0) || 1;
  const top = await qa(env, "SELECT path, COUNT(*) n, SUM(src='gnews') g FROM views WHERE site=? AND day>=? GROUP BY path ORDER BY n DESC LIMIT 8", s.id, dayISO(6));
  const posts = Object.fromEntries((await qa(env, "SELECT id,slug,title FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 200", s.id)).map((p) => [p.slug, p]));
  const ranks = await qa(env, "SELECT query, position, title, post_id, at FROM gn_ranks WHERE id IN (SELECT MAX(id) FROM gn_ranks WHERE site=? AND engine='gnews' AND url NOT LIKE 'error:%' GROUP BY query) ORDER BY position IS NULL, position", s.id);
  const hits = await qa(env, "SELECT at, path, src, country FROM views WHERE site=? ORDER BY id DESC LIMIT 12", s.id);
  const recent = await qa(env, "SELECT id,title,status,published_at,created_at FROM posts WHERE site=? ORDER BY created_at DESC LIMIT 6", s.id);
  const titleOf = (path) => { const slug = path.replace(/\/$/, "").split("/").pop(); return posts[slug]?.title || (slug ? path : "Homepage"); };
  const srcList = srcs.map((r) => `<li${r.src === "gnews" ? ' class="gn"' : ""}><span>${esc(SRC_LABEL[r.src] || r.src)}</span><span class="tr"><i style="width:${Math.max(2, Math.round((r.n / tot) * 100))}%"></i></span><b>${fmtN(r.n)}</b></li>`).join("");
  const topRows = top.map((r) => `<tr><td><a href="${esc(new URL(pubBase(s)).origin + r.path)}" target="_blank" rel="noopener">${esc(titleOf(r.path))}</a></td><td class="n">${fmtN(r.n)}</td><td class="n">${fmtN(r.g)}</td></tr>`).join("");
  const rankRows = ranks.map((r) => `<tr><td>${esc(r.query)}</td><td>${r.position ? `<span class="rank${r.position <= 3 ? " top" : ""}">#${r.position}</span>` : '<span class="muted small">Not in top results</span>'}</td><td class="small">${esc(r.title || "")}</td><td class="small muted">${esc(ago(r.at))}</td></tr>`).join("");
  const hitRows = hits.map((h) => `<li><span class="p">${esc(titleOf(h.path))}</span><span class="small muted">${esc(SRC_LABEL[h.src] || h.src)}${h.country ? ` · ${esc(h.country)}` : ""} · ${esc(ago(h.at))}</span></li>`).join("");
  const recRows = recent.map((p) => `<li><a href="/admin/p/${p.id}">${esc(p.title)}</a><span class="small muted">${esc(p.status.replace("_", " "))} · ${esc(ago(p.published_at || p.created_at))}</span></li>`).join("");
  const actions = `<div class="acts"><a class="b sec" href="${esc(pubBase(s))}/" target="_blank" rel="noopener">${IC.ext}View site</a><a class="b sec" href="/admin/queue?site=${esc(s.id)}">Drafts</a></div>`;
  const live = `<span class="live-dot"></span>`;
  return adminShell(env, `/admin/s/${s.id}`, s.name, `${esc(s.beat)} · ${esc(s.base_url || "not mounted on a real domain yet (noindex)")}`,
    `${s.base_url ? "" : '<p class="note info">This site is not mounted on its real domain, so Google cannot index it and traffic will stay near zero. Mount it, then set base_url in Site settings.</p>'}
<section class="stats">${stat(`${live}Active now`, fmtN(x.live), "readers in the last 5 minutes")}${stat("Views today", fmtN(x.today), `${fmtN(x.week)} in the last 7 days`)}${stat("From Google News", fmtN(x.gn), "views, last 7 days")}${stat("Subscribers", fmtN(x.subs), `${fmtN(x.pub)} stories published`, `/admin/subscribers?site=${s.id}`)}</section>
<section class="card"><div class="card-h"><h2>Traffic, last 14 days</h2><span class="small muted">first-party, bots excluded</span></div><div class="card-b">${trafficChart(days)}</div></section>
<div class="split"><section class="card"><div class="card-h"><h2>Where readers come from</h2><span class="small muted">7 days</span></div><div class="card-b">${srcList ? `<ul class="srcs">${srcList}</ul>` : '<p class="empty"><b>No visits recorded yet.</b></p>'}</div></section>
<section class="card"><div class="card-h"><h2>Live visits</h2><span class="small muted">refreshes every minute</span></div><div class="card-b">${hitRows ? `<ul class="feed">${hitRows}</ul>` : '<p class="empty"><b>Waiting for the first reader.</b></p>'}</div></section></div>
<section class="card"><div class="card-h"><h2>Google News positions</h2><span class="small muted">US edition, checked every 30 min</span></div><div class="card-b">${rankRows ? `<div class="tscroll"><table class="tbl"><thead><tr><th>Query</th><th>Position</th><th>Our story</th><th>Checked</th></tr></thead><tbody>${rankRows}</tbody></table></div>` : '<p class="empty"><b>Not checked yet.</b>The first check runs within 30 minutes.</p>'}</div></section>
<div class="split"><section class="card"><div class="card-h"><h2>Top stories</h2><span class="small muted">7 days</span></div><div class="card-b">${topRows ? `<div class="tscroll"><table class="tbl"><thead><tr><th>Page</th><th class="n">Views</th><th class="n">Google News</th></tr></thead><tbody>${topRows}</tbody></table></div>` : '<p class="empty"><b>No views yet.</b></p>'}</div></section>
<section class="card"><div class="card-h"><h2>Latest drafts and stories</h2></div><div class="card-b">${recRows ? `<ul class="feed">${recRows}</ul>` : '<p class="empty"><b>No stories yet.</b></p>'}</div></section></div>`,
    '<meta http-equiv="refresh" content="60">', actions);
}

const RANGES = { "1h": ["Last hour", 3600000], today: ["Today", 0], "7d": ["7 days", 7 * 86400000], "30d": ["30 days", 30 * 86400000] };
const rangeStart = (r) => r === "today" ? `${dayISO(0)}T00:00:00.000Z` : new Date(Date.now() - (RANGES[r] || RANGES.today)[1]).toISOString();
const coord = (v, max) => { const n = parseFloat(v); return Number.isFinite(n) && Math.abs(n) <= max ? Math.round(n * 100) / 100 : null; };

async function trafficJson(req, env) {
  const u = new URL(req.url);
  const sites = await allSites(env);
  const site = sites.some((s) => s.id === u.searchParams.get("site")) ? u.searchParams.get("site") : "";
  const sid = u.searchParams.get("sid");
  const ttl = Object.fromEntries((await qa(env, "SELECT site, slug, title FROM posts WHERE status='published' ORDER BY published_at DESC LIMIT 2000")).map((p) => [`${p.site}/${p.slug}`, p.title]));
  const titleOf = (s, path) => { const slug = path.replace(/\/$/, "").split("/").pop(); return ttl[`${s}/${slug}`] || (slug && slug !== "news" ? path : "Homepage"); };
  const J = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (sid) return J({ journey: (await qa(env, "SELECT at, path, dur, site FROM views WHERE sid=? ORDER BY id LIMIT 50", sid.slice(0, 24))).map((r) => ({ ...r, title: titleOf(r.site, r.path) })) });
  const range = RANGES[u.searchParams.get("range")] ? u.searchParams.get("range") : "today";
  const since = rangeStart(range);
  const W = `at>=?${site ? " AND site=?" : ""}`, wb = site ? [since, site] : [since];
  const top = (expr, extra = "", n = 10) => qa(env, `SELECT ${expr} k, COUNT(*) n FROM views WHERE ${W} ${extra} GROUP BY k HAVING k<>'' ORDER BY n DESC LIMIT ${n}`, ...wb);
  const live5 = new Date(Date.now() - 300000).toISOString();
  const [active, totals, feed, src, refs, kws, utm, camp, land, pages, geo, dev, br, os, bySite, ranks] = await Promise.all([
    qa(env, "SELECT site, COUNT(DISTINCT CASE WHEN sid<>'' THEN sid ELSE id END) n FROM views WHERE at>? GROUP BY site", live5),
    q1(env, `SELECT COUNT(*) views, COUNT(DISTINCT NULLIF(vid,'')) visitors, COUNT(DISTINCT NULLIF(sid,'')) sessions, COUNT(DISTINCT CASE WHEN newv=1 THEN vid END) newv, ROUND(AVG(dur)) dur FROM views WHERE ${W}`, ...wb),
    qa(env, `SELECT id, site, at, path, src, ref, ref_url, kw, country, city, region, org, device, browser, os, utm_source, utm_medium, utm_campaign, sid, newv, dur, lang FROM views${site ? " WHERE site=?" : ""} ORDER BY id DESC LIMIT 60`, ...(site ? [site] : [])),
    top("src"), top("ref", "AND src<>'internal'"), top("kw", "", 15),
    top("utm_source || CASE WHEN utm_medium<>'' THEN ' / ' || utm_medium ELSE '' END"), top("utm_campaign"),
    top("site || '|' || path", "AND src<>'internal'"), top("site || '|' || path"),
    top("CASE WHEN city<>'' THEN city || ', ' || country ELSE country END", "", 12), top("device"), top("browser"), top("os"), top("site"),
    qa(env, `SELECT site, query, position, post_id FROM gn_ranks WHERE id IN (SELECT MAX(id) FROM gn_ranks WHERE engine='gnews' AND url NOT LIKE 'error:%' GROUP BY site, query)${site ? " AND site=?" : ""} ORDER BY position IS NULL, position`, ...(site ? [site] : [])),
  ]);
  const [pts, live, ctry] = await Promise.all([
    qa(env, `SELECT ROUND(lat,1) la, ROUND(lon,1) lo, MAX(city) city, MAX(country) country, COUNT(*) n FROM views WHERE ${W} AND lat IS NOT NULL GROUP BY la, lo ORDER BY n DESC LIMIT 500`, ...wb),
    qa(env, `SELECT ROUND(lat,1) la, ROUND(lon,1) lo, MAX(city) city, country, MAX(site) site, COUNT(DISTINCT CASE WHEN sid<>'' THEN sid ELSE id END) n, MAX(at) last FROM views WHERE at>?${site ? " AND site=?" : ""} GROUP BY la, lo, country`, live5, ...(site ? [site] : [])),
    top("country", "", 250),
  ]);
  const sids = [...new Set(feed.map((r) => r.sid).filter(Boolean))];
  const depth = sids.length ? Object.fromEntries((await qa(env, `SELECT sid, COUNT(*) n FROM views WHERE sid IN (${sids.map(() => "?").join(",")}) GROUP BY sid`, ...sids)).map((r) => [r.sid, r.n])) : {};
  const slugOfPost = Object.fromEntries((await qa(env, "SELECT id, slug FROM posts WHERE status='published' ORDER BY published_at DESC LIMIT 2000")).map((p) => [p.id, p.slug]));
  const rankBy = {}; // site/slug -> best Google News query that story ranks for
  for (const r of ranks) if (r.position && r.post_id && slugOfPost[r.post_id]) { const k = `${r.site}/${slugOfPost[r.post_id]}`; if (!rankBy[k]) rankBy[k] = r; }
  const pg = (rows) => rows.map((r) => { const [s, path] = r.k.split("|"); return { site: s, path, title: titleOf(s, path), n: r.n }; });
  return J({
    at: now(), range, site,
    active: Object.fromEntries(active.map((r) => [r.site, r.n])),
    totals,
    feed: feed.map((r) => { const slug = r.path.replace(/\/$/, "").split("/").pop(); const gq = rankBy[`${r.site}/${slug}`]; return { ...r, title: titleOf(r.site, r.path), pages: depth[r.sid] || 1, likely: !r.kw && (r.src === "gnews" || r.src === "google") && gq ? `${gq.query} (#${gq.position} on Google News)` : "" }; }),
    src, refs, kws, utm, camp, land: pg(land), pages: pg(pages), geo, dev, br, os, bySite, map: { pts, live, ctry },
    gn: ranks.filter((r) => r.position).slice(0, 15).map((r) => ({ site: r.site, query: r.query, position: r.position, title: r.post_id && slugOfPost[r.post_id] ? titleOf(r.site, "/" + slugOfPost[r.post_id]) : "" })),
  });
}
const TRAFFIC_JS = String.raw`(()=>{const $=s=>document.querySelector(s),E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])),N=n=>(n||0).toLocaleString(),SITES=JSON.parse($('#tsites').textContent),L=JSON.parse($('#tlabels').textContent);
const FL=c=>c&&c.length===2&&c!=='XX'&&c!=='T1'?String.fromCodePoint(...[...c.toUpperCase()].map(x=>127397+x.charCodeAt(0))):'';
const ago=t=>{const s=Math.max(0,(Date.now()-new Date(t))/1000);return s<60?Math.round(s)+'s ago':s<3600?Math.round(s/60)+'m ago':s<86400?Math.round(s/3600)+'h ago':Math.round(s/86400)+'d ago'};
const dur=d=>d==null?'':d<60?Math.round(d)+'s':Math.floor(d/60)+'m '+Math.round(d%60)+'s';
const sn=id=>SITES[id]?.name||id,dot=id=>'<i class="dot" style="background:'+E(SITES[id]?.accent||'#888')+'"></i>';
const bars=(rows,lab=r=>r.k)=>{if(!rows.length)return'<p class="empty"><b>Nothing yet in this range.</b></p>';const t=rows.reduce((a,r)=>a+r.n,0)||1;return'<ul class="srcs">'+rows.map(r=>'<li><span title="'+E(lab(r))+'">'+E(lab(r))+'</span><span class="tr"><i style="width:'+Math.max(2,Math.round(r.n/t*100))+'%"></i></span><b>'+N(r.n)+'</b></li>').join('')+'</ul>'};
const plist=rows=>rows.length?'<ul class="srcs pl">'+rows.map(r=>'<li><span>'+dot(r.site)+'<a href="'+E((SITES[r.site]?.origin||'')+r.path)+'" target="_blank" rel="noopener">'+E(r.title)+'</a></span><b>'+N(r.n)+'</b></li>').join('')+'</ul>':'<p class="empty"><b>Nothing yet in this range.</b></p>';
const where=r=>{const src=L[r.src]||r.src;if(r.utm_source)return src+' · campaign '+[r.utm_source,r.utm_medium,r.utm_campaign].filter(Boolean).join(' / ');return r.ref&&r.src!=='internal'&&r.src!=='direct'?src+' · '+r.ref:src};
const row=r=>'<li data-sid="'+E(r.sid)+'"><div class="tm"><div class="p">'+dot(r.site)+'<b>'+E(sn(r.site))+'</b> · '+E(r.title)+'</div><div class="meta"><span class="tag src-'+E(r.src)+'">'+E(where(r))+'</span>'+(r.kw?'<span class="tag kw">Keyword: '+E(r.kw)+'</span>':'')+(r.likely?'<span class="tag lk" title="This story ranks for this Google News search. Google hides the exact query.">Likely search: '+E(r.likely)+'</span>':'')+'<span class="tag">'+FL(r.country)+' '+E([r.city,r.region,r.country].filter(Boolean).join(', ')||'Unknown place')+'</span><span class="tag">'+E([r.device,r.os,r.browser].filter(Boolean).join(' · '))+'</span>'+(r.org?'<span class="tag">'+E(r.org)+'</span>':'')+'<span class="tag">'+(r.newv?'New visitor':'Returning')+'</span>'+(r.pages>1?'<button class="tag jb" type="button">'+r.pages+' pages this visit</button>':'')+(r.dur!=null?'<span class="tag">Read '+dur(r.dur)+'</span>':'')+'</div><div class="jr" hidden></div></div><span class="small muted when" data-t="'+E(r.at)+'">'+ago(r.at)+'</span></li>';
let last=null;async function load(){if(document.hidden)return;try{const r=await fetch('/admin/traffic.json'+location.search,{cache:'no-store'});if(!r.ok)throw 0;const d=await r.json();last=d;window.tmap&&window.tmap(d);
const act=Object.values(d.active).reduce((a,b)=>a+b,0);$('#t-act').textContent=N(act);$('#t-act-s').innerHTML=Object.keys(SITES).map(id=>dot(id)+E(sn(id))+' '+N(d.active[id]||0)).join(' &nbsp; ');
$('#t-views').textContent=N(d.totals?.views);$('#t-vis').textContent=N(d.totals?.visitors);$('#t-vis-s').textContent=N(d.totals?.newv)+' new · '+N(d.totals?.sessions)+' visits';$('#t-dur').textContent=d.totals?.dur!=null?dur(d.totals.dur):'n/a';
const open=new Set([...document.querySelectorAll('#t-feed .jr:not([hidden])')].map(x=>x.closest('li').dataset.sid));
$('#t-feed').innerHTML=d.feed.length?d.feed.map(row).join(''):'<li class="empty"><b>Waiting for the first reader.</b> Visits appear here within seconds.</li>';
open.forEach(s=>{const li=document.querySelector('#t-feed li[data-sid="'+CSS.escape(s)+'"]');if(li)journey(li)});
$('#t-src').innerHTML=bars(d.src,r=>L[r.k]||r.k);$('#t-site').innerHTML=bars(d.bySite,r=>sn(r.k));$('#t-refs').innerHTML=bars(d.refs);
$('#t-kw').innerHTML=bars(d.kws);$('#t-utm').innerHTML=bars(d.utm);$('#t-camp').innerHTML=bars(d.camp);
$('#t-land').innerHTML=plist(d.land);$('#t-pages').innerHTML=plist(d.pages);$('#t-geo').innerHTML=bars(d.geo,r=>(FL(r.k.split(', ').pop())+' '+r.k).trim());
$('#t-dev').innerHTML=bars(d.dev);$('#t-br').innerHTML=bars(d.br);$('#t-os').innerHTML=bars(d.os);
$('#t-gn').innerHTML=d.gn.length?'<div class="tscroll"><table class="tbl"><thead><tr><th>Search</th><th>Blog</th><th>Position</th><th>Our story</th></tr></thead><tbody>'+d.gn.map(g=>'<tr><td>'+E(g.query)+'</td><td>'+dot(g.site)+E(sn(g.site))+'</td><td><span class="rank'+(g.position<=3?' top':'')+'">#'+g.position+'</span></td><td class="small">'+E(g.title)+'</td></tr>').join('')+'</tbody></table></div>':'<p class="empty"><b>No Google News rankings yet.</b></p>';
$('#t-upd').textContent='Updated '+new Date().toLocaleTimeString();$('#t-upd').classList.remove('bad')}catch(e){$('#t-upd').textContent='Connection lost, retrying';$('#t-upd').classList.add('bad')}}
async function journey(li){const jr=li.querySelector('.jr');jr.hidden=false;jr.innerHTML='<span class="small muted">Loading the path through the site</span>';try{const d=await (await fetch('/admin/traffic.json?sid='+encodeURIComponent(li.dataset.sid),{cache:'no-store'})).json();jr.innerHTML='<ol>'+d.journey.map(j=>'<li><span class="small muted">'+new Date(j.at).toLocaleTimeString()+'</span> '+E(j.title)+(j.dur!=null?' <span class="small muted">· '+dur(j.dur)+'</span>':'')+'</li>').join('')+'</ol>'}catch(e){jr.textContent='Could not load this visit.'}}
document.addEventListener('click',e=>{const b=e.target.closest('.jb');if(!b)return;const li=b.closest('li[data-sid]'),jr=li.querySelector('.jr');if(!jr.hidden){jr.hidden=true;return}journey(li)});
setInterval(()=>document.querySelectorAll('#t-feed .when').forEach(x=>x.textContent=ago(x.dataset.t)),1000);
load();setInterval(load,5000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)load()})})()`;
// World map for /admin/traffic: countries shaded by readers in the range, pulsing dots for readers active now (like GA4 Realtime).
const MAP_JS = String.raw`(()=>{const box=document.getElementById('t-map'),leg=document.getElementById('t-map-l'),NS='http://www.w3.org/2000/svg',E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const SITES=JSON.parse(document.getElementById('tsites').textContent);
const W=960,H=470;let world=null,pending=null,seen=new Map(),svg,gC,gP,gL,proj,path,byName={};
const dn=new Intl.DisplayNames(['en'],{type:'region'});
const ALIAS={US:'United States of America',RU:'Russia',KR:'South Korea',KP:'North Korea',CZ:'Czechia',BA:'Bosnia and Herz.',DO:'Dominican Rep.',CD:'Dem. Rep. Congo',CG:'Congo',CF:'Central African Rep.',SS:'S. Sudan',CI:"Côte d'Ivoire",MK:'Macedonia',SZ:'eSwatini',TL:'Timor-Leste',PS:'Palestine',GQ:'Eq. Guinea',SB:'Solomon Is.',FK:'Falkland Is.',TW:'Taiwan',HK:'China',MO:'China',VN:'Vietnam',LA:'Laos',SY:'Syria',IR:'Iran',BO:'Bolivia',VE:'Venezuela',TZ:'Tanzania',MD:'Moldova',BN:'Brunei',MM:'Myanmar',CV:'Cape Verde'};
const feat=cc=>byName[ALIAS[cc]||'']||byName[(()=>{try{return dn.of(cc)}catch(e){return''}})()];
const el=(t,a)=>{const n=document.createElementNS(NS,t);for(const k in a)n.setAttribute(k,a[k]);return n};
async function init(){try{const r=await fetch('https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-110m.json');const topo=await r.json();world=topojson.feature(topo,topo.objects.countries);
world.features=world.features.filter(f=>f.properties.name!=='Antarctica');world.features.forEach(f=>byName[f.properties.name]=f);
proj=d3.geoEquirectangular().fitExtent([[4,4],[W-4,H-4]],world);path=d3.geoPath(proj);
svg=el('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':'World map of readers'});gC=el('g',{});gP=el('g',{});gL=el('g',{});svg.append(gC,gP,gL);
for(const f of world.features){const p=el('path',{d:path(f),class:'land'});p.__f=f;const t=el('title',{});t.textContent=f.properties.name;p.append(t);gC.append(p)}
box.innerHTML='';box.append(svg);const tip=document.createElement('div');tip.className='tmap-tip';tip.hidden=true;box.append(tip);
svg.addEventListener('mousemove',e=>{const c=e.target.closest('[data-tip]');if(!c){tip.hidden=true;return}const b=box.getBoundingClientRect();tip.innerHTML=c.dataset.tip;tip.hidden=false;tip.style.left=(e.clientX-b.left+12)+'px';tip.style.top=(e.clientY-b.top+12)+'px'});
svg.addEventListener('mouseleave',()=>tip.hidden=true);
if(pending)draw(pending)}catch(e){box.innerHTML='<p class="empty"><b>The map could not load.</b> The rest of this page still works.</p>'}}
function draw(d){if(!world){pending=d;return}const m=d.map||{pts:[],live:[],ctry:[]};
const cn={};for(const r of m.ctry)cn[r.k]=r.n;const max=Math.max(1,...Object.values(cn));
for(const p of gC.children){p.removeAttribute('style');p.classList.remove('hit');const t=p.firstChild;t.textContent=p.__f.properties.name}
for(const [cc,n] of Object.entries(cn)){const f=feat(cc);if(!f)continue;const p=[...gC.children].find(x=>x.__f===f);if(!p)continue;p.classList.add('hit');p.style.fillOpacity=(0.18+0.72*Math.sqrt(n/max)).toFixed(2);p.dataset.tip='<b>'+E(f.properties.name)+'</b><br>'+n.toLocaleString()+' views';p.firstChild.textContent=f.properties.name+': '+n+' views'}
gP.innerHTML='';const pm=Math.max(1,...m.pts.map(p=>p.n));
for(const p of m.pts){const xy=proj([p.lo,p.la]);if(!xy)continue;gP.append(el('circle',{cx:xy[0].toFixed(1),cy:xy[1].toFixed(1),r:(1.5+3.5*Math.sqrt(p.n/pm)).toFixed(1),class:'heat','data-tip':'<b>'+E(p.city||p.country)+'</b>, '+E(p.country)+'<br>'+p.n+' views'}))}
gL.innerHTML='';const now=new Map();let total=0;
for(const p of m.live){let xy=p.la!=null?proj([p.lo,p.la]):null;if(!xy){const f=feat(p.country);if(f)xy=path.centroid(f)}if(!xy||isNaN(xy[0]))continue;
const key=p.la+','+p.lo+','+p.country;now.set(key,p.last);total+=p.n;const fresh=seen.size&&seen.get(key)!==p.last;
const col=(SITES[p.site]||{}).accent||'#1a73e8',r=(4+3*Math.sqrt(p.n)).toFixed(1),g=el('g',{class:'live'+(fresh?' fresh':''),transform:'translate('+xy[0].toFixed(1)+' '+xy[1].toFixed(1)+')','data-tip':'<b>'+E(p.city||p.country)+'</b>, '+E(p.country)+'<br>'+p.n+' active now · '+E((SITES[p.site]||{}).name||'')});
g.style.setProperty('--c',col);g.append(el('circle',{r,class:'ring'}),el('circle',{r,class:'ring r2'}),el('circle',{r:(r*0.55).toFixed(1),class:'core'}));gL.append(g)}
seen=now;leg.innerHTML=total?'<span class="live-dot"></span>'+total+' active now in '+m.live.length+' place'+(m.live.length>1?'s':'')+' · '+Object.keys(cn).length+' countries '+'in this range':Object.keys(cn).length?'No one active in the last 5 minutes · '+Object.keys(cn).length+' countries in this range':'No readers yet in this range'}
window.tmap=draw;init()})()`;

async function adminRankings(req, env) {
  const u = new URL(req.url);
  const sites = await allSites(env), byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const site = byId[u.searchParams.get("site")] ? u.searchParams.get("site") : "", only = u.searchParams.get("only") === "1";
  const qs = (o) => { const p = new URLSearchParams({ ...(site ? { site } : {}), ...(only ? { only: "1" } : {}), ...o }); for (const [k, v] of [...p]) if (!v) p.delete(k); return `/admin/rankings${p.size ? `?${p}` : ""}`; };
  const sw = site ? " AND site=?" : "", sa = site ? [site] : [];
  const since = new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10);
  const [rows, best, ai, gw, ent] = await Promise.all([
    qa(env, `SELECT site, engine, query, position, title, url, post_id, at, rn FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY site, engine, query ORDER BY id DESC) rn FROM gn_ranks WHERE 1=1${sw}) WHERE rn<=2`, ...sa),
    qa(env, `SELECT site, engine, query, MIN(position) best FROM gn_ranks WHERE position IS NOT NULL${sw} GROUP BY site, engine, query`, ...sa),
    qa(env, `SELECT site, path, COALESCE(NULLIF(ref,''), NULLIF(utm_source,''), '') eng, COUNT(*) n, MAX(at) last FROM views WHERE src='ai' AND day>=?${sw} GROUP BY site, path, eng ORDER BY n DESC LIMIT 40`, since, ...sa),
    qa(env, `SELECT site, path, COUNT(*) n, MAX(at) last FROM views WHERE src='google' AND day>=?${sw} GROUP BY site, path ORDER BY n DESC LIMIT 25`, since, ...sa),
    qa(env, `SELECT site, path, src, COUNT(*) n FROM views WHERE src IN ('gnews','search') AND day>=?${sw} GROUP BY site, path, src`, since, ...sa),
  ]);
  const key = (r) => `${r.site}|${r.query}`, bestOf = Object.fromEntries(best.map((b) => [`${b.site}|${b.query}|${b.engine}`, b.best]));
  const kw = {};
  for (const r of rows) {
    const g = (kw[key(r)] ||= { site: r.site, query: r.query, e: {}, at: "" });
    const c = (g.e[r.engine] ||= {});
    if (r.rn === 1) { Object.assign(c, { pos: r.position, title: r.title, url: r.url, post_id: r.post_id, at: r.at, err: String(r.url || "").startsWith("error:") ? r.url.slice(6) : "" }); if (r.at > g.at) g.at = r.at; }
    else c.prev = r.position;
  }
  let list = Object.values(kw).filter((g) => !site || g.site === site);
  const ranked = (g) => Object.values(g.e).some((c) => c.pos != null);
  const bestPos = (g) => Math.min(...Object.values(g.e).map((c) => c.pos ?? 999));
  list.sort((a, b) => bestPos(a) - bestPos(b) || a.site.localeCompare(b.site) || a.query.localeCompare(b.query));
  const all = list; if (only) list = list.filter(ranked);
  const cnt = (e) => all.filter((g) => g.e[e]?.pos != null).length;
  const p1 = all.filter((g) => Object.values(g.e).some((c) => c.pos != null && c.pos <= 10)).length;
  const aiN = ai.reduce((a, r) => a + r.n, 0), gwN = gw.reduce((a, r) => a + r.n, 0);
  const pageOf = (p) => Math.ceil(p / 10);
  const cell = (g, e) => cell0(g, e).replace('<td class="rkc">', `<td class="rkc" data-k="${esc(`${g.site}|${g.query}|${e}`)}" data-p="${g.e[e]?.pos ?? (g.e[e] ? "x" : "")}">`);
  const cell0 = (g, e) => {
    const c = g.e[e];
    if (!c) return `<td class="rkc"><span class="rk wait" title="Not checked yet. New articles are checked first, then the oldest checks are refreshed every 30 minutes.">Queued</span></td>`;
    const b = bestOf[`${g.site}|${g.query}|${e}`];
    if (c.err) return `<td class="rkc"><span class="rk err" title="The last check failed (${esc(c.err)}). It is retried in the next rotation.">Error</span><span class="tr dn">${esc(c.err)}</span></td>`;
    if (c.pos == null) return `<td class="rkc"><span class="rk none" title="Not in ${esc(ENGINES[e][1])}${b ? `. Best in 30 days: #${b}` : ""}">Not ranking</span>${c.prev != null ? '<span class="tr dn">dropped</span>' : ""}</td>`;
    const d = c.prev == null ? "" : c.prev - c.pos;
    const tr = c.prev == null && c.prev !== undefined ? '<span class="tr up">new</span>' : d > 0 ? `<span class="tr up">▲${d}</span>` : d < 0 ? `<span class="tr dn">▼${-d}</span>` : "";
    return `<td class="rkc"><span class="rk ${c.pos <= 10 ? "p1" : c.pos <= 30 ? "p2" : "p3"}" title="${esc(c.title)}">#${c.pos}</span>${tr}<span class="pg">page ${pageOf(c.pos)}${b && b < c.pos ? ` · best #${b}` : ""}</span></td>`;
  };
  const article = (g) => {
    const c = ["gnews", "bingnews", "bingweb"].map((e) => g.e[e]).filter((c) => c && c.pos != null).sort((a, b) => a.pos - b.pos)[0];
    if (!c) return '<span class="muted small">None of our articles yet</span>';
    const href = c.url || (c.post_id ? "" : "");
    return `${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(c.title)}</a>` : esc(c.title)}${href ? `<span class="mono small muted rku">${esc(href.replace(/^https?:\/\//, ""))}</span>` : ""}`;
  };
  const tr = list.map((g) => `<tr><td><div class="rkq"><i class="dot" style="background:${esc(byId[g.site]?.accent || "#888")}"></i><div><b>${esc(g.query)}</b><span class="small muted">${esc(byId[g.site]?.name || g.site)}</span></div></div></td>${cell(g, "gnews")}${cell(g, "bingnews")}${cell(g, "bingweb")}<td class="rka">${article(g)}</td><td class="small muted nowrap">${g.at ? `<time data-t="${esc(g.at)}">${esc(ago(g.at))}</time>` : ""}</td></tr>`).join("");
  const siteChips = [["", "All blogs"], ...sites.filter((s) => s.base_url).map((s) => [s.id, s.name])].map(([id, l]) => `<a class="chip" href="${esc(qs({ site: id }))}"${id === site ? ' aria-current="page"' : ""}>${id ? `<i class="dot" style="background:${esc(byId[id].accent)}"></i>` : ""}${esc(l)}</a>`).join("");
  const onlyChip = `<a class="chip" href="${esc(qs({ only: only ? "" : "1" }))}"${only ? ' aria-current="page"' : ""}>Ranking only</a>`;
  const pathRow = (r, extra = "") => `<li><i class="bar" style="background:${esc(byId[r.site]?.accent || "#888")}"></i><div><a class="p" href="${esc((byId[r.site] ? new URL(pubBase(byId[r.site])).origin : "") + r.path)}" target="_blank" rel="noopener">${esc(r.path)}</a><span class="small muted">${esc(byId[r.site]?.name || r.site)}${extra} · last ${esc(ago(r.last))}</span></div><b>${fmtN(r.n)}</b></li>`;
  const aiByEng = {}; for (const r of ai) aiByEng[AI_NAME(r.eng)] = (aiByEng[AI_NAME(r.eng)] || 0) + r.n;
  const aiTiles = Object.entries(aiByEng).sort((a, b) => b[1] - a[1]).map(([n, v]) => `<span class="aiq"><b>${fmtN(v)}</b>${esc(n)}</span>`).join("");
  const gnN = ent.filter((r) => r.src === "gnews").reduce((a, r) => a + r.n, 0), seN = ent.filter((r) => r.src === "search").reduce((a, r) => a + r.n, 0);
  const live = `<section class="stats">${stat("Keywords tracked", fmtN(all.length), `${Object.keys(ENGINES).length} engines each`)}${stat("On page 1 somewhere", fmtN(p1), "position 1 to 10")}${stat("Google News", fmtN(cnt("gnews")), `keywords ranking · ${fmtN(gnN)} visits, 28d`)}${stat("Bing News", fmtN(cnt("bingnews")), "keywords ranking")}${stat("Bing web", fmtN(cnt("bingweb")), `keywords on page 1 · ${fmtN(seN)} visits from Bing, Yahoo, DuckDuckGo, 28d`)}${stat("AI search", fmtN(aiN), "visits from AI answers, 28d")}</section>
<section class="card"><div class="card-h"><h2>Keyword rankings by search engine</h2><span class="small muted">latest check · ▲▼ change since the previous check · hover a position for the ranking headline</span></div>
${tr ? `<div class="tscroll"><table class="tbl rktbl"><thead><tr><th>Keyword · blog</th><th>Google News</th><th>Bing News</th><th>Bing web</th><th>Ranking article</th><th>Checked</th></tr></thead><tbody>${tr}</tbody></table></div>` : `<p class="empty"><b>${only ? "No keyword is ranking yet." : "No checks yet."}</b>${only ? "New sites usually need a few days of published articles before they appear." : "The first checks run within 30 minutes of a site going live."}</p>`}</section>`;
  if (u.searchParams.get("partial") === "1") return live;
  return adminShell(env, "/admin/rankings", "Rankings", "Which keywords each blog ranks for, on which search engine, at what position and page, and which article is ranking. Checked automatically every 30 minutes in rotation.",
    `<div class="chips tchips">${siteChips}${onlyChip}</div>
<div class="rkbar"><span class="live-dot"></span><b>Live</b><span class="small muted">refreshes every 20 seconds · updated <span id="rkup">just now</span> · next automatic check in <span id="rknext" class="mono">--:--</span></span><button type="button" class="btn sm" id="rkchk">Check now</button></div>
<div id="rklive">${live}</div>
<div class="split"><section class="card"><div class="card-h"><h2>AI search</h2><span class="small muted">ChatGPT, Perplexity, Copilot, Gemini, Claude and others · last 28 days</span></div><div class="card-b">${aiTiles ? `<div class="aiqs">${aiTiles}</div>` : ""}${ai.length ? `<ul class="rows rkl">${ai.map((r) => pathRow(r, ` · ${esc(AI_NAME(r.eng))}`)).join("")}</ul>` : '<p class="empty"><b>No visits from AI answers yet.</b>When ChatGPT, Perplexity, Copilot or Gemini cites one of our articles and a reader clicks it, the article and the AI engine show up here.</p>'}</div></section>
<section class="card"><div class="card-h"><h2>Google Search</h2><span class="small muted">pages readers reached from google.com · last 28 days</span></div><div class="card-b">${gw.length ? `<ul class="rows rkl">${gw.map((r) => pathRow(r)).join("")}</ul>` : `<p class="empty"><b>No Google Search visits yet${gwN ? "" : ""}.</b>Pages appear here as soon as a reader arrives from a Google search.</p>`}</div></section></div>
<p class="note info"><b>How this is measured.</b> Google News, Bing News and Bing web positions come from each engine's public US results feed, checked from Cloudflare (no personalisation). Google News lists up to 100 stories, Bing News its top stories, and Bing web its first page (positions 1 to 10), so "Not ranking" on Bing web means "not on page 1". Google does not publish web-search positions to anyone outside Search Console, so the Google Search panel shows real visits instead; add each domain to Google Search Console to get exact positions and search terms. AI engines don't publish which sources they cite, so the AI search panel counts real readers who clicked through from an AI answer.</p><script>${RANK_JS}</script>`);
}

const RANK_JS = String.raw`(()=>{const L=document.getElementById('rklive');if(!L)return;let got=Date.now();
const ago=t=>{const s=Math.max(0,(Date.now()-new Date(t))/1000);return s<60?Math.round(s)+'s ago':s<3600?Math.round(s/60)+'m ago':s<86400?Math.round(s/3600)+'h ago':Math.round(s/86400)+'d ago'};
const $=i=>document.getElementById(i);
const tick=()=>{L.querySelectorAll('time[data-t]').forEach(t=>t.textContent=ago(t.dataset.t));$('rkup').textContent=ago(got);const ms=1800000-Date.now()%1800000;$('rknext').textContent=Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')};
const pos=()=>Object.fromEntries([...L.querySelectorAll('[data-k]')].map(e=>[e.dataset.k,e.dataset.p]));
const num=v=>/^\d+$/.test(v)?+v:999;
let busy=0;async function pull(){if(busy)return;busy=1;try{const u=new URL(location.href);u.searchParams.set('partial','1');const r=await fetch(u,{credentials:'same-origin',cache:'no-store'});if(r.ok){const old=pos();L.innerHTML=await r.text();got=Date.now();
L.querySelectorAll('[data-k]').forEach(e=>{const o=old[e.dataset.k];if(o!==undefined&&o!==e.dataset.p)e.classList.add(num(e.dataset.p)<num(o)?'rkfu':'rkfd')});tick()}}catch{}busy=0}
setInterval(tick,1000);setInterval(()=>{if(!document.hidden)pull()},20000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)pull()});
const b=$('rkchk');b.onclick=async()=>{b.disabled=true;b.textContent='Checking…';try{const r=await fetch('/admin/rankings/check',{method:'POST',credentials:'same-origin'});const j=await r.json();b.textContent=j.ok?'Checked '+j.n+' keywords':'Try again in '+j.wait+'s'}catch{b.textContent='Check failed'}await pull();setTimeout(()=>{b.disabled=false;b.textContent='Check now'},5000)};tick()})()`;

async function adminKeywords(req, env) {
  const u = new URL(req.url), sites = await allSites(env), byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const site = byId[u.searchParams.get("site")] ? u.searchParams.get("site") : "";
  const days = [7, 14, 30].includes(+u.searchParams.get("d")) ? +u.searchParams.get("d") : 30;
  const qs = (o) => { const p = new URLSearchParams({ ...(site ? { site } : {}), ...(days !== 30 ? { d: String(days) } : {}), ...o }); for (const [k, v] of [...p]) if (!v) p.delete(k); return `/admin/keywords${p.size ? `?${p}` : ""}`; };
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const [posts, ranks, best, views] = await Promise.all([
    qa(env, "SELECT id, site, slug, title, published_at, json_extract(data,'$.focus_keyword') fk, qc FROM posts WHERE status='published' AND published_at>? ORDER BY published_at DESC LIMIT 600", since),
    qa(env, "SELECT site, engine, query, position, at, url, post_id FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY site, engine, lower(query) ORDER BY id DESC) rn FROM gn_ranks WHERE url NOT LIKE 'error:%') WHERE rn=1"),
    qa(env, "SELECT site, lower(query) query, MIN(position) best FROM gn_ranks WHERE position IS NOT NULL GROUP BY site, lower(query)"),
    qa(env, "SELECT site, path, COUNT(*) n FROM views WHERE src IN ('google','search','gnews','ai') AND day>=? GROUP BY site, path", since.slice(0, 10)),
  ]);
  const all = rankKeywords({ sites, posts, ranks, best, views });
  const list = site ? all.filter((r) => r.site === site) : all;
  const tags = { push: ["warn", "Push"], hold: ["ok", "Hold"], fix: ["bad", "Fix"], build: ["", "Build"], wait: ["", "Wait"] };
  const why = (p) => `Position ${p.position}/35 · Site fit ${p.fit}/20 · Keyword quality ${p.quality}/15 · Freshness ${p.fresh}/15 · Search visits ${p.traffic}/10 · Articles on it ${p.cluster}/5`;
  const tr = list.map((r) => {
    const s = byId[r.site], base = pubBase(s), [tc, tl] = tags[r.action.tag];
    const pos = r.pos != null ? `<span class="rk ${r.pos <= 10 ? "p1" : r.pos <= 30 ? "p2" : "p3"}">#${r.pos}</span><span class="pg">${esc(ENGINES[r.engine]?.[1] || r.engine)}</span>`
      : r.checked ? `<span class="rk none">Not ranking</span>${r.best ? `<span class="pg">best #${r.best}</span>` : ""}` : '<span class="rk wait">Queued</span>';
    return `<tr><td class="n"><b class="mono">${r.rank}</b>${site ? "" : `<span class="pg small muted">#${r.siteRank} on blog</span>`}</td>
<td><div class="rkq"><i class="dot" style="background:${esc(s.accent)}"></i><div><b>${esc(r.keyword)}</b><span class="small muted">${esc(s.name)}</span></div></div></td>
<td class="n" title="${esc(why(r.parts))}"><b class="mono">${r.score}</b><span class="kwbar"><i style="width:${r.score}%"></i></span></td>
<td class="rkc">${pos}</td>
<td class="rka">${r.posts.slice(0, 2).map((p) => `<a href="${esc(`${base}/${p.slug}`)}" target="_blank" rel="noopener">${esc(p.title)}</a>`).join("<br>")}${r.posts.length > 2 ? `<span class="small muted"> +${r.posts.length - 2} more</span>` : ""}<span class="small muted rku">${r.ageH < 48 ? `${Math.round(r.ageH)}h` : `${Math.floor(r.ageH / 24)}d`} old · ${fmtN(r.visits)} search visit${r.visits === 1 ? "" : "s"}</span></td>
<td><span class="tag ${tc}">${tl}</span> <span class="small">${esc(r.action.text)}</span></td></tr>`;
  }).join("");
  const cnt = (t) => list.filter((r) => r.action.tag === t).length;
  const siteChips = [["", "All blogs"], ...sites.filter((s) => s.base_url).map((s) => [s.id, s.name])].map(([id, l]) => `<a class="chip" href="${esc(qs({ site: id }))}"${id === site ? ' aria-current="page"' : ""}>${id ? `<i class="dot" style="background:${esc(byId[id].accent)}"></i>` : ""}${esc(l)}</a>`).join("");
  const dayChips = [7, 14, 30].map((d) => `<a class="chip" href="${esc(qs({ d: d === 30 ? "" : String(d) }))}"${d === days ? ' aria-current="page"' : ""}>Last ${d} days</a>`).join("");
  return adminShell(env, "/admin/keywords", "Keyword priority", "Every target keyword from new articles, force-ranked 1 to N: the higher it sits, the sooner it is worth pushing to the top of search. Hover a score to see why.",
    `<div class="chips">${siteChips}</div><div class="chips">${dayChips}</div>
<section class="stats">${stat("Keywords", fmtN(list.length), `from ${fmtN(new Set(list.flatMap((r) => r.posts.map((p) => p.id))).size)} articles`)}${stat("Push now", fmtN(cnt("push")), "ranking 4 to 20")}${stat("Fix first", fmtN(cnt("fix")), "vague keyword or not in headline")}${stat("Holding top 3", fmtN(cnt("hold")), "defend these")}</section>
<section class="card"><div class="card-h"><h2>Force ranking</h2><span class="small muted">no ties · work top to bottom</span></div>
${tr ? `<div class="tscroll"><table class="tbl rktbl"><thead><tr><th class="n">#</th><th>Keyword · blog</th><th class="n">Score</th><th>Best position now</th><th>Articles</th><th>Next move</th></tr></thead><tbody>${tr}</tbody></table></div>` : `<p class="empty"><b>No keywords yet.</b>Published articles from the last ${days} days appear here with their target keyword.</p>`}</section>
<p class="note info"><b>How the score works (0 to 100).</b> Position: up to 35, highest at #4 to #10 because those are the cheapest to move into the top 3; #1 to #3 only need holding. Site fit: up to 20 when the keyword contains one of the blog's tracked phrases. Keyword quality: up to 15 for a specific 2 to 4 word phrase. Freshness: up to 15, fading over 7 days, because news ranks while it's new. Search visits in the period: up to 10. More than one article on the same keyword: up to 5. A vague keyword ("hurt", "market here") keeps only 30% of its score until it is replaced. Positions come from the same checks as the Rankings page.</p>`);
}

async function adminTraffic(req, env) {
  const u = new URL(req.url);
  const sites = await allSites(env);
  const site = u.searchParams.get("site") || "", range = RANGES[u.searchParams.get("range")] ? u.searchParams.get("range") : "today";
  const qs = (o) => { const p = new URLSearchParams({ ...(site ? { site } : {}), range, ...o }); for (const [k, v] of [...p]) if (!v) p.delete(k); return `/admin/traffic?${p}`; };
  const siteChips = [["", "All blogs"], ...sites.map((s) => [s.id, s.name])].map(([id, l]) => `<a class="chip" href="${esc(qs({ site: id }))}"${id === site ? ' aria-current="page"' : ""}>${l === "All blogs" ? "" : `<i class="dot" style="background:${esc(sites.find((s) => s.id === id)?.accent || "#888")}"></i>`}${esc(l)}</a>`).join("");
  const rangeChips = Object.entries(RANGES).map(([k, [l]]) => `<a class="chip" href="${esc(qs({ range: k }))}"${k === range ? ' aria-current="page"' : ""}>${l}</a>`).join("");
  const siteMap = Object.fromEntries(sites.map((s) => [s.id, { name: s.name, accent: s.accent, origin: new URL(pubBase(s)).origin }]));
  const card = (id, h, sub = "") => `<section class="card"><div class="card-h"><h2>${h}</h2>${sub ? `<span class="small muted">${sub}</span>` : ""}</div><div class="card-b" id="${id}"><p class="empty"><b>Loading</b></p></div></section>`;
  const rl = RANGES[range][0].toLowerCase();
  return adminShell(env, "/admin/traffic", "Live traffic", "Every reader across all blogs, as they arrive: where they came from, what brought them, what they read. Updates every 5 seconds.",
    `<div class="chips tchips">${siteChips}</div><div class="chips tchips">${rangeChips}<span class="small muted" id="t-upd" aria-live="polite"></span></div>
<section class="stats">${stat('<span class="live-dot"></span>Active now', '<span id="t-act">0</span>', '<span id="t-act-s"></span>')}${stat(`Views, ${rl}`, '<span id="t-views">0</span>', "bots excluded")}${stat(`Visitors, ${rl}`, '<span id="t-vis">0</span>', '<span id="t-vis-s"></span>')}${stat("Average read time", '<span id="t-dur">n/a</span>', "per page view")}</section>
<section class="card tmapc"><div class="card-h"><h2><span class="live-dot"></span>Where readers are right now</h2><span class="small muted">blinking dots: active in the last 5 minutes · shading: readers ${rl} by country</span></div><div class="tmap" id="t-map"><p class="empty"><b>Loading the map</b></p></div><div class="tmap-l small muted" id="t-map-l"></div></section>
<section class="card"><div class="card-h"><h2>Live visitor feed</h2><span class="small muted">newest first, last 60 page views</span></div><ul class="feed tfeed" id="t-feed"><li class="empty"><b>Loading</b></li></ul></section>
<div class="tgrid">${card("t-src", "Traffic sources", rl)}${card("t-site", "Which blog", rl)}${card("t-refs", "Referring sites", rl)}</div>
<div class="tgrid">${card("t-kw", "Search keywords", "Bing, Yahoo, DuckDuckGo and campaign terms")}${card("t-utm", "Campaign source / medium", "from utm tags")}${card("t-camp", "Campaigns", "utm_campaign")}</div>
<div class="split">${card("t-land", "Landing pages", "the first page from outside")}${card("t-pages", "All pages viewed", rl)}</div>
<div class="tgrid">${card("t-geo", "Cities and countries", rl)}${card("t-dev", "Devices", rl)}${card("t-os", "Operating systems", rl)}</div>
<div class="split">${card("t-gn", "Google News searches we rank for", "these are the searches that bring Google News readers")}${card("t-br", "Browsers and apps", rl)}</div>
<p class="note info">Google hides the exact search words from every website. For Google readers this page shows the Google News searches the story ranks for as "Likely search". Exact Google search terms need Google Search Console, which you can connect once each domain is verified.</p>
<script type="application/json" id="tsites">${JSON.stringify(siteMap).replace(/</g, "\\u003c")}</script><script type="application/json" id="tlabels">${JSON.stringify(SRC_LABEL)}</script><script>${TRAFFIC_JS}</script><script src="https://cdn.jsdelivr.net/npm/d3-array@3.2.4/dist/d3-array.min.js"></script><script src="https://cdn.jsdelivr.net/npm/d3-geo@3.1.1/dist/d3-geo.min.js"></script><script src="https://cdn.jsdelivr.net/npm/topojson-client@3.1.0/dist/topojson-client.min.js"></script><script>${MAP_JS}</script>`);
}

async function adminPreview(req, env, id) {
  const post = await env.DB.prepare("SELECT * FROM posts WHERE id=?").bind(id).first();
  if (!post) return null;
  const s = await getSite(env, post.site);
  const qc = parse(post.qc, {});
  const dist = await qa(env, "SELECT at,channel,status,detail FROM distribution WHERE post_id=? ORDER BY id", id);
  const g = qc.gates || [];
  const actions = post.status === "pending_review"
    ? `<form class="il" method="post" action="/admin/p/${post.id}/approve"><button class="b pri">Approve and publish</button></form><form class="il" method="post" action="/admin/p/${post.id}/reject"><button class="b dng">Reject</button></form>`
    : post.status === "published" ? `<a class="b sec" href="${esc(pubBase(s))}/${esc(post.slug)}" target="_blank" rel="noopener">${IC.ext}Live page</a><form class="il" method="post" action="/admin/p/${post.id}/unpublish"><button class="b dng">Unpublish</button></form>` : "";
  const banner = `<div class="pv"><div class="pv-in"><a class="bk" href="/admin/queue?status=${esc(post.status)}">← Queue</a><span class="sep"></span><b>${esc(s.name)}</b><span class="tag ${post.status === "published" ? "ok" : post.status === "pending_review" ? "warn" : "bad"}">${esc(post.status.replace("_", " "))}</span><span class="gates">${g.map((x) => `<i class="${gateCls(x)}"></i>`).join("")}</span><span class="small">QC ${g.filter((x) => x.pass).length}/${g.length} · topic score ${esc(qc.score ?? "–")}</span><span class="grow"></span>${actions}</div></div>
<details class="pv-qc"><summary>QC report and distribution <span class="small">(gate 7 is visual: check the image yourself)</span></summary>${qcTable(qc)}<h3>Distribution</h3>${distTable(dist)}</details>`;
  const html = renderArticle(req, s, { ...post, published_at: post.published_at || post.created_at }, [], { banner, noindex: true });
  return new Response(html.replace("<style>", `<link rel="stylesheet" href="${FONTS}"><style>${ADMIN_CSS}`), { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" } });
}

const SITE_FIELDS = ["name", "domain", "accent", "accent_d", "ppd", "country", "lang", "hl", "gl", "range_hours", "feeds", "gnews", "keywords", "section", "beat", "cta_text", "cta_url", "cta_h", "cta_p", "enabled", "base_url", "editor", "corrections", "from_email", "postal_address"];
const FIELD_GROUPS = [
  ["Identity", [["name", "Brand name"], ["domain", "Root domain"], ["section", "Nav label"], ["beat", "Beat (one phrase)", "w2"], ["accent", "Accent, light"], ["accent_d", "Accent, dark"], ["editor", "Named editor"], ["corrections", "Corrections email/URL"]]],
  ["Publishing", [["enabled", "Enabled (1/0)"], ["ppd", "Posts per day"], ["range_hours", "Max source age (h)"], ["base_url", "Public base URL", "w2"], ["country", "Country"], ["lang", "Language"], ["hl", "Google hl"], ["gl", "Google gl"]]],
  ["Sources (JSON arrays)", [["feeds", "RSS feeds", "w4 ta"], ["gnews", "Google News queries", "w4 ta"], ["keywords", "Relevance keywords", "w4 ta"]]],
  ["Call to action", [["cta_text", "Button text"], ["cta_url", "Button URL"], ["cta_h", "Headline", "w2"], ["cta_p", "One honest sentence", "w4"]]],
  ["Email sender", [["from_email", "From address (verified domain)", "w2"], ["postal_address", "Postal address (CAN-SPAM)", "w2"]]],
];
async function adminSites(env, msg = "") {
  const sites = await allSites(env);
  const forms = sites.map((s, i) => `<details class="card site-card"${i === 0 && !msg ? "" : ""}><summary><span class="swatch" style="background:${esc(s.accent)}"></span><span class="sc-n"><b>${esc(s.name)}</b><span class="mono small muted">${esc(s.id)}</span></span><span class="tag ${s.enabled ? "ok" : "bad"}">${s.enabled ? "Enabled" : "Off"}</span><a class="sc-u small" href="${esc(pubBase(s))}/" target="_blank" rel="noopener">${esc(pubBase(s).replace(/^https?:\/\//, ""))}</a>${s.base_url ? "" : '<span class="tag warn">Preview, not on its domain</span>'}<span class="chev">›</span></summary>
<form method="post" action="/admin/sites/${esc(s.id)}" class="card-b">${FIELD_GROUPS.map(([leg, fs]) => `<fieldset class="fs"><legend>${leg}</legend><div class="grid">${fs.map(([f, l, c = ""]) => `<label class="${c.replace("ta", "").trim()}">${l}${c.includes("ta") ? `<textarea name="${f}" rows="3" spellcheck="false">${esc(s[f])}</textarea>` : `<input name="${f}" value="${esc(s[f])}"${f.startsWith("accent") ? ' class="colr"' : ""}>`}</label>`).join("")}</div></fieldset>`).join("")}
<p class="help">Approval before publishing is locked on for every site.</p><div class="save"><button class="b pri">Save ${esc(s.name)}</button></div></form></details>`).join("");
  return adminShell(env, "/admin/sites", "Site settings", "Every attribute of every newsroom. Leave base_url empty until the site is mounted on its real domain.",
    `${msg ? `<p class="note ok">${esc(msg)}</p>` : ""}<div class="stack">${forms}</div>`);
}

async function adminSubscribers(req, env) {
  const site = new URL(req.url).searchParams.get("site") || "";
  const sites = await allSites(env);
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const agg = Object.fromEntries((await qa(env, "SELECT site, SUM(COALESCE(status,'active')='active') a, SUM(status='unsubscribed') u, SUM(status='pending') p, SUM(created_at>? AND COALESCE(status,'active')='active') w, MAX(created_at) last FROM subscribers GROUP BY site", dayISO(6))).map((r) => [r.site, r]));
  const rows = await qa(env, `SELECT x.rowid id, x.site, x.email, x.created_at, COALESCE(x.status,'active') status, x.source, x.topic, p.title post_title FROM subscribers x LEFT JOIN posts p ON p.id=x.source_post${site ? " WHERE x.site=?" : ""} ORDER BY x.created_at DESC LIMIT 300`, ...(site ? [site] : []));
  const top = await qa(env, `SELECT x.site, COALESCE(x.source,'unknown') source, p.title post_title, COUNT(*) n FROM subscribers x LEFT JOIN posts p ON p.id=x.source_post WHERE COALESCE(x.status,'active')='active'${site ? " AND x.site=?" : ""} GROUP BY x.site, x.source, x.source_post ORDER BY n DESC LIMIT 10`, ...(site ? [site] : []));
  const tiles = sites.map((s) => { const a = agg[s.id] || {}; return `<a class="stat" href="/admin/subscribers?site=${esc(s.id)}"${site === s.id ? ' aria-current="page"' : ""}><span class="k"><i class="dot" style="background:${esc(s.accent)}"></i>${esc(s.name)}</span><span class="v">${fmtN(a.a)}</span><span class="s">+${fmtN(a.w)} this week${a.p ? ` · ${fmtN(a.p)} awaiting confirmation` : ""}${a.u ? ` · ${fmtN(a.u)} unsubscribed` : ""}</span></a>`; }).join("");
  const tr = rows.map((r) => `<tr><td>${esc(r.email)}</td><td><i class="dot" style="background:${esc(byId[r.site]?.accent || "#888")}"></i> ${esc(byId[r.site]?.name || r.site)}</td><td><span class="tag ${r.status === "active" ? "ok" : r.status === "pending" ? "" : "bad"}">${esc(r.status)}</span></td><td class="small">${esc(r.source || "")}</td><td class="small">${esc(r.post_title || "")}</td><td class="small">${esc(r.topic || "")}</td><td class="small">${esc(fmtET(r.created_at))}</td></tr>`).join("");
  const topTr = top.map((r) => `<tr><td>${esc(byId[r.site]?.name || r.site)}</td><td class="small">${esc(r.source)}</td><td class="small">${esc(r.post_title || "")}</td><td>${fmtN(r.n)}</td></tr>`).join("");
  return adminShell(env, "/admin/subscribers", "Subscribers", "Every newsletter signup from every site, stored in one database.",
    `<section class="stats">${tiles}</section><section class="card"><div class="card-h"><h2>${site ? esc(byId[site]?.name || site) : "All sites"}</h2><div class="acts">${site ? '<a class="b sec sm" href="/admin/subscribers">All sites</a>' : ""}<a class="b sec sm" href="/admin/subscribers.csv${site ? `?site=${esc(site)}` : ""}">Export CSV</a></div></div>
${tr ? `<div class="tscroll"><table class="tbl"><thead><tr><th>Email</th><th>Site</th><th>Status</th><th>Form</th><th>Article</th><th>Topic</th><th>Joined</th></tr></thead><tbody>${tr}</tbody></table></div>` : '<p class="empty"><b>No subscribers yet.</b>Signups from every site\'s newsletter box land here.</p>'}</section>${topTr ? `<section class="card"><div class="card-h"><h2>Top signup sources</h2></div><div class="tscroll"><table class="tbl"><thead><tr><th>Site</th><th>Form</th><th>Article</th><th>Confirmed</th></tr></thead><tbody>${topTr}</tbody></table></div></section>` : ""}`);
}

async function subscribersCsv(req, env) {
  const site = new URL(req.url).searchParams.get("site") || "";
  const rows = await qa(env, `SELECT x.site, x.email, x.created_at, COALESCE(x.status,'active') status, x.source, p.title post_title, x.topic, x.confirmed_at FROM subscribers x LEFT JOIN posts p ON p.id=x.source_post${site ? " WHERE x.site=?" : ""} ORDER BY x.site, x.created_at`, ...(site ? [site] : []));
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return new Response(["site,email,created_at,status,source,article,topic,confirmed_at", ...rows.map((r) => [r.site, r.email, r.created_at, r.status, r.source, r.post_title, r.topic, r.confirmed_at].map(cell).join(","))].join("\n"), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="subscribers${site ? "-" + site : ""}.csv"` } });
}

// Inquiries carry a status: new (inbox), handled, spam. The column is added lazily so old databases keep working.
async function inqReady(env) {
  try { await env.DB.prepare("ALTER TABLE inquiries ADD COLUMN status TEXT DEFAULT 'new'").run(); } catch { /* already there */ }
}
// Junk signals for a contribute/advertise form post: every field the same, a URL as the name, or a "link" that isn't one.
function inqLooksSpam({ name = "", company = "", link = "", message = "" }) {
  const n = String(name).trim().toLowerCase(), msg = String(message).trim().toLowerCase();
  if (n && msg && n === msg) return true;
  if (/https?:\/\/|www\./i.test(name)) return true;
  if (link && !/^https?:\/\//i.test(String(link).trim())) return true;
  if (company && String(company).trim().toLowerCase() === msg) return true;
  return false;
}
const INQ_TABS = [["new", "Inbox"], ["handled", "Handled"], ["spam", "Spam"]];
async function adminInquiries(env, status = "new") {
  if (!INQ_TABS.some(([t]) => t === status)) status = "new";
  await inqReady(env);
  const sites = Object.fromEntries((await allSites(env)).map((s) => [s.id, s]));
  const counts = Object.fromEntries((await qa(env, "SELECT COALESCE(status,'new') st, COUNT(*) n FROM inquiries GROUP BY st")).map((r) => [r.st, r.n]));
  const rows = await qa(env, "SELECT * FROM inquiries WHERE COALESCE(status,'new')=? ORDER BY created_at DESC LIMIT 200", status);
  const chips = INQ_TABS.map(([t, l]) => `<a class="chip" href="/admin/inquiries?status=${t}"${t === status ? ' aria-current="page"' : ""}>${l} <span>${counts[t] || 0}</span></a>`).join("");
  const list = rows.map((r) => `<li class="row"><i class="bar" style="background:${esc(sites[r.site]?.accent || "#888")}"></i><div><div class="meta"><b>${esc(sites[r.site]?.name || r.site)}</b> · <span class="tag ${r.kind === "ad" ? "warn" : "ok"}">${r.kind === "ad" ? "Advertising" : "Article submission"}</span> · ${esc(fmtET(r.created_at))}</div>
<a class="t" href="/admin/inquiries/${r.id}">${esc(r.name || "(no name)")}${r.company ? ` · ${esc(r.company)}` : ""}</a><p class="d">${esc(r.message)}</p></div><div class="acts"><a class="b sec sm" href="/admin/inquiries/${r.id}">Open</a></div></li>`).join("");
  const empty = status === "new" ? "<b>Inbox is clear.</b> New article submissions and ad requests land here." : "<b>Nothing here.</b>";
  return adminShell(env, "/admin/inquiries", "Inquiries", "Article submissions and advertising requests from every site's Write or advertise page. Obvious bot posts go straight to Spam.",
    `<nav class="chips">${chips}</nav><section class="card">${list ? `<ul class="rows">${list}</ul>` : `<p class="empty">${empty}</p>`}</section>`);
}
async function adminInquiry(env, id) {
  await inqReady(env);
  const r = await q1(env, "SELECT * FROM inquiries WHERE id=?", id);
  if (!r) return null;
  const site = (await allSites(env)).find((s) => s.id === r.site);
  const st = r.status || "new";
  const kind = r.kind === "ad" ? "Advertising request" : "Article submission";
  const linkOk = /^https?:\/\//i.test(r.link || "");
  const field = (k, v) => `<tr><th style="text-align:left;padding:8px 16px 8px 0;color:var(--mut);font-weight:500;vertical-align:top;white-space:nowrap">${k}</th><td style="padding:8px 0;word-break:break-word">${v}</td></tr>`;
  const subj = encodeURIComponent(`Re: your ${r.kind === "ad" ? "advertising enquiry" : "article submission"} to ${site?.name || r.site}`);
  const act = (to, label, cls) => `<form class="il" method="post" action="/admin/inquiries/${r.id}/${to}"><button class="${cls}">${label}</button></form>`;
  const acts = [
    st !== "handled" ? act("handled", "Mark handled", "b pri sm") : "",
    st !== "spam" ? act("spam", "Spam", "b dng sm") : "",
    st !== "new" ? act("new", "Move to inbox", "b sec sm") : "",
    `<a class="b sec sm" href="/admin/inquiries?status=${st}">Back</a>`,
  ].join(" ");
  const flag = st === "spam" ? '<p class="small" style="color:var(--bad);margin:0 0 12px">Marked as spam. Do not reply or open the link.</p>' : "";
  return adminShell(env, "/admin/inquiries", `${kind} #${r.id}`, `${esc(site?.name || r.site)} · ${esc(fmtET(r.created_at))} · ${st === "new" ? "Inbox" : st === "handled" ? "Handled" : "Spam"}`,
    `<section class="card">${flag}<table style="border-collapse:collapse;width:100%">
${field("From", esc(r.name || "—"))}
${field("Email", r.email ? (st === "spam" ? `<span class="mono">${esc(r.email)}</span>` : `<a class="mono" href="mailto:${esc(r.email)}?subject=${subj}">${esc(r.email)}</a>`) : "—")}
${field("Company", esc(r.company || "—"))}
${field(r.kind === "ad" ? "Website" : "Draft link", r.link ? (linkOk && st !== "spam" ? `<a href="${esc(r.link)}" target="_blank" rel="noopener nofollow noreferrer">${esc(r.link)}</a>` : `<span class="mono">${esc(r.link)}</span>`) : "—")}
${field("Site", esc(site?.name || r.site))}
</table>
<h3 style="margin:18px 0 8px;font-size:14px">Message</h3><div style="white-space:pre-wrap;line-height:1.55;background:var(--soft);border-radius:8px;padding:14px">${esc(r.message || "")}</div>
<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">${acts}</div></section>`);
}

// ---------- traffic + Google News ----------
const BOT_RE = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|fetch/i;
const AI_RE = /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com|perplexity\.ai|copilot\.microsoft\.com|gemini\.google\.com|bard\.google\.com|claude\.ai|you\.com|phind\.com|meta\.ai|grok\.com|deepseek\.com|kagi\.com)$/;
const AI_NAME = (h) => { h = String(h || "").toLowerCase(); return /chatgpt|openai/.test(h) ? "ChatGPT" : /perplexity/.test(h) ? "Perplexity" : /copilot/.test(h) ? "Microsoft Copilot" : /gemini|bard/.test(h) ? "Google Gemini" : /claude/.test(h) ? "Claude" : /you\.com/.test(h) ? "You.com" : /phind/.test(h) ? "Phind" : /meta\.ai/.test(h) ? "Meta AI" : /grok/.test(h) ? "Grok" : /deepseek/.test(h) ? "DeepSeek" : /kagi/.test(h) ? "Kagi" : h || "Other AI"; };
function srcOf(ref, host) {
  let h = "";
  try { h = new URL(ref).host; } catch { return "direct"; }
  if (h === host) return "internal";
  if (AI_RE.test(h)) return "ai";
  if (/news\.google\./.test(h)) return "gnews";
  if (/(^|\.)google\./.test(h)) return "google";
  if (/bing\.|duckduckgo\.|yahoo\.|ecosia\.|brave\.|search\./.test(h)) return "search";
  if (/facebook\.|fb\.|t\.co$|twitter\.|x\.com$|linkedin\.|lnkd\.|reddit\.|instagram\.|threads\.|youtube\./.test(h)) return "social";
  if (/googlequicksearchbox/.test(h)) return "google";
  if (/mail\.|outlook\.|com\.google\.android\.gm/.test(h)) return "direct";
  return "other";
}
function uaInfo(ua) {
  const device = /iPad|Tablet|PlayBook|Silk/i.test(ua) ? "tablet" : /Mobi|Android|iPhone|iPod/i.test(ua) ? "mobile" : "desktop";
  const browser = /FBAN|FBAV|FB_IAB/.test(ua) ? "Facebook app" : /Instagram/.test(ua) ? "Instagram app" : /LinkedInApp/.test(ua) ? "LinkedIn app" : /GSA\//.test(ua) ? "Google app" : /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Other";
  const os = /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "Other";
  return { device, browser, os };
}
// Search keyword when the referrer still carries it (Bing, Yahoo, DuckDuckGo, Yandex, Baidu); Google strips it.
function kwOf(ref) {
  try { const u = new URL(ref); for (const k of ["q", "p", "query", "text", "wd", "k"]) { const v = u.searchParams.get(k); if (v) return v.trim().slice(0, 120); } } catch {}
  return "";
}
const clip = (v, n) => String(v ?? "").slice(0, n);
async function recordHit(req, env) {
  const ua = req.headers.get("user-agent") || "";
  if (BOT_RE.test(ua)) return new Response(null, { status: 204 });
  const b = parse(await req.text(), {});
  const s = b.s && (await getSite(env, String(b.s).slice(0, 8)));
  if (!s) return new Response(null, { status: 204 });
  const path = clip(b.p || "/", 300);
  if (b.e) {
    const d = Math.max(0, Math.min(3600, Math.round(Number(b.d) || 0)));
    if (b.sid) await env.DB.prepare("UPDATE views SET dur=? WHERE id=(SELECT id FROM views WHERE sid=? AND site=? AND path=? ORDER BY id DESC LIMIT 1)").bind(d, clip(b.sid, 24), s.id, path).run();
    return new Response(null, { status: 204 });
  }
  const at = now();
  const host = s.base_url ? new URL(s.base_url).host : new URL(WORKER_ORIGIN).host;
  let refHost = ""; try { refHost = new URL(b.r).host; } catch {}
  const u = b.u || {}, cf = req.cf || {}, ui = uaInfo(ua);
  const src = AI_RE.test(String(u.s || "").toLowerCase()) && !/^(gnews|google|search|social)$/.test(srcOf(b.r, host)) ? "ai" : srcOf(b.r, host);
  await env.DB.prepare("INSERT INTO views (site, day, at, path, src, ref, country, city, region, tz, org, device, browser, os, kw, ref_url, utm_source, utm_medium, utm_campaign, sid, vid, newv, lang, screen, lat, lon) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(s.id, at.slice(0, 10), at, path, src, refHost.slice(0, 120), cf.country || "", clip(cf.city, 60), clip(cf.region, 60), clip(cf.timezone, 40), clip(cf.asOrganization, 80),
      ui.device, ui.browser, ui.os, src === "internal" ? "" : clip(kwOf(b.r) || u.t, 120), src === "internal" ? "" : clip(b.r, 300),
      clip(u.s, 60), clip(u.m, 60), clip(u.c, 80), clip(b.sid, 24), clip(b.vid, 24), b.nv ? 1 : 0, clip(b.l, 16), Number(b.w) || 0, coord(cf.latitude, 90), coord(cf.longitude, 180)).run();
  return new Response(null, { status: 204 });
}
const BEACON_JS = "(()=>{const U=__U__,S=__S__,g=(t,k)=>{try{let v=t.getItem(k);if(!v){v=Math.random().toString(36).slice(2,12);t.setItem(k,v);return[v,1]}return[v,0]}catch(e){return['',0]}};const[sid]=g(sessionStorage,'ab_s'),[vid,nv]=g(localStorage,'ab_v'),q=new URLSearchParams(location.search),t0=Date.now(),p=location.pathname;let done=0;const b=o=>{try{navigator.sendBeacon(U,JSON.stringify(o))}catch(e){}};b({s:S,p,r:document.referrer,sid,vid,nv,l:navigator.language,w:screen.width,u:{s:q.get('utm_source'),m:q.get('utm_medium'),c:q.get('utm_campaign'),t:q.get('utm_term')}});const end=()=>{if(done)return;done=1;b({s:S,e:1,p,sid,d:(Date.now()-t0)/1000})};addEventListener('pagehide',end);document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')end()})})()";
const BEACON = (s) => `<script>${BEACON_JS.replace("__U__", JSON.stringify(pubBase(s) + "/hit")).replace("__S__", JSON.stringify(s.id))}</script>`;

const ENGINES = { gnews: ["Google News", "top 100"], bingnews: ["Bing News", "top stories"], bingweb: ["Bing", "page 1"] };
const RANK_PER_RUN = 28; // free plan allows ~50 fetches per cron run
const unEnt = (t) => String(t).replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
const xtag = (x, t) => unEnt((x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1] || "");
const realUrl = (l) => { try { const u = new URL(unEnt(l)); return u.searchParams.get("url") || u.href; } catch { return ""; } };
const rankUrl = (e, q) => {
  const k = encodeURIComponent(q);
  return e === "gnews" ? `https://news.google.com/rss/search?q=${k}&hl=en-US&gl=US&ceid=US:en`
    : e === "bingnews" ? `https://www.bing.com/news/search?q=${k}&format=rss&cc=US&setlang=en-US`
    : `https://www.bing.com/search?q=${k}&format=rss&cc=US&setlang=en-US`;
};

const rankNorm = (t) => String(t).toLowerCase().replace(/&[a-z#0-9]+;/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
// Google News blocks Cloudflare IPs (HTTP 503), so its checks run from the GitHub Actions writer
// via /api/rank-jobs + /api/ranks; the Worker cron only checks the Bing engines itself.
const CRON_ENGINES = ["bingnews", "bingweb"];

async function rankJobs(env, engines, limit = RANK_PER_RUN) {
  const ctx = {}, lists = [];
  for (const s of await allSites(env)) {
    if (!s.enabled || !s.base_url) continue; // unmounted sites are noindex, nothing to rank
    const bu = new URL(pubBase(s));
    const posts = await qa(env, "SELECT id,slug,title,qc,published_at FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 120", s.id);
    ctx[s.id] = { s, host: bu.host.replace(/^www\./, ""), prefix: (bu.host.replace(/^www\./, "") + bu.pathname).replace(/\/$/, ""),
      byTitle: Object.fromEntries(posts.map((p) => [rankNorm(p.title), p])), bySlug: Object.fromEntries(posts.map((p) => [p.slug, p])) };
    // the site's tracked keywords first, then each article's own search keyword (gate 10 records it in qc), newest first
    const qs = [...parse(s.gnews, []).slice(0, 4), ...parse(s.keywords, []).slice(0, 12)];
    for (const p of posts.slice(0, 40)) {
      const k = (String(p.qc || "").match(/keyword \\?"([^"\\]+)\\?"/) || [])[1];
      qs.push(k && k !== "none" ? k : String(p.title).split(/\s+/).slice(0, 6).join(" "));
    }
    const list = [...new Set(qs.map((q) => String(q).trim().toLowerCase()).filter(Boolean))];
    lists.push(list.flatMap((q) => engines.map((e) => [s.id, q, e])));
  }
  // round-robin across sites so one busy site can't starve the others' keywords
  const jobs = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) jobs.push(l[i]);
  if (!jobs.length) return { ctx, pick: [] };
  // never-checked and last-failed jobs first (in round-robin order), then the least recently checked
  // rank_last keeps one row per (site, query, engine): reading it costs ~1k rows, not the whole gn_ranks history
  const last = Object.fromEntries((await qa(env, "SELECT site, query, engine, at, ok FROM rank_last")).map((r) => [`${r.site}|${r.query}|${r.engine}`, r.ok ? r.at : ""]));
  const pick = jobs.map((j, i) => [last[j.join("|")] || "", i, j]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1])).slice(0, limit).map((x) => x[2]);
  return { ctx, pick };
}

function rankMatch(e, c, text) {
  let found = null;
  const items = [...String(text).matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]).slice(0, 100);
  items.some((x, i) => {
    const raw = xtag(x, "title"), title = e === "gnews" ? raw.replace(/\s+-\s+[^-]+$/, "") : raw;
    let url = "", post = null;
    if (e === "gnews") {
      const src = (x.match(/<source url="([^"]+)"/) || [])[1] || "";
      // only our own publisher counts: other outlets often run the identical headline (TradingView, Yahoo)
      if (!src.replace(/^https?:\/\/(www\.)?/, "").startsWith(c.host)) return false;
      post = c.byTitle[rankNorm(title)];
    } else {
      url = realUrl(xtag(x, "link"));
      const bare = url.replace(/^https?:\/\/(www\.)?/, "");
      if (!bare.startsWith(c.prefix)) return false;
      post = c.bySlug[bare.slice(c.prefix.length).replace(/^\/|\/.*$/g, "").split(/[?#]/)[0]] || c.byTitle[rankNorm(title)];
    }
    if (post && !url) url = `${pubBase(c.s)}/${post.slug}`;
    found = { position: i + 1, title: (post?.title || title).slice(0, 200), post_id: post?.id ?? null, url: url.slice(0, 300) };
    return true;
  });
  return found;
}

async function rankSave(env, at, sid, q, e, found) {
  if (found?.error) {
    const err = String(found.error).slice(0, 80);
    const ok = await env.DB.prepare("SELECT 1 FROM rank_last WHERE site=? AND query=? AND engine=? AND ok=1 AND at>?")
      .bind(sid, String(q).toLowerCase(), e, new Date(Date.now() - 86400000).toISOString()).first();
    if (ok) return; // keep showing the last good result; the job is retried on its normal turn
    await env.DB.prepare("INSERT INTO gn_ranks (site, at, query, position, title, post_id, engine, url) VALUES (?,?,?,NULL,?,NULL,?,?)")
      .bind(sid, at, q, `check failed: ${err}`, e, `error:${err}`).run();
    return rankMark(env, at, sid, q, e, 0);
  }
  await env.DB.prepare("INSERT INTO gn_ranks (site, at, query, position, title, post_id, engine, url) VALUES (?,?,?,?,?,?,?,?)")
    .bind(sid, at, q, found?.position ?? null, found?.title || "", found?.post_id ?? null, e, found?.url || "").run();
  return rankMark(env, at, sid, q, e, 1);
}

const rankMark = (env, at, sid, q, e, ok) => env.DB.prepare("INSERT INTO rank_last (site, query, engine, at, ok) VALUES (?,?,?,?,?) ON CONFLICT(site, query, engine) DO UPDATE SET at=excluded.at, ok=excluded.ok")
  .bind(sid, String(q).toLowerCase(), e, at, ok).run().catch(() => {});

async function rankCheck(env) {
  const at = now(), { ctx, pick } = await rankJobs(env, CRON_ENGINES);
  for (const [sid, q, e] of pick) {
    let found;
    for (let t = 0; t < 2; t++) { // one retry: rate limits (429/503) usually clear within seconds
      try {
        const r = await fetch(rankUrl(e, q), { headers: { "user-agent": "Mozilla/5.0 (compatible; AutoBlog rank check)", accept: "application/rss+xml,text/xml" } });
        found = r.ok ? rankMatch(e, ctx[sid], await r.text()) : { error: `HTTP ${r.status}` };
      } catch (err) { found = { error: String(err?.message || err || "fetch failed") }; }
      if (!found?.error) break;
      if (!t) await new Promise((ok) => setTimeout(ok, 4000));
    }
    await rankSave(env, at, sid, q, e, found);
  }
  // cleanup once a day (03:00-03:29 UTC run), not every 30 minutes: each delete reads its whole range
  const d = new Date();
  if (d.getUTCHours() === 3 && d.getUTCMinutes() < 30) {
    await env.DB.prepare("DELETE FROM views WHERE day<?").bind(dayISO(120)).run();
    await env.DB.prepare("DELETE FROM gn_ranks WHERE at<?").bind(new Date(Date.now() - 30 * 86400000).toISOString()).run();
    await env.DB.prepare("DELETE FROM rank_last WHERE at<?").bind(new Date(Date.now() - 30 * 86400000).toISOString()).run();
  }
  return pick.length;
}

// ---------- email ----------
const unsubToken = async (env, id) => (await hmac(env, `unsub|${id}`)).slice(0, 32);
const unsubUrl = async (env, id) => `${WORKER_ORIGIN}/unsubscribe?u=${id}&t=${await unsubToken(env, id)}`;
const confirmToken = async (env, id) => (await hmac(env, `confirm|${id}`)).slice(0, 32);
const optinToken = async (env, id, to) => (await hmac(env, `optin|${id}|${to}`)).slice(0, 32);

async function emailPosts(env, ids) {
  if (!ids.length) return [];
  const rows = await qa(env, `SELECT id,slug,title,dek,image_id,published_at,data FROM posts WHERE id IN (${ids.map(() => "?").join(",")}) AND status='published'`, ...ids);
  return ids.map((i) => rows.find((r) => r.id === i)).filter(Boolean);
}

const noCite = (t) => String(t).replace(/\s*\[\d{1,2}\]/g, "");

function emailHtml(s, kind, posts, unsub = "#", extras = {}) {
  const base = pubBase(s), ac = s.accent || "#1d5bd6";
  const date = fmtET(now(), { dateStyle: "full" }).replace(" ET", "");
  const F = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
  const SF = "font-family:Georgia,'Times New Roman',serif";
  const imgSrc = (p) => (p.image_id ? `${WORKER_ORIGIN}/img/${p.image_id}` : "");
  const credit = (d) => imgCredit(s, d).replace(/<a /g, '<a style="color:#888" ');
  const label = `<p style="${F};font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${esc(ac)};margin:0 0 6px">${esc(s.section || s.beat || "News")}</p>`;
  // Newsletter convention (Morning Brew, The Morning, Semafor): one full-width 2:1-ish hero for the lead, small thumbnails or none below it.
  const story = (p, lead) => {
    const d = parse(p.data, {});
    const url = `${base}/${p.slug}`;
    const tk = (d.takeaways || []).slice(0, 3).map(noCite);
    const more = `<p style="margin:12px 0 0"><a href="${esc(url)}" style="${F};font-size:14px;font-weight:700;color:${esc(ac)};text-decoration:none">Read the full story →</a></p>`;
    if (lead) return `<tr><td style="padding:0 0 26px">
${imgSrc(p) ? `<div style="max-height:316px;overflow:hidden;border-radius:8px"><a href="${esc(url)}"><img src="${imgSrc(p)}" width="560" alt="${esc(d.image_alt || p.title)}" style="display:block;width:100%;max-width:560px;height:auto;border:0"></a></div>
<p style="${F};font-size:11px;line-height:1.4;color:#888;margin:6px 0 16px">${credit(d)}</p>` : ""}${label}
<a href="${esc(url)}" style="${SF};font-size:26px;line-height:1.22;font-weight:700;color:#111;text-decoration:none">${esc(p.title)}</a>
<p style="${F};font-size:16px;line-height:1.6;color:#333;margin:10px 0 0">${esc(noCite(p.dek || ""))}</p>
${tk.length ? `<p style="${F};font-size:13px;font-weight:700;color:#111;margin:16px 0 6px">Why it matters</p><ul style="${F};font-size:15px;line-height:1.55;color:#333;margin:0;padding-left:20px">${tk.map((t) => `<li style="margin:0 0 5px">${esc(t)}</li>`).join("")}</ul>` : ""}
${more}</td></tr>`;
    const th = imgSrc(p) ? `<td width="96" valign="top" style="padding:0 0 0 16px"><div style="width:96px;height:64px;overflow:hidden;border-radius:6px"><a href="${esc(url)}"><img src="${imgSrc(p)}" width="96" alt="" style="display:block;width:96px;height:auto;border:0"></a></div></td>` : "";
    return `<tr><td style="padding:20px 0;border-top:1px solid #e6e6e6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td valign="top">${label}
<a href="${esc(url)}" style="${SF};font-size:19px;line-height:1.3;font-weight:700;color:#111;text-decoration:none">${esc(p.title)}</a>
<p style="${F};font-size:15px;line-height:1.55;color:#444;margin:6px 0 0">${esc(noCite(p.dek || ""))}</p>${more}</td>${th}</tr></table></td></tr>`;
  };
  const toc = posts.length > 2 ? `<tr><td style="padding:0 0 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f5;border-radius:8px"><tr><td style="padding:14px 16px"><p style="${F};font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#666;margin:0 0 8px">In today's brief</p>${posts.map((p) => `<p style="${F};font-size:14px;line-height:1.45;margin:0 0 5px"><a href="${esc(base)}/${esc(p.slug)}" style="color:#111;text-decoration:none">• ${esc(p.title)}</a></p>`).join("")}</td></tr></table></td></tr>` : "";
  const magnet = extras.magnet ? `<p style="${F};font-size:16px;line-height:1.6;color:#333;margin:16px 0 0"><b>Your free guide:</b> <a href="${esc(extras.magnet.url)}" style="color:${esc(ac)};font-weight:700">${esc(extras.magnet.title)}</a></p>` : "";
  const cross = (extras.cross || []).length ? `<tr><td style="padding:12px 20px 20px"><p style="${F};font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${esc(ac)};margin:0 0 8px">You may also like</p>${extras.cross.map((c) => `<p style="${F};font-size:15px;line-height:1.6;color:#333;margin:0 0 8px"><b>${esc(c.name)}</b> covers ${esc(c.beat)}. <a href="${esc(c.url)}" style="color:${esc(ac)};font-weight:700">Add this Brief</a></p>`).join("")}</td></tr>` : "";
  const intro = kind === "welcome"
    ? `<tr><td style="padding:0 0 24px"><p style="${SF};font-size:28px;line-height:1.2;font-weight:700;color:#111;margin:0">Welcome to the ${esc(s.name)} Brief.</p>
<p style="${F};font-size:16px;line-height:1.6;color:#333;margin:12px 0 0">Thanks for signing up. You'll get the stories that matter on ${esc(s.beat)}, each one checked against at least three independent sources and reviewed by an editor before it goes out.</p>${magnet}
${posts.length ? `<p style="${F};font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${esc(ac)};margin:24px 0 0">Catch up on the latest</p>` : ""}</td></tr>`
    : `<tr><td style="padding:0 0 20px"><p style="${F};font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${esc(ac)};margin:0">${posts.length > 1 ? `${posts.length} stories today` : "Today's story"}</p></td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(s.name)} Brief</title></head>
<body style="margin:0;padding:0;background:#f3f3f1"><div style="display:none;max-height:0;overflow:hidden">${esc(posts[0]?.dek || `The ${s.name} Brief`)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f3f1"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:12px;overflow:hidden">
<tr><td style="background:#111;padding:22px 20px;border-bottom:4px solid ${esc(ac)}"><a href="${esc(base)}/" style="${SF};font-size:24px;font-weight:700;color:#fff;text-decoration:none">${esc(s.name)}<span style="color:${esc(ac)}"> Brief</span></a><p style="${F};font-size:13px;color:#bbb;margin:6px 0 0">${esc(date)}</p></td></tr>
<tr><td style="padding:28px 20px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${intro}${toc}${posts.map((p, i) => story(p, i === 0)).join("")}</table></td></tr>${cross}
<tr><td style="padding:20px;background:#fafafa;border-top:1px solid #eee"><p style="${F};font-size:13px;line-height:1.6;color:#666;margin:0"><a href="${esc(base)}/" style="color:#666">${esc(s.name)}</a> · <a href="${esc(base)}/contribute?kind=ad" style="color:#666">Advertise</a> · ${follows(s).map(([n, u]) => `<a href="${u}" style="color:#666">${n}</a> · `).join("")}<a href="${esc(unsub)}" style="color:#666">Unsubscribe</a></p>
<p style="${F};font-size:12px;line-height:1.5;color:#999;margin:10px 0 0">${esc(s.postal_address || "[Postal address required before sending]")}</p></td></tr>
</table></td></tr></table></body></html>`;
}

const SIGNUP_IP_CAP = 5; // signups per IP, per hour
const SIGNUP_IP_DAY_CAP = 10; // signups per IP, per day
const SIGNUP_SITE_CAP = 30; // new pending signups per site, per hour
const hourAgo = () => new Date(Date.now() - 36e5).toISOString();

// Does the domain accept mail? MX first, then the implicit A-record fallback. A DNS outage lets the signup through.
async function hasMail(domain) {
  const ask = async (type) => {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`, { headers: { accept: "application/dns-json" } });
    if (!r.ok) throw new Error(`dns ${r.status}`);
    const j = await r.json();
    if (j.Status === 3) return false; // NXDOMAIN
    return (j.Answer || []).some((x) => x.type === (type === "MX" ? 15 : 1) && !(type === "MX" && /^0 \.?$/.test(x.data)));
  };
  try { return (await ask("MX")) || (await ask("A")); } catch { return true; }
}

// Double opt-in: a signup is stored as pending and gets a confirmation link. Only a click on that link
// (confirmPage) puts the address on the list and sends the welcome email with the free guide.
const CONFIRM_CAP = 60; // confirmation emails per site, per hour
const confirmCapped = async (env, s) => ((await q1(env, "SELECT COUNT(*) n FROM subscribers WHERE site=? AND (confirm_sent_at>? OR remind_sent_at>?)", s.id, hourAgo(), hourAgo()))?.n || 0) >= CONFIRM_CAP;
async function sendConfirm(env, s, row, reminder = false) {
  const m = confirmEmail(s, `${pubBase(s)}/confirm?u=${row.id}&t=${await confirmToken(env, row.id)}`, reminder);
  await env.EMAIL.send({ from: `${s.name} <${s.from_email}>`, to: row.email, subject: m.subject, html: m.html, text: m.text });
  await env.DB.prepare(`UPDATE subscribers SET ${reminder ? "remind_sent_at" : "confirm_sent_at"}=? WHERE rowid=?`).bind(now(), row.id).run();
}
async function startSignup(env, s, email, { source, post, topic, ip }) {
  const row = await q1(env, "SELECT rowid id, COALESCE(status,'active') status, confirm_sent_at FROM subscribers WHERE site=? AND email=?", s.id, email);
  if (row?.status === "active" || (row?.confirm_sent_at && row.confirm_sent_at > hourAgo())) return;
  let id = row?.id;
  if (row) {
    await env.DB.prepare("UPDATE subscribers SET status='pending', confirmed_at=NULL, source=?, source_post=?, topic=COALESCE(?,topic), ip_hash=?, confirm_sent_at=NULL, remind_sent_at=NULL WHERE rowid=?").bind(source, post, topic, ip, id).run();
  } else {
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO subscribers (site, email, created_at, status, source, source_post, topic, ip_hash) VALUES (?,?,?,'pending',?,?,?,?)").bind(s.id, email, now(), source, post, topic, ip).run();
    if (!ins.meta?.changes) return;
    id = ins.meta.last_row_id;
  }
  if (senderReady(env, s) && !(await confirmCapped(env, s))) await sendConfirm(env, s, { id, email });
}

// Cron: send confirmations the hourly cap held back, and one reminder 2 days later. Pending rows never activate on their own.
async function sendPendingConfirms(env) {
  const twoDays = new Date(Date.now() - 2 * 864e5).toISOString(), week = new Date(Date.now() - 7 * 864e5).toISOString();
  for (const s of await allSites(env)) {
    if (!senderReady(env, s)) continue;
    const fresh = await qa(env, "SELECT rowid id, email FROM subscribers WHERE site=? AND status='pending' AND confirm_sent_at IS NULL AND created_at>? ORDER BY rowid LIMIT 50", s.id, twoDays);
    const remind = await qa(env, "SELECT rowid id, email FROM subscribers WHERE site=? AND status='pending' AND remind_sent_at IS NULL AND confirm_sent_at<? AND confirm_sent_at>? ORDER BY rowid LIMIT 50", s.id, twoDays, week);
    for (const [rows, rem] of [[fresh, false], [remind, true]]) for (const r of rows) {
      if (await confirmCapped(env, s)) break;
      await sendConfirm(env, s, r, rem).catch((e) => console.error("confirm", s.id, String(e?.message || e)));
    }
  }
}

async function welcomeExtras(env, s, r) {
  const base = pubBase(s), cross = [];
  for (const to of CROSS[s.id] || []) {
    const t = await getSite(env, to);
    if (!t || !senderReady(env, t)) continue;
    if (await q1(env, "SELECT 1 x FROM subscribers WHERE site=? AND email=? AND COALESCE(status,'active')<>'pending'", to, r.email)) continue;
    cross.push({ name: t.name, beat: t.beat, url: `${base}/optin?u=${r.id}&to=${encodeURIComponent(to)}&t=${await optinToken(env, r.id, to)}` });
  }
  return { magnet: magnetFor(s, base), cross };
}

async function queueWelcome(env, s, email) {
  const latest = await qa(env, "SELECT id FROM posts WHERE site=? AND status='published' ORDER BY published_at DESC LIMIT 3", s.id);
  await env.DB.prepare("INSERT INTO campaigns (site, kind, to_email, subject, post_ids, status, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(s.id, "welcome", email, `Welcome to the ${s.name} Brief`, JSON.stringify(latest.map((r) => r.id)), "held", now()).run();
  await sendHeld(env, "welcome");
}
async function queueBrief(env, id) {
  const p = await q1(env, "SELECT id, site, title FROM posts WHERE id=? AND status='published'", id);
  if (!p) return;
  const s = await getSite(env, p.site);
  const c = await q1(env, "SELECT * FROM campaigns WHERE site=? AND kind='brief' AND status='held' AND substr(created_at,1,10)=? ORDER BY id DESC", p.site, dayISO());
  if (c) {
    const ids = [...new Set([...parse(c.post_ids, []), p.id])];
    const lead = (await q1(env, "SELECT title FROM posts WHERE id=?", ids[0]))?.title || p.title;
    await env.DB.prepare("UPDATE campaigns SET post_ids=?, subject=? WHERE id=?").bind(JSON.stringify(ids), `${lead}${ids.length > 1 ? ` + ${ids.length - 1} more` : ""}`, c.id).run();
  } else {
    await env.DB.prepare("INSERT INTO campaigns (site, kind, to_email, subject, post_ids, status, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(p.site, "brief", "", p.title, JSON.stringify([p.id]), "held", now()).run();
  }
}
const senderReady = (env, s) => !!(env.EMAIL && s.from_email && s.postal_address);
// Daily brief goes out at 21:00 UTC (5pm ET); welcomes go out the moment someone subscribes.
const BRIEF_HOUR_UTC = 21;

function emailText(s, kind, posts, unsub, extras = {}) {
  const base = pubBase(s);
  const head = kind === "welcome" ? `Welcome to the ${s.name} Brief. Here are the latest stories.` : `${s.name} Brief`;
  const body = posts.map((p) => `${noCite(p.title)}\n${p.dek ? noCite(p.dek) + "\n" : ""}${base}/${p.slug}`).join("\n\n");
  const guide = extras.magnet ? `Your free guide: ${extras.magnet.title}\n${extras.magnet.url}\n\n` : "";
  const more = (extras.cross || []).length ? `\n\nYou may also like\n${extras.cross.map((c) => `${c.name} covers ${c.beat}. Add this Brief: ${c.url}`).join("\n")}` : "";
  return `${head}\n\n${guide}${body}${more}\n\n--\n${s.name}: ${base}/\n${follows(s).map(([n, u]) => `${n}: ${u}\n`).join("")}Unsubscribe: ${unsub}\n${s.postal_address || ""}\n`;
}

async function sendCampaign(env, c) {
  const s = await getSite(env, c.site);
  if (!senderReady(env, s)) return "Sending is not connected for this site. Set from_email (a mailflare address on a sending-enabled domain) and postal_address in Site settings.";
  const posts = await emailPosts(env, parse(c.post_ids, []));
  if (!posts.length) return "No published stories in this email.";
  const subs = c.kind === "welcome"
    ? await qa(env, "SELECT rowid id, email FROM subscribers WHERE site=? AND email=? AND COALESCE(status,'active')='active'", c.site, c.to_email)
    : await qa(env, "SELECT rowid id, email FROM subscribers WHERE site=? AND COALESCE(status,'active')='active'", c.site);
  if (!subs.length) return "No active recipients.";
  // Claim the campaign first so an overlapping cron run or a double click cannot send it twice.
  const claim = await env.DB.prepare("UPDATE campaigns SET status='sending' WHERE id=? AND status='held'").bind(c.id).run();
  if (!claim.meta?.changes) return "Already sending.";
  let sent = 0, err = "";
  for (const r of subs) {
    const u = await unsubUrl(env, r.id);
    try {
      const x = c.kind === "welcome" ? await welcomeExtras(env, s, r) : {};
        await env.EMAIL.send({ from: `${s.name} <${s.from_email}>`, to: r.email, subject: c.subject, html: emailHtml(s, c.kind, posts, u, x), text: emailText(s, c.kind, posts, u, x),
        headers: { "List-Unsubscribe": `<${u}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
      sent++;
    } catch (e) {
      err = String(e?.message || e).slice(0, 200);
      // A hard rejection of this one address (not a config or quota problem) takes it off the list.
      if (/recipient|mailbox|no such user|does not exist|invalid address|5\.1\.[0-9]|\b55[0-3]\b/i.test(err) && !/sender|from|domain not|quota|rate/i.test(err))
        await env.DB.prepare("UPDATE subscribers SET status='bounced' WHERE rowid=?").bind(r.id).run().catch(() => {});
    }
  }
  // Keep the provider's error on the campaign so a send that keeps failing shows up in /admin/emails instead of retrying silently.
  if (!sent) { await env.DB.prepare("UPDATE campaigns SET status='held', last_error=? WHERE id=?").bind(err, c.id).run(); return `Send failed: ${err}`; }
  await env.DB.prepare("UPDATE campaigns SET status='sent', sent_at=?, sent_count=?, last_error=? WHERE id=?").bind(now(), sent, err, c.id).run();
  return err ? `Sent to ${sent}; some failed: ${err}` : "";
}

// Sends every held campaign of a kind whose site is connected. Briefs only go once their day is over or the brief hour has passed.
async function sendHeld(env, kind) {
  const rows = await qa(env, "SELECT * FROM campaigns WHERE status='held' AND kind=? ORDER BY id", kind);
  for (const c of rows) {
    if (kind === "brief" && c.created_at.slice(0, 10) === dayISO() && new Date().getUTCHours() < BRIEF_HOUR_UTC) continue;
    const s = await getSite(env, c.site);
    if (!senderReady(env, s)) continue;
    const msg = await sendCampaign(env, c);
    if (msg === "No active recipients." || msg === "No published stories in this email.") await env.DB.prepare("UPDATE campaigns SET status='discarded' WHERE id=? AND status='held'").bind(c.id).run();
  }
}

// GitHub's own schedule never fires on this repo, so the Worker cron kicks the newsroom cycle at the top of each hour.
// ---------- stall guard ----------
// Twice now every newsroom stopped drafting for days with no sign anywhere (Workers AI allowance drained by
// another Worker on the account). These make a stall loud: a line in the admin activity feed, a red banner on
// the overview, and a GitHub issue on suncal/autoblog (GitHub emails the owner).
const STALE_HOURS = 36;
async function noteAiQuota(env, msg) {
  try {
    const last = await env.DB.prepare("SELECT at FROM runs WHERE site='system' AND summary LIKE 'AI quota%' ORDER BY id DESC LIMIT 1").first();
    if (last && Date.now() - Date.parse(last.at) < 3600e3) return;
    await env.DB.prepare("INSERT INTO runs (at, site, summary) VALUES (?,?,?)").bind(now(), "system",
      "AI quota used up: Workers AI daily free allowance is exhausted, so drafts fail until it resets (about 00:00 UTC). " + msg.slice(0, 120)).run();
  } catch (e) { console.error("noteAiQuota", String(e?.message || e)); }
}
async function staleSites(env) {
  const since = new Date(Date.now() - STALE_HOURS * 3600e3).toISOString();
  return qa(env, "SELECT s.id, s.name, (SELECT MAX(created_at) FROM posts p WHERE p.site=s.id) last FROM sites s WHERE s.enabled=1 AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.site=s.id AND p.created_at>=?) ORDER BY s.id", since);
}
async function stallAlert(env) {
  // once a day at 21:00 UTC (cron slot 42), after the 18:00 catch-up cycle; the free AI allowance frees up ~12-13 UTC
  const d = new Date();
  if (d.getUTCHours() !== 21 || d.getUTCMinutes() >= 30 || !env.GH_DISPATCH_TOKEN) return;
  const stale = await staleSites(env);
  if (!stale.length) return;
  const gh = (path, init = {}) => fetch("https://api.github.com/repos/suncal/autoblog" + path, { ...init,
    headers: { authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "autoblog-worker", "content-type": "application/json" } });
  const quota = await env.DB.prepare("SELECT at, summary FROM runs WHERE site='system' AND summary LIKE 'AI quota%' AND at>? ORDER BY id DESC LIMIT 1").bind(new Date(Date.now() - 864e5).toISOString()).first();
  const body = `No new drafts in ${STALE_HOURS}h for: ${stale.map((x) => `**${x.name}** (last ${x.last || "never"})`).join(", ")}.\n\n` +
    (quota ? `Likely cause: ${quota.summary} (seen ${quota.at}).\n\nCheck which Worker uses Workers AI: Cloudflare dashboard > AI > Workers AI usage.` : "Check the latest AutoBlog cycle run in Actions for the error.");
  const open = await gh("/issues?state=open&labels=stall&per_page=5").then((r) => r.ok ? r.json() : []).catch(() => []);
  const r = open.length ? await gh(`/issues/${open[0].number}/comments`, { method: "POST", body: JSON.stringify({ body }) })
    : await gh("/issues", { method: "POST", body: JSON.stringify({ title: `AutoBlog stalled: ${stale.length} site(s) not drafting`, body, labels: ["stall"] }) });
  if (!r.ok) console.error("stallAlert github", r.status, (await r.text()).slice(0, 200));
}

async function dispatchCycle(env) {
  // CYCLE_MINUTES: 30 = every Worker cron tick, 60 = hourly, 120 = every two hours (Actions minutes are the limit on a private repo)
  const every = Math.max(30, Number(env.CYCLE_MINUTES) || 60), now = new Date();
  const slot = Math.floor((now.getUTCHours() * 60 + now.getUTCMinutes()) / 30);
  if (!env.GH_DISPATCH_TOKEN) return;
  if (slot % (every / 30 | 0)) {
    // daily floor: at 18:00 UTC run one catch-up cycle if any enabled site has published nothing today
    if (slot !== 36) return;
    const { n } = await env.DB.prepare("SELECT COUNT(*) n FROM sites s WHERE s.enabled=1 AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.site=s.id AND p.status='published' AND p.published_at>=?)").bind(now.toISOString().slice(0, 10)).first();
    if (!n) return;
  }
  await fetch("https://api.github.com/repos/suncal/autoblog/actions/workflows/cycle.yml/dispatches", {
    method: "POST", headers: { authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "autoblog-worker", "content-type": "application/json" },
    body: JSON.stringify({ ref: "main" }) });
}

async function adminEmails(req, env) {
  const status = new URL(req.url).searchParams.get("status") || "held";
  const sites = await allSites(env);
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const counts = Object.fromEntries((await qa(env, "SELECT status, COUNT(*) n FROM campaigns GROUP BY status")).map((r) => [r.status, r.n]));
  const rows = await qa(env, "SELECT * FROM campaigns WHERE status=? ORDER BY id DESC LIMIT 150", status);
  const chips = [["held", "Waiting to send"], ["sent", "Sent"], ["discarded", "Discarded"]].map(([t, l]) => `<a class="chip" href="/admin/emails?status=${t}"${t === status ? ' aria-current="page"' : ""}>${l} <span>${counts[t] || 0}</span></a>`).join("");
  const ready = sites.filter((s) => senderReady(env, s));
  const note = `<p class="note info"><b>Sending automatically</b> through Cloudflare Email (mailflare) for ${ready.length ? ready.map((s) => esc(s.name)).join(", ") : "no sites yet"}. Welcome emails go out the moment someone subscribes; each day's brief goes out at 5pm ET.${ready.length === sites.length ? "" : " Other sites wait here until they have a from_email on a sending-enabled mailflare domain and a postal_address."}</p>`;
  const list = rows.map((c) => { const s = byId[c.site] || { name: c.site, accent: "#888" }; const n = parse(c.post_ids, []).length; return `<li class="row"><i class="bar" style="background:${esc(s.accent)}"></i><div><div class="meta"><b>${esc(s.name)}</b> · <span class="tag ${c.kind === "welcome" ? "ok" : "warn"}">${c.kind === "welcome" ? "Welcome" : "Daily brief"}</span> · ${esc(ago(c.created_at))}${c.sent_at ? ` · sent to ${fmtN(c.sent_count)}` : ""}</div>
<a class="t" href="/admin/emails/${c.id}">${esc(c.subject)}</a><p class="d">${c.kind === "welcome" ? `To ${esc(c.to_email)}` : "To all active subscribers"} · ${n} ${n === 1 ? "story" : "stories"}</p></div><div class="acts"><a class="b sec sm" href="/admin/emails/${c.id}">Preview</a></div></li>`; }).join("");
  return adminShell(env, "/admin/emails", "Emails", "A welcome email for every new subscriber, and one curated brief per site per day as stories are approved.",
    `${note}<nav class="chips">${chips}</nav><section class="card">${list ? `<ul class="rows">${list}</ul>` : '<p class="empty"><b>Nothing here.</b>Emails appear as people subscribe and stories are approved.</p>'}</section>`);
}

const SOCIAL_LABEL = { x: "X", linkedin: "LinkedIn Page", facebook: "Facebook Page", instagram: "Instagram", threads: "Threads", bluesky: "Bluesky", telegram: "Telegram channel", pinterest: "Pinterest", stocktwits: "StockTwits" };
const SOCIAL_GLYPH = { x: "X", linkedin: "in", facebook: "f", instagram: "IG", threads: "@", bluesky: "B", telegram: "T", pinterest: "P", stocktwits: "ST" };
const SOCIAL_STATUS = [["queued", "Queued"], ["held", "Held"], ["failed", "Failed"], ["posted", "Posted"], ["skipped", "Skipped"]];
async function adminSocial(req, env, msg = "", bad = false) {
  env = await withAccounts(env);
  const accts = Object.fromEntries((await listAccounts(env)).map((r) => [`${r.site}|${r.platform}`, r]));
  const status = new URL(req.url).searchParams.get("status") || "queued";
  const sites = await allSites(env);
  const byId = Object.fromEntries(sites.map((s) => [s.id, s]));
  const counts = Object.fromEntries((await qa(env, "SELECT status, COUNT(*) n FROM social_queue GROUP BY status")).map((r) => [r.status, r.n]));
  const rows = await qa(env, "SELECT q.*, p.title FROM social_queue q LEFT JOIN posts p ON p.id=q.post_id WHERE q.status=? ORDER BY q.id DESC LIMIT 150", status);
  const seg = SOCIAL_STATUS.map(([t, l]) => `<a href="/admin/social?status=${t}"${t === status ? ' aria-current="page"' : ""}>${l}<span>${counts[t] || 0}</span></a>`).join("");
  let liveN = 0, connN = 0;
  const cards = sites.map((s) => {
    const cfg = socialConfig(s);
    const keys = Object.keys(cfg.platforms);
    let siteLive = 0;
    const pfs = keys.map((pf) => {
      const pc = cfg.platforms[pf], has = !!creds(env, cfg, pf), live = isLive(env, cfg, pf);
      const row = accts[`${s.id}|${pf}`], st = accountStatus(row), app = missingApp(env, pf), base = "/admin/social", sp = `${esc(s.id)}/${pf}`;
      if (live) { siteLive++; liveN++; } if (has) connN++;
      const tag = live ? '<span class="tag ok"><i class="soc-pulse"></i>Live</span>' : !has ? '<span class="tag">Not connected</span>' : pc.on ? '<span class="tag warn">Site paused</span>' : '<span class="tag">Off</span>';
      const who = row?.pending ? `<span class="soc-st warn">${esc(st.text)}</span>`
        : row?.data ? `<span class="soc-st ${st?.state || "ok"}">${esc(row.account || pf)}</span>${st && st.text.includes(" · ") ? `<span class="soc-sub">${esc(st.text.split(" · ").slice(1).join(" · "))}</span>` : ""}`
        : has ? '<span class="soc-st ok">Worker secret</span>' : app ? `<span class="soc-sub">Needs ${esc(app)} · see SOCIAL_SETUP.md</span>` : '<span class="soc-sub">No account linked yet</span>';
      const conn = app && !FORM[pf] ? "" : row?.pending ? `<a class="b pri sm" href="${base}/pick/${sp}">Finish choosing</a>` : `<a class="b ${has ? "sec" : "pri"} sm" href="${base}/connect/${sp}">${row?.data ? "Reconnect" : "Connect"}</a>`;
      const disc = row ? `<form class="il" method="post" action="${base}/disconnect/${sp}"><button class="b dng sm">Disconnect</button></form>` : "";
      const name = esc(SOCIAL_LABEL[pf] || pf);
      const sw = `<form class="il" method="post" action="${base}/site/${sp}/${pc.on ? "off" : "on"}"><button class="soc-sw" role="switch" aria-checked="${pc.on}" aria-label="${pc.on ? "Turn off" : "Turn on"} ${name}"${pc.on || has ? "" : ' disabled title="Connect the account first"'}><i></i></button></form>`;
      return `<li class="soc-pf${live ? " is-live" : ""}"><div class="soc-pf-h"><span class="soc-gl" aria-hidden="true">${SOCIAL_GLYPH[pf] || name[0]}</span><div class="soc-pf-n"><b>${name}</b>${tag}</div>${sw}</div><div class="soc-who">${who}</div><div class="soc-acts">${conn}${disc}</div></li>`;
    }).join("");
    const kill = `<form class="il" method="post" action="/admin/social/site/${esc(s.id)}/${cfg.enabled ? "off" : "on"}"><button class="b ${cfg.enabled ? "sec" : "pri"} sm">${cfg.enabled ? "Pause all posting" : "Allow posting"}</button></form>`;
    return `<section class="card soc-site" style="--acc:${esc(s.accent)}"><header class="soc-site-h"><span class="soc-av" aria-hidden="true">${esc((s.name || s.id)[0])}</span><div class="soc-site-n"><h2>${esc(s.name)}</h2><p>${siteLive} of ${keys.length} platforms live · ${cfg.enabled ? '<span class="soc-st ok">Posting allowed</span>' : '<span class="soc-st bad">Paused</span>'}</p></div>${kill}</header><ul class="soc-pfs">${pfs}</ul></section>`;
  }).join("");
  const list = rows.map((r) => { const s = byId[r.site] || { name: r.site, accent: "#888" }; return `<li class="row"><i class="bar" style="background:${esc(s.accent)}"></i><div><div class="meta"><b>${esc(s.name)}</b> · ${esc(SOCIAL_LABEL[r.platform] || r.platform)} · ${esc(ago(r.posted_at || r.tried_at || r.created_at))}${r.attempts ? ` · ${r.attempts}/${MAX_ATTEMPTS} tries` : ""}</div>
<a class="t" href="/admin/p/${r.post_id}">${esc(r.title || `Post ${r.post_id}`)}</a><p class="d">${esc(r.text).replace(/\n/g, "<br>")}</p>${r.error ? `<p class="d"><span class="tag ${r.status === "held" ? "warn" : "bad"}">${esc(r.error)}</span></p>` : ""}</div><div class="acts">${["failed", "held", "skipped"].includes(r.status) ? `<form class="il" method="post" action="/admin/social/retry/${r.id}"><button class="b sec sm">${r.status === "held" ? "Queue anyway" : "Retry"}</button></form>` : ""}${["queued", "failed", "held"].includes(r.status) ? `<form class="il" method="post" action="/admin/social/skip/${r.id}"><button class="b dng sm">Skip</button></form>` : ""}</div></li>`; }).join("");
  const retryAll = status === "failed" && counts.failed ? `<form class="il" method="post" action="/admin/social/retry-failed"><button class="b sec sm">Retry all failed</button></form>` : "";
  const stats = `<div class="stats soc-stats">${stat("Live platforms", liveN, `${connN} connected`)}${stat("Queued", counts.queued || 0, "waiting to send", "/admin/social?status=queued")}${stat("Held for review", counts.held || 0, "finance language check", "/admin/social?status=held")}${stat("Posted", counts.posted || 0, counts.failed ? `${counts.failed} failed` : "no failures", "/admin/social?status=posted")}</div>`;
  const note = `${msg ? `<p class="note ${bad ? "bad" : "ok"}">${esc(msg)}</p>` : ""}<details class="soc-how"><summary><b>How posting works</b><span>Everything starts off. Three switches must be on.</span></summary><ol><li><b>Site allows posting.</b> The pause button on each site stops all its platforms at once.</li><li><b>Account connected.</b> Connect opens the platform's own login page. Tokens are stored encrypted and renew automatically where the platform allows.</li><li><b>Platform turned on.</b> The switch on each platform tile.</li></ol><p>Published stories queue one post per live platform. The 30-minute cron sends them one at a time within each platform's spacing and daily cap. Finance sites (CryptoBorne, LeapsDesk, PaySums) hold any post with price predictions or buy/sell language. Setup steps: SOCIAL_SETUP.md.</p></details>`;
  const queue = `<section class="card soc-q"><header class="soc-q-h"><h2>Post queue</h2><nav class="soc-seg" aria-label="Filter by status">${seg}</nav>${retryAll}</header>${list ? `<ul class="rows">${list}</ul>` : '<p class="empty"><b>Nothing here.</b>Posts appear when a story publishes on a site with a live platform.</p>'}</section>`;
  return adminShell(env, "/admin/social", "Social", "Automatic posts to X, LinkedIn, Facebook, Instagram, Threads, Bluesky, Telegram, Pinterest and StockTwits.",
    `<div class="soc">${note}${stats}${queue}<h2 class="soc-sec">Accounts by site</h2><div class="soc-sites">${cards}</div></div>`);
}
async function setSocial(env, siteId, fn) {
  const s = await getSite(env, siteId);
  if (!s) return null;
  const cfg = socialConfig(s);
  const err = fn(cfg);
  if (err) return err;
  await env.DB.prepare("UPDATE sites SET social=? WHERE id=?").bind(JSON.stringify(cfg), siteId).run();
  return "";
}

async function adminEmail(req, env, id, msg = "") {
  const c = await q1(env, "SELECT * FROM campaigns WHERE id=?", id);
  if (!c) return null;
  const s = await getSite(env, c.site);
  const posts = await emailPosts(env, parse(c.post_ids, []));
  const recips = c.kind === "welcome" ? 1 : (await q1(env, "SELECT COUNT(*) n FROM subscribers WHERE site=? AND COALESCE(status,'active')='active'", c.site))?.n || 0;
  const ready = senderReady(env, s);
  const acts = c.status === "held" ? `<div class="acts"><form class="il" method="post" action="/admin/emails/${c.id}/discard"><button class="b sec">Discard</button></form><form class="il" method="post" action="/admin/emails/${c.id}/send"><button class="b pri"${ready ? "" : " disabled"} title="${ready ? "" : "Connect a provider to send"}">Send to ${fmtN(recips)}</button></form></div>` : "";
  return adminShell(env, "/admin/emails", c.subject, `${esc(s.name)} · ${c.kind === "welcome" ? `welcome email to ${esc(c.to_email)}` : "daily brief"} · ${esc(c.status)}${c.sent_at ? ` ${esc(fmtET(c.sent_at))} to ${fmtN(c.sent_count)}` : ""}`,
    `${msg ? `<p class="note bad">${esc(msg)}</p>` : ""}${!msg && c.last_error ? `<p class="note bad">Last send attempt failed: ${esc(c.last_error)}</p>` : ""}${ready || c.status !== "held" ? "" : '<p class="note info">This site cannot send yet: it needs a from_email on a sending-enabled mailflare domain and a postal_address.</p>'}
<section class="card"><div class="card-h"><h2>Preview</h2><span class="small muted">${posts.length} ${posts.length === 1 ? "story" : "stories"}</span></div><iframe class="mailpv" title="Email preview" sandbox="" srcdoc="${esc(emailHtml(s, c.kind, posts))}"></iframe></section>`, "", acts);
}

const notice = (s, h, p, form = "") => new Response(shell({ s: s || { accent: "#1d5bd6", accent_d: "#7aa7ff" }, title: h, noindex: true, body: `<main id="main" style="max-width:560px;margin:12vh auto;padding:0 16px;font-family:'Public Sans',sans-serif"><h1 style="font-family:'Source Serif 4',serif">${esc(h)}</h1><p>${p}</p>${form}</main>` }), { headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" } });

async function confirmPage(req, env, ctx) {
  const url = new URL(req.url);
  const id = Number(url.searchParams.get("u")), t = url.searchParams.get("t") || "";
  const row = id && safeEq(t, await confirmToken(env, id)) ? await q1(env, "SELECT rowid id, site, email, topic, COALESCE(status,'active') status FROM subscribers WHERE rowid=?", id) : null;
  if (!row || row.status === "unsubscribed") return notice(null, "Link not valid", "This confirmation link is incomplete or no longer active. You can sign up again from any article.");
  const s = await getSite(env, row.site);
  const m = magnetFor(s, pubBase(s));
  const guide = m ? `<p><a class="btn" href="${esc(m.url)}">Get ${esc(m.title)}</a></p>` : "";
  const home = `<p><a href="${esc(pubBase(s))}/">Back to ${esc(s.name)}</a></p>`;
  if (row.status === "active") return notice(s, "You're already confirmed", `${esc(row.email)} is on the ${esc(s.name)} list.`, guide + home);
  if (req.method === "POST") {
    const f = await req.formData();
    const ok = await env.DB.prepare("UPDATE subscribers SET status='active', confirmed_at=?, topic=? WHERE rowid=? AND status='pending'").bind(now(), cleanTopic(f.get("topic"), deskNames(s)), id).run();
    if (ok.meta?.changes) ctx.waitUntil(queueWelcome(env, s, row.email).catch(() => {}));
    return notice(s, "You're in.", `${esc(row.email)} is confirmed. Your welcome email is on its way.`, guide + home);
  }
  const opts = deskNames(s).map((n) => `<option${n === row.topic ? " selected" : ""}>${esc(n)}</option>`).join("");
  const pick = opts ? `<p><label>What interests you most?<br><select name="topic"><option value="">Everything</option>${opts}</select></label></p>` : "";
  return notice(s, `Confirm your ${s.name} signup`, `One click and ${esc(row.email)} is on the list.`, `<form method="post">${pick}<button class="btn">Confirm my subscription</button></form>`);
}

async function optinPage(req, env, ctx) {
  const url = new URL(req.url);
  const id = Number(url.searchParams.get("u")), to = String(url.searchParams.get("to") || ""), t = url.searchParams.get("t") || "";
  const src = id && safeEq(t, await optinToken(env, id, to)) ? await q1(env, "SELECT rowid id, site, email, COALESCE(status,'active') status FROM subscribers WHERE rowid=?", id) : null;
  const s = src?.status === "active" && CROSS[src.site]?.includes(to) ? await getSite(env, to) : null;
  if (!s) return notice(null, "Link not valid", "This link is incomplete or no longer active.");
  const home = `<p><a href="${esc(pubBase(s))}/">Visit ${esc(s.name)}</a></p>`;
  const cur = await q1(env, "SELECT rowid id, COALESCE(status,'active') status FROM subscribers WHERE site=? AND email=?", to, src.email);
  if (cur?.status === "active") return notice(s, "You're already on the list", `${esc(src.email)} already gets the ${esc(s.name)} Brief.`, home);
  if (req.method === "POST") {
    if (cur) await env.DB.prepare("UPDATE subscribers SET status='active', confirmed_at=?, source=?, source_post=NULL WHERE rowid=?").bind(now(), `cross:${src.site}`, cur.id).run();
    else await env.DB.prepare("INSERT OR IGNORE INTO subscribers (site, email, created_at, status, source, confirmed_at) VALUES (?,?,?,'active',?,?)").bind(to, src.email, now(), `cross:${src.site}`, now()).run();
    ctx.waitUntil(queueWelcome(env, s, src.email).catch(() => {}));
    return notice(s, "You're in.", `${esc(src.email)} will now get the ${esc(s.name)} Brief.`, home);
  }
  return notice(s, `Add the ${s.name} Brief?`, `${esc(s.name)} covers ${esc(s.beat)}. We'll send it to ${esc(src.email)}, and you can unsubscribe at any time.`, `<form method="post"><button class="btn">Add this Brief</button></form>`);
}

async function unsubscribePage(req, env) {
  const url = new URL(req.url);
  const id = Number(url.searchParams.get("u")), t = url.searchParams.get("t") || "";
  const row = id && safeEq(t, await unsubToken(env, id)) ? await q1(env, "SELECT rowid id, site, email, COALESCE(status,'active') status FROM subscribers WHERE rowid=?", id) : null;
  if (!row) return notice(null, "Link not valid", "This unsubscribe link is incomplete or expired. Reply to any email and we'll remove you by hand.");
  const s = await getSite(env, row.site);
  if (req.method === "POST") {
    await env.DB.prepare("UPDATE subscribers SET status='unsubscribed' WHERE rowid=?").bind(id).run();
    return notice(s, "You're unsubscribed", `${esc(row.email)} will no longer receive the ${esc(s?.name || "")} Brief.`);
  }
  if (row.status === "unsubscribed") return notice(s, "Already unsubscribed", `${esc(row.email)} is not on the ${esc(s?.name || "")} list.`);
  return notice(s, `Unsubscribe from the ${s?.name || ""} Brief?`, `We'll stop sending to ${esc(row.email)}.`, `<form method="post"><button class="btn">Unsubscribe</button></form>`);
}

// ---------- router ----------
async function handle(req, env, ctx) {
  const url = new URL(req.url);
  let p = url.pathname;
  const m = req.method;
  TS_KEY = tsOn(env) ? env.TURNSTILE_SITEKEY : "";
  { const t = Date.now(); FT = `${t}.${(await hmac(env, "ft|" + t)).slice(0, 16)}`; }
  const html = (h, status = 200, extra = {}) => new Response(h, { status, headers: { "content-type": "text/html; charset=utf-8", ...extra } });
  const go = (loc) => new Response(null, { status: 303, headers: { location: loc } });

  // first-party page-view beacon (any host) and one-click unsubscribe (public)
  if (m === "POST" && /\/hit$/.test(p)) return recordHit(req, env);
  if (p === "/unsubscribe" || p.endsWith("/unsubscribe")) return unsubscribePage(req, env);
  if (/\/(confirm|optin)$/.test(p) && url.searchParams.get("u")) return (p.endsWith("confirm") ? confirmPage : optinPage)(req, env, ctx);

  // Real domains (base_url like https://leapsdesk.com/news) map onto the internal /news/<id>/ routes.
  // Admin and the pipeline API answer on workers.dev only.
  if (!url.hostname.endsWith(".workers.dev")) {
    const s = (await allSites(env)).find((x) => x.base_url && new URL(x.base_url).host === url.host && (p + "/").startsWith(basePath(x) + "/"));
    if (!s) return html("Not found", 404);
    const rest = p.slice(basePath(s).length);
    if (rest === "") return Response.redirect(`${siteBase(req, s)}/`, 301);
    if (rest === "/robots.txt") return new Response(`User-agent: *\nAllow: /\nSitemap: ${siteBase(req, s)}/sitemap.xml\nSitemap: ${siteBase(req, s)}/news-sitemap.xml\n`);
    if (rest === "/sitemap.xml") return renderSitemap(req, env, s);
    // Search Console HTML-file ownership check (one token per Google account; keep it served or verification lapses)
    if (SEARCH_VERIFY.includes(rest.slice(1))) return new Response(`google-site-verification: ${rest.slice(1)}`);
    if ((NAVER_VERIFY[url.host] || []).includes(rest.slice(1))) return html(`naver-site-verification: ${rest.slice(1)}`);
    p = /^\/img\/\d+$/.test(rest) || rest === "/subscribe" || /^\/[0-9a-f]{32}\.txt$/.test(rest) ? rest : `/news/${s.id}${rest}`;
  }

  // pipeline API
  if (p.startsWith("/api/")) {
    if (!bearerOk(req, env)) return json({ error: "unauthorized" }, 401);
    if (p === "/api/ai/chat" && m === "POST") {
      const b = await req.json();
      const model = b.model === "check" ? CHECK_MODEL : WRITE_MODEL;
      let r;
      try {
        r = await env.AI.run(model, { messages: b.messages, max_tokens: b.max_tokens || 2048, temperature: b.temperature ?? 0.4, ...(b.response_format ? { response_format: b.response_format } : {}) });
      } catch (e) {
        const msg = String(e?.message || e);
        // 4006 = the account's shared 10k-neuron daily Workers AI allowance is gone (any Worker on the account can use it up).
        if (/4006|daily free allocation|neurons/i.test(msg)) { await noteAiQuota(env, msg); return json({ error: msg, quota: true }, 429); }
        throw e;
      }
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
    // Google News rank checks: the Actions writer fetches the RSS (Cloudflare IPs get 503) and posts it back here
    if (p === "/api/rank-jobs") {
      const eng = String(url.searchParams.get("engines") || "gnews").split(",").filter((e) => ENGINES[e]);
      const { pick } = await rankJobs(env, eng.length ? eng : ["gnews"], Math.min(90, parseInt(url.searchParams.get("n"), 10) || 30));
      return json({ jobs: pick.map(([site, query, engine]) => ({ site, query, engine, url: rankUrl(engine, query) })) });
    }
    if (p === "/api/ranks" && m === "POST") {
      const rows = ((await req.json().catch(() => ({}))).results || []).slice(0, 90), at = now();
      const { ctx } = await rankJobs(env, [], 0);
      let n = 0;
      for (const r of rows) {
        const c = ctx[r.site], q = String(r.query || "").trim().slice(0, 200);
        if (!c || !q) continue;
        const e = ENGINES[r.engine] ? r.engine : "gnews";
        await rankSave(env, at, r.site, q, e, r.error ? { error: r.error } : rankMatch(e, c, r.xml || ""));
        n++;
      }
      return json({ ok: true, n });
    }
    if (p === "/api/recent") {
      const site = url.searchParams.get("site");
      const since = new Date(Date.now() - 864e5 * Number(url.searchParams.get("days") || 7)).toISOString();
      const rows = (await env.DB.prepare("SELECT title, topic_key, status, created_at, sources FROM posts WHERE site=? AND created_at>? ORDER BY created_at DESC").bind(site, since).all()).results;
      const dayStart = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
      dayStart.setHours(0, 0, 0, 0);
      const offset = new Date().getTime() - new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })).getTime();
      const dayIso = new Date(dayStart.getTime() + offset).toISOString();
      // Only published posts use up the daily ceiling; drafts waiting for review, failed or rejected ones don't.
      const today = rows.filter((r) => r.created_at >= dayIso && !["rejected_qc", "pending_review", "rejected"].includes(r.status)).length;
      return json({ today, day_start: dayIso, recent: rows.map((r) => ({ title: r.title, topic_key: r.topic_key, status: r.status, urls: parse(r.sources, []).map((x) => x.url) })) });
    }
    if (p === "/api/drafts" && m === "POST") {
      const b = await req.json();
      // A draft with no failed gate and a QC score of AUTO_SCORE or more publishes itself; the rest wait for an editor.
      const gates = Array.isArray(b.qc?.gates) ? b.qc.gates : [];
      const auto = b.status !== "rejected_qc" && autoOk(gates);
      const status = b.status === "rejected_qc" ? "rejected_qc" : auto ? "published" : "pending_review";
      if (b.qc) b.qc.score = qcScore(gates);
      if (auto) markAuto(gates);
      let slug = String(b.slug || "story").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
      if (await env.DB.prepare("SELECT 1 FROM posts WHERE site=? AND slug=?").bind(b.site, slug).first()) slug += "-" + Date.now().toString(36).slice(-4);
      const r = await env.DB.prepare("INSERT INTO posts (site,slug,title,dek,status,created_at,published_at,data,qc,image_id,topic_key,sources,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(b.site, slug, b.title, b.dek, status, now(), status === "published" ? now() : null, JSON.stringify(b.data || {}), JSON.stringify(b.qc || {}), b.image_id || null, b.topic_key || "", JSON.stringify(b.sources || []), b.note || "").run();
      const id = r.meta.last_row_id;
      if (status === "published") { ctx.waitUntil(distribute(req, env, id)); ctx.waitUntil(queueBrief(env, id).catch(() => {})); }
      return json({ id, slug, status });
    }
    if (p === "/api/pending") {
      const { results } = await env.DB.prepare("SELECT id,site,title,dek,data,qc,image_id FROM posts WHERE status='pending_review' ORDER BY id").all();
      return json((results || []).map((r) => ({ ...r, data: parse(r.data, {}), qc: parse(r.qc, {}) })));
    }
    // A held draft gets a new image: swap gate 7, re-score, and publish it if it now clears every gate.
    const reimg = /^\/api\/drafts\/(\d+)\/image$/.exec(p);
    if (reimg && m === "POST") {
      const b = await req.json(), id = +reimg[1];
      const row = await env.DB.prepare("SELECT data,qc FROM posts WHERE id=? AND status='pending_review'").bind(id).first();
      if (!row) return json({ error: "not a pending draft" }, 404);
      const qc = parse(row.qc, {}), gates = Array.isArray(qc.gates) ? qc.gates : [];
      const i = gates.findIndex((g) => /^7 image/i.test(g.name || ""));
      if (i < 0 || !b.gate || !b.image_id) return json({ error: "need image_id and gate" }, 400);
      gates[i] = b.gate;
      const data = { ...parse(row.data, {}), ...(b.data || {}) };
      const auto = autoOk(gates);
      qc.score = qcScore(gates);
      if (auto) markAuto(gates);
      await env.DB.prepare(`UPDATE posts SET image_id=?, data=?, qc=?, updated_at=?${auto ? ", status='published', published_at=?" : ""} WHERE id=? AND status='pending_review'`)
        .bind(...[b.image_id, JSON.stringify(data), JSON.stringify(qc), now(), ...(auto ? [now()] : []), id]).run();
      if (auto) { ctx.waitUntil(distribute(req, env, id)); ctx.waitUntil(queueBrief(env, id).catch(() => {})); }
      return json({ id, score: qc.score, status: auto ? "published" : "pending_review" });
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
  if (p === "/admin/logout" && m === "POST") return new Response(null, { status: 303, headers: { location: "/admin", "set-cookie": "ab_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" } });
  const cb = p.match(/^\/admin\/social\/callback\/([a-z]+)$/);
  if (cb && m === "GET") {
    // The platform redirects here; the Strict admin cookie isn't sent on that hop, so connect.js checks signed state + a nonce cookie instead.
    const r = await connectCallback(req, env, cb[1]);
    return new Response(null, { status: 302, headers: { location: r.go, "cache-control": "no-store", ...(r.cookie ? { "set-cookie": r.cookie } : {}) } });
  }
  if (p === "/admin" || p.startsWith("/admin/")) {
    if (!(await adminOk(req, env))) return html(loginPage(), 401, { "x-robots-tag": "noindex" });
    const nf = () => html("Not found", 404);
    if (p === "/admin") return html(await adminHome(req, env));
    if (p === "/admin/traffic") return html(await adminTraffic(req, env));
    if (p === "/admin/rankings") return html(await adminRankings(req, env), 200, { "cache-control": "no-store" });
    if (p === "/admin/keywords") return html(await adminKeywords(req, env), 200, { "cache-control": "no-store" });
    if (p === "/admin/rankings/check" && m === "POST") {
      const last = (await q1(env, "SELECT MAX(at) at FROM gn_ranks"))?.at, wait = last ? Math.ceil(60 - (Date.now() - new Date(last)) / 1000) : 0;
      if (wait > 0) return json({ ok: false, wait }, 429);
      return json({ ok: true, n: (await rankCheck(env)) || 0 });
    }
    if (p === "/admin/traffic.json") return trafficJson(req, env);
    if (p === "/admin/queue") return html(await adminQueue(req, env));
    if (p === "/admin/sites" && m === "GET") return html(await adminSites(env));
    if (p === "/admin/subscribers") return html(await adminSubscribers(req, env));
    if (p === "/admin/subscribers.csv") return subscribersCsv(req, env);
    if (p === "/admin/inquiries") return html(await adminInquiries(env, url.searchParams.get("status") || "new"));
    const iq = p.match(/^\/admin\/inquiries\/(\d+)(?:\/(handled|spam|new))?$/);
    if (iq && !iq[2] && m === "GET") { const h = await adminInquiry(env, +iq[1]); return h ? html(h) : html("Not found", 404); }
    if (iq && iq[2] && m === "POST") {
      await inqReady(env);
      await env.DB.prepare("UPDATE inquiries SET status=? WHERE id=?").bind(iq[2], +iq[1]).run();
      return go(iq[2] === "new" ? `/admin/inquiries/${iq[1]}` : `/admin/inquiries?status=new`);
    }
    if (p === "/admin/opinion" && m === "GET") return html(await adminOpinion(env));
    if (p === "/admin/opinion" && m === "POST") {
      const r = await saveOpinion(env, await req.formData());
      if (r.err) return html(await adminOpinion(env, esc(r.err), r.v), 400);
      return new Response(null, { status: 303, headers: { location: `/admin/p/${r.id}` } });
    }
    if (p === "/admin/emails") return html(await adminEmails(req, env));
    if (p === "/admin/social") { const sq = new URL(req.url).searchParams; return html(await adminSocial(req, env, sq.get("msg") || "", sq.get("bad") === "1")); }
    const cm = p.match(/^\/admin\/social\/(connect|pick|form|disconnect)\/([a-z0-9]+)\/([a-z]+)$/);
    if (cm) {
      const [, act, sid, pf] = cm, site = await getSite(env, sid);
      if (!site || !PLATFORMS[pf]) return nf();
      if (act === "disconnect" && m !== "POST") return go("/admin/social");
      const r = act === "connect" ? await connectStart(req, env, sid, pf)
        : act === "pick" ? await connectPick(req, env, sid, pf)
        : act === "form" ? await connectForm(req, env, sid, pf, site.name)
        : await connectDisconnect(env, sid, pf);
      if (r.page) return html(await adminShell(env, "/admin/social", r.page.title, r.page.sub, r.page.inner), 200, { "cache-control": "no-store" });
      if (r.go) return new Response(null, { status: 303, headers: { location: r.go, ...(r.cookie ? { "set-cookie": r.cookie } : {}) } });
      return go(`/admin/social?msg=${encodeURIComponent(r.msg || "Done.")}${r.bad ? "&bad=1" : ""}`);
    }
    if (m === "POST" && p === "/admin/social/retry-failed") {
      await env.DB.prepare("UPDATE social_queue SET status='queued', attempts=0, error='', created_at=? WHERE status='failed'").bind(now()).run();
      return go("/admin/social?status=queued");
    }
    let sm = p.match(/^\/admin\/social\/(retry|skip)\/(\d+)$/);
    if (sm && m === "POST") {
      if (sm[1] === "retry") await env.DB.prepare("UPDATE social_queue SET status='queued', attempts=0, error='', created_at=? WHERE id=? AND status IN ('failed','held','skipped')").bind(now(), Number(sm[2])).run();
      else await env.DB.prepare("UPDATE social_queue SET status='skipped', error='Skipped by admin' WHERE id=? AND status IN ('queued','failed','held')").bind(Number(sm[2])).run();
      return go(req.headers.get("referer")?.includes("/admin/social") ? new URL(req.headers.get("referer")).pathname + new URL(req.headers.get("referer")).search : "/admin/social");
    }
    sm = p.match(/^\/admin\/social\/site\/([a-z0-9]+)(?:\/([a-z]+))?\/(on|off)$/);
    if (sm && m === "POST") {
      const [, id, pf, to] = sm;
      env = await withAccounts(env);
      const err = await setSocial(env, id, (cfg) => {
        if (!pf) { cfg.enabled = to === "on"; return ""; }
        if (!cfg.platforms[pf] || !PLATFORMS[pf]) return `${pf} is not a platform for ${id}.`;
        if (to === "on" && !creds(env, cfg, pf)) return `Connect ${SOCIAL_LABEL[pf] || pf} first.`;
        cfg.platforms[pf].on = to === "on";
        return "";
      });
      if (err === null) return nf();
      return err ? html(await adminSocial(req, env, err, true), 400) : go("/admin/social");
    }
    let em = p.match(/^\/admin\/s\/([a-z0-9]+)$/);
    if (em) { const h = await adminSite(req, env, em[1]); return h ? html(h) : nf(); }
    em = p.match(/^\/admin\/emails\/(\d+)$/);
    if (em) { const h = await adminEmail(req, env, Number(em[1])); return h ? html(h) : nf(); }
    em = p.match(/^\/admin\/emails\/(\d+)\/(send|discard)$/);
    if (em && m === "POST") {
      const id = Number(em[1]);
      const c = await env.DB.prepare("SELECT * FROM campaigns WHERE id=?").bind(id).first();
      if (!c) return nf();
      if (em[2] === "discard") { await env.DB.prepare("UPDATE campaigns SET status='discarded' WHERE id=? AND status='held'").bind(id).run(); return go("/admin/emails"); }
      if (c.status !== "held") return go(`/admin/emails/${id}`);
      const err = await sendCampaign(env, c);
      return err ? html(await adminEmail(req, env, id, err), 400) : go(`/admin/emails/${id}`);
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
        if (r.meta?.changes) { ctx.waitUntil(distribute(req, env, id)); ctx.waitUntil(queueBrief(env, id).catch(() => {})); }
      }
      if (act === "reject") await env.DB.prepare("UPDATE posts SET status='rejected', updated_at=? WHERE id=? AND status='pending_review'").bind(now(), id).run();
      if (act === "unpublish") await env.DB.prepare("UPDATE posts SET status='pending_review', updated_at=? WHERE id=? AND status='published'").bind(now(), id).run();
      return new Response(null, { status: 303, headers: { location: req.headers.get("referer")?.includes("/admin/p/") && act !== "reject" ? `/admin/p/${id}` : "/admin/queue" } });
    }
    return html("Not found", 404);
  }

  // public
  if (p === "/subscribe" && m === "POST") {
    const f = await req.formData();
    const email = String(f.get("email") || "").trim().toLowerCase();
    const s = await getSite(env, String(f.get("site") || ""));
    const base = s ? siteBase(req, s) : "";
    const page = (h, p, code = 200) => html(shell({ s, title: h, noindex: true, body: `${s ? header(s, base) : ""}<main class="idx"><h1>${esc(h)}</h1>${p}</main>${s ? footer(s, base) : ""}` }), code);
    const back = '<p><a href="javascript:history.back()">Go back</a></p>';
    if (!s || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return page("That email address doesn't look right.", back, 400);
    if (isBot(f.get("hp_field")) || !(await ftOk(env, f.get("ft")))) return page("Check your email.", `<p class="dek">We sent a confirmation link to ${esc(email)}. Click it to finish signing up and get your free guide. It can take a few minutes and may land in spam.</p><p><a href="${esc(base)}/">Back to the news</a></p>`);
    if (!(await verifyTurnstile(env, f.get("cf-turnstile-response"), req.headers.get("cf-connecting-ip")))) return page("We couldn't check that you're human.", `<p class="dek">Please go back and try again.</p>${back}`, 403);
    const fix = suggestEmail(email);
    if (fix) {
      const keep = ["site", "form", "post", "topic", "ft"].map((k) => `<input type="hidden" name="${k}" value="${esc(f.get(k) || "")}">`).join("");
      return page("Did you mean this address?", `<p class="dek">You typed ${esc(email)}.</p><form method="post" action="/subscribe">${keep}<input type="hidden" name="email" value="${esc(fix)}"><input type="text" name="hp_field" value="" tabindex="-1" autocomplete="off" style="display:none">${tsBox(TS_KEY)}<button class="btn">Use ${esc(fix)}</button></form>${back}`, 400);
    }
    if (isDisposable(email) || !(await hasMail(email.slice(email.lastIndexOf("@") + 1)))) return page("That address can't receive our emails.", `<p class="dek">Please use an inbox you check, like your personal or work email.</p>${back}`, 400);
    const ip = req.headers.get("cf-connecting-ip") ? (await hmac(env, `ip|${req.headers.get("cf-connecting-ip")}`)).slice(0, 24) : null;
    if (ip && ((await q1(env, "SELECT COUNT(*) n FROM subscribers WHERE ip_hash=? AND created_at>?", ip, hourAgo()))?.n || 0) >= SIGNUP_IP_CAP
      || ((await q1(env, "SELECT COUNT(*) n FROM subscribers WHERE ip_hash=? AND created_at>?", ip, new Date(Date.now() - 86400000).toISOString()))?.n || 0) >= SIGNUP_IP_DAY_CAP)
      return page("Too many signups from this connection.", `<p class="dek">Please try again in an hour.</p>${back}`, 429);
    if (((await q1(env, "SELECT COUNT(*) n FROM subscribers WHERE site=? AND status='pending' AND created_at>?", s.id, hourAgo()))?.n || 0) >= SIGNUP_SITE_CAP)
      return page("Signups are busy right now.", `<p class="dek">Please try again in an hour.</p>${back}`, 429);
    ctx.waitUntil(startSignup(env, s, email, { source: cleanSource(f.get("form")), post: cleanPost(f.get("post")), topic: cleanTopic(f.get("topic"), deskNames(s)), ip }).catch(() => {}));
    return page("Check your email.", `<p class="dek">We sent a confirmation link to ${esc(email)}. Click it to finish signing up and get your free guide. It can take a few minutes and may land in spam.</p><p><a href="${esc(base)}/">Back to the news</a></p>`);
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
    if (rest === "q" && (s.id === "ld" || s.id === "ps")) return quotes(req, url);
    if (rest === "rates" && s.id === "ps") return rates(req);
    if (indexable(s) && url.hostname.endsWith(".workers.dev")) return Response.redirect(`${siteBase(req, s)}/${rest}`, 301);
    if (mm[2] === undefined) return Response.redirect(`${url.origin}/news/${s.id}/`, 301);
    if (rest === "") {
      const page = Math.min(500, Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1));
      if (url.searchParams.get("partial") === "1") return html(await renderIndex(req, env, s, page, true), 200, { "x-robots-tag": "noindex" });
      return html((await renderIndex(req, env, s, page)).replace("</body>", `${BEACON(s)}</body>`), 200, robots);
    }
    if (rest === "feed.xml") return renderFeed(req, env, s);
    if (rest === "favicon.svg" || rest === "favicon.ico") return new Response(favicon(s), { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
    if (rest === "editor" && s.editor) return html(shell({ s, title: `About the editor, ${s.editor} | ${s.name}`, desc: `${s.editor} is the pen name of the independent editor who runs ${s.name} News.`, canonical: `${siteBase(req, s)}/editor`, head: editorLd(s, siteBase(req, s)), body: await editorPage(req, env, s, siteBase(req, s)), noindex: !indexable(s) }).replace("</body>", `${BEACON(s)}</body>`), 200, robots);
    const tm = rest.match(/^topic\/([a-z0-9-]+)$/);
    if (tm) {
      const base = siteBase(req, s), tp = await topicPage(req, env, s, base, tm[1]);
      if (!tp) return html(shell({ s, title: "Topic not found", body: `${header(s, base)}<main class="idx"><h1>Topic not found</h1><p><a href="${esc(base)}/">See the latest news</a></p></main>`, noindex: true }), 404);
      return html(shell({ s, title: `${tp.name} news | ${s.name}`, desc: tp.desc, canonical: `${base}/topic/${tm[1]}`, head: collectionLd(s, base, `${base}/topic/${tm[1]}`, `${tp.name} news`, tp.desc, tp.rows), body: tp.body, noindex: !indexable(s) || tp.thin }).replace("</body>", `${BEACON(s)}</body>`), 200, robots);
    }
    if (rest === "search") {
      const base = siteBase(req, s), q = (url.searchParams.get("q") || "").trim().slice(0, 80);
      const rows = q ? await searchRows(env, s.id, q) : [];
      return html(shell({ s, title: q ? `${q} — search | ${s.name}` : `Search | ${s.name}`, desc: `Search ${s.name} News.`, noindex: true, body: `${header(s, base)}${searchBody({ esc, base, q, rows, when: (d) => fmtET(d) })}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, { "x-robots-tag": "noindex" });
    }
    if (s.id === "cr" && rest === "ticker.json") { // header ticker + market overview: CoinLore (keyless), edge-cached 60s
      const cache = caches.default, key = new Request(url.origin + url.pathname);
      const hit = await cache.match(key); if (hit) return hit;
      const data = await tickerData();
      const ok = Object.keys(data.p).length > 0;
      const res = new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": ok ? "public, max-age=60" : "no-store", "access-control-allow-origin": "*" } });
      if (ok) ctx?.waitUntil?.(cache.put(key, res.clone()));
      return res;
    }
    if (s.id === "cr" && rest === "bloom.json") {
      const cache = caches.default, key = new Request(url.origin + url.pathname + "?v=2");
      ctx?.waitUntil?.(maybeCrawl(env).catch(() => {}).then(() => snapshot(env)).catch(() => {})); // backstop crawl; claims at most one run per 10 min; then the hourly Compass snapshot
      const hit = await cache.match(key); if (hit) return hit;
      const data = await bloomData(env), age = !data.coins.length ? 0 : data.complete ? 300 : 60; // never cache an empty list
      const res = new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": age ? `public, max-age=${age}` : "no-store", "access-control-allow-origin": "*" } });
      if (age) ctx?.waitUntil?.(cache.put(key, res.clone()));
      return res;
    }
    if (s.id === "cr" && rest === "coin-chart.json") {
      const sym = String(url.searchParams.get("s") || "").toUpperCase(), r = String(url.searchParams.get("r") || "").toLowerCase();
      if (!COINS.some((c) => c[0] === sym) || !CHART_RANGES[r]) return new Response(JSON.stringify({ error: "bad request" }), { status: 400, headers: { "content-type": "application/json" } });
      return edgeCached(req, `cc/${sym}/${r}`, CHART_RANGES[r][2], () => coinChart(sym, r));
    }
    if (s.id === "cr" && rest === "1099-da") {
      const base = siteBase(req, s);
      const signup = nlForm(s, "", "Get the free Form 1099-DA Checklist", "Every step for checking your form and filling in Form 8949, plus the CryptoBorne Brief. Free, unsubscribe any time.", [], { form: "1099-da" });
      return html(shell({ s, title: `Will I get a Form 1099-DA? Free crypto tax checker | ${s.name}`, desc: "Answer four questions to see if a crypto broker will send you a Form 1099-DA, what it shows, and which Form 8949 box each sale goes in. Sourced from IRS pages.", canonical: `${base}/1099-da`, noindex: !indexable(s), body: `${header(s, base)}${daBody({ esc, base, signup })}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, { ...robots, "cache-control": "public, max-age=300" });
    }
    if (s.id === "cr" && rest === "bloom") {
      const base = siteBase(req, s);
      return html(shell({ s, title: `Market Bloom: the whole crypto market in one picture | ${s.name}`, desc: "Every cryptocurrency CoinLore tracks, drawn as one spiral: sized by market cap, coloured by 1h, 24h or 7-day move. Zoom in to find any coin.", canonical: `${base}/bloom`, noindex: !indexable(s), body: `${header(s, base)}${bloomBody({ esc, base })}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, { ...robots, "cache-control": "public, max-age=300" });
    }
    if (s.id === "cr" && rest === "compass-history.json") {
      const data = await historyData(env).catch(() => ({ rows: [] }));
      return new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "public, max-age=600", "access-control-allow-origin": "*" } });
    }
    if (s.id === "cr" && rest === "compass") {
      const base = siteBase(req, s);
      return html(shell({ s, title: `Market Compass: where crypto money is right now | ${s.name}`, desc: "Every cryptocurrency placed by its 7-day trend and its move today, so you can see at a glance how much of the market is leading, fading, lagging or reviving.", canonical: `${base}/compass`, noindex: !indexable(s), body: `${header(s, base)}${compassBody({ esc, base })}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, { ...robots, "cache-control": "public, max-age=300" });
    }
    if (s.id === "cr" && (rest === "prices" || rest === "convert" || rest === "learn")) {
      const base = siteBase(req, s), canonical = `${base}/${rest}`;
      const local = Object.fromEntries(COINS.map((c) => [c[0].toLowerCase(), c[2]]));
      const page = rest === "learn" ? { title: `Crypto glossary: ${s.name} Learn`, desc: "Plain-English definitions of the crypto terms in the news, from airdrops and ETFs to staking and stablecoins.", head: learnLd(s, base), main: learnBody({ esc, base, s }) }
        : rest === "prices" ? { title: `Crypto prices today: top 100 coins by market cap | ${s.name}`, desc: "Live prices for the 100 largest cryptocurrencies, with 1h, 24h and 7-day moves, market cap, volume and 7-day charts.", main: pricesBody({ esc, base, md: await marketData(env), local }) }
        : { title: `Crypto to USD converter | ${s.name}`, desc: "Convert bitcoin, ether and the top 100 cryptocurrencies to US dollars and back at the latest price.", main: convertBody({ esc, base, md: await marketData(env) }) };
      return html(shell({ s, title: page.title, desc: page.desc, canonical, head: page.head || "", noindex: !indexable(s), body: `${header(s, base)}${page.main}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, { ...robots, "cache-control": "public, max-age=60" });
    }
    if (rest === "guide") {
      const base = siteBase(req, s), m = MAGNETS[s.id];
      if (m?.url) return Response.redirect(m.url, 302);
      if (m) return html(shell({ s, title: `${m.title} | ${s.name}`, desc: `A free guide from ${s.name}: ${m.pitch}.`, noindex: true, body: `${header(s, base)}${guideBody(s, m, nlForm(s, "", `Get the ${s.name} Brief`, `The day's ${s.beat}, with sources on every story.`, [], { form: "guide" }))}${s.id === "cr" ? `<p class="gd" style="text-align:center;margin:0 auto 40px">Not sure a 1099-DA applies to you? <a href="${esc(base)}/1099-da">Try the free 1099-DA checker</a>.</p>` : ""}${footer(s, base)}` }).replace("</body>", `${BEACON(s)}</body>`), 200, robots);
    }
    const legal = { about: [aboutPage, `About ${s.name} News`, `How ${s.name} News reports ${s.beat}: sources, editing and corrections.`], privacy: [privacyPage, `Privacy policy | ${s.name}`, `What ${s.name} News collects and why.`], terms: [termsPage, `Terms of use | ${s.name}`, `Terms for reading and using ${s.name} News.`], "editorial-policy": [editorialPage, `Editorial policy | ${s.name}`, `How ${s.name} News sources, writes, checks and corrects its stories, and how it handles AI and conflicts of interest.`], "ads-disclosure": [adsPage, `Advertising disclosure | ${s.name}`, `How ${s.name} News is funded and how ads are labeled and kept apart from the news.`], "risk-disclaimer": [riskPage, `Risk disclaimer | ${s.name}`, `${s.name} News is not financial advice. Read the risks before acting on anything here.`] }[rest];
    if (legal) { const base = siteBase(req, s); return html(shell({ s, title: legal[1], desc: legal[2], canonical: `${base}/${rest}`, body: legal[0](s, base), noindex: !indexable(s) }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    const stk = s.id === "ld" && STK_CO.find((c) => c[2] === rest);
    if (stk) { const base = siteBase(req, s), sp = await stockPage(req, env, s, base, stk); return html(shell({ s, title: `${stk[1]} (${stk[0]}) stock news | ${s.name}`, desc: sp.dek, canonical: `${base}/${rest}`, head: sp.head, body: sp.body, noindex: !indexable(s) || sp.thin }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    const coin = s.id === "cr" && COINS.find((c) => c[2] === rest);
    if (coin) { const base = siteBase(req, s), cp = await coinPage(req, env, s, base, coin); return html(shell({ s, title: `${coin[1]} (${coin[0]}) price, chart and news | ${s.name}`, desc: cp.dek, canonical: `${base}/${rest}`, head: cp.head, body: cp.body, noindex: !indexable(s) || cp.thin }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    const desk = deskByslug(s, rest);
    if (desk) { const base = siteBase(req, s); return html(shell({ s, title: `${desk[0]} news | ${s.name}`, desc: (DESK_DEK[s.id] || {})[desk[0]] || `The latest ${desk[0]} stories from ${s.name} News.`, canonical: `${base}/${rest}`, ...(await deskPage(req, env, s, base, desk[0])), noindex: !indexable(s) }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    if (rest === "opinion" && OPINION_SITES.has(s.id)) { const base = siteBase(req, s); return html(shell({ s, title: `Opinion | ${s.name}`, desc: `Signed opinion columns on ${s.beat || "crypto"}. The views are the authors' own.`, canonical: `${base}/opinion`, ...(await opinionPage(req, env, s, base)), noindex: !indexable(s) }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    if (rest === "advertise") { const base = siteBase(req, s); return html(shell({ s, title: `Advertise with ${s.name}`, desc: `Display, sponsored content and newsletter advertising on ${s.name}.`, canonical: `${base}/advertise`, body: await advertisePage(s, base, env), noindex: !indexable(s) }).replace("</body>", `${BEACON(s)}</body>`), 200, robots); }
    if (rest === "contribute") {
      const base = siteBase(req, s);
      if (m !== "POST") return html(shell({ s, title: `Write for or advertise with ${s.name}`, body: contributePage(s, base, url.searchParams.get("kind"), "", url.searchParams.get("format") || "") }), 200, robots);
      const f = await req.formData();
      const g = (k, n) => String(f.get(k) || "").trim().slice(0, n);
      const kind = g("kind", 10) === "ad" ? "ad" : "article", email = g("email", 200).toLowerCase(), name = g("name", 120), fmt = AD_FORMATS[g("format", 20)], msg = g("message", 5000) && (kind === "ad" && fmt ? `[${fmt}] ` : "") + g("message", 5000);
      if (g("website", 10)) return html(shell({ s, title: "Thanks", noindex: true, body: `${header(s, base)}<main class="idx"><h1>Thanks, we got it.</h1></main>${footer(s, base)}` }));
      if (!(await verifyTurnstile(env, f.get("cf-turnstile-response"), req.headers.get("cf-connecting-ip")))) return html(shell({ s, title: "Please try again", noindex: true, body: contributePage(s, base, kind, "We couldn't check that you're human. Please try again.") }), 403);
      if (!name || !msg || !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return html(shell({ s, title: "Check the form", noindex: true, body: contributePage(s, base, kind, "Please add your name, a valid email and a message.") }), 400);
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS inquiries (id INTEGER PRIMARY KEY, site TEXT, kind TEXT, name TEXT, email TEXT, company TEXT, link TEXT, message TEXT, created_at TEXT)").run();
      await inqReady(env);
      const company = g("company", 160), link = g("link", 400);
      const status = inqLooksSpam({ name, company, link, message: msg }) ? "spam" : "new";
      await env.DB.prepare("INSERT INTO inquiries (site,kind,name,email,company,link,message,created_at,status) VALUES (?,?,?,?,?,?,?,?,?)").bind(s.id, kind, name, email, company, link, msg, now(), status).run();
      return html(shell({ s, title: "Thanks, the editor has it", noindex: true, body: `${header(s, base)}<main class="idx"><span class="eyebrow">Received</span><h1>Thanks, ${esc(name.split(" ")[0])}. The editor has it.</h1><p class="dek">We read every ${kind === "ad" ? "advertising request" : "pitch"} and reply to ${esc(email)} if it's a fit.</p><p><a href="${esc(base)}/">Back to the news</a></p></main>${footer(s, base)}` }));
    }
    if (rest === "news-sitemap.xml") return renderNewsSitemap(req, env, s);
    const post = await env.DB.prepare("SELECT * FROM posts WHERE site=? AND slug=? AND status='published'").bind(s.id, rest).first();
    if (!post) return html(shell({ s, title: "Story not found", body: `${header(s, siteBase(req, s))}<main class="idx"><h1>Story not found</h1><p><a href="${esc(siteBase(req, s))}/">See the latest news</a></p></main>`, noindex: true }), 404);
    // related stories share the headline's words, so internal links point at the same keyword cluster
    const related = topical(post, (await env.DB.prepare("SELECT id,slug,title,image_id,published_at FROM posts WHERE site=? AND status='published' AND id<>? ORDER BY published_at DESC LIMIT 150").bind(s.id, post.id).all()).results);
    const next = await env.DB.prepare("SELECT slug,title FROM posts WHERE site=? AND status='published' AND published_at<? ORDER BY published_at DESC LIMIT 1").bind(s.id, post.published_at).first();
    const tmap = await topicMap(env, s), ptags = (() => { try { return JSON.parse(post.data).tags || []; } catch { return []; } })();
    const topics = [...new Set(ptags.map(tagSlug))].filter((k) => (tmap.get(k)?.rows.length || 0) >= TOPIC_MIN).map((k) => [k, tmap.get(k)]);
    return html(renderArticle(req, s, post, related, { next, topics, prompt: true }).replace("</body>", `${BEACON(s)}</body>`), 200, robots);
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
    catch (e) { console.error("handler error", new URL(req.url).pathname, String(e?.message || e)); return json({ error: String(e?.message || e) }, 500); }
  },
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(rankCheck(env));
    ctx.waitUntil(dispatchCycle(env).catch(() => {}));
    ctx.waitUntil(autoPublishHeld(env, ctx).catch(() => {}));
    ctx.waitUntil(kwSweep(env).catch(() => {}));
    ctx.waitUntil(stallAlert(env).catch((e) => console.error("stallAlert", String(e?.message || e))));
    // Drafts nobody reviewed (or re-imaged) within 24h are stale news: set them aside so the queue stays current.
    ctx.waitUntil(env.DB.prepare("UPDATE posts SET status='rejected', note='Set aside: not reviewed within 24h', updated_at=? WHERE status='pending_review' AND COALESCE(updated_at, created_at) < ?")
      .bind(now(), new Date(Date.now() - 864e5).toISOString()).run().catch(() => {}));
    ctx.waitUntil(sendPendingConfirms(env).catch(() => {}).then(() => sendHeld(env, "welcome")).then(() => sendHeld(env, "brief")).catch(() => {}));
    ctx.waitUntil(crawlMarket(env).catch(() => {}).then(() => snapshot(env)).catch(() => {}));
    ctx.waitUntil(refreshDue(env).catch(() => {}).then(() => processSocial(env)).catch(() => {}));
  },
};
