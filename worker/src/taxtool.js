// "Will I get a Form 1099-DA?" checker for CryptoBorne (/1099-da). Facts only, every rule linked to the IRS page it
// comes from. It covers sales in 2026 (forms arrive early 2027). The same `daResult` runs in the browser and in tests.

export const TAX_YEAR = 2026;

export const DA_SOURCES = [
  ["IRS: About Form 1099-DA", "https://www.irs.gov/forms-pubs/about-form-1099-da"],
  ["IRS: Instructions for Form 1099-DA", "https://www.irs.gov/instructions/i1099da"],
  ["IRS: Instructions for Form 8949", "https://www.irs.gov/instructions/i8949"],
  ["IRS: Digital assets", "https://www.irs.gov/filing/digital-assets"],
  ["IRS: Frequently asked questions on digital asset transactions", "https://www.irs.gov/individuals/international-taxpayers/frequently-asked-questions-on-virtual-currency-transactions"],
];

// a = { sold: "yes"|"no", where: "broker"|"self"|"both"|"unsure", what: "coins"|"stable"|"nft"|"mix", bought: "in"|"out"|"mix" }
// Returns { verdict: "likely"|"maybe"|"unlikely", head, points: [string] }. Plain strings, no HTML.
export function daResult(a) {
  const Y = 2026;
  const P = [];
  if (a.sold !== "yes") {
    return { verdict: "unlikely", head: "You probably won't get a Form 1099-DA", points: [
      "Form 1099-DA reports sales and exchanges of digital assets. If you only bought and held, a broker generally has nothing to report on it.",
      "Moving coins between wallets or accounts you own is generally not a sale.",
      "Crypto income, such as staking rewards or payment for work, is still taxable and you report it even when no form arrives.",
    ] };
  }
  if (a.where === "self") {
    return { verdict: "unlikely", head: "You probably won't get a Form 1099-DA for these trades", points: [
      "The 1099-DA rules apply to brokers that hold your coins for you, such as US exchanges. Trades from a wallet only you control are not reported on it.",
      "In April 2025 Congress overturned the rule that would have made DeFi platforms file 1099-DA forms.",
      `You still report every sale, swap or spend on Form 8949. Without a 1099-DA, short-term sales go in box I and long-term sales in box L.`,
      "Keep your own records: date, amount, US dollar value and fees for every buy and sale.",
    ] };
  }
  const verdict = a.where === "unsure" ? "maybe" : "likely";
  const head = verdict === "likely" ? `You will likely get a Form 1099-DA for ${Y}` : "You may get a Form 1099-DA. Check which platforms you used";
  if (a.where === "unsure") P.push("You get a 1099-DA from a broker that held your coins for you, such as a US exchange. A wallet only you control (one with your own seed phrase) does not send one.");
  P.push(`Each broker you sold through sends its own form, usually by mid-February ${Y + 1}. A copy goes to the IRS.`);
  if (a.what === "stable" || a.what === "mix") P.push("Brokers can report qualifying stablecoin sales as one yearly total, and need not report them at all if your total for the year is $10,000 or less with that broker.");
  if (a.what === "nft" || a.what === "mix") P.push("Brokers can report specified NFT sales as one yearly total, and need not report them if your total for the year is $600 or less with that broker.");
  if (a.where === "both") P.push("Trades from your own self-custody wallet won't be on any 1099-DA. Report those on Form 8949 in box I (short-term) or box L (long-term).");
  if (a.bought === "in") {
    P.push(`Coins bought on or after 1 January ${Y} in the same account you sold from are "covered", so the broker must report your cost basis too.`);
    P.push("Check the basis and dates against your records. Report covered sales on Form 8949 in box G (short-term) or box J (long-term).");
  } else {
    P.push(`Coins bought before ${Y}, or moved in from another wallet or exchange, are "noncovered". The form may show what you sold for but not what you paid.`);
    P.push("Without a cost basis the sale can look like pure profit. You show your real cost on Form 8949 from your own records, in box H (short-term) or box K (long-term).");
    if (a.bought === "mix") P.push("Coins you bought in the same account during the year are covered, so those sales should show a basis (boxes G and J).");
  }
  P.push("Held more than one year is long-term, which is usually taxed at lower rates. Check the term on each line.");
  P.push("If a line looks wrong, such as a transfer between your own wallets shown as a sale, ask the broker for a corrected form.");
  return { verdict, head, points: P };
}

const Q = [
  ["sold", `In ${TAX_YEAR}, did you sell, swap or spend any crypto?`, [["yes", "Yes"], ["no", "No, I only bought, held or moved it"]]],
  ["where", "Where did those trades happen?", [["broker", "On a US exchange or app that holds my coins (custodial)"], ["self", "Only from my own wallet or DeFi"], ["both", "Both"], ["unsure", "Not sure"]]],
  ["what", "What did you sell?", [["coins", "Coins like bitcoin or ether"], ["stable", "Only stablecoins"], ["nft", "Only NFTs"], ["mix", "A mix"]]],
  ["bought", "When did you get the coins you sold?", [["in", `Bought in ${TAX_YEAR}, in that same account`], ["out", `Before ${TAX_YEAR}, or moved in from another wallet`], ["mix", "Some of each"]]],
];

const FAQ = [
  ["What is Form 1099-DA?", "Form 1099-DA is the IRS form crypto brokers, such as US exchanges, use to report your digital asset sales and exchanges to you and to the IRS. Brokers report gross proceeds for sales from 2025 onward, and cost basis for covered sales from 2026 onward."],
  ["Will I get a 1099-DA if I only use a self-custody wallet?", "No. The rules apply to brokers that hold your coins for you. Congress overturned the DeFi broker rule in April 2025. You still report self-custody sales yourself on Form 8949."],
  ["Why does my 1099-DA show no cost basis?", "Brokers only have to report basis for covered coins: bought on or after 1 January 2026 in the same account you sold from. Coins bought earlier or transferred in are noncovered, so you show your own cost on Form 8949."],
];

export function daBody({ esc, base, signup }) {
  const qs = Q.map(([k, t, opts], i) => `<fieldset class="dq" data-k="${k}"${i ? " hidden" : ""}><legend><span>${i + 1}</span>${esc(t)}</legend>${opts.map(([v, l]) => `<label><input type="radio" name="${k}" value="${v}"> ${esc(l)}</label>`).join("")}</fieldset>`).join("");
  const ld = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: FAQ.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) };
  return `<style>
.da{max-width:760px;margin:0 auto;padding:28px 20px 56px}.da h1{font-size:clamp(28px,5vw,40px);line-height:1.1;margin:6px 0 10px}.da .dek{font-size:18px;line-height:1.5;opacity:.85;margin:0 0 22px}
.da fieldset{border:1px solid rgba(127,127,127,.3);border-radius:10px;padding:14px 16px 10px;margin:0 0 14px}.da legend{font-weight:700;font-size:17px;padding:0 6px;display:flex;gap:8px;align-items:center}
.da legend span{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--accent,#1d5bd6);color:#fff;font-size:13px}
.da label{display:flex;gap:10px;align-items:flex-start;padding:9px 4px;font-size:16px;cursor:pointer;line-height:1.4}.da input[type=radio]{margin-top:3px;width:18px;height:18px;flex:none}
.da .dres{border-radius:12px;padding:18px 20px;margin:18px 0;border:2px solid var(--accent,#1d5bd6)}.da .dres h2{margin:0 0 10px;font-size:22px}.da .dres ul{margin:0;padding-left:20px}.da .dres li{margin:0 0 8px;line-height:1.5}
.da .dres[data-v=unlikely]{border-color:#2e8b57}.da .dres[data-v=maybe]{border-color:#c98a00}.da .again{background:none;border:0;color:inherit;text-decoration:underline;cursor:pointer;padding:0;font:inherit;margin-top:6px}
.da .faq h2{font-size:22px;margin:32px 0 8px}.da .faq h3{font-size:17px;margin:16px 0 4px}.da .faq p,.da .src li{line-height:1.5}.da .note{font-size:14px;opacity:.75;line-height:1.5;margin-top:18px}
</style><main class="da"><span class="eyebrow">Free tool · ${TAX_YEAR} tax year</span><h1>Will I get a Form 1099-DA?</h1><p class="dek">Answer four quick questions to see whether a crypto broker will send you a 1099-DA for ${TAX_YEAR}, what it will show, and where each sale goes on Form 8949. Nothing you pick leaves your browser.</p>
<form id="daq" onsubmit="return false">${qs}</form><div id="dres" class="dres" hidden aria-live="polite"></div>
${signup}
<section class="faq"><h2>Form 1099-DA questions</h2>${FAQ.map(([q, a]) => `<h3>${esc(q)}</h3><p>${esc(a)}</p>`).join("")}<p>Want every step in one place? Get the free <a href="${esc(base)}/guide">Form 1099-DA Checklist</a> when you subscribe.</p></section>
<section class="src"><h2 style="font-size:18px;margin:26px 0 6px">Sources</h2><ul>${DA_SOURCES.map(([t, u]) => `<li><a href="${esc(u)}" rel="noopener" target="_blank">${esc(t)}</a></li>`).join("")}</ul></section>
<p class="note">General information from IRS pages, not tax, legal or investment advice. Rules change, so check the linked IRS pages or a tax professional before you file.</p></main>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<script>(()=>{const daResult=${daResult.toString()};const f=document.getElementById("daq"),r=document.getElementById("dres"),fs=[...f.querySelectorAll("fieldset")],e=(t)=>t.replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const val=()=>Object.fromEntries(new FormData(f));
function upd(){const a=val();let need=null;fs.forEach((x,i)=>{const k=x.dataset.k;const skip=a.sold!=="yes"&&i>0||a.where==="self"&&i>1;const prev=fs.slice(0,i).every((p)=>a[p.dataset.k]||(a.sold!=="yes"&&fs.indexOf(p)>0)||(a.where==="self"&&fs.indexOf(p)>1));x.hidden=skip||!prev;if(!x.hidden&&!a[k]&&!need)need=k;});
if(need){r.hidden=true;return;}const o=daResult(a);r.dataset.v=o.verdict;r.innerHTML="<h2>"+e(o.head)+"</h2><ul>"+o.points.map((p)=>"<li>"+e(p)+"</li>").join("")+'</ul><button type="button" class="again">Start over</button>';r.hidden=false;
r.querySelector(".again").onclick=()=>{f.reset();upd();window.scrollTo({top:f.offsetTop-80,behavior:"smooth"});};}
f.addEventListener("change",upd);})();</script>`;
}
