// Social accounts connected from /admin/social. Tokens are AES-GCM encrypted at rest in D1 (social_accounts)
// with a key derived from SOCIAL_KEY (or RUN_SECRET), and are never logged or rendered.

const te = new TextEncoder(), td = new TextDecoder();
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function aesKey(env) {
  const base = await crypto.subtle.importKey("raw", te.encode(env.SOCIAL_KEY || env.RUN_SECRET || ""), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: te.encode("autoblog"), info: te.encode("social-accounts") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), te.encode(JSON.stringify(obj))));
  return `${b64(iv)}.${b64(ct)}`;
}
export async function unseal(env, s) {
  if (!s) return null;
  try {
    const [iv, ct] = s.split(".");
    return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aesKey(env), unb64(ct))));
  } catch { return null; }
}

export const acctName = (site, pf) => `SOCIAL_${site.toUpperCase()}_${pf.toUpperCase()}`;

export async function listAccounts(env) {
  try { return (await env.DB.prepare("SELECT * FROM social_accounts").all()).results || []; } catch { return []; }
}
// A copy of env whose __acct holds every connected account's decrypted creds, keyed by secret name,
// so the synchronous creds() lookup in social.js can see them.
export async function withAccounts(env) {
  if (env.__acct) return env;
  const acct = {};
  for (const r of await listAccounts(env)) {
    const d = await unseal(env, r.data);
    if (d) acct[acctName(r.site, r.platform)] = d;
  }
  const e = Object.create(env);
  e.__acct = acct;
  return e;
}
export async function getAccount(env, site, pf) {
  const r = await env.DB.prepare("SELECT * FROM social_accounts WHERE site=? AND platform=?").bind(site, pf).first();
  return r ? { ...r, data: await unseal(env, r.data), pending: await unseal(env, r.pending) } : null;
}
// data = creds for the adapter; account = the visible name ("@handle", "Page name"); expires = ISO or "".
export async function saveAccount(env, site, pf, { data, account = "", expires = "" }) {
  await env.DB.prepare(
    "INSERT INTO social_accounts (site, platform, data, account, expires_at, connected_at, pending) VALUES (?,?,?,?,?,?,'') ON CONFLICT(site, platform) DO UPDATE SET data=excluded.data, account=excluded.account, expires_at=excluded.expires_at, connected_at=excluded.connected_at, pending=''",
  ).bind(site, pf, await seal(env, data), account, expires, new Date().toISOString()).run();
}
// Several pages/orgs/boards came back: keep them (encrypted) until the admin picks one.
export async function savePending(env, site, pf, options) {
  await env.DB.prepare(
    "INSERT INTO social_accounts (site, platform, data, account, expires_at, connected_at, pending) VALUES (?,?,'','','',?,?) ON CONFLICT(site, platform) DO UPDATE SET pending=excluded.pending",
  ).bind(site, pf, new Date().toISOString(), await seal(env, options)).run();
}
// Token refresh keeps the account name and connection date.
export async function updateTokens(env, site, pf, data, expires) {
  await env.DB.prepare("UPDATE social_accounts SET data=?, expires_at=? WHERE site=? AND platform=?").bind(await seal(env, data), expires, site, pf).run();
}
export async function deleteAccount(env, site, pf) {
  await env.DB.prepare("DELETE FROM social_accounts WHERE site=? AND platform=?").bind(site, pf).run();
}
