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

describe("the upload from the parish website", () => {
  const api = stagingTarget.apiOrigin(ZONE);
  const UPLOADS = `${api}/v1/public/forms/uploads`;
  const BUCKET = "https://bucket.example.invalid/";
  const file = { name: "a.pdf", type: "application/pdf", bytes: new TextEncoder().encode("%PDF") };
  const target = { url: BUCKET, fields: { key: "k" } };

  /** The API hands out `BUCKET`; the bucket answers 204. */
  function stubFetch(status = 200) {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      if (url === BUCKET) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ upload: "u", post: target }), { status });
    });
    return calls;
  }

  it("sends the file as multipart to the handed-out address, the file last", async () => {
    const calls = stubFetch();
    const site = await openWebsite(sitePage().page, fakeContext());
    await site.post(UPLOADS, {});
    await expect(site.upload(target, file)).resolves.toMatchObject({ blocked: false, status: 204 });
    const [url, init] = calls[1] ?? ["", {}];
    expect(url).toBe(BUCKET);
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(["key", "file"]);
    expect((form.get("file") as File).name).toBe("a.pdf");
    expect(await (form.get("file") as File).text()).toBe("%PDF");
  });

  it("allows the handed-out address once", async () => {
    stubFetch();
    const site = await openWebsite(sitePage().page, fakeContext());
    await site.post(UPLOADS, {});
    await site.upload(target, file);
    await expect(site.upload(target, file)).rejects.toThrow("outside the run's zone");
  });

  it.each(["https://bucket.example.invalid/x", "https://other.example.invalid/"])(
    "refuses %s, which is not exactly the address handed out",
    async (url) => {
      const calls = stubFetch();
      const site = await openWebsite(sitePage().page, fakeContext());
      await site.post(UPLOADS, {});
      await expect(site.upload({ ...target, url }, file)).rejects.toThrow("outside the run's zone");
      expect(calls).toHaveLength(1);
    },
  );

  it("refuses an address handed out by anything but a successful upload answer", async () => {
    stubFetch(403);
    const site = await openWebsite(sitePage().page, fakeContext());
    await site.post(UPLOADS, {});
    await expect(site.upload(target, file)).rejects.toThrow("outside the run's zone");
    stubFetch(200);
    await site.post(`${api}/v1/public/forms/submissions`, {});
    await expect(site.upload(target, file)).rejects.toThrow("outside the run's zone");
  });

  it("forgets the address when the page posts something else first", async () => {
    stubFetch();
    const site = await openWebsite(sitePage().page, fakeContext());
    await site.post(UPLOADS, {});
    await site.post(`${api}/v1/public/forms/submissions`, {});
    await expect(site.upload(target, file)).rejects.toThrow("outside the run's zone");
  });

  it("lets a rehearsal's page reach loopback, and staging's page asks for nothing", async () => {
    const granted: unknown[] = [];
    const fake = sitePage();
    const context = { grantPermissions: async (...args: unknown[]) => void granted.push(args) };
    const page = Object.assign(fake.page, { context: () => context });
    await openWebsite(page, fakeContext());
    expect(granted).toEqual([]);
    const local = fakeContext({ target: { ...stagingTarget, name: "local" } });
    await openWebsite(page, local);
    expect(granted).toEqual([[["local-network-access"], { origin: SITE }]]);
  });
});

describe("reading from the parish website page", () => {
  it("gets from the page with no body and no sign-in, and reports what the browser got", async () => {
    const fake = sitePage();
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ products: [] }), { status: 200 });
    });
    const site = await openWebsite(fake.page, fakeContext());
    const url = `${stagingTarget.apiOrigin(ZONE)}/v1/public/shop/products?community=c`;
    await expect(site.get(url)).resolves.toEqual({
      blocked: false,
      status: 200,
      body: { products: [] },
    });
    expect(calls[0]?.[0]).toBe(url);
    expect(calls[0]?.[1]).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
    expect(calls[0]?.[1]?.body).toBeUndefined();
  });

  it("does not read from outside the run", async () => {
    const fake = sitePage();
    const site = await openWebsite(fake.page, fakeContext());
    await expect(site.get("https://elsewhere.example.test/x")).rejects.toThrow(
      "outside the run's zone",
    );
  });
});
