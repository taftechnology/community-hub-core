// The unsubscribe pages (spec 2026-12-23-broadcast-messages, "Unsubscribe"). Fixed words and the
// community's escaped name: no script, and nothing about whose link it is.

import { randomBytes } from "node:crypto";

import { escapeHtml } from "./html.js";

export type UnsubscribePage =
  | { readonly kind: "live" | "done"; readonly community: string }
  | { readonly kind: "expired" | "failed" };

const STYLE = `:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#1a1a1a;text-align:center;overflow-wrap:anywhere}
main{width:100%;max-width:400px}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 16px}
p{margin:0 0 8px}
button{width:100%;min-height:48px;margin-top:16px;padding:8px 16px;border:0;border-radius:8px;background:#1d4ed8;color:#fff;font:600 1rem/1.5 system-ui,sans-serif;cursor:pointer}
button:focus-visible{outline:3px solid #1a1a1a;outline-offset:3px}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}button{background:#93c5fd;color:#111}button:focus-visible{outline-color:#f2f2f2}}`;

const KEPT = "Sign-in codes and receipts will still arrive.";
// No action: the form posts to the page's own address, so the token is never written into it.
const FORM = `<form method="post">\n<button type="submit">Unsubscribe</button>\n</form>\n`;

function words(page: UnsubscribePage): { heading: string; lines: string[]; form?: true } {
  switch (page.kind) {
    case "live":
      return {
        heading: "Unsubscribe from emails",
        lines: [`Stop getting group emails from ${page.community}?`, KEPT],
        form: true,
      };
    case "done":
      return {
        heading: "You're unsubscribed",
        lines: [`${page.community} won't send you any more group emails.`, KEPT],
      };
    case "expired":
      return {
        heading: "This link has expired",
        lines: ["To unsubscribe, use the link in a newer email."],
      };
    case "failed":
      return {
        heading: "Something went wrong",
        lines: ["We couldn't confirm that you're unsubscribed. Please try again."],
      };
  }
}

const STATUS = { live: 200, done: 200, expired: 404, failed: 500 } as const;

export function unsubscribeResponse(page: UnsubscribePage): Response {
  const { heading, lines, form } = words(page);
  return publicPage({ heading, lines, status: STATUS[page.kind], ...(form ? { form: FORM } : {}) });
}

/**
 * The page a link in an email opens, with its headers and content policy. `form` is fixed markup
 * of the caller's own; the heading and the lines are escaped here.
 */
export function publicPage(page: {
  readonly heading: string;
  readonly lines: readonly string[];
  readonly status: number;
  readonly form?: string;
}): Response {
  const nonce = randomBytes(16).toString("base64");
  const title = escapeHtml(page.heading);
  const paragraphs = page.lines.map((line) => `<p>${escapeHtml(line)}</p>\n`).join("");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<h1>${title}</h1>
${paragraphs}${page.form ?? ""}</main>
</body>
</html>
`;
  return new Response(html, {
    status: page.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
      "content-security-policy": [
        "default-src 'none'",
        `style-src 'nonce-${nonce}'`,
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
    },
  });
}
