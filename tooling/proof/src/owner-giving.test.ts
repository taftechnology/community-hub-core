import type { Page, Route } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

vi.mock("../journeys/lib/invitee.js", () => ({ startAsInvitee: async () => undefined }));
vi.mock("../journeys/lib/plan.js", () => ({ waitForPlan: async () => undefined }));
vi.mock("../journeys/lib/second-factor.js", () => ({
  confirmFreshSecondFactor: async () => undefined,
}));
vi.mock("../journeys/lib/giving.js", () => ({
  ONBOARDING_PATH: "/v1/giving/settings/onboarding-link",
  openGiving: async () => undefined,
  paymentsState: async () => "giving set-up",
}));

import type { JourneyContext } from "./journey.js";
import { ownerGiving } from "./owner-steps.js";

const LINK = "https://connect.stripe.com/setup/e/acct_1/secretToken";

function fakePage() {
  const handlers: ((route: Route) => Promise<void>)[] = [];
  const fulfilled: unknown[] = [];
  const answer = {
    status: () => 200,
    url: () => "https://au.api.zone.test/v1/giving/settings/onboarding-link",
    json: async () => ({ url: LINK }),
  };
  const button = {
    or: () => button,
    first: () => button,
    // Pressing it makes the admin ask the API, which answers through the route.
    click: async () => {
      await handlers[0]?.({
        fetch: async () => answer,
        fulfill: async (options: unknown) => void fulfilled.push(options),
      } as unknown as Route);
    },
  };
  const page = {
    route: async (_match: unknown, handler: (route: Route) => Promise<void>) => {
      handlers.push(handler);
    },
    waitForResponse: async () => answer,
    getByRole: (role: string) =>
      role === "button" ? button : { waitFor: async () => undefined, isVisible: async () => false },
  } as unknown as Page;
  return { page, handlers, fulfilled, answer };
}

describe("go's giving set-up for the owner", () => {
  it("opens the owner's window on the address the API gave, and closes it at the end", async () => {
    const fake = fakePage();
    const close = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({ close, isOpen: () => true }));
    const ctx = { adminUrl: "https://admin.zone.test/" } as JourneyContext;
    const giving = await ownerGiving(fake.page, ctx, open);
    expect(giving.isOpen()).toBe(false);
    await giving.openSetUp();
    expect(giving.isOpen()).toBe(true);
    // Asked again while one is open, it opens no second window.
    await giving.openSetUp();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(LINK, "https://admin.zone.test");
    expect(fake.fulfilled).toEqual([{ response: fake.answer }]);
    await giving.end();
    expect(close).toHaveBeenCalled();
  });

  it("keeps the headless page from going to Stripe", async () => {
    const fake = fakePage();
    await ownerGiving(
      fake.page,
      { adminUrl: "https://admin.zone.test/" } as JourneyContext,
      vi.fn(),
    );
    const fulfill = vi.fn(async () => undefined);
    await fake.handlers[1]?.({ fulfill } as unknown as Route);
    expect(fulfill).toHaveBeenCalledWith({ status: 204 });
  });

  it("follows no redirect, and hands the page none", async () => {
    const fake = fakePage();
    await ownerGiving(
      fake.page,
      { adminUrl: "https://admin.zone.test/" } as JourneyContext,
      vi.fn(),
    );
    const asked: unknown[] = [];
    const done: string[] = [];
    await fake.handlers[0]?.({
      fetch: async (options: unknown) => {
        asked.push(options);
        return { status: () => 302 };
      },
      fulfill: async () => void done.push("fulfill"),
      abort: async () => void done.push("abort"),
    } as unknown as Route);
    expect(asked).toEqual([{ maxRedirects: 0 }]);
    expect(done).toEqual(["abort"]);
  });

  it("lets no error out of the route", async () => {
    const fake = fakePage();
    await ownerGiving(
      fake.page,
      { adminUrl: "https://admin.zone.test/" } as JourneyContext,
      vi.fn(),
    );
    const abort = vi.fn(async () => undefined);
    await fake.handlers[0]?.({
      fetch: async () => {
        throw new Error("refused");
      },
      abort,
    } as unknown as Route);
    expect(abort).toHaveBeenCalled();
  });
});
