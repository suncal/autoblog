// Market Bloom: every coin CoinLore tracks (~15,000), drawn as one golden-angle spiral (largest at the centre).
// Source is CoinLore's free, keyless API (CoinGecko's free tier answers 429 to Cloudflare's IPs, so it can't feed this).
// The full list is ~150 pages of 100 coins; the 30-minute cron fetches the top 1,000 (pages 1-10) every run plus a batch
// of rotating tail pages, so the whole market refreshes every few hours with no outside help. Each page keeps its own fetch time, and the page
// shows those times instead of pretending the whole market was fetched at once. Nothing is estimated or filled in.

const CL = "https://api.coinlore.net/api";
const UA = { accept: "application/json", "user-agent": "CryptoBorne/1.0 (+https://cryptoborne.com)" };
export const PER = 100, HEAD = 10;

const sig = (n, d = 6) => (n == null || !isFinite(n) ? null : Number(Number(n).toPrecision(d)));
const r2 = (n) => (n == null || !isFinite(n) ? null : Math.round(n * 100) / 100);

// One CoinLore /tickers row -> [id, symbol, name, price, market cap, 24h volume, 1h %, 24h %, 7d %, rank].
// CoinLore sends numbers as strings and marks unknown market caps as "0?"; those become 0 (drawn as "no market cap").
const num = (v) => { const n = parseFloat(v); return isFinite(n) ? n : null; };
export const compact = (c) => [c.nameid || String(c.id), String(c.symbol || "").toUpperCase(), c.name, sig(num(c.price_usd)), Math.round(num(c.market_cap_usd) || 0),
  Math.round(num(c.volume24) || 0), r2(num(c.percent_change_1h)), r2(num(c.percent_change_24h)), r2(num(c.percent_change_7d)), c.rank ?? null];

async function page(p, fetcher = fetch) {
  const r = await fetcher(`${CL}/tickers/?start=${(p - 1) * PER}&limit=${PER}`, { headers: UA });
  if (!r.ok) return { status: r.status };
  const d = await r.json();
  return Array.isArray(d?.data) ? { rows: d.data.map(compact) } : { status: 0 };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Crawl state lives in row page=0: {cursor, last, ran, stopped, err}. last = last page with any coins (null until the end is found).
// Runs from the 30-min cron and, as a backstop, from page views (maybeCrawl). Every run records how it ended, so a stuck crawl is visible in /bloom.json.
export async function crawlMarket(env, { head = HEAD, tail = 25, gap = 250, fetcher = fetch, sleep = wait } = {}) {
  const meta = JSON.parse((await env.DB.prepare("SELECT data FROM mkt_pages WHERE page=0").first())?.data || "{}");
  let cursor = meta.cursor || HEAD + 1, last = meta.last || null;
  const todo = [...Array(head)].map((_, i) => i + 1);
  for (let i = 0; i < tail; i++) { if (last && cursor > last) cursor = HEAD + 1; todo.push(cursor++); }
  const done = []; let stopped = null, err = null;
  try {
    for (const [i, p] of todo.entries()) {
      if (i) await sleep(gap);
      const res = await page(p, fetcher).catch((e) => ({ status: 0, err: String(e?.message || e).slice(0, 160) }));
      if (!res.rows) { stopped = res.status; err = res.err || null; if (p > HEAD) cursor = p; break; } // 429 or error: stop politely, resume at this page next run
      if (!res.rows.length) { last = p - 1; cursor = HEAD + 1; await env.DB.prepare("DELETE FROM mkt_pages WHERE page>?").bind(last).run(); break; }
      await env.DB.prepare("INSERT INTO mkt_pages (page,at,n,data) VALUES (?,?,?,?) ON CONFLICT(page) DO UPDATE SET at=excluded.at,n=excluded.n,data=excluded.data")
        .bind(p, new Date().toISOString(), res.rows.length, JSON.stringify(res.rows)).run();
      done.push(p);
      if (res.rows.length < PER) { last = p; cursor = HEAD + 1; await env.DB.prepare("DELETE FROM mkt_pages WHERE page>?").bind(last).run(); break; }
    }
  } catch (e) { err = String(e?.message || e).slice(0, 160); }
  if (last && cursor > last) cursor = HEAD + 1;
  const ran = new Date().toISOString();
  await env.DB.prepare("INSERT INTO mkt_pages (page,at,n,data) VALUES (0,?,0,?) ON CONFLICT(page) DO UPDATE SET at=excluded.at,data=excluded.data")
    .bind(ran, JSON.stringify({ cursor, last, ran, got: done.length, stopped, err })).run();
  return { done, cursor, last, stopped, err };
}

// Backstop so the Bloom never depends on the cron alone: a page view claims a run if none happened in the last 10 minutes
// (atomic UPDATE, so simultaneous views start one crawl), then fetches a short batch that fits a request's waitUntil window.
export async function maybeCrawl(env, opts = {}) {
  const now = Date.now();
  await env.DB.prepare("INSERT OR IGNORE INTO mkt_pages (page,at,n,data) VALUES (0,'1970-01-01T00:00:00.000Z',0,'{}')").run();
  const claim = await env.DB.prepare("UPDATE mkt_pages SET at=? WHERE page=0 AND at<?").bind(new Date(now).toISOString(), new Date(now - 10 * 60e3).toISOString()).run();
  if (!claim.meta?.changes && !claim.changes) return null;
  return crawlMarket(env, { head: HEAD, tail: 10, gap: 150, ...opts });
}

// Merge stored pages into one list (deduped by id: the list shifts between page fetches, so a coin can appear twice).
export function merge(rows) {
  const seen = new Set(), coins = [];
  let headAt = null, oldest = null, newest = null, last = null, crawl = null;
  for (const r of rows) {
    if (r.page === 0) { const m = JSON.parse(r.data || "{}"); last = m.last || null; crawl = { ran: m.ran || null, got: m.got ?? null, stopped: m.stopped ?? null, err: m.err || null }; continue; }
    if (r.page <= HEAD && (!headAt || r.at < headAt)) headAt = r.at;
    if (!oldest || r.at < oldest) oldest = r.at;
    if (!newest || r.at > newest) newest = r.at;
    for (const c of JSON.parse(r.data)) { if (!seen.has(c[0])) { seen.add(c[0]); coins.push(c); } }
  }
  // Ranked coins by cap first, then coins with no reported market cap (kept, drawn in the outer ring).
  coins.sort((a, b) => (b[4] || 0) - (a[4] || 0) || (a[9] ?? 1e9) - (b[9] ?? 1e9));
  const pages = rows.filter((r) => r.page > 0).length;
  return { coins, pages, complete: !!last && pages >= last, headAt, oldest, newest, noCap: coins.filter((c) => !c[4]).length, crawl };
}

export async function bloomData(env) {
  const rows = (await env.DB.prepare("SELECT page,at,n,data FROM mkt_pages ORDER BY page").all()).results || [];
  return merge(rows);
}

export function bloomBody({ esc, base }) {
  return `<main class="idx tool bloom" id="main"><p class="kick">Markets</p><h1>Market Bloom</h1>
<p class="tool-dek">Every coin CoinLore tracks, in one picture. Each dot is a coin: its size is its share of the whole market, its colour is how far it moved, and the biggest sit at the centre with smaller coins spiralling out to the long tail.</p>
<div class="ptabs" role="tablist"><a href="${esc(base)}/prices">Table (top 100)</a><a href="${esc(base)}/bloom" aria-current="page">Bloom (whole market)</a></div>
<div class="bl-bar"><div class="bl-tf" role="group" aria-label="Time frame"><button type="button" data-tf="6">1h</button><button type="button" data-tf="7" aria-pressed="true">24h</button><button type="button" data-tf="8">7d</button></div><input type="search" id="bq" placeholder="Find a coin" aria-label="Find a coin"><button type="button" id="br" class="bl-reset">Reset view</button></div>
<div class="bl-glance" id="bg" aria-live="polite"><p class="muted">Loading the whole market…</p></div>
<div class="bl-stage"><canvas id="bc" aria-label="Spiral of every listed cryptocurrency, sized by market cap and coloured by price change"></canvas><div class="bl-tip" id="bt" hidden></div></div>
<div class="bl-key"><span class="bl-scale"><i>−10%</i><b></b><i>+10%</i></span><span>Size = share of total market cap (tiny coins get a minimum dot so they stay visible)</span><span>Rings mark the top 10, 100 and 1,000</span><span>Scroll or pinch to zoom, drag to move, tap a dot for details</span></div>
<p class="tool-src" id="bs">Market data: <a href="https://www.coinlore.com/" rel="noopener" target="_blank">CoinLore</a>.</p>
</main><script>${BLOOM_JS}</script>`;
}

// Client: fetch the merged list, lay it out once (phyllotaxis by rank, radius from cumulative area), draw on canvas.
const BLOOM_JS = `(()=>{const B=location.pathname.replace(/\\/bloom\\/?$/,""),cv=document.getElementById("bc"),cx=cv.getContext("2d"),tip=document.getElementById("bt"),gl=document.getElementById("bg"),q=document.getElementById("bq"),src=document.getElementById("bs");
let D=[],P=[],RG=[],R=1,tf=7,view={s:1,x:0,y:0},W=0,H=0,dpr=1,hit=null,hl="",grid=new Map(),GS=0;
const GA=Math.PI*(3-Math.sqrt(5)),SC={6:3,7:10,8:25},fmt=n=>n==null?"—":n>=1e12?"$"+(n/1e12).toFixed(2)+"T":n>=1e9?"$"+(n/1e9).toFixed(2)+"B":n>=1e6?"$"+(n/1e6).toFixed(2)+"M":n>=1e3?"$"+(n/1e3).toFixed(1)+"K":"$"+n.toFixed(0),
pr=n=>n==null?"—":"$"+(n>=1?n.toLocaleString("en-US",{maximumFractionDigits:2}):n.toPrecision(4)),pc=n=>n==null?"—":(n>=0?"+":"")+n.toFixed(2)+"%",
dark=()=>matchMedia("(prefers-color-scheme: dark)").matches&&document.documentElement.dataset.theme!=="light"||document.documentElement.dataset.theme==="dark";
function col(v){if(v==null)return dark()?"#3a3f4b":"#c9ccd3";const t=Math.max(-1,Math.min(1,v/SC[tf])),a=Math.abs(t),g=dark()?[70,74,84]:[200,203,210],e=t>=0?[22,199,104]:[240,68,68],m=Math.pow(a,.7);return"rgb("+g.map((x,i)=>Math.round(x+(e[i]-x)*m)).join(",")+")"}
function layout(){const tot=D.reduce((s,c)=>s+(c[4]||0),0)||1,n=D.length,amin=1/(n*9);let cum=0;P=D.map((c,i)=>{const a=Math.max((c[4]||0)/tot,amin),r=Math.sqrt(a/Math.PI);cum+=a;const rad=Math.sqrt(cum/Math.PI)-r*.6,th=i*GA;return{x:rad*Math.cos(th),y:rad*Math.sin(th),r,c,i}});
for(let it=0;it<40;it++)for(let i=1;i<Math.min(n,400);i++)for(let j=0;j<i;j++){const p=P[i],o=P[j],dx=p.x-o.x,dy=p.y-o.y,d=Math.hypot(dx,dy)||1e-9,m=p.r+o.r;if(d<m){const k=(m-d)/d;p.x+=dx*k;p.y+=dy*k}}
R=P.reduce((m,p)=>Math.max(m,Math.hypot(p.x,p.y)+p.r),0);RG=[10,100,1000].filter(t=>n>t).map(t=>{let mx=0;for(let i=0;i<t;i++)mx=Math.max(mx,Math.hypot(P[i].x,P[i].y)+P[i].r);return[t,mx]});GS=R/60;grid=new Map();P.forEach(p=>{const k=Math.floor(p.x/GS)+","+Math.floor(p.y/GS);(grid.get(k)||grid.set(k,[]).get(k)).push(p)})}
function size(){const w=cv.parentElement.clientWidth;W=w;H=Math.min(w,Math.max(360,innerHeight*.8));dpr=devicePixelRatio||1;cv.width=W*dpr;cv.height=H*dpr;cv.style.height=H+"px";draw()}
const k0=()=>Math.min(W,H)/2/R*.96,tx=x=>W/2+(x*k0()*view.s)+view.x,ty=y=>H/2+(y*k0()*view.s)+view.y;
function draw(){cx.setTransform(dpr,0,0,dpr,0,0);cx.clearRect(0,0,W,H);if(!P.length)return;const k=k0()*view.s,ink=dark()?"rgba(255,255,255,.28)":"rgba(0,0,0,.22)";
cx.lineWidth=1;cx.font="600 11px 'IBM Plex Mono',monospace";RG.forEach(([t,mx])=>{cx.strokeStyle=ink;cx.setLineDash([3,4]);cx.beginPath();cx.arc(tx(0),ty(0),mx*k,0,7);cx.stroke();cx.setLineDash([]);cx.fillStyle=ink;cx.fillText("Top "+t.toLocaleString(),tx(0)+mx*k*.71+4,ty(0)-mx*k*.71-4)});
const needle=hl.toLowerCase();for(let i=P.length-1;i>=0;i--){const p=P[i],x=tx(p.x),y=ty(p.y),r=Math.max(p.r*k*.92,.9);if(x+r<0||y+r<0||x-r>W||y-r>H)continue;cx.globalAlpha=needle&&!(p.c[1].toLowerCase()===needle||p.c[2].toLowerCase().includes(needle))?.12:1;cx.fillStyle=col(p.c[tf]);if(r<1.6){cx.fillRect(x-r,y-r,r*2,r*2)}else{cx.beginPath();cx.arc(x,y,r,0,7);cx.fill()}
if(r>15){cx.fillStyle=dark()?"#0b0d12":"#fff";cx.globalAlpha*=.9;const fs=Math.min(r*.55,28);cx.font="700 "+fs+"px 'IBM Plex Mono',monospace";cx.textAlign="center";cx.textBaseline="middle";cx.fillText(p.c[1],x,y-(r>34?fs*.35:0));if(r>34){cx.font="600 "+fs*.5+"px 'IBM Plex Mono',monospace";cx.fillText(pc(p.c[tf]),x,y+fs*.55)}cx.textAlign="start";cx.textBaseline="alphabetic"}}
cx.globalAlpha=1;if(hit){const x=tx(hit.x),y=ty(hit.y),r=Math.max(hit.r*k*.92,3)+3;cx.strokeStyle=dark()?"#fff":"#111";cx.lineWidth=2;cx.beginPath();cx.arc(x,y,r,0,7);cx.stroke()}}
function find(mx,my){const k=k0()*view.s,x=(mx-W/2-view.x)/k,y=(my-H/2-view.y)/k,gx=Math.floor(x/GS),gy=Math.floor(y/GS);let best=null,bd=1e9;const reach=Math.ceil((P[0]?P[0].r:0)/GS)+1;for(let a=-reach;a<=reach;a++)for(let b=-reach;b<=reach;b++)for(const p of grid.get((gx+a)+","+(gy+b))||[]){const d=Math.hypot(p.x-x,p.y-y)-p.r;if(d<bd){bd=d;best=p}}return bd*k<8?best:null}
function show(p,mx,my){hit=p;draw();if(!p){tip.hidden=true;return}const c=p.c;tip.innerHTML="<b>"+c[2].replace(/</g,"&lt;")+" <small>"+c[1].replace(/</g,"&lt;")+"</small></b><span>"+(c[9]?"Rank #"+c[9]:"No market cap reported")+"</span><span>Price "+pr(c[3])+"</span><span>Market cap "+fmt(c[4])+"</span><span>1h <i class='"+(c[6]>=0?"up":"dn")+"'>"+pc(c[6])+"</i> · 24h <i class='"+(c[7]>=0?"up":"dn")+"'>"+pc(c[7])+"</i> · 7d <i class='"+(c[8]>=0?"up":"dn")+"'>"+pc(c[8])+"</i></span><a href='https://www.coinlore.com/coin/"+encodeURIComponent(c[0])+"' target='_blank' rel='noopener'>Open on CoinLore →</a>";tip.hidden=false;const tw=tip.offsetWidth,th=tip.offsetHeight;tip.style.left=Math.min(W-tw-4,Math.max(4,mx+14))+"px";tip.style.top=Math.min(H-th-4,Math.max(4,my+14))+"px"}
function glance(){const v=D.map(c=>c[tf]).filter(x=>x!=null),up=v.filter(x=>x>0).length,dn=v.filter(x=>x<0).length,tot=D.reduce((s,c)=>s+(c[4]||0),0),capUp=D.reduce((s,c)=>s+(c[tf]>0?c[4]||0:0),0),top=D.slice(0,1000).filter(c=>c[tf]!=null),best=top.reduce((m,c)=>c[tf]>m[tf]?c:m,top[0]),worst=top.reduce((m,c)=>c[tf]<m[tf]?c:m,top[0]),L=tf==6?"hour":tf==7?"24 hours":"7 days",pu=v.length?up/v.length*100:0;
gl.innerHTML="<div class='bl-breadth'><div><b>"+D.length.toLocaleString()+"</b><span>coins drawn</span></div><div><b class='up'>"+up.toLocaleString()+"</b><span>up in "+L+"</span></div><div><b class='dn'>"+dn.toLocaleString()+"</b><span>down in "+L+"</span></div><div><b>"+(tot?Math.round(capUp/tot*100):0)+"%</b><span>of market value is up</span></div>"+(best?"<div><b class='up'>"+best[1].replace(/</g,"&lt;")+" "+pc(best[tf])+"</b><span>top gainer (top 1,000)</span></div><div><b class='dn'>"+worst[1].replace(/</g,"&lt;")+" "+pc(worst[tf])+"</b><span>top loser (top 1,000)</span></div>":"")+"</div><div class='bl-meter' role='img' aria-label='"+Math.round(pu)+"% of coins up'><i style='width:"+pu.toFixed(1)+"%'></i><em style='width:"+(v.length?dn/v.length*100:0).toFixed(1)+"%'></em></div>"}
document.querySelectorAll("[data-tf]").forEach(b=>b.onclick=()=>{tf=+b.dataset.tf;document.querySelectorAll("[data-tf]").forEach(x=>x.setAttribute("aria-pressed",x===b));glance();draw()});
q.oninput=()=>{hl=q.value.trim();const n=hl.toLowerCase(),p=n&&(P.find(p=>p.c[1].toLowerCase()===n)||P.find(p=>p.c[2].toLowerCase().includes(n)));if(p){const k=k0();view.s=Math.max(view.s,Math.min(40,6/(p.r*k)||1));view.x=-p.x*k*view.s;view.y=-p.y*k*view.s;show(p,W/2,H/2)}else draw()};
document.getElementById("br").onclick=()=>{view={s:1,x:0,y:0};q.value="";hl="";show(null)};
let drag=null,moved=0,pts=new Map(),pinch=0;const at=e=>{const b=cv.getBoundingClientRect();return[e.clientX-b.left,e.clientY-b.top]};
function zoom(f,mx,my){const s=Math.max(1,Math.min(200,view.s*f));f=s/view.s;view.x=(view.x-(mx-W/2))*f+(mx-W/2);view.y=(view.y-(my-H/2))*f+(my-H/2);view.s=s;if(s===1){view.x=view.y=0}draw()}
cv.addEventListener("wheel",e=>{e.preventDefault();const[m,n]=at(e);zoom(Math.exp(-e.deltaY*.0015),m,n)},{passive:false});
cv.addEventListener("pointerdown",e=>{cv.setPointerCapture(e.pointerId);pts.set(e.pointerId,at(e));drag=at(e);moved=0});
cv.addEventListener("pointermove",e=>{const p=at(e);if(pts.has(e.pointerId)){const prev=pts.get(e.pointerId);pts.set(e.pointerId,p);if(pts.size===2){const[a,b]=[...pts.values()],d=Math.hypot(a[0]-b[0],a[1]-b[1]);if(pinch)zoom(d/pinch,(a[0]+b[0])/2,(a[1]+b[1])/2);pinch=d;return}if(view.s>1){view.x+=p[0]-prev[0];view.y+=p[1]-prev[1]}moved+=Math.abs(p[0]-prev[0])+Math.abs(p[1]-prev[1]);if(moved>4){tip.hidden=true;draw();return}}else if(e.pointerType==="mouse")show(find(...p),...p)});
const up=e=>{pts.delete(e.pointerId);if(pts.size<2)pinch=0;if(drag&&moved<=4){const p=at(e);show(find(...p),...p)}drag=null};cv.addEventListener("pointerup",up);cv.addEventListener("pointercancel",up);
cv.addEventListener("dblclick",e=>{const[m,n]=at(e);zoom(3,m,n)});cv.style.touchAction="none";
addEventListener("resize",()=>{clearTimeout(size.t);size.t=setTimeout(size,120)});
const load=()=>fetch(B+"/bloom.json",{cache:"no-store"}).then(r=>r.json()).then(d=>{D=d.coins||[];if(!D.length){gl.innerHTML="<p class='muted'>We're collecting the full market list right now. This page will fill in by itself in a minute.</p>";setTimeout(load,30000);return}
const ago=t=>{const m=Math.round((Date.now()-Date.parse(t))/6e4);return m<60?m+" min ago":Math.round(m/60)+" h ago"};
src.innerHTML=D.length.toLocaleString()+" coins. Market data: <a href='https://www.coinlore.com/' rel='noopener' target='_blank'>CoinLore</a>. Top 1,000 coins refreshed "+ago(d.headAt)+"; smaller coins refresh in rotation, oldest "+ago(d.oldest)+". "+(d.noCap?d.noCap.toLocaleString()+" listed coins report no market cap and sit in the outer ring at minimum size. ":"")+(d.complete?"":"We're still crawling the rest of the list, so the count will grow. ")+"Not investment advice.";
layout();glance();size()}).catch(()=>{gl.innerHTML="<p class='muted'>Market data is unavailable right now. Retrying…</p>";setTimeout(load,30000)});load()})()`;

// Homepage promo: a static, data-free illustration (a spiral of grey dots) plus a link. No numbers, so nothing can be stale.
export function bloomPromo(esc, base) {
  const GA = Math.PI * (3 - Math.sqrt(5));
  const dots = [...Array(140)].map((_, i) => { const r = 4 + Math.sqrt(i) * 7.2, s = Math.max(1.4, 13 - Math.sqrt(i) * 1.15), t = i * GA;
    return `<circle cx="${(100 + r * Math.cos(t)).toFixed(1)}" cy="${(100 + r * Math.sin(t)).toFixed(1)}" r="${s.toFixed(1)}" class="b${i % 7 === 0 ? "d" : i % 3 === 0 ? "u" : "n"}"/>`; }).join("");
  return `<a class="bl-promo" href="${esc(base)}/bloom"><svg viewBox="0 0 200 200" aria-hidden="true">${dots}</svg><div><span class="chip">New</span><b>See the whole crypto market in one picture</b><p>Market Bloom draws every coin CoinLore tracks, sized by value and coloured by today's move. Zoom in to find any coin.</p><em>Open Market Bloom →</em></div></a>`;
}
