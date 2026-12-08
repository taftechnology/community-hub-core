import { describe, expect, it } from "vitest";

import { setCommunity } from "./community.js";
import { fakeContext, FAKE_SLUG } from "./fake-context.js";
import { fakePage } from "./fake-page.js";

const READY_LINK = 'role(navigation,"Admin",exact) > role(link) > first';
const LOADING = 'role(status) > filter("Loading your communities…")';
const SWITCHER = 'css([data-slot="switcher"])';
const STATE_SCREEN = 'role(heading,"Your communities",exact)';

describe("setCommunity", () => {
  it("waits until the admin has chosen the community, and types nothing", async () => {
    const { page, log } = fakePage({ counts: { [SWITCHER]: 0, [STATE_SCREEN]: 0 } });
    await setCommunity(page, fakeContext());
    expect(log).toEqual([`waitFor ${READY_LINK}`, `waitFor ${LOADING}`]);
  });

  it("stops with a clear error when a community switcher shows, without printing the slug", async () => {
    const { page, log } = fakePage({ counts: { [SWITCHER]: 1, [STATE_SCREEN]: 0 } });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/more than one community/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
    expect(log.every((entry) => entry.startsWith("waitFor"))).toBe(true);
  });

  it("stops with a clear error when the empty or error screen shows", async () => {
    const { page } = fakePage({ counts: { [SWITCHER]: 0, [STATE_SCREEN]: 1 } });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/no community|could not be loaded/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
  });

  it("names the empty or error screen when the wait times out on it", async () => {
    const { page } = fakePage({
      counts: { [SWITCHER]: 0, [STATE_SCREEN]: 1 },
      rejectWaitFor: (target) => target === READY_LINK,
    });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/no community|could not be loaded/);
  });

  it("says the admin never chose a community when the wait times out on nothing else", async () => {
    const { page } = fakePage({
      counts: { [SWITCHER]: 0, [STATE_SCREEN]: 0 },
      rejectWaitFor: (target) => target === READY_LINK,
    });
    const failure = await setCommunity(page, fakeContext()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toMatch(/did not choose a community in time/);
    expect((failure as Error).message).not.toContain(FAKE_SLUG);
  });
});
