import { afterEach, describe, expect, it } from "vitest";

import { clearKnownValues, refusedKinds } from "../../src/filter.js";
import type { SinkRecord } from "../../src/inbox.js";
import { createJourneyContext, type Journey } from "../../src/journey.js";
import { createLimiter } from "../../src/limits.js";
import { stagingTarget, type SendRequest, type SendResponse } from "../../src/target.js";
import { fakeContext } from "./fake-context.js";
import { MemberSignInRefused, memberClient } from "./member.js";

const ZONE = "staging.example.test";
const MEMBER = `proof-member-abcdefgh@inbox.${ZONE}`;
const TOKEN = "made.up-member~session_1";
const CODE = "135790";

afterEach(() => {
  clearKnownValues();
});

function setUp(answers: Record<string, SendResponse> = {}) {
  const sent: SendRequest[] = [];
  const starts: (string | undefined)[] = [];
  const records: SinkRecord[] = [];
  let clock = 0;
  const send = async (request: SendRequest): Promise<SendResponse> => {
    sent.push(request);
    const path = new URL(request.url).pathname;
    if (path === "/api/mobile/auth/send-otp") {
      records.push({ kind: "otp", to: MEMBER, code: CODE, at: new Date() });
    }
    return (
      answers[path] ??
      (path === "/api/mobile/auth/verify-otp"
        ? { status: 200, text: JSON.stringify({ success: true, token: TOKEN }) }
        : { status: 200, text: JSON.stringify({ success: true }) })
    );
  };
  const ctx = fakeContext({
    target: { ...stagingTarget, send },
    inbox: {
      sink: { records: () => records },
      now: () => (clock += 1_000),
      sleep: async () => undefined,
    },
    startEmailCode: (address) => void starts.push(address),
  });
  return { ctx, sent, starts };
}

describe("the member helper", () => {
  it("signs in on the parish address with the emailed code, counting a start for that address", async () => {
    const { ctx, sent, starts } = setUp();
    const member = memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER });
    expect(member.signedIn()).toBe(false);
    await member.signIn();
    expect(sent.map((request) => [request.method, request.url])).toEqual([
      ["POST", `https://proof-0a1b2c3d.${ZONE}/api/mobile/auth/send-otp`],
      ["POST", `https://proof-0a1b2c3d.${ZONE}/api/mobile/auth/verify-otp`],
    ]);
    expect(JSON.parse(sent[1]?.body ?? "")).toEqual({ email: MEMBER, code: CODE });
    expect(sent[0]?.headers.origin).toBeUndefined();
    expect(starts).toEqual([MEMBER]);
    expect(member.signedIn()).toBe(true);
  });

  it("holds the session in the secret store, sends it after, and masks it in output", async () => {
    const { ctx, sent } = setUp();
    const member = memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER });
    await member.signIn();
    expect(ctx.store.getSecret(MEMBER, "memberSession")).toBe(TOKEN);
    expect(refusedKinds(`answer ${TOKEN}`)).toContain("secret-value");
    await member.call("GET", "/api/mobile-app/rsvps");
    expect(sent.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    await member.call("GET", "/api/mobile-app/events", undefined, { anonymous: true });
    expect(sent.at(-1)?.headers.authorization).toBeUndefined();
  });

  it("sends the same member's session to another parish, so a journey can see it refused", async () => {
    const { ctx, sent } = setUp({ "/api/mobile-app/rsvps": { status: 401, text: "" } });
    await memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER }).signIn();
    const other = memberClient(ctx, { parish: "proof-second", email: MEMBER });
    await expect(other.call("GET", "/api/mobile-app/rsvps")).resolves.toEqual({
      status: 401,
      body: undefined,
    });
    expect(sent.at(-1)?.url).toBe(`https://proof-second.${ZONE}/api/mobile-app/rsvps`);
    expect(sent.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("registers without a code and without counting a start", async () => {
    const { ctx, sent, starts } = setUp();
    const member = memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER });
    await expect(member.register("Made Up")).resolves.toMatchObject({ status: 200 });
    expect(sent[0]?.url).toBe(`https://proof-0a1b2c3d.${ZONE}/api/mobile-app/register`);
    expect(JSON.parse(sent[0]?.body ?? "")).toEqual({ name: "Made Up", email: MEMBER });
    expect(starts).toEqual([]);
  });

  it("names the step and the status of a refused sign-in, and nothing else", async () => {
    const { ctx } = setUp({
      "/api/mobile/auth/verify-otp": { status: 422, text: JSON.stringify({ token: TOKEN }) },
    });
    const member = memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER });
    await expect(member.signIn()).rejects.toThrow(new MemberSignInRefused("verify", 422).message);
    expect(member.signedIn()).toBe(false);
  });

  it.each([
    "https://elsewhere.test/api/mobile-app/rsvps",
    "//elsewhere.test/api/mobile-app/rsvps",
    "/v1/people",
    "api/mobile-app/rsvps",
  ])("refuses a call to %s before it is sent", async (path) => {
    const { ctx, sent } = setUp();
    const member = memberClient(ctx, { parish: "proof-0a1b2c3d", email: MEMBER });
    await expect(member.call("GET", path)).rejects.toThrow("outside the run's zone");
    expect(sent).toEqual([]);
  });

  it.each(["elsewhere.test", "a.b", "a/b", "x@y", "", "-a", "UPPER.test"])(
    "refuses the parish %j, which would leave the zone, before anything is sent",
    (parish) => {
      const { ctx, sent } = setUp();
      expect(() => memberClient(ctx, { parish, email: MEMBER })).toThrow("outside the run's zone");
      expect(sent).toEqual([]);
    },
  );

  it("refuses an address that is not on the run's proof inbox", () => {
    const { ctx } = setUp();
    expect(() =>
      memberClient(ctx, { parish: "proof-0a1b2c3d", email: "someone@example.test" }),
    ).toThrow("proof inbox");
  });
});

describe("startEmailCode for a second address", () => {
  it("counts the journey's budget, and records the start against the address given", () => {
    let now = 1_000_000;
    const limiter = createLimiter(() => now);
    const journey = { emailCodeBudget: 2 } as unknown as Journey;
    const ctx = createJourneyContext(
      { ...fakeContext(), limiter },
      journey,
      "staff@inbox.example.test",
    );
    ctx.startEmailCode();
    now += 1;
    ctx.startEmailCode(MEMBER);
    expect(limiter.snapshot()).toEqual({
      "staff@inbox.example.test": [1_000_000],
      [MEMBER]: [1_000_001],
    });
    expect(() => ctx.startEmailCode(MEMBER)).toThrow("budget");
  });
});
