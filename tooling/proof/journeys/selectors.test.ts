import { describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    store: { setSecret(email: string, key: string, value: string): void },
    email: string,
    act: () => Promise<void>,
  ) => {
    store.setSecret(email, "totpSecret", "FAKESECRET");
    await act();
  },
  captureBackupCodes: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { billing } from "./billing.js";
import { engagementMassTimes } from "./engagement-mass-times.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage } from "./lib/fake-page.js";
import { peopleContacts } from "./people-contacts.js";
import { MINOR_VIEW_PATH, peopleFamily } from "./people-family.js";

function withInvitation() {
  const ctx = fakeContext();
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return ctx;
}

describe("engagement-mass-times", () => {
  it("types into the editor by its label, not the first textbox, which is the sidebar's Community picker", async () => {
    const { page, log } = fakePage();
    await engagementMassTimes.run(page, withInvitation());
    expect(log).toContain('fill role(textbox,"Schedule Content",exact)');
    expect(log.some((entry) => entry === "fill role(textbox) > first")).toBe(false);
  });
});

describe("billing", () => {
  it("accepts the State row or the invoice sentence, since a community with no billing account is on invoice", async () => {
    const { page, log } = fakePage();
    await billing.run(page, withInvitation());
    const wait = log.find((entry) => entry.startsWith('waitFor text("State",exact)'));
    expect(wait).toBe('waitFor text("State",exact) > or > first');
  });
});

describe("people-family", () => {
  it("allows the one expected 403 from the first View, which asks for a fresh second factor", () => {
    expect(peopleFamily.allow.console).toEqual([{ path: MINOR_VIEW_PATH, status: 403 }]);
    expect(peopleFamily.allow.requests).toEqual([
      { path: MINOR_VIEW_PATH, status: 403, method: "POST" },
    ]);
    expect(MINOR_VIEW_PATH).toBe("/v1/people/minors/view");
  });
});

describe("the People and Mass Times journeys wait for the plan", () => {
  it.each([
    [peopleContacts, 'css(nav) > text("Contacts & Members",exact) > first'],
    [peopleFamily, 'css(nav) > text("Family Records",exact) > first'],
    [engagementMassTimes, 'css(nav) > text("Engagement",exact) > first'],
  ])("%# looks for its nav item before it clicks it", async (journey, probe) => {
    const { page, log } = fakePage();
    await journey.run(page, withInvitation());
    const waited = log.indexOf(`waitFor ${probe}`);
    const clicked = log.findIndex(
      (entry) => entry.startsWith("click css(nav)") && entry.includes("exact)"),
    );
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(clicked).toBeGreaterThan(waited);
  });
});
