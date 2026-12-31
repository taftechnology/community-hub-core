import { describe, expect, it } from "vitest";

import { createWebsiteSites } from "./sites.js";
import { TEST_KEYS } from "./testing.js";

const COMMUNITY = "0190a000-0000-7000-8000-000000000001";
const SITE = { communityId: COMMUNITY, siteId: "site-1" };
const REF = "0190a000-0000-7000-8000-0000000000aa";

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
}

/** The calls against one prepared answer. */
function against(status: number, body: unknown, headers: Record<string, string> = {}) {
  const sent: Sent[] = [];
  const sites = createWebsiteSites({
    keys: TEST_KEYS,
    publicUrl: "https://api.example.test",
    templateId: "template-1",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const text = await request.text();
      sent.push({
        method: request.method,
        url: new URL(request.url),
        headers: request.headers,
        body: text === "" ? null : JSON.parse(text),
      });
      return new Response(body === null ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
    },
  });
  return { sites, sent };
}

const problem = (status: number, code: string, extra: object = {}) =>
  against(
    status,
    {
      type: `https://jellycube.dev/problems/${code}`,
      title: "Synthetic title",
      detail: "Synthetic detail",
      status,
      code,
      ...extra,
    },
    { "content-type": "application/problem+json" },
  );

const site = (over: object = {}) => ({
  siteId: "site-1",
  siteRef: REF,
  status: "active",
  address: "https://st-anne.example.test",
  createdAt: 1,
  live: false,
  publishedAt: null,
  ownDomain: null,
  ...over,
});

describe("createWebsiteSites", () => {
  it("creates a website for the community it was asked for, with one key for every retry", async () => {
    const { sites, sent } = against(202, {
      siteId: "site-1",
      status: "creating",
      address: "https://st-anne.example.test",
    });
    const input = { communityId: COMMUNITY, siteRef: REF, label: "st-anne" };
    const made = await sites.create(input);
    await sites.create(input);
    expect(made).toEqual({
      ok: true,
      value: { siteId: "site-1", address: "https://st-anne.example.test" },
    });
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request.method).toBe("POST");
      expect(request.body).toEqual({ siteRef: REF, label: "st-anne", templateId: "template-1" });
      expect(request.headers.get("idempotency-key")).toBe(REF);
      expect([...request.headers.values()]).toContain(COMMUNITY);
    }
  });

  it("checks an address", async () => {
    const free = against(200, { available: true });
    expect(await free.sites.checkAddress({ communityId: COMMUNITY, label: "st-anne" })).toEqual({
      ok: true,
      value: { available: true, suggestions: [] },
    });
    expect(free.sent[0]?.url.searchParams.get("label")).toBe("st-anne");

    const taken = against(200, {
      available: false,
      code: "address_taken",
      suggestions: ["st-anne-1", 7, "st-anne-2"],
    });
    expect(await taken.sites.checkAddress({ communityId: COMMUNITY, label: "st-anne" })).toEqual({
      ok: true,
      value: { available: false, reason: "taken", suggestions: ["st-anne-1", "st-anne-2"] },
    });

    const reserved = against(200, { available: false, code: "address_reserved" });
    expect(await reserved.sites.checkAddress({ communityId: COMMUNITY, label: "admin" })).toEqual({
      ok: true,
      value: { available: false, reason: "invalid", suggestions: [] },
    });
  });

  it.each([
    ["creating", "building"],
    ["active", "ready"],
    ["failed", "failed"],
    ["suspended", "suspended"],
  ])("reads a website that is %s as %s", async (status, state) => {
    expect(await against(200, site({ status })).sites.read(SITE)).toEqual({
      ok: true,
      value: { state, address: "https://st-anne.example.test", publishedAt: null },
    });
  });

  it("reads when a website was published", async () => {
    const at = Date.UTC(2026, 11, 31);
    const answer = await against(200, site({ live: true, publishedAt: at })).sites.read(SITE);
    expect(answer).toMatchObject({ ok: true, value: { publishedAt: new Date(at) } });
  });

  it("answers null for a website that is gone, and takes removing it again as done", async () => {
    const gone = { ok: true, value: null };
    expect(await against(200, site({ status: "deleted" })).sites.read(SITE)).toEqual(gone);
    const { sites } = problem(404, "site_not_found");
    expect(await sites.read(SITE)).toEqual(gone);
    expect(await sites.progress(SITE)).toEqual(gone);
    expect(await sites.remove(SITE)).toEqual(gone);
  });

  it("reads the words of the step being built", async () => {
    const stages = [
      { id: "prepare", label: "Preparing", state: "done", percent: 100 },
      { id: "convert", label: "Building the pages", state: "running", percent: 40 },
    ];
    const at = (stage: string | null) =>
      against(200, {
        siteId: "site-1",
        status: "creating",
        phase: "building",
        percent: 55,
        stage,
        stages,
        live: false,
      }).sites.progress(SITE);
    expect(await at("convert")).toEqual({
      ok: true,
      value: { state: "building", percent: 55, stage: "Building the pages" },
    });
    expect(await at(null)).toEqual({
      ok: true,
      value: { state: "building", percent: 55, stage: null },
    });
  });

  it.each([
    [409, "address_taken", "address_taken"],
    [422, "address_invalid", "address_invalid"],
    [422, "address_reserved", "address_invalid"],
    [403, "site_limit_reached", "limit_reached"],
    [429, "rate_limited", "pending"],
    [401, "signature_invalid", "unreachable"],
    [401, "timestamp_out_of_range", "unreachable"],
    [403, "host_suspended", "unreachable"],
    [500, "internal_error", "unreachable"],
    [503, "sdk_not_configured", "unreachable"],
    [400, "bad_request", "refused"],
    [403, "tenant_mismatch", "refused"],
    [409, "idempotency_conflict", "refused"],
    [404, "template_not_found", "refused"],
  ])("answers %i %s as %s, without Jellycube's words", async (status, code, refusal) => {
    const { sites } = problem(status, code, { suggestions: ["st-anne-1"] });
    const answer = await sites.create({ communityId: COMMUNITY, siteRef: REF, label: "st-anne" });
    expect(answer).toEqual({
      ok: false,
      refusal,
      suggestions: ["st-anne-1"],
      errorCode: code.toUpperCase(),
    });
  });

  it("answers unreachable when nothing answers, or something else does", async () => {
    const options = {
      keys: TEST_KEYS,
      publicUrl: "https://api.example.test",
      templateId: "template-1",
    };
    const down = createWebsiteSites({
      ...options,
      fetch: () => Promise.reject(new TypeError("synthetic")),
    });
    expect(await down.read(SITE)).toMatchObject({ ok: false, refusal: "unreachable" });
    const proxy = createWebsiteSites({
      ...options,
      fetch: () => Promise.resolve(new Response("<html>", { status: 403 })),
    });
    expect(await proxy.read(SITE)).toMatchObject({ ok: false, refusal: "unreachable" });
  });

  it("stops waiting for an answer that doesn't come", async () => {
    let signal: AbortSignal | null | undefined;
    const sites = createWebsiteSites({
      keys: TEST_KEYS,
      publicUrl: "https://api.example.test",
      templateId: "template-1",
      fetch: (_input, init) => {
        signal = init?.signal;
        return Promise.reject(new DOMException("synthetic", "TimeoutError"));
      },
    });
    expect(await sites.read(SITE)).toMatchObject({ ok: false, refusal: "unreachable" });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
