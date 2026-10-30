# Monetization plan — all sites (2026-10-30)

## Where things stand
Newsroom pages viewed in the last 30 days (first-party beacon, D1 `views`):
CryptoBorne 337 · LeapsDesk 54 · PaySums 27 · BrightPeak 13 · CaratBase 8 · AscentWork 8 · AlarmWake 6.
Subscribers: 1. Inquiries: 0. (The main sites' own traffic is in GA4 / Cloudflare Web Analytics, not counted here.)

So: ad networks pay nothing at this size, and selling leads needs buyers on the other side. Money in the next 90 days
comes from things that pay per customer: an agency client, a LeapsDesk subscription, an affiliate sale.
Traffic-volume plays (Mediavine/Raptive, sponsorships, lead marketplaces) come after the sites grow.

## Order of priority
1. **BrightPeak** — one retainer client is worth more than every affiliate on every site for a year.
2. **LeapsDesk** — Stripe is live, plans exist; every reader is a potential $29–199/mo subscriber.
3. **One affiliate per site**, on the page with the most buying intent.
4. **CryptoBorne ad slots** — it has the most traffic, and it is ads-only by design.
5. Later, at thresholds: paid tiers, lead-gen, widgets SaaS, ad networks.

## Exactly what to do

### This week — you
1. BrightPeak: decide the paid-audit price ($500 or $1,000) and create a Stripe Payment Link for it. Make a free Cal.com booking page.
2. LeapsDesk: add RESEND_API_KEY and its DNS records so the nurture emails send. Confirm FOUNDER49 is active in Stripe.
3. Apply to one affiliate program per site. You sign up yourself:
   Shopify Partners (bp) · TradingView (ld) · Koinly or CoinLedger (cr) · Gusto (ps) · Blue Nile (cb) · Wise (as).
4. CryptoBorne: pick a flat weekly price for one newsletter slot and one sidebar slot.

### This week — I build (once you send links and prices)
1. BrightPeak: a paid-audit box and a "Book a call" button under the free-audit CTA, on the newsroom and in articles.
2. LeapsDesk: the /free lead magnet and Pro CTA on every article and in the newsletter; check that the nurture sequence fires.
3. One labeled affiliate box per site, shown only on matching articles, with `rel="sponsored nofollow noopener"` and an FTC line.
4. CryptoBorne: an "Advertise" rate card at /contribute?kind=ad, plus labeled sponsor slots that stay empty until sold.

### Every week — you (30 minutes)
- Approve drafts in /admin. The sites only grow if posts go out at their ppd.
- Look at /admin/inquiries and reply to any ad or audit requests.
- Check GA4 and Cloudflare for which pages earn clicks, then tell me which ones to double down on.

### Day 60–90
- Add a second affiliate where the first one earns clicks.
- CaratBase widget tier and AscentWork alerts tier, only if their tools show real usage.
- Apply to Mediavine Journey on any site that passes 10k sessions a month.

## Per site

### BrightPeak Ads (agency)
- Newsroom CTA stays "Free Meta ads audit" → it is the entry to the retainer.
- Add a **paid audit** ($500–1,000, fixed scope: Events Manager, CAPI, account structure, written report) for
  people who won't hire an agency. Stripe Payment Link.
- Add a **"Book a call"** link (Cal.com free) after the audit CTA.
- Software affiliates on how-to articles only where a program exists: Shopify (Partner program), Triple Whale,
  Motion, Foreplay. Labeled sponsored + FTC line.
- Your prices on your site, not other agencies'. No case studies until you have a real client who agrees.

### LeapsDesk
- Every newsroom article and the newsletter push LeapsDesk Pro (already the CTA) + the /free PDF lead magnet.
- Turn on the 5-email nurture (needs RESEND_API_KEY + DNS) — it is built and waiting.
- FOUNDER49 code for the first 100.
- TradingView affiliate (labeled). No picks, no paid IR coverage, broker bounties only after review.

### CryptoBorne (ads-only)
- Sell **direct sponsorships** via /contribute?kind=ad: one labeled newsletter slot + one sidebar slot, flat weekly price.
- Affiliates on calculator pages (IRA fee calc → crypto IRA providers; tax-loss calc → crypto tax software such as
  Koinly / CoinLedger) — labeled, no buy/sell calls, no exchange sign-up bonuses dressed as advice.

### PaySums
- Gusto / QuickBooks Payroll / ADP-style payroll affiliates on employer-side pages; Ramp/Brex on business pages. Labeled.
- Newsletter sponsorship slot once there is a list.

### CaratBase
- Blue Nile / James Allen loose-stone links on compare & budget tools (matched to the stone entered). Labeled.
- Jewelry insurance affiliate (BriteCo / Jewelers Mutual, if they run a program) on the insurance-cost page.
- Later: paid widget tier ($12–49/mo; branding off, figures never editable). Seller leads only with real vetting
  and a "paid referral" notice.

### AscentWork
- Country-matched relocation affiliates: Wise, IELTS/PTE prep, Nova Credit. Labeled.
- Later: paid alerts tier (needs logins + Stripe), immigration-lawyer referrals ("not legal advice / paid referral",
  check state bar rules).

### AlarmWake
- Leave ads off until traffic justifies them; Ezoic has no minimum but hurts a tool site's speed. Revisit at 10k sessions/mo.

## Thresholds to watch
- Mediavine Journey: 10k sessions/mo · Mediavine: 50k · Raptive: 25k pageviews/mo (check current terms when close).
- Lead-gen / sponsorships: once a site has ~1k newsletter subscribers or steady inquiries.

## Rules for every money link
`rel="sponsored nofollow noopener"` · visible FTC line · no UTM on third-party links · no fabricated stats,
reviews or testimonials · ld/cr/ps carry no advice or predictions · house ads read "From {brand}".
