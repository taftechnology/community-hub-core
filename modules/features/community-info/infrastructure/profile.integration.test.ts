import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createPlaintextAppSql, createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { CommunityInfoError } from "../domain/error.js";
import { validateProfile, type Profile } from "../domain/profile.js";
import {
  getProfile,
  readAppContact,
  readCommunityFacts,
  saveProfile,
  type ProfileScope,
  type SaveProfileInput,
} from "./profile.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

type Direct = ReturnType<typeof createPlaintextDirectSql>;
type AppSql = ReturnType<typeof createPlaintextAppSql>;

let direct: Direct;
let appSql: AppSql;

beforeAll(async () => {
  const runtime = loadRuntime();
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  const password = encodeURIComponent(runtime.passwords.app);
  appSql = createPlaintextAppSql(`postgres://app:${password}@127.0.0.1:5432/hub_product_only`);
});

afterAll(async () => {
  await appSql.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

function tail(): string {
  return newId().replaceAll("-", "").slice(-12);
}

async function makeScope(): Promise<ProfileScope> {
  const orgId = newId();
  const communityId = newId();
  const t = tail();
  await direct`insert into platform.organisations (id, slug, region, kind) values (${orgId}, ${`cip-o-${t}`}, 'au', 'implicit')`;
  await direct`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`cip-c-${t}`}, 'au')`;
  return { orgId, communityId };
}

function profile(over: Partial<Profile> = {}): Profile {
  const result = validateProfile({
    siteTitle: "Synthetic Parish",
    siteDescription: null,
    denomination: null,
    missionStatement: null,
    description: null,
    physicalAddress: null,
    mailingAddress: null,
    phone: null,
    emergencyPhone: null,
    fax: null,
    generalEmail: null,
    website: null,
    timeZone: "Australia/Sydney",
    ...over,
  });
  if (!result.ok) {
    throw new Error("fixture is invalid");
  }
  return result.value;
}

function save(over: Partial<SaveProfileInput> = {}): SaveProfileInput {
  return {
    profile: profile(),
    expectedVersion: null,
    logoFileId: null,
    logoPublicKey: null,
    actorUserId: newId(),
    now: new Date("2026-12-15T01:00:00.000Z"),
    ...over,
  };
}

async function doSave(scope: ProfileScope, input: SaveProfileInput) {
  return withAppTransaction(appSql, scope, (tx) => saveProfile(tx, scope, input));
}

async function doGet(scope: ProfileScope) {
  return withAppTransaction(appSql, scope, (tx) => getProfile(tx, scope));
}

async function conflictOf(promise: Promise<unknown>): Promise<boolean> {
  try {
    await promise;
    return false;
  } catch (error) {
    if (error instanceof CommunityInfoError && error.code === "version_conflict") {
      return true;
    }
    throw error;
  }
}

describe("community profile repository", () => {
  it("returns null before the first save", async () => {
    const scope = await makeScope();
    expect(await doGet(scope)).toBeNull();
  });

  it("saves a first profile at version 1 and reads it back", async () => {
    const scope = await makeScope();
    const actor = newId();
    const saved = await doSave(
      scope,
      save({
        actorUserId: actor,
        profile: profile({ siteTitle: "St Synthetic", phone: "02 9000 0000" }),
      }),
    );
    expect(saved.record).toMatchObject({
      siteTitle: "St Synthetic",
      phone: "02 9000 0000",
      timeZone: "Australia/Sydney",
      version: 1,
      updatedByUserId: actor,
      logoFileId: null,
      logoPublicKey: null,
    });
    expect(saved.previousLogoFileId).toBeNull();
    expect(await doGet(scope)).toEqual(saved.record);
  });

  it("bumps the version on each save and records who saved", async () => {
    const scope = await makeScope();
    await doSave(scope, save());
    const actor = newId();
    const second = await doSave(
      scope,
      save({ expectedVersion: 1, actorUserId: actor, profile: profile({ siteTitle: "Renamed" }) }),
    );
    expect(second.record).toMatchObject({
      siteTitle: "Renamed",
      version: 2,
      updatedByUserId: actor,
    });
    const third = await doSave(scope, save({ expectedVersion: 2 }));
    expect(third.record.version).toBe(3);
  });

  it("refuses a stale version and writes nothing", async () => {
    const scope = await makeScope();
    await doSave(scope, save());
    await doSave(scope, save({ expectedVersion: 1, profile: profile({ siteTitle: "Winner" }) }));
    const stale = doSave(
      scope,
      save({ expectedVersion: 1, profile: profile({ siteTitle: "Loser" }) }),
    );
    expect(await conflictOf(stale)).toBe(true);
    expect(await doGet(scope)).toMatchObject({ siteTitle: "Winner", version: 2 });
  });

  it("refuses a save with a version when there is no row", async () => {
    const scope = await makeScope();
    expect(await conflictOf(doSave(scope, save({ expectedVersion: 1 })))).toBe(true);
    expect(await doGet(scope)).toBeNull();
  });

  it("refuses a first save over an existing row", async () => {
    const scope = await makeScope();
    await doSave(scope, save({ profile: profile({ siteTitle: "First" }) }));
    expect(
      await conflictOf(doSave(scope, save({ profile: profile({ siteTitle: "Second" }) }))),
    ).toBe(true);
    expect(await doGet(scope)).toMatchObject({ siteTitle: "First", version: 1 });
  });

  it("gives two concurrent first saves one row and one version conflict, never an error", async () => {
    const scope = await makeScope();
    const results = await Promise.allSettled([
      doSave(scope, save({ profile: profile({ siteTitle: "A" }) })),
      doSave(scope, save({ profile: profile({ siteTitle: "B" }) })),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as unknown;
    expect(reason).toBeInstanceOf(CommunityInfoError);
    expect((reason as CommunityInfoError).code).toBe("version_conflict");
    const rows =
      await direct`select count(*)::int as n from app.community_profiles where community_id = ${scope.communityId}`;
    expect(rows[0]?.n).toBe(1);
  });

  it("returns the logo before a save, so the caller can queue its public copy", async () => {
    const scope = await makeScope();
    const fileId = newId();
    await withAppTransaction(direct, scope, async (tx) => {
      await tx`
        insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'community_logo', 'image/png', 10, 'ready', 'k', ${newId()}, now(), now())
      `;
    });
    const key = `p/${newId()}.png`;
    await doSave(scope, save({ logoFileId: fileId, logoPublicKey: key }));
    const second = await doSave(scope, save({ expectedVersion: 1 }));
    expect(second.previousLogoFileId).toBe(fileId);
    expect(second.previousLogoPublicKey).toBe(key);
    expect(second.record).toMatchObject({ logoFileId: null, logoPublicKey: null });
  });

  it("refuses a public key without a file", async () => {
    const scope = await makeScope();
    await expect(
      doSave(scope, save({ logoFileId: null, logoPublicKey: `p/${newId()}.png` })),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("cannot read or change another community's profile", async () => {
    const mine = await makeScope();
    const other = await makeScope();
    await doSave(mine, save({ profile: profile({ siteTitle: "Mine" }) }));
    expect(await doGet(other)).toBeNull();
    // Another scope's save with the right version number still finds no row of its own.
    expect(await conflictOf(doSave(other, save({ expectedVersion: 1 })))).toBe(true);
    // Reading `mine` through the other scope's transaction yields nothing, even by id.
    await withAppTransaction(appSql, other, async (tx) => {
      expect(await getProfile(tx, { orgId: mine.orgId, communityId: mine.communityId })).toBeNull();
    });
    expect(await doGet(mine)).toMatchObject({ siteTitle: "Mine", version: 1 });
  });

  it("refuses a malformed scope", async () => {
    const scope = await makeScope();
    await expect(
      withAppTransaction(appSql, scope, (tx) => getProfile(tx, { orgId: "x", communityId: "y" })),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("community facts (the public read)", () => {
  it("reads only the Site Title and the zone", async () => {
    const scope = await makeScope();
    await doSave(
      scope,
      save({
        profile: profile({
          siteTitle: "St Synthetic",
          timeZone: "Australia/Perth",
          missionStatement: "Secret mission",
          phone: "02 9000 0000",
        }),
      }),
    );
    const facts = await withAppTransaction(appSql, scope, (tx) => readCommunityFacts(tx, scope));
    expect(facts).toEqual({ siteTitle: "St Synthetic", timeZone: "Australia/Perth" });
    expect(Object.keys(facts).sort()).toEqual(["siteTitle", "timeZone"]);
    expect(JSON.stringify(facts)).not.toContain("Secret");
  });

  it("is null for both before the first save", async () => {
    const scope = await makeScope();
    const facts = await withAppTransaction(appSql, scope, (tx) => readCommunityFacts(tx, scope));
    expect(facts).toEqual({ siteTitle: null, timeZone: null });
  });

  it("reads the five app values and nothing else, and nulls before the first save", async () => {
    const scope = await makeScope();
    const none = await withAppTransaction(appSql, scope, (tx) => readAppContact(tx, scope));
    expect(none).toEqual({
      logoPublicKey: null,
      physicalAddress: null,
      phone: null,
      emergencyPhone: null,
      generalEmail: null,
    });
    await doSave(
      scope,
      save({
        profile: profile({
          physicalAddress: "1 Example St",
          mailingAddress: "PO Box 9 Secret",
          phone: "02 9000 0000",
          emergencyPhone: "0400 000 000",
          fax: "02 9000 0001",
          generalEmail: "office@example.org",
        }),
      }),
    );
    const read = await withAppTransaction(appSql, scope, (tx) => readAppContact(tx, scope));
    expect(read).toEqual({
      logoPublicKey: null,
      physicalAddress: "1 Example St",
      phone: "02 9000 0000",
      emergencyPhone: "0400 000 000",
      generalEmail: "office@example.org",
    });
    expect(JSON.stringify(read)).not.toContain("Secret");
  });
});
