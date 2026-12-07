import type { JourneyContext } from "../../src/journey.js";
import { SecretStore } from "../../src/secrets.js";

// A journey context for browser-free tests. Every value is made up: the host is `example.test`,
// and the TOTP source answers a fixed fake code.

export const FAKE_ADMIN_URL = "https://admin.example.test/";

export function fakeContext(overrides: Partial<JourneyContext> = {}): JourneyContext {
  const store = new SecretStore();
  return {
    runId: "abcdefgh",
    zone: "staging.example.test",
    adminUrl: FAKE_ADMIN_URL,
    ownerEmail: "proof-owner-abcdefgh@inbox.staging.example.test",
    invitees: [],
    store,
    inbox: {} as JourneyContext["inbox"],
    totp: { next: async () => "000000" } as unknown as JourneyContext["totp"],
    limiter: {} as JourneyContext["limiter"],
    out: {} as JourneyContext["out"],
    journey: {} as JourneyContext["journey"],
    email: "proof-journey-abcdefgh@inbox.staging.example.test",
    checks: { screens: 0 },
    startEmailCode: () => undefined,
    checkScreens: async () => undefined,
    ...overrides,
  };
}
