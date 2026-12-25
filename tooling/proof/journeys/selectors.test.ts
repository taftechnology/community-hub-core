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

import { billingReadonly } from "./billing.js";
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
    const fill = log.find((entry) => entry.startsWith("fill ") && entry.includes("Schedule"));
    expect(fill).toContain('role(textbox,"Schedule Content",exact)');
    expect(log.some((entry) => entry === "fill role(textbox) > first")).toBe(false);
  });

  it("waits for Loading... to go and for the editor to be contenteditable before it types", async () => {
    const { page, log } = fakePage();
    await engagementMassTimes.run(page, withInvitation());
    const fillAt = log.findIndex(
      (entry) => entry.startsWith("fill ") && entry.includes("Schedule Content"),
    );
    expect(fillAt).toBeGreaterThan(-1);
    const before = log.slice(0, fillAt);
    expect(before).toContain('waitFor text("Loading...",exact)');
    const editable = before.findIndex(
      (entry) => entry.startsWith("waitFor ") && entry.includes('[contenteditable="true"]'),
    );
    expect(editable).toBeGreaterThan(-1);
    expect(before.indexOf('waitFor text("Loading...",exact)')).toBeLessThan(editable);
    expect(log[fillAt]).toContain('[contenteditable="true"]');
  });
});

describe("people-contacts", () => {
  it("lets the delete finish and the list reload before it switches to Deleted", async () => {
    const { page, log } = fakePage();
    await peopleContacts.run(page, withInvitation());
    const confirm = log.indexOf('click role(button,"Delete contact",exact)');
    const status = log.findIndex((entry, i) => i > confirm && entry.startsWith("select "));
    expect(confirm).toBeGreaterThan(-1);
    expect(status).toBeGreaterThan(confirm);
    const between = log.slice(confirm + 1, status);
    // The dialog is gone (the delete answered), then the reloaded list says nothing matches.
    const closed = between.indexOf('waitFor role(button,"Delete contact",exact)');
    const reloaded = between.indexOf('waitFor text("No contacts match",exact)');
    expect(closed).toBeGreaterThan(-1);
    expect(reloaded).toBeGreaterThan(closed);
  });
});

describe("people-contacts, opened directly", () => {
  const CONTACTS_HEADING = 'role(heading,"All Contacts")';
  it("holds the direct load until the restore and the summary have both answered", async () => {
    const { page, log, held, release } = fakePage({ holdResponses: true });
    const done = peopleContacts.run(page, withInvitation());
    // Let the journey run on until it is stuck at the hold.
    for (let i = 0; i < 50 && held() < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held()).toBe(2);
    expect(page.url()).not.toBe("https://admin.example.test/contacts");
    const gotosBefore = log.filter((entry) => entry === "goto").length;
    release();
    await done;
    expect(log.filter((entry) => entry === "goto").length).toBe(gotosBefore + 1);
    expect(page.url()).toBe("https://admin.example.test/contacts");
  });

  it("loads /contacts directly, waits for its heading, then runs the screen checks", async () => {
    let checks = 0;
    const ctx = withInvitation();
    ctx.checkScreens = async () => {
      checks += 1;
    };
    const { page, log } = fakePage();
    await peopleContacts.run(page, ctx);
    expect(page.url()).toBe("https://admin.example.test/contacts");
    const last = log.lastIndexOf("goto");
    // The restore and the summary it triggers can still be in flight when the last row shows. They
    // are awaited before the direct load, or the navigation aborts them as failed requests.
    expect(log.slice(0, last).filter((entry) => entry === "waitForResponse")).toHaveLength(2);
    expect(log.slice(last + 1).some((entry) => entry === `waitFor ${CONTACTS_HEADING}`)).toBe(true);
    // Two checks in the journey as it stood, and one for the direct load.
    expect(checks).toBe(3);
  });
});

describe("billing-readonly", () => {
  const STATE = 'text("State",exact)';
  const NO_WRITES = { 'role(button,"Send invitation",exact)': 0, "role(switch)": 0 };

  it("checks the Billing heading, the State row and General Settings before the other screens", async () => {
    const { page, log } = fakePage({ counts: NO_WRITES });
    const ctx = withInvitation();
    ctx.checkScreens = async () => void log.push("check screens");
    await billingReadonly.run(page, ctx);
    const heading = log.findIndex((entry) => entry.startsWith('waitFor role(heading,"Billing"'));
    const state = log.indexOf(`waitFor ${STATE} > first`);
    const checked = log.indexOf("check screens");
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(state).toBeGreaterThan(heading);
    expect(checked).toBeGreaterThan(state);
    expect(log.filter((entry) => entry === "check screens")).toHaveLength(3);
    expect(log.some((entry) => entry.includes("handled by invoice"))).toBe(false);
  });

  it("fails when General Settings shows no State row", async () => {
    const { page } = fakePage({
      counts: NO_WRITES,
      rejectWaitFor: (target) => target.startsWith(STATE),
    });
    await expect(billingReadonly.run(page, withInvitation())).rejects.toThrow("timed out");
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

describe("the People journeys on a second try", () => {
  const TRY = "abcdefghz9z";
  it.each([
    [peopleContacts, "View Proofadult ProofAbcdefghz9z"],
    [peopleFamily, "Restore Proof spare household abcdefghz9z"],
  ])("%#: names its rows by the try", async (journey, name) => {
    const { page, log } = fakePage();
    const ctx = withInvitation();
    ctx.tryId = TRY;
    await journey.run(page, ctx);
    expect(log.join("\n")).toContain(name);
  });
});
