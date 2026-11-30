// Cloudflare Turnstile on the public forms (newsletter signup and the write-for-us / advertise form).
// Off until BOTH the TURNSTILE_SITEKEY var and the TURNSTILE_SECRET secret are set, so nothing breaks before the keys exist.
// The widget runs in "interaction-only" mode: most people never see it. The script loads on first focus, not on page load.

export const tsOn = (env) => !!(env?.TURNSTILE_SITEKEY && env?.TURNSTILE_SECRET);

export const tsBox = (key) => (key ? '<div class="cf-ts"></div>' : "");

// Loads Turnstile when someone focuses a form that has a .cf-ts box, and holds the submit until a token exists.
// If no token arrives within 10 s (script blocked), it submits anyway and the server shows a "try again" page.
export function tsScript(key) {
  if (!key) return "";
  return `<script>(()=>{const K=${JSON.stringify(key).replace(/</g, "\\u003c")};let L;
const load=()=>L||(L=new Promise((ok)=>{window.__tsl=ok;const s=document.createElement("script");s.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__tsl";s.async=true;s.defer=true;document.head.appendChild(s);}));
const tok=(f)=>{const t=f.querySelector('[name="cf-turnstile-response"]');return t&&t.value;};
const go=(f)=>{if(f.dataset.w){delete f.dataset.w;clearTimeout(f.__tt);f.submit();}};
const prep=(f)=>{const d=f.querySelector(".cf-ts");if(!d||d.dataset.r)return;d.dataset.r=1;load().then(()=>{window.turnstile.render(d,{sitekey:K,appearance:"interaction-only",size:"flexible","refresh-expired":"auto",callback:()=>go(f)});});};
document.addEventListener("focusin",(e)=>{const f=e.target&&e.target.closest&&e.target.closest("form");if(f&&f.querySelector(".cf-ts"))prep(f);});
document.addEventListener("submit",(e)=>{const f=e.target;if(!f||!f.querySelector||!f.querySelector(".cf-ts")||tok(f))return;e.preventDefault();if(f.dataset.w)return;f.dataset.w=1;prep(f);f.__tt=setTimeout(()=>go(f),10000);},true);})();</script>`;
}

// Server check. Returns true when Turnstile is off, or when Cloudflare says the token is good.
// Fails open on a network error or a Cloudflare outage (the honeypot and per-IP cap still apply).
export async function verifyTurnstile(env, token, ip, fetcher = fetch) {
  if (!tsOn(env)) return true;
  if (!token) return false;
  try {
    const body = new FormData();
    body.append("secret", env.TURNSTILE_SECRET);
    body.append("response", String(token).slice(0, 2048));
    if (ip) body.append("remoteip", ip);
    const r = await fetcher("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
    if (!r.ok) return true;
    const j = await r.json();
    return !!j.success;
  } catch {
    return true;
  }
}
