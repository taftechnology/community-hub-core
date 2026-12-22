// The check page the app opens in a web view before a guest RSVP (spec 2026-12-22-mobile-guest-rsvp,
// "The check page"). It shows Cloudflare's Turnstile widget and hands the token to the app with
// `window.ReactNativeWebView.postMessage`, and nothing else. It is built from fixed text, the
// service's site key and a fresh nonce. No value from the request, the community or an event is in it.

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** The site key as the service setting allows it. A key outside this is never put in a page. */
const SITE_KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** At least 128 random bits as base64: the nonce is `'nonce-<n>'` in the policy and on three tags. */
const NONCE = /^[A-Za-z0-9+/]{22,}={0,2}$/;

/**
 * The page's Content Security Policy, Cloudflare's recommended nonce form. The widget runs in
 * Cloudflare's own frame under Cloudflare's own policy.
 */
export function guestCheckPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'strict-dynamic' ${TURNSTILE_ORIGIN}`,
    `frame-src ${TURNSTILE_ORIGIN}`,
    `connect-src ${TURNSTILE_ORIGIN}`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** The headers every answer of the page carries. */
export function guestCheckHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": guestCheckPolicy(nonce),
  };
}

/**
 * The page. It throws for a site key or nonce outside the allowed shape, so a bad setting can never
 * put markup into the page: the route answers 503 for that, as for an unset key.
 */
export function guestCheckPage(siteKey: string, nonce: string): string {
  if (!SITE_KEY.test(siteKey) || !NONCE.test(nonce)) {
    throw new Error("guest check page: bad site key or nonce");
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Check</title>
<style nonce="${nonce}">html,body{margin:0;padding:0;background:transparent}body{display:flex;justify-content:center;align-items:center;min-height:100vh}</style>
<script nonce="${nonce}">
function send(message){if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(JSON.stringify(message));}}
function onTurnstileLoad(){
turnstile.render("#check",{
sitekey:"${siteKey}",
callback:function(token){send({type:"turnstile",token:token});},
"error-callback":function(){send({type:"turnstile_error"});},
"expired-callback":function(){send({type:"turnstile_expired"});}
});
}
</script>
<script nonce="${nonce}" src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit&amp;onload=onTurnstileLoad" async defer></script>
</head>
<body>
<div id="check"></div>
</body>
</html>
`;
}
