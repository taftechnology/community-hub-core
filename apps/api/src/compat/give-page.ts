// The page the app opens in the phone's browser before Stripe's (spec 2026-12-22-app-giving, "The
// give page"). It shows the gift, runs Turnstile, posts the gift to the checkout call and goes to
// the address that answers. It is built from the database's names, the gift, the site key and a
// fresh nonce, and holds nothing about the donor.

import type { GivingAppCheckoutBody } from "@community-hub/contracts/giving";

import { APP_GIVE_FAILED } from "../giving-return-routes.js";
import { escapeHtml } from "../html.js";

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
const SITE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const NONCE = /^[A-Za-z0-9+/]{22,}={0,2}$/;

const PROVIDER_WORDS =
  "We couldn't open the payment page. You haven't been charged. Please try again.";
const CHECK_WORDS = "Please complete the check and try again.";
const UNCONFIRMED_WORDS =
  "We couldn't confirm this gift. If you paid, your receipt will arrive by email.";

/** The gift as the page posts it, before Turnstile gives the token. */
export type PageGift = Omit<GivingAppCheckoutBody, "turnstile_token">;

export function giveHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' 'strict-dynamic' ${TURNSTILE_ORIGIN}`,
      `frame-src ${TURNSTILE_ORIGIN}`,
      `connect-src 'self' ${TURNSTILE_ORIGIN}`,
      `style-src 'nonce-${nonce}'`,
      "img-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
  };
}

// 10px at the sides leaves Turnstile's 300 pixels on a 320 pixel screen.
const STYLE = `:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 10px;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#1a1a1a;text-align:center;overflow-wrap:anywhere}
main{width:100%;max-width:400px}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 16px}
p{margin:0 0 8px}
ul{list-style:none;margin:0 0 8px;padding:0}
.amount{font-size:1.25rem;font-weight:600}
#check{display:flex;justify-content:center;margin-top:16px}
[hidden]{display:none!important}
a,button{display:flex;align-items:center;justify-content:center;width:100%;min-height:48px;margin-top:16px;padding:8px 16px;border-radius:8px;border:2px solid #1d4ed8;font:600 1rem/1.5 system-ui,sans-serif;text-decoration:none;cursor:pointer}
button{background:#1d4ed8;color:#fff}
a{background:transparent;color:#1d4ed8}
a:focus-visible,button:focus-visible{outline:3px solid #1a1a1a;outline-offset:3px}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}a,button{border-color:#93c5fd}button{background:#93c5fd;color:#111}a{color:#93c5fd}a:focus-visible,button:focus-visible{outline-color:#f2f2f2}}`;

// One flag, `armed`, holds the page to one checkout for each check the donor asked for: a double
// tap, or Turnstile renewing its token, starts nothing more.
const SCRIPT = `(function(){
var data=JSON.parse(document.getElementById("gift").textContent);
var status=document.getElementById("status"),retry=document.getElementById("retry"),back=document.getElementById("back");
var armed=true,widget=null;
function fail(words,again){armed=false;status.textContent=words;retry.hidden=!again;back.hidden=false;}
function send(token){
if(!armed){return;}
armed=false;
var body=Object.assign({},data.gift,{turnstile_token:token});
fetch("/api/mobile-app/give/checkout",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})
.then(function(answer){return answer.json().then(function(json){
if(answer.status===201&&typeof json.url==="string"&&json.url.indexOf("https://")===0){window.location.assign(json.url);return;}
var refused=[400,404,409,415].indexOf(answer.status)!==-1;
fail(answer.status!==201&&answer.status<500&&typeof json.message==="string"?json.message:${JSON.stringify(PROVIDER_WORDS)},!refused);
});})
.catch(function(){fail(${JSON.stringify(PROVIDER_WORDS)},true);});
}
window.onGiveCheck=function(){
widget=window.turnstile.render("#check",{sitekey:data.siteKey,callback:send,"error-callback":function(){if(armed){fail(${JSON.stringify(CHECK_WORDS)},true);}return true;}});
};
window.addEventListener("error",function(event){if(event.target&&event.target.id==="turnstile"){fail(${JSON.stringify(PROVIDER_WORDS)},true);}},true);
// Restored from the back-forward cache, probably from the payment page: nothing starts by itself,
// and there is no "Return to the app", which the app answers with its own "Try again".
window.addEventListener("pageshow",function(event){if(event.persisted){fail(${JSON.stringify(UNCONFIRMED_WORDS)},true);back.hidden=true;}});
retry.addEventListener("click",function(){
if(retry.hidden){return;}
if(widget===null){window.location.reload();return;}
retry.hidden=true;back.hidden=true;
status.textContent="Taking you to our secure payment page";
armed=true;
window.turnstile.reset(widget);
});
})();`;

function shell(input: { title: string; nonce: string; main: string; after: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${input.title}</title>
<style nonce="${input.nonce}">${STYLE}</style>
</head>
<body>
<main>
${input.main}
</main>
${input.after}</body>
</html>
`;
}

const RETURN_LINK = `<a href="${APP_GIVE_FAILED}">Return to the app</a>`;

/**
 * A gift that can't be started: the words and the way back, with no script and no Turnstile.
 * `retry` is the page's own address, for a failure that another load can get past.
 */
export function giveMessagePage(input: { words: string; nonce: string; retry?: string }): string {
  const retry =
    input.retry === undefined ? "" : `<a href="${escapeHtml(input.retry)}">Try again</a>\n`;
  return shell({
    title: "Gift not started",
    nonce: input.nonce,
    main: `<h1>Gift not started</h1>
<p role="status">${escapeHtml(input.words)}</p>
${retry}${RETURN_LINK}`,
    after: "",
  });
}

const dollars = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });

const FREQUENCY_WORDS: Record<PageGift["frequency"], string> = {
  once: "one time",
  week: "every week",
  month: "every month",
  year: "every year",
};

/**
 * The page for a gift that passed the check. It throws for a site key or nonce outside the allowed
 * shape, so a bad setting can never put markup into the page.
 */
export function givePage(input: {
  parish: string;
  title: string;
  gift: PageGift;
  siteKey: string;
  nonce: string;
}): string {
  const { gift, nonce, siteKey } = input;
  if (!SITE_KEY.test(siteKey) || !NONCE.test(nonce)) {
    throw new Error("give page: bad site key or nonce");
  }
  const parish = escapeHtml(input.parish);
  const money = (cents: number) => dollars.format(cents / 100);
  const splits = gift.splits
    .map((split) => `<li>${escapeHtml(split.name)}: ${money(split.cents)}</li>`)
    .join("");
  // A JSON block, not a script: with `<` escaped nothing in a name can end it.
  const data = JSON.stringify({ siteKey, gift }).replace(/</g, "\\u003c");
  return shell({
    title: `Give to ${parish}`,
    nonce,
    main: `<h1>${parish}</h1>
<p class="campaign">${escapeHtml(input.title)}</p>
<p class="amount">${money(gift.amount_cents)} ${FREQUENCY_WORDS[gift.frequency]}</p>
${splits === "" ? "" : `<ul>${splits}</ul>\n`}<p id="status" role="status">Taking you to our secure payment page</p>
<noscript><style nonce="${nonce}">#status{display:none}</style><p>Please turn on JavaScript to give.</p>${RETURN_LINK}</noscript>
<div id="check"></div>
<button type="button" id="retry" hidden>Try again</button>
<a id="back" href="${APP_GIVE_FAILED}" hidden>Return to the app</a>`,
    after: `<script type="application/json" id="gift">${data}</script>
<script nonce="${nonce}">${SCRIPT}</script>
<script nonce="${nonce}" id="turnstile" src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit&amp;onload=onGiveCheck" async defer></script>
`,
  });
}
