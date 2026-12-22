import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { createFormsRateLimiter } from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { CLOCK, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { compatGuestRsvpRoutes, type GuestRsvpDeps } from "./guest-rsvp-routes.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE, UNAVAILABLE_MESSAGE } from "./router.js";

// The guest RSVP chunk (spec 2026-12-22-mobile-guest-rsvp): the check page and the guest RSVP
// through the real routes, over a real database. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

const SITE_KEY = "1x00000000000000000000AA";
const TURNSTILE = "https://challenges.cloudflare.com";

/** The policy the spec fixes, written out here on its own so a change to the code cannot move it. */
const csp = (n: string) =>
  `default-src 'none'; script-src 'nonce-${n}' 'strict-dynamic' ${TURNSTILE}; frame-src ${TURNSTILE}; connect-src ${TURNSTILE}; style-src 'nonce-${n}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;

const nonceOf = (headers: Headers): string => {
  const found = /'nonce-([^']+)'/.exec(headers.get("content-security-policy") ?? "");
  return found?.[1] ?? "";
};

describe("guest RSVP: the check page", { timeout: 180_000 }, () => {
  const state = { siteKey: SITE_KEY as string | undefined };
  const notes: string[] = [];

  beforeAll(async () => {
    await h.start();
    const now = () => new Date(CLOCK.getTime());
    const home: MobileHomePublicDeps = {
      checkout: h.checkout as MobileHomePublicDeps["checkout"],
      now,
      apiHostname: "au.api.example.test",
      log: (message, fields) => {
        h.logs.push({ message, fields });
      },
      config: { limiterKey: new Uint8Array(32).fill(9) },
      publicBaseUrl: "https://files.example.test",
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now,
        }),
      note: (note) => {
        notes.push(String(note));
      },
    };
    const deps: GuestRsvpDeps = {
      home,
      get siteKey() {
        return state.siteKey;
      },
    };
    h.setRoutes(compatGuestRsvpRoutes(h.compatDeps, deps));
  });
  afterAll(async () => {
    await h.stop();
  });

  const page = (w: { host: string }, path = "/api/mobile-app/guest-check", headers = {}) =>
    h.call(w, "GET", path, { headers });

  it("serves a small HTML page at both paths with the fixed headers and the spec's policy", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-page");
    for (const path of ["/api/mobile-app/guest-check", "/api/v1/mobile-app/guest-check"]) {
      const answer = await page(w, path);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
      const nonce = nonceOf(answer.headers);
      expect(nonce.length).toBeGreaterThan(0);
      expect(answer.headers.get("content-security-policy")).toBe(csp(nonce));
      expect(answer.text.startsWith("<!DOCTYPE html>")).toBe(true);
    }
  });

  it("pin: CSP header is exact (and keeps frame-ancestors 'none')", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-csp");
    const answer = await page(w);
    const policy = answer.headers.get("content-security-policy") ?? "";
    expect(policy).toBe(csp(nonceOf(answer.headers)));
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toMatch(/unsafe-/);
  });

  it("holds the site key, the Turnstile script and the three messages to the app, and nothing else", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-body");
    const { text } = await page(w);
    expect(text).toContain(`sitekey:"${SITE_KEY}"`);
    expect(text).toContain(`src="${TURNSTILE}/turnstile/v0/api.js?`);
    expect(text).toContain("window.ReactNativeWebView.postMessage(JSON.stringify(message))");
    expect(text).toContain('{type:"turnstile",token:token}');
    expect(text).toContain('{type:"turnstile_error"}');
    expect(text).toContain('{type:"turnstile_expired"}');
    // One external script (Cloudflare's), one inline script and one style block.
    expect([...text.matchAll(/<script\b/g)]).toHaveLength(2);
    expect([...text.matchAll(/<style\b/g)]).toHaveLength(1);
    expect(text).not.toMatch(/\son[a-z]+=/i);
    expect(text).not.toMatch(/<form|<img|<iframe|<a\s/i);
  });

  it("uses a fresh nonce of at least 128 bits on each request, on the script tag, the inline script and the style block only", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-nonce");
    const first = await page(w);
    const second = await page(w);
    const nonces = [nonceOf(first.headers), nonceOf(second.headers)];
    expect(nonces[0]).not.toBe(nonces[1]);
    for (const [index, answer] of [first, second].entries()) {
      const nonce = nonces[index] ?? "";
      expect(Buffer.from(nonce, "base64").length).toBeGreaterThanOrEqual(16);
      expect([
        ...answer.text.matchAll(new RegExp(nonce.replace(/[+/]/g, "\\$&"), "g")),
      ]).toHaveLength(3);
      expect(answer.text).toContain(`<style nonce="${nonce}">`);
      expect(answer.text).toContain(`<script nonce="${nonce}">`);
      expect(answer.text).toContain(`<script nonce="${nonce}" src="${TURNSTILE}/`);
    }
  });

  it("is the same page for every request, apart from the nonce", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-same");
    const other = await h.world("gc-same-other");
    const unify = (answer: { text: string; headers: Headers }) =>
      answer.text.replaceAll(nonceOf(answer.headers), "NONCE");
    const a = await page(w);
    const b = await page(other, "/api/v1/mobile-app/guest-check", {
      "user-agent": "canary-agent",
      "accept-language": "xx",
    });
    expect(unify(a)).toBe(unify(b));
  });

  it("never puts a query string, a cookie or any header value in the page", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-canary");
    const answer = await h.call(
      w,
      "GET",
      "/api/mobile-app/guest-check?canaryquery=zq1x&event=zq2x&email=zq3x%40example.org",
      {
        headers: {
          cookie: "session=zq4x",
          authorization: "Bearer zq5x",
          origin: "https://zq6x.example.org",
          referer: "https://zq7x.example.org/path",
          "x-canary": "zq8x",
        },
      },
    );
    expect(answer.status).toBe(200);
    const everything = answer.text + JSON.stringify([...answer.headers.entries()]);
    for (const canary of ["zq1x", "zq2x", "zq3x", "zq4x", "zq5x", "zq6x", "zq7x", "zq8x"]) {
      expect(everything, canary).not.toContain(canary);
    }
    // Nor the community's name, id or host.
    for (const own of [w.slug, w.communityId, w.orgId, w.host]) {
      expect(everything, own).not.toContain(own);
    }
  });

  it("checks the community's listing through the app's read limit: the 121st load in a minute is 429", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-limit");
    for (let i = 0; i < 120; i += 1) {
      expect((await page(w)).status).toBe(200);
    }
    const over = await page(w);
    expect(over.status).toBe(429);
    expect(over.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    expect(over.headers.get("cache-control")).toBe("no-store");
    // Another community, from the same address, has its own count.
    const other = await h.world("gc-limit-other");
    expect((await page(other)).status).toBe(200);
  });

  it("answers the not-available 404 for an unknown host, a suspended community and one without mobile.listing", async () => {
    state.siteKey = SITE_KEY;
    const unknown = await page({ host: `nosuch-${h.sfx}.${ZONE}` });
    const noListing = await page(await h.world("gc-nolisting", false));
    const suspended = await h.world("gc-susp");
    const suspension = await suspendCommunity(h.platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(suspension.ok).toBe(true);
    const gone = await page(suspended);
    for (const answer of [unknown, noListing, gone]) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
      expect(answer.text).toBe(unknown.text);
      expect(answer.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("answers the legacy 503 when no site key is set, and serves nothing", async () => {
    const w = await h.world("gc-nokey");
    state.siteKey = undefined;
    const answer = await page(w);
    state.siteKey = SITE_KEY;
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.text).not.toContain("<");
  });

  it("answers the legacy 503 for a site key outside the allowed shape, never putting it in a page", async () => {
    const w = await h.world("gc-badkey");
    state.siteKey = 'x"</script><script>alert(1)</script>';
    const answer = await page(w);
    state.siteKey = SITE_KEY;
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("alert");
  });

  it("answers the legacy 503 without a client address", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-noaddr");
    const answer = await page(w, "/api/mobile-app/guest-check", {
      "x-community-hub-client-ip": "",
    });
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
  });

  it("logs the pattern, the status and the request id only", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-log");
    h.logs.length = 0;
    await h.call(w, "GET", "/api/mobile-app/guest-check?canaryquery=zq9x");
    const lines = h.logs.filter((l) => l.message === "request");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toEqual({
      path: "/api/mobile-app/guest-check",
      status: 200,
      requestId: expect.any(String),
    });
    expect(JSON.stringify(h.logs)).not.toContain("zq9x");
    expect(JSON.stringify(h.logs)).not.toContain(w.slug);
  });
});
