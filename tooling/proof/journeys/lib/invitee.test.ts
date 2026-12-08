import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../../src/capture.js", () => ({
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

import { refusedKinds } from "../../src/filter.js";
import { fakeContext } from "./fake-context.js";
import { fakePage } from "./fake-page.js";
import { startAsInvitee } from "./invitee.js";
import { inviteUsers, openInvitation } from "./invite.js";

const ACCEPT = 'role(button,"Accept invitation",exact)';
const READY_LINK = 'role(navigation,"Admin",exact) > role(link) > first';
const CONTINUE = 'role(button,"Continue",exact)';

function contextWithInvitation() {
  const ctx = fakeContext();
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  return ctx;
}

/** A page that moves to Users & Roles when Accept is clicked, as the admin does once it is answered. */
function inviteePage() {
  const fake: { setUrl?: (url: string) => void } = {};
  const result = fakePage({
    onClick: { [ACCEPT]: () => fake.setUrl?.("https://admin.example.test/settings/users") },
  });
  fake.setUrl = result.setUrl;
  return result;
}

describe("startAsInvitee", () => {
  it("accepts only after the two-step set-up is finished, as the admin shows the button last", async () => {
    const { page, log } = inviteePage();
    await startAsInvitee(page, contextWithInvitation());
    const accept = log.indexOf(`click ${ACCEPT}`);
    expect(accept).toBeGreaterThan(-1);
    expect(log.indexOf(`click ${CONTINUE}`)).toBeLessThan(accept);
    expect(log.indexOf('click role(button,"Verify",exact)')).toBeLessThan(
      log.indexOf('click role(button,"Use an authenticator app",exact)'),
    );
  });

  it("picks the community after accepting, never before", async () => {
    const { page, log } = inviteePage();
    await startAsInvitee(page, contextWithInvitation());
    const set = log.indexOf(`waitFor ${READY_LINK}`);
    expect(set).toBeGreaterThan(-1);
    expect(log.indexOf(`click ${ACCEPT}`)).toBeLessThan(set);
  });

  it("does not pick the community until the page reaches the screen shown after accepting", async () => {
    const { page, log } = inviteePage();
    await startAsInvitee(page, contextWithInvitation());
    const wait = log.indexOf("waitForURL");
    const set = log.indexOf(`waitFor ${READY_LINK}`);
    expect(wait).toBeGreaterThan(log.indexOf(`click ${ACCEPT}`));
    expect(wait).toBeLessThan(set);
  });
});

describe("startAsInvitee on a resume", () => {
  it("signs in with the saved authenticator secret and does not open or accept an invitation", async () => {
    const { page, log } = fakePage();
    const ctx = fakeContext();
    ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
    await startAsInvitee(page, ctx);
    expect(log).not.toContain(`click ${ACCEPT}`);
    expect(log).not.toContain("reload");
    expect(log).not.toContain('click role(button,"Use an authenticator app",exact)');
    expect(log).toContain('click role(button,"Verify",exact)');
    expect(log).toContain('click role(button,"Confirm",exact)');
  });
});

describe("openInvitation", () => {
  it("opens the admin root with the fragment in one navigation, with no reload that could abort the shell's import", async () => {
    const { page, log } = fakePage();
    await openInvitation(page, contextWithInvitation());
    expect(log).toEqual(["goto"]);
    expect(page.url()).toBe("https://admin.example.test/#invite=abc-DEF_123");
  });

  it("keeps the invitation token out of output", async () => {
    const ctx = contextWithInvitation();
    await openInvitation(fakePage().page, ctx);
    expect(refusedKinds("#invite=abc-DEF_123").length).toBeGreaterThan(0);
    expect(refusedKinds("abc-DEF_123").length).toBeGreaterThan(0);
  });

  it("refuses an invitation that is not the product's own fragment", async () => {
    const ctx = fakeContext();
    ctx.store.setSecret(ctx.email, "inviteLink", "#invite=a/b");
    await expect(openInvitation(fakePage().page, ctx)).rejects.toThrow("no usable invitation");
  });
});

describe("inviteUsers", () => {
  it("fills Email and Role inside the Invite user panel, not the grant panel's second Role field", async () => {
    const { page, log } = fakePage();
    const ctx = fakeContext({
      invitees: [{ email: "proof-staff-abcdefgh@inbox.staging.example.test", role: "staff" }],
    } as never);
    await inviteUsers(page, ctx);
    const panel = "css(#invite-user)";
    expect(log).toContain(`fill ${panel} > label("Email",exact)`);
    expect(log).toContain(`select ${panel} > label("Role",exact)`);
    expect(log).toContain(`click ${panel} > role(button,"Send invitation",exact)`);
  });

  it("waits for the success message that names the invited address, not any status on the screen", async () => {
    const { page, log } = fakePage();
    const ctx = fakeContext({
      invitees: [{ email: "proof-staff-abcdefgh@inbox.staging.example.test", role: "staff" }],
    } as never);
    await inviteUsers(page, ctx);
    expect(
      log.some((e) => e.startsWith('waitFor role(status) > filter("Invitation sent to ')),
    ).toBe(true);
  });
});
