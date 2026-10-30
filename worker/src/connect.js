// Connect buttons for /admin/social. The admin signs in on each platform's own page (OAuth), or pastes a bot token /
// app password that we check against the platform before saving. Tokens go to the encrypted social_accounts table.
// Handlers return plain results ({ go, msg, bad } or { page }) so index.js renders them inside the admin shell.
import { getAccount, saveAccount, savePending, updateTokens, deleteAccount, listAccounts, unseal } from "./accounts.js";

const GRAPH = "https://graph.facebook.com/v23.0";
const LINKEDIN_VERSION = "202510";
const te = new TextEncoder();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
const rand = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const inSecs = (s) => (s ? new Date(Date.now() + Number(s) * 1000).toISOString() : "");
const formBody = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null)).toString();
const basic = (id, secret) => `Basic ${btoa(`${id}:${secret}`)}`;

async function get(url, headers = {}) {
  const r = await fetch(url, { headers });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  if (!r.ok) throw new Error(d.error?.message || d.error_description || d.message || d.detail || d.description || `HTTP ${r.status}`);
  return d;
}
async function postForm(url, body, headers = {}) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers }, body: formBody(body) });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  if (!r.ok) throw new Error(d.error?.message || d.error_description || d.message || (typeof d.error === "string" ? d.error : "") || `HTTP ${r.status}`);
  return d;
}

// ---------- providers ----------
// Which OAuth provider serves each platform. Bluesky, Telegram and StockTwits use a validated form instead.
export const PROVIDER = { facebook: "meta", instagram: "meta", threads: "threads", linkedin: "linkedin", x: "x", pinterest: "pinterest" };
export const FORM = { bluesky: 1, telegram: 1, stocktwits: 1 };
const APP = {
  meta: ["META_APP_ID", "META_APP_SECRET"],
  threads: ["THREADS_APP_ID", "THREADS_APP_SECRET"],
  linkedin: ["LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"],
  x: ["X_CLIENT_ID", "X_CLIENT_SECRET"],
  pinterest: ["PINTEREST_APP_ID", "PINTEREST_APP_SECRET"],
};
const appKeys = (env, prov) => { const [i, s] = APP[prov]; return { id: env[i], secret: env[s], names: APP[prov] }; };
// "" when the platform's app keys exist (or it needs none), otherwise the secret names to set.
export function missingApp(env, pf) {
  const prov = PROVIDER[pf];
  if (!prov) return "";
  const k = appKeys(env, prov);
  return k.id && k.secret ? "" : k.names.join(" and ");
}
const redirectUri = (origin, prov) => `${origin}/admin/social/callback/${prov}`;

const AUTH = {
  meta: (k, ru, st) => `https://www.facebook.com/v23.0/dialog/oauth?${formBody({ client_id: k.id, redirect_uri: ru, state: st, response_type: "code", scope: "pages_show_list,pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish,business_management" })}`,
  threads: (k, ru, st) => `https://threads.net/oauth/authorize?${formBody({ client_id: k.id, redirect_uri: ru, state: st, response_type: "code", scope: "threads_basic,threads_content_publish" })}`,
  linkedin: (k, ru, st) => `https://www.linkedin.com/oauth/v2/authorization?${formBody({ response_type: "code", client_id: k.id, redirect_uri: ru, state: st, scope: "w_organization_social r_organization_admin" })}`,
  x: (k, ru, st, ch) => `https://x.com/i/oauth2/authorize?${formBody({ response_type: "code", client_id: k.id, redirect_uri: ru, state: st, scope: "tweet.read tweet.write users.read offline.access", code_challenge: ch, code_challenge_method: "S256" })}`,
  pinterest: (k, ru, st) => `https://www.pinterest.com/oauth/?${formBody({ client_id: k.id, redirect_uri: ru, response_type: "code", scope: "boards:read,pins:read,pins:write", state: st })}`,
};

// Each exchange returns a list of options: { label, account, data, expires }. One option saves directly; several go to the picker.
const EXCHANGE = {
  async meta(k, ru, code, _v, pf) {
    const short = await get(`${GRAPH}/oauth/access_token?${formBody({ client_id: k.id, client_secret: k.secret, redirect_uri: ru, code })}`);
    const long = await get(`${GRAPH}/oauth/access_token?${formBody({ grant_type: "fb_exchange_token", client_id: k.id, client_secret: k.secret, fb_exchange_token: short.access_token })}`);
    // Page tokens fetched with a long-lived user token do not expire.
    const pages = (await get(`${GRAPH}/me/accounts?${formBody({ fields: "id,name,access_token,instagram_business_account{id,username}", limit: "100", access_token: long.access_token })}`)).data || [];
    if (pf === "instagram") {
      return pages.filter((p) => p.instagram_business_account?.id).map((p) => ({
        label: `@${p.instagram_business_account.username || p.instagram_business_account.id} (via ${p.name})`, account: `@${p.instagram_business_account.username || p.instagram_business_account.id}`,
        data: { ig_user_id: p.instagram_business_account.id, page_token: p.access_token }, expires: "",
      }));
    }
    return pages.map((p) => ({ label: p.name, account: p.name, data: { page_id: p.id, page_token: p.access_token }, expires: "" }));
  },
  async threads(k, ru, code) {
    const short = await postForm("https://graph.threads.net/oauth/access_token", { client_id: k.id, client_secret: k.secret, grant_type: "authorization_code", redirect_uri: ru, code });
    const long = await get(`https://graph.threads.net/access_token?${formBody({ grant_type: "th_exchange_token", client_secret: k.secret, access_token: short.access_token })}`);
    const me = await get(`https://graph.threads.net/v1.0/me?${formBody({ fields: "id,username", access_token: long.access_token })}`);
    return [{ label: `@${me.username}`, account: `@${me.username}`, data: { user_id: String(me.id || short.user_id), access_token: long.access_token }, expires: inSecs(long.expires_in) }];
  },
  async linkedin(k, ru, code) {
    const tok = await postForm("https://www.linkedin.com/oauth/v2/accessToken", { grant_type: "authorization_code", code, redirect_uri: ru, client_id: k.id, client_secret: k.secret });
    const h = { authorization: `Bearer ${tok.access_token}`, "LinkedIn-Version": LINKEDIN_VERSION, "X-Restli-Protocol-Version": "2.0.0" };
    const acls = (await get("https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED", h)).elements || [];
    const out = [];
    for (const a of acls.slice(0, 25)) {
      const id = String(a.organization || "").split(":").pop();
      if (!id) continue;
      let name = `Organization ${id}`;
      try { name = (await get(`https://api.linkedin.com/rest/organizations/${id}`, h)).localizedName || name; } catch {}
      out.push({ label: name, account: name, data: { access_token: tok.access_token, org_id: id, ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}) }, expires: inSecs(tok.expires_in) });
    }
    return out;
  },
  async x(k, ru, code, verifier) {
    const tok = await postForm("https://api.x.com/2/oauth2/token", { code, grant_type: "authorization_code", redirect_uri: ru, code_verifier: verifier, client_id: k.id }, { authorization: basic(k.id, k.secret) });
    const me = (await get("https://api.x.com/2/users/me", { authorization: `Bearer ${tok.access_token}` })).data || {};
    return [{ label: `@${me.username}`, account: `@${me.username}`, data: { bearer: tok.access_token, refresh_token: tok.refresh_token }, expires: inSecs(tok.expires_in) }];
  },
  async pinterest(k, ru, code) {
    const tok = await postForm("https://api.pinterest.com/v5/oauth/token", { grant_type: "authorization_code", code, redirect_uri: ru }, { authorization: basic(k.id, k.secret) });
    const boards = (await get("https://api.pinterest.com/v5/boards?page_size=100", { authorization: `Bearer ${tok.access_token}` })).items || [];
    let user = "";
    try { user = (await get("https://api.pinterest.com/v5/user_account", { authorization: `Bearer ${tok.access_token}` })).username || ""; } catch {}
    return boards.map((b) => ({ label: b.name, account: user ? `@${user} · ${b.name}` : b.name, data: { access_token: tok.access_token, refresh_token: tok.refresh_token, board_id: b.id }, expires: inSecs(tok.expires_in) }));
  },
};

// ---------- signed state + PKCE ----------
async function sign(env, msg) {
  const key = await crypto.subtle.importKey("raw", te.encode(`oauth|${env.ADMIN_PIN}|${env.RUN_SECRET}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(msg))));
}
const safeEq = (a, b) => { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; };
const COOKIE = "ab_oauth";
const cookieHdr = (v, maxAge) => `${COOKIE}=${v}; Path=/admin/social; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

// Starts the sign-in: returns { go, cookie } or { msg, bad }.
export async function connectStart(req, env, site, pf) {
  if (FORM[pf]) return { go: `/admin/social/form/${site}/${pf}` };
  const prov = PROVIDER[pf];
  if (!prov) return { msg: `Unknown platform ${pf}.`, bad: true };
  const miss = missingApp(env, pf);
  if (miss) return { msg: `Set the Worker secrets ${miss} first (see SOCIAL_SETUP.md), then click Connect.`, bad: true };
  const nonce = rand(16), verifier = rand(48);
  const body = b64u(te.encode(JSON.stringify({ s: site, pf, n: nonce, exp: Date.now() + 15 * 60e3 })));
  const state = `${body}.${await sign(env, body)}`;
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(verifier))));
  return { go: AUTH[prov](appKeys(env, prov), redirectUri(new URL(req.url).origin, prov), state, challenge), cookie: cookieHdr(`${nonce}.${verifier}`, 900) };
}

// The platform sends the admin back here. Not behind the admin cookie (SameSite=Strict is not sent on the
// cross-site redirect), so it trusts only a valid signed state that matches this browser's Lax cookie.
export async function connectCallback(req, env, prov) {
  const url = new URL(req.url);
  const done = (msg, bad = true) => ({ go: `/admin/social?${formBody({ msg, ...(bad ? { bad: "1" } : {}) })}`, cookie: cookieHdr("", 0) });
  if (!APP[prov]) return done("Unknown sign-in provider.");
  const [body, sig] = String(url.searchParams.get("state") || "").split(".");
  if (!body || !sig || !safeEq(sig, await sign(env, body))) return done("That sign-in link was not ours or was changed. Click Connect again.");
  let st; try { st = JSON.parse(unb64u(body)); } catch { return done("Sign-in state was unreadable. Click Connect again."); }
  if (!st.exp || st.exp < Date.now()) return done("That sign-in took longer than 15 minutes. Click Connect again.");
  const m = (req.headers.get("cookie") || "").match(new RegExp(`${COOKIE}=([\\w-]+)\\.([\\w-]+)`));
  if (!m || !safeEq(m[1], st.n)) return done("Sign-in has to finish in the same browser that started it. Click Connect again.");
  if (PROVIDER[st.pf] !== prov) return done("Sign-in came back from the wrong platform.");
  const err = url.searchParams.get("error_description") || url.searchParams.get("error");
  if (err) return done(`${prov === "meta" ? "Facebook" : prov} said: ${err}`);
  const code = url.searchParams.get("code");
  if (!code) return done("The platform did not send an authorization code.");
  let opts;
  try { opts = await EXCHANGE[prov](appKeys(env, prov), redirectUri(url.origin, prov), code, m[2], st.pf); } catch (e) { return done(`Sign-in failed: ${String(e.message || e).slice(0, 200)}`); }
  if (!opts.length) {
    const none = { facebook: "No Facebook Pages came back. Your account must be an admin of the Page, and you must tick it on the permissions screen.", instagram: "No Instagram professional account came back. Link the Instagram account to a Facebook Page you admin.", linkedin: "No LinkedIn Pages came back. You must be a Super admin or Content admin of the Page.", pinterest: "No Pinterest boards came back. Create a board first." };
    return done(none[st.pf] || "The platform returned no account.");
  }
  if (opts.length === 1) {
    await saveAccount(env, st.s, st.pf, opts[0]);
    return done(`Connected ${st.pf} as ${opts[0].account}. Turn it on when you're ready.`, false);
  }
  await savePending(env, st.s, st.pf, opts);
  return { go: `/admin/social/pick/${st.s}/${st.pf}`, cookie: cookieHdr("", 0) };
}

// Several Pages/orgs/boards: GET shows the list, POST saves the chosen one.
export async function connectPick(req, env, site, pf) {
  const row = await getAccount(env, site, pf);
  const opts = Array.isArray(row?.pending) ? row.pending : [];
  if (!opts.length) return { msg: "Nothing to choose. Click Connect again.", bad: true };
  if (req.method === "POST") {
    const i = Number((await req.formData()).get("i"));
    const o = opts[i];
    if (!o) return { msg: "Pick one of the listed accounts.", bad: true };
    await saveAccount(env, site, pf, o);
    return { msg: `Connected ${pf} as ${o.account}. Turn it on when you're ready.` };
  }
  const items = opts.map((o, i) => `<li class="row"><label class="pick"><input type="radio" name="i" value="${i}"${i ? "" : " checked"}> <b>${esc(o.label)}</b></label></li>`).join("");
  return { page: { title: `Choose a ${pf === "pinterest" ? "board" : pf === "linkedin" ? "Page" : "account"}`, sub: `${opts.length} came back from ${pf}. Posts for this site will go to the one you pick.`,
    inner: `<section class="card"><form method="post" action="/admin/social/pick/${esc(site)}/${esc(pf)}"><ul class="rows">${items}</ul><div class="acts" style="padding:12px 16px"><a class="b sec sm" href="/admin/social">Cancel</a><button class="b pri sm">Use this one</button></div></form></section>` } };
}

// ---------- form platforms: we check the credentials with the platform before saving ----------
const FIELDS = {
  bluesky: [["handle", "Handle", "yourname.bsky.social"], ["app_password", "App password", "xxxx-xxxx-xxxx-xxxx", "password"], ["pds", "PDS (optional)", "https://bsky.social"]],
  telegram: [["bot_token", "Bot token", "123456:ABC…", "password"], ["chat_id", "Channel", "@yourchannel or -100…"]],
  stocktwits: [["access_token", "Access token", "from your StockTwits API app", "password"]],
};
const HELP = {
  bluesky: "Create an app password at bsky.app → Settings → Privacy and security → App passwords. Never use your main password.",
  telegram: "Create a bot with @BotFather, add it to your channel as an admin with Post messages, then paste its token and the channel's @username.",
  stocktwits: "StockTwits has no public sign-in for new apps. Paste the access token from your approved StockTwits API app.",
};
const VALIDATE = {
  async bluesky(d) {
    const pds = (d.pds || "https://bsky.social").replace(/\/$/, "");
    if (!/^https:\/\/[\w.-]+$/.test(pds)) throw new Error("PDS must be an https:// address.");
    const r = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier: d.handle, password: d.app_password }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || "Bluesky rejected that handle or app password.");
    return { account: `@${j.handle || d.handle}`, data: { handle: d.handle, app_password: d.app_password, ...(d.pds ? { pds } : {}) } };
  },
  async telegram(d) {
    if (!/^\d+:[\w-]+$/.test(d.bot_token)) throw new Error("That doesn't look like a bot token from @BotFather.");
    const api = `https://api.telegram.org/bot${d.bot_token}`;
    const me = await (await fetch(`${api}/getMe`)).json().catch(() => ({}));
    if (!me.ok) throw new Error("Telegram rejected that bot token.");
    const chat = await (await fetch(`${api}/getChat?chat_id=${encodeURIComponent(d.chat_id)}`)).json().catch(() => ({}));
    if (!chat.ok) throw new Error(`Telegram can't see ${d.chat_id}. Add @${me.result.username} to the channel as an admin.`);
    const adm = await (await fetch(`${api}/getChatMember?chat_id=${encodeURIComponent(d.chat_id)}&user_id=${me.result.id}`)).json().catch(() => ({}));
    if (!adm.ok || !["administrator", "creator"].includes(adm.result?.status) || adm.result?.can_post_messages === false) throw new Error(`@${me.result.username} must be an admin of ${d.chat_id} with Post messages.`);
    return { account: chat.result.title || chat.result.username || d.chat_id, data: { bot_token: d.bot_token, chat_id: String(chat.result.username ? `@${chat.result.username}` : chat.result.id) } };
  },
  async stocktwits(d) {
    const r = await fetch("https://api.stocktwits.com/api/2/account/verify.json", { headers: { authorization: `OAuth ${d.access_token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.user) throw new Error(j.errors?.[0]?.message || "StockTwits rejected that token.");
    return { account: `@${j.user.username}`, data: { access_token: d.access_token } };
  },
};
export async function connectForm(req, env, site, pf, siteName = site) {
  if (!FORM[pf]) return { msg: "That platform uses Connect, not a form.", bad: true };
  let err = "", vals = {};
  if (req.method === "POST") {
    const f = await req.formData();
    for (const [k] of FIELDS[pf]) vals[k] = String(f.get(k) || "").trim();
    const need = FIELDS[pf].filter(([k, , , t]) => k !== "pds" && !vals[k]).map(([, l]) => l);
    if (need.length) err = `Fill in ${need.join(" and ")}.`;
    else {
      try {
        const ok = await VALIDATE[pf](vals);
        await saveAccount(env, site, pf, { ...ok, expires: "" });
        return { msg: `Connected ${pf} as ${ok.account}. Turn it on when you're ready.` };
      } catch (e) { err = String(e.message || e).slice(0, 200); }
    }
  }
  const inputs = FIELDS[pf].map(([k, l, ph, t]) => `<label class="fld"><span>${esc(l)}</span><input name="${k}" type="${t || "text"}" placeholder="${esc(ph)}" autocomplete="off"${t === "password" ? "" : ` value="${esc(vals[k] || "")}"`}${k === "pds" ? "" : " required"}></label>`).join("");
  return { page: { title: `Connect ${pf === "telegram" ? "Telegram" : pf === "bluesky" ? "Bluesky" : "StockTwits"}`, sub: `For ${esc(siteName)}. We check it with the platform before saving, and store it encrypted.`,
    inner: `${err ? `<p class="note bad">${esc(err)}</p>` : ""}<p class="note info">${esc(HELP[pf])}</p><section class="card"><form class="cform" method="post" action="/admin/social/form/${esc(site)}/${esc(pf)}">${inputs}<div class="acts"><a class="b sec sm" href="/admin/social">Cancel</a><button class="b pri sm">Check and connect</button></div></form></section>` } };
}

export async function connectDisconnect(env, site, pf) {
  await deleteAccount(env, site, pf);
  return { msg: `Disconnected ${pf}. Its tokens were deleted here; you can also remove the app's access in the platform's settings.` };
}

// ---------- status line ----------
const REFRESHES = { x: 1, threads: 1, pinterest: 1 };
export function accountStatus(row) {
  if (!row || !row.data) return row?.pending ? { text: "Choose an account to finish connecting", state: "warn" } : null;
  const who = row.account ? `connected as ${row.account}` : "connected";
  if (!row.expires_at) return { text: who, state: "ok" };
  const ms = new Date(row.expires_at) - Date.now();
  // The cron renews these before they lapse; an expiry more than an hour gone means renewal failed.
  if (REFRESHES[row.platform]) return ms > -3600e3 ? { text: `${who} · renews automatically`, state: "ok" } : { text: `${who} · renewal failed, reconnect`, state: "bad" };
  if (ms <= 0) return { text: `${who} · expired, reconnect`, state: "bad" };
  const days = Math.floor(ms / 86400e3);
  return { text: `${who} · expires in ${days >= 1 ? `${days} day${days === 1 ? "" : "s"}` : `${Math.max(1, Math.round(ms / 3600e3))} hours`}`, state: days < 7 ? "warn" : "ok" };
}

// ---------- token refresh (cron) ----------
const WINDOW = { x: 40 * 60e3, threads: 10 * 86400e3, pinterest: 5 * 86400e3, linkedin: 7 * 86400e3 };
const REFRESH = {
  async x(env, d) {
    const k = appKeys(env, "x");
    const t = await postForm("https://api.x.com/2/oauth2/token", { grant_type: "refresh_token", refresh_token: d.refresh_token, client_id: k.id }, { authorization: basic(k.id, k.secret) });
    return [{ ...d, bearer: t.access_token, refresh_token: t.refresh_token || d.refresh_token }, inSecs(t.expires_in)];
  },
  async threads(env, d) {
    const t = await get(`https://graph.threads.net/refresh_access_token?${formBody({ grant_type: "th_refresh_token", access_token: d.access_token })}`);
    return [{ ...d, access_token: t.access_token }, inSecs(t.expires_in)];
  },
  async pinterest(env, d) {
    const k = appKeys(env, "pinterest");
    const t = await postForm("https://api.pinterest.com/v5/oauth/token", { grant_type: "refresh_token", refresh_token: d.refresh_token }, { authorization: basic(k.id, k.secret) });
    return [{ ...d, access_token: t.access_token, refresh_token: t.refresh_token || d.refresh_token }, inSecs(t.expires_in)];
  },
  async linkedin(env, d) { // only for apps LinkedIn has granted refresh tokens
    const k = appKeys(env, "linkedin");
    const t = await postForm("https://www.linkedin.com/oauth/v2/accessToken", { grant_type: "refresh_token", refresh_token: d.refresh_token, client_id: k.id, client_secret: k.secret });
    return [{ ...d, access_token: t.access_token, refresh_token: t.refresh_token || d.refresh_token }, inSecs(t.expires_in)];
  },
};
export async function refreshDue(env) {
  for (const r of await listAccounts(env)) {
    if (!r.data || !r.expires_at || !REFRESH[r.platform]) continue;
    if (new Date(r.expires_at) - Date.now() > WINDOW[r.platform]) continue;
    const d = await unseal(env, r.data);
    if (!d || (r.platform !== "threads" && !d.refresh_token)) continue;
    try {
      const [data, exp] = await REFRESH[r.platform](env, d);
      await updateTokens(env, r.site, r.platform, data, exp);
    } catch {} // the status line shows "reconnect" once the old token lapses
  }
}
