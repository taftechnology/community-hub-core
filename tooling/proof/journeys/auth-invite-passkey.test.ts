import { describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({ readMessage: async () => "123456" }));
vi.mock("../src/passkey.js", () => ({
  addVirtualPasskey: async () => ({ export: async () => [], remove: async () => undefined }),
}));

import { authInvitePasskey } from "./auth-invite-passkey.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage, type FakeOptions } from "./lib/fake-page.js";

const ACCEPT = 'role(button,"Accept invitation",exact)';
const FIELD = 'fill label("Invitation code",exact)';
const PATH = "/v1/invitations/accept";

function journeyRun(flip: FakeOptions = {}, resumed = false) {
  const fake = fakePage({
    onClick: {
      [ACCEPT]: () => fake.setUrl("https://admin.example.test/settings/users"),
      'role(menuitem,"Sign out",exact)': () => fake.setUrl("https://admin.example.test/sign-in"),
    },
    answers: {
      "/v1/auth/second-factor/totp/start": {
        body: { secret: "FAKESECRET", otpauthUri: "otpauth://totp/x" },
      },
      "/v1/auth/second-factor/totp/confirm": { body: { backupCodes: ["AAAABBBBCCCC"] } },
      [PATH]: [{ status: 403 }, {}],
    },
    ...flip,
  });
  const ctx = fakeContext();
  if (resumed) {
    ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
  }
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
  return { ...fake, run: () => authInvitePasskey.run(fake.page, ctx) };
}

describe("auth-invite-passkey", () => {
  it("is refused with an empty field and with a wrong code, then accepts with the right one", async () => {
    const { run, log } = journeyRun();
    await run();
    const accepts = log.flatMap((entry, at) => (entry === `click ${ACCEPT}` ? [at] : []));
    expect(accepts).toHaveLength(3);
    const fills = log.flatMap((entry, at) => (entry === FIELD ? [at] : []));
    // Nothing is typed before the first press; the wrong code, then the right one.
    expect(fills).toHaveLength(2);
    expect(fills[0]).toBeGreaterThan(accepts[0] ?? Infinity);
    expect(fills[1]).toBeGreaterThan(accepts[1] ?? Infinity);
    expect(log.join("\n")).toContain('waitFor text("Enter the invitation code.",exact) > first');
  });

  it("fails if the empty field sends the invitation", async () => {
    const { run } = journeyRun({ requestsOnClick: { [ACCEPT]: [PATH] } });
    await expect(run()).rejects.toThrow("with no code");
  });

  it("fails if a wrong code is accepted", async () => {
    const { run } = journeyRun({
      answers: {
        "/v1/auth/second-factor/totp/start": {
          body: { secret: "FAKESECRET", otpauthUri: "otpauth://totp/x" },
        },
        "/v1/auth/second-factor/totp/confirm": { body: { backupCodes: ["AAAABBBBCCCC"] } },
        [PATH]: {},
      },
    });
    await expect(run()).rejects.toThrow("wrong invitation code");
  });

  it("on a resume that had already accepted, takes the 404 and goes on", async () => {
    const { run, log } = journeyRun({ answers: { [PATH]: { status: 404 } } }, true);
    await run();
    expect(log.filter((entry) => entry === `click ${ACCEPT}`)).toHaveLength(2);
  });
});
