import { inspect } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { clearKnownValues, refusedKinds } from "./filter.js";
import { SecretStore } from "./secrets.js";

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const BACKUP = "ABCDEFGHJKLM";
const LINK = "#invite=tokenvalue123";
const SETUP = "setup-code-value";

function filled(): SecretStore {
  const store = new SecretStore();
  store.setSecret("owner", "totpSecret", SECRET);
  store.setSecret("owner", "setupCode", SETUP);
  store.setSecret("invitee", "inviteLink", LINK);
  store.setBackupCodes("owner", [BACKUP, "NOPQRSTUVWXY"]);
  return store;
}

describe("secret store", () => {
  it("gives values back to code that asks by identity and kind", () => {
    const store = filled();
    expect(store.getSecret("owner", "totpSecret")).toBe(SECRET);
    expect(store.getSecret("nobody", "totpSecret")).toBeUndefined();
  });

  it("hands out backup codes one at a time and counts what is left", () => {
    const store = filled();
    expect(store.backupCodesLeft("owner")).toBe(2);
    expect(store.takeBackupCode("owner")).toBe(BACKUP);
    expect(store.backupCodesLeft("owner")).toBe(1);
  });

  it("shows nothing secret through JSON, String, template text or inspect", () => {
    const store = filled();
    const shown = [
      JSON.stringify(store),
      JSON.stringify({ store }),
      String(store),
      `${store.toString()}`,
      inspect(store, { depth: 10, showHidden: true }),
      JSON.stringify(Object.keys(store)),
      JSON.stringify(Object.getOwnPropertyNames(store)),
    ].join("\n");
    for (const secret of [SECRET, BACKUP, LINK, SETUP, "tokenvalue123", "owner", "invitee"]) {
      expect(shown).not.toContain(secret);
    }
  });
});

describe("secret store tells the output filter", () => {
  afterEach(() => {
    clearKnownValues();
  });

  it.each([
    ["TOTP secret", "totpSecret", "tsecretvalue77"],
    ["set-up code", "setupCode", "setup-code-value"],
    ["invitation fragment", "inviteLink", "#invite=tokenvalue123"],
    ["invitation code", "inviteCode", "invite-code-value"],
  ] as const)("registers a %s", (_name, kind, value) => {
    new SecretStore().setSecret("owner", kind, value);
    expect(refusedKinds(`fill failed for ${value}`)).toContain("secret-value");
  });

  it("registers the invitation token on its own", () => {
    new SecretStore().setSecret("invitee", "inviteLink", "#invite=tokenvalue123");
    expect(refusedKinds("link tokenvalue123 here")).toContain("secret-value");
  });

  it("registers the invitation code without its dashes too", () => {
    new SecretStore().setSecret("invitee", "inviteCode", "half1-half2");
    expect(refusedKinds("typed half1half2")).toContain("secret-value");
  });

  it("registers the set-up code without its hyphens too", () => {
    new SecretStore().setSecret("owner", "setupCode", "half3-half4");
    expect(refusedKinds("typed half3half4")).toContain("secret-value");
  });

  it("does not print an invitation code it holds", () => {
    const store = new SecretStore();
    store.setSecret("invitee", "inviteCode", "invite-code-value");
    const shown = [JSON.stringify(store), String(store), inspect(store, { depth: 10 })].join("\n");
    expect(shown).not.toContain("invite-code-value");
  });

  it("registers each backup code", () => {
    new SecretStore().setBackupCodes("owner", ["firstbackup1", "secondbackup2"]);
    expect(refusedKinds("typed firstbackup1")).toContain("secret-value");
    expect(refusedKinds("typed secondbackup2")).toContain("secret-value");
  });
});

describe("what a store hands to a saved state", () => {
  it("lists secrets, backup codes and passkeys by identity, and registers passkey keys", () => {
    const store = new SecretStore();
    store.setSecret("id", "totpSecret", "AAAA");
    store.setBackupCodes("id", ["B1", "B2"]);
    store.setPasskeys("id", [
      {
        credentialId: "c",
        isResidentCredential: true,
        privateKey: "cHJpdmF0ZS1rZXk=",
        signCount: 0,
      },
    ]);
    expect(store.exportSecrets()).toEqual([{ identity: "id", kind: "totpSecret", value: "AAAA" }]);
    expect(store.exportBackupCodes()).toEqual({ id: ["B1", "B2"] });
    expect(Object.keys(store.exportPasskeys())).toEqual(["id"]);
    expect(refusedKinds("cHJpdmF0ZS1rZXk=")).toContain("secret-value");
  });
});
