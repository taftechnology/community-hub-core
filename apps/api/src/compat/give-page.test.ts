import { describe, expect, it } from "vitest";

import { giveHeaders, giveMessagePage, givePage } from "./give-page.js";

const NONCE = "c3ludGhldGljLW5vbmNlMDE=";
const EVIL = `<script>alert(1)</script> "quoted" 'single' </script>`;
const ESCAPED =
  "&lt;script&gt;alert(1)&lt;/script&gt; &quot;quoted&quot; &#39;single&#39; &lt;/script&gt;";

const input = {
  parish: EVIL,
  title: EVIL,
  siteKey: "synthetic-site-key",
  nonce: NONCE,
  gift: {
    campaign: "22222222-2222-4222-8222-222222222222",
    amount_cents: 2500,
    frequency: "month" as const,
    splits: [{ name: EVIL, cents: 2500 }],
    anonymous: false,
  },
};

const dataOf = (html: string) =>
  /<script type="application\/json" id="gift">(.*?)<\/script>/s.exec(html)?.[1] ?? "";

describe("the give page", () => {
  it("has exactly the policy and headers of the spec", () => {
    expect(giveHeaders(NONCE)).toEqual({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${NONCE}' 'strict-dynamic' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; style-src 'nonce-${NONCE}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    });
  });

  it("keeps names holding markup as text, and the gift's JSON free of '<'", () => {
    const html = givePage(input);

    expect(html).toContain(`<h1>${ESCAPED}</h1>`);
    expect(html).toContain(`<p class="campaign">${ESCAPED}</p>`);
    expect(html).toContain(`<li>${ESCAPED}: $25.00</li>`);
    expect(html).not.toContain("<script>alert");
    expect(dataOf(html)).not.toContain("<");
    expect(JSON.parse(dataOf(html))).toEqual({ siteKey: input.siteKey, gift: input.gift });
    expect(html).toContain("$25.00 every month");
    expect(html).toContain("Taking you to our secure payment page");
    expect(html).toContain("<noscript>");
    expect(html).toContain('role="status"');
    expect(html).toContain('<html lang="en">');
  });

  it("shows a message page with the return link and no script at all", () => {
    const html = giveMessagePage({ words: EVIL, nonce: NONCE });

    expect(html).toContain(ESCAPED);
    expect(html).toContain('href="parishhub://give?status=failed"');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("Try again</button>");
  });

  it.each([
    ["a site key", { siteKey: 'x"></script>' }],
    ["a nonce", { nonce: "short" }],
  ])("refuses to build with %s outside its shape", (_what, over) => {
    expect(() => givePage({ ...input, ...over })).toThrow();
  });
});
