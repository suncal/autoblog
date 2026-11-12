// CryptoBorne coin pages: price chart, key stats, a coin-to-USD converter and an FAQ.
// Stats: CoinLore (price, market cap, volume, supply), Coinbase Exchange (24h range) and Kraken daily candles
// (52-week range, 7d/30d/1y change). The chart comes from Kraken candles, with Coinbase Exchange as a fallback.
// All free and keyless; every figure on the page names its source.
import { usd, big } from "./crypto.js";

export const KRAKEN = { BTC: "XBTUSD", ETH: "ETHUSD", SOL: "SOLUSD", XRP: "XRPUSD", BNB: "BNBUSD", DOGE: "XDGUSD", ADA: "ADAUSD", AVAX: "AVAXUSD", LINK: "LINKUSD", LTC: "LTCUSD", DOT: "DOTUSD" };
export const COINLORE = { BTC: 90, ETH: 80, XRP: 58, BNB: 2710, SOL: 48543, DOGE: 2, ADA: 257, AVAX: 44883, LINK: 2751, DOT: 45219 }; // Litecoin isn't listed on CoinLore
// range -> [Kraken candle minutes, span seconds, edge-cache seconds, Coinbase fallback candle seconds]
export const RANGES = { "1d": [15, 864e2, 300, 900], "1w": [60, 6048e2, 900, 3600], "1m": [240, 2592e3, 3600, 21600], "1y": [1440, 31536e3, 21600, 86400] };
const UA = { "user-agent": "Mozilla/5.0 (compatible; CryptoBorne/1.0)", accept: "application/json" };
const num = (v) => (v == null || v === "" || !isFinite(+v) ? null : +v);
const DAY = 86400;

async function getJson(fetcher, u) {
  const r = await fetcher(u, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} ${u}`);
  return r.json();
}

// Kraken OHLC rows: [time, open, high, low, close, vwap, volume, count], oldest first, at most 720 per call.
// The result key varies by pair (XXBTZUSD, SOLUSD...), so take the one that isn't "last".
async function kraken(fetcher, sym, minutes, since) {
  const j = await getJson(fetcher, `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN[sym]}&interval=${minutes}${since ? `&since=${since}` : ""}`);
  if (j?.error?.length) throw new Error(String(j.error[0]));
  const k = Object.keys(j?.result || {}).find((x) => x !== "last");
  return k && Array.isArray(j.result[k]) ? j.result[k].map((r) => [+r[0], +r[2], +r[3], +r[4]]).filter((r) => r.every(isFinite)) : []; // [t, high, low, close]
}

export async function coinStats(sym, { fetcher = fetch, now = Date.now() } = {}) {
  if (!KRAKEN[sym]) return null;
  const [l, c, k] = await Promise.allSettled([
    COINLORE[sym] ? getJson(fetcher, `https://api.coinlore.net/api/ticker/?id=${COINLORE[sym]}`) : Promise.reject(new Error("not listed")),
    getJson(fetcher, `https://api.exchange.coinbase.com/products/${sym}-USD/stats`),
    kraken(fetcher, sym, 1440),
  ]);
  const t = l.status === "fulfilled" && Array.isArray(l.value) ? l.value[0] : null, cl = num(t?.price_usd) ? t : null;
  const cb = c.status === "fulfilled" && num(c.value?.last) ? c.value : null;
  const days = k.status === "fulfilled" ? k.value : [];
  if (!cl && !cb && !days.length) return null;
  const end = Math.floor(now / 1000), last = days.at(-1)?.[3] ?? null;
  const ago = (n) => { let r = null; for (const d of days) if (d[0] <= end - n * DAY) r = d; return r && end - n * DAY - r[0] < 3 * DAY ? r[3] : null; }; // close n days back, if Kraken has it
  const pct = (old) => (old && last ? (last / old - 1) * 100 : null);
  const yr = days.filter((d) => d[0] >= end - 365 * DAY), full = days.length && days[0][0] <= end - 364 * DAY;
  const price = num(cl?.price_usd) ?? num(cb?.last) ?? last;
  const lo = num(cb?.low), hi = num(cb?.high), cbOpen = num(cb?.open);
  const max = num(cl?.msupply);
  return {
    sym, price, cap: num(cl?.market_cap_usd) || null, vol: num(cl?.volume24) || null,
    ch: { d1: num(cl?.percent_change_24h) ?? (cb && cbOpen ? (num(cb.last) / cbOpen - 1) * 100 : null), d7: pct(ago(7)), d30: pct(ago(30)), y1: pct(ago(365)) },
    hi52: yr.length ? Math.max(...yr.map((d) => d[1])) : null, lo52: yr.length ? Math.min(...yr.map((d) => d[2])) : null, full52: !!full,
    circ: num(cl?.csupply) || null, total: num(cl?.tsupply) || null, max: max || null,
    lo: lo && hi ? lo : null, hi: lo && hi ? hi : null,
    at: new Date(now).toISOString(), src: { coinlore: !!cl, coinbase: !!cb, kraken: days.length > 0 }, fetched: new Date(now).toISOString(),
  };
}

// Kraken candles first; Coinbase Exchange candles ([time, low, high, open, close, volume], newest first, 300 per call) if Kraken fails.
export async function coinChart(sym, range, { fetcher = fetch, now = Date.now() } = {}) {
  const R = RANGES[range];
  if (!KRAKEN[sym] || !R) return null;
  const end = Math.floor(now / 1000), start = end - R[1], at = new Date(now).toISOString();
  try {
    const pts = (await kraken(fetcher, sym, R[0], start - R[0] * 60)).filter((r) => r[0] >= start).map((r) => [r[0], r[3]]);
    if (pts.length >= 2) return { s: sym, r: range, pts, src: "Kraken", at };
  } catch {}
  const g = R[3], windows = [];
  for (let a = start; a < end; a += g * 300) windows.push([a, Math.min(end, a + g * 300)]);
  const parts = await Promise.all(windows.map(([a, b]) => getJson(fetcher, `https://api.exchange.coinbase.com/products/${sym}-USD/candles?granularity=${g}&start=${new Date(a * 1000).toISOString()}&end=${new Date(b * 1000).toISOString()}`).catch(() => [])));
  const seen = new Map();
  for (const rows of parts) for (const r of Array.isArray(rows) ? rows : []) if (r[0] >= start && isFinite(r[4])) seen.set(r[0], +r[4]);
  const pts = [...seen].sort((a, b) => a[0] - b[0]);
  return pts.length >= 2 ? { s: sym, r: range, pts, src: "Coinbase Exchange", at } : null;
}

const utc = (iso) => (iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "");
const day = (iso) => { if (!iso) return ""; const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }); };
const units = (n) => { if (n == null) return "—"; for (const [v, u] of [[1e12, " trillion"], [1e9, " billion"], [1e6, " million"]]) if (n >= v) return `${(n / v).toFixed(2)}${u}`; return Math.round(n).toLocaleString("en-US"); };
const chg = (n) => (n == null ? `<i>—</i>` : `<i class="${n >= 0 ? "up" : "dn"}">${n >= 0 ? "+" : ""}${n.toFixed(2)}%</i>`);
const CL = () => `<a href="https://www.coinlore.com/" rel="nofollow noopener" target="_blank">CoinLore</a>`;
const KR = (sym) => `<a href="https://www.kraken.com/prices" rel="nofollow noopener" target="_blank">Kraken</a>`;
const SRC = (st) => (st.src.coinlore ? "CoinLore" : st.src.coinbase ? "Coinbase Exchange" : "Kraken");
const SRCA = (st, sym) => (st.src.coinlore ? CL() : st.src.coinbase ? CB(sym) : KR(sym));
const CB = (sym) => `<a href="https://exchange.coinbase.com/trade/${sym}-USD" rel="nofollow noopener" target="_blank">Coinbase Exchange</a>`;

// The FAQ: plain text answers, so the visible copy and the FAQPage JSON-LD say exactly the same thing.
export function coinFaq({ name, sym, blurb, st, base = "" }) {
  const f = [[`What is ${name}?`, blurb]];
  if (st?.price != null) f.push([`What is the price of ${name} today?`, `${name} was ${usd(st.price)} as of ${utc(st.at || st.fetched)}, according to ${SRC(st)}.${st.ch?.d1 != null ? ` That is ${st.ch.d1 >= 0 ? "up" : "down"} ${Math.abs(st.ch.d1).toFixed(2)}% over 24 hours.` : ""} Prices move every second, so check the live price at the top of this page.`]);
  if (st?.hi52 != null) f.push([`What is ${name}'s 52-week high and low?`, `Over the ${st.full52 ? "past 52 weeks" : "period Kraken has listed it in the past year"}, ${name} traded between ${usd(st.lo52)} and ${usd(st.hi52)} on Kraken, based on daily candles as of ${utc(st.at)}.`]);
  if (st?.cap != null) f.push([`What is ${name}'s market cap?`, `${name}'s market capitalisation was ${big(st.cap)} as of ${utc(st.at)}, according to CoinLore. Market cap is the price multiplied by the number of coins in circulation.`]);
  if (st?.circ != null) f.push([`How many ${sym} are there?`, `About ${units(st.circ)} ${sym} are in circulation, according to CoinLore as of ${utc(st.at)}. ${st.max ? `The maximum supply is ${units(st.max)} ${sym}.` : `CoinLore lists no maximum supply for ${sym}.`}`]);
  f.push([`Should I buy ${name}?`, `We can't tell you that. ${name} is volatile and you can lose all of the money you put in. CryptoBorne reports the news; we don't make price predictions or recommend buying, selling or holding any asset. Read our risk disclaimer and talk to a licensed professional before you invest.`]);
  return f;
}

export function faqLd(faq, url) {
  return `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "FAQPage", url, mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) }).replace(/</g, "\\u003c")}</script>`;
}

// Everything between the live price strip and the news list.
export function coinPanel({ esc, base, name, sym, st, faq }) {
  const b = esc(base), row = (k, v, sub = "") => `<div><dt>${k}</dt><dd>${v}${sub ? `<small>${sub}</small>` : ""}</dd></div>`;
  const bar = (lo, hi) => { const w = hi - lo, at = w > 0 && st.price != null ? Math.max(0, Math.min(100, ((st.price - lo) / w) * 100)) : 50; return `<span class="mo-bar" aria-hidden="true"><span style="left:${at.toFixed(1)}%"></span></span>`; };
  const range = st?.lo != null ? `${usd(st.lo)} – ${usd(st.hi)}${bar(st.lo, st.hi)}` : "—";
  const stats = st ? `<section class="cs" aria-labelledby="cs-h"><h2 class="kick" id="cs-h">${esc(name)} key stats</h2><dl>
${row("Market cap", big(st.cap))}${row("24h trading volume", big(st.vol))}${row("24h range", range, "Coinbase Exchange")}
${row("52-week range", st.hi52 != null ? `${usd(st.lo52)} – ${usd(st.hi52)}${bar(st.lo52, st.hi52)}` : "—", st.full52 ? "Kraken daily" : st.hi52 != null ? "Kraken, since listing" : "")}
${row("Circulating supply", st.circ != null ? `${units(st.circ)} ${sym}` : "—")}${row("Max supply", st.max ? `${units(st.max)} ${sym}` : st.src.coinlore ? "None listed" : "—")}
${row("Price change", `<span class="cs-ch"><span>7d ${chg(st.ch.d7)}</span><span>30d ${chg(st.ch.d30)}</span><span>1y ${chg(st.ch.y1)}</span></span>`)}</dl>
<p class="mo-src">${st.src.coinlore ? `Market cap, volume and supply: ${CL()}. ` : `Market cap and supply aren't available for ${sym} from our free sources. `}24h range: ${CB(sym)}. 52-week range and 7d/30d/1y change: ${KR(sym)} daily candles. Updated ${esc(utc(st.at || st.fetched))}; figures refresh every few minutes.</p></section>` : `<p class="mo-src">Key stats are unavailable right now. Check back in a few minutes.</p>`;
  const conv = st?.price != null ? `<section class="cv" aria-labelledby="cv-h" data-p="${st.price}"><h2 class="kick" id="cv-h">${sym} to USD converter</h2>
<div class="cv-row"><label><span>${sym}</span><input type="number" inputmode="decimal" min="0" step="any" value="1" data-k="c" aria-label="Amount in ${sym}"></label><span class="cv-eq" aria-hidden="true">=</span><label><span>USD</span><input type="number" inputmode="decimal" min="0" step="any" value="${Number(st.price.toPrecision(8))}" data-k="u" aria-label="Amount in US dollars"></label></div>
<p class="mo-src">At ${usd(st.price)} per ${sym} (${SRCA(st, sym)}, ${esc(utc(st.at || st.fetched))}). For information only; exchanges quote their own prices and fees. <a href="${b}/convert">More conversions</a></p></section>` : "";
  const chart = `<section class="cc" data-s="${sym}" data-u="${b}/coin-chart.json" aria-labelledby="cc-h"><div class="cc-top"><h2 class="kick" id="cc-h">${esc(name)} price chart</h2><div class="cc-r" role="group" aria-label="Chart range">${Object.keys(RANGES).map((r, i) => `<button type="button" data-r="${r}" aria-pressed="${i === 0}">${r.toUpperCase()}</button>`).join("")}</div></div>
<p class="cc-ch" aria-live="polite">Loading…</p><div class="cc-box"><svg viewBox="0 0 600 220" preserveAspectRatio="none" role="img" aria-label="${esc(name)} price chart"></svg><div class="cc-tip" hidden></div></div>
<p class="mo-src">USD price from ${KR(sym)} candles (${CB(sym)} if Kraken is unavailable). Past prices don't predict future ones.</p></section>`;
  const faqHtml = `<section class="faq" aria-labelledby="faq-h"><h2 class="kick" id="faq-h">${esc(name)} FAQ</h2>${faq.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}<p class="mo-src"><a href="${b}/risk-disclaimer">Risk disclaimer</a> · <a href="${b}/editorial-policy">Editorial policy</a></p></section>`;
  return { top: `${chart}<div class="coin-g">${stats}${conv}</div>`, faq: faqHtml, script: `<script>${COIN_JS}</script>` };
}

// Browser code, kept as a plain string so nothing from module scope leaks in.
export const COIN_JS = `(function(){
var w=document.querySelector('.cc');if(!w)return;
var svg=w.querySelector('svg'),tip=w.querySelector('.cc-tip'),ch=w.querySelector('.cc-ch'),bt=w.querySelectorAll('[data-r]'),NS='http://www.w3.org/2000/svg',W=600,H=220,P=8,pts=[],cur='1d',seq=0;
var LBL={'1d':'past 24 hours','1w':'past week','1m':'past month','1y':'past year'};
function $(n){return '$'+(n>=1000?n.toLocaleString('en-US',{maximumFractionDigits:0}):n>=1?n.toFixed(2):n>=0.01?n.toFixed(4):n.toPrecision(4))}
function when(t){var d=new Date(t*1000);return cur==='1d'?d.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}):d.toLocaleDateString([], {month:'short',day:'numeric',year:cur==='1y'?'numeric':undefined})+(cur==='1w'?' '+d.toLocaleTimeString([], {hour:'numeric'}):'')}
function el(n,a){var e=document.createElementNS(NS,n);for(var k in a)e.setAttribute(k,a[k]);return e}
function xy(i,lo,hi){return[i/(pts.length-1)*W,P+(hi===lo?.5:(hi-pts[i][1])/(hi-lo))*(H-2*P)]}
function draw(){
  svg.textContent='';var lo=Infinity,hi=-Infinity;pts.forEach(function(p){if(p[1]<lo)lo=p[1];if(p[1]>hi)hi=p[1]});
  var a=pts[0][1],z=pts[pts.length-1][1],up=z>=a,d='';
  for(var i=0;i<pts.length;i++){var c=xy(i,lo,hi);d+=(i?'L':'M')+c[0].toFixed(1)+' '+c[1].toFixed(1)}
  w.classList.toggle('dn',!up);
  svg.appendChild(el('path',{d:d+'L'+W+' '+H+'L0 '+H+'Z',class:'cc-a'}));
  svg.appendChild(el('path',{d:d,class:'cc-l','vector-effect':'non-scaling-stroke'}));
  svg.appendChild(el('line',{class:'cc-x',x1:0,x2:0,y1:0,y2:H,'vector-effect':'non-scaling-stroke',visibility:'hidden'}));
  var pc=(z-a)/a*100;ch.innerHTML='<b>'+$(z)+'</b> <i class="'+(up?'up':'dn')+'">'+(up?'+':'')+pc.toFixed(2)+'%</i> <span>'+LBL[cur]+' · high '+$(hi)+' · low '+$(lo)+'</span>';
  svg._lo=lo;svg._hi=hi;
}
function load(r){
  cur=r;var my=++seq;bt.forEach(function(b){b.setAttribute('aria-pressed',b.dataset.r===r)});w.classList.add('ld');tip.hidden=true;
  fetch(w.dataset.u+'?s='+w.dataset.s+'&r='+r).then(function(x){return x.ok?x.json():null}).then(function(d){
    if(my!==seq)return;w.classList.remove('ld');
    if(!d||!d.pts||d.pts.length<2){svg.textContent='';ch.textContent='The chart is unavailable right now. Try again in a minute.';return}
    pts=d.pts;draw();
  }).catch(function(){if(my===seq){w.classList.remove('ld');ch.textContent='The chart is unavailable right now. Try again in a minute.'}});
}
function hover(e){
  if(pts.length<2)return;var r=svg.getBoundingClientRect(),cx=(e.touches?e.touches[0].clientX:e.clientX)-r.left,f=Math.max(0,Math.min(1,cx/r.width)),i=Math.round(f*(pts.length-1)),c=xy(i,svg._lo,svg._hi),ln=svg.querySelector('.cc-x');
  ln.setAttribute('x1',c[0]);ln.setAttribute('x2',c[0]);ln.setAttribute('visibility','visible');
  tip.hidden=false;tip.innerHTML='<b>'+$(pts[i][1])+'</b>'+when(pts[i][0]);
  var tx=i/(pts.length-1)*r.width;tip.style.left=Math.max(0,Math.min(r.width-tip.offsetWidth,tx-tip.offsetWidth/2))+'px';tip.style.top=Math.max(0,c[1]/H*r.height-46)+'px';
}
function out(){tip.hidden=true;var ln=svg.querySelector('.cc-x');if(ln)ln.setAttribute('visibility','hidden')}
svg.addEventListener('mousemove',hover);svg.addEventListener('touchmove',hover,{passive:true});svg.addEventListener('touchstart',hover,{passive:true});svg.addEventListener('mouseleave',out);svg.addEventListener('touchend',out);
bt.forEach(function(b){b.addEventListener('click',function(){load(b.dataset.r)})});
load('1d');
var cv=document.querySelector('.cv');if(cv){var p=+cv.dataset.p,ic=cv.querySelector('[data-k=c]'),iu=cv.querySelector('[data-k=u]');
  function fx(n,dp){return n===''||!isFinite(n)?'':String(+(+n).toFixed(dp))}
  ic.addEventListener('input',function(){iu.value=ic.value===''?'':fx(ic.value*p,2)});
  iu.addEventListener('input',function(){ic.value=iu.value===''?'':fx(iu.value/p,8)});
  ic.dispatchEvent(new Event('input'));}
})();`;
