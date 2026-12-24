import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { decrypt, encrypt, type Ciphertext, type KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  createHousehold,
  createLifeEvent,
  createPerson,
  listFamilyLifeEvents,
  listLifeEvents,
  PeopleError,
  updateLifeEvent,
} from "../public/index.js";
import { communityFieldKeys, householdFieldKeys } from "./person-keys.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-01T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function extractEnvelopeKeyId(blob: Uint8Array): Uint8Array {
  // Envelope format (packages/crypto): 1 byte version prefix (0x01) followed by 16 bytes keyId
  return new Uint8Array(blob.subarray(1, 17));
}

function asCiphertext(bytes: Uint8Array): Ciphertext {
  return bytes as never;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("life events", () => {
  it("registers audit actions and purposes with past-participle convention", () => {
    expect(isAuditAction("people.life_event.listed")).toBe(true);
    expect(isAuditPurpose("people.life_event.listed")).toBe(true);
    expect(isAuditAction("people.life_event.created")).toBe(true);
    expect(isAuditPurpose("people.life_event.created")).toBe(true);
    expect(isAuditAction("people.life_event.updated")).toBe(true);
    expect(isAuditPurpose("people.life_event.updated")).toBe(true);
  });

  it("creates, lists, and updates life events for an adult and minor fixture", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'life-event-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'life-event-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          // Create adult
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: null,
            dateOfBirth: "1990-05-15",
            givenName: "Adult",
            familyName: "Subject",
            email: "adult@example.test",
            phone: null,
            actorUserId: null,
          });

          // Create household and minor
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Minor",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });

          // Create event for adult
          const adultCreated = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: adult.personId,
            type: "marriage",
            date: "2020-06-20",
            place: "St Joseph's",
            notes: "Married with witnesses",
            actorUserId: null,
            now: NOW,
          });
          expect(adultCreated.eventId).toBeDefined();
          expect(adultCreated.version).toBe(1);

          // Create event for minor
          const minorCreated = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: minor.personId,
            type: "baptism",
            date: "2024-03-10",
            place: "St Patrick's",
            notes: "Baptism record",
            actorUserId: null,
            now: NOW,
          });
          expect(minorCreated.eventId).toBeDefined();
          expect(minorCreated.version).toBe(1);

          // List adult events
          const adultList = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: adult.personId,
            actorUserId: null,
          });
          expect(adultList.items).toHaveLength(1);
          expect(adultList.items[0]).toEqual({
            eventId: adultCreated.eventId,
            version: 1,
            title: "Parish record",
            type: "marriage",
            date: "2020-06-20",
            place: "St Joseph's",
            notes: "Married with witnesses",
          });

          // List minor events: ids only for a Community Admin, refused for everyone else
          const minorList = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "admin",
            personId: minor.personId,
            actorUserId: null,
          });
          expect(minorList.items).toEqual([{ eventId: minorCreated.eventId, version: 1 }]);
          await expect(
            listLifeEvents(tx, kms, KEY_ARN, {
              childView: "presence",
              personId: minor.personId,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "life_event_not_found" });

          // Update adult event
          const updated = await updateLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            eventId: adultCreated.eventId,
            version: 1,
            type: "marriage",
            date: "2020-06-20",
            place: "St Joseph's Cathedral",
            notes: "Corrected cathedral name",
            actorUserId: null,
            now: NOW,
          });
          expect(updated.version).toBe(2);

          const adultListAfter = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: adult.personId,
            actorUserId: null,
          });
          expect(adultListAfter.items[0]?.place).toBe("St Joseph's Cathedral");
          expect(adultListAfter.items[0]?.version).toBe(2);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 3: A minor's event opens only with the household key", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin3-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin3-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Child",
            familyName: "Three",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: minor.personId,
            type: "first_communion",
            date: "2025-05-18",
            place: "St Jude's",
            notes: null,
            actorUserId: null,
            now: NOW,
          });

          const [row] = await tx<{ event_type: Uint8Array }[]>`
            select event_type from app.life_events where id = ${created.eventId}::uuid
          `;
          expect(row?.event_type).toBeDefined();

          const commKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const hhKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);

          const aad = {
            tag: "chub/field/v1" as const,
            label: "people.life_event_type",
            rowId: uuidToBytes(created.eventId),
            communityId: uuidToBytes(communityId),
          };

          // Decrypt with community key MUST fail
          await expect(
            decrypt(asCiphertext(row!.event_type), async () => commKeys.enc, aad),
          ).rejects.toThrow();

          // Decrypt with household key MUST succeed
          const decrypted = await decrypt(
            asCiphertext(row!.event_type),
            async () => hhKeys.enc,
            aad,
          );
          expect(new TextDecoder().decode(decrypted)).toBe("first_communion");

          // Update minor's event: must also seal under household key
          const updated = await updateLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            eventId: created.eventId,
            version: 1,
            type: "first_communion",
            date: "2025-05-19",
            place: "St Jude's Chapel",
            notes: "Updated communion note",
            actorUserId: null,
            now: NOW,
          });
          expect(updated.version).toBe(2);

          const [updatedRow] = await tx<
            {
              event_type: Uint8Array;
              place: Uint8Array;
              notes: Uint8Array;
            }[]
          >`
            select event_type, place, notes from app.life_events where id = ${created.eventId}::uuid
          `;
          expect(updatedRow?.event_type).toBeDefined();
          expect(updatedRow?.place).toBeDefined();
          expect(updatedRow?.notes).toBeDefined();

          // After update: event_type ciphertext fails with community key, opens with household key
          await expect(
            decrypt(asCiphertext(updatedRow!.event_type), async () => commKeys.enc, aad),
          ).rejects.toThrow();
          const decryptedTypeAfter = await decrypt(
            asCiphertext(updatedRow!.event_type),
            async () => hhKeys.enc,
            aad,
          );
          expect(new TextDecoder().decode(decryptedTypeAfter)).toBe("first_communion");

          // place ciphertext fails with community key, opens with household key
          const placeAad = {
            tag: "chub/field/v1" as const,
            label: "people.life_event_place",
            rowId: uuidToBytes(created.eventId),
            communityId: uuidToBytes(communityId),
          };
          await expect(
            decrypt(asCiphertext(updatedRow!.place), async () => commKeys.enc, placeAad),
          ).rejects.toThrow();
          const decryptedPlaceAfter = await decrypt(
            asCiphertext(updatedRow!.place),
            async () => hhKeys.enc,
            placeAad,
          );
          expect(new TextDecoder().decode(decryptedPlaceAfter)).toBe("St Jude's Chapel");

          // notes ciphertext fails with community key, opens with household key
          const notesAad = {
            tag: "chub/field/v1" as const,
            label: "people.life_event_notes",
            rowId: uuidToBytes(created.eventId),
            communityId: uuidToBytes(communityId),
          };
          await expect(
            decrypt(asCiphertext(updatedRow!.notes), async () => commKeys.enc, notesAad),
          ).rejects.toThrow();
          const decryptedNotesAfter = await decrypt(
            asCiphertext(updatedRow!.notes),
            async () => hhKeys.enc,
            notesAad,
          );
          expect(new TextDecoder().decode(decryptedNotesAfter)).toBe("Updated communion note");

          // The envelope still opens with the household key after the update (checked above). The
          // list no longer returns a child's values: it returns the id only.
          const listed = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "admin",
            personId: minor.personId,
            actorUserId: null,
          });
          expect(listed.items).toEqual([{ eventId: created.eventId, version: 2 }]);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 4: An adult's event opens only with the community key", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin4-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin4-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Four",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: adult.personId,
            type: "funeral",
            date: "2026-01-15",
            place: "Memorial Chapel",
            notes: null,
            actorUserId: null,
            now: NOW,
          });

          const [row] = await tx<{ event_type: Uint8Array }[]>`
            select event_type from app.life_events where id = ${created.eventId}::uuid
          `;
          expect(row?.event_type).toBeDefined();

          const commKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const hhKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);

          const aad = {
            tag: "chub/field/v1" as const,
            label: "people.life_event_type",
            rowId: uuidToBytes(created.eventId),
            communityId: uuidToBytes(communityId),
          };

          // Decrypt with community key MUST succeed
          const decrypted = await decrypt(
            asCiphertext(row!.event_type),
            async () => commKeys.enc,
            aad,
          );
          expect(new TextDecoder().decode(decrypted)).toBe("funeral");

          // Decrypt with household key MUST fail
          await expect(
            decrypt(asCiphertext(row!.event_type), async () => hhKeys.enc, aad),
          ).rejects.toThrow();
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 5: AAD binds the row: ciphertext copied to another row does not open", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const organisationId = newId();
    const communityId = newId();
    const community2Id = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin5-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityId}, ${organisationId}, 'pin5-comm1', 'au'),
            (${community2Id}, ${organisationId}, 'pin5-comm2', 'au')
        `;
      });

      let event1Id = "";
      let event2Id = "";
      let personId = "";

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Five",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personId = adult.personId;

          const e1 = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: adult.personId,
            type: "baptism",
            date: "2015-01-01",
            place: null,
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          const e2 = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: adult.personId,
            type: "marriage",
            date: "2020-01-01",
            place: null,
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          event1Id = e1.eventId;
          event2Id = e2.eventId;
        }),
      );

      // Copy event_type from event1 to event2 via direct SQL
      await directSql`
        update app.life_events
        set event_type = (select event_type from app.life_events where id = ${event1Id}::uuid)
        where id = ${event2Id}::uuid
      `;

      // 1. Reading as service must fail because AAD rowId does not match:
      // Assert specific DOMException OperationError and that no LifeEventItem is returned
      let listResult1: unknown;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          let error: unknown;
          try {
            listResult1 = await listLifeEvents(tx, kms, KEY_ARN, {
              childView: "presence",
              personId,
              actorUserId: null,
            });
          } catch (e) {
            error = e;
          }
          expect(error).toBeInstanceOf(DOMException);
          expect((error as DOMException).name).toBe("OperationError");
          expect((error as DOMException).message).toBe("decryption failed");
          expect(listResult1).toBeUndefined();
        }),
      );

      // 2. Fails across communities (ciphertext copied to a row in another community does not open; row id differs):
      // Create person and event in community2
      let comm2PersonId = "";
      let comm2EventId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(
          app,
          { orgId: organisationId, communityId: community2Id },
          async (tx) => {
            const adult2 = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Adult",
              familyName: "FiveComm2",
              email: null,
              phone: null,
              actorUserId: null,
            });
            comm2PersonId = adult2.personId;

            const e = await createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId: comm2PersonId,
              type: "first_communion",
              date: "2020-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            });
            comm2EventId = e.eventId;
          },
        ),
      );

      // Copy event_type from community1 event to community2 event via direct SQL
      await directSql`
        update app.life_events
        set event_type = (select event_type from app.life_events where id = ${event1Id}::uuid)
        where id = ${comm2EventId}::uuid
      `;

      // Reading in community2 fails because row id differs (AAD rowId mismatch; community id also differs)
      let listResult2: unknown;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(
          app,
          { orgId: organisationId, communityId: community2Id },
          async (tx) => {
            let error: unknown;
            try {
              listResult2 = await listLifeEvents(tx, kms, KEY_ARN, {
                childView: "presence",
                personId: comm2PersonId,
                actorUserId: null,
              });
            } catch (e) {
              error = e;
            }
            expect(error).toBeInstanceOf(DOMException);
            expect((error as DOMException).name).toBe("OperationError");
            expect((error as DOMException).message).toBe("decryption failed");
            expect(listResult2).toBeUndefined();
          },
        ),
      );
    } finally {
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 9: Tenancy: person and event ids in another community or organisation give 404 (life_event_not_found)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const org1Id = newId();
    const org2Id = newId();
    const comm1A = newId();
    const comm1B = newId();
    const comm2 = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${org1Id}, 'tenancy-org1', 'au', 'implicit'),
            (${org2Id}, 'tenancy-org2', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${comm1A}, ${org1Id}, 'comm1a', 'au'),
            (${comm1B}, ${org1Id}, 'comm1b', 'au'),
            (${comm2}, ${org2Id}, 'comm2', 'au')
        `;
      });

      let personInComm1A = "";
      let eventInComm1A = "";

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: org1Id, communityId: comm1A }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Tenancy",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personInComm1A = person.personId;

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: person.personId,
            type: "baptism",
            date: "2020-01-01",
            place: null,
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          eventInComm1A = created.eventId;
        }),
      );

      // Caller in another community of same org (comm1B)
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: org1Id, communityId: comm1B }, async (tx) => {
          await expect(
            listLifeEvents(tx, kms, KEY_ARN, {
              childView: "presence",
              personId: personInComm1A,
              actorUserId: null,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          await expect(
            createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId: personInComm1A,
              type: "marriage",
              date: "2021-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          await expect(
            updateLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              eventId: eventInComm1A,
              version: 1,
              type: "marriage",
              date: "2021-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          // As app, querying life_events for another community's event id returns no rows
          const rowsFromOtherCommunity = await tx<{ id: string }[]>`
            select id::text from app.life_events where id = ${eventInComm1A}::uuid
          `;
          expect(rowsFromOtherCommunity).toHaveLength(0);
        }),
      );

      // Caller in another organisation (org2 / comm2)
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: org2Id, communityId: comm2 }, async (tx) => {
          await expect(
            listLifeEvents(tx, kms, KEY_ARN, {
              childView: "presence",
              personId: personInComm1A,
              actorUserId: null,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          await expect(
            createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId: personInComm1A,
              type: "marriage",
              date: "2021-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          await expect(
            updateLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              eventId: eventInComm1A,
              version: 1,
              type: "marriage",
              date: "2021-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("life_event_not_found"));

          // As app, querying life_events for another community's event id returns no rows
          const rowsFromOtherCommunity = await tx<{ id: string }[]>`
            select id::text from app.life_events where id = ${eventInComm1A}::uuid
          `;
          expect(rowsFromOtherCommunity).toHaveLength(0);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 10: Update takes version and bumps it; stale version throws conflict", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const appB = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin10-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin10-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Version",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: person.personId,
            type: "baptism",
            date: "2020-01-01",
            place: "Old Church",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          expect(created.version).toBe(1);

          const auditsBefore = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;

          // Stale version (e.g. 99 instead of 1)
          await expect(
            updateLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              eventId: created.eventId,
              version: 99,
              type: "baptism",
              date: "2020-01-01",
              place: "New Church",
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("conflict"));

          // Row unchanged
          const list = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: person.personId,
            actorUserId: null,
          });
          expect(list.items[0]?.place).toBe("Old Church");
          expect(list.items[0]?.version).toBe(1);

          // No audit event written
          const auditsAfter = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;
          expect(auditsAfter[0]?.n).toBe(auditsBefore[0]?.n);
        }),
      );

      // Deterministic concurrent two-connection test:
      // Writer A reads version 1 and passes in-code check, then waits.
      // Writer B updates to version 2 and commits.
      // Writer A resumes and executes SQL update where version = 1.
      // Only the SQL guard stops Writer A from overwriting Writer B.
      function createDeferred<T = void>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      }

      const aHasRead = createDeferred<void>();
      const bHasCommitted = createDeferred<void>();

      const kmsA: KmsPort = {
        ...kms,
        async decrypt(keyId, blob, context) {
          aHasRead.resolve();
          await bHasCommitted.promise;
          return kms.decrypt(keyId, blob, context);
        },
      };

      let concurrentPersonId = "";
      let concurrentEventId = "";

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Concurrent",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          concurrentPersonId = person.personId;

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: concurrentPersonId,
            type: "baptism",
            date: "2020-01-01",
            place: "Original Place",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          concurrentEventId = created.eventId;
        }),
      );

      const auditsBeforeA = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const rows = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;
          return rows[0]?.n ?? 0;
        }),
      );

      // Writer A starts in background transaction
      const writerAPromise = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (txA) => {
          return updateLifeEvent(txA, kmsA, KEY_ARN, {
            title: "Parish record",
            eventId: concurrentEventId,
            version: 1,
            type: "baptism",
            date: "2020-01-01",
            place: "Writer A Place",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
        }),
      );

      // Wait until Writer A has read row with version 1 and passed in-code check
      await aHasRead.promise;

      // Writer B updates row to version 2 on a second connection and commits
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(appB, { orgId: organisationId, communityId }, async (txB) => {
          const updatedB = await updateLifeEvent(txB, kms, KEY_ARN, {
            title: "Parish record",
            eventId: concurrentEventId,
            version: 1,
            type: "baptism",
            date: "2020-01-01",
            place: "Writer B Place",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          expect(updatedB.version).toBe(2);
        }),
      );

      // Let Writer A resume and attempt its SQL update
      bHasCommitted.resolve();

      // Writer A must be stopped by the SQL and version = 1 guard and throw conflict
      await expect(writerAPromise).rejects.toThrowError(new PeopleError("conflict"));

      // Verify row retains Writer B's update (place is "Writer B Place", version is 2)
      // and no audit event was written for Writer A
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const list = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: concurrentPersonId,
            actorUserId: null,
          });
          expect(list.items[0]?.place).toBe("Writer B Place");
          expect(list.items[0]?.version).toBe(2);

          const auditsAfter = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;
          // Exactly 1 new audit event from Writer B, 0 from Writer A
          expect(auditsAfter[0]?.n).toBe(auditsBeforeA + 1);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await appB.end({ timeout: 1 });
    }
  }, 20_000);

  it("Pin 11: Audit row written for list, create and update, holding ids only", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin11-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin11-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Audit",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });

          // Empty list audit: targetIds has [person.personId]
          await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: person.personId,
            actorUserId: null,
          });

          const emptyListAudits = await tx<{ action: string; target_ids: string[] }[]>`
            select action, target_ids
            from app.audit_events
            where action = 'people.life_event.listed'
            order by seq desc limit 1
          `;
          expect(emptyListAudits[0]?.target_ids).toEqual([person.personId]);

          // Create audit
          const SECRET_PLACE = "SecretCathedral123";
          const SECRET_NOTE = "PrivateNoteContent456";
          const SECRET_TITLE = "SecretTitleContent789";
          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: SECRET_TITLE,
            personId: person.personId,
            type: "marriage",
            date: "2022-04-12",
            place: SECRET_PLACE,
            notes: SECRET_NOTE,
            actorUserId: null,
            now: NOW,
          });

          const createAudits = await tx<
            { action: string; target_ids: string[]; payload: unknown }[]
          >`
            select action, target_ids, to_jsonb(a.*) as payload
            from app.audit_events a
            where action = 'people.life_event.created'
            order by seq desc limit 1
          `;
          expect(createAudits[0]?.target_ids).toEqual([created.eventId]);
          const createRowStr = JSON.stringify(createAudits[0]?.payload);
          expect(createRowStr).not.toContain(SECRET_TITLE);
          expect(createRowStr).not.toContain(SECRET_PLACE);
          expect(createRowStr).not.toContain(SECRET_NOTE);
          expect(createRowStr).not.toContain("marriage");
          expect(createRowStr).not.toContain("2022-04-12");

          // List audit with events: targetIds has event IDs
          await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: person.personId,
            actorUserId: null,
          });

          const listAudits = await tx<{ action: string; target_ids: string[]; payload: unknown }[]>`
            select action, target_ids, to_jsonb(a.*) as payload
            from app.audit_events a
            where action = 'people.life_event.listed'
            order by seq desc limit 1
          `;
          expect(listAudits[0]?.target_ids).toEqual([created.eventId]);
          const listRowStr = JSON.stringify(listAudits[0]?.payload);
          expect(listRowStr).not.toContain(SECRET_TITLE);
          expect(listRowStr).not.toContain(SECRET_PLACE);
          expect(listRowStr).not.toContain(SECRET_NOTE);

          // Update audit
          await updateLifeEvent(tx, kms, KEY_ARN, {
            title: SECRET_TITLE,
            eventId: created.eventId,
            version: 1,
            type: "marriage",
            date: "2022-04-12",
            place: "AnotherPlace",
            notes: "AnotherNote",
            actorUserId: null,
            now: NOW,
          });

          const updateAudits = await tx<
            { action: string; target_ids: string[]; payload: unknown }[]
          >`
            select action, target_ids, to_jsonb(a.*) as payload
            from app.audit_events a
            where action = 'people.life_event.updated'
            order by seq desc limit 1
          `;
          expect(updateAudits[0]?.target_ids).toEqual([created.eventId]);
          const updateRowStr = JSON.stringify(updateAudits[0]?.payload);
          expect(updateRowStr).not.toContain(SECRET_TITLE);
          expect(updateRowStr).not.toContain("AnotherPlace");
          expect(updateRowStr).not.toContain("AnotherNote");
          expect(updateRowStr).not.toContain("marriage");
          expect(updateRowStr).not.toContain("2022-04-12");

          // Update audit with non-null actorUserId: proves actor_id is the user and payload still holds no field value
          const actorUserId = newId();
          await updateLifeEvent(tx, kms, KEY_ARN, {
            title: SECRET_TITLE,
            eventId: created.eventId,
            version: 2,
            type: "marriage",
            date: "2022-04-12",
            place: "ActorPlace",
            notes: "ActorNote",
            actorUserId,
            now: NOW,
          });

          const actorAudits = await tx<
            { action: string; actor_id: string; target_ids: string[]; payload: unknown }[]
          >`
            select action, actor_id, target_ids, to_jsonb(a.*) as payload
            from app.audit_events a
            where action = 'people.life_event.updated'
            order by seq desc limit 1
          `;
          expect(actorAudits[0]?.target_ids).toEqual([created.eventId]);
          expect(actorAudits[0]?.actor_id).toBe(actorUserId);
          const actorRowStr = JSON.stringify(actorAudits[0]?.payload);
          expect(actorRowStr).not.toContain(SECRET_TITLE);
          expect(actorRowStr).not.toContain("ActorPlace");
          expect(actorRowStr).not.toContain("ActorNote");
          expect(actorRowStr).not.toContain("2022-04-12");

          // Activity entries carry the event id only, never the title.
          const activity = await tx<{ kind: string; row: unknown }[]>`
            select kind, to_jsonb(p.*) as row
            from app.person_activity p
            where person_id = ${person.personId}::uuid
          `;
          expect(activity.map((entry) => entry.kind)).toContain("life_event_updated");
          expect(JSON.stringify(activity)).not.toContain(SECRET_TITLE);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 12: Rejected create and update write no row, no audit row, and make no KMS call", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin12-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin12-parish', 'au')
        `;
      });

      let personId = "";
      let eventId = "";

      // Setup initial person and 1 valid life event
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Pin12",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personId = person.personId;

          const created = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId,
            type: "baptism",
            date: "2020-01-01",
            place: "Valid Church",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          eventId = created.eventId;
        }),
      );

      // Spy on KMS to ensure no unwrap/decrypt is called when validation rejects
      let kmsDecryptCalls = 0;
      let kmsGenerateCalls = 0;
      const spiedKms: KmsPort = {
        async decrypt(keyId, blob, context) {
          kmsDecryptCalls += 1;
          return kms.decrypt(keyId, blob, context);
        },
        async generateDataKey(keyId, context) {
          kmsGenerateCalls += 1;
          return kms.generateDataKey(keyId, context);
        },
      };

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const eventsBefore = await tx<{ n: number }[]>`
            select count(*)::int as n from app.life_events where person_id = ${personId}::uuid
          `;
          const createdAuditsBefore = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.created'
          `;
          const updatedAuditsBefore = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;

          // 1. Rejected create with future date: throws invalid_life_event
          await expect(
            createLifeEvent(tx, spiedKms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "marriage",
              date: "2099-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("invalid_life_event"));

          // No row written, no audit row written, no KMS call made
          const eventsAfterCreate = await tx<{ n: number }[]>`
            select count(*)::int as n from app.life_events where person_id = ${personId}::uuid
          `;
          expect(eventsAfterCreate[0]?.n).toBe(eventsBefore[0]?.n);

          const createdAuditsAfter = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.created'
          `;
          expect(createdAuditsAfter[0]?.n).toBe(createdAuditsBefore[0]?.n);
          expect(kmsDecryptCalls).toBe(0);
          expect(kmsGenerateCalls).toBe(0);

          // 2. Rejected update with future date: throws invalid_life_event
          await expect(
            updateLifeEvent(tx, spiedKms, KEY_ARN, {
              title: "Parish record",
              eventId,
              version: 1,
              type: "marriage",
              date: "2099-01-01",
              place: "Future Church",
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("invalid_life_event"));

          // Row unchanged, no update audit row written, no KMS call made
          const updatedAuditsAfter = await tx<{ n: number }[]>`
            select count(*)::int as n from app.audit_events where action = 'people.life_event.updated'
          `;
          expect(updatedAuditsAfter[0]?.n).toBe(updatedAuditsBefore[0]?.n);
          expect(kmsDecryptCalls).toBe(0);
          expect(kmsGenerateCalls).toBe(0);

          const list = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId,
            actorUserId: null,
          });
          expect(list.items[0]?.place).toBe("Valid Church");
          expect(list.items[0]?.version).toBe(1);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 13: Cap of 50 events per person throws too_many on 51st event", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin13-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin13-parish', 'au')
        `;
      });

      let personId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Cap",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personId = person.personId;
        }),
      );

      // Create 50 events using createLifeEvent (1 to 50 succeed)
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          for (let i = 0; i < 50; i += 1) {
            await createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "baptism",
              date: "2020-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            });
          }
        }),
      );

      // Exactly 50 events:
      // 1) listLifeEvents MUST succeed and return 50 items
      // 2) createLifeEvent MUST throw too_many and write no row
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const listed = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId,
            actorUserId: null,
          });
          expect(listed.items).toHaveLength(50);

          await expect(
            createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "marriage",
              date: "2021-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            }),
          ).rejects.toThrowError(new PeopleError("too_many"));

          const countRows = await tx<{ count: string }[]>`
            select count(*)::text as count
            from app.life_events
            where person_id = ${personId}::uuid
          `;
          expect(Number(countRows[0]?.count)).toBe(50);
        }),
      );

      // Direct insert 1 more to reach 51 total rows for person to test list cap
      const [sample] = await directSql<
        {
          event_type: Uint8Array;
          event_date: Uint8Array;
        }[]
      >`
        select event_type, event_date from app.life_events where person_id = ${personId}::uuid limit 1
      `;
      expect(sample).toBeDefined();

      const extraId = newId();
      await directSql`
        insert into app.life_events (
          id, org_id, community_id, person_id, version, event_type, event_date
        ) values (
          ${extraId}::uuid, ${organisationId}::uuid, ${communityId}::uuid, ${personId}::uuid, 1,
          ${sample!.event_type}, ${sample!.event_date}
        )
      `;

      // 51 events total: listLifeEvents MUST throw too_many
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await expect(
            listLifeEvents(tx, kms, KEY_ARN, {
              childView: "presence",
              personId,
              actorUserId: null,
            }),
          ).rejects.toThrowError(new PeopleError("too_many"));
        }),
      );
    } finally {
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("Pin 19: Create is atomic with its audit event and usage fact", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'pin19-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'pin19-parish', 'au')
        `;
      });

      let personId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Atomic",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personId = person.personId;
        }),
      );

      // Case A: createLifeEvent resolves before a subsequent forced tx failure
      let createdResult: { eventId: string; version: number } | undefined;
      await expect(
        withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
            createdResult = await createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "baptism",
              date: "2020-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            });
            // Assert createLifeEvent resolved inside transaction before forced failure
            expect(createdResult.eventId).toBeDefined();
            expect(createdResult.version).toBe(1);

            // Force tx failure
            await tx`select 'force failure'::int`;
          }),
        ),
      ).rejects.toThrow();

      expect(createdResult).toBeDefined();
      const failedEventId = createdResult!.eventId;

      // Check from direct connection: no life_events row, no audit row, and no usage fact exist
      const rowsA = await directSql<{ id: string }[]>`
        select id::text from app.life_events where id = ${failedEventId}::uuid
      `;
      expect(rowsA).toHaveLength(0);

      const auditRowsA = await directSql<{ id: string }[]>`
        select id::text from app.audit_events
        where org_id = ${organisationId}::uuid
          and action = 'people.life_event.created'
      `;
      expect(auditRowsA).toHaveLength(0);

      const usageRowsA = await directSql<{ org_id: string }[]>`
        select org_id::text from app.usage_facts_daily
        where org_id = ${organisationId}::uuid
          and feature_key = 'people.households'
      `;
      expect(usageRowsA).toHaveLength(0);

      // Case B: Case where audit append fails during createLifeEvent
      // Invalid requestId causes appendAuditEvent to reject after event and usage fact inserts
      await expect(
        withRequest({ requestId: "not-a-valid-uuid" }, () =>
          withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
            await createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "baptism",
              date: "2020-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            });
          }),
        ),
      ).rejects.toThrow(/requestId must be a UUID/);

      // Assert from direct connection (second connection) that everything rolled back:
      // no event row, no audit row, and no usage fact exist
      const rowsB = await directSql<{ id: string }[]>`
        select id::text from app.life_events where person_id = ${personId}::uuid
      `;
      expect(rowsB).toHaveLength(0);

      const auditRowsB = await directSql<{ id: string }[]>`
        select id::text from app.audit_events
        where org_id = ${organisationId}::uuid
          and action = 'people.life_event.created'
      `;
      expect(auditRowsB).toHaveLength(0);

      const usageRowsB = await directSql<{ org_id: string }[]>`
        select org_id::text from app.usage_facts_daily
        where org_id = ${organisationId}::uuid
          and feature_key = 'people.households'
      `;
      expect(usageRowsB).toHaveLength(0);
    } finally {
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("sorts life events newest date first in memory after decryption", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'sort-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'sort-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Sort",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });

          // Insert out of chronological order
          await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: person.personId,
            type: "baptism",
            date: "2010-01-01",
            now: NOW,
            actorUserId: null,
          });
          await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: person.personId,
            type: "first_communion",
            date: "2018-05-20",
            now: NOW,
            actorUserId: null,
          });
          await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: person.personId,
            type: "marriage",
            date: "2025-10-15",
            now: NOW,
            actorUserId: null,
          });

          const list = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId: person.personId,
            actorUserId: null,
          });

          expect(list.items.map((i) => i.date)).toEqual(["2025-10-15", "2018-05-20", "2010-01-01"]);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("F1: serialises concurrent creates on the person row so cap of 50 is strictly enforced", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'f1-concurrency-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'f1-concurrency-parish', 'au')
        `;
      });

      const scope = { orgId: organisationId, communityId };
      let personId = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Concurrency",
            familyName: "Subject",
            email: null,
            phone: null,
            actorUserId: null,
          });
          personId = person.personId;
        }),
      );

      // Seed 49 events
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          for (let i = 0; i < 49; i += 1) {
            await createLifeEvent(tx, kms, KEY_ARN, {
              title: "Parish record",
              personId,
              type: "baptism",
              date: "2020-01-01",
              place: null,
              notes: null,
              actorUserId: null,
              now: NOW,
            });
          }
        }),
      );

      // Tx1 acquires lock and creates 50th event, then holds open until releaseTx1
      let releaseTx1!: () => void;
      const tx1Hold = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });
      let tx1Started = false;

      const p1 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx1) => {
          const created = await createLifeEvent(tx1, kms, KEY_ARN, {
            title: "Parish record",
            personId,
            type: "marriage",
            date: "2020-01-02",
            place: "Church 1",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
          tx1Started = true;
          await tx1Hold;
          return created;
        }),
      );

      while (!tx1Started) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // Tx2 and Tx3 attempt concurrent createLifeEvent for the same person
      let tx2Pid: number | null = null;

      const p2 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx2) => {
          const pidRows = await tx2<{ pid: number }[]>`select pg_backend_pid() as pid`;
          tx2Pid = pidRows[0]!.pid;
          return createLifeEvent(tx2, kms, KEY_ARN, {
            title: "Parish record",
            personId,
            type: "funeral",
            date: "2020-01-03",
            place: "Church 2",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
        }),
      );

      const p3 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx3) => {
          return createLifeEvent(tx3, kms, KEY_ARN, {
            title: "Parish record",
            personId,
            type: "first_communion",
            date: "2020-01-04",
            place: "Church 3",
            notes: null,
            actorUserId: null,
            now: NOW,
          });
        }),
      );

      // Wait until Tx2 is waiting on 'Lock' in pg_stat_activity
      const start = Date.now();
      let tx2Locked = false;
      while (Date.now() - start < 10000) {
        if (tx2Pid !== null) {
          const stat = await directSql<{ wait_event_type: string | null }[]>`
            select wait_event_type from pg_stat_activity where pid = ${tx2Pid}
          `;
          if (stat[0]?.wait_event_type === "Lock") {
            tx2Locked = true;
            break;
          }
        }
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(tx2Locked).toBe(true);

      // Release Tx1 and let all complete
      releaseTx1();

      const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3]);

      // Exactly one succeeds, the other two reject with too_many
      expect(r1.status).toBe("fulfilled");
      expect(r2.status).toBe("rejected");
      expect(r3.status).toBe("rejected");
      expect((r2 as PromiseRejectedResult).reason).toEqual(new PeopleError("too_many"));
      expect((r3 as PromiseRejectedResult).reason).toEqual(new PeopleError("too_many"));

      // Total row count is exactly 50
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const countRows = await tx<{ count: string }[]>`
            select count(*)::text as count
            from app.life_events
            where person_id = ${personId}::uuid
              and org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
          `;
          expect(Number(countRows[0]?.count)).toBe(50);

          // listLifeEvents still succeeds
          const list = await listLifeEvents(tx, kms, KEY_ARN, {
            childView: "presence",
            personId,
            actorUserId: null,
          });
          expect(list.items).toHaveLength(50);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("asserts key id in stored ciphertext envelope: household key for minor on create and update, community key for adult on create and update", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'envelope-keyid-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'envelope-keyid-comm', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            label: "Smith Family",
            actorUserId: null,
            now: NOW,
          });

          const guardian = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "John",
            familyName: "Smith",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2015-06-01",
            givenName: "Tommy",
            familyName: "Smith",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const commKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const hhKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);

          const expectedCommKeyBytes = uuidToBytes(commKeys.keyId);
          const expectedHhKeyBytes = uuidToBytes(hhKeys.keyId);

          // 1. Minor event create: stored envelope has household key id
          const minorCreated = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: minor.personId,
            type: "first_communion",
            date: "2025-05-18",
            place: "St Jude's",
            notes: "Communion notes",
            actorUserId: null,
            now: NOW,
          });

          const [minorCreateRow] = await tx<
            {
              event_type: Uint8Array;
              place: Uint8Array;
              notes: Uint8Array;
            }[]
          >`
            select event_type, place, notes from app.life_events where id = ${minorCreated.eventId}::uuid
          `;
          expect(extractEnvelopeKeyId(minorCreateRow!.event_type)).toEqual(expectedHhKeyBytes);
          expect(extractEnvelopeKeyId(minorCreateRow!.place)).toEqual(expectedHhKeyBytes);
          expect(extractEnvelopeKeyId(minorCreateRow!.notes)).toEqual(expectedHhKeyBytes);

          // 2. Minor event update: stored envelope has household key id
          await updateLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            eventId: minorCreated.eventId,
            version: 1,
            type: "first_communion",
            date: "2025-05-19",
            place: "St Jude's Cathedral",
            notes: "Updated notes",
            actorUserId: null,
            now: NOW,
          });

          const [minorUpdateRow] = await tx<
            {
              event_type: Uint8Array;
              place: Uint8Array;
              notes: Uint8Array;
            }[]
          >`
            select event_type, place, notes from app.life_events where id = ${minorCreated.eventId}::uuid
          `;
          expect(extractEnvelopeKeyId(minorUpdateRow!.event_type)).toEqual(expectedHhKeyBytes);
          expect(extractEnvelopeKeyId(minorUpdateRow!.place)).toEqual(expectedHhKeyBytes);
          expect(extractEnvelopeKeyId(minorUpdateRow!.notes)).toEqual(expectedHhKeyBytes);

          // 3. Adult event create: stored envelope has community key id
          const adultCreated = await createLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            personId: guardian.personId,
            type: "marriage",
            date: "2010-09-12",
            place: "St Joseph's",
            notes: "Marriage record",
            actorUserId: null,
            now: NOW,
          });

          const [adultCreateRow] = await tx<
            {
              event_type: Uint8Array;
              place: Uint8Array;
              notes: Uint8Array;
            }[]
          >`
            select event_type, place, notes from app.life_events where id = ${adultCreated.eventId}::uuid
          `;
          expect(extractEnvelopeKeyId(adultCreateRow!.event_type)).toEqual(expectedCommKeyBytes);
          expect(extractEnvelopeKeyId(adultCreateRow!.place)).toEqual(expectedCommKeyBytes);
          expect(extractEnvelopeKeyId(adultCreateRow!.notes)).toEqual(expectedCommKeyBytes);

          // 4. Adult event update: stored envelope has community key id
          await updateLifeEvent(tx, kms, KEY_ARN, {
            title: "Parish record",
            eventId: adultCreated.eventId,
            version: 1,
            type: "marriage",
            date: "2010-09-12",
            place: "St Joseph's Cathedral",
            notes: "Updated marriage record",
            actorUserId: null,
            now: NOW,
          });

          const [adultUpdateRow] = await tx<
            {
              event_type: Uint8Array;
              place: Uint8Array;
              notes: Uint8Array;
            }[]
          >`
            select event_type, place, notes from app.life_events where id = ${adultCreated.eventId}::uuid
          `;
          expect(extractEnvelopeKeyId(adultUpdateRow!.event_type)).toEqual(expectedCommKeyBytes);
          expect(extractEnvelopeKeyId(adultUpdateRow!.place)).toEqual(expectedCommKeyBytes);
          expect(extractEnvelopeKeyId(adultUpdateRow!.notes)).toEqual(expectedCommKeyBytes);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("an adult's title is sealed under the community key and a child's under the household key", async () => {
    await withTitleTenant("title-keys", async (tx, kms, communityId) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      // The adult belongs to a family, so a household key exists to be wrongly used.
      const adult = await createTitlePerson(tx, kms, household.householdId, "1990-05-15");
      const child = await createTitlePerson(tx, kms, household.householdId, null);
      const commKeys = await communityFieldKeys(tx, kms, KEY_ARN);
      const hhKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);

      const openTitle = async (eventId: string, enc: typeof commKeys.enc) => {
        const [row] = await tx<{ title: Uint8Array }[]>`
          select title from app.life_events where id = ${eventId}::uuid
        `;
        const plain = await decrypt(asCiphertext(row!.title), async () => enc, {
          tag: "chub/field/v1",
          label: "people.life_event_title",
          rowId: uuidToBytes(eventId),
          communityId: uuidToBytes(communityId),
        });
        return new TextDecoder().decode(plain);
      };

      const fields = { type: "baptism", date: "2020-01-01", actorUserId: null, now: NOW };
      const adultEvent = await createLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        personId: adult,
        title: "Adult baptism",
      });
      expect(await openTitle(adultEvent.eventId, commKeys.enc)).toBe("Adult baptism");
      await expect(openTitle(adultEvent.eventId, hhKeys.enc)).rejects.toThrow();

      await updateLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        eventId: adultEvent.eventId,
        version: 1,
        title: "Adult baptism, corrected",
      });
      expect(await openTitle(adultEvent.eventId, commKeys.enc)).toBe("Adult baptism, corrected");
      await expect(openTitle(adultEvent.eventId, hhKeys.enc)).rejects.toThrow();

      const childEvent = await createLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        personId: child,
        title: "Child baptism",
      });
      expect(await openTitle(childEvent.eventId, hhKeys.enc)).toBe("Child baptism");
      await expect(openTitle(childEvent.eventId, commKeys.enc)).rejects.toThrow();

      await updateLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        eventId: childEvent.eventId,
        version: 1,
        title: "Child baptism, corrected",
      });
      expect(await openTitle(childEvent.eventId, hhKeys.enc)).toBe("Child baptism, corrected");
      await expect(openTitle(childEvent.eventId, commKeys.enc)).rejects.toThrow();
      const childList = await listLifeEvents(tx, kms, KEY_ARN, {
        childView: "admin",
        personId: child,
        actorUserId: null,
      });
      expect(childList.items).toEqual([{ eventId: childEvent.eventId, version: 2 }]);
    });
  });

  it("a child's list item is exactly the event id and version, never its title", async () => {
    await withTitleTenant("child-item", async (tx, kms) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const child = await createTitlePerson(tx, kms, household.householdId, null);
      const created = await createLifeEvent(tx, kms, KEY_ARN, {
        personId: child,
        title: "Child christening",
        type: "baptism",
        date: "2020-01-01",
        actorUserId: null,
        now: NOW,
      });
      const listed = await listLifeEvents(tx, kms, KEY_ARN, {
        childView: "admin",
        personId: child,
        actorUserId: null,
      });
      expect(listed.items).toStrictEqual([{ eventId: created.eventId, version: 1 }]);
    });
  });

  it("requires a title on create and update, trims it, and lists an old row with null", async () => {
    await withTitleTenant("title-rules", async (tx, kms) => {
      const adult = await createTitlePerson(tx, kms, null, "1990-05-15");
      const fields = { type: "baptism", date: "2020-01-01", actorUserId: null, now: NOW };
      const list = () =>
        listLifeEvents(tx, kms, KEY_ARN, {
          childView: "presence",
          personId: adult,
          actorUserId: null,
        });

      for (const title of ["", "   ", "a".repeat(201)]) {
        await expect(
          createLifeEvent(tx, kms, KEY_ARN, { ...fields, personId: adult, title }),
        ).rejects.toMatchObject({ code: "invalid_life_event" });
      }
      expect((await list()).items).toEqual([]);

      const created = await createLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        personId: adult,
        title: "  First title  ",
      });
      expect((await list()).items[0]?.title).toBe("First title");

      for (const title of ["", "   ", "a".repeat(201)]) {
        await expect(
          updateLifeEvent(tx, kms, KEY_ARN, {
            ...fields,
            eventId: created.eventId,
            version: 1,
            title,
          }),
        ).rejects.toMatchObject({ code: "invalid_life_event" });
      }
      await updateLifeEvent(tx, kms, KEY_ARN, {
        ...fields,
        eventId: created.eventId,
        version: 1,
        title: "  Second title  ",
      });
      expect((await list()).items[0]?.title).toBe("Second title");

      // A row saved before events had titles.
      await tx`update app.life_events set title = null where id = ${created.eventId}::uuid`;
      expect((await list()).items[0]?.title).toBeNull();
    });
  });
});

type TitleTx = Parameters<typeof createPerson>[0];

async function withTitleTenant(
  slug: string,
  run: (tx: TitleTx, kms: KmsPort, communityId: string) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const organisationId = newId();
  const communityId = newId();
  const unique = `${slug}-${communityId.slice(-12)}`;
  const kms = createLocalKmsPort();
  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${unique}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${organisationId}, ${unique}, 'au')
      `;
    });
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
        run(tx, kms, communityId),
      ),
    );
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

// An adult when a birth date is given, a child of the family when it is not.
async function createTitlePerson(
  tx: TitleTx,
  kms: KmsPort,
  householdId: string | null,
  dateOfBirth: string | null,
): Promise<string> {
  const person = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: false,
    householdId,
    dateOfBirth,
    givenName: "Title",
    familyName: "Subject",
    email: null,
    phone: null,
    actorUserId: null,
  });
  return person.personId;
}

describe("family events", () => {
  const FAMILY_FIELDS = {
    title: "House blessing",
    type: "other",
    date: "2020-02-02",
    place: "12 Marchetti Street",
    notes: "Blessed after the move",
    actorUserId: null,
    now: NOW,
  };
  const SEALED = [
    ["title", "people.life_event_title"],
    ["event_type", "people.life_event_type"],
    ["event_date", "people.life_event_date"],
    ["place", "people.life_event_place"],
    ["notes", "people.life_event_notes"],
  ] as const;

  it("a family event is sealed under the household key on create and update, not the community key", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const created = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
      );
      expect(created.version).toBe(1);

      const expectSealed = (values: string[]) =>
        world.run(world.home, async (tx) => {
          const [row] = await tx<
            (Record<(typeof SEALED)[number][0], Uint8Array> & {
              person_id: string | null;
              household_id: string;
            })[]
          >`
            select title, event_type, event_date, place, notes,
                   person_id::text as person_id, household_id::text as household_id
            from app.life_events where id = ${created.eventId}::uuid
          `;
          expect(row?.person_id).toBeNull();
          expect(row?.household_id).toBe(householdId);
          const commKeys = await communityFieldKeys(tx, world.kms, KEY_ARN);
          const hhKeys = await householdFieldKeys(tx, world.kms, KEY_ARN, householdId);
          for (const [index, [column, label]] of SEALED.entries()) {
            const aad = {
              tag: "chub/field/v1" as const,
              label,
              rowId: uuidToBytes(created.eventId),
              communityId: uuidToBytes(world.home.communityId),
            };
            const bytes = asCiphertext(row![column]);
            await expect(decrypt(bytes, async () => commKeys.enc, aad)).rejects.toThrow();
            const plain = await decrypt(bytes, async () => hhKeys.enc, aad);
            expect(new TextDecoder().decode(plain)).toBe(values[index]);
          }
        });

      await expectSealed([
        "House blessing",
        "other",
        "2020-02-02",
        "12 Marchetti Street",
        "Blessed after the move",
      ]);

      const updated = await world.run(world.home, (tx) =>
        updateLifeEvent(tx, world.kms, KEY_ARN, {
          eventId: created.eventId,
          version: 1,
          title: "Wedding anniversary",
          type: "anniversary",
          date: "2021-03-03",
          place: "The parish hall",
          notes: "Silver",
          actorUserId: null,
          now: NOW,
        }),
      );
      expect(updated.version).toBe(2);
      await expectSealed([
        "Wedding anniversary",
        "anniversary",
        "2021-03-03",
        "The parish hall",
        "Silver",
      ]);

      await expect(
        world.run(world.home, (tx) =>
          updateLifeEvent(tx, world.kms, KEY_ARN, {
            ...FAMILY_FIELDS,
            eventId: created.eventId,
            version: 1,
          }),
        ),
      ).rejects.toMatchObject({ code: "conflict" });
    });
  });

  it("refuses a create that names both a person and a family, or neither", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const personId = await world.run(world.home, (tx) =>
        createTitlePerson(tx, world.kms, householdId, "1990-05-15"),
      );
      for (const subject of [{ personId, householdId }, {}]) {
        await expect(
          world.run(world.home, (tx) =>
            createLifeEvent(tx, world.kms, KEY_ARN, {
              ...FAMILY_FIELDS,
              ...subject,
            } as unknown as Parameters<typeof createLifeEvent>[3]),
          ),
        ).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(await world.eventCount()).toBe(0);
    });
  });

  it("a family of another community or organisation answers missing on create, and no row is written", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      for (const scope of [world.sibling, world.otherOrg]) {
        // The caller's community has its own keys, as a real one would.
        await world.household(scope);
        const outcome = await world
          .run(scope, (tx) =>
            createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
          )
          .then(
            () => "created",
            (error: unknown) => error,
          );
        expect.soft(outcome).toEqual(new PeopleError("life_event_not_found"));
        expect.soft(await world.eventCount()).toBe(0);
      }
    });
  });

  it("a family event of another community or organisation answers missing on update", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const created = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
      );
      for (const scope of [world.sibling, world.otherOrg]) {
        await world.household(scope);
        await expect(
          world.run(scope, (tx) =>
            updateLifeEvent(tx, world.kms, KEY_ARN, {
              ...FAMILY_FIELDS,
              eventId: created.eventId,
              version: 1,
            }),
          ),
        ).rejects.toMatchObject({ code: "life_event_not_found" });
      }
    });
  });

  it("a hidden family answers missing on create and update", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const created = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
      );
      await world.run(world.home, async (tx) => {
        await tx`
          update app.households set deleted_at = now(), deleted_by = ${newId()}::uuid
          where id = ${householdId}::uuid
        `;
      });
      await expect(
        world.run(world.home, (tx) =>
          createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
        ),
      ).rejects.toMatchObject({ code: "life_event_not_found" });
      await expect(
        world.run(world.home, (tx) =>
          updateLifeEvent(tx, world.kms, KEY_ARN, {
            ...FAMILY_FIELDS,
            eventId: created.eventId,
            version: 1,
          }),
        ),
      ).rejects.toMatchObject({ code: "life_event_not_found" });
      expect(await world.eventCount()).toBe(1);
    });
  });

  it("a hidden family event answers missing on update", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const created = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
      );
      await world.run(world.home, (tx) => hideEvent(tx, created.eventId));
      await expect(
        world.run(world.home, (tx) =>
          updateLifeEvent(tx, world.kms, KEY_ARN, {
            ...FAMILY_FIELDS,
            eventId: created.eventId,
            version: 1,
          }),
        ),
      ).rejects.toMatchObject({ code: "life_event_not_found" });
    });
  });

  it("a family has its own cap of 50 visible family events; hidden ones are not counted", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      await world.run(world.home, async (tx) => {
        // A member's own event does not count toward the family's cap.
        const personId = await createTitlePerson(tx, world.kms, householdId, "1990-05-15");
        await createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, personId });
      });
      const create = () =>
        world.run(world.home, (tx) =>
          createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
        );
      const first = await create();
      await world.run(world.home, async (tx) => {
        for (let i = 1; i < 50; i += 1) {
          await createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId });
        }
      });
      await expect(create()).rejects.toMatchObject({ code: "too_many" });

      await world.run(world.home, (tx) => hideEvent(tx, first.eventId));
      await expect(create()).resolves.toMatchObject({ version: 1 });
      await expect(create()).rejects.toMatchObject({ code: "too_many" });
    });
  });

  it("serialises concurrent family creates on the household row", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      await world.run(world.home, async (tx) => {
        for (let i = 0; i < 49; i += 1) {
          await createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId });
        }
      });
      const create = (tx: TitleTx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId });

      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      const first = world.run(world.home, async (tx) => {
        await create(tx);
        firstStarted();
        await hold;
      });
      await started;
      const second = world.run(world.home, create);
      const settled = second.then(
        () => "created",
        (error: unknown) => error,
      );
      // The second create waits for the first: it has not answered while the row is locked.
      const early = await Promise.race([
        settled,
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 500)),
      ]);
      release();
      await first;
      expect(early).toBe("waiting");
      expect(await settled).toEqual(new PeopleError("too_many"));
      expect(await world.eventCount()).toBe(50);
    });
  });

  it("a family event records a usage fact and an ids-only audit row, and no activity entry", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const usage = async () => {
        const rows = await world.direct<{ n: number }[]>`
          select coalesce(sum(success_count), 0)::int as n from app.usage_facts_daily
          where org_id = ${world.home.orgId}::uuid and feature_key = 'people.households'
        `;
        return rows[0]!.n;
      };
      const before = await usage();
      const created = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, { ...FAMILY_FIELDS, householdId }),
      );
      expect(await usage()).toBe(before + 1);
      await world.run(world.home, (tx) =>
        updateLifeEvent(tx, world.kms, KEY_ARN, {
          ...FAMILY_FIELDS,
          eventId: created.eventId,
          version: 1,
        }),
      );

      const audits = await world.direct<{ action: string; target_ids: string[] }[]>`
        select action, target_ids::text[] as target_ids from app.audit_events
        where org_id = ${world.home.orgId}::uuid and action like 'people.life_event.%'
        order by seq
      `;
      expect(audits.map((row) => [row.action, row.target_ids])).toEqual([
        ["people.life_event.created", [created.eventId]],
        ["people.life_event.updated", [created.eventId]],
      ]);
      const activity = await world.direct<{ n: number }[]>`
        select count(*)::int as n from app.person_activity
        where org_id = ${world.home.orgId}::uuid
      `;
      expect(activity[0]!.n).toBe(0);
    });
  });
});

type FamilyScope = { orgId: string; communityId: string };

type FamilyWorld = {
  kms: KmsPort;
  home: FamilyScope;
  // Another community of the same organisation, and another organisation.
  sibling: FamilyScope;
  otherOrg: FamilyScope;
  direct: ReturnType<typeof createPlaintextDirectSql>;
  run: <T>(scope: FamilyScope, work: (tx: TitleTx) => Promise<T>) => Promise<T>;
  household: (scope: FamilyScope) => Promise<string>;
  eventCount: () => Promise<number>;
};

async function withFamilyWorld(run: (world: FamilyWorld) => Promise<void>): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  const home = { orgId: newId(), communityId: newId() };
  const sibling = { orgId: home.orgId, communityId: newId() };
  const otherOrg = { orgId: newId(), communityId: newId() };
  const inScope = <T>(scope: FamilyScope, work: (tx: TitleTx) => Promise<T>): Promise<T> =>
    withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, work));
  try {
    await platform.begin(async (tx) => {
      for (const orgId of [home.orgId, otherOrg.orgId]) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgId}, ${`family-event-${orgId.slice(-12)}`}, 'au', 'implicit')
        `;
      }
      for (const scope of [home, sibling, otherOrg]) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${scope.communityId}, ${scope.orgId},
                  ${`family-event-${scope.communityId.slice(-12)}`}, 'au')
        `;
      }
    });
    await run({
      kms,
      home,
      sibling,
      otherOrg,
      direct,
      run: inScope,
      household: async (scope) => {
        const created = await inScope(scope, (tx) =>
          createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }),
        );
        return created.householdId;
      },
      // Every event of the two organisations, whatever community or subject it has.
      eventCount: async () => {
        const rows = await direct<{ n: number }[]>`
          select count(*)::int as n from app.life_events
          where org_id in (${home.orgId}::uuid, ${otherOrg.orgId}::uuid)
        `;
        return rows[0]!.n;
      },
    });
  } finally {
    await direct.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

async function hideEvent(tx: TitleTx, eventId: string): Promise<void> {
  await tx`
    update app.life_events set deleted_at = now(), deleted_by = ${newId()}::uuid
    where id = ${eventId}::uuid
  `;
}

describe("family list", () => {
  const FIELDS = { type: "other", actorUserId: null, now: NOW } as const;

  type Subject = { personId: string } | { householdId: string };

  async function addEvent(
    world: FamilyWorld,
    subject: Subject,
    title: string,
    date: string,
  ): Promise<string> {
    const created = await world.run(world.home, (tx) =>
      createLifeEvent(tx, world.kms, KEY_ARN, { ...FIELDS, ...subject, title, date }),
    );
    return created.eventId;
  }

  function addMember(world: FamilyWorld, householdId: string, dateOfBirth: string) {
    return world.run(world.home, (tx) =>
      createTitlePerson(tx, world.kms, householdId, dateOfBirth),
    );
  }

  const addAdult = (world: FamilyWorld, householdId: string) =>
    addMember(world, householdId, "1990-05-15");

  function list(
    world: FamilyWorld,
    householdId: string,
    scope: FamilyScope = world.home,
    childView: "presence" | "admin" = "presence",
  ) {
    return world.run(scope, (tx) =>
      listFamilyLifeEvents(tx, world.kms, KEY_ARN, { householdId, childView, actorUserId: null }),
    );
  }

  // Hides one row with the table's user triggers off, as the plan preamble says.
  async function hideRow(
    world: FamilyWorld,
    table: "households" | "persons" | "life_events",
    id: string,
  ): Promise<void> {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(world.direct, world.home, async (tx) => {
        await tx.unsafe(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
        const hidden = await tx`
          update ${tx(`app.${table}`)} set deleted_at = now(), deleted_by = ${newId()}::uuid
          where id = ${id}::uuid
          returning id
        `;
        expect(hidden).toHaveLength(1);
        await tx.unsafe(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
      }),
    );
  }

  const idsOf = (result: { items: { eventId: string }[] }) =>
    result.items.map((item) => item.eventId);

  async function listAudits(world: FamilyWorld) {
    return world.direct<Record<string, unknown>[]>`
      select action, purpose, target_ids::text[] as target_ids, to_jsonb(a)::text as whole
      from app.audit_events a
      where org_id = ${world.home.orgId}::uuid and action = 'people.life_event.listed'
      order by seq
    `;
  }

  it("holds the family's and its adults' events, each with its subject", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const adultId = await addAdult(world, householdId);
      const familyEvent = await world.run(world.home, (tx) =>
        createLifeEvent(tx, world.kms, KEY_ARN, {
          ...FIELDS,
          householdId,
          title: "House blessing",
          date: "2021-04-04",
          place: "12 Marchetti Street",
          notes: "After the move",
        }),
      );
      const adultEvent = await addEvent(world, { personId: adultId }, "Wedding", "2020-03-03");
      // Another family's events are not part of this one.
      const otherHouseholdId = await world.household(world.home);
      const stranger = await addAdult(world, otherHouseholdId);
      await addEvent(world, { householdId: otherHouseholdId }, "Elsewhere", "2022-01-01");
      await addEvent(world, { personId: stranger }, "Elsewhere too", "2022-01-02");

      expect(await list(world, householdId)).toEqual({
        items: [
          {
            eventId: familyEvent.eventId,
            version: 1,
            title: "House blessing",
            type: "other",
            date: "2021-04-04",
            place: "12 Marchetti Street",
            notes: "After the move",
            subject: "family",
          },
          {
            eventId: adultEvent,
            version: 1,
            title: "Wedding",
            type: "other",
            date: "2020-03-03",
            place: null,
            notes: null,
            subject: adultId,
          },
        ],
        truncated: false,
      });
    });
  });

  it("orders by date, then by id for equal dates, newest first", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const personId = await addAdult(world, householdId);
      const oldest = await addEvent(world, { householdId }, "a", "2001-01-01");
      const sameDay: string[] = [];
      for (const subject of [{ householdId }, { personId }, { householdId }, { personId }]) {
        sameDay.push(await addEvent(world, subject, "b", "2010-10-10"));
      }
      const newest = await addEvent(world, { personId }, "c", "2019-09-09");

      expect(idsOf(await list(world, householdId))).toEqual([
        newest,
        ...[...sameDay].sort().reverse(),
        oldest,
      ]);
    });
  });

  it("never holds a child's event, whatever the child view", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const adultId = await addAdult(world, householdId);
      const childId = await addMember(world, householdId, "2020-01-01");
      const adultEvent = await addEvent(world, { personId: adultId }, "Wedding", "2020-03-03");
      await addEvent(world, { personId: childId }, "Baptism", "2021-03-03");

      for (const childView of ["presence", "admin"] as const) {
        expect(idsOf(await list(world, householdId, world.home, childView))).toEqual([adultEvent]);
      }
    });
  });

  it("leaves out the events of a hidden adult", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const kept = await addAdult(world, householdId);
      const hidden = await addAdult(world, householdId);
      const familyEvent = await addEvent(world, { householdId }, "Blessing", "2018-01-01");
      const keptEvent = await addEvent(world, { personId: kept }, "Kept", "2019-01-01");
      await addEvent(world, { personId: hidden }, "Hidden", "2020-01-01");
      await hideRow(world, "persons", hidden);

      expect(idsOf(await list(world, householdId))).toEqual([keptEvent, familyEvent]);
    });
  });

  it("leaves out a hidden event, the family's or an adult's", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const personId = await addAdult(world, householdId);
      const familyKept = await addEvent(world, { householdId }, "Kept", "2018-01-01");
      const adultKept = await addEvent(world, { personId }, "Kept", "2019-01-01");
      const familyHidden = await addEvent(world, { householdId }, "Gone", "2020-01-01");
      const adultHidden = await addEvent(world, { personId }, "Gone", "2021-01-01");
      await hideRow(world, "life_events", familyHidden);
      await hideRow(world, "life_events", adultHidden);

      expect(idsOf(await list(world, householdId))).toEqual([adultKept, familyKept]);
    });
  });

  it("answers missing for a hidden family", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const personId = await addAdult(world, householdId);
      await addEvent(world, { householdId }, "Blessing", "2018-01-01");
      await addEvent(world, { personId }, "Wedding", "2019-01-01");
      await hideRow(world, "households", householdId);

      await expect(list(world, householdId)).rejects.toEqual(
        new PeopleError("life_event_not_found"),
      );
      expect(await listAudits(world)).toEqual([]);
    });
  });

  it("answers missing for a family of another community or organisation", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      const personId = await addAdult(world, householdId);
      await addEvent(world, { householdId }, "Blessing", "2018-01-01");
      await addEvent(world, { personId }, "Wedding", "2019-01-01");

      for (const scope of [world.sibling, world.otherOrg]) {
        const own = await world.household(scope);
        await expect(list(world, householdId, scope)).rejects.toEqual(
          new PeopleError("life_event_not_found"),
        );
        expect(await list(world, own, scope)).toEqual({ items: [], truncated: false });
      }
      expect(idsOf(await list(world, householdId))).toHaveLength(2);
    });
  });

  it("cuts to the newest 200 and says so at 201 events", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      // Five adults with 39 events each and six family events, inside both caps of 50.
      const subjects: (string | null)[] = [];
      for (let adult = 0; adult < 5; adult += 1) {
        const personId = await addAdult(world, householdId);
        for (let i = 0; i < 39; i += 1) {
          subjects.push(personId);
        }
      }
      for (let i = 0; i < 6; i += 1) {
        subjects.push(null);
      }
      expect(subjects).toHaveLength(201);

      // One insert, sealed as the service seals. No title: a row from before events had one.
      const ids = await world.run(world.home, async (tx) => {
        const community = await communityFieldKeys(tx, world.kms, KEY_ARN);
        const family = await householdFieldKeys(tx, world.kms, KEY_ARN, householdId);
        const rows = [];
        for (const [index, personId] of subjects.entries()) {
          const id = newId();
          const keys = personId === null ? family : community;
          const sealed = async (label: string, value: string) =>
            Buffer.from(
              await encrypt(keys.enc, new TextEncoder().encode(value), uuidToBytes(keys.keyId), {
                tag: "chub/field/v1",
                label,
                rowId: uuidToBytes(id),
                communityId: uuidToBytes(world.home.communityId),
              }),
            );
          // Row 0 is the oldest, one day apart.
          const date = new Date(Date.UTC(2000, 0, 1 + index)).toISOString().slice(0, 10);
          rows.push({
            id,
            org_id: world.home.orgId,
            community_id: world.home.communityId,
            person_id: personId,
            household_id: personId === null ? householdId : null,
            version: 1,
            event_type: await sealed("people.life_event_type", "other"),
            event_date: await sealed("people.life_event_date", date),
          });
        }
        await tx`insert into app.life_events ${tx(rows)}`;
        return rows.map((row) => row.id);
      });

      const full = await list(world, householdId);
      expect(full.truncated).toBe(true);
      expect(idsOf(full)).toEqual(ids.slice(1).reverse());
      expect(full.items[0]?.title).toBeNull();
      const [audit] = await listAudits(world);
      expect(audit?.["target_ids"]).toEqual(idsOf(full));

      await hideRow(world, "life_events", ids[200]!);
      const exact = await list(world, householdId);
      expect(exact.truncated).toBe(false);
      expect(idsOf(exact)).toEqual(ids.slice(0, 200).reverse());
    });
  });

  it("writes one audit row per list, ids only, the family's id when the list is empty", async () => {
    await withFamilyWorld(async (world) => {
      const householdId = await world.household(world.home);
      await list(world, householdId);
      const eventId = await world.run(world.home, async (tx) => {
        const created = await createLifeEvent(tx, world.kms, KEY_ARN, {
          ...FIELDS,
          householdId,
          title: "Quillfeather blessing",
          date: "2017-07-17",
          place: "Quillfeather Hall",
          notes: "Quillfeather notes",
        });
        return created.eventId;
      });
      await list(world, householdId);

      const audits = await listAudits(world);
      expect(audits.map((row) => [row["action"], row["purpose"], row["target_ids"]])).toEqual([
        ["people.life_event.listed", "people.life_event.listed", [householdId]],
        ["people.life_event.listed", "people.life_event.listed", [eventId]],
      ]);
      for (const row of audits) {
        expect(row["whole"]).not.toContain("Quillfeather");
        expect(row["whole"]).not.toContain("2017-07-17");
      }
    });
  });
});
