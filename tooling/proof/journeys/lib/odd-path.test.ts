import type { Page } from "@playwright/test";
import { describe, expect, it } from "vitest";

import { stagingTarget } from "../../src/target.js";
import { authOwner } from "../auth-owner.js";
import { fakeContext } from "./fake-context.js";
import { assertOddPathRefused } from "./odd-path.js";

const PLAIN = "/v1/auth/email-otp/start";
const ODD = "/v1/x/../auth/email-otp/start";

function answering(plain: number, odd: number) {
  const asked: string[][] = [];
  const ctx = fakeContext({
    target: {
      ...stagingTarget,
      rawPostStatus: async (origin: string, path: string) => {
        asked.push([origin, path]);
        return path === PLAIN ? plain : odd;
      },
    },
  });
  return { ctx, asked };
}

describe("a path that is not plain", () => {
  it("is asked of the auth host as written, after the plain path's control", async () => {
    const { ctx, asked } = answering(400, 404);
    await assertOddPathRefused(ctx);
    const auth = stagingTarget.authOrigin(ctx.zone);
    expect(auth).toBe(`https://auth.au.${ctx.zone}`);
    expect(asked).toEqual([
      [auth, PLAIN],
      [auth, ODD],
    ]);
  });

  it.each([404, 200, 429])("fails when the control answers %d, not 400", async (status) => {
    const { ctx, asked } = answering(status, 404);
    await expect(assertOddPathRefused(ctx)).rejects.toThrow(
      `sign-in's path answered ${String(status)}, not 400`,
    );
    expect(asked).toHaveLength(1);
  });

  it.each([200, 400, 403, 429])("fails when the odd path answers %d", async (status) => {
    await expect(assertOddPathRefused(answering(400, status).ctx)).rejects.toThrow(
      `not plain answered ${String(status)}, not 404`,
    );
  });

  it("is checked by auth-owner before it opens the admin", async () => {
    // A page that answers nothing: the journey must stop before it touches it.
    await expect(authOwner.run({} as Page, answering(400, 400).ctx)).rejects.toThrow("not plain");
  });
});
