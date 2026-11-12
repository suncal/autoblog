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
  const byCap = (a, b) => (b[4] || 0) - (a[4] || 0) || (a[9] ?? 1e9) - (b[9] ?? 1e9);
  coins.sort(byCap);
  // CoinLore sometimes reports an absurd cap for a tiny coin (FEG once showed $1T at rank 2,761). A cap that puts a coin far
  // above its own CoinLore rank is not trusted: it is treated as unreported so it cannot dominate the map.
  let bad = 0; coins.forEach((c, i) => { if (c[4] && c[9] && c[9] > 3 * (i + 1) + 300) { c[4] = 0; bad++; } });
  if (bad) coins.sort(byCap);
  const pages = rows.filter((r) => r.page > 0).length;
  return { coins, pages, complete: !!last && pages >= last, headAt, oldest, newest, noCap: coins.filter((c) => !c[4]).length, crawl };
}

export async function bloomData(env) {
  const rows = (await env.DB.prepare("SELECT page,at,n,data FROM mkt_pages ORDER BY page").all()).results || [];
  return merge(rows);
}

export function bloomBody({ esc, base }) {
  return `<main class="idx tool bloom" id="main"><p class="kick">Markets · Whole-market map</p><h1>Market Bloom</h1>
<p class="tool-dek">Every coin CoinLore tracks, in one picture. Each dot is a coin: its size is its share of the whole market, its colour is how far it moved. The giants sit at the centre and the long tail spirals outward.</p>
<div class="ptabs" role="tablist"><a href="${esc(base)}/prices">Table (top 100)</a><a href="${esc(base)}/bloom" aria-current="page">Bloom (whole market)</a><a href="${esc(base)}/compass">Compass (where money is)</a></div>
<section class="bl-panel" aria-label="Market Bloom">
<div class="bl-bar"><span class="bl-live"><i></i><span id="bn">Loading market</span></span><div class="bl-tf" role="group" aria-label="Time frame"><button type="button" data-tf="6">1H</button><button type="button" data-tf="7" aria-pressed="true">24H</button><button type="button" data-tf="8">7D</button></div><label class="bl-find"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" id="bq" placeholder="Find a coin" aria-label="Find a coin" autocomplete="off"></label><button type="button" id="br" class="bl-reset">Reset</button></div>
<div class="bl-glance" id="bg" aria-live="polite"><p class="muted">Loading the whole market…</p></div>
<div class="bl-stage"><canvas id="bc" aria-label="Spiral of every listed cryptocurrency, sized by market cap and coloured by price change"></canvas><div class="bl-tip" id="bt" hidden></div><div class="bl-zoom"><button type="button" data-z="1.8" aria-label="Zoom in">+</button><button type="button" data-z="0.55" aria-label="Zoom out">−</button></div></div>
<div class="bl-key"><span class="bl-scale"><i>−10%</i><b></b><i>+10%</i></span><span>Size = share of total market value</span><span>Rings mark the top 10, 100 and 1,000</span><span class="hint">Scroll or pinch to zoom · drag to pan · tap a coin</span></div>
</section>
<p class="tool-src" id="bs">Market data: <a href="https://www.coinlore.com/" rel="noopener" target="_blank">CoinLore</a>.</p>
</main><script>${BLOOM_JS}</script>`;
}

// Client: fetch the merged list, lay it out once (phyllotaxis by rank, radius from cumulative area), draw on canvas.
const BLOOM_JS = `(()=>{const B=location.pathname.replace(/\\/bloom\\/?$/,""),cv=document.getElementById("bc"),cx=cv.getContext("2d"),tip=document.getElementById("bt"),gl=document.getElementById("bg"),q=document.getElementById("bq"),src=document.getElementById("bs"),bn=document.getElementById("bn");
let D=[],P=[],RG=[],R=1,TOT=1,T=1,tf=7,view={s:1,x:0,y:0},W=0,H=0,dpr=1,hit=null,hl="",grid=new Map(),GS=0;
const GA=Math.PI*(3-Math.sqrt(5)),SC={6:3,7:10,8:25},fmt=n=>n==null?"—":n>=1e12?"$"+(n/1e12).toFixed(2)+"T":n>=1e9?"$"+(n/1e9).toFixed(2)+"B":n>=1e6?"$"+(n/1e6).toFixed(2)+"M":n>=1e3?"$"+(n/1e3).toFixed(1)+"K":"$"+n.toFixed(0),
pr=n=>n==null?"—":"$"+(n>=1?n.toLocaleString("en-US",{maximumFractionDigits:2}):n.toPrecision(4)),pc=n=>n==null?"—":(n>=0?"+":"")+n.toFixed(2)+"%",
h=t=>String(t).replace(/[&<>"']/g,c=>"&#"+c.charCodeAt(0)+";"),cl=v=>v==null?"":v>=0?"up":"dn";
function rgb(v){if(v==null)return[38,44,56];const t=Math.max(-1,Math.min(1,v/SC[tf])),g=[42,49,64],e=t>=0?[34,211,138]:[255,92,108],m=Math.pow(Math.abs(t),.65);return g.map((x,i)=>Math.round(x+(e[i]-x)*m))}
const css=(c,l=0,a=1)=>"rgba("+c.map(x=>Math.round(x+(255-x)*l)).join(",")+","+a+")";
function layout(){const tot=TOT=D.reduce((s,c)=>s+(c[4]||0),0)||1,n=D.length,amin=1/(n*9);let cum=0;P=D.map((c,i)=>{const a=Math.max((c[4]||0)/tot,amin),r=Math.sqrt(a/Math.PI);cum+=a;const rad=Math.sqrt(cum/Math.PI)-r*.6,th=i*GA;return{x:rad*Math.cos(th),y:rad*Math.sin(th),r,c,i}});
for(let it=0;it<40;it++)for(let i=1;i<Math.min(n,400);i++)for(let j=0;j<i;j++){const p=P[i],o=P[j],dx=p.x-o.x,dy=p.y-o.y,d=Math.hypot(dx,dy)||1e-9,m=p.r+o.r;if(d<m){const k=(m-d)/d;p.x+=dx*k;p.y+=dy*k}}
R=P.reduce((m,p)=>Math.max(m,Math.hypot(p.x,p.y)+p.r),0);RG=[10,100,1000].filter(t=>n>t).map(t=>{let mx=0;for(let i=0;i<t;i++)mx=Math.max(mx,Math.hypot(P[i].x,P[i].y)+P[i].r);return[t,mx]});GS=R/60;grid=new Map();P.forEach(p=>{const k=Math.floor(p.x/GS)+","+Math.floor(p.y/GS);(grid.get(k)||grid.set(k,[]).get(k)).push(p)})}
function size(){const w=cv.parentElement.clientWidth;W=w;H=Math.min(w,Math.max(360,innerHeight*.8));dpr=devicePixelRatio||1;cv.width=W*dpr;cv.height=H*dpr;cv.style.height=H+"px";draw()}
const k0=()=>Math.min(W,H)/2/R*.96,tx=x=>W/2+(x*k0()*view.s)+view.x,ty=y=>H/2+(y*k0()*view.s)+view.y;
function draw(){cx.setTransform(dpr,0,0,dpr,0,0);cx.clearRect(0,0,W,H);if(!P.length)return;const k=k0()*view.s,n=P.length,ox=tx(0),oy=ty(0);
cx.lineWidth=1;RG.forEach(([t,mx],j)=>{const an=-.95+j*.32;const rr=mx*k*Math.min(1,T*1.3);cx.strokeStyle="rgba(216,178,106,.16)";cx.setLineDash([2,5]);cx.beginPath();cx.arc(ox,oy,rr,0,7);cx.stroke();cx.setLineDash([]);cx.font="500 10px 'IBM Plex Mono',monospace";cx.fillStyle="rgba(216,178,106,.55)";cx.fillText("TOP "+t.toLocaleString(),ox+rr*Math.cos(an)+6,oy+rr*Math.sin(an)-4)});
const needle=hl.toLowerCase();for(let i=n-1;i>=0;i--){const p=P[i],g=T>=1?1:Math.max(0,Math.min(1,(T-i/n*.55)/.45)),e=1-Math.pow(1-g,3);if(!e)continue;const x=tx(p.x),y=ty(p.y),r=Math.max(p.r*k*.9,.8)*e;if(x+r<0||y+r<0||x-r>W||y-r>H)continue;
const dim=needle&&!(p.c[1].toLowerCase()===needle||p.c[2].toLowerCase().includes(needle)),c=rgb(p.c[tf]);cx.globalAlpha=dim?.1:1;
if(r<1.6){cx.fillStyle=css(c);cx.fillRect(x-r,y-r,r*2,r*2);continue}
if(r>9&&!dim){cx.shadowColor=css(c,0,.45);cx.shadowBlur=Math.min(r*.7,40)}
if(r>3.5){const gr=cx.createRadialGradient(x-r*.35,y-r*.4,r*.05,x,y,r);gr.addColorStop(0,css(c,.38));gr.addColorStop(.55,css(c,.04));gr.addColorStop(1,css(c.map(v=>v*.72)));cx.fillStyle=gr}else cx.fillStyle=css(c);
cx.beginPath();cx.arc(x,y,r,0,7);cx.fill();cx.shadowBlur=0;
if(r>9){cx.strokeStyle="rgba(255,255,255,.14)";cx.lineWidth=1;cx.stroke()}
if(r>16&&e>.95){const fs=Math.min(r*.5,30);cx.fillStyle="rgba(255,255,255,.96)";cx.font="700 "+fs+"px 'IBM Plex Mono',monospace";cx.textAlign="center";cx.textBaseline="middle";cx.fillText(p.c[1],x,y-(r>34?fs*.32:0));if(r>34){cx.font="600 "+fs*.48+"px 'IBM Plex Mono',monospace";cx.fillStyle="rgba(255,255,255,.78)";cx.fillText(pc(p.c[tf]),x,y+fs*.55)}cx.textAlign="start";cx.textBaseline="alphabetic"}}
cx.globalAlpha=1;if(hit){const x=tx(hit.x),y=ty(hit.y),r=Math.max(hit.r*k*.9,3)+4;cx.shadowColor="rgba(216,178,106,.8)";cx.shadowBlur=14;cx.strokeStyle="#e9c98a";cx.lineWidth=1.5;cx.beginPath();cx.arc(x,y,r,0,7);cx.stroke();cx.shadowBlur=0}}
function find(mx,my){const k=k0()*view.s,x=(mx-W/2-view.x)/k,y=(my-H/2-view.y)/k,gx=Math.floor(x/GS),gy=Math.floor(y/GS);let best=null,bd=1e9;const reach=Math.ceil((P[0]?P[0].r:0)/GS)+1;for(let a=-reach;a<=reach;a++)for(let b=-reach;b<=reach;b++)for(const p of grid.get((gx+a)+","+(gy+b))||[]){const d=Math.hypot(p.x-x,p.y-y)-p.r;if(d<bd){bd=d;best=p}}return bd*k<8?best:null}
function show(p,mx,my,pin){hit=p;pinned=!!(p&&pin);tip.classList.toggle("pin",pinned);draw();if(!p){tip.hidden=true;return}const c=p.c,sh=c[4]?c[4]/TOT*100:0,ch=(l,v)=>"<span><i>"+l+"</i><b class='"+cl(v)+"'>"+pc(v)+"</b></span>";
tip.innerHTML="<div class='h'><b>"+h(c[2])+"</b><small>"+h(c[1])+"</small>"+(c[9]?"<em>#"+c[9]+"</em>":"")+"</div><div class='px'>"+pr(c[3])+"</div><dl><dt>Market cap</dt><dd>"+(c[4]?fmt(c[4]):"Not reported")+"</dd><dt>Share of market</dt><dd>"+(sh?(sh>=.01?sh.toFixed(2):"<0.01")+"%":"—")+"</dd><dt>24h volume</dt><dd>"+fmt(c[5])+"</dd></dl><div class='ch'>"+ch("1H",c[6])+ch("24H",c[7])+ch("7D",c[8])+"</div><a href='https://www.coinlore.com/coin/"+encodeURIComponent(c[0])+"' target='_blank' rel='noopener'>Open on CoinLore →</a>";
tip.hidden=false;const tw=tip.offsetWidth,th=tip.offsetHeight,side=(v,s,max)=>Math.min(max-s-8,Math.max(8,v+16+s<=max-8?v+16:v-16-s));tip.style.left=side(mx,tw,W)+"px";tip.style.top=side(my,th,H)+"px"}
function glance(){const v=D.map(c=>c[tf]).filter(x=>x!=null),up=v.filter(x=>x>0).length,dn=v.filter(x=>x<0).length,capUp=D.reduce((s,c)=>s+(c[tf]>0?c[4]||0:0),0),top=D.slice(0,1000).filter(c=>c[tf]!=null&&c[5]>0),best=top.reduce((m,c)=>c[tf]>m[tf]?c:m,top[0]),worst=top.reduce((m,c)=>c[tf]<m[tf]?c:m,top[0]),L=tf==6?"1H":tf==7?"24H":"7D",pu=v.length?up/v.length*100:0,pd=v.length?dn/v.length*100:0,
K=(l,x,c)=>"<div><span>"+l+"</span><b"+(c?" class='"+c+"'":"")+">"+x+"</b></div>";
gl.innerHTML="<div class='bl-kpis'>"+K("Coins mapped",D.length.toLocaleString())+K("Total value",fmt(TOT))+K("Up · "+L,up.toLocaleString(),"up")+K("Down · "+L,dn.toLocaleString(),"dn")+K("Value rising",(TOT?Math.round(capUp/TOT*100):0)+"%")+(best?K("Best · "+L,h(best[1])+"<small>"+pc(best[tf])+"</small>","up")+K("Worst · "+L,h(worst[1])+"<small>"+pc(worst[tf])+"</small>","dn"):"")+"</div><div class='bl-breadth'><span class='up'>"+Math.round(pu)+"% UP</span><div class='bl-meter' role='img' aria-label='"+Math.round(pu)+"% of coins up, "+Math.round(pd)+"% down'><i style='width:"+pu.toFixed(1)+"%'></i><em style='width:"+pd.toFixed(1)+"%'></em></div><span class='dn'>"+Math.round(pd)+"% DOWN</span></div>"}
document.querySelectorAll("[data-tf]").forEach(b=>b.onclick=()=>{tf=+b.dataset.tf;document.querySelectorAll("[data-tf]").forEach(x=>x.setAttribute("aria-pressed",x===b));glance();draw()});
q.oninput=()=>{hl=q.value.trim();const n=hl.toLowerCase(),p=n&&(P.find(p=>p.c[1].toLowerCase()===n)||P.find(p=>p.c[2].toLowerCase().includes(n)));if(p){const k=k0();view.s=Math.max(view.s,Math.min(40,6/(p.r*k)||1));view.x=-p.x*k*view.s;view.y=-p.y*k*view.s;show(p,W/2,H/2,1)}else draw()};
document.getElementById("br").onclick=()=>{view={s:1,x:0,y:0};q.value="";hl="";show(null)};
let pinned=false,drag=null,moved=0,pts=new Map(),pinch=0;const at=e=>{const b=cv.getBoundingClientRect();return[e.clientX-b.left,e.clientY-b.top]};
function zoom(f,mx,my){const s=Math.max(1,Math.min(200,view.s*f));f=s/view.s;view.x=(view.x-(mx-W/2))*f+(mx-W/2);view.y=(view.y-(my-H/2))*f+(my-H/2);view.s=s;if(s===1){view.x=view.y=0}draw()}
cv.addEventListener("wheel",e=>{e.preventDefault();const[m,n]=at(e);zoom(Math.exp(-e.deltaY*.0015),m,n)},{passive:false});
cv.addEventListener("pointerdown",e=>{cv.setPointerCapture(e.pointerId);pts.set(e.pointerId,at(e));drag=at(e);moved=0});
cv.addEventListener("pointermove",e=>{const p=at(e);if(pts.has(e.pointerId)){const prev=pts.get(e.pointerId);pts.set(e.pointerId,p);if(pts.size===2){const[a,b]=[...pts.values()],d=Math.hypot(a[0]-b[0],a[1]-b[1]);if(pinch)zoom(d/pinch,(a[0]+b[0])/2,(a[1]+b[1])/2);pinch=d;return}if(view.s>1){view.x+=p[0]-prev[0];view.y+=p[1]-prev[1]}moved+=Math.abs(p[0]-prev[0])+Math.abs(p[1]-prev[1]);if(moved>4){tip.hidden=true;draw();return}}else if(e.pointerType==="mouse"&&!pinned)show(find(...p),...p)});cv.addEventListener("pointerleave",e=>{if(e.pointerType==="mouse"&&!pinned)show(null)});addEventListener("keydown",e=>{if(e.key==="Escape"&&hit)show(null)});
const up=e=>{pts.delete(e.pointerId);if(pts.size<2)pinch=0;if(drag&&moved<=4){const p=at(e),f=find(...p);show(f,...p,f&&f!==(pinned&&hit))}drag=null};cv.addEventListener("pointerup",up);cv.addEventListener("pointercancel",up);
document.querySelectorAll("[data-z]").forEach(b=>b.onclick=()=>zoom(+b.dataset.z,W/2,H/2));cv.addEventListener("dblclick",e=>{const[m,n]=at(e);zoom(3,m,n)});cv.style.touchAction="none";
addEventListener("resize",()=>{clearTimeout(size.t);size.t=setTimeout(size,120)});
const load=()=>fetch(B+"/bloom.json?t="+Math.floor(Date.now()/3e5),{cache:"no-store"}).then(r=>r.json()).then(d=>{D=d.coins||[];if(!D.length){gl.innerHTML="<p class='muted'>We're collecting the full market list right now. This page will fill in by itself in a minute.</p>";setTimeout(load,30000);return}
const ago=t=>{const m=Math.round((Date.now()-Date.parse(t))/6e4);return m<60?m+" min ago":Math.round(m/60)+" h ago"};
src.innerHTML=D.length.toLocaleString()+" coins. Market data: <a href='https://www.coinlore.com/' rel='noopener' target='_blank'>CoinLore</a>. Top 1,000 coins refreshed "+ago(d.headAt)+"; smaller coins refresh in rotation, oldest "+ago(d.oldest)+". "+(d.noCap?d.noCap.toLocaleString()+" listed coins report no market cap and sit in the outer ring at minimum size. ":"")+(d.complete?"":"We're still crawling the rest of the list, so the count will grow. ")+"Not investment advice.";
const first=!P.length;layout();bn.innerHTML="<b>"+D.length.toLocaleString()+"</b> coins · <b>"+fmt(TOT)+"</b>";glance();if(first&&!matchMedia("(prefers-reduced-motion: reduce)").matches){T=0;const t0=performance.now(),step=now=>{T=Math.max(0,Math.min(1,(now-t0)/1400));draw();if(T<1)requestAnimationFrame(step)};requestAnimationFrame(step)}size()}).catch(()=>{gl.innerHTML="<p class='muted'>Market data is unavailable right now. Retrying…</p>";setTimeout(load,30000)});load()})()`;

// Homepage promo: a static, data-free illustration (a spiral of grey dots) plus a link. No numbers, so nothing can be stale.
export function bloomPromo(esc, base) {
  const GA = Math.PI * (3 - Math.sqrt(5));
  const dots = [...Array(140)].map((_, i) => { const r = 4 + Math.sqrt(i) * 7.2, s = Math.max(1.4, 13 - Math.sqrt(i) * 1.15), t = i * GA;
    return `<circle cx="${(100 + r * Math.cos(t)).toFixed(1)}" cy="${(100 + r * Math.sin(t)).toFixed(1)}" r="${s.toFixed(1)}" class="b${i % 7 === 0 ? "d" : i % 3 === 0 ? "u" : "n"}"/>`; }).join("");
  return `<a class="bl-promo" href="${esc(base)}/bloom"><svg viewBox="0 0 200 200" aria-hidden="true">${dots}</svg><div><span class="chip">New</span><b>See the whole crypto market in one picture</b><p>Market Bloom draws every coin CoinLore tracks, sized by value and coloured by today's move. Zoom in to find any coin.</p><em>Open Market Bloom →</em></div></a>`;
}

// Header ticker + market-overview box: latest prices for the top 200 coins and the global totals, straight from CoinLore.
// First match per symbol wins, so a well-known coin is never shadowed by a smaller one with the same ticker.
export async function tickerData({ fetcher = fetch } = {}) {
  const get = (u) => fetcher(u, { headers: { accept: "application/json" } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const [a, b, g] = await Promise.all([get(`${CL}/tickers/?start=0&limit=100`), get(`${CL}/tickers/?start=100&limit=100`), get(`${CL}/global/`)]);
  const p = {};
  for (const c of [...(a?.data || []), ...(b?.data || [])]) {
    const sym = String(c.symbol || "").toUpperCase(), px = num(c.price_usd);
    if (sym && px && !p[sym]) p[sym] = [sig(px), r2(num(c.percent_change_24h))];
  }
  const x = Array.isArray(g) ? g[0] : null;
  return { p, g: x ? { cap: num(x.total_mcap), ch: num(x.mcap_change), btc: num(x.btc_d) } : null, at: new Date().toISOString(), src: "coinlore" };
}
