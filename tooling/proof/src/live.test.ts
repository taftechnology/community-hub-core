import { describe, expect, it } from "vitest";

import { parseRunArgs, planInvitees, runIdFromOwner } from "./live.js";
import { JOURNEYS } from "../journeys/index.js";
import { selectJourneys } from "./runner.js";

const ZONE = "staging.example.invalid";

describe("runIdFromOwner", () => {
  it("takes the run id from the provisioned owner address", () => {
    expect(runIdFromOwner(`proof-owner-abcdefgh@inbox.${ZONE}`, ZONE)).toBe("abcdefgh");
  });

  it("refuses an address outside the inbox subdomain, or not shaped for the owner", () => {
    for (const bad of [
      `proof-owner-abcdefgh@${ZONE}`,
      "proof-owner-abcdefgh@inbox.other.example.invalid",
      `someone@inbox.${ZONE}`,
      `proof-owner-ABC@inbox.${ZONE}`,
      `proof-owner-abcdefgh@inbox.${ZONE}.evil.example.invalid`,
      "",
    ]) {
      expect(() => runIdFromOwner(bad, ZONE)).toThrow();
    }
  });
});

describe("parseRunArgs", () => {
  it("reads --only and --keep", () => {
    expect(parseRunArgs(["--only", "auth-backup", "--keep"])).toEqual({
      only: "auth-backup",
      keep: true,
    });
    expect(parseRunArgs([])).toEqual({ only: undefined, keep: false });
  });

  it("refuses an unknown flag or a missing name", () => {
    expect(() => parseRunArgs(["--oops"])).toThrow();
    expect(() => parseRunArgs(["--only"])).toThrow();
  });
});

describe("planInvitees", () => {
  it("invites one fresh address for each selected later journey, and none for the owner", () => {
    const invitees = planInvitees(selectJourneys(JOURNEYS), "abcdefgh", `inbox.${ZONE}`);
    expect(invitees.map((i) => i.journey)).toEqual(["auth-invite-passkey", "auth-backup"]);
    expect(new Set(invitees.map((i) => i.email)).size).toBe(2);
    expect(invitees.every((i) => i.email.endsWith(`@inbox.${ZONE}`))).toBe(true);
  });

  it("with --only invites only for the named journey", () => {
    const invitees = planInvitees(
      selectJourneys(JOURNEYS, "auth-backup"),
      "abcdefgh",
      `inbox.${ZONE}`,
    );
    expect(invitees.map((i) => i.journey)).toEqual(["auth-backup"]);
  });
});
