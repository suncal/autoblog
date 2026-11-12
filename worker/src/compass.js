// Market Compass: every coin placed by its trend (7-day move) against its pulse (24h or 1h move),
// so the four corners say where the market's money is right now. Reads the same /bloom.json as Market Bloom.
// Coin rows: [id, SYMBOL, name, price, mcap, vol24, ch1h, ch24h, ch7d, rank].
import { bloomData } from "./bloom.js";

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

// Hourly snapshots, so the page can show where coins came from (rotation trails) and how corner shares moved.
// Each row keeps the top coins as [SYMBOL, 7d %, 24h %, 1h %] plus corner shares in USD and vs-BTC terms. Kept 8 days.
// History starts the hour this shipped; nothing is back-filled or estimated.
export const HIST_KEEP = 60, HIST_DAYS = 8;
const HIST_SQL = "CREATE TABLE IF NOT EXISTS mkt_hist (at TEXT PRIMARY KEY, data TEXT)";
export function snapRow(coins) {
  const live = coins.filter((c) => c[4] > 0 && Number.isFinite(c[8]) && Number.isFinite(c[7]));
  const sh = (vsBtc) => { const r = compass(live, { pulse: 7, top: 1000, vsBtc }); return ["lead", "fade", "lag", "rev"].map((k) => Math.round(r.share[k] * 1000) / 1000); };
  return { s: sh(false), b: sh(true), c: live.slice(0, HIST_KEEP).map((c) => [c[1], c[8], c[7], Number.isFinite(c[6]) ? c[6] : null]) };
}
export async function snapshot(env, { now = Date.now(), data } = {}) {
  await env.DB.prepare(HIST_SQL).run();
  const last = await env.DB.prepare("SELECT at FROM mkt_hist ORDER BY at DESC LIMIT 1").first();
  if (last && now - Date.parse(last.at) < 55 * 60e3) return null;
  const m = data || (await bloomData(env));
  if (!m.coins?.length || !m.headAt || now - Date.parse(m.headAt) > 90 * 60e3) return null; // only snapshot fresh data
  const at = new Date(now).toISOString();
  await env.DB.prepare("INSERT OR IGNORE INTO mkt_hist (at,data) VALUES (?,?)").bind(at, JSON.stringify(snapRow(m.coins))).run();
  await env.DB.prepare("DELETE FROM mkt_hist WHERE at<?").bind(new Date(now - HIST_DAYS * 864e5).toISOString()).run();
  return at;
}
export async function historyData(env) {
  await env.DB.prepare(HIST_SQL).run();
  const rows = (await env.DB.prepare("SELECT at,data FROM mkt_hist ORDER BY at").all()).results || [];
  return { rows: rows.map((r) => ({ at: r.at, ...JSON.parse(r.data) })) };
}

// Browser code. Serialised with toString(), so it must not use anything from module scope.
function client(compass, verdict, CORNERS) {
  const $ = (id) => document.getElementById(id), cv = $("xc"), ctx = cv.getContext("2d"), tip = $("xt");
  const hv = $("xh"), hx = hv.getContext("2d");
  const BASE = cv.dataset.base, col = Object.fromEntries(CORNERS.map((q) => [q.k, q.c])), cn = Object.fromEntries(CORNERS.map((q) => [q.k, q.name]));
  const st = { pulse: 7, vsBtc: false, top: 1000, size: "cap", trail: 0, q: "", pin: null, tab: "all", sort: 4, dir: -1 };
  let coins = [], at = "", r = null, W = 0, H = 0, PAD = 0, hist = [], maxV = 1;
  const esc = (s) => String(s).replace(/[&<>"']/g, (m) => "&#" + m.charCodeAt(0) + ";");
  const f = (v) => (v >= 0 ? "+" : "") + (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) + "%";
  const usd = (v) => v >= 1e12 ? "$" + (v / 1e12).toFixed(2) + "T" : v >= 1e9 ? "$" + (v / 1e9).toFixed(1) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(1) + "M" : "$" + Math.round(v).toLocaleString();
  const px = (v) => v >= 1 ? "$" + v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "$" + v.toPrecision(3);
  const cls = (v) => v >= 0 ? "up" : "dn";
  const isHit = (c) => st.q && (c[1].toLowerCase() === st.q || c[2].toLowerCase().startsWith(st.q));
  // asinh scale: small moves get room, a +400% outlier still fits on the chart.
  const ax = () => st.pulse === 6 ? { y: [0.5, 15], yt: [-10, -3, -1, 0, 1, 3, 10] } : { y: [2, 40], yt: [-30, -10, -3, 0, 3, 10, 30] };
  const sx = (v) => { const s = 5, L = 120, t = Math.asinh(Math.max(-L, Math.min(L, v)) / s) / Math.asinh(L / s); return W / 2 + t * (W / 2 - PAD); };
  const sy = (v) => { const [s, L] = ax().y, t = Math.asinh(Math.max(-L, Math.min(L, v)) / s) / Math.asinh(L / s); return H / 2 - t * (H / 2 - PAD); };

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.parentElement.clientWidth;
    W = w; H = Math.round(Math.max(380, Math.min(640, w * 0.62))); PAD = w < 560 ? 18 : 28;
    cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + "px"; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function rad(c) {
    const v = st.size === "vol" ? c[5] / maxV : c[4] / (coins[0] ? coins[0][4] : 1);
    return Math.max(1.6, Math.sqrt(Math.max(0, v)) * Math.min(W, H) * 0.075);
  }

  // The saved hourly snapshot closest to `h` hours ago, if one is close enough to be honest about.
  function ago(h) {
    if (!hist.length) return null;
    const t = Date.now() - h * 36e5; let b = null, bd = 1e18;
    for (const row of hist) { const d = Math.abs(Date.parse(row.at) - t); if (d < bd) { bd = d; b = row; } }
    return bd <= Math.max(3, h * 0.15) * 36e5 ? b : null;
  }
  // Where a coin sat on the chart in a saved snapshot, on today's axes.
  function then(row, sym) {
    const e = row.c.find((x) => x[0] === sym); if (!e) return null;
    const y = st.pulse === 6 ? e[3] : e[2]; if (!Number.isFinite(y)) return null;
    if (!st.vsBtc) return [e[1], y];
    const b = row.c.find((x) => x[0] === "BTC"); if (!b) return null;
    return [rel(e[1], b[1]), rel(y, st.pulse === 6 ? b[3] : b[2])];
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const cx = sx(0), cy = sy(0);
    // corner washes, brighter towards each outer corner
    [["lead", cx, 0, W - cx, cy, W, 0], ["fade", cx, cy, W - cx, H - cy, W, H], ["lag", 0, cy, cx, H - cy, 0, H], ["rev", 0, 0, cx, cy, 0, 0]].forEach(([k, x, y, w, h, gx, gy]) => {
      const g = ctx.createRadialGradient(gx, gy, 0, gx, gy, Math.max(w, h) * 1.1);
      g.addColorStop(0, col[k] + "26"); g.addColorStop(1, col[k] + "05"); ctx.fillStyle = g; ctx.fillRect(x, y, w, h);
    });
    ctx.font = "600 10.5px 'IBM Plex Mono',monospace"; ctx.textBaseline = "middle";
    ctx.strokeStyle = "rgba(255,255,255,.05)"; ctx.fillStyle = "rgba(233,237,244,.38)"; ctx.lineWidth = 1;
    [-50, -20, -5, 5, 20, 50, 100].forEach((v) => { const x = sx(v); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); ctx.textAlign = "center"; ctx.fillText(f(v).replace(".0", ""), x, H - 9); });
    ax().yt.filter((v) => v).forEach((v) => { const y = sy(v); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); ctx.textAlign = "left"; ctx.fillText(f(v).replace(".0", ""), 6, y - 7); });
    ctx.strokeStyle = "rgba(255,255,255,.22)"; ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.moveTo(0, cy); ctx.lineTo(W, cy); ctx.stroke();
    ctx.font = "700 11px 'IBM Plex Mono',monospace";
    [["lead", W - 12, 16, "right"], ["fade", W - 12, H - 26, "right"], ["lag", 12, H - 26, "left"], ["rev", 12, 16, "left"]].forEach(([k, x, y, a]) => {
      ctx.textAlign = a; ctx.fillStyle = col[k]; ctx.fillText(cn[k].toUpperCase() + "  " + Math.round(r.share[k] * 100) + "%", x, y);
    });
    // trails: where the biggest coins (and any you picked) were 24 hours or 7 days ago
    const row = st.trail ? ago(st.trail) : null; $("xtn").hidden = !st.trail || !!row;
    if (row) {
      const want = new Set(r.pts.slice(0, W < 560 ? 8 : 12).map((p) => p.c[1])); if (st.pin) want.add(st.pin.c[1]);
      r.pts.forEach((p) => { if (isHit(p.c)) want.add(p.c[1]); });
      r.pts.forEach((p) => {
        if (!want.has(p.c[1])) return; const o = then(row, p.c[1]); if (!o) return;
        const x0 = sx(o[0]), y0 = sy(o[1]), x1 = sx(p.x), y1 = sy(p.y), g = ctx.createLinearGradient(x0, y0, x1, y1);
        g.addColorStop(0, col[p.k] + "00"); g.addColorStop(1, col[p.k] + "dd");
        ctx.strokeStyle = g; ctx.lineWidth = 2.2; ctx.lineCap = "round"; ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
        ctx.fillStyle = "rgba(233,237,244,.55)"; ctx.beginPath(); ctx.arc(x0, y0, 2.2, 0, 7); ctx.fill();
      });
    }
    // coins: small first so the giants sit on top; the ten largest glow
    for (let i = r.pts.length - 1; i >= 0; i--) {
      const p = r.pts[i], x = sx(p.x), y = sy(p.y), rr = rad(p.c), hit = isHit(p.c), pin = st.pin && st.pin.c === p.c;
      ctx.globalAlpha = st.q && !hit ? 0.12 : rr > 4 ? 0.85 : 0.55;
      if (i < 10 && !st.q) { ctx.shadowColor = col[p.k]; ctx.shadowBlur = 18; }
      const g = ctx.createRadialGradient(x - rr * 0.35, y - rr * 0.35, rr * 0.1, x, y, rr);
      g.addColorStop(0, rr > 8 ? "#ffffff55" : col[p.k]); g.addColorStop(0.35, col[p.k]); g.addColorStop(1, col[p.k] + "aa");
      ctx.fillStyle = rr > 4 ? g : col[p.k]; ctx.beginPath(); ctx.arc(x, y, rr, 0, 7); ctx.fill(); ctx.shadowBlur = 0;
      if (rr > 6 || hit || pin) { ctx.globalAlpha = 1; ctx.strokeStyle = hit || pin ? "#fff" : "rgba(6,8,12,.7)"; ctx.lineWidth = hit || pin ? 2 : 1; ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
    ctx.font = "700 11px 'Public Sans',sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    r.pts.forEach((p, i) => {
      if (i >= (W < 560 ? 8 : 18) && !isHit(p.c) && !(st.pin && st.pin.c === p.c)) return;
      const x = sx(p.x), y = sy(p.y), rr = rad(p.c), ty = rr > 13 ? y : y - rr - 8;
      ctx.lineWidth = 3; ctx.strokeStyle = "rgba(6,8,12,.85)"; ctx.strokeText(p.c[1], x, ty); ctx.fillStyle = "#fff"; ctx.fillText(p.c[1], x, ty);
    });
    // the market itself: value-weighted centre of every coin
    const mx = sx(r.center[0]), my = sy(r.center[1]);
    ctx.shadowColor = "#d8b26a"; ctx.shadowBlur = 14; ctx.strokeStyle = "#d8b26a"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(mx, my, 9, 0, 7); ctx.stroke(); ctx.shadowBlur = 0;
    ctx.beginPath(); ctx.moveTo(mx - 15, my); ctx.lineTo(mx - 5, my); ctx.moveTo(mx + 5, my); ctx.lineTo(mx + 15, my); ctx.moveTo(mx, my - 15); ctx.lineTo(mx, my - 5); ctx.moveTo(mx, my + 5); ctx.lineTo(mx, my + 15); ctx.stroke();
    ctx.font = "700 10px 'IBM Plex Mono',monospace"; ctx.fillStyle = "#d8b26a"; ctx.textAlign = "left"; ctx.fillText("MARKET", mx + 13, my + 13);
  }

  // Headline numbers, each computed straight from the coin list (and the saved history for the 24h change).
  function kpis() {
    const live = coins.filter((c) => c[4] > 0), use = st.top ? live.slice(0, st.top) : live, n = use.length || 1;
    const up24 = use.filter((c) => c[7] > 0).length / n, up7 = use.filter((c) => c[8] > 0).length / n;
    const tot = use.reduce((a, c) => a + c[4], 0) || 1, w24 = use.reduce((a, c) => a + c[4] * (c[7] || 0), 0) / tot, w7 = use.reduce((a, c) => a + c[4] * (c[8] || 0), 0) / tot;
    const btc = live.find((c) => c[1] === "BTC"), t100 = live.slice(0, 100).filter((c) => c !== btc), beat = btc ? t100.filter((c) => c[8] > btc[8]).length : null;
    const now = compass(coins, { pulse: 7, top: 1000, vsBtc: st.vsBtc }), inflow = now.share.lead + now.share.rev;
    const old = ago(24), os = old ? (st.vsBtc ? old.b : old.s) : null, d = os ? inflow - (os[0] + os[3]) : null;
    const pc = (v) => Math.round(v * 100) + "%", pp = (v) => (v >= 0 ? "+" : "−") + Math.abs(Math.round(v * 100)) + " pts";
    const card = (l, v, s, c) => '<div class="xkp-c"><p>' + l + '</p><b class="' + (c || "") + '">' + v + '</b><small>' + s + '</small></div>';
    $("xkp").innerHTML =
      card("Inflow", pc(inflow), d == null ? "Leading + Reviving, 24H" + (st.vsBtc ? " vs BTC" : "") : '<span class="' + cls(d) + '">' + pp(d) + "</span> vs 24h ago", inflow >= 0.5 ? "up" : "dn") +
      card("Breadth 24H", pc(up24), "of " + n.toLocaleString() + " coins up today", up24 >= 0.5 ? "up" : "dn") +
      card("Breadth 7D", pc(up7), "up on the week", up7 >= 0.5 ? "up" : "dn") +
      card("Market move", f(w24), "value-weighted 24H · 7D " + f(w7), cls(w24)) +
      card("Beating BTC", beat == null ? "—" : beat + "/" + t100.length, "top-100 coins, 7D", beat != null && beat >= t100.length / 2 ? "up" : "dn");
  }

  function glance() {
    const now = st.pulse === 6 ? "1H" : "24H";
    $("xv").textContent = verdict(r, st);
    $("xq").innerHTML = ["rev", "lead", "lag", "fade"].map((k) => {
      const q = CORNERS.find((c) => c.k === k);
      return '<div class="xq-c" style="--q:' + q.c + '"><p class="xq-n"><i></i>' + q.name + '<span>' + Math.round(r.share[k] * 100) + '%</span></p><p class="xq-l">' + q.line + '</p><div class="xq-m"><b style="width:' + (r.share[k] * 100).toFixed(1) + '%"></b></div><p class="xq-w">' + (r.who[k].map((s) => '<button type="button" data-s="' + esc(s) + '">' + esc(s) + '</button>').join("") || '<em>None</em>') + '<small>' + r.n[k].toLocaleString() + ' coins</small></p></div>';
    }).join("");
    $("xn").textContent = r.count.toLocaleString() + " coins · " + usd(r.total) + " · 7D × " + now + (st.vsBtc ? " vs BTC" : "") + " · size = " + (st.size === "vol" ? "24H volume" : "market cap");
    $("xy").textContent = (st.vsBtc ? "vs Bitcoin, " : "") + (st.pulse === 6 ? "last hour" : "last 24 hours") + " ↑";
    $("xx").textContent = (st.vsBtc ? "vs Bitcoin, " : "") + "last 7 days →";
    $("xsz").textContent = "Size = " + (st.size === "vol" ? "24H volume" : "market cap");
  }

  // Stacked share of market value per corner, one column per hourly snapshot plus the live reading.
  function strip() {
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = hv.parentElement.clientWidth, h = 132;
    hv.width = w * dpr; hv.height = h * dpr; hv.style.height = h + "px"; hx.setTransform(dpr, 0, 0, dpr, 0, 0); hx.clearRect(0, 0, w, h);
    const live = compass(coins, { pulse: 7, top: 1000, vsBtc: st.vsBtc }), order = ["lead", "rev", "fade", "lag"], idx = { lead: 0, fade: 1, lag: 2, rev: 3 };
    const pts = hist.map((row) => ({ t: Date.parse(row.at), s: st.vsBtc ? row.b : row.s })).concat([{ t: Date.now(), s: ["lead", "fade", "lag", "rev"].map((k) => live.share[k]) }]);
    const first = hist[0] ? new Date(hist[0].at) : new Date();
    $("xhn").textContent = hist.length ? "Hourly since " + first.toLocaleString([], { month: "short", day: "numeric", hour: "numeric" }) + (st.vsBtc ? " · vs BTC" : "") : "";
    if (pts.length < 3) {
      hx.font = "600 12px 'Public Sans',sans-serif"; hx.fillStyle = "rgba(233,237,244,.55)"; hx.textAlign = "center"; hx.textBaseline = "middle";
      hx.fillText("Recording started " + first.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + ". This chart fills in as hourly snapshots arrive.", w / 2, h / 2);
      return;
    }
    const t0 = pts[0].t, t1 = pts.at(-1).t, X = (t) => 2 + ((t - t0) / Math.max(1, t1 - t0)) * (w - 4), Y = (v) => h - 2 - v * (h - 4);
    let base = pts.map(() => 0);
    order.forEach((k) => {
      const top = pts.map((p, i) => base[i] + (p.s[idx[k]] || 0));
      hx.beginPath(); pts.forEach((p, i) => (i ? hx.lineTo : hx.moveTo).call(hx, X(p.t), Y(top[i])));
      for (let i = pts.length - 1; i >= 0; i--) hx.lineTo(X(pts[i].t), Y(base[i]));
      hx.closePath(); hx.fillStyle = col[k] + (k === "lead" || k === "rev" ? "cc" : "66"); hx.fill();
      base = top;
    });
    hx.strokeStyle = "rgba(255,255,255,.5)"; hx.setLineDash([3, 4]); hx.lineWidth = 1; hx.beginPath(); hx.moveTo(0, Y(0.5)); hx.lineTo(w, Y(0.5)); hx.stroke(); hx.setLineDash([]);
    hx.font = "600 10px 'IBM Plex Mono',monospace"; hx.fillStyle = "rgba(255,255,255,.75)"; hx.textAlign = "left"; hx.textBaseline = "top"; hx.fillText("50%", 6, Y(0.5) + 3);
  }

  // Screener: the same coins as the chart, filterable by corner and sortable by any column.
  function table() {
    const n = r.n, tabs = [["all", "All", r.count]].concat(CORNERS.map((q) => [q.k, q.name, n[q.k]]));
    $("xrt").innerHTML = tabs.map(([k, l, c]) => '<button type="button" data-t="' + k + '" aria-pressed="' + (st.tab === k) + '"' + (k !== "all" ? ' style="--q:' + col[k] + '"' : "") + '>' + l + ' <small>' + c.toLocaleString() + '</small></button>').join("");
    const key = (c) => st.sort === "vc" ? (c[4] ? c[5] / c[4] : 0) : c[st.sort];
    const rows = r.pts.filter((p) => st.tab === "all" || p.k === st.tab).filter((p) => !st.q || isHit(p.c)).sort((a, b) => ((key(a.c) || 0) - (key(b.c) || 0)) * st.dir).slice(0, 25);
    document.querySelectorAll("#xr th[data-k]").forEach((th) => th.setAttribute("aria-sort", String(st.sort) === th.dataset.k ? (st.dir < 0 ? "descending" : "ascending") : "none"));
    $("xrb").innerHTML = rows.map((p) => {
      const c = p.c, vc = c[4] ? c[5] / c[4] * 100 : 0;
      return '<tr data-s="' + esc(c[1]) + '"' + (st.pin && st.pin.c === c ? ' class="on"' : "") + '><td><b>' + esc(c[1]) + '</b><small>' + esc(c[2]) + '</small></td><td><span class="xr-q" style="--q:' + col[p.k] + '">' + cn[p.k] + '</span></td><td>' + px(c[3]) + '</td><td class="' + cls(c[6]) + '">' + f(c[6] || 0) + '</td><td class="' + cls(c[7]) + '">' + f(c[7]) + '</td><td class="' + cls(c[8]) + '">' + f(c[8]) + '</td><td>' + usd(c[4]) + '</td><td>' + vc.toFixed(1) + '%</td></tr>';
    }).join("") || '<tr><td colspan="8" class="xr-e">No coins match.</td></tr>';
  }

  function find(mx, my) {
    let best = null, bd = 1e9;
    for (const p of r.pts) { const d = Math.hypot(sx(p.x) - mx, sy(p.y) - my), rr = Math.max(rad(p.c), 6); if (d < rr && d < bd) { bd = d; best = p; } }
    return best;
  }
  function show(p) {
    if (!p) { tip.hidden = true; tip.classList.remove("pin"); return; }
    const c = p.c, q = CORNERS.find((k) => k.k === p.k), row = st.trail ? ago(st.trail) : null, o = row ? then(row, c[1]) : null;
    const moved = o ? '<p class="xt-tr">' + (st.trail === 24 ? "24 hours" : "7 days") + " ago it sat in " + cn[o[0] >= 0 ? (o[1] >= 0 ? "lead" : "fade") : (o[1] >= 0 ? "rev" : "lag")] + "</p>" : "";
    tip.innerHTML = '<div class="h"><b>' + esc(c[2]) + '</b><small>' + esc(c[1]) + '</small><em>#' + c[9] + '</em></div><div class="px">' + px(c[3]) + '</div><p class="xt-q" style="color:' + q.c + '">' + q.name + ' · ' + q.line.toLowerCase() + '</p>' + moved + '<dl><dt>Market cap</dt><dd>' + usd(c[4]) + '</dd><dt>Volume 24h</dt><dd>' + usd(c[5]) + '</dd><dt>Vol / cap</dt><dd>' + (c[4] ? (c[5] / c[4] * 100).toFixed(1) : "0") + '%</dd></dl><div class="ch"><span><i>1H</i><b class="' + cls(c[6]) + '">' + f(c[6] || 0) + '</b></span><span><i>24H</i><b class="' + cls(c[7]) + '">' + f(c[7]) + '</b></span><span><i>7D</i><b class="' + cls(c[8]) + '">' + f(c[8]) + '</b></span></div>' + (st.pin === p ? '<a class="xt-go" href="' + BASE + '/bloom">Find it in Market Bloom →</a>' : "");
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight, x = sx(p.x), y = sy(p.y);
    let left = x + 16 + tw > W ? x - 16 - tw : x + 16; left = Math.max(8, Math.min(W - tw - 8, left));
    tip.style.left = left + "px"; tip.style.top = Math.max(8, Math.min(H - th - 8, y - th / 2)) + "px";
    tip.classList.toggle("pin", st.pin === p);
  }

  // The view lives in the URL hash, so a link opens exactly this picture.
  function save() {
    const h = "p=" + (st.pulse === 6 ? "1h" : "24h") + "&vs=" + (st.vsBtc ? "btc" : "usd") + "&top=" + st.top + "&size=" + st.size + "&trail=" + st.trail + (st.pin ? "&coin=" + encodeURIComponent(st.pin.c[1]) : "");
    try { history.replaceState(null, "", "#" + h); } catch (e) {}
  }
  function restore() {
    const h = new URLSearchParams(location.hash.slice(1)), set = (k, v) => { const g = document.querySelector('[data-x="' + k + '"]'); if (g) g.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.v === String(v) ? "true" : "false")); };
    if (h.get("p") === "1h") st.pulse = 6; if (h.get("vs") === "btc") st.vsBtc = true;
    if (["100", "1000", "0"].includes(h.get("top"))) st.top = +h.get("top"); if (h.get("size") === "vol") st.size = "vol";
    if (["24", "168"].includes(h.get("trail"))) st.trail = +h.get("trail");
    set("pulse", st.pulse); set("vs", st.vsBtc ? "btc" : "usd"); set("top", st.top); set("size", st.size); set("trail", st.trail);
    return h.get("coin");
  }
  let want = restore();

  function render() {
    if (!coins.length) return;
    maxV = coins.reduce((a, c) => Math.max(a, c[4] > 0 ? c[5] || 0 : 0), 1);
    r = compass(coins, st);
    if (st.size === "vol") r.pts.sort((a, b) => (b.c[5] || 0) - (a.c[5] || 0)); // the glow and labels follow the size you chose
    if (want) { const p = r.pts.find((x) => x.c[1] === want); want = null; if (p) st.pin = p; }
    if (st.pin) st.pin = r.pts.find((p) => p.c === st.pin.c) || null;
    size(); draw(); glance(); kpis(); strip(); table(); save();
    if (st.pin) show(st.pin);
  }

  function pt(e) { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; }
  cv.addEventListener("mousemove", (e) => { if (st.pin || !r) return; const [x, y] = pt(e), p = find(x, y); cv.style.cursor = p ? "pointer" : "default"; show(p); });
  cv.addEventListener("mouseleave", () => { if (!st.pin) show(null); });
  cv.addEventListener("click", (e) => { if (!r) return; const [x, y] = pt(e), p = find(x, y); st.pin = p && st.pin !== p ? p : null; draw(); table(); save(); show(st.pin); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && st.pin) { st.pin = null; show(null); draw(); table(); save(); } });
  document.querySelectorAll("[data-x]").forEach((g) => g.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    g.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
    const k = g.dataset.x, v = b.dataset.v;
    if (k === "pulse") st.pulse = +v; if (k === "vs") st.vsBtc = v === "btc"; if (k === "top") st.top = +v; if (k === "size") st.size = v; if (k === "trail") st.trail = +v;
    show(null); render();
  }));
  $("xs").addEventListener("input", (e) => { st.q = e.target.value.trim().toLowerCase(); if (r) { draw(); table(); } });
  $("xq").addEventListener("click", (e) => { const b = e.target.closest("button[data-s]"); if (!b) return; $("xs").value = b.dataset.s; st.q = b.dataset.s.toLowerCase(); draw(); table(); cv.scrollIntoView({ behavior: "smooth", block: "center" }); });
  $("xrt").addEventListener("click", (e) => { const b = e.target.closest("button[data-t]"); if (!b) return; st.tab = b.dataset.t; table(); });
  document.querySelectorAll("#xr th[data-k]").forEach((th) => th.addEventListener("click", () => {
    const k = th.dataset.k === "vc" ? "vc" : +th.dataset.k; st.dir = st.sort === k ? -st.dir : -1; st.sort = k; table();
  }));
  $("xrb").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-s]"); if (!tr || !r) return;
    st.pin = r.pts.find((p) => p.c[1] === tr.dataset.s) || null; draw(); table(); save();
    cv.scrollIntoView({ behavior: "smooth", block: "center" }); setTimeout(() => show(st.pin), 350);
  });
  $("xcopy").addEventListener("click", async (e) => {
    const b = e.currentTarget; save();
    try { await navigator.clipboard.writeText(location.href); b.textContent = "Link copied"; } catch (x) { b.textContent = "Copy failed"; }
    setTimeout(() => (b.textContent = "Copy link"), 1800);
  });
  $("xpng").addEventListener("click", () => {
    if (!r) return; const dpr = cv.width / W, o = document.createElement("canvas"), g = o.getContext("2d");
    o.width = cv.width; o.height = cv.height + 46 * dpr; g.fillStyle = "#0b0e14"; g.fillRect(0, 0, o.width, o.height); g.drawImage(cv, 0, 0);
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.textBaseline = "middle";
    g.font = "700 13px 'IBM Plex Mono',monospace"; g.fillStyle = "#d8b26a"; g.textAlign = "left"; g.fillText("cryptoborne.com · Market Compass", 14, H + 23);
    g.font = "500 11px 'IBM Plex Mono',monospace"; g.fillStyle = "#8b94a7"; g.textAlign = "right";
    g.fillText((at ? new Date(at) : new Date()).toISOString().slice(0, 16).replace("T", " ") + " UTC · 7D × " + (st.pulse === 6 ? "1H" : "24H") + (st.vsBtc ? " vs BTC" : "") + " · data: CoinLore", W - 14, H + 23);
    const a = document.createElement("a"); a.download = "market-compass-" + new Date().toISOString().slice(0, 10) + ".png"; a.href = o.toDataURL("image/png"); a.click();
  });
  let rt; window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(render, 120); });

  async function loadHist() {
    try { const d = await (await fetch(BASE + "/compass-history.json?t=" + Math.floor(Date.now() / 6e5), { cache: "no-store" })).json(); hist = d.rows || []; if (r) render(); } catch (e) {}
  }
  async function load() {
    try {
      const d = await (await fetch(BASE + "/bloom.json?t=" + Math.floor(Date.now() / 3e5), { cache: "no-store" })).json();
      coins = d.coins || []; at = d.headAt || "";
      if (!coins.length) { $("xv").textContent = "Market data is loading for the first time. Try again in a minute."; setTimeout(load, 30000); return; }
      $("xu").textContent = at ? "Updated " + new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "Live";
      render();
    } catch (e) { $("xv").textContent = "Could not load market data. Retrying…"; setTimeout(load, 20000); }
  }
  load(); loadHist(); setInterval(() => { load(); loadHist(); }, 5 * 60 * 1000);
}

const COMPASS_JS = `(${client.toString()})((${compass.toString()}),(${verdict.toString()}),${JSON.stringify(CORNERS)});`.replace(/<\/script/gi, "<\\/script");
// The browser has no `rel`, so inline it: compass() and the trails refer to it by name.
const REL_JS = `var rel=${rel.toString()};`;

const seg = (key, opts, on) => `<div class="bl-tf" role="group" data-x="${key}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${v === on}">${l}</button>`).join("")}</div>`;
const th = (k, l) => `<th scope="col" data-k="${k}" aria-sort="${k === "4" ? "descending" : "none"}"><button type="button">${l}</button></th>`;

export function compassBody({ esc, base }) {
  return `<main class="idx tool bloom compass" id="main"><p class="kick">Markets · Where the money is</p><h1>Market Compass</h1>
<p class="tool-dek">Every coin placed by two clocks at once: its trend over the past week (left to right) and its pulse right now (down to up). The four corners tell you, at a glance, how much of the market's value is leading, fading, lagging or reviving, and the trails show where it came from.</p>
<div class="ptabs" role="tablist"><a href="${esc(base)}/prices">Table (top 100)</a><a href="${esc(base)}/bloom">Bloom (whole market)</a><a href="${esc(base)}/compass" aria-current="page">Compass (where money is)</a></div>
<section class="bl-panel" aria-label="Market Compass">
<div class="bl-bar"><span class="bl-live"><i></i><span id="xu">Loading market</span></span>${seg("pulse", [["7", "24H"], ["6", "1H"]], "7")}${seg("vs", [["usd", "vs USD"], ["btc", "vs BTC"]], "usd")}${seg("top", [["100", "Top 100"], ["1000", "Top 1K"], ["0", "All"]], "1000")}<label class="bl-find"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" id="xs" placeholder="Find a coin" aria-label="Find a coin" autocomplete="off"></label></div>
<div class="bl-bar xbar2"><span class="xlab">Size</span>${seg("size", [["cap", "Market cap"], ["vol", "Volume"]], "cap")}<span class="xlab">Trails</span>${seg("trail", [["0", "Off"], ["24", "24H"], ["168", "7D"]], "0")}<span class="xact"><button type="button" id="xcopy">Copy link</button><button type="button" id="xpng">Download PNG</button></span></div>
<div class="xkp" id="xkp" aria-live="polite"></div>
<div class="xg"><p class="xv" id="xv" aria-live="polite">Reading the whole market…</p><p class="xn" id="xn"></p><div class="xq" id="xq"></div></div>
<div class="bl-stage xs"><span class="xa xa-y" id="xy">last 24 hours ↑</span><canvas id="xc" data-base="${esc(base)}" aria-label="Scatter of every coin: 7-day move across, latest move up and down, sized by market cap"></canvas><span class="xa xa-x" id="xx">last 7 days →</span><p class="xtn" id="xtn" hidden>Trails need saved history from that long ago. Hourly snapshots are recording now, so they appear as history builds up.</p><div class="bl-tip" id="xt" hidden></div></div>
<div class="bl-key"><span id="xsz">Size = market cap</span><span>Colour = corner</span><span><b class="xk">⊕</b> Market = the value-weighted centre of every coin</span><span class="hint">Hover or tap a coin · tap a row below to find it</span></div>
<div class="xhs"><div class="xhs-h"><b>Where the money sat, hour by hour</b><span id="xhn"></span></div><canvas id="xh" aria-label="Share of market value in each corner over time"></canvas><div class="xhs-k">${CORNERS.map((q) => `<span><i style="background:${q.c}"></i>${q.name}</span>`).join("")}<span class="xhs-m">Dashed line = half the market. Inflow (Leading + Reviving) is the solid band at the bottom.</span></div></div>
<div class="xr"><div class="xr-t" id="xrt" role="group" aria-label="Filter by corner"></div><div class="xr-w"><table id="xr"><thead><tr><th scope="col">Coin</th><th scope="col">Corner</th>${th("3", "Price")}${th("6", "1H")}${th("7", "24H")}${th("8", "7D")}${th("4", "Market cap")}${th("vc", "Vol / cap")}</tr></thead><tbody id="xrb"></tbody></table></div><p class="xr-n">Top 25 by the column you sort. Tap a row to pin that coin on the chart.</p></div>
</section>
<section class="xhow"><h2>How to read it</h2><ul><li><b style="color:#22d38a">Leading</b> (top right): up over the week and still climbing. Strength that is holding.</li><li><b style="color:#f2b84b">Fading</b> (bottom right): up over the week but falling now. Gains being taken.</li><li><b style="color:#ff5c6c">Lagging</b> (bottom left): down over the week and still falling.</li><li><b style="color:#5aa9ff">Reviving</b> (top left): down over the week but bouncing now. Watch whether it lasts.</li></ul><p>Switch to <b>vs BTC</b> to see which coins are beating Bitcoin rather than the dollar. Turn on <b>Trails</b> to see where the biggest coins sat 24 hours or 7 days ago. <b>Inflow</b> is the share of market value in Leading plus Reviving. <b>Breadth</b> counts coins, not dollars. The gold <b>Market</b> marker is where the whole market sits once every coin is weighted by its value. This is a picture of recent moves, not a forecast or advice.</p></section>
<p class="tool-src">Market data: <a href="https://www.coinlore.com/" rel="noopener" target="_blank">CoinLore</a>, refreshed every 30 minutes. History: hourly snapshots saved by this site, kept for 8 days.</p>
</main><script>var __name=function(f){return f};${REL_JS}${COMPASS_JS}</script>`; // the bundler wraps functions in __name(); they reach the browser as text
}
