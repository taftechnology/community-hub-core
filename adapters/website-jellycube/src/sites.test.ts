import { describe, expect, it } from "vitest";

import { createWebsiteSites } from "./sites.js";
import { TEST_KEYS } from "./testing.js";

const COMMUNITY = "0190a000-0000-7000-8000-000000000001";
const SITE = { communityId: COMMUNITY, siteId: "site-1" };
const OPTIONS = { keys: TEST_KEYS, publicUrl: "https://api.example.test" };

/** The calls against one prepared answer. */
function against(status: number, body: unknown, type = "application/json") {
  const sent: Request[] = [];
  const sites = createWebsiteSites({
    ...OPTIONS,
    fetch: (input, init) => {
      sent.push(new Request(input, init));
      return Promise.resolve(
        new Response(JSON.stringify(body), { status, headers: { "content-type": type } }),
      );
    },
  });
  return { sites, sent };
}

const problem = (status: number, code: string) =>
  against(
    status,
    {
      type: `https://jellycube.dev/problems/${code}`,
      title: "Synthetic title",
      detail: "Synthetic detail",
      status,
      code,
    },
    "application/problem+json",
  ).sites;

const site = (over: object = {}) => ({
  siteId: "site-1",
  siteRef: "0190a000-0000-7000-8000-0000000000aa",
  status: "active",
  address: "https://st-anne.example.test",
  createdAt: 1,
  live: false,
  publishedAt: null,
  ownDomain: null,
  ...over,
});

describe("createWebsiteSites", () => {
  it.each([
    ["active", "ready"],
    ["suspended", "suspended"],
  ])("reads a website that is %s as %s, for the community asked for", async (status, state) => {
    const { sites, sent } = against(200, site({ status }));
    expect(await sites.read(SITE)).toEqual({
      ok: true,
      value: { state, address: "https://st-anne.example.test", publishedAt: null },
    });
    expect(sent.map((request) => request.method)).toEqual(["GET"]);
    expect([...(sent[0]?.headers.values() ?? [])]).toContain(COMMUNITY);
  });

  it("reads when a website was published", async () => {
    const at = Date.UTC(2026, 11, 31);
    const answer = await against(200, site({ live: true, publishedAt: at })).sites.read(SITE);
    expect(answer).toMatchObject({ ok: true, value: { publishedAt: new Date(at) } });
  });

  it("answers null for a website that is gone", async () => {
    const gone = { ok: true, value: null };
    expect(await against(200, site({ status: "deleted" })).sites.read(SITE)).toEqual(gone);
    expect(await problem(404, "site_not_found").read(SITE)).toEqual(gone);
  });

  it.each(["creating", "failed"])("knows nothing about one that is %s", async (status) => {
    expect(await against(200, site({ status })).sites.read(SITE)).toEqual({
      ok: false,
      errorCode: "SITE_NOT_BUILT",
    });
  });

  it.each([
    [429, "rate_limited"],
    [401, "signature_invalid"],
    [403, "host_suspended"],
    [403, "tenant_mismatch"],
    [404, "route_not_found"],
    [500, "internal_error"],
  ])("answers %i %s with the code only, never as gone", async (status, code) => {
    expect(await problem(status, code).read(SITE)).toEqual({
      ok: false,
      errorCode: code.toUpperCase(),
    });
  });

  it("answers when nothing answers, or something else does", async () => {
    const down = createWebsiteSites({
      ...OPTIONS,
      fetch: () => Promise.reject(new TypeError("synthetic")),
    });
    expect(await down.read(SITE)).toMatchObject({ ok: false });
    const proxy = createWebsiteSites({
      ...OPTIONS,
      fetch: () => Promise.resolve(new Response("<html>", { status: 403 })),
    });
    expect(await proxy.read(SITE)).toMatchObject({ ok: false });
  });

  it("stops waiting for an answer that doesn't come", async () => {
    let signal: AbortSignal | null | undefined;
    const sites = createWebsiteSites({
      ...OPTIONS,
      fetch: (_input, init) => {
        signal = init?.signal;
        return Promise.reject(new DOMException("synthetic", "TimeoutError"));
      },
    });
    expect(await sites.read(SITE)).toMatchObject({ ok: false });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
