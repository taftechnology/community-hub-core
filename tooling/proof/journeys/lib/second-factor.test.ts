import { describe, expect, it } from "vitest";

import { createTotpSource, totpAt } from "../../src/totp.js";
import { fakeContext } from "./fake-context.js";
import { fakePage } from "./fake-page.js";
import { confirmFreshSecondFactor } from "./second-factor.js";

const SECRET = "JBSWY3DPEHPK3PXP";
const HEADING = 'role(heading,"Confirm it\'s you",exact)';
const FIELD = 'label("Authenticator code",exact)';
const CONFIRM = 'role(button,"Confirm",exact)';

function setUp() {
  let now = 90_000_000;
  const slept: number[] = [];
  const totp = createTotpSource({
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
  });
  const ctx = fakeContext({ totp });
  ctx.store.setSecret(ctx.email, "totpSecret", SECRET);
  return { ctx, slept, start: now };
}

describe("confirmFreshSecondFactor", () => {
  it("fills the panel with the journey's own code, confirms, and waits for the panel to close", async () => {
    const { ctx } = setUp();
    const { page, log } = fakePage();
    await confirmFreshSecondFactor(page, ctx);
    expect(log).toEqual([
      `waitFor ${HEADING}`,
      `waitFor ${FIELD}`,
      `fill ${FIELD}`,
      `click ${CONFIRM}`,
      `waitFor ${HEADING}`,
    ]);
  });

  it("never sends a code already used in the same 30 seconds", async () => {
    const { ctx, slept, start } = setUp();
    // The sign-in of this journey used the current step, with the same identity.
    await expect(ctx.totp.next(ctx.email, SECRET)).resolves.toBe(totpAt(SECRET, start));
    const { page } = fakePage();
    const filled: string[] = [];
    const getByLabel = page.getByLabel.bind(page);
    page.getByLabel = (...args) => {
      const found = getByLabel(...args);
      found.fill = async (value) => void filled.push(value);
      return found;
    };
    await confirmFreshSecondFactor(page, ctx);
    await confirmFreshSecondFactor(page, ctx);
    expect(filled).toEqual([totpAt(SECRET, start + 30_000), totpAt(SECRET, start + 60_000)]);
    expect(slept).toEqual([30_000, 30_000]);
  });

  it("answers with another identity's authenticator when given its address", async () => {
    const { ctx, start } = setUp();
    ctx.store.setSecret("owner@inbox.example.invalid", "totpSecret", SECRET);
    const asked: string[] = [];
    const next = ctx.totp.next.bind(ctx.totp);
    ctx.totp = {
      next: (address, secret) => {
        asked.push(address);
        return next(address, secret);
      },
    };
    const { page } = fakePage();
    await confirmFreshSecondFactor(page, ctx, "owner@inbox.example.invalid");
    expect(asked).toEqual(["owner@inbox.example.invalid"]);
    expect(start).toBeGreaterThan(0);
  });

  it("stops when the identity has no authenticator", async () => {
    const { page, log } = fakePage();
    await expect(confirmFreshSecondFactor(page, fakeContext())).rejects.toThrow(
      "no authenticator secret",
    );
    expect(log).toEqual([]);
  });
});
