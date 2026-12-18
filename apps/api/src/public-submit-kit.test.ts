import { describe, expect, it } from "vitest";

import { BillingReadOnly } from "@community-hub/billing";

import type { Checkout } from "./checkout.js";
import {
  CLIENT_IP_HEADER,
  TARGET_STEPS,
  bare,
  checkConfig,
  entitledIn,
  isJsonRequest,
  limiterHash,
  notFound,
  onApiHostname,
  publicCors,
  rateLimited,
  readJsonBody,
  readOrigin,
  resolvePublicTarget,
  turnstileRefusal,
  unavailable,
  type TargetPorts,
  type TargetStep,
} from "./public-submit-kit.js";

const COMMUNITY = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const NIL = "00000000-0000-0000-0000-000000000000";
const NOW = new Date("2026-12-15T09:00:00Z");
const KEY = new Uint8Array(32).fill(9);

function request(headers: Record<string, string> = {}, init: RequestInit = {}): Request {
  return new Request("https://api.test/v1/public/forms/submissions", {
    method: "POST",
    headers,
    ...init,
  });
}

async function bytesOf(response: Response): Promise<{
  status: number;
  body: string;
  headers: Array<[string, string]>;
}> {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers.entries()].sort(),
  };
}

describe("uniform answers", () => {
  it("answers 404, 503 and 429 with fixed bodies and header sets", async () => {
    expect(await bytesOf(notFound())).toEqual({
      status: 404,
      body: "",
      headers: [["cache-control", "no-store"]],
    });
    expect(await bytesOf(bare(404))).toEqual(await bytesOf(notFound()));
    expect(await bytesOf(unavailable())).toEqual({
      status: 503,
      body: '{"error":"unavailable"}',
      headers: [
        ["cache-control", "no-store"],
        ["content-type", "application/json"],
      ],
    });
    expect(await bytesOf(rateLimited())).toEqual({
      status: 429,
      body: '{"error":"rate_limited"}',
      headers: [
        ["cache-control", "no-store"],
        ["content-type", "application/json"],
        ["retry-after", "60"],
      ],
    });
  });

  it("maps Turnstile's three results", async () => {
    expect(turnstileRefusal("passed")).toBeNull();
    const failed = turnstileRefusal("failed");
    expect(failed?.status).toBe(403);
    expect(await failed?.text()).toBe('{"error":"turnstile_failed"}');
    expect(await bytesOf(turnstileRefusal("unavailable") as Response)).toEqual(
      await bytesOf(unavailable()),
    );
  });
});

describe("request steps", () => {
  it("checks the API hostname and the JSON media type", () => {
    expect(onApiHostname(request({ "x-community-hub-hostname": "API.test" }), "api.test")).toBe(
      true,
    );
    expect(onApiHostname(request({ "x-community-hub-hostname": "auth.test" }), "api.test")).toBe(
      false,
    );
    expect(onApiHostname(request(), "api.test")).toBe(false);
    expect(isJsonRequest(request({ "content-type": "application/json; charset=utf-8" }))).toBe(
      true,
    );
    expect(isJsonRequest(request({ "content-type": "text/plain" }))).toBe(false);
    expect(isJsonRequest(request())).toBe(false);
  });

  it("reads a JSON body or reports a failure without the text", async () => {
    expect(await readJsonBody(request({}, { body: '{"a":1}' }))).toEqual({
      ok: true,
      value: { a: 1 },
    });
    expect(await readJsonBody(request({}, { body: "{nope" }))).toEqual({ ok: false });
  });

  it("reads an Origin: absent, malformed or present", () => {
    expect(readOrigin(request())).toEqual({ kind: "absent" });
    expect(readOrigin(request({ origin: "https://parish.example.org" }))).toEqual({
      kind: "present",
      origin: "https://parish.example.org",
    });
    for (const value of [
      "null",
      "not a url",
      "ftp://parish.example.org",
      "https://parish.example.org/path",
      "https://user@parish.example.org",
      "https://parish.example.org/",
    ]) {
      expect(readOrigin(request({ origin: value })), value).toEqual({ kind: "malformed" });
    }
  });

  it("adds the allow-origin header only for an allowed origin, and never credentials", () => {
    expect(publicCors(undefined)).toEqual({});
    expect(publicCors("https://parish.example.org")).toEqual({
      "access-control-allow-origin": "https://parish.example.org",
      vary: "origin",
    });
    expect(Object.keys(publicCors("https://parish.example.org"))).not.toContain(
      "access-control-allow-credentials",
    );
  });
});

describe("checkConfig", () => {
  const good = { turnstileSecret: "secret-text", limiterKey: KEY };
  const withAddress = request({ [CLIENT_IP_HEADER]: "203.0.113.7" });

  it("returns the key and the address when everything is present", () => {
    const result = checkConfig(good, withAddress);
    expect(result.ok && result.address).toBe("203.0.113.7");
    expect(result.ok && result.key).toBe(KEY);
  });

  it("pin 30: no Turnstile secret, no key or a key under 32 bytes is a 503 and nothing else", async () => {
    for (const config of [
      { turnstileSecret: undefined, limiterKey: KEY },
      { turnstileSecret: "", limiterKey: KEY },
      { turnstileSecret: "secret-text", limiterKey: undefined },
      { turnstileSecret: "secret-text", limiterKey: new Uint8Array(31).fill(9) },
      { turnstileSecret: "secret-text", limiterKey: new Uint8Array(0) },
    ]) {
      const result = checkConfig(config, withAddress);
      expect(result.ok).toBe(false);
      expect(result.ok ? undefined : await bytesOf(result.response)).toEqual(
        await bytesOf(unavailable()),
      );
    }
  });

  it("pin 30: a request without the gateway's address header is a 503, not a shared bucket", async () => {
    for (const headers of [
      {},
      { [CLIENT_IP_HEADER]: "" },
      { [CLIENT_IP_HEADER]: "x".repeat(65) },
    ]) {
      const result = checkConfig(good, request(headers));
      expect(result.ok).toBe(false);
      expect(result.ok ? undefined : result.response.status).toBe(503);
    }
  });
});

describe("limiterHash", () => {
  it("is 32 bytes, keyed, and scoped to the community", () => {
    const hash = limiterHash(KEY, COMMUNITY, "203.0.113.7");
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash).equals(Buffer.from(limiterHash(KEY, COMMUNITY, "203.0.113.7")))).toBe(
      true,
    );
    expect(Buffer.from(hash).equals(Buffer.from(limiterHash(KEY, ORG, "203.0.113.7")))).toBe(false);
    expect(
      Buffer.from(hash).equals(
        Buffer.from(limiterHash(new Uint8Array(32).fill(8), COMMUNITY, "203.0.113.7")),
      ),
    ).toBe(false);
    expect(Buffer.from(hash).toString("latin1")).not.toContain("203.0.113.7");
  });
});

describe("resolvePublicTarget", () => {
  type Cause = {
    community?: boolean;
    entitled?: boolean;
    readOnly?: boolean;
    suspended?: boolean;
    originAllowed?: boolean;
    target?: boolean;
  };

  function harness(cause: Cause = {}) {
    const calls: string[] = [];
    const lines: Array<[TargetStep, number]> = [];
    const community = cause.community ?? true;
    const sql = (() => Promise.resolve([])) as unknown;
    const checkout: Checkout<unknown> = (_role, run) => run(sql);
    const ports: TargetPorts = {
      async findCommunity(db, id) {
        calls.push("community");
        await (db as (s: string) => Promise<unknown>)(id);
        return community ? ORG : null;
      },
      async entitled(deps, scope) {
        calls.push(`entitlement:${scope.orgId}`);
        await deps.checkout("platform", (db) => (db as (s: string) => Promise<unknown>)("x"));
        return community && (cause.entitled ?? true);
      },
      async assertWritable(db, orgId) {
        calls.push(`read_only:${orgId}`);
        await (db as (s: string) => Promise<unknown>)("x");
        if (cause.readOnly) {
          throw new BillingReadOnly("read_only");
        }
      },
      async isSuspended(db, scope) {
        calls.push(`suspended:${scope.communityId}`);
        await (db as (s: string) => Promise<unknown>)("x");
        return cause.suspended ?? false;
      },
      async inTransaction(_db, scope, run) {
        calls.push(`transaction:${scope.communityId}`);
        return run(sql as never);
      },
      async originAllowed(tx, origin) {
        calls.push(`origin:${origin}`);
        await (tx as unknown as (s: string) => Promise<unknown>)("x");
        return community && (cause.originAllowed ?? true);
      },
    };
    const deps = {
      checkout,
      now: () => NOW,
      ports,
      tracer: { step: (name: TargetStep, statements: number) => lines.push([name, statements]) },
    };
    const find = async (tx: unknown) => {
      calls.push("find");
      await (tx as (s: string) => Promise<unknown>)("x");
      return community && (cause.target ?? true) ? { form: "contact" } : null;
    };
    return { deps, calls, lines, find };
  }

  const input = (
    find: (tx: never) => Promise<unknown>,
    origin: string | null = "https://p.example.org",
  ) => ({
    communityId: COMMUNITY,
    origin: origin ?? undefined,
    entitlement: "module.forms" as const,
    find: find as never,
  });

  const causes: Array<[string, Cause]> = [
    ["a found target", {}],
    ["an unknown community", { community: false }],
    ["no entitlement", { entitled: false }],
    ["billing read-only", { readOnly: true }],
    ["suspended", { suspended: true }],
    ["read-only and suspended", { readOnly: true, suspended: true }],
    ["an origin that is not allowed", { originAllowed: false }],
    ["no such form", { target: false }],
  ];

  it("returns the target when everything holds", async () => {
    const h = harness();
    const result = await resolvePublicTarget(h.deps, input(h.find));
    expect(result).toEqual({
      ok: true,
      scope: { orgId: ORG, communityId: COMMUNITY },
      target: { form: "contact" },
    });
  });

  it.each(causes)("pin 31: %s runs the same steps in the same order", async (_name, cause) => {
    const baseline = harness();
    await resolvePublicTarget(baseline.deps, input(baseline.find));
    const h = harness(cause);
    const result = await resolvePublicTarget(h.deps, input(h.find));
    expect(h.lines.map(([name]) => name)).toEqual([...TARGET_STEPS]);
    expect(h.lines).toEqual(baseline.lines);
    expect(h.calls.map((call) => call.split(":")[0])).toEqual(
      baseline.calls.map((call) => call.split(":")[0]),
    );
    expect(h.calls.filter((call) => call === "find")).toHaveLength(1);
    expect(result.ok).toBe(cause === causes[0]?.[1]);
  });

  it("pin 31: an unknown community runs every step under the nil scope and reports no scope", async () => {
    const h = harness({ community: false });
    const result = await resolvePublicTarget(h.deps, input(h.find));
    expect(result).toEqual({ ok: false, scope: null });
    expect(h.calls).toContain(`entitlement:${NIL}`);
    expect(h.calls).toContain(`read_only:${NIL}`);
    expect(h.calls).toContain(`suspended:${NIL}`);
    expect(h.calls).toContain(`transaction:${NIL}`);
    expect(h.calls).not.toContain(`transaction:${COMMUNITY}`);
  });

  it("a refused community still reports its scope, so the limiter has something to count under", async () => {
    for (const cause of [
      { entitled: false },
      { readOnly: true },
      { suspended: true },
      { target: false },
    ]) {
      const h = harness(cause);
      expect(await resolvePublicTarget(h.deps, input(h.find))).toEqual({
        ok: false,
        scope: { orgId: ORG, communityId: COMMUNITY },
      });
    }
  });

  it("pin 106: read-only and suspension are both asked, read-only first, even when the first refuses", async () => {
    const h = harness({ readOnly: true, suspended: true });
    await resolvePublicTarget(h.deps, input(h.find));
    const order = h.calls.map((call) => call.split(":")[0]);
    expect(order.indexOf("read_only")).toBeGreaterThan(-1);
    expect(order.indexOf("suspended")).toBeGreaterThan(order.indexOf("read_only"));
    expect(h.lines.map(([name]) => name).slice(2, 4)).toEqual(["read_only", "suspended"]);
  });

  it("counts statements per step, and the counts match across causes", async () => {
    const h = harness();
    await resolvePublicTarget(h.deps, input(h.find));
    expect(h.lines).toEqual([
      ["community", 1],
      ["entitlement", 1],
      ["read_only", 1],
      ["suspended", 1],
      ["origin", 1],
      ["target", 1],
    ]);
  });

  it("asks the origin question with an empty address when the request had no Origin, and ignores the answer", async () => {
    const h = harness({ originAllowed: false });
    const result = await resolvePublicTarget(h.deps, input(h.find, null));
    expect(h.calls).toContain("origin:");
    expect(result.ok).toBe(true);
  });

  it("read mode skips billing read-only and the origin, and still asks suspension, in the same order", async () => {
    const h = harness({ readOnly: true, originAllowed: false });
    const result = await resolvePublicTarget(h.deps, { ...input(h.find), mode: "read" });
    expect(result.ok).toBe(true);
    const order = h.calls.map((call) => call.split(":")[0]);
    expect(order).toEqual(["community", "entitlement", "suspended", "transaction", "find"]);
    expect(h.lines.map(([name]) => name)).toEqual([
      "community",
      "entitlement",
      "suspended",
      "target",
    ]);
  });

  it.each([
    ["no entitlement", { entitled: false }],
    ["suspended", { suspended: true }],
    ["an unknown community", { community: false }],
    ["no such target", { target: false }],
  ] as Array<[string, Cause]>)("read mode still refuses %s", async (_name, cause) => {
    const h = harness(cause);
    const result = await resolvePublicTarget(h.deps, { ...input(h.find), mode: "read" });
    expect(result.ok).toBe(false);
  });

  it("the default mode is unchanged: read-only refuses and the origin is asked", async () => {
    const h = harness({ readOnly: true });
    expect((await resolvePublicTarget(h.deps, input(h.find))).ok).toBe(false);
    const w = harness();
    await resolvePublicTarget(w.deps, input(w.find));
    expect(w.calls.some((c) => c.startsWith("origin:"))).toBe(true);
  });

  it("rethrows an error that is not billing read-only", async () => {
    const h = harness();
    h.deps.ports.assertWritable = () => Promise.reject(new TypeError("down"));
    await expect(resolvePublicTarget(h.deps, input(h.find))).rejects.toBeInstanceOf(TypeError);
  });
});

describe("entitledIn", () => {
  it("answers false and logs only the error class when the read fails inside the savepoint", async () => {
    const logged: unknown[] = [];
    const tx = {
      savepoint: () => Promise.reject(new RangeError("permission denied for schema platform")),
    };
    const answer = await entitledIn(
      tx as never,
      { orgId: ORG, communityId: COMMUNITY },
      "module.forms",
      NOW,
      (message, fields) => {
        logged.push([message, fields]);
      },
    );
    expect(answer).toBe(false);
    expect(logged).toEqual([["entitlement_guard_failed", { errorClass: "RangeError" }]]);
  });
});
