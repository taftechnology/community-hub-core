import { describe, expect, it, vi } from "vitest";

// What a contact's screen gathers afterwards is `people-contacts.test.ts`.
vi.mock("./lib/contact-history.js", () => ({ contactHistory: async () => undefined }));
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
import { addChild, contactShowsGroupsAndActivity, createGroup } from "./lib/children.js";
import { publishEvent } from "./lib/events.js";
import { fakeContext, FAKE_SLUG } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage } from "./lib/fake-page.js";
import {
  buildForm,
  deleteEnquiry,
  deleteForm,
  inviteReader,
  openChildAsAdmin,
  readCommunityId,
  saveWebsiteAddress,
} from "./lib/forms.js";
import { formData } from "./lib/forms-data.js";
import { MENU_MODULES } from "./lib/menu.js";
import { peopleContacts } from "./people-contacts.js";
import { MINOR_VIEW_PATH, peopleFamily } from "./people-family.js";
import { eventDetails, minorBirthDate } from "./lib/synthetic.js";

function withInvitation() {
  const ctx = fakeContext();
  ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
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
  // A client with no plan: no write control, and no module in the menu.
  const NO_WRITES = {
    'role(button,"Send invitation",exact)': 0,
    ...Object.fromEntries(
      [...MENU_MODULES, "Module Toggles", "Mobile app"].map((label) => [
        `css(nav) > text(${JSON.stringify(label)},exact)`,
        0,
      ]),
    ),
  };
  const answers = {
    "/v1/access/communities/list": {
      body: { communities: [{ slug: FAKE_SLUG, label: "St Proof" }] },
    },
  };

  it("checks the Billing heading, the State row and General Settings before the other screens", async () => {
    const { page, log } = fakePage({ counts: NO_WRITES, answers });
    const ctx = withInvitation();
    ctx.checkScreens = async () => void log.push("check screens");
    await billingReadonly.run(page, ctx);
    const heading = log.findIndex((entry) => entry.startsWith('waitFor role(heading,"Billing"'));
    const state = log.indexOf(`waitFor ${STATE} > first`);
    // The Dashboard's own check comes before General Settings is opened.
    const checked = log.indexOf("check screens", state);
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(state).toBeGreaterThan(heading);
    expect(checked).toBeGreaterThan(state);
    expect(log.filter((entry) => entry === "check screens")).toHaveLength(3);
    expect(log.some((entry) => entry.includes("handled by invoice"))).toBe(false);
  });

  it("fails when General Settings shows no State row", async () => {
    const { page } = fakePage({
      counts: NO_WRITES,
      answers,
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

describe("publishing an event", () => {
  const RSVP = 'check label("Require RSVP",exact)';

  it("switches Require RSVP on at the capacity step, only when asked", async () => {
    const asked = fakePage();
    await publishEvent(asked.page, eventDetails("abcdefgh"), { requireRsvp: true });
    const capacity = asked.log.indexOf('waitFor role(heading,"Capacity & RSVP",exact)');
    const publish = asked.log.indexOf('waitFor role(heading,"Publish Settings",exact)');
    expect(capacity).toBeGreaterThan(-1);
    expect(asked.log.indexOf(RSVP)).toBeGreaterThan(capacity);
    expect(asked.log.indexOf(RSVP)).toBeLessThan(publish);

    const plain = fakePage();
    await publishEvent(plain.page, eventDetails("abcdefgh"));
    expect(plain.log).not.toContain(RSVP);
  });
});

describe("names that are on a screen more than once", () => {
  it("opens Create group from the page and saves it in the dialog", async () => {
    const { page, log } = fakePage();
    await createGroup(page, "Proof group");
    expect(log).toContain('click role(button,"Create group",exact) > first');
    expect(log).toContain('click role(dialog) > role(button,"Create group",exact)');
  });

  it("keeps Add and the activity entries to their own region of Contact Details", async () => {
    // No child is on these screens.
    const { page, log } = fakePage({
      counts: { 'text("Proofchild")': 0, [`text(${JSON.stringify(minorBirthDate())})`]: 0 },
    });
    await contactShowsGroupsAndActivity(
      page,
      withInvitation(),
      { full: "Proofmover ProofAbcdefgh", family: "ProofAbcdefgh" },
      "Proof group",
    );
    const groups = 'role(region,"Groups & Ministries",exact) > first';
    const activity = 'role(region,"Activity Logs",exact) > first';
    expect(log).toContain(`click ${groups} > role(button,"Add",exact)`);
    expect(log).toContain(
      `waitFor ${activity} > text("Added to group: Proof group",exact) > first`,
    );
  });

  it("waits for a new custom role by its key, as its name is also a hidden option", async () => {
    const { page, log } = fakePage();
    const form = formData("abcdefgh");
    const ctx = withInvitation();
    await inviteReader(page, ctx, "reader@inbox.staging.example.test", form);
    expect(ctx.store.getSecret("reader@inbox.staging.example.test", "inviteCode")).toBe(
      INVITATION_CODE,
    );
    const created = log.indexOf('click role(button,"Create custom role",exact)');
    const after = log.slice(created + 1);
    expect(created).toBeGreaterThan(-1);
    expect(after).toContain(`waitFor text("${form.reader.key}",exact) > first`);
    expect(after).not.toContain(`waitFor text("${form.reader.name}",exact) > first`);
  });

  it("confirms a delete with the dialog's own Delete", async () => {
    const enquiry = fakePage();
    await deleteEnquiry(enquiry.page, "ENQ-0001");
    const form = fakePage();
    await deleteForm(form.page, withInvitation(), formData("abcdefgh"));
    for (const { log } of [enquiry, form]) {
      expect(log).toContain('click role(alertdialog) > or > role(button,"Delete",exact)');
    }
  });

  it("fills the form's Label and the Website address by their exact labels", async () => {
    const address = fakePage();
    await saveWebsiteAddress(address.page, "https://parish.example.test");
    expect(address.log).toContain('fill label("Website address",exact)');

    const builder = fakePage();
    // The fake answers no list of forms, so the steps end after Publish.
    await buildForm(builder.page, withInvitation(), formData("abcdefgh")).catch(() => undefined);
    expect(builder.log).toContain('fill label("Label",exact)');
  });
});

describe("the gateway's write cap, which admin reads share", () => {
  const PAUSE = ["waitForLoadState", "waitForTimeout 2000"];

  it("lets the admin finish and the cap refill before and after the reload that reads the community", async () => {
    const { page, log } = fakePage();
    const ctx = withInvitation();
    const list = { communities: [{ id: "community-1", slug: ctx.communitySlug }] };
    page.waitForResponse = (async () => ({ json: async () => list })) as never;
    await expect(readCommunityId(page, ctx)).resolves.toBe("community-1");
    const reload = log.indexOf("goto");
    expect(log.slice(reload - 2, reload)).toEqual(PAUSE);
    expect(log.slice(-2)).toEqual(PAUSE);
  });

  it("does the same before it opens Users & Roles", async () => {
    const { page, log } = fakePage();
    await inviteReader(
      page,
      withInvitation(),
      "reader@inbox.staging.example.test",
      formData("abcdefgh"),
    );
    expect(log.slice(0, 2)).toEqual(PAUSE);
  });
});

describe("the enquiries screen", () => {
  it("leaves the open enquiry by its own button, as the nav keeps a detail open", async () => {
    const { page, log } = fakePage();
    // The fake shows the child's details, so the steps end at their own check.
    await openChildAsAdmin(page, withInvitation(), "ENQ-0001", formData("abcdefgh")).catch(
      () => undefined,
    );
    expect(log.slice(0, 2)).toEqual([
      'click role(button,"Back to enquiries",exact)',
      'waitFor role(heading,"Enquiries",exact)',
    ]);
  });
});

describe("adding a child", () => {
  it("listens for the family's read only once the form is filled, so no earlier read is taken", async () => {
    const { page, log } = fakePage();
    const family = { minors: { children: [{ personId: "person-1" }] } };
    page.waitForResponse = (async () => {
      log.push("waitForResponse");
      return { json: async () => family };
    }) as never;
    await expect(addChild(page, "abcdefgh")).resolves.toBe("person-1");
    const save = log.indexOf('click role(button,"Save minor",exact)');
    expect(save).toBeGreaterThan(-1);
    expect(log[save - 1]).toBe("waitForResponse");
  });
});
