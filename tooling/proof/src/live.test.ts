import { describe, expect, it } from "vitest";

import {
  InvalidCommunitySlug,
  parseCommunitySlug,
  parseGoArgs,
  parseRunArgs,
  planInvitees,
  resumeStartNeeds,
  runIdFromOwner,
} from "./live.js";
import { JOURNEYS } from "../journeys/index.js";
import type { Journey } from "./journey.js";
import { selectFrom, selectJourneys } from "./runner.js";
import { SecretStore } from "./secrets.js";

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
    expect(invitees.map((i) => i.journey)).toEqual([
      "auth-invite-passkey",
      "auth-backup",
      "auth-reset",
      "office",
      "list-email",
      "giving",
      "settings",
      "people-contacts",
      "people-family",
      "people-children",
      "pictures",
      "forms-public",
      "app-member",
    ]);
    expect(invitees.map((i) => i.role)).toEqual([
      "staff",
      "staff",
      "org_admin",
      ...Array.from({ length: 10 }, () => "community_admin"),
    ]);
    expect(new Set(invitees.map((i) => i.email)).size).toBe(13);
    expect(invitees.every((i) => i.email.endsWith(`@inbox.${ZONE}`))).toBe(true);
  });

  it("sends one invitation to each identity, whichever journeys are selected", () => {
    const names = JOURNEYS.map((journey) => journey.name);
    const selections = [
      selectJourneys(JOURNEYS),
      ...names.map((name) => selectJourneys(JOURNEYS, name)),
      // A resume runs from any journey on.
      ...names.map((name) => selectFrom(JOURNEYS, name)),
    ];
    for (const selected of selections) {
      const invitees = planInvitees(selected, "abcdefgh", `inbox.${ZONE}`);
      const wanted = selected.filter((journey) => journey.role !== "owner");
      expect(invitees.map((i) => i.identity)).toEqual([
        ...new Set(wanted.map((journey) => journey.identity)),
      ]);
    }
  });

  it("invites the shared user when only a later journey of it is selected", () => {
    const invitees = planInvitees(
      selectJourneys(JOURNEYS, "engagement-public"),
      "abcdefgh",
      `inbox.${ZONE}`,
    );
    expect(invitees.map((i) => [i.journey, i.identity])).toEqual([
      ["engagement-public", "pictures"],
    ]);
  });

  it("with --only invites only for the named journey", () => {
    const invitees = planInvitees(
      selectJourneys(JOURNEYS, "auth-backup"),
      "abcdefgh",
      `inbox.${ZONE}`,
    );
    expect(invitees.map((i) => i.journey)).toEqual(["auth-backup"]);
  });

  it("invites nobody for the owner-run billing journeys", () => {
    const invitees = planInvitees(
      selectJourneys(JOURNEYS, "billing-readonly"),
      "abcdefgh",
      `inbox.${ZONE}`,
    );
    expect(invitees).toEqual([]);
  });
});

describe("parseCommunitySlug", () => {
  it("accepts the slug provision-owner makes: proof- and 8 lower-case hex digits", () => {
    expect(parseCommunitySlug("proof-0a1b2c3d")).toBe("proof-0a1b2c3d");
    expect(parseCommunitySlug("  proof-0a1b2c3d\n")).toBe("proof-0a1b2c3d");
  });

  it("refuses anything else with a named error that does not quote the value", () => {
    for (const bad of [
      "",
      "proof-0a1b2c3",
      "proof-0a1b2c3de",
      "proof-0A1B2C3D",
      "proof-0a1b2c3g",
      "owner-0a1b2c3d",
      "proof_0a1b2c3d",
      "x proof-0a1b2c3d",
      "https://example.test/proof-0a1b2c3d",
    ]) {
      try {
        parseCommunitySlug(bad);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidCommunitySlug);
        expect((error as Error).name).toBe("InvalidCommunitySlug");
        expect((error as Error).message).not.toContain(bad === "" ? "\u0000" : bad);
      }
    }
  });
});

describe("parseGoArgs", () => {
  it("reads --resume with --out, besides the run flags", () => {
    expect(parseGoArgs(["--resume", "people-family", "--out", "/some/folder", "--keep"])).toEqual({
      only: undefined,
      keep: true,
      resume: "people-family",
      out: "/some/folder",
    });
    expect(parseGoArgs([])).toEqual({
      only: undefined,
      keep: false,
      resume: undefined,
      out: undefined,
    });
  });

  it("refuses --resume without --out, --out without --resume, and a missing value", () => {
    expect(() => parseGoArgs(["--resume", "people-family"])).toThrow(/--out/);
    expect(() => parseGoArgs(["--out", "/x"])).toThrow(/--resume/);
    expect(() => parseGoArgs(["--resume"])).toThrow();
    expect(() => parseGoArgs(["--resume", "a", "--out"])).toThrow();
  });

  it("is not accepted by the run command's own parser", () => {
    expect(() => parseRunArgs(["--resume", "people-family"])).toThrow();
  });
});

describe("the email codes a resume waits for", () => {
  const store = new SecretStore();
  const emailOf = (journey: Journey) =>
    journey.role === "owner"
      ? "owner@inbox.example.test"
      : `${journey.identity}@inbox.example.test`;
  const named = (...names: string[]) => JOURNEYS.filter((journey) => names.includes(journey.name));
  const needs = (selected: readonly Journey[]) =>
    resumeStartNeeds(selected, { emailOf, ownerEmail: "owner@inbox.example.test", store });

  it("adds up one address across journeys, the owner sign-in of settings included", () => {
    expect(needs(named("billing-readonly", "billing-checkout", "settings"))).toContainEqual({
      address: "owner@inbox.example.test",
      starts: 3,
    });
  });

  it("never asks for more than the hour holds, which would wait for nothing", () => {
    const owner = named("billing-checkout")[0] as Journey;
    expect(needs([owner, owner, owner, owner, owner])).toEqual([
      { address: "owner@inbox.example.test", starts: 4 },
    ]);
  });
});

describe("go --without", () => {
  it("takes giving, and nothing else", () => {
    expect(parseGoArgs(["--without", "giving"]).without).toBe("giving");
    expect(parseGoArgs([]).without).toBeUndefined();
    expect(() => parseGoArgs(["--without", "forms-public"])).toThrow();
    expect(() => parseGoArgs(["--without"])).toThrow();
    expect(() => parseGoArgs(["--only", "giving", "--without", "giving"])).toThrow();
    expect(() => parseGoArgs(["--only", "payments", "--without", "giving"])).toThrow();
  });

  it("is not an option of run or rehearse", () => {
    expect(() => parseRunArgs(["--without", "giving"])).toThrow();
  });
});
