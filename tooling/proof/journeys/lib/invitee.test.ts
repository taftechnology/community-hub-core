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
import { fakePage, INVITATION_CODE } from "./fake-page.js";
import { startAsInvitee } from "./invitee.js";
import { acceptInvitation, inviteUsers, openInvitation } from "./invite.js";

const ACCEPT = 'role(button,"Accept invitation",exact)';
const READY_LINK = 'role(navigation,"Admin",exact) > role(link) > first';
const CONTINUE = 'role(button,"Continue",exact)';
const DIALOG = 'role(dialog,"Invitation code",exact)';
const CODE_SHOWN = `${DIALOG} > role(group,"Invitation code",exact)`;
const DONE = `${DIALOG} > role(button,"Done",exact)`;
const CODE_FIELD = 'label("Invitation code",exact)';

const INVITE_CODE = INVITATION_CODE;
const INVITED = "proof-staff-abcdefgh@inbox.staging.example.test";

function inviting(texts: Record<string, string> = {}) {
  const ctx = fakeContext({ invitees: [{ email: INVITED, role: "staff" }] } as never);
  return { ...fakePage({ texts }), ctx };
}

function contextWithInvitation() {
  const ctx = fakeContext();
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(ctx.email, "inviteCode", INVITE_CODE);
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

  it("types the invitation code before accepting", async () => {
    const { page, log } = inviteePage();
    await startAsInvitee(page, contextWithInvitation());
    const fill = log.indexOf(`fill ${CODE_FIELD}`);
    expect(fill).toBeGreaterThan(-1);
    expect(fill).toBeLessThan(log.indexOf(`click ${ACCEPT}`));
  });

  it("with no invitation code, fails with a clear message before it opens anything", async () => {
    const { page, log } = inviteePage();
    const ctx = fakeContext();
    ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
    await expect(startAsInvitee(page, ctx)).rejects.toThrow(
      /^this identity has no invitation code$/,
    );
    expect(log).toEqual([]);
    await expect(acceptInvitation(page, ctx)).rejects.toThrow(
      /^this identity has no invitation code$/,
    );
    expect(log).toEqual([]);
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
    const { page, log, ctx } = inviting();
    await inviteUsers(page, ctx);
    const panel = "css(#invite-user)";
    expect(log).toContain(`fill ${panel} > label("Email",exact)`);
    expect(log).toContain(`select ${panel} > label("Role",exact)`);
    expect(log).toContain(`click ${panel} > role(button,"Send invitation",exact)`);
  });

  it("waits for the success message that names the invited address, not any status on the screen", async () => {
    const { page, log, ctx } = inviting();
    await inviteUsers(page, ctx);
    expect(
      log.some((e) => e.startsWith('waitFor role(status) > filter("Invitation sent to ')),
    ).toBe(true);
  });

  it("keeps the code from the dialog, then closes it before waiting for the status", async () => {
    const { page, log, ctx } = inviting();
    await inviteUsers(page, ctx);
    expect(ctx.store.getSecret(INVITED, "inviteCode")).toBe(INVITE_CODE);
    const read = log.indexOf(`read ${CODE_SHOWN}`);
    const closed = log.indexOf(`click ${DONE}`);
    expect(read).toBeGreaterThan(-1);
    expect(closed).toBeGreaterThan(read);
    expect(log.findIndex((e) => e.startsWith("waitFor role(status)"))).toBeGreaterThan(closed);
    expect(refusedKinds(`x ${INVITE_CODE} y`)).toContain("secret-value");
  });

  it("fails without repeating what it read when the dialog shows no code", async () => {
    const { page, ctx } = inviting({ [CODE_SHOWN]: "not a code" });
    await expect(inviteUsers(page, ctx)).rejects.toThrow(/^the invitation dialog showed no code$/);
    expect(ctx.store.getSecret(INVITED, "inviteCode")).toBeUndefined();
  });
});
