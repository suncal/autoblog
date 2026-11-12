// CryptoBorne reader tools: live prices table, converter, glossary and search.
// Market data comes from CoinGecko's public API, fetched server-side and cached at the edge for 3 minutes.
// CoinGecko throttles Cloudflare's shared IPs, so CoinPaprika's public API is the fallback; the page names whichever source was used.
// CoinLore (the source behind Market Bloom) is the third live source. Every good fetch is saved to D1, so if all three
// are down the pages show the last real prices with the time they were taken; nothing is ever invented.

const CG = "https://api.coingecko.com/api/v3";
const CP = "https://api.coinpaprika.com/v1";
const TTL = 180;

async function cached(url) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(url);
  if (cache) { const hit = await cache.match(key); if (hit) return hit.json(); }
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "CryptoBorne/1.0 (+https://cryptoborne.com)" }, cf: { cacheTtl: TTL } });
  if (!r.ok) throw new Error(`market data ${r.status}`);
  const data = await r.json();
  if (cache) await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": `public, max-age=${TTL}` } }));
  return data;
}

// CoinPaprika -> the CoinGecko field names the renderers use (no 7-day sparkline in this source).
async function paprika() {
  const [t, g] = await Promise.all([cached(`${CP}/tickers?limit=100`), cached(`${CP}/global`).catch(() => null)]);
  if (!Array.isArray(t) || !t.length) return null;
  const coins = t.slice(0, 100).map((c) => {
    const q = c.quotes?.USD || {};
    return { id: c.id, symbol: c.symbol, name: c.name, market_cap_rank: c.rank, image: `https://static.coinpaprika.com/coin/${c.id}/logo.png`, current_price: q.price, market_cap: q.market_cap, total_volume: q.volume_24h, price_change_percentage_1h_in_currency: q.percent_change_1h, price_change_percentage_24h_in_currency: q.percent_change_24h, price_change_percentage_7d_in_currency: q.percent_change_7d };
  });
  return { coins, global: pGlobal(g, coins), at: new Date(), src: "coinpaprika" };
}
function pGlobal(g, coins) {
  if (!g?.market_cap_usd) return null;
  const eth = coins?.find((c) => String(c.symbol).toUpperCase() === "ETH");
  return { total_market_cap: { usd: g.market_cap_usd }, total_volume: { usd: g.volume_24h_usd }, market_cap_change_percentage_24h_usd: g.market_cap_change_24h, market_cap_percentage: { btc: g.bitcoin_dominance_percentage, eth: eth?.market_cap ? (eth.market_cap / g.market_cap_usd) * 100 : null }, active_cryptocurrencies: g.cryptocurrencies_number };
}

const CL = "https://api.coinlore.net/api";
const f = (v) => { const n = parseFloat(v); return isFinite(n) ? n : null; };
// CoinLore -> the same field names (no logos or sparkline in this source).
async function coinlore() {
  const [t, g] = await Promise.all([cached(`${CL}/tickers/?start=0&limit=100`), cached(`${CL}/global/`).catch(() => null)]);
  const rows = t?.data;
  if (!Array.isArray(rows) || !rows.length) return null;
  const coins = rows.map((c) => ({ id: c.nameid, symbol: c.symbol, name: c.name, market_cap_rank: +c.rank || null, image: "", current_price: f(c.price_usd), market_cap: f(c.market_cap_usd), total_volume: f(c.volume24), price_change_percentage_1h_in_currency: f(c.percent_change_1h), price_change_percentage_24h_in_currency: f(c.percent_change_24h), price_change_percentage_7d_in_currency: f(c.percent_change_7d), price_change_percentage_24h: f(c.percent_change_24h) }));
  const x = Array.isArray(g) ? g[0] : null;
  const global = x ? { total_market_cap: { usd: f(x.total_mcap) }, total_volume: { usd: f(x.total_volume) }, market_cap_change_percentage_24h_usd: f(x.mcap_change), market_cap_percentage: { btc: f(x.btc_d), eth: f(x.eth_d) } } : null;
  return { coins, global, at: new Date(), src: "coinlore" };
}

const SNAP = "CREATE TABLE IF NOT EXISTS mkt_last (id INTEGER PRIMARY KEY, at TEXT, src TEXT, data TEXT)";
async function saveSnap(env, md) {
  if (!env?.DB) return;
  const coins = md.coins.map(({ sparkline_in_7d, ...c }) => c); // the sparkline is the bulk of the payload
  await env.DB.prepare(SNAP).run();
  await env.DB.prepare("INSERT INTO mkt_last (id,at,src,data) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at,src=excluded.src,data=excluded.data").bind(md.at.toISOString(), md.src, JSON.stringify({ coins, global: md.global })).run();
}
async function loadSnap(env) {
  if (!env?.DB) return null;
  await env.DB.prepare(SNAP).run();
  const r = await env.DB.prepare("SELECT at,src,data FROM mkt_last WHERE id=1").first();
  if (!r) return null;
  const d = JSON.parse(r.data);
  return d.coins?.length ? { coins: d.coins, global: d.global, at: new Date(r.at), src: r.src, stale: true } : null;
}

// Live sources in order, then the last saved snapshot. `env` is optional (tests and callers without D1).
export async function marketData(env, { live = liveData } = {}) {
  const md = await live().catch(() => null);
  if (md?.coins?.length) { await saveSnap(env, md).catch(() => {}); return md; }
  return (await loadSnap(env).catch(() => null)) || { coins: null, global: null, at: new Date(), src: null };
}

async function liveData() {
  const [coins, global] = await Promise.all([
    cached(`${CG}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=1h,24h,7d`).catch(() => null),
    cached(`${CG}/global`).catch(() => null),
  ]);
  if (Array.isArray(coins) && coins.length) {
    const gl = global?.data || pGlobal(await cached(`${CP}/global`).catch(() => null), coins);
    return { coins, global: gl, at: new Date(), src: "coingecko" };
  }
  return (await paprika().catch(() => null)) || (await coinlore().catch(() => null));
}

export const usd = (n) => {
  if (n == null || !isFinite(n)) return "—";
  const d = n >= 1000 ? 0 : n >= 1 ? 2 : n >= 0.01 ? 4 : 8;
  return "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
};
export const big = (n) => {
  if (n == null || !isFinite(n)) return "—";
  for (const [v, u] of [[1e12, "T"], [1e9, "B"], [1e6, "M"]]) if (n >= v) return `$${(n / v).toFixed(2)}${u}`;
  return usd(n);
};
const pct = (n) => (n == null || !isFinite(n) ? `<td class="pc">—</td>` : `<td class="pc ${n >= 0 ? "up" : "dn"}" data-v="${n}">${n >= 0 ? "+" : ""}${n.toFixed(2)}%</td>`);

function spark(pts) {
  if (!pts || pts.length < 2) return "";
  const step = Math.max(1, Math.floor(pts.length / 56)), p = pts.filter((_, i) => i % step === 0);
  const lo = Math.min(...p), hi = Math.max(...p), r = hi - lo || 1;
  const d = p.map((v, i) => `${((i / (p.length - 1)) * 120).toFixed(1)},${(34 - ((v - lo) / r) * 30).toFixed(1)}`).join(" ");
  return `<svg class="spk ${p[p.length - 1] >= p[0] ? "up" : "dn"}" viewBox="0 0 120 36" width="120" height="36" aria-hidden="true"><polyline points="${d}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

const stamp = (at) => `${at.toISOString().slice(11, 16)} UTC`;
const DOWN = (esc, base) => `<p class="tool-down">Live market data is unavailable right now (our data providers did not respond). Please try again in a few minutes, or read the <a href="${esc(base)}/markets">latest markets coverage</a>.</p>`;

export function globalStrip(g, esc) {
  if (!g) return "";
  const cap = g.total_market_cap?.usd, vol = g.total_volume?.usd, ch = g.market_cap_change_percentage_24h_usd, dom = g.market_cap_percentage || {};
  return `<dl class="gstrip"><div><dt>Total market cap</dt><dd>${big(cap)}${ch != null ? ` <i class="${ch >= 0 ? "up" : "dn"}">${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%</i>` : ""}</dd></div><div><dt>24h volume</dt><dd>${big(vol)}</dd></div><div><dt>BTC dominance</dt><dd>${dom.btc != null ? dom.btc.toFixed(1) + "%" : "—"}</dd></div><div><dt>ETH dominance</dt><dd>${dom.eth != null ? dom.eth.toFixed(1) + "%" : "—"}</dd></div><div><dt>Coins tracked</dt><dd>${g.active_cryptocurrencies ? Number(g.active_cryptocurrencies).toLocaleString("en-US") : "—"}</dd></div></dl>`;
}

const SRC = { coingecko: ["CoinGecko", "https://www.coingecko.com/"], coinpaprika: ["CoinPaprika", "https://coinpaprika.com/"], coinlore: ["CoinLore", "https://www.coinlore.com/"] };
const ATTR = (at, src, stale) => { const [n, u] = SRC[src] || SRC.coingecko; return `<p class="tool-src">Market data: <a href="${u}" rel="noopener" target="_blank">${n}</a>, ${stale ? `last saved ${at.toISOString().slice(0, 10)} ${stamp(at)}. Our live price sources are slow to respond, so these are the most recent prices we have; the page refreshes them automatically` : `refreshed every 3 minutes, last updated ${stamp(at)}`}. Prices are indicative, not trading quotes, and nothing here is investment advice.</p>`; };

// /prices — top 100 by market cap. `local` maps CoinGecko symbols to our own coin pages.
export function pricesBody({ esc, base, md, local }) {
  if (!md.coins) return `<main class="idx tool"><h1>Crypto prices today</h1>${DOWN(esc, base)}</main>`;
  const rows = md.coins.map((c) => {
    const slug = local[c.symbol?.toLowerCase()];
    const name = `${c.image ? `<img src="${esc(c.image)}" alt="" width="20" height="20" loading="lazy">` : ""}<b>${esc(c.name)}</b><small>${esc(String(c.symbol).toUpperCase())}</small>`;
    return `<tr data-n="${esc(`${c.name} ${c.symbol}`.toLowerCase())}"><td class="rk" data-v="${c.market_cap_rank ?? 999}">${c.market_cap_rank ?? "—"}</td><td class="cn">${slug ? `<a href="${esc(base)}/${slug}">${name}</a>` : name}</td><td class="pr" data-v="${c.current_price ?? 0}">${usd(c.current_price)}</td>${pct(c.price_change_percentage_1h_in_currency)}${pct(c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h)}${pct(c.price_change_percentage_7d_in_currency)}<td class="mc" data-v="${c.market_cap ?? 0}">${big(c.market_cap)}</td><td class="vo" data-v="${c.total_volume ?? 0}">${big(c.total_volume)}</td>${c.sparkline_in_7d ? `<td class="sp">${spark(c.sparkline_in_7d.price)}</td>` : ""}</tr>`;
  }).join("");
  const th = (k, l, cls = "") => `<th class="${cls}"><button type="button" data-k="${k}">${l}</button></th>`;
  return `<main class="idx tool"><p class="kick">Markets</p><h1>Crypto prices today</h1><p class="tool-dek">The 100 largest cryptocurrencies by market capitalisation, with live prices and 1-hour, 24-hour and 7-day moves. Tap a column to sort; coins we cover link to their news page.</p><div class="ptabs" role="tablist"><a href="${esc(base)}/prices" aria-current="page">Table (top 100)</a><a href="${esc(base)}/bloom">Bloom (whole market)</a><a href="${esc(base)}/compass">Compass (where money is)</a></div>${globalStrip(md.global, esc)}<div class="ptools"><input type="search" id="pf" placeholder="Filter by name or ticker" aria-label="Filter coins"><a href="${esc(base)}/convert">Converter →</a></div><div class="tscroll"><table class="ptbl" id="pt"><thead><tr>${th("rk", "#", "rk")}<th class="cn">Coin</th>${th("pr", "Price")}${th("h1", "1h")}${th("h24", "24h")}${th("d7", "7d")}${th("mc", "Market cap", "mc")}${th("vo", "Volume (24h)", "vo")}${md.coins?.[0]?.sparkline_in_7d ? `<th class="sp">Last 7 days</th>` : ""}</tr></thead><tbody>${rows}</tbody></table></div>${ATTR(md.at, md.src, md.stale)}</main><script>${PRICES_JS}</script>`;
}

const PRICES_JS = `(()=>{const t=document.getElementById("pt"),b=t.tBodies[0],f=document.getElementById("pf"),ci={rk:0,pr:2,h1:3,h24:4,d7:5,mc:6,vo:7};let k="rk",asc=true;f.addEventListener("input",()=>{const q=f.value.trim().toLowerCase();for(const r of b.rows)r.hidden=q&&!r.dataset.n.includes(q)});t.tHead.addEventListener("click",e=>{const x=e.target.closest("button");if(!x)return;const n=x.dataset.k;asc=n===k?!asc:n==="rk";k=n;const i=ci[n],v=r=>{const d=r.cells[i].dataset.v;return d==null?-Infinity:+d};[...b.rows].sort((a,c)=>asc?v(a)-v(c):v(c)-v(a)).forEach(r=>b.appendChild(r));for(const y of t.tHead.querySelectorAll("button"))y.removeAttribute("aria-sort"),y.parentNode.removeAttribute("aria-sort");x.parentNode.setAttribute("aria-sort",asc?"ascending":"descending")})})();`;

// /convert — crypto <-> USD, using the same cached prices. The calculator runs in the browser.
export function convertBody({ esc, base, md }) {
  if (!md.coins) return `<main class="idx tool"><h1>Crypto converter</h1>${DOWN(esc, base)}</main>`;
  const px = md.coins.filter((c) => c.current_price > 0).map((c) => [String(c.symbol).toUpperCase(), c.name, c.current_price]);
  const opt = px.map(([s, n], i) => `<option value="${i}">${esc(n)} (${esc(s)})</option>`).join("");
  const quick = px.slice(0, 6).map(([s, n, p]) => `<tr><td>1 ${esc(s)}</td><td>${usd(p)}</td></tr>`).join("");
  return `<main class="idx tool"><p class="kick">Tools</p><h1>Crypto to USD converter</h1><p class="tool-dek">Convert between the top 100 cryptocurrencies and US dollars at the latest market price. Type in either box.</p><form class="conv" onsubmit="return false"><label><span>Amount</span><input id="ca" inputmode="decimal" value="1" autocomplete="off"></label><label><span>Coin</span><select id="cs">${opt}</select></label><button type="button" id="cw" aria-label="Swap direction">⇅</button><label><span>US dollars</span><input id="cu" inputmode="decimal" autocomplete="off"></label><p id="cr" class="conv-r" aria-live="polite"></p></form><h2 class="kick">Quick reference</h2><table class="tbl qref"><tbody>${quick}</tbody></table>${ATTR(md.at, md.src, md.stale)}<p><a href="${esc(base)}/prices">See all 100 prices →</a></p></main><script>const PX=${JSON.stringify(px).replace(/</g, "\\u003c")};${CONVERT_JS}</script>`;
}

const CONVERT_JS = `(()=>{const a=document.getElementById("ca"),s=document.getElementById("cs"),u=document.getElementById("cu"),o=document.getElementById("cr"),w=document.getElementById("cw");const n=v=>parseFloat(String(v).replace(/[,$\\s]/g,"")),f=(v,d)=>v.toLocaleString("en-US",{maximumFractionDigits:d});const say=()=>{const[c,nm,p]=PX[s.value];o.textContent="1 "+c+" = $"+f(p,p<1?8:2)+" · $1 = "+f(1/p,8)+" "+c};const fw=()=>{const v=n(a.value),p=PX[s.value][2];u.value=isFinite(v)?f(v*p,v*p<1?8:2):"";say()};const bw=()=>{const v=n(u.value),p=PX[s.value][2];a.value=isFinite(v)?f(v/p,8):"";say()};a.addEventListener("input",fw);u.addEventListener("input",bw);s.addEventListener("change",fw);w.addEventListener("click",()=>{u.focus();u.select()});fw()})();`;

// /learn — plain-English glossary. Standard, uncontroversial definitions only.
export const GLOSSARY = [
  ["Address", "A string of characters, derived from a public key, that identifies where crypto can be sent on a blockchain. Sharing an address is safe; sharing the private key behind it is not."],
  ["Airdrop", "A distribution of tokens to many wallets at once, usually free, to reward early users or spread ownership of a new project. Fake airdrops are a common phishing lure."],
  ["All-time high (ATH)", "The highest price an asset has ever traded at. Its opposite is the all-time low (ATL)."],
  ["Altcoin", "Any cryptocurrency other than bitcoin."],
  ["AML / KYC", "Anti-money-laundering and know-your-customer rules. Regulated exchanges must verify customer identities and monitor transactions for illicit funds."],
  ["Bear market", "A sustained period of falling prices, often defined as a drop of 20% or more from a recent high. A bull market is the reverse."],
  ["Bitcoin halving", "A pre-programmed event, roughly every four years (every 210,000 blocks), that cuts the bitcoin reward paid to miners per block in half, slowing the rate of new supply."],
  ["Block", "A batch of transactions bundled together and added to a blockchain. Each block references the previous one, forming a chain."],
  ["Blockchain", "A shared, append-only ledger kept in sync by many computers. Once a transaction is confirmed and buried under later blocks, it is very hard to alter."],
  ["Bridge", "Software that moves tokens or data between two blockchains, typically by locking assets on one chain and issuing a representation on the other. Bridges have been the target of some of the largest crypto hacks."],
  ["Cold wallet", "A wallet whose private keys are kept offline, such as a hardware device or paper backup. It is harder to hack than a hot (internet-connected) wallet but less convenient."],
  ["Consensus mechanism", "The rules a blockchain's computers use to agree on which transactions are valid and in what order. Proof of work and proof of stake are the two most common."],
  ["Custody", "Who controls the private keys to an asset. With a custodian (such as an exchange) a third party holds them; with self-custody you hold them yourself."],
  ["DAO", "A decentralised autonomous organisation: a group that manages funds or a protocol through rules written in smart contracts, with members usually voting using tokens."],
  ["DeFi", "Decentralised finance: lending, trading, borrowing and other financial services run by smart contracts on public blockchains rather than by banks or brokers."],
  ["DEX", "A decentralised exchange, where users trade tokens directly from their wallets through smart contracts instead of depositing funds with a company. A centralised exchange (CEX) holds customer funds."],
  ["Dominance", "One asset's share of the total crypto market capitalisation. Bitcoin dominance is a widely watched gauge of how much money sits in bitcoin versus other coins."],
  ["ETF", "An exchange-traded fund. A spot bitcoin or ether ETF holds the actual coins and lets investors gain exposure through an ordinary brokerage account."],
  ["Fear & Greed Index", "A 0–100 sentiment score for the crypto market published by alternative.me, built from volatility, momentum, social media and other inputs. Low readings signal fear; high readings signal greed."],
  ["Fork", "A change to a blockchain's rules. A soft fork is backward-compatible; a hard fork is not and can split a chain in two if not everyone upgrades."],
  ["Gas", "The fee paid to process a transaction or run a smart contract on networks such as Ethereum. It rises when the network is busy."],
  ["Hash rate", "The total computing power securing a proof-of-work network such as Bitcoin. A higher hash rate makes the network more expensive to attack."],
  ["Layer 1", "A base blockchain, such as Bitcoin, Ethereum or Solana, that settles its own transactions."],
  ["Layer 2", "A network built on top of a layer 1 to make transactions faster and cheaper, while relying on the base chain for security. Rollups such as Arbitrum and Base are examples."],
  ["Liquidation", "The forced closing of a leveraged position when losses eat through the trader's collateral. Large waves of liquidations can accelerate price moves."],
  ["Liquidity", "How easily an asset can be bought or sold without moving its price. Deep liquidity means tight spreads and less slippage."],
  ["Market capitalisation", "Price multiplied by circulating supply. It is the usual way to rank cryptocurrencies by size."],
  ["Memecoin", "A token driven mainly by internet culture and community rather than a product or cash flow. Memecoins are typically highly volatile."],
  ["Mining", "The process in proof-of-work blockchains where computers compete to add the next block and earn newly issued coins plus fees."],
  ["NFT", "A non-fungible token: a unique on-chain token that records ownership of a specific item, such as artwork, a collectible or a ticket."],
  ["On-chain", "Activity recorded directly on a blockchain and visible to anyone. Off-chain activity happens elsewhere, such as inside an exchange's own database."],
  ["Oracle", "A service that feeds outside data, such as asset prices, into smart contracts. DeFi protocols depend on oracles being accurate."],
  ["Private key", "The secret number that controls a crypto address. Anyone who has it can move the funds, and losing it usually means losing access for good."],
  ["Proof of stake", "A consensus mechanism where validators lock up (stake) coins for the right to propose and confirm blocks, and can lose part of that stake for misbehaving. Ethereum has used it since 2022."],
  ["Proof of work", "A consensus mechanism where miners spend computing power to solve puzzles and add blocks. Bitcoin uses it."],
  ["Rug pull", "A scam where a project's creators drain its funds or liquidity and disappear, leaving token holders with worthless assets."],
  ["Seed phrase", "A list of 12 or 24 words that can recreate a wallet's private keys. Anyone asking for your seed phrase is trying to steal your funds."],
  ["Slippage", "The difference between the price you expect and the price you get, usually caused by thin liquidity or fast-moving markets."],
  ["Smart contract", "A program stored on a blockchain that runs automatically when its conditions are met. Smart contracts power DeFi, NFTs and most tokens."],
  ["Stablecoin", "A token designed to hold a steady value, usually $1, backed by cash and short-term government debt (like USDT and USDC), by other crypto, or by an algorithm."],
  ["Staking", "Locking up coins to help secure a proof-of-stake network in return for rewards. Staking through a third party adds that party's risk."],
  ["Token", "A digital asset issued on an existing blockchain, as opposed to a coin that is native to its own chain. USDC and UNI are tokens on Ethereum."],
  ["Total value locked (TVL)", "The value of crypto deposited in a DeFi protocol or chain. It is a rough gauge of how much a protocol is used."],
  ["Validator", "A participant in a proof-of-stake network that stakes coins and runs software to propose and attest to new blocks."],
  ["Wallet", "Software or hardware that stores the private keys for your crypto and lets you send, receive and sign transactions."],
  ["Whale", "An individual or entity holding a large amount of a cryptocurrency, big enough that their trades can move the market."],
];
export const termId = (t) => t.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function learnBody({ esc, base, s }) {
  const letters = [...new Set(GLOSSARY.map(([t]) => t[0].toUpperCase()))];
  const groups = letters.map((L) => `<section class="gl-g" id="l-${L}"><h2>${L}</h2><dl>${GLOSSARY.filter(([t]) => t[0].toUpperCase() === L).map(([t, d]) => `<div id="${termId(t)}"><dt><a href="#${termId(t)}">${esc(t)}</a></dt><dd>${esc(d)}</dd></div>`).join("")}</dl></section>`).join("");
  return `<main class="idx tool learn"><p class="kick">Learn</p><h1>Crypto glossary</h1><p class="tool-dek">${GLOSSARY.length} terms you will meet in ${esc(s.name)} coverage, explained in plain English. Use the filter or jump to a letter.</p><div class="ptools"><input type="search" id="gf" placeholder="Find a term" aria-label="Find a term"><a href="${esc(base)}/prices">Live prices →</a></div><nav class="az" aria-label="Jump to letter">${letters.map((L) => `<a href="#l-${L}">${L}</a>`).join("")}</nav>${groups}<p class="tool-src">Definitions are written by the ${esc(s.name)} editors for general education. They are not investment, legal or tax advice. Spotted an error? <a href="${esc(base)}/about">Contact the newsroom</a>.</p></main><script>(()=>{const f=document.getElementById("gf");f.addEventListener("input",()=>{const q=f.value.trim().toLowerCase();for(const g of document.querySelectorAll(".gl-g")){let any=false;for(const d of g.querySelectorAll("dl>div")){const m=!q||d.textContent.toLowerCase().includes(q);d.hidden=!m;any=any||m}g.hidden=!any}})})();</script>`;
}

export function learnLd(s, base) {
  return `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "DefinedTermSet", name: `${s.name} crypto glossary`, url: `${base}/learn`, hasDefinedTerm: GLOSSARY.map(([t, d]) => ({ "@type": "DefinedTerm", name: t, description: d, url: `${base}/learn#${termId(t)}` })) }).replace(/</g, "\\u003c")}</script>`;
}

// /search?q= — title/dek match over published stories, newest first.
export async function searchRows(env, site, q) {
  const terms = q.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 5);
  if (!terms.length) return [];
  const like = (w) => `%${w.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const where = terms.map(() => "(lower(title) LIKE ? ESCAPE '\\' OR lower(dek) LIKE ? ESCAPE '\\')").join(" AND ");
  const binds = terms.flatMap((w) => [like(w), like(w)]);
  return (await env.DB.prepare(`SELECT slug,title,dek,published_at,image_id FROM posts WHERE site=? AND status='published' AND ${where} ORDER BY published_at DESC LIMIT 40`).bind(site, ...binds).all()).results;
}

export function searchBody({ esc, base, q, rows, when }) {
  const form = `<form class="sform" action="${esc(base)}/search" role="search"><input type="search" name="q" value="${esc(q)}" placeholder="Search ${"news"}" aria-label="Search" autofocus><button>Search</button></form>`;
  const list = !q ? `<p class="muted">Search every story by headline or summary — try a coin, a company or a topic, such as “ETF” or “Solana”.</p>` : rows.length ? `<p class="muted">${rows.length}${rows.length === 40 ? "+" : ""} result${rows.length === 1 ? "" : "s"} for “${esc(q)}”</p><ol class="sres">${rows.map((r) => `<li><a href="${esc(base)}/${esc(r.slug)}"><b>${esc(r.title)}</b><span>${esc(r.dek || "")}</span><time datetime="${esc(r.published_at)}">${esc(when(r.published_at))}</time></a></li>`).join("")}</ol>` : `<p class="muted">No stories match “${esc(q)}”. Try a shorter or different word, or browse the <a href="${esc(base)}/">latest news</a>.</p>`;
  return `<main class="idx tool"><h1>Search</h1>${form}${list}</main>`;
}
