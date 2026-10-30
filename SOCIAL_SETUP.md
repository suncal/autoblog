# Social posting — setup checklist

Auto-posting is built and deployed, but **everything is OFF**. Nothing posts until all three are true for a site + platform:

1. the account is **connected** in **/admin/social** (Connect button, or a Worker secret as a fallback),
2. the platform is switched on for that site,
3. the site's kill switch is set to **Allow posting**.

## Connect (the normal way)

Every platform row in /admin/social has **Connect / Reconnect / Disconnect**. Connect sends you to the platform's own login page; you sign in there and approve. Claude never sees or types your password. Tokens are stored AES-GCM encrypted in D1 (`social_accounts`), never shown, and the `*/30` cron renews them before they expire where the platform allows (Threads, LinkedIn, X, Pinterest; Meta Page tokens don't expire). The row then reads "Connected as @handle · expires in N days". If several Pages/boards/orgs come back, you pick one.

**Bluesky, Telegram and StockTwits** have no OAuth for this, so Connect opens a short form (Bluesky handle + app password; Telegram bot token + channel; StockTwits token). It is checked with the platform before saving.

### One-time: create a developer app per provider (you do this, once for all sites)

Register this exact redirect URI in each app, then store its ID and secret:

| Provider | Covers | Redirect URI | Worker secrets |
|---|---|---|---|
| Meta (developers.facebook.com, Business app) | Facebook Page, Instagram | `https://autoblog.sunnyatlanta20.workers.dev/admin/social/callback/meta` | `META_APP_ID`, `META_APP_SECRET` |
| Threads (Meta app with the Threads use case) | Threads | `…/admin/social/callback/threads` | `THREADS_APP_ID`, `THREADS_APP_SECRET` |
| LinkedIn (linkedin.com/developers, Community Management API) | LinkedIn Page | `…/admin/social/callback/linkedin` | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` |
| X (developer.x.com, OAuth 2.0, Web App, Read and write) | X | `…/admin/social/callback/x` | `X_CLIENT_ID`, `X_CLIENT_SECRET` |
| Pinterest (developers.pinterest.com) | Pinterest | `…/admin/social/callback/pinterest` | `PINTEREST_APP_ID`, `PINTEREST_APP_SECRET` |

```bash
npx wrangler secret put META_APP_ID
```

Repeat for each name. Optional: `SOCIAL_KEY` (a long random string) to encrypt tokens with their own key instead of RUN_SECRET — set it **before** connecting anything, because changing it later makes stored tokens unreadable (just Reconnect).

Scopes requested — Meta: pages_show_list, pages_manage_posts, pages_read_engagement, instagram_basic, instagram_content_publish. Threads: threads_basic, threads_content_publish. LinkedIn: w_organization_social, r_organization_admin. X: tweet.read, tweet.write, users.read, offline.access. Pinterest: boards:read, pins:read, pins:write. Meta and LinkedIn may need app review before other people's accounts work; your own admin accounts work in development mode. X posting may need a paid API tier.

## Fallback: Worker secrets

The per-platform secrets below still work. A connected account wins over a secret.

When a story publishes, one queue row is made per live platform. The `*/30` cron posts at most one row per platform per run, with a minimum gap and a daily cap per site:

| Platform | Gap | Per day | Text limit | Image |
|---|---|---|---|---|
| X | 60 min | 12 | 280 (link = 23) | no (link card) |
| LinkedIn Page | 120 min | 6 | 3000 | link card |
| Facebook Page | 60 min | 12 | 5000 | link card |
| Instagram | 120 min | 10 | 2200 | **required** (hero) |
| Threads | 60 min | 12 | 500 | hero if present |
| Bluesky | 30 min | 24 | 300 | link card + hero thumb |
| Telegram channel | 10 min | 48 | 1024 | hero photo |
| Pinterest (ps, aw only) | 120 min | 8 | 800 | **required** (hero) |
| StockTwits (ld, cr only) | 60 min | 12 | 1000 | no |

The post is the headline, a one-line dek, and the URL with `?utm_source=<platform>&utm_medium=social`. Sponsored or press-release stories get `#ad`. On **cr, ld and ps**, any story whose text reads like a price prediction or a buy/sell call is put on **Held** instead of queued. It only posts if you press "Queue anyway". Rows that wait more than 48 hours are skipped. Failed rows retry up to 3 times, then stay visible as failed with the error (secrets are scrubbed from errors).

Site codes: `BP` BrightPeak Ads · `LD` LeapsDesk · `CB` CaratBase · `AS` AscentWork · `PS` PaySums · `CR` CryptoBorne · `AW` AlarmWake.

## How to add a secret

Each secret is one JSON object. Run this from `autoblog/worker`, paste the JSON when prompted, and it is never printed or stored in the repo:

```bash
npx wrangler secret put SOCIAL_BP_X
```

Then open `/admin/social`, check that the platform row says "Connected with a Worker secret", click **Turn on**, and set the site to **Allow posting**. To stop instantly, click **Pause all posting** for the site. Queued rows wait and resume when you allow posting again.

---

## X (Twitter) — `SOCIAL_<SITE>_X`

**You supply:** an X account for the site, and a developer app at developer.x.com with **Read and write** permission.
1. Create a Project and App in the developer portal, and set User authentication to Read and write.
2. Under Keys and tokens, copy the API Key and Secret, then generate an Access Token and Secret **for the posting account**. Regenerate them after switching to write permission.

```json
{"api_key":"…","api_secret":"…","access_token":"…","access_secret":"…"}
```
⚠ Posting through the API may need a **paid X API tier**. Check current pricing before you sign up. This was not done for you.

## LinkedIn Company Page — `SOCIAL_<SITE>_LINKEDIN`

**You supply:** a LinkedIn Page for the site where you are an admin, and a LinkedIn developer app linked to that Page with the **Community Management API** product (scope `w_organization_social`).
1. Create the app at linkedin.com/developers and request Community Management API access. LinkedIn reviews this request.
2. Generate a 3-legged OAuth token with `w_organization_social`.
3. `org_id` is the number in the Page admin URL (`linkedin.com/company/<org_id>/admin`).

```json
{"access_token":"…","org_id":"12345678"}
```
⚠ Tokens last about **60 days**. When it expires, posts fail with HTTP 401 and you need to paste a fresh token.

## Facebook Page — `SOCIAL_<SITE>_FACEBOOK`

**You supply:** a Facebook Page and a Meta developer app (Business type).
1. In Graph API Explorer, get a User token with `pages_manage_posts` and `pages_read_engagement`.
2. Exchange it for a long-lived token, then call `GET /me/accounts` to get the **Page access token** and Page ID. A Page token derived from a long-lived user token does not expire.

```json
{"page_id":"…","page_token":"…"}
```

## Instagram — `SOCIAL_<SITE>_INSTAGRAM`

**You supply:** an Instagram **Business or Creator** account **linked to the Facebook Page** above, plus the same Meta app with `instagram_basic` and `instagram_content_publish`.
1. Call `GET /<page_id>?fields=instagram_business_account` to get `ig_user_id`.
2. Use the Page token from the Facebook step.

```json
{"ig_user_id":"…","page_token":"…"}
```
⚠ Every post needs the hero image, and stories without one fail for Instagram only. Links in captions are **not clickable**, so the URL is mainly for UTM attribution.

## Threads — `SOCIAL_<SITE>_THREADS`

**You supply:** a Threads profile and a Meta app with the Threads API use case, scopes `threads_basic` and `threads_content_publish`.
1. Run the Threads OAuth flow, exchange the code for a long-lived token, and get `user_id` from `GET graph.threads.net/v1.0/me`.

```json
{"user_id":"…","access_token":"…"}
```
⚠ Long-lived tokens last 60 days. You can refresh one with `th_refresh_token` while it is still valid. Threads allows at most 250 posts per 24 hours, and the cap here is 12.

## Bluesky — `SOCIAL_<SITE>_BLUESKY`

**You supply:** a Bluesky account, plus an **App Password** from Settings → Privacy and security → App passwords. Do not use your main password.

```json
{"handle":"brightpeaknews.bsky.social","app_password":"xxxx-xxxx-xxxx-xxxx"}
```
Optional: add `"pds":"https://your.pds.host"` if the account is not on bsky.social. Hero images over about 976 KB are posted without a thumbnail.

## Telegram channel — `SOCIAL_<SITE>_TELEGRAM`

**You supply:** a Telegram channel, and a bot made with **@BotFather** (`/newbot` gives you the bot token).
1. Add the bot to the channel as an **administrator** with permission to post messages.
2. `chat_id` is `@channelusername` for a public channel. For a private channel it is the numeric `-100…` id.

```json
{"bot_token":"123456:ABC…","chat_id":"@yourchannel"}
```

## Pinterest (PaySums, AlarmWake only) — `SOCIAL_PS_PINTEREST`, `SOCIAL_AW_PINTEREST`

**You supply:** a Pinterest **Business** account, a board to pin to, and a Pinterest developer app with scopes `pins:write`, `boards:read`.
1. Run the OAuth flow to get an access token.
2. Call `GET /v5/boards` to get `board_id`.

```json
{"access_token":"…","board_id":"…"}
```
⚠ Access tokens expire (about 30 days), and new apps start with Trial access that may need upgrading before pins become public. Every pin needs the hero image.

## StockTwits (LeapsDesk, CryptoBorne only) — `SOCIAL_LD_STOCKTWITS`, `SOCIAL_CR_STOCKTWITS`

**You supply:** a StockTwits account and an API access token for it.

```json
{"access_token":"…"}
```
⚠ StockTwits developer and partner registration has been **closed or limited** at times. If you can't get a token, leave this off. Posts are never sent with a bullish or bearish sentiment tag.

---

## What is not done (needs you)

- No accounts were created, no OAuth was run, no paid plans were bought, and no secrets were set.
- After adding a secret, the first live post only happens once you switch it on in /admin/social. Watch the queue there after the next story publishes.
