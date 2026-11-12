// Market Compass: every coin placed by its trend (7-day move) against its pulse (24h or 1h move),
// so the four corners say where the market's money is right now. Reads the same /bloom.json as Market Bloom.
// Coin rows: [id, SYMBOL, name, price, mcap, vol24, ch1h, ch24h, ch7d, rank].

export const CORNERS = [
  { k: "lead", name: "Leading", line: "Up on the week, still rising", c: "#22d38a" },
  { k: "fade", name: "Fading", line: "Up on the week, slipping now", c: "#f2b84b" },
  { k: "lag", name: "Lagging", line: "Down on the week, still falling", c: "#ff5c6c" },
  { k: "rev", name: "Reviving", line: "Down on the week, bouncing now", c: "#5aa9ff" },
];

// Percent move relative to a benchmark move: how much better the coin did than BTC over the same clock.
const rel = (v, b) => ((1 + v / 100) / (1 + b / 100) - 1) * 100;

// Places every coin with a market cap and sums market value per corner. Pure: also runs in the browser.
export function compass(coins, { pulse = 7, vsBtc = false, top = 0 } = {}) {
  const btc = coins.find((c) => c[1] === "BTC" && c[4] > 0);
  const live = coins.filter((c) => c[4] > 0 && Number.isFinite(c[8]) && Number.isFinite(c[pulse]));
  const use = top ? live.slice(0, top) : live;
  const keys = ["lead", "fade", "lag", "rev"], sum = {}, n = {}, who = {};
  for (const k of keys) { sum[k] = 0; n[k] = 0; who[k] = []; }
  let total = 0, mx = 0, my = 0;
  const pts = use.map((c) => {
    const x = vsBtc && btc ? rel(c[8], btc[8]) : c[8], y = vsBtc && btc ? rel(c[pulse], btc[pulse]) : c[pulse];
    const k = x >= 0 ? (y >= 0 ? "lead" : "fade") : (y >= 0 ? "rev" : "lag");
    sum[k] += c[4]; n[k]++; if (who[k].length < 5 && !(vsBtc && c === btc)) who[k].push(c[1]);
    total += c[4]; mx += x * c[4]; my += y * c[4];
    return { c, x, y, k };
  });
  const share = Object.fromEntries(keys.map((k) => [k, total ? sum[k] / total : 0]));
  const top1 = keys.reduce((a, b) => (share[b] > share[a] ? b : a), "lead");
  return { pts, share, n, who, total, count: pts.length, center: total ? [mx / total, my / total] : [0, 0], top: top1, btc: !!btc };
}

// One plain sentence from the numbers above; no forecasts, only what the data shows.
export function verdict(r, { pulse = 7, vsBtc = false } = {}) {
  if (!r.count) return "Waiting for market data.";
  const pct = (v) => Math.round(v * 100) + "%", now = pulse === 6 ? "this hour" : "today", vs = vsBtc ? " than Bitcoin" : "";
  const s = r.share, up = s.lead + s.rev;
  const lines = {
    lead: `${pct(s.lead)} of market value is doing better${vs} on the week and still rising ${now}.`,
    fade: `${pct(s.fade)} of market value is up${vsBtc ? " on Bitcoin" : ""} on the week but giving some back ${now}.`,
    lag: `${pct(s.lag)} of market value is weaker${vs} on the week and still slipping ${now}.`,
    rev: `${pct(s.rev)} of market value is down${vsBtc ? " on Bitcoin" : ""} on the week but bouncing ${now}.`,
  };
  const mood = up >= 0.65 ? "Money is moving in." : up <= 0.35 ? "Money is moving out." : "The market is split.";
  return `${mood} ${lines[r.top]}`;
}

// Browser code. Serialised with toString(), so it must not use anything from module scope.
function client(compass, verdict, CORNERS) {
  const $ = (id) => document.getElementById(id), cv = $("xc"), ctx = cv.getContext("2d"), tip = $("xt");
  const BASE = cv.dataset.base, col = Object.fromEntries(CORNERS.map((q) => [q.k, q.c]));
  const st = { pulse: 7, vsBtc: false, top: 1000, q: "", pin: null, hover: null };
  let coins = [], at = "", r = null, W = 0, H = 0, PAD = 0;
  const esc = (s) => String(s).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const f = (v) => (v >= 0 ? "+" : "") + (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) + "%";
  const usd = (v) => v >= 1e12 ? "$" + (v / 1e12).toFixed(2) + "T" : v >= 1e9 ? "$" + (v / 1e9).toFixed(1) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(1) + "M" : "$" + Math.round(v).toLocaleString();
  const px = (v) => v >= 1 ? "$" + v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "$" + v.toPrecision(3);
  // asinh scale: small moves get room, a +400% outlier still fits on the chart.
  const ax = () => st.pulse === 6 ? { y: [0.5, 15], yt: [-10, -3, -1, 0, 1, 3, 10] } : { y: [2, 40], yt: [-30, -10, -3, 0, 3, 10, 30] };
  const sx = (v) => { const s = 5, L = 120, t = Math.asinh(Math.max(-L, Math.min(L, v)) / s) / Math.asinh(L / s); return W / 2 + t * (W / 2 - PAD); };
  const sy = (v) => { const [s, L] = ax().y, t = Math.asinh(Math.max(-L, Math.min(L, v)) / s) / Math.asinh(L / s); return H / 2 - t * (H / 2 - PAD); };

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.parentElement.clientWidth;
    W = w; H = Math.round(Math.max(380, Math.min(640, w * 0.62))); PAD = w < 560 ? 18 : 28;
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px"; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function rad(c) { const m = coins[0] ? coins[0][4] : 1; return Math.max(1.6, Math.sqrt(c[4] / m) * Math.min(W, H) * 0.075); }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const cx = sx(0), cy = sy(0);
    // corner washes
    [["lead", cx, 0, W - cx, cy], ["fade", cx, cy, W - cx, H - cy], ["lag", 0, cy, cx, H - cy], ["rev", 0, 0, cx, cy]].forEach(([k, x, y, w, h]) => {
      ctx.fillStyle = col[k] + "0d"; ctx.fillRect(x, y, w, h);
    });
    ctx.font = "600 10.5px 'IBM Plex Mono',monospace"; ctx.textBaseline = "middle";
    ctx.strokeStyle = "rgba(255,255,255,.05)"; ctx.fillStyle = "rgba(233,237,244,.38)"; ctx.lineWidth = 1;
    [-50, -20, -5, 5, 20, 50, 100].forEach((v) => { const x = sx(v); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); ctx.textAlign = "center"; ctx.fillText(f(v).replace(".0", ""), x, H - 9); });
    ax().yt.filter((v) => v).forEach((v) => { const y = sy(v); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); ctx.textAlign = "left"; ctx.fillText(f(v).replace(".0", ""), 6, y - 7); });
    ctx.strokeStyle = "rgba(255,255,255,.22)"; ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.moveTo(0, cy); ctx.lineTo(W, cy); ctx.stroke();
    // corner names
    ctx.font = "700 11px 'IBM Plex Mono',monospace";
    [["lead", W - 12, 16, "right"], ["fade", W - 12, H - 26, "right"], ["lag", 12, H - 26, "left"], ["rev", 12, 16, "left"]].forEach(([k, x, y, a]) => {
      ctx.textAlign = a; ctx.fillStyle = col[k]; ctx.fillText(CORNERS.find((q) => q.k === k).name.toUpperCase() + "  " + Math.round(r.share[k] * 100) + "%", x, y);
    });
    // coins: small first so the giants sit on top
    const q = st.q;
    for (let i = r.pts.length - 1; i >= 0; i--) {
      const p = r.pts[i], x = sx(p.x), y = sy(p.y), rr = rad(p.c), hit = q && (p.c[1].toLowerCase() === q || p.c[2].toLowerCase().startsWith(q));
      ctx.globalAlpha = q && !hit ? 0.12 : rr > 4 ? 0.82 : 0.55;
      ctx.fillStyle = col[p.k]; ctx.beginPath(); ctx.arc(x, y, rr, 0, 7); ctx.fill();
      if (rr > 6 || hit) { ctx.globalAlpha = 1; ctx.strokeStyle = hit ? "#fff" : "rgba(6,8,12,.7)"; ctx.lineWidth = hit ? 2 : 1; ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
    // labels for the largest coins and any search hit
    ctx.font = "700 11px 'Public Sans',sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    r.pts.forEach((p, i) => {
      const hit = q && (p.c[1].toLowerCase() === q || p.c[2].toLowerCase().startsWith(q));
      if (i >= (W < 560 ? 8 : 18) && !hit) return;
      const x = sx(p.x), y = sy(p.y), rr = rad(p.c), ty = rr > 13 ? y : y - rr - 8;
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(6,8,12,.85)"; ctx.strokeText(p.c[1], x, ty); ctx.fillStyle = "#fff"; ctx.fillText(p.c[1], x, ty);
    });
    // the market itself: value-weighted centre of every coin
    const mx = sx(r.center[0]), my = sy(r.center[1]);
    ctx.strokeStyle = "#d8b26a"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(mx, my, 9, 0, 7); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(mx - 15, my); ctx.lineTo(mx - 5, my); ctx.moveTo(mx + 5, my); ctx.lineTo(mx + 15, my); ctx.moveTo(mx, my - 15); ctx.lineTo(mx, my - 5); ctx.moveTo(mx, my + 5); ctx.lineTo(mx, my + 15); ctx.stroke();
    ctx.font = "700 10px 'IBM Plex Mono',monospace"; ctx.fillStyle = "#d8b26a"; ctx.textAlign = "left"; ctx.fillText("MARKET", mx + 13, my + 13);
  }

  function glance() {
    const now = st.pulse === 6 ? "1H" : "24H";
    $("xv").textContent = verdict(r, st);
    $("xq").innerHTML = ["rev", "lead", "lag", "fade"].map((k) => {
      const q = CORNERS.find((c) => c.k === k);
      return '<div class="xq-c" style="--q:' + q.c + '"><p class="xq-n"><i></i>' + q.name + '<span>' + Math.round(r.share[k] * 100) + '%</span></p><p class="xq-l">' + q.line + '</p><div class="xq-m"><b style="width:' + (r.share[k] * 100).toFixed(1) + '%"></b></div><p class="xq-w">' + (r.who[k].map((s) => '<button type="button" data-s="' + esc(s) + '">' + esc(s) + '</button>').join("") || '<em>None</em>') + '<small>' + r.n[k].toLocaleString() + ' coins</small></p></div>';
    }).join("");
    $("xn").textContent = r.count.toLocaleString() + " coins · " + usd(r.total) + " · 7D × " + now + (st.vsBtc ? " vs BTC" : "");
    $("xy").textContent = (st.vsBtc ? "vs Bitcoin, " : "") + (st.pulse === 6 ? "last hour" : "last 24 hours") + " ↑";
    $("xx").textContent = (st.vsBtc ? "vs Bitcoin, " : "") + "last 7 days →";
  }

  function find(mx, my) {
    let best = null, bd = 1e9;
    for (const p of r.pts) { const d = Math.hypot(sx(p.x) - mx, sy(p.y) - my), rr = Math.max(rad(p.c), 6); if (d < rr && d < bd) { bd = d; best = p; } }
    return best;
  }
  function show(p, mx, my) {
    if (!p) { tip.hidden = true; tip.classList.remove("pin"); return; }
    const c = p.c, q = CORNERS.find((k) => k.k === p.k), cls = (v) => v >= 0 ? "up" : "dn";
    tip.innerHTML = '<div class="h"><b>' + esc(c[2]) + '</b><small>' + esc(c[1]) + '</small><em>#' + c[9] + '</em></div><div class="px">' + px(c[3]) + '</div><p class="xt-q" style="color:' + q.c + '">' + q.name + ' · ' + q.line.toLowerCase() + '</p><dl><dt>Market cap</dt><dd>' + usd(c[4]) + '</dd><dt>Volume 24h</dt><dd>' + usd(c[5]) + '</dd></dl><div class="ch"><span><i>1H</i><b class="' + cls(c[6]) + '">' + f(c[6]) + '</b></span><span><i>24H</i><b class="' + cls(c[7]) + '">' + f(c[7]) + '</b></span><span><i>7D</i><b class="' + cls(c[8]) + '">' + f(c[8]) + '</b></span></div>' + (st.pin === p ? '<a class="xt-go" href="' + BASE + '/bloom">Find it in Market Bloom →</a>' : "");
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight, x = sx(p.x), y = sy(p.y);
    let left = x + 16 + tw > W ? x - 16 - tw : x + 16; left = Math.max(8, Math.min(W - tw - 8, left));
    tip.style.left = left + "px"; tip.style.top = Math.max(8, Math.min(H - th - 8, y - th / 2)) + "px";
    tip.classList.toggle("pin", st.pin === p);
  }
  function render() { if (!coins.length) return; r = compass(coins, st); size(); draw(); glance(); if (st.pin) show(r.pts.find((p) => p.c === st.pin.c) || null); }

  function pt(e) { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; }
  cv.addEventListener("mousemove", (e) => { if (st.pin || !r) return; const [x, y] = pt(e), p = find(x, y); cv.style.cursor = p ? "pointer" : "default"; show(p); });
  cv.addEventListener("mouseleave", () => { if (!st.pin) show(null); });
  cv.addEventListener("click", (e) => { if (!r) return; const [x, y] = pt(e), p = find(x, y); st.pin = p && st.pin !== p ? p : null; show(st.pin || null); if (st.pin) show(st.pin); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { st.pin = null; show(null); } });
  document.querySelectorAll("[data-x]").forEach((g) => g.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    g.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
    const k = g.dataset.x, v = b.dataset.v; if (k === "pulse") st.pulse = +v; if (k === "vs") st.vsBtc = v === "btc"; if (k === "top") st.top = +v;
    st.pin = null; show(null); render();
  }));
  $("xs").addEventListener("input", (e) => { st.q = e.target.value.trim().toLowerCase(); if (r) draw(); });
  $("xq").addEventListener("click", (e) => { const b = e.target.closest("button[data-s]"); if (!b) return; $("xs").value = b.dataset.s; st.q = b.dataset.s.toLowerCase(); draw(); cv.scrollIntoView({ behavior: "smooth", block: "center" }); });
  let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(render, 120); });

  async function load() {
    try {
      const d = await (await fetch(BASE + "/bloom.json?t=" + Math.floor(Date.now() / 3e5), { cache: "no-store" })).json();
      coins = d.coins || []; at = d.headAt || "";
      if (!coins.length) { $("xv").textContent = "Market data is loading for the first time. Try again in a minute."; setTimeout(load, 30000); return; }
      $("xu").textContent = at ? "Updated " + new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "Live";
      render();
    } catch (e) { $("xv").textContent = "Could not load market data. Retrying…"; setTimeout(load, 20000); }
  }
  load(); setInterval(load, 5 * 60 * 1000);
}

const COMPASS_JS = `(${client.toString()})((${compass.toString()}),(${verdict.toString()}),${JSON.stringify(CORNERS)});`.replace(/<\/script/gi, "<\\/script");
// The browser has no `rel`, so inline it: compass() refers to it by name.
const REL_JS = `var rel=${rel.toString()};`;

const seg = (key, opts, on) => `<div class="bl-tf" role="group" data-x="${key}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === on}">${l}</button>`).join("")}</div>`;

export function compassBody({ esc, base }) {
  return `<main class="idx tool bloom compass" id="main"><p class="kick">Markets · Where the money is</p><h1>Market Compass</h1>
<p class="tool-dek">Every coin placed by two clocks at once: its trend over the past week (left to right) and its pulse right now (down to up). The four corners tell you, at a glance, how much of the market's value is leading, fading, lagging or reviving.</p>
<div class="ptabs" role="tablist"><a href="${esc(base)}/prices">Table (top 100)</a><a href="${esc(base)}/bloom">Bloom (whole market)</a><a href="${esc(base)}/compass" aria-current="page">Compass (where money is)</a></div>
<section class="bl-panel" aria-label="Market Compass">
<div class="bl-bar"><span class="bl-live"><i></i><span id="xu">Loading market</span></span>${seg("pulse", [["7", "24H"], ["6", "1H"]], "7")}${seg("vs", [["usd", "vs USD"], ["btc", "vs BTC"]], "usd")}${seg("top", [["100", "Top 100"], ["1000", "Top 1K"], ["0", "All"]], "1000")}<label class="bl-find"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" id="xs" placeholder="Find a coin" aria-label="Find a coin" autocomplete="off"></label></div>
<div class="xg"><p class="xv" id="xv" aria-live="polite">Reading the whole market…</p><p class="xn" id="xn"></p><div class="xq" id="xq"></div></div>
<div class="bl-stage xs"><span class="xa xa-y" id="xy">last 24 hours ↑</span><canvas id="xc" data-base="${esc(base)}" aria-label="Scatter of every coin: 7-day move across, latest move up and down, sized by market cap"></canvas><span class="xa xa-x" id="xx">last 7 days →</span><div class="bl-tip" id="xt" hidden></div></div>
<div class="bl-key"><span>Size = market cap</span><span>Colour = corner</span><span><b class="xk">⊕</b> Market = the value-weighted centre of every coin</span><span class="hint">Hover or tap a coin · tap a name above to find it</span></div>
</section>
<section class="xhow"><h2>How to read it</h2><ul><li><b style="color:#22d38a">Leading</b> (top right): up over the week and still climbing. Strength that is holding.</li><li><b style="color:#f2b84b">Fading</b> (bottom right): up over the week but falling now. Gains being taken.</li><li><b style="color:#ff5c6c">Lagging</b> (bottom left): down over the week and still falling.</li><li><b style="color:#5aa9ff">Reviving</b> (top left): down over the week but bouncing now. Watch whether it lasts.</li></ul><p>Switch to <b>vs BTC</b> to see which coins are beating Bitcoin rather than the dollar. The gold <b>Market</b> marker is where the whole market sits once every coin is weighted by its value. This is a picture of recent moves, not a forecast or advice.</p></section>
<p class="tool-src">Market data: <a href="https://www.coinlore.com/" rel="noopener" target="_blank">CoinLore</a>, refreshed every 30 minutes.</p>
</main><script>var __name=function(f){return f};${REL_JS}${COMPASS_JS}</script>`; // the bundler wraps functions in __name(); they reach the browser as text
}
