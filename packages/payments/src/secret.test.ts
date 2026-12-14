import util from "node:util";

import { describe, expect, it } from "vitest";

import { parseGivingSecret } from "./secret.js";

const TEST_KEY = "gj_test_syntheticsyntheticsyntheticsyntheticsyn";
const LIVE_KEY = "gj_live_syntheticsyntheticsyntheticsyntheticsyn";

const RATE_KEY = Buffer.alloc(32, 7).toString("base64");

function secret(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    base_url: "https://givingjar.example.test",
    api_key: TEST_KEY,
    webhook_secret: "whsec_synthetic",
    return_origin: "https://parish.example.test",
    rate_limit_key: RATE_KEY,
    ...overrides,
  });
}

describe("parseGivingSecret", () => {
  it("reads the five values", () => {
    const values = parseGivingSecret(secret(), "staging");
    expect(values.baseUrl).toBe("https://givingjar.example.test");
    expect(values.apiKey).toBe(TEST_KEY);
    expect(values.webhookSecret).toBe("whsec_synthetic");
    expect(values.returnOrigin).toBe("https://parish.example.test");
    expect([...values.rateLimitKey]).toEqual(new Array(32).fill(7));
  });

  it("keeps the values out of JSON and inspect output", () => {
    const values = parseGivingSecret(secret(), "staging");
    expect(JSON.stringify(values)).not.toContain(TEST_KEY);
    expect(util.inspect(values)).not.toContain(TEST_KEY);
    expect(JSON.stringify(values)).not.toContain("whsec_synthetic");
    expect(JSON.stringify(values)).not.toContain(RATE_KEY);
    expect(util.inspect(values)).not.toContain(RATE_KEY);
  });

  it("takes a test key on staging and a live key on prod, and refuses the other way round", () => {
    expect(() => parseGivingSecret(secret({ api_key: LIVE_KEY }), "staging")).toThrow(
      expect.objectContaining({ code: "key_mode_mismatch" }),
    );
    expect(() => parseGivingSecret(secret(), "prod")).toThrow(
      expect.objectContaining({ code: "key_mode_mismatch" }),
    );
    expect(parseGivingSecret(secret({ api_key: LIVE_KEY }), "prod").apiKey).toBe(LIVE_KEY);
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["a missing field", JSON.stringify({ base_url: "https://x.example.test", api_key: TEST_KEY })],
    ["an http base url", secret({ base_url: "http://givingjar.example.test" })],
    ["a base url with a path", secret({ base_url: "https://givingjar.example.test/v1" })],
    ["a base url with credentials", secret({ base_url: "https://u:p@givingjar.example.test" })],
    ["a key with the wrong prefix", secret({ api_key: "sk_test_syntheticsynthetic" })],
    ["a webhook secret with the wrong prefix", secret({ webhook_secret: "abc" })],
    ["an empty webhook secret", secret({ webhook_secret: "whsec_" })],
    ["an http return origin", secret({ return_origin: "http://parish.example.test" })],
    ["a return origin with a path", secret({ return_origin: "https://parish.example.test/give" })],
    ["a missing return origin", secret({ return_origin: undefined })],
    [
      "a rate-limit key under 32 bytes",
      secret({ rate_limit_key: Buffer.alloc(31, 7).toString("base64") }),
    ],
    ["a rate-limit key that is not base64", secret({ rate_limit_key: "not base64 !!" })],
    ["a missing rate-limit key", secret({ rate_limit_key: undefined })],
  ])("refuses %s", (_name, raw) => {
    expect(() => parseGivingSecret(raw, "staging")).toThrow(
      expect.objectContaining({
        code: expect.stringMatching(/provider_unavailable|key_mode_mismatch/),
      }),
    );
  });
});
