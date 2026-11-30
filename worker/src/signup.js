// Email-list growth: lead magnets, signup sanitising, the confirmation email and cross-site offers.
// Pure data and helpers only, so the rules here can be unit tested without a Worker.

const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Where a signup can come from. Anything else is stored as "other", so a tampered form
// can't write free text into reports.
export const SOURCES = ["article", "scroll", "footer", "home", "section", "guide", "1099-da"];
export const cleanSource = (v) => (SOURCES.includes(String(v)) ? String(v) : "other");
export const cleanPost = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
// A topic must be one of the site's real desks.
export const cleanTopic = (v, names = []) => (names.includes(String(v)) ? String(v) : null);
// Real people never see this field; bots tend to fill it.
export const isBot = (hp) => String(hp ?? "") !== "";

// Which other newsletters to offer in a welcome email. Same owner, related readers.
// The reader has to click and confirm, so nobody is moved between lists silently.
export const CROSS = { ps: ["as", "ld"], as: ["ps"], cr: ["ld"], ld: ["cr", "ps"], cb: ["ps"], aw: ["ps"], bp: ["ps"] };

// Lead magnets. Stick to facts that hold year to year and link the official pages for anything
// that changes (wage bases, processing times, visa dates). No invented numbers.
export const MAGNETS = {
  ps: {
    title: "Take-Home Pay Cheat Sheet",
    pitch: "where every paycheck dollar goes, and the legal ways to keep more of it",
    sections: [
      { h: "What comes out of every paycheck", items: [
        "Federal income tax: an estimate based on your W-4 and pay. It is not your final bill, which is settled when you file.",
        "Social Security: 6.2% of wages, up to an annual wage base that changes every year. Your employer pays a matching 6.2%.",
        "Medicare: 1.45% of all wages, plus an additional 0.9% withheld on wages above $200,000 in a calendar year.",
        "State and local income tax: depends on where you live and work. Some states have no tax on wages.",
        "Benefits and retirement: health premiums, 401(k) contributions and similar deductions you chose at enrollment.",
      ] },
      { h: "Levers that change your take-home pay", items: [
        "A traditional 401(k) lowers the income tax withheld. It does not lower Social Security or Medicare tax.",
        "A Roth 401(k) comes out after tax, so it cuts take-home pay by the full amount you contribute.",
        "Health premiums paid through an employer cafeteria plan generally avoid both income tax and payroll tax.",
        "Revisit your W-4 after marriage, a new child, a second job or a large change in income.",
        "A big refund means you overpaid during the year. A balance due means you underpaid. Neither is free money.",
      ] },
      { h: "Reading a raise correctly", items: [
        "Federal tax brackets are marginal: only the dollars above a bracket line are taxed at the higher rate.",
        "Moving into a higher federal bracket does not lower your pay on the dollars you already earned.",
        "To compare two offers, compare net pay after benefits, not the headline salary.",
      ] },
    ],
    sources: [["IRS: Social Security and Medicare withholding", "https://www.irs.gov/taxtopics/tc751"], ["IRS: Tax Withholding Estimator", "https://www.irs.gov/individuals/tax-withholding-estimator"], ["SSA: current wage base", "https://www.ssa.gov/oact/cola/cbb.html"]],
    note: "General information, not tax advice. Rules vary by state and by situation, so check a current source or a tax professional before acting.",
  },
  cr: {
    title: "Form 1099-DA Checklist for US Crypto Holders",
    pitch: "what to check on your Form 1099-DA before you file, with the IRS rule behind every step",
    sections: [
      { h: "What the form is", items: [
        "Form 1099-DA is the form crypto brokers, such as US exchanges, use to report your digital asset sales and swaps to you and to the IRS.",
        "Brokers must report gross proceeds for sales from 1 January 2025 onward. Your first forms covered the 2025 tax year.",
        "For sales from 2026 onward, brokers must also report your cost basis, but only for coins that count as covered securities.",
        "The IRS treats digital assets as property, so selling, swapping or spending them can create a gain or loss you report.",
      ] },
      { h: "Why basis can be missing", items: [
        "A coin is covered only if you bought it after 2025 in that broker's custodial account and kept it there until you sold.",
        "Coins bought before 2026, or moved in from another wallet or exchange, are noncovered. The broker doesn't have to report their basis, so your form may show proceeds with no cost.",
        "Without a basis, proceeds can look like pure profit. You show your real cost on Form 8949 from your own records.",
        "Brokers may report some stablecoin and NFT sales as one yearly total. Small totals may not be reported at all: up to $10,000 for qualifying stablecoins and $600 for NFTs, per broker.",
      ] },
      { h: "Check each form against your records", items: [
        "Match every sale on the form to a trade in your own records: date, coin, amount and proceeds.",
        "Check the term. Coins held more than one year are long-term, which is usually taxed at lower rates.",
        "Look for transfers between your own wallets that show up as sales. Moving coins between wallets you own generally isn't a sale.",
        "If something looks wrong, ask the broker for a corrected form, and keep a copy of what you sent.",
      ] },
      { h: "Report it on Form 8949", items: [
        "Use boxes G, H or I for short-term digital asset sales, and boxes J, K or L for long-term ones.",
        "G and J: basis reported to the IRS. H and K: basis not reported. I and L: no Form 1099-DA at all, such as self-custody wallet trades.",
        "Sales the form doesn't cover still count. Trades in your own wallet and on platforms that don't send a 1099-DA are yours to report.",
        "Form 1099-DA reports sales, not income. Staking, mining and other rewards are income you report yourself.",
      ] },
      { h: "Records to keep from today", items: [
        "Since 1 January 2025 the IRS expects basis to be tracked wallet by wallet, not pooled across all your accounts.",
        "For every buy, keep the date, amount, price in US dollars, fees and which wallet or account it went into.",
        "For every sale or swap, keep the date, amount, value in US dollars and fees.",
        "Export your exchange history every year. Platforms close, merge and delete old data.",
      ] },
    ],
    sources: [
      ["IRS: About Form 1099-DA", "https://www.irs.gov/forms-pubs/about-form-1099-da"],
      ["IRS: Instructions for Form 1099-DA", "https://www.irs.gov/instructions/i1099da"],
      ["IRS: Instructions for Form 8949", "https://www.irs.gov/instructions/i8949"],
      ["IRS: Digital assets", "https://www.irs.gov/filing/digital-assets"],
      ["IRS Rev. Proc. 2024-28: wallet-by-wallet basis", "https://www.irs.gov/pub/irs-drop/rp-24-28.pdf"],
    ],
    note: "General information from IRS pages, not tax, legal or investment advice. Rules and forms change each year, so check the linked IRS pages or a tax professional before you file.",
  },
  as: {
    title: "Employment Green Card Timeline",
    pitch: "every stage of the employment-based green card, in order",
    sections: [
      { h: "The usual route, step by step", items: [
        "Pick the category. EB-1 is for top talent, EB-2 for advanced degrees or exceptional ability, EB-3 for skilled workers and professionals.",
        "Prevailing wage: your employer asks the Department of Labor to set the required wage for the job.",
        "Recruitment: your employer tests the US labor market for qualified workers.",
        "PERM: your employer files labor certification. This filing usually sets your priority date.",
        "I-140: your employer files the immigrant petition with USCIS.",
        "Visa Bulletin wait: you can move on only when your priority date is current for your category and country.",
        "Final step: file Form I-485 inside the US, or go through consular processing abroad.",
      ] },
      { h: "Routes that skip PERM", items: [
        "EB-1 categories do not need labor certification. Extraordinary ability applicants can file for themselves.",
        "An EB-2 National Interest Waiver also skips PERM and lets you file for yourself.",
      ] },
      { h: "Things that catch people out", items: [
        "Country of birth, not citizenship, usually decides which Visa Bulletin line you are in.",
        "Keep your underlying status valid for the whole process.",
        "Check before changing jobs. The rules depend on how far your case has moved.",
        "Check current processing times on the official trackers. They move often, so we don't print them here.",
      ] },
    ],
    sources: [["USCIS: Employment-based green cards", "https://www.uscis.gov/green-card/green-card-eligibility/green-card-for-employment-based-immigrants"], ["Department of Labor: processing times", "https://flag.dol.gov/processingtimes"], ["USCIS: processing times", "https://egov.uscis.gov/processing-times/"], ["State Department: Visa Bulletin", "https://travel.state.gov/content/travel/en/legal/visa-law0/visa-bulletin.html"]],
    note: "General information, not legal advice. Immigration rules change, so speak to a licensed immigration attorney about your own case.",
  },
  cb: {
    title: "Diamond Buying Guide",
    pitch: "how to compare stones, read a grading report and avoid overpaying",
    sections: [
      { h: "The 4Cs, in the order that matters", items: [
        "Cut: how well the stone returns light. It has the largest effect on sparkle.",
        "Color: graded from D, which is colorless, down to Z. Differences between neighboring grades are hard to see.",
        "Clarity: graded from Flawless down to Included. Many stones with inclusions look clean to the naked eye.",
        "Carat: a measure of weight, not size. Two 1-carat stones can look different sizes.",
      ] },
      { h: "Check the paperwork", items: [
        "Ask for an independent grading report, and verify the report number on the lab's website.",
        "Match the report to the stone, including any laser inscription on the girdle.",
        "Expect the seller to state clearly whether a stone is natural, lab-grown or treated.",
      ] },
      { h: "Natural or lab-grown", items: [
        "Lab-grown diamonds are real diamonds, with the same chemistry as mined stones.",
        "They usually cost much less than natural stones of the same grade.",
        "Don't buy either type as an investment. Resale values are usually well below retail, and lab-grown resale is especially weak.",
      ] },
      { h: "Before you pay", items: [
        "Compare price per carat across stones with matching cut, color and clarity.",
        "Look just under round weights. A 0.90 carat stone often costs less per carat than a 1.00.",
        "Inspect high-resolution video or the stone itself, not only the grades.",
        "Read the return policy, and confirm shipping is insured.",
      ] },
    ],
    sources: [["GIA: the 4Cs of diamond quality", "https://www.gia.edu/diamond-quality-factor"], ["CaratBase", "https://caratbase.com/"]],
    note: "General buying information. Prices and availability vary, and this isn't investment advice.",
  },
  aw: {
    title: "Better Mornings Checklist",
    pitch: "simple habits that make waking up easier, backed by sleep research",
    sections: [
      { h: "The night before", items: [
        "Aim for at least 7 hours of sleep, which the CDC recommends for adults.",
        "Keep your bedroom dark, quiet and cool.",
        "Put screens away before bed, and stop caffeine well before evening.",
        "Avoid heavy meals and alcohol close to bedtime.",
      ] },
      { h: "When the alarm goes off", items: [
        "Wake at the same time every day, weekends included.",
        "Put your alarm out of reach, so you have to get up to turn it off.",
        "Skip the snooze button. Those extra minutes are light, broken sleep.",
        "Get bright light soon after waking, outdoors if you can.",
      ] },
      { h: "If you want to shift your schedule", items: [
        "Move your wake time gradually, about 15 minutes at a time.",
        "Give each new time a few days before moving again.",
        "Keep naps short and early in the day.",
      ] },
      { h: "When to talk to a doctor", items: [
        "Loud snoring, gasping or pauses in breathing during sleep.",
        "Trouble sleeping that lasts for weeks.",
        "Feeling very sleepy during the day even after enough hours in bed.",
      ] },
    ],
    sources: [["CDC: About sleep", "https://www.cdc.gov/sleep/about/index.html"], ["NHLBI: Sleep health", "https://www.nhlbi.nih.gov/health/sleep"], ["Sleep Foundation: Sleep hygiene", "https://www.sleepfoundation.org/sleep-hygiene"]],
    note: "General information, not medical advice. Talk to a doctor about ongoing sleep problems.",
  },
  bp: {
    title: "Meta Ads Account Audit Checklist",
    pitch: "the checks to run before you spend another dollar on Meta ads",
    sections: [
      { h: "Tracking", items: [
        "The Meta Pixel fires on every key page and event, and you have tested it.",
        "Conversions API is set up, and matching events are deduplicated.",
        "Purchase or lead values reaching Meta match what your own records show.",
      ] },
      { h: "Campaign structure", items: [
        "Each campaign's objective matches the result you really want.",
        "Budget isn't spread so thin that ad sets never leave the learning phase.",
        "Audiences don't overlap heavily across ad sets, so you aren't bidding against yourself.",
        "Recent buyers are excluded from campaigns where they shouldn't see acquisition offers.",
      ] },
      { h: "Creative", items: [
        "You're running more than one format, such as video, static and carousel.",
        "Frequency is watched alongside click-through rate, so you can spot tired ads.",
        "Tests change one thing at a time, so you can read the result.",
      ] },
      { h: "After the click", items: [
        "The landing page repeats the promise in the ad.",
        "The page loads quickly on a phone, and the form or checkout is short.",
        "Lead follow-up happens fast, and someone owns it.",
      ] },
      { h: "Reporting", items: [
        "You know which attribution setting your numbers use.",
        "Ads Manager results are compared with your CRM or store each week.",
        "You judge campaigns on cost per real customer, not only on clicks.",
      ] },
    ],
    sources: [["Meta Business Help Center", "https://www.facebook.com/business/help"], ["Meta Pixel", "https://www.facebook.com/business/tools/meta-pixel"]],
    note: "General guidance. Results vary by offer, market and budget, and no audit can promise a given result.",
  },
  // LeapsDesk already has a real PDF, so the offer simply points there.
  ld: {
    title: "5 LEAPS Rules + 6 Worked Case Studies",
    pitch: "the free PDF on how we check a long-dated options trade",
    url: "https://leapsdesk.com/free",
  },
};

export const magnetFor = (s, base) => {
  const m = MAGNETS[s.id];
  return m ? { title: m.title, pitch: m.pitch, url: m.url || `${String(base).replace(/\/$/, "")}/guide` } : null;
};

export const guideBody = (s, m, signup) => `<main class="gd" id="main"><span class="eyebrow">Free guide · ${esc(s.name)}</span><h1>${esc(m.title)}</h1><p class="dek">${esc(m.pitch[0].toUpperCase() + m.pitch.slice(1))}.</p><button type="button" class="btn gd-print" onclick="window.print()">Print or save as PDF</button>${m.sections.map((x) => `<section><h2>${esc(x.h)}</h2><ul>${x.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></section>`).join("")}<section class="gd-src"><h2>Sources</h2><ul>${m.sources.map(([t, u]) => `<li><a href="${esc(u)}" rel="noopener">${esc(t)}</a></li>`).join("")}</ul><p class="nl-fine">${esc(m.note)}</p></section>${signup}</main>`;

// The email that proves the address is real and its owner asked for the list.
export const confirmEmail = (s, url, reminder = false) => {
  const F = "'Helvetica Neue',Helvetica,Arial,sans-serif", ac = esc(s.accent || "#1d5bd6"), name = esc(s.name);
  const m = MAGNETS[s.id];
  const gift = m ? ` Your free ${m.title} is on the next page.` : "";
  return {
    subject: reminder ? `Reminder: confirm your ${s.name} Brief signup` : `Confirm your ${s.name} Brief signup`,
    html: `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#f4f4f2;font-family:${F};color:#1a1a1a"><table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border-radius:8px"><tr><td style="padding:28px"><p style="margin:0 0 12px;font-size:20px;font-weight:700">${reminder ? "Still want the Brief?" : "Confirm your email"}</p><p style="margin:0 0 20px;font-size:16px;line-height:1.5">${reminder ? "You signed up a couple of days ago but haven't confirmed yet. " : ""}Tap the button to start getting the ${name} Brief.${esc(gift)}</p><p style="margin:0 0 20px"><a href="${esc(url)}" style="display:inline-block;background:${ac};color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:6px">Yes, sign me up</a></p><p style="margin:0;font-size:14px;line-height:1.5;color:#555">${reminder ? "This is the only reminder. If you didn't ask for this, ignore it and we won't email you again." : "If you didn't ask for this, ignore this email. We'll send one reminder at most, then nothing else."}</p><p style="margin:18px 0 0;font-size:12px;line-height:1.5;color:#777">${name} · ${esc(s.postal_address || "")}</p></td></tr></table></body></html>`,
    text: `${reminder ? "Reminder: you haven't confirmed yet. " : ""}Confirm your email to start getting the ${s.name} Brief.${gift}\n\n${url}\n\n${reminder ? "This is the only reminder. If you didn't ask for this, ignore it and we won't email you again." : "If you didn't ask for this, ignore this email. We'll send one reminder at most, then nothing else."}\n\n${s.name} · ${s.postal_address || ""}`,
  };
};

// Single opt-in safeguards: catch common domain typos and throwaway inboxes before an address joins the list.
const TYPOS = {
  "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gmali.com": "gmail.com", "gnail.com": "gmail.com", "gmail.co": "gmail.com", "gmail.con": "gmail.com", "gmail.cm": "gmail.com", "gmaill.com": "gmail.com", "gmal.com": "gmail.com", "gmail.om": "gmail.com", "gmail.comm": "gmail.com", "gmsil.com": "gmail.com",
  "yahooo.com": "yahoo.com", "yaho.com": "yahoo.com", "yahoo.co": "yahoo.com", "yahoo.con": "yahoo.com", "yhoo.com": "yahoo.com", "tahoo.com": "yahoo.com",
  "hotmial.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotmail.co": "hotmail.com", "hotmail.con": "hotmail.com", "hotmal.com": "hotmail.com", "homail.com": "hotmail.com",
  "outlok.com": "outlook.com", "outloo.com": "outlook.com", "outlook.co": "outlook.com", "outlook.con": "outlook.com", "outllok.com": "outlook.com",
  "iclod.com": "icloud.com", "icloud.co": "icloud.com", "icloud.con": "icloud.com", "icoud.com": "icloud.com", "iclould.com": "icloud.com",
  "aol.co": "aol.com", "aol.con": "aol.com", "protonmail.co": "protonmail.com", "comcast.ner": "comcast.net", "verizon.ner": "verizon.net", "att.ner": "att.net",
};
export const suggestEmail = (email) => {
  const at = email.lastIndexOf("@"), d = email.slice(at + 1);
  return TYPOS[d] ? `${email.slice(0, at)}@${TYPOS[d]}` : null;
};

const DISPOSABLE = new Set(("mailinator.com guerrillamail.com guerrillamail.net guerrillamail.org sharklasers.com grr.la 10minutemail.com 10minutemail.net tempmail.com temp-mail.org temp-mail.io tempmail.net tempmailo.com tempr.email throwawaymail.com yopmail.com yopmail.net yopmail.fr getnada.com nada.email dispostable.com trashmail.com trashmail.net maildrop.cc mailnesia.com mintemail.com mohmal.com fakeinbox.com spamgourmet.com mailcatch.com emailondeck.com getairmail.com burnermail.io inboxkitten.com mailpoof.com moakt.com tmail.ws tmpmail.org tmpmail.net discard.email spambox.us mytemp.email 33mail.com mailsac.com harakirimail.com mvrht.com emailfake.com fakemail.net 1secmail.com 1secmail.org 1secmail.net linshiyouxiang.net mail.tm dropmail.me tempinbox.com spam4.me").split(" "));
export const isDisposable = (email) => {
  const d = email.slice(email.lastIndexOf("@") + 1);
  return DISPOSABLE.has(d) || [...DISPOSABLE].some((x) => d.endsWith(`.${x}`));
};
