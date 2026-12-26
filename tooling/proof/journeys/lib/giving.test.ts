import type { Page } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

vi.mock("./community.js", () => ({ setCommunity: async () => undefined }));

import { fakeContext } from "./fake-context.js";
import { fakePage } from "./fake-page.js";
import { ledgerShows, paymentsState } from "./giving.js";

const READY = "Payments are ready. Your community can take gifts.";
const WAITING = "Waiting for Community Hub to finish set-up";

/**
 * The settings screen: `first` as it loads, `later` once the admin has asked Stripe for the status
 * again, which it does for any account that was started.
 */
function settingsScreen(first: string[], later: string[] = first) {
  let shown = first;
  const waited: string[] = [];
  const locator = (names: string[]): Record<string, unknown> => {
    const there = () => names.some((name) => shown.includes(name));
    return {
      names,
      first: () => locator(names),
      or: (other: { names: string[] }) => locator([...names, ...other.names]),
      isVisible: async () => there(),
      waitFor: async () => {
        if (!there()) {
          shown = later;
        }
        if (!there()) {
          throw new Error("timed out");
        }
      },
    };
  };
  const page = {
    waitForLoadState: async (state: string) => void waited.push(state),
    waitForTimeout: async () => undefined,
    goto: async () => undefined,
    getByRole: (role: string, options?: { name: string }) =>
      role === "alert"
        ? {
            // The admin's warning alert: its text starts with the label "Warning:".
            filter: ({ hasText }: { hasText: string }) => locator([hasText]),
          }
        : locator([options?.name ?? ""]),
    getByText: (value: string) => locator([value]),
  } as unknown as Page;
  return Object.assign(page, { waited });
}

describe("what Giving settings says about payments", () => {
  it.each([
    ["ready", [READY]],
    ["Stripe emails off", [WAITING]],
    ["giving set-up", ["Set up payments"]],
    ["giving set-up", ["Continue set-up"]],
    ["giving set-up", []],
  ])("is %s for %j", async (state, shown) => {
    expect(await paymentsState(settingsScreen(shown), fakeContext())).toBe(state);
  });

  it.each([
    ["ready", READY],
    ["Stripe emails off", WAITING],
  ])("waits for Stripe's answer after a started set-up, and says %s", async (state, later) => {
    const page = settingsScreen(["Continue set-up"], [later]);
    expect(await paymentsState(page, fakeContext())).toBe(state);
  });

  it("is answered only once the screen's own requests are done", async () => {
    const page = settingsScreen([READY]);
    await paymentsState(page, fakeContext());
    expect(page.waited).toEqual(["networkidle"]);
  });
});

describe("reading the ledger", () => {
  it("lets the screen it is leaving finish its requests before it reloads", async () => {
    const { page, log } = fakePage();
    Object.assign(page, {
      waitForResponse: async () => ({
        status: () => 200,
        url: () => "/v1/giving/donations/list",
        json: async () => ({ donations: [] }),
      }),
    });
    await ledgerShows(page, fakeContext(), "Proof appeal x", []);
    expect(log.indexOf("waitForLoadState")).toBeGreaterThanOrEqual(0);
    expect(log.findIndex((line) => line.startsWith("waitForTimeout"))).toBeLessThan(
      log.indexOf("goto"),
    );
  });
});
