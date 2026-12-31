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

const listed = (over: object = {}) => ({
  siteId: "site-1",
  name: "Synthetic website",
  assigned: false,
  tenantRef: null,
  siteRef: null,
  status: "active",
  address: null,
  createdAt: 1,
  live: true,
  publishedAt: 1,
  ...over,
});

describe("the websites that can be assigned", () => {
  it("reads every page, and leaves out the ones that aren't finished", async () => {
    const pages = [
      { items: [listed(), listed({ siteId: "site-2", status: "creating" })], nextCursor: "next" },
      {
        items: [
          listed({ siteId: "site-3", assigned: true, tenantRef: COMMUNITY, live: false }),
          listed({ siteId: "site-4", status: "suspended" }),
        ],
        nextCursor: null,
      },
    ];
    const urls: string[] = [];
    const sites = createWebsiteSites({
      ...OPTIONS,
      fetch: (input) => {
        urls.push(new Request(input).url);
        return Promise.resolve(Response.json(pages[urls.length - 1]));
      },
    });
    const one = { name: "Synthetic website", createdAt: new Date(1) };
    expect(await sites.list({ communityId: COMMUNITY })).toEqual({
      ok: true,
      value: [
        { ...one, siteId: "site-1", published: true, communityId: null },
        { ...one, siteId: "site-3", published: false, communityId: COMMUNITY },
      ],
    });
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("cursor=next");
  });

  it("gives no part of a list that fails or never ends", async () => {
    let calls = 0;
    const endless = createWebsiteSites({
      ...OPTIONS,
      fetch: () => {
        calls += 1;
        return Promise.resolve(Response.json({ items: [listed()], nextCursor: "more" }));
      },
    });
    expect(await endless.list({ communityId: COMMUNITY })).toEqual({
      ok: false,
      errorCode: "LIST_TOO_LONG",
    });
    expect(calls).toBe(40);
    expect(await problem(500, "internal_error").list({ communityId: COMMUNITY })).toMatchObject({
      ok: false,
    });
  });
});

describe("assigning and unassigning", () => {
  const LABELLED = { ...SITE, label: "st-anne" };

  it("names the community, its address and its own id as the reference", async () => {
    const { sites, sent } = against(200, site({ live: true, publishedAt: 5 }));
    expect(await sites.assign(LABELLED)).toEqual({
      ok: true,
      value: { state: "ready", address: "https://st-anne.example.test", publishedAt: new Date(5) },
    });
    expect(new URL(sent[0]?.url ?? "").pathname).toMatch(/\/sites\/site-1\/assign$/);
    expect(await sent[0]?.json()).toEqual({ siteRef: COMMUNITY, label: "st-anne" });
    expect([...(sent[0]?.headers.values() ?? [])]).toContain(COMMUNITY);
  });

  it("takes a website back, also when the community doesn't have it", async () => {
    const { sites, sent } = against(200, { siteId: "site-1", status: "unassigned" });
    expect(await sites.unassign(SITE)).toEqual({ ok: true, value: null });
    expect(new URL(sent[0]?.url ?? "").pathname).toMatch(/\/sites\/site-1\/unassign$/);
    expect(await problem(404, "site_not_found").unassign(SITE)).toEqual({ ok: true, value: null });
  });

  it.each([
    [409, "site_assigned", undefined, "site_gone"],
    [404, "site_not_found", undefined, "site_gone"],
    [409, "address_taken", undefined, "address_taken"],
    [422, "address_reserved", undefined, "address_not_allowed"],
    [422, "address_invalid", undefined, "address_not_allowed"],
    [409, "site_not_ready", "publishing", "busy"],
    [409, "site_not_ready", "building", "busy"],
    [409, "site_not_ready", "own_domain", "own_domain"],
    [409, "site_not_ready", "suspended", "suspended"],
    [409, "site_not_ready", "messages", "messages"],
    [409, "site_not_ready", "hidden_pages", "hidden_pages"],
  ])("reads %i %s %s as a refusal", async (status, code, reason, refusal) => {
    const body = { type: "about:blank", title: "T", detail: "D", status, code, reason };
    const answer = await against(status, body, "application/problem+json").sites.assign(LABELLED);
    expect(answer).toMatchObject({ ok: false, refusal });
  });

  it.each([
    [500, "internal_error", undefined],
    [401, "signature_invalid", undefined],
    [409, "site_not_ready", "no_workspace"],
    [409, "site_not_ready", undefined],
    [400, "constructor", undefined],
  ])("never takes %i %s %s for a refusal", async (status, code, reason) => {
    const body = { type: "about:blank", title: "T", detail: "D", status, code, reason };
    const { sites } = against(status, body, "application/problem+json");
    for (const answer of [await sites.assign(LABELLED), await sites.unassign(SITE)]) {
      expect(answer).toMatchObject({ ok: false });
      expect(answer).not.toHaveProperty("refusal");
    }
  });
});
