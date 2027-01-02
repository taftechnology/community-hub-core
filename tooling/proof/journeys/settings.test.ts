import { describe, expect, it, vi } from "vitest";

const reads: { recipient: string; kind: string }[] = [];
vi.mock("../src/inbox.js", () => ({
  readMessage: async (_source: unknown, want: { recipient: string; kind: string }) => {
    reads.push(want);
    return "12345678";
  },
}));
vi.mock("../src/capture.js", () => ({
  captureTotpStart: async (
    _page: unknown,
    store: { setSecret(email: string, name: "totpSecret", value: string): void },
    email: string,
    act: () => Promise<void>,
  ) => {
    await act();
    store.setSecret(email, "totpSecret", "FAKESECRET");
  },
  captureBackupCodes: async (
    _page: unknown,
    _store: unknown,
    _email: string,
    act: () => Promise<void>,
  ) => act(),
}));

import { describeError } from "../src/out.js";
import { settings } from "./settings.js";
import { fakeContext } from "./lib/fake-context.js";
import { INVITATION_CODE, fakePage, type FakeOptions } from "./lib/fake-page.js";

const USER = "proof-test-abcdefgh@inbox.staging.example.test";
const NEW_USER = "proof-test-abcdefgh-new@inbox.staging.example.test";
const OWNER = "proof-owner-abcdefgh@inbox.staging.example.test";

interface Setup {
  user?: FakeOptions;
  owner?: FakeOptions;
  /** Where the admin takes a signed-out visitor after they sign in. */
  landsOn?: string;
}

function setup({ user, owner, landsOn = "/settings/general" }: Setup = {}) {
  reads.length = 0;
  const theOwner = fakePage(owner);
  const theUser = fakePage({ ...user, second: theOwner.page });
  const paths: string[] = [];
  // The fake's address never moves by itself, so each wait is answered from the order the admin
  // goes in: the accept screen, the sign-out, the redirect of the signed-out visit, the return.
  const goesTo = ["/settings/users", "/sign-in", "/sign-in", landsOn];
  theUser.page.waitForURL = async (matches) => {
    const path = goesTo[paths.length] ?? "/nowhere";
    paths.push(path);
    if (!(matches as (url: URL) => boolean)(new URL(`https://admin.example.test${path}`))) {
      throw new Error(`the page went to ${path}`);
    }
  };
  const ctx = fakeContext({ email: USER, ownerEmail: OWNER });
  const starts: (string | undefined)[] = [];
  ctx.startEmailCode = (address) => void starts.push(address ?? ctx.email);
  ctx.store.setSecret(USER, "inviteLink", "#invite=abc-DEF_123");
  ctx.store.setSecret(USER, "inviteCode", INVITATION_CODE);
  ctx.store.setSecret(OWNER, "totpSecret", "FAKESECRET");
  ctx.totp = { next: async () => "123456" };
  return { user: theUser, owner: theOwner, ctx, starts, paths };
}

/** Each entry is found after the one before it. */
function inOrder(log: readonly string[], entries: readonly (string | RegExp)[]): void {
  let from = 0;
  for (const entry of entries) {
    const at = log.findIndex(
      (line, index) =>
        index >= from && (typeof entry === "string" ? line === entry : entry.test(line)),
    );
    expect(at, `${String(entry)} after position ${String(from)}`).toBeGreaterThanOrEqual(0);
    from = at + 1;
  }
}

const click = (name: string) => `click role(button,"${name}",exact)`;

describe("settings", () => {
  it("is a Community Admin journey with four email codes that needs the plan", () => {
    expect(settings).toMatchObject({
      name: "settings",
      role: "community_admin",
      needs: "billing-checkout",
      emailCodeBudget: 4,
    });
  });

  it("sends three codes to its own user and one to the owner", async () => {
    const { user, ctx, starts } = setup();
    await settings.run(user.page, ctx);
    expect(starts).toEqual([USER, NEW_USER, NEW_USER, OWNER]);
    expect(reads.map(({ recipient, kind }) => [recipient, kind])).toEqual([
      [USER, "sign-in"],
      [NEW_USER, "email-change"],
      [NEW_USER, "sign-in"],
      [OWNER, "sign-in"],
    ]);
  });

  it("does the user's own screens, signs out everywhere and comes back to the page asked for", async () => {
    const { user, ctx, paths } = setup();
    await settings.run(user.page, ctx);
    inOrder(user.log, [
      click("Accept invitation"),
      click("Publish event"),
      'waitFor text("Times in Australia/Darwin",exact) > first',
      'waitFor role(heading,"Dashboard",exact)',
      click("Confirm email"),
      click("Sign out of all devices"),
      click("Sign out everywhere"),
      "goto",
      click("Verify"),
    ]);
    expect(paths.slice(-2)).toEqual(["/sign-in", "/settings/general"]);
    expect(user.log).toContain("context closed");
  });

  it("has the owner change the role, deactivate, reactivate and remove that user", async () => {
    const { user, owner, ctx } = setup();
    await settings.run(user.page, ctx);
    inOrder(owner.log, [
      /click .*role\(button,"Grant",exact\)$/,
      /click role\(button,"Revoke Community Admin from [^"]+",exact\)$/,
      /waitFor .*text\(\/\^Last sign-in/,
      click("Deactivate"),
      click("Reactivate").replace("button", "menuitem"),
      'click role(menuitem,"Remove from organisation",exact)',
      click("Confirm"),
      click("Remove"),
    ]);
    // The user's refused request comes between the deactivation and the end.
    expect(user.log).toContain('waitFor text("You cannot manage roles",exact) > first');
  });

  it("fails when the deactivated user's next request is let through", async () => {
    const { user, owner, ctx } = setup({
      user: {
        rejectWaitFor: (target) => target.startsWith('text("You cannot manage roles",exact)'),
      },
    });
    await expect(settings.run(user.page, ctx)).rejects.toThrow("timed out");
    expect(owner.log).not.toContain('click role(menuitem,"Reactivate",exact)');
  });

  it("fails when sign-in does not bring the visitor back to the page they asked for", async () => {
    const { user, ctx } = setup({ landsOn: "/settings/users" });
    await expect(settings.run(user.page, ctx)).rejects.toThrow("went to /settings/users");
  });

  it("allows only the refused request and the fresh-check answer", () => {
    expect(settings.allow.requests).toEqual([
      { path: "/v1/account/email/start", status: 403, method: "POST" },
      { path: "/v1/access/grants/list", status: 403, method: "POST" },
    ]);
    expect(settings.allow.console).toEqual([
      { path: "/v1/account/email/start", status: 403 },
      { path: "/v1/access/grants/list", status: 403 },
    ]);
  });
});

describe("settings, after the role change", () => {
  // The open tab still holds a Community Admin's permissions, so the Dashboard would ask for what
  // Staff is now refused. The user leaves Users & Roles for Profile Settings, which asks for none.
  it("leaves Users and Roles for Profile Settings, not the Dashboard", async () => {
    const { user, ctx } = setup();
    await settings.run(user.page, ctx);
    const after = user.log.slice(user.log.indexOf(click("Sign out everywhere")));
    expect(after).not.toContain('waitFor role(heading,"Dashboard",exact)');
    inOrder(after, [
      'click role(menuitem,"Profile Settings",exact)',
      'waitFor text("You cannot manage roles",exact) > first',
    ]);
  });
});

describe("settings, community information", () => {
  const SAVE = 'click role(button,"Save",exact)';

  it("gives the Site Title the form requires, and waits for the saved read view", async () => {
    const { user, ctx } = setup();
    await settings.run(user.page, ctx);
    const saved = user.log.findIndex((entry) => entry.endsWith(SAVE.slice(6)));
    const title = user.log.findIndex((entry) => entry.includes('label("Site Title",exact)'));
    const readView = user.log.findIndex(
      (entry, at) => at > saved && entry === 'waitFor role(button,"Edit details",exact)',
    );
    expect(title).toBeGreaterThanOrEqual(0);
    expect(saved).toBeGreaterThan(title);
    expect(readView).toBeGreaterThan(saved);
  });

  it("fails when the save is refused and the form stays open", async () => {
    const { user, ctx } = setup({
      user: { rejectWaitFor: (target) => target === 'role(button,"Edit details",exact)' },
    });
    await expect(settings.run(user.page, ctx)).rejects.toThrow("timed out");
    expect(user.log).not.toContain(click("Publish event"));
  });
});

describe("settings on a resume", () => {
  it("publishes its event under a title of this try", async () => {
    const { user, ctx } = setup();
    ctx.tryId = "abcdefghz9z";
    const filled: string[] = [];
    const byLabel = user.page.getByLabel.bind(user.page);
    user.page.getByLabel = (label, options) => {
      const found = byLabel(label, options);
      if (label === "Event title") {
        found.fill = async (value: string) => void filled.push(value);
      }
      return found;
    };
    await settings.run(user.page, ctx);
    expect(filled).toEqual(["Proof event settings abcdefghz9z"]);
  });

  /** A run resumed after the email change: there is no invitation to accept first. */
  function resumed() {
    const made = setup();
    made.ctx.store.setSecret(USER, "totpSecret", "FAKESECRET");
    made.ctx.store.setSecret(NEW_USER, "totpSecret", "FAKESECRET");
    const goesTo = ["/sign-in", "/sign-in", "/settings/general"];
    made.user.page.waitForURL = async () => void goesTo.shift();
    const keys: string[] = [];
    made.ctx.totp = {
      next: async (key) => {
        keys.push(key);
        return "123456";
      },
    };
    return { ...made, keys };
  }

  it("keeps the authenticator secret under the new address once it is confirmed", async () => {
    const { user, ctx } = setup();
    await settings.run(user.page, ctx);
    expect(ctx.store.getSecret(NEW_USER, "totpSecret")).toBe("FAKESECRET");
  });

  it("does not keep it under the new address when the change is not confirmed", async () => {
    const { user, ctx } = setup({
      user: { rejectWaitFor: (target) => target.startsWith('text("Your sign-in email is now') },
    });
    await expect(settings.run(user.page, ctx)).rejects.toThrow("timed out");
    expect(ctx.store.getSecret(NEW_USER, "totpSecret")).toBeUndefined();
  });

  it("signs in with the new address and skips the invitation and the email change", async () => {
    const { user, owner, ctx, starts, keys } = resumed();
    await settings.run(user.page, ctx);
    expect(starts).toEqual([NEW_USER, NEW_USER, OWNER]);
    expect(reads.map(({ recipient, kind }) => [recipient, kind])).toEqual([
      [NEW_USER, "sign-in"],
      [NEW_USER, "sign-in"],
      [OWNER, "sign-in"],
    ]);
    // One replay guard per secret: the user codes are all counted under the new address.
    expect(keys).toEqual([NEW_USER, NEW_USER, OWNER, OWNER]);
    for (const skipped of ["Accept invitation", "Change email", "Confirm email"]) {
      expect(user.log).not.toContain(click(skipped));
    }
    inOrder(user.log, [
      click("Publish event"),
      'waitFor role(heading,"Dashboard",exact)',
      click("Sign out everywhere"),
    ]);
    expect(owner.log).toContain('click role(menuitem,"Remove from organisation",exact)');
  });

  it("fails with one line, before any code, once the owner has changed the role", async () => {
    const first = setup();
    await settings.run(first.user.page, first.ctx);
    expect(first.ctx.store.roleChanged(USER)).toBe(true);

    const { user, ctx, starts } = resumed();
    ctx.store.markRoleChanged(USER);
    const failure = await settings.run(user.page, ctx).catch((error: unknown) => error);
    expect(describeError(failure, "settings")).toBe(
      "Error at settings: settings cannot resume after the owner changed its user: start a new run",
    );
    expect(starts).toEqual([]);
    expect(user.log).toEqual([]);
  });

  it("marks nothing when the run stops before the owner changes anything", async () => {
    const { user, ctx } = setup({
      owner: { rejectWaitFor: (target) => target.includes("Proof Staff") },
    });
    await expect(settings.run(user.page, ctx)).rejects.toThrow("timed out");
    expect(ctx.store.roleChanged(USER)).toBe(false);
  });

  it("asks a resume to wait only for the codes it will still send", () => {
    const { ctx } = setup();
    const run = { email: USER, ownerEmail: OWNER, store: ctx.store };
    expect(settings.resumeStarts?.(run)).toEqual([
      { address: USER, starts: 1 },
      { address: NEW_USER, starts: 2 },
      { address: OWNER, starts: 1 },
    ]);
    ctx.store.setSecret(NEW_USER, "totpSecret", "FAKESECRET");
    expect(settings.resumeStarts?.(run)).toEqual([
      { address: NEW_USER, starts: 2 },
      { address: OWNER, starts: 1 },
    ]);
    ctx.store.markRoleChanged(USER);
    expect(settings.resumeStarts?.(run)).toEqual([]);
  });

  it("sends the owner as many codes as it declares", async () => {
    const { user, ctx, starts } = setup();
    await settings.run(user.page, ctx);
    expect(starts.filter((address) => address === OWNER)).toHaveLength(settings.ownerStarts ?? 0);
  });
});
