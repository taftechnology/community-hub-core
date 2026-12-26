import type { Response } from "@playwright/test";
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
    store: { setBackupCodes(email: string, codes: string[]): void },
    email: string,
    act: () => Promise<void>,
  ) => {
    store.setBackupCodes(email, ["AAAA-BBBB", "CCCC-DDDD"]);
    await act();
  },
}));

import { authBackup } from "./auth-backup.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage } from "./lib/fake-page.js";

const click = (role: string, name: string) => `click role(${role},"${name}",exact)`;
const ACCEPT = click("button", "Accept invitation");
const ACCOUNT = click("button", "Account");
const USERS_CALLS = [
  "/v1/access/grants/list",
  "/v1/access/users/list",
  "/v1/access/invitations/list",
];

/** Runs the journey with every response held, noting which API paths each wait asks for. */
function heldRun(resumed: boolean) {
  const fake: { setUrl?: (url: string) => void } = {};
  const result = fakePage({
    holdResponses: true,
    onClick: {
      'role(button,"Accept invitation",exact)': () =>
        fake.setUrl?.("https://admin.example.test/settings/users"),
      'role(menuitem,"Sign out",exact)': () => fake.setUrl?.("https://admin.example.test/sign-in"),
    },
  });
  fake.setUrl = result.setUrl;
  const waited: string[] = [];
  const original = result.page.waitForResponse.bind(result.page);
  result.page.waitForResponse = ((matches: (response: Response) => boolean, options) => {
    for (const path of USERS_CALLS) {
      if (matches({ url: () => `https://api.example.test${path}` } as Response)) waited.push(path);
    }
    return original(matches, options);
  }) as typeof result.page.waitForResponse;
  const ctx = fakeContext();
  if (resumed) {
    ctx.store.setSecret(ctx.email, "totpSecret", "FAKESECRET");
    ctx.store.setBackupCodes(ctx.email, ["AAAA-BBBB", "CCCC-DDDD"]);
  } else {
    ctx.store.setSecret(ctx.email, "inviteLink", "#invite=abc-DEF_123");
    ctx.store.setSecret(ctx.email, "inviteCode", INVITATION_CODE);
  }
  const run = authBackup.run(result.page, ctx);
  return { ...result, waited, run };
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("auth-backup", () => {
  it("does not sign out until the Users & Roles lists have been answered", async () => {
    const { log, waited, held, release, run } = heldRun(false);
    await pause();
    expect(log).toContain(ACCEPT);
    expect(waited).toEqual(USERS_CALLS);
    expect(held()).toBe(USERS_CALLS.length);
    expect(log).not.toContain(ACCOUNT);
    release();
    await run;
    expect(log).toContain(click("menuitem", "Sign out"));
  });

  it("on a resume, opens Users & Roles and waits for it before signing out", async () => {
    const { log, waited, release, run } = heldRun(true);
    await pause();
    expect(waited).toEqual(USERS_CALLS);
    expect(log.some((entry) => entry.includes('"Users & Roles"'))).toBe(true);
    expect(log).not.toContain(click("menuitem", "Sign out"));
    release();
    await run;
    expect(log).toContain(click("menuitem", "Sign out"));
  });
});
