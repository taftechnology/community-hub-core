import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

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
