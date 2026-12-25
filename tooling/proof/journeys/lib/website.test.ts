import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { stagingTarget } from "../../src/target.js";
import { fakeContext } from "./fake-context.js";
import { openWebsite, websiteOrigin } from "./website.js";

const ZONE = "staging.example.test";
const SITE = `https://parish-website.${ZONE}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

type Handler = (route: unknown) => Promise<void> | void;

/** A page that keeps the route handler, and runs `evaluate` here with a stubbed `fetch`. */
function sitePage() {
  const log: string[] = [];
  let url = "about:blank";
  let matches: (url: URL) => boolean = () => false;
  let handler: Handler = () => undefined;
  const page = {
    route: async (match: (url: URL) => boolean, handle: Handler) => {
      matches = match;
      handler = handle;
      log.push("route");
    },
    goto: async (to: string) => {
      url = to;
      log.push(`goto ${to}`);
    },
    url: () => url,
    evaluate: async (run: (arg: unknown) => unknown, arg: unknown) => run(arg),
  };
  /** Gives the handler a request, and says what it did with it. */
  async function request(to: string, method = "GET") {
    const done: { fulfilled?: { body?: string; status?: number }; aborted?: boolean } = {};
    await handler({
      request: () => ({ url: () => to, method: () => method }),
      fulfill: async (answer: { body?: string; status?: number }) => {
        done.fulfilled = answer;
      },
      abort: async () => {
        done.aborted = true;
      },
    });
    return done;
  }
  return {
    page: page as unknown as Page,
    log,
    request,
    matches: (to: string) => matches(new URL(to)),
  };
}

describe("the parish website page", () => {
  it("routes the whole name before it opens it, and answers its page itself", async () => {
    const fake = sitePage();
    const ctx = fakeContext();
    expect(websiteOrigin(ctx)).toBe(SITE);
    await openWebsite(fake.page, ctx);
    expect(fake.log).toEqual(["route", `goto ${SITE}/`]);
    expect(fake.matches(`${SITE}/anything`)).toBe(true);
    expect(fake.matches(`http://parish-website.${ZONE}:8080/x`)).toBe(true);
    expect(fake.matches(`https://au.api.${ZONE}/x`)).toBe(false);
    const answer = await fake.request(`${SITE}/`);
    expect(answer.fulfilled?.status).toBe(200);
    // No favicon request, which the harness would not answer.
    expect(answer.fulfilled?.body).toContain('rel="icon" href="data:,"');
    expect(ctx.checks).toEqual({ screens: 0 });
  });

  it("fails the run on a request to that name it does not answer, and never lets it out", async () => {
    const fake = sitePage();
    const ctx = fakeContext();
    const site = await openWebsite(fake.page, ctx);
    const answer = await fake.request(`${SITE}/style.css`);
    expect(answer).toEqual({ aborted: true });
    expect(ctx.checks["website-unanswered"]).toBe(1);
    await expect(site.post(`https://au.api.${ZONE}/x`, {})).rejects.toThrow("did not answer");
  });

  it.each([
    "https://parish-website.other.example.test",
    "https://parish-website.staging.example.test.elsewhere.test",
    "https://parish.example.test",
    "http://parish-website.staging.example.test",
  ])("cannot be used at %s, which is not in the run's zone", async (origin) => {
    const fake = sitePage();
    await expect(openWebsite(fake.page, fakeContext(), origin)).rejects.toThrow(
      "outside the run's zone",
    );
    expect(fake.log).toEqual([]);
  });

  it("has a second name for a website the parish has not saved", async () => {
    const fake = sitePage();
    const ctx = fakeContext();
    const other = websiteOrigin(ctx, "unsaved-website");
    expect(other).toBe(`https://unsaved-website.${ZONE}`);
    await openWebsite(fake.page, ctx, other);
    expect(fake.log).toEqual(["route", `goto ${other}/`]);
  });

  it("posts from the page to the API, and reports what the browser got", async () => {
    const fake = sitePage();
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    });
    const site = await openWebsite(fake.page, fakeContext());
    const url = `${stagingTarget.apiOrigin(ZONE)}/v1/public/forms`;
    await expect(site.post(url, { a: 1 })).resolves.toEqual({
      blocked: false,
      status: 201,
      body: { ok: true },
    });
    expect(calls[0]?.[0]).toBe(url);
    expect(calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
      redirect: "error",
    });
  });

  it("reports a request the browser's access rules stopped", async () => {
    const fake = sitePage();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    const site = await openWebsite(fake.page, fakeContext());
    await expect(site.post(`${stagingTarget.apiOrigin(ZONE)}/x`, {})).resolves.toEqual({
      blocked: true,
    });
  });

  it.each(["https://elsewhere.test/x", `http://au.api.${ZONE}/x`, "/x"])(
    "refuses a post to %s before it is sent",
    async (url) => {
      const fake = sitePage();
      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      const site = await openWebsite(fake.page, fakeContext());
      await expect(site.post(url, {})).rejects.toThrow("outside the run's zone");
      expect(fetched).not.toHaveBeenCalled();
    },
  );

  it("refuses to post once the page has moved off the website", async () => {
    const fake = sitePage();
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const site = await openWebsite(fake.page, fakeContext());
    await fake.page.goto("https://elsewhere.test/");
    await expect(site.post(`${stagingTarget.apiOrigin(ZONE)}/x`, {})).rejects.toThrow("not on");
    expect(fetched).not.toHaveBeenCalled();
  });
});
