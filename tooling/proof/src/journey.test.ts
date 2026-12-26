import type { Page } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

const screens = vi.hoisted(() => ({ fits: [] as boolean[] }));

vi.mock("./screens.js", async (original) => ({
  ...(await original<typeof import("./screens.js")>()),
  checkAxe: async () => ({ count: 0, findings: [] }),
  checkNoSidewaysScroll: async () => screens.fits.shift() ?? true,
}));

import { createJourneyContext, type Journey, type RunBase } from "./journey.js";

function context(starts: string[] = []) {
  const journey = { name: "x", identity: "x", emailCodeBudget: 2 } as unknown as Journey;
  const base = {
    runId: "0a1b2c3d",
    limiter: { recordStart: (address: string) => void starts.push(address) },
  } as unknown as RunBase;
  return createJourneyContext(base, journey, "own@example.test");
}

const page = {
  url: () => "https://admin.example.test/",
  setViewportSize: async () => undefined,
  emulateMedia: async () => undefined,
} as unknown as Page;

describe("a journey's context", () => {
  it("counts each size that scrolls sideways", async () => {
    const fits = context();
    screens.fits = [true, true];
    await fits.checkScreens(page);
    expect(fits.checks.sideways).toBeUndefined();

    const spills = context();
    screens.fits = [false, false];
    await spills.checkScreens(page);
    expect(spills.checks).toMatchObject({ screens: 2, sideways: 2 });
  });

  it("refuses the code start past the journey's budget, and does not count it", () => {
    const starts: string[] = [];
    const ctx = context(starts);
    ctx.startEmailCode();
    ctx.startEmailCode("member@example.test");
    expect(() => ctx.startEmailCode()).toThrow("budget");
    expect(starts).toEqual(["own@example.test", "member@example.test"]);
  });
});
