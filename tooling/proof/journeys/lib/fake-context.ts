import { createCollector } from "../../src/diagnostics.js";
import type { JourneyContext } from "../../src/journey.js";
import { SecretStore } from "../../src/secrets.js";
import { stagingTarget } from "../../src/target.js";

// A journey context for browser-free tests. Every value is made up: the host is `example.test`,
// the slug has the shape provision-owner makes, and the TOTP source answers a fixed fake code.

export const FAKE_ADMIN_URL = "https://admin.example.test/";
export const FAKE_SLUG = "proof-0a1b2c3d";

export function fakeContext(overrides: Partial<JourneyContext> = {}): JourneyContext {
  const store = new SecretStore();
  return {
    runId: "abcdefgh",
    tryId: "abcdefgh",
    zone: "staging.example.test",
    adminUrl: FAKE_ADMIN_URL,
    ownerEmail: "proof-owner-abcdefgh@inbox.staging.example.test",
    communitySlug: FAKE_SLUG,
    invitees: [],
    store,
    target: stagingTarget,
    inbox: {} as JourneyContext["inbox"],
    totp: { next: async () => "000000" } as unknown as JourneyContext["totp"],
    limiter: {} as JourneyContext["limiter"],
    out: {} as JourneyContext["out"],
    journey: {} as JourneyContext["journey"],
    email: "proof-journey-abcdefgh@inbox.staging.example.test",
    checks: { screens: 0 },
    diagnostics: createCollector(),
    startEmailCode: () => undefined,
    checkScreens: async () => undefined,
    ...overrides,
  };
}
