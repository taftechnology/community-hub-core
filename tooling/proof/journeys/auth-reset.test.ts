import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/inbox.js", () => ({
  readMessage: async (_inbox: unknown, wanted: { kind: string }) =>
    wanted.kind === "invitation" ? "#invite=abc-DEF_123" : "123456",
}));
vi.mock("../src/passkey.js", () => ({
  addVirtualPasskey: async () => ({ export: async () => [], remove: async () => undefined }),
}));

import { clearKnownValues, refusedKinds } from "../src/filter.js";
import { stagingTarget, type SendRequest } from "../src/target.js";
import { authReset, colleagueAddress } from "./auth-reset.js";
import { fakeContext } from "./lib/fake-context.js";
import { fakePage, type FakeOptions } from "./lib/fake-page.js";

// Made of parts, so no whole code is written in the source.
const SETUP_CODE = ["QRST", "UVWX", "YZ23", "4567"].join("-");
const OLD_CODES = ["AAAABBBBCCCC", "DDDDEEEEFFFF"];
const NEW_CODES = ["GGGGHHHHJJJJ", "KKKKMMMMNNNN"];
const TOKEN = "half-signed-in-token-made-up";

const click = (role: string, name: string) => `click role(${role},"${name}",exact)`;
const RESET_DIALOG =
  'role(dialog,"Reset two-factor?",exact) > role(button,"Reset two-factor",exact)';
const CODE_GROUP = 'role(dialog,"Set-up code",exact) > role(group,"Set-up code",exact)';

interface Flip {
  admin?: FakeOptions;
  colleague?: FakeOptions;
  /** What the service answers the start call made without a set-up code. */
  startWithoutCode?: number;
  /** What `user.name` in the passkey's options says. */
  passkeyName?: string;
}

function journeyRun(flip: Flip = {}) {
  const ctx = fakeContext();
  const colleague = colleagueAddress(ctx.email, ctx.tryId);
  const sends: { request: SendRequest; tokenKnown: boolean }[] = [];
  ctx.target = {
    ...stagingTarget,
    send: async (request) => {
      sends.push({ request, tokenKnown: refusedKinds(TOKEN).includes("secret-value") });
      // The first call is the one without the code; the second, the control, comes after it.
      return { status: sends.length === 1 ? (flip.startWithoutCode ?? 403) : 200, text: "" };
    },
  };

  const answers = {
    "/v1/auth/second-factor/totp/start": {
      body: { secret: "FAKESECRET", otpauthUri: "otpauth://totp/x" },
    },
    "/v1/auth/second-factor/totp/confirm": { body: { backupCodes: OLD_CODES } },
  };
  const second = fakePage({
    ...flip.colleague,
    onClick: {
      'role(button,"Accept invitation",exact)': () =>
        second.setUrl("https://admin.example.test/settings/users"),
      'role(menuitem,"Sign out",exact)': () => second.setUrl("https://admin.example.test/sign-in"),
    },
    answers: {
      ...answers,
      "/v1/auth/passkey/register/options": {
        body: { user: { name: flip.passkeyName ?? colleague } },
      },
      "/v1/auth/second-factor/passkeys/remove": { status: 204 },
      "/v1/auth/second-factor/totp/remove": { status: 409 },
      "/v1/auth/second-factor/backup-codes": { body: { backupCodes: NEW_CODES } },
      "/v1/auth/second-factor/verify": { status: 401 },
      "/v1/auth/email-otp/verify": { body: { accessToken: TOKEN } },
      ...flip.colleague?.answers,
    },
  });
  let registeredAtDone = false;
  const admin = fakePage({
    second: second.page,
    ...flip.admin,
    texts: { [CODE_GROUP]: SETUP_CODE },
    onClick: {
      'role(button,"Accept invitation",exact)': () =>
        admin.setUrl("https://admin.example.test/settings/users"),
      'role(dialog,"Set-up code",exact) > role(button,"Done",exact)': () => {
        registeredAtDone = refusedKinds(SETUP_CODE).includes("secret-value");
      },
    },
    answers: { ...answers, "/v1/access/second-factor/reset": {}, ...flip.admin?.answers },
  });
  ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(ctx.email, "inviteCode", "AAAA-BBBB-CCCC-DDDD");
  return {
    ctx,
    colleague,
    sends,
    admin,
    second,
    registeredAtDone: () => registeredAtDone,
    run: () => authReset.run(admin.page, ctx),
  };
}

describe("auth-reset", () => {
  beforeEach(() => clearKnownValues());

  it("removes a factor, makes new codes, is reset by the admin and sets up again with the code", async () => {
    const { run, admin, second, ctx, colleague, sends } = journeyRun();
    await run();
    const adminLog = admin.log.join("\n");
    expect(adminLog).toContain('select css(#invite-user) > label("Role",exact)');
    expect(adminLog).toContain(`click ${RESET_DIALOG}`);
    const log = second.log.join("\n");
    for (const step of [
      click("button", "Add a passkey"),
      click("button", "Remove passkey 1"),
      click("button", "Remove authenticator app"),
      click("button", "Make new backup codes"),
      click("button", "Use a backup code"),
      'fill label("Set-up code")',
      click("button", "Use an authenticator app"),
    ]) {
      expect(log).toContain(step);
    }
    // The set-up code is typed before the way to set up is chosen.
    expect(log.indexOf('fill label("Set-up code")')).toBeLessThan(
      log.lastIndexOf(click("button", "Use an authenticator app")),
    );
    expect(ctx.store.getSecret(colleague, "setupCode")).toBe(SETUP_CODE);
    expect(sends.map((sent) => sent.request.url)).toEqual(
      Array(2).fill("https://auth.au.staging.example.test/v1/auth/second-factor/totp/start"),
    );
    expect(sends[0]?.request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(ctx.checks).toMatchObject({ colleagueConsole: 0, colleagueRequests: 0 });
  });

  it("registers the set-up code, the backup codes and the token when it reads them", async () => {
    const { run, sends, registeredAtDone } = journeyRun();
    await run();
    expect(registeredAtDone()).toBe(true);
    expect(sends[0]?.tokenKnown).toBe(true);
    for (const code of [SETUP_CODE, ...OLD_CODES, ...NEW_CODES]) {
      expect(refusedKinds(code)).toContain("secret-value");
    }
  });

  it("answers the admin's own second-factor check, then reads the code", async () => {
    const { run, admin } = journeyRun({
      admin: { answers: { "/v1/access/second-factor/reset": [{ status: 403 }, {}] } },
    });
    await run();
    expect(admin.log.join("\n")).toContain('fill label("Authenticator code",exact)');
  });

  it("fails if the set-up screen is offered without the code", async () => {
    const { run } = journeyRun({
      colleague: { counts: { 'role(button,"Use an authenticator app",exact)': 1 } },
    });
    await expect(run()).rejects.toThrow("without the set-up code");
  });

  it("fails if the service starts a set-up without the code", async () => {
    const { run } = journeyRun({ startWithoutCode: 200 });
    await expect(run()).rejects.toThrow("without the set-up code");
  });

  it("fails if a backup code from before the new ones is taken", async () => {
    const { run } = journeyRun({
      colleague: { answers: { "/v1/auth/second-factor/verify": {} } },
    });
    await expect(run()).rejects.toThrow("old backup code");
  });

  it("fails if the last factor can be removed", async () => {
    const { run } = journeyRun({
      colleague: { answers: { "/v1/auth/second-factor/totp/remove": { status: 204 } } },
    });
    await expect(run()).rejects.toThrow("last factor");
  });

  it("fails if the passkey is not named by the person's own address", async () => {
    const { run } = journeyRun({ passkeyName: "Someone Else" });
    await expect(run()).rejects.toThrow("own email address");
  });

  it("is an Organisation Admin's journey, with one code for them and three for the colleague", () => {
    expect(authReset.role).toBe("org_admin");
    expect(authReset.emailCodeBudget).toBe(4);
    // A resume invites a colleague at a new address, so only the admin's own starts are waited for.
    expect(
      authReset.resumeStarts?.({ email: "a@b.test", ownerEmail: "o@b.test" } as never),
    ).toEqual([{ address: "a@b.test", starts: 1 }]);
  });
});
