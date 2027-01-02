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

import { clearKnownValues, refusedKinds } from "../../src/filter.js";
import { fakeContext } from "./fake-context.js";
import { acceptAnswer, fakePage, INVITATION_CODE } from "./fake-page.js";
import { startAsInvitee } from "./invitee.js";
import { acceptInvitation, inviteUsers, openInvitation } from "./invite.js";

const ACCEPT = 'role(button,"Accept invitation",exact)';
const READY_LINK = 'role(navigation,"Admin",exact) > role(link) > first';
const CONTINUE = 'role(button,"Continue",exact)';
const DIALOG = 'role(dialog,"Invitation code",exact)';
const CODE_SHOWN = `${DIALOG} > role(group,"Invitation code",exact)`;
const DONE = `${DIALOG} > role(button,"Done",exact)`;
const CODE_FIELD = 'label("Invitation code",exact)';
const USERS_NAV = 'css(nav) > text("Users & Roles",exact)';
const USERS_URL = "https://admin.example.test/settings/users";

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

/** An identity whose authenticator was set up before the run stopped, its invitation still saved. */
function resumedWithInvitation() {
  const ctx = contextWithInvitation();
  ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  return ctx;
}

/**
 * A page whose accept request is answered when Accept is clicked, to a wait that began before the
 * click. On success it moves to Users & Roles, as the admin does; else only the nav moves it there.
 */
function inviteePage(acceptStatus = 200, counts: Record<string, number> = {}) {
  let deliver: () => void = () => undefined;
  const fake: { setUrl?: (url: string) => void } = {};
  const result = fakePage({
    counts,
    onClick: {
      [ACCEPT]: () => {
        deliver();
        if (acceptStatus < 300) {
          fake.setUrl?.(USERS_URL);
        }
      },
      [USERS_NAV]: () => fake.setUrl?.(USERS_URL),
    },
  });
  Object.assign(result.page, {
    waitForResponse: (matches: (response: unknown) => boolean) =>
      new Promise((resolve) => {
        // The browser's preflight has the same path and is answered first.
        const answers = [acceptAnswer(204, "OPTIONS"), acceptAnswer(acceptStatus)];
        deliver = () => resolve(answers.find(matches));
      }),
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

  it("drops the link and the code once the accept request has succeeded", async () => {
    const { page, log } = inviteePage();
    const ctx = contextWithInvitation();
    await startAsInvitee(page, ctx);
    expect(log).toContain(`click ${ACCEPT}`);
    expect(ctx.store.getSecret(ctx.email, "inviteLink")).toBeUndefined();
    expect(ctx.store.getSecret(ctx.email, "inviteCode")).toBeUndefined();
  });

  it.each([403, 404])(
    "keeps the link and the code when a first accept answers %i, and names only the status",
    async (status) => {
      const { page, log } = inviteePage(status);
      const ctx = contextWithInvitation();
      await expect(startAsInvitee(page, ctx)).rejects.toThrow(
        new RegExp(`^the accept request answered ${String(status)}$`),
      );
      expect(ctx.store.getSecret(ctx.email, "inviteLink")).toBe("#invite=abc-DEF_123");
      expect(ctx.store.getSecret(ctx.email, "inviteCode")).toBe(INVITE_CODE);
      expect(log).not.toContain(`waitFor ${READY_LINK}`);
    },
  );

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

describe("startAsInvitee on a resume before the invitation was accepted", () => {
  it("opens the invitation, signs in with the email code and the authenticator, and accepts", async () => {
    const { page, log } = inviteePage();
    const ctx = resumedWithInvitation();
    await startAsInvitee(page, ctx);
    expect(page.url()).toBe(USERS_URL);
    expect(log[0]).toBe("goto");
    const verify = log.indexOf('click role(button,"Verify",exact)');
    const confirm = log.indexOf('click role(button,"Confirm",exact)');
    const accept = log.indexOf(`click ${ACCEPT}`);
    expect(verify).toBeGreaterThan(-1);
    expect(confirm).toBeGreaterThan(verify);
    expect(accept).toBeGreaterThan(confirm);
    expect(log).not.toContain('click role(button,"Use an authenticator app",exact)');
    expect(ctx.store.getSecret(ctx.email, "inviteLink")).toBeUndefined();
  });
});

describe("startAsInvitee on a resume after the invitation was accepted", () => {
  it("drops the link and the code on a 404, opens Users & Roles and picks the community", async () => {
    const { page, log } = inviteePage(404);
    const ctx = resumedWithInvitation();
    await startAsInvitee(page, ctx);
    expect(ctx.store.getSecret(ctx.email, "inviteLink")).toBeUndefined();
    expect(ctx.store.getSecret(ctx.email, "inviteCode")).toBeUndefined();
    expect(page.url()).toBe(USERS_URL);
    const nav = log.indexOf(`click ${USERS_NAV}`);
    expect(nav).toBeGreaterThan(log.indexOf(`click ${ACCEPT}`));
    expect(log.indexOf(`waitFor ${READY_LINK}`)).toBeGreaterThan(nav);
  });

  it("still fails on any other refusal, keeping the link and the code", async () => {
    const { page } = inviteePage(403);
    const ctx = resumedWithInvitation();
    await expect(startAsInvitee(page, ctx)).rejects.toThrow(/^the accept request answered 403$/);
    expect(ctx.store.getSecret(ctx.email, "inviteLink")).toBe("#invite=abc-DEF_123");
    expect(ctx.store.getSecret(ctx.email, "inviteCode")).toBe(INVITE_CODE);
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

  it("registers the code with the output filter before it clicks Done", async () => {
    clearKnownValues();
    let atDone: readonly string[] = [];
    const ctx = fakeContext({ invitees: [{ email: INVITED, role: "staff" }] } as never);
    const { page } = fakePage({
      onClick: {
        [DONE]: () => {
          atDone = refusedKinds(`x ${INVITE_CODE} y`);
        },
      },
    });
    await inviteUsers(page, ctx);
    expect(atDone).toContain("secret-value");
  });

  it("fails without repeating what it read when the dialog shows no code", async () => {
    const { page, ctx } = inviting({ [CODE_SHOWN]: "not a code" });
    await expect(inviteUsers(page, ctx)).rejects.toThrow(/^the invitation dialog showed no code$/);
    expect(ctx.store.getSecret(INVITED, "inviteCode")).toBeUndefined();
  });
});

describe("one staff user shared by several journeys", () => {
  const SEND = 'click role(button,"Send code",exact)';
  const SET_UP = 'click role(button,"Use an authenticator app",exact)';
  const SETUP_HEADING = 'role(heading,"Set up two-step sign-in",exact)';
  const clicked = (log: readonly string[], entry: string) =>
    log.filter((line) => line === entry).length;

  it("accepts once; the next journey signs in with a code and the saved authenticator", async () => {
    const first = inviteePage();
    const ctx = contextWithInvitation();
    await startAsInvitee(first.page, ctx);
    expect(clicked(first.log, `click ${ACCEPT}`)).toBe(1);

    const second = fakePage();
    second.setUrl(USERS_URL);
    await startAsInvitee(second.page, ctx);
    expect(clicked(second.log, `click ${ACCEPT}`)).toBe(0);
    expect(clicked(second.log, SEND)).toBe(1);
    expect(second.log).toContain('fill label("Authenticator code")');
    expect(clicked(second.log, SET_UP)).toBe(0);
  });

  it("accepts after a journey that stopped with the authenticator confirmed and no accept", async () => {
    const next = inviteePage();
    await startAsInvitee(next.page, resumedWithInvitation());
    expect(clicked(next.log, SET_UP)).toBe(0);
    expect(clicked(next.log, `click ${ACCEPT}`)).toBe(1);
  });

  it("sets up again after a journey that stopped before the authenticator was confirmed", async () => {
    // The account has no second step, so the admin asks for the set-up, not for a code.
    const next = inviteePage(200, { [SETUP_HEADING]: 1 });
    await startAsInvitee(next.page, resumedWithInvitation());
    expect(clicked(next.log, SET_UP)).toBe(1);
    expect(clicked(next.log, `click ${ACCEPT}`)).toBe(1);
  });

  it("accepts after a journey that stopped before it signed in", async () => {
    const next = inviteePage();
    await startAsInvitee(next.page, contextWithInvitation());
    expect(clicked(next.log, SET_UP)).toBe(1);
    expect(clicked(next.log, `click ${ACCEPT}`)).toBe(1);
  });
});
