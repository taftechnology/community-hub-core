import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { addMinor, createHousehold, createPerson, hidePerson } from "@community-hub/people";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  visiblePersonIds: vi.fn(),
  readRosterNames: vi.fn(),
  readRosterContacts: vi.fn(),
}));

vi.mock("@community-hub/people", async (importActual) => {
  const actual = await importActual<typeof import("@community-hub/people")>();
  spies.visiblePersonIds.mockImplementation((...args) =>
    actual.visiblePersonIds(...(args as Parameters<typeof actual.visiblePersonIds>)),
  );
  spies.readRosterNames.mockImplementation((...args) =>
    actual.readRosterNames(...(args as Parameters<typeof actual.readRosterNames>)),
  );
  spies.readRosterContacts.mockImplementation((...args) =>
    actual.readRosterContacts(...(args as Parameters<typeof actual.readRosterContacts>)),
  );
  return {
    ...actual,
    visiblePersonIds: spies.visiblePersonIds,
    readRosterNames: spies.readRosterNames,
    readRosterContacts: spies.readRosterContacts,
  };
});

import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-10-11T00:00:00+11:00");

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

type Scope = {
  orgId: string;
  communityId: string;
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function countingKms(base: KmsPort): { kms: KmsPort; decrypts: () => number; reset: () => void } {
  let decryptCount = 0;
  return {
    decrypts: () => decryptCount,
    reset: () => {
      decryptCount = 0;
    },
    kms: {
      generateDataKey: (keyId, context) => base.generateDataKey(keyId, context),
      decrypt: async (keyId, blob, context) => {
        decryptCount += 1;
        return base.decrypt(keyId, blob, context);
      },
    },
  };
}

async function cleanOrganisation(
  direct: ReturnType<typeof createPlaintextDirectSql>,
  orgId: string,
): Promise<void> {
  const none = (): void => {};
  await direct`delete from app.usage_facts_daily where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.person_activity where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.audit_events where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.guardian_links where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.life_events where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.persons where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.household_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.households where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.community_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.organisation_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from platform.communities where organisation_id = ${orgId}::uuid`.catch(none);
  await direct`delete from platform.organisations where id = ${orgId}::uuid`.catch(none);
}

describe("createEventRsvpPeoplePort (integration)", () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let probe: ReturnType<typeof createPlaintextDirectSql>;

  let scopeA1: Scope;
  let scopeA2: Scope;
  let scopeB1: Scope;
  let baseKms: KmsPort;

  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    probe = createPlaintextDirectSql(runtime.productOnlyUrl);
  });

  afterAll(async () => {
    await Promise.all([
      platform.end({ timeout: 1 }),
      app.end({ timeout: 1 }),
      direct.end({ timeout: 1 }),
      probe.end({ timeout: 1 }),
    ]);
  });

  beforeEach(async () => {
    spies.visiblePersonIds.mockClear();
    spies.readRosterNames.mockClear();
    spies.readRosterContacts.mockClear();
    baseKms = createLocalKmsPort();

    const orgA = newId();
    const orgB = newId();
    scopeA1 = { orgId: orgA, communityId: newId() };
    scopeA2 = { orgId: orgA, communityId: newId() };
    scopeB1 = { orgId: orgB, communityId: newId() };

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}::uuid, ${`erp-org-a-${orgA.slice(-8)}`}, 'au', 'implicit'),
          (${orgB}::uuid, ${`erp-org-b-${orgB.slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${scopeA1.communityId}::uuid, ${scopeA1.orgId}::uuid, ${`erp-a1-${scopeA1.communityId.slice(-8)}`}, 'au'),
          (${scopeA2.communityId}::uuid, ${scopeA2.orgId}::uuid, ${`erp-a2-${scopeA2.communityId.slice(-8)}`}, 'au'),
          (${scopeB1.communityId}::uuid, ${scopeB1.orgId}::uuid, ${`erp-b1-${scopeB1.communityId.slice(-8)}`}, 'au')
      `;
    });
  });

  afterEach(async () => {
    await cleanOrganisation(direct, scopeA1.orgId);
    await cleanOrganisation(direct, scopeB1.orgId);
  });

  it("pin 81: returns visible adult contacts of this community only and excludes minors, hidden, other-community and other-organisation contacts", async () => {
    const actorUserId = newId();
    const port = createEventRsvpPeoplePort({ kms: baseKms, keyArn: KEY_ARN });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      let adultA1Id = "";
      let minorA1Id = "";
      let hiddenA1Id = "";
      let adultA2Id = "";
      let adultB1Id = "";
      const unknownId = newId();

      await withAppTransaction(app, scopeA1, async (tx) => {
        const hh = await createHousehold(tx, baseKms, KEY_ARN, {
          now: NOW,
          label: "Example",
          actorUserId,
        });
        const adult = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: hh.householdId,
          dateOfBirth: null,
          givenName: "Sam",
          familyName: "Example",
          email: "sam.example@example.test",
          phone: "0491 570 111",
          actorUserId,
        });
        adultA1Id = adult.personId;

        const minor = await addMinor(tx, baseKms, KEY_ARN, {
          now: NOW,
          householdId: hh.householdId,
          guardianId: adultA1Id,
          dateOfBirth: "2022-05-01",
          givenName: "Ava",
          familyName: "Testchild",
          actorUserId,
        });
        minorA1Id = minor.personId;

        const hidden = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Hidden",
          familyName: "Example",
          email: "hidden.example@example.test",
          phone: null,
          actorUserId,
        });
        hiddenA1Id = hidden.personId;
        await hidePerson(tx, { personId: hiddenA1Id, actorUserId });
      });

      await withAppTransaction(app, scopeA2, async (tx) => {
        const otherComm = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Sibling",
          familyName: "Community",
          email: "sibling.community@example.test",
          phone: null,
          actorUserId,
        });
        adultA2Id = otherComm.personId;
      });

      await withAppTransaction(app, scopeB1, async (tx) => {
        const otherOrg = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Foreign",
          familyName: "Organisation",
          email: "foreign.org@example.test",
          phone: null,
          actorUserId,
        });
        adultB1Id = otherOrg.personId;
      });

      await withAppTransaction(app, scopeA1, async (tx) => {
        const result = await port.adultContacts(tx, {
          personIds: [adultA1Id, minorA1Id, hiddenA1Id, adultA2Id, adultB1Id, unknownId, adultA1Id],
          actorUserId,
          withDetails: false,
        });

        expect(result.size).toBe(1);
        expect(result.get(adultA1Id)).toEqual({
          name: "Sam Example",
          email: null,
          phone: null,
        });
        expect(result.has(minorA1Id)).toBe(false);
        expect(result.has(hiddenA1Id)).toBe(false);
        expect(result.has(adultA2Id)).toBe(false);
        expect(result.has(adultB1Id)).toBe(false);
        expect(result.has(unknownId)).toBe(false);
        expect("minorCount" in result).toBe(false);

        const serialised = JSON.stringify(Array.from(result.entries()));
        expect(serialised).not.toContain("Ava");
        expect(serialised).not.toContain("Testchild");
        expect(serialised).not.toContain("Child");
        expect(serialised).not.toContain("minorCount");
        expect(serialised).not.toContain(minorA1Id);
        expect(serialised).not.toContain(hiddenA1Id);
        expect(serialised).not.toContain(adultA2Id);
        expect(serialised).not.toContain(adultB1Id);

        const emptyResult = await port.adultContacts(tx, {
          personIds: [],
          actorUserId,
          withDetails: false,
        });
        expect(emptyResult.size).toBe(0);
      });
    });
  });

  it("isVisibleAdult is true for a visible adult only and makes no KMS call", async () => {
    const actorUserId = newId();
    const counting = countingKms(baseKms);
    const port = createEventRsvpPeoplePort({ kms: counting.kms, keyArn: KEY_ARN });
    const person = (givenName: string) => ({
      now: NOW,
      declaredAdult: true as const,
      householdId: null,
      dateOfBirth: null,
      givenName,
      familyName: "Example",
      email: `${givenName.toLowerCase()}.example@example.test`,
      phone: null,
      actorUserId,
    });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      let adultId = "";
      let minorId = "";
      let hiddenId = "";
      let siblingId = "";
      let foreignId = "";
      await withAppTransaction(app, scopeA1, async (tx) => {
        const hh = await createHousehold(tx, baseKms, KEY_ARN, {
          now: NOW,
          label: "Example",
          actorUserId,
        });
        adultId = (
          await createPerson(tx, baseKms, KEY_ARN, {
            ...person("Visible"),
            householdId: hh.householdId,
          })
        ).personId;
        minorId = (
          await addMinor(tx, baseKms, KEY_ARN, {
            now: NOW,
            householdId: hh.householdId,
            guardianId: adultId,
            dateOfBirth: "2022-05-01",
            givenName: "Ava",
            familyName: "Testchild",
            actorUserId,
          })
        ).personId;
        hiddenId = (await createPerson(tx, baseKms, KEY_ARN, person("Hidden"))).personId;
        await hidePerson(tx, { personId: hiddenId, actorUserId });
      });
      await withAppTransaction(app, scopeA2, async (tx) => {
        siblingId = (await createPerson(tx, baseKms, KEY_ARN, person("Sibling"))).personId;
      });
      await withAppTransaction(app, scopeB1, async (tx) => {
        foreignId = (await createPerson(tx, baseKms, KEY_ARN, person("Foreign"))).personId;
      });

      counting.reset();
      await withAppTransaction(app, scopeA1, async (tx) => {
        expect(await port.isVisibleAdult(tx, adultId)).toBe(true);
        expect(await port.isVisibleAdult(tx, minorId)).toBe(false);
        expect(await port.isVisibleAdult(tx, hiddenId)).toBe(false);
        expect(await port.isVisibleAdult(tx, siblingId)).toBe(false);
        expect(await port.isVisibleAdult(tx, foreignId)).toBe(false);
        expect(await port.isVisibleAdult(tx, newId())).toBe(false);
      });
      expect(counting.decrypts()).toBe(0);
    });
  });

  it("pin 82: acquires FOR SHARE lock on adult rows when lock is share and leaves rows unlocked otherwise", async () => {
    const actorUserId = newId();
    const port = createEventRsvpPeoplePort({ kms: baseKms, keyArn: KEY_ARN });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      let unlockedAdultId = "";
      let lockedAdultId = "";

      await withAppTransaction(app, scopeA1, async (tx) => {
        const unlocked = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Unlocked",
          familyName: "Example",
          email: null,
          phone: null,
          actorUserId,
        });
        unlockedAdultId = unlocked.personId;

        const locked = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Locked",
          familyName: "Example",
          email: null,
          phone: null,
          actorUserId,
        });
        lockedAdultId = locked.personId;
      });

      // Without lock: concurrent update on the same person succeeds while tx is open.
      let unlockedOutcome = "never ran";
      await withAppTransaction(app, scopeA1, async (tx) => {
        const contacts = await port.adultContacts(tx, {
          personIds: [unlockedAdultId],
          actorUserId,
          withDetails: false,
        });
        expect(contacts.get(unlockedAdultId)).toEqual({
          name: "Unlocked Example",
          email: null,
          phone: null,
        });

        try {
          await probe.begin(async (t) => {
            await t`set local lock_timeout = '200ms'`;
            await t`
              update app.persons
              set deleted_at = now(),
                  deleted_by = ${actorUserId}::uuid
              where org_id = ${scopeA1.orgId}::uuid
                and community_id = ${scopeA1.communityId}::uuid
                and id = ${unlockedAdultId}::uuid
            `;
          });
          unlockedOutcome = "updated";
        } catch (error) {
          unlockedOutcome = (error as { code?: string }).code ?? "unknown";
        }
      });
      expect(unlockedOutcome).toBe("updated");

      // With lock: "share", concurrent update fails with 55P03 while tx is open.
      let lockedOutcome = "never ran";
      await withAppTransaction(app, scopeA1, async (tx) => {
        const contacts = await port.adultContacts(tx, {
          personIds: [lockedAdultId],
          actorUserId,
          withDetails: false,
          lock: "share",
        });
        expect(contacts.get(lockedAdultId)).toEqual({
          name: "Locked Example",
          email: null,
          phone: null,
        });

        try {
          await probe.begin(async (t) => {
            await t`set local lock_timeout = '200ms'`;
            await t`
              update app.persons
              set deleted_at = now(),
                  deleted_by = ${actorUserId}::uuid
              where org_id = ${scopeA1.orgId}::uuid
                and community_id = ${scopeA1.communityId}::uuid
                and id = ${lockedAdultId}::uuid
            `;
          });
          lockedOutcome = "updated";
        } catch (error) {
          lockedOutcome = (error as { code?: string }).code ?? "unknown";
        }
      });
      expect(lockedOutcome).toBe("55P03");

      // Once the transaction finishes, the share lock is released and update succeeds.
      let afterCommitOutcome = "never ran";
      await probe.begin(async (t) => {
        await t`set local lock_timeout = '200ms'`;
        await t`
          update app.persons
          set deleted_at = now(),
              deleted_by = ${actorUserId}::uuid
          where org_id = ${scopeA1.orgId}::uuid
            and community_id = ${scopeA1.communityId}::uuid
            and id = ${lockedAdultId}::uuid
        `;
        afterCommitOutcome = "updated";
      });
      expect(afterCommitOutcome).toBe("updated");
    });
  });

  it("pin 83: passes actorUserId and childView presence to visiblePersonIds and readRosterNames and rejects missing or non-UUID actorUserId before any read", async () => {
    const actorUserId = newId();
    const port = createEventRsvpPeoplePort({ kms: baseKms, keyArn: KEY_ARN });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      let adultId = "";
      await withAppTransaction(app, scopeA1, async (tx) => {
        const adult = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Sam",
          familyName: "Example",
          email: null,
          phone: null,
          actorUserId,
        });
        adultId = adult.personId;
      });

      await withAppTransaction(app, scopeA1, async (tx) => {
        spies.visiblePersonIds.mockClear();
        spies.readRosterNames.mockClear();
        spies.readRosterContacts.mockClear();

        const contacts = await port.adultContacts(tx, {
          personIds: [adultId],
          actorUserId,
          withDetails: false,
        });
        expect(contacts.size).toBe(1);

        expect(spies.visiblePersonIds).toHaveBeenCalledTimes(1);
        expect(spies.visiblePersonIds).toHaveBeenCalledWith(tx, [adultId], {
          childView: "presence",
        });

        expect(spies.readRosterNames).toHaveBeenCalledTimes(1);
        expect(spies.readRosterNames).toHaveBeenCalledWith(tx, baseKms, KEY_ARN, {
          personIds: [adultId],
          childView: "presence",
          actorUserId,
        });

        expect(spies.readRosterContacts).not.toHaveBeenCalled();

        for (const badActorId of ["", "not-a-uuid", undefined as unknown as string]) {
          spies.visiblePersonIds.mockClear();
          spies.readRosterNames.mockClear();
          spies.readRosterContacts.mockClear();

          await expect(
            port.adultContacts(tx, {
              personIds: [adultId],
              actorUserId: badActorId,
              withDetails: false,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          expect(spies.visiblePersonIds).not.toHaveBeenCalled();
          expect(spies.readRosterNames).not.toHaveBeenCalled();
          expect(spies.readRosterContacts).not.toHaveBeenCalled();
        }
      });
    });
  });

  it("pin 84: returns null email and phone without calling readRosterContacts when withDetails is false, and decrypts details when true", async () => {
    const actorUserId = newId();
    const counted = countingKms(baseKms);
    const port = createEventRsvpPeoplePort({ kms: counted.kms, keyArn: KEY_ARN });

    await withRequest({ requestId: REQUEST_ID }, async () => {
      let adultFullId = "";
      let adultNoEmailId = "";
      let adultBareId = "";
      let minorId = "";

      await withAppTransaction(app, scopeA1, async (tx) => {
        const hh = await createHousehold(tx, baseKms, KEY_ARN, {
          now: NOW,
          label: "Example",
          actorUserId,
        });

        const full = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: hh.householdId,
          dateOfBirth: null,
          givenName: "Sam",
          familyName: "Example",
          email: "sam.example@example.test",
          phone: "0491 570 111",
          actorUserId,
        });
        adultFullId = full.personId;

        const noEmail = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Pat",
          familyName: "Bare",
          email: null,
          phone: "0491 570 222",
          actorUserId,
        });
        adultNoEmailId = noEmail.personId;

        const bare = await createPerson(tx, baseKms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Alex",
          familyName: "Minimal",
          email: null,
          phone: null,
          actorUserId,
        });
        adultBareId = bare.personId;

        const minor = await addMinor(tx, baseKms, KEY_ARN, {
          now: NOW,
          householdId: hh.householdId,
          guardianId: adultFullId,
          dateOfBirth: "2022-05-01",
          givenName: "Ava",
          familyName: "Testchild",
          actorUserId,
        });
        minorId = minor.personId;
      });

      await withAppTransaction(app, scopeA1, async (tx) => {
        spies.readRosterContacts.mockClear();
        counted.reset();

        const withoutDetails = await port.adultContacts(tx, {
          personIds: [adultFullId, adultNoEmailId, adultBareId, minorId],
          actorUserId,
          withDetails: false,
        });

        expect(spies.readRosterContacts).not.toHaveBeenCalled();
        expect(counted.decrypts()).toBe(0);
        expect(withoutDetails.size).toBe(3);
        expect(withoutDetails.get(adultFullId)).toEqual({
          name: "Sam Example",
          email: null,
          phone: null,
        });
        expect(withoutDetails.get(adultNoEmailId)).toEqual({
          name: "Pat Bare",
          email: null,
          phone: null,
        });
        expect(withoutDetails.get(adultBareId)).toEqual({
          name: "Alex Minimal",
          email: null,
          phone: null,
        });
        expect(withoutDetails.has(minorId)).toBe(false);

        spies.readRosterContacts.mockClear();
        counted.reset();

        const withDetails = await port.adultContacts(tx, {
          personIds: [adultFullId, adultNoEmailId, adultBareId, minorId],
          actorUserId,
          withDetails: true,
        });

        expect(spies.readRosterContacts).toHaveBeenCalledTimes(1);
        expect(spies.readRosterContacts).toHaveBeenCalledWith(tx, counted.kms, KEY_ARN, {
          personIds: expect.arrayContaining([adultFullId, adultNoEmailId, adultBareId]),
        });
        const passedIds = (spies.readRosterContacts.mock.calls[0]?.[3] as { personIds: string[] })
          .personIds;
        expect(passedIds).toHaveLength(3);
        expect(passedIds).not.toContain(minorId);

        expect(withDetails.size).toBe(3);
        expect(withDetails.get(adultFullId)).toEqual({
          name: "Sam Example",
          email: "sam.example@example.test",
          phone: "0491570111",
        });
        expect(withDetails.get(adultNoEmailId)).toEqual({
          name: "Pat Bare",
          email: null,
          phone: "0491570222",
        });
        expect(withDetails.get(adultBareId)).toEqual({
          name: "Alex Minimal",
          email: null,
          phone: null,
        });
        expect(withDetails.has(minorId)).toBe(false);
      });
    });
  });
});
