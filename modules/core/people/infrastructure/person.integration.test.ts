import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { blindIndex, decrypt, type Ciphertext, type KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  attachTag,
  createHousehold,
  createPerson,
  createTag,
  linkGuardian,
  readPerson,
  updatePerson,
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

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-10-11T00:00:00+11:00");
type Counted =
  | "persons"
  | "households"
  | "tags"
  | "household_keys"
  | "guardian_links"
  | "person_tag_links"
  | "person_activity";

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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

describe("person create and read", () => {
  it("stores an adult in the community and a minor in the household", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const otherOrganisationId = newId();
    const otherCommunityId = newId();
    const kms = createLocalKmsPort();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'person-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'person-parish', 'au')
        `;
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${otherOrganisationId}, 'other-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunityId}, ${otherOrganisationId}, 'other-parish', 'au')
        `;
      });

      const adultId = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await expect(
            createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: false,
              householdId: null,
              dateOfBirth: null,
              givenName: "Ned",
              familyName: "Example",
              email: null,
              phone: null,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "household_required" });
          const none = await tx<{ n: number }[]>`select count(*)::int as n from app.persons`;
          expect(none).toEqual([{ n: 0 }]);

          const created = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: null,
            dateOfBirth: "2008-10-11",
            givenName: "Ada",
            familyName: "Example",
            email: "ada@example.com",
            phone: "+61 412 345 678",
            actorUserId: null,
          });
          const row = await tx<
            {
              version: number;
              is_minor: boolean;
              age_basis: string;
              birthday_md: number | null;
              given_name: string | null;
              family_name: string | null;
              given_name_restricted: Uint8Array | null;
              family_name_restricted: Uint8Array | null;
              email: Uint8Array | null;
              phone: Uint8Array | null;
            }[]
          >`
            select
              version,
              is_minor, age_basis, birthday_md, given_name, family_name,
              given_name_restricted, family_name_restricted, email, phone
            from app.persons
            where id = ${created.personId}::uuid
          `;
          expect(row).toEqual([
            {
              version: 1,
              is_minor: false,
              age_basis: "date_of_birth",
              birthday_md: 1011,
              given_name: "Ada",
              family_name: "Example",
              given_name_restricted: null,
              family_name_restricted: null,
              email: expect.any(Uint8Array),
              phone: expect.any(Uint8Array),
            },
          ]);
          const communityKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const emailBytes = row[0]?.email;
          const phoneBytes = row[0]?.phone;
          if (emailBytes == null || phoneBytes == null) {
            throw new Error("adult contact ciphertext is missing");
          }
          const emailPlain = await decrypt(
            asCiphertext(emailBytes),
            async () => communityKeys.enc,
            {
              tag: "chub/field/v1",
              label: "people.email",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            },
          );
          const phonePlain = await decrypt(
            asCiphertext(phoneBytes),
            async () => communityKeys.enc,
            {
              tag: "chub/field/v1",
              label: "people.phone",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            },
          );
          expect(new TextDecoder().decode(emailPlain)).toBe("ada@example.com");
          expect(new TextDecoder().decode(phonePlain)).toBe("61412345678");

          const read = await readPerson(tx, kms, KEY_ARN, {
            personId: created.personId,
            actorUserId: null,
          });
          expect(read).toEqual({
            personId: created.personId,
            householdId: null,
            isMinor: false,
            ageBasis: "date_of_birth",
            birthdayMd: 1011,
            givenName: "Ada",
            familyName: "Example",
            email: "ada@example.com",
            phone: "61412345678",
            dateOfBirth: "2008-10-11",
            gender: null,
            address: null,
            version: 1,
            status: "active",
            source: "manual",
          });
          const createdAudit = await tx<{ n: number }[]>`
            select count(*)::int as n
            from app.audit_events
            where action = 'people.person.created'
              and ${created.personId}::uuid = any(target_ids)
          `;
          const readAudit = await tx<{ n: number }[]>`
            select count(*)::int as n
            from app.audit_events
            where action = 'people.person.read'
              and ${created.personId}::uuid = any(target_ids)
          `;
          expect(createdAudit).toEqual([{ n: 1 }]);
          expect(readAudit).toEqual([{ n: 1 }]);
          const activity = await tx<{ kind: string }[]>`
            select kind from app.person_activity where person_id = ${created.personId}::uuid
          `;
          expect(activity).toEqual([{ kind: "created" }]);

          await expect(
            createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: false,
              householdId: null,
              dateOfBirth: "2008-10-11",
              givenName: "Ada",
              familyName: "Example",
              email: "ada@example.com",
              phone: null,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "duplicate_email" });
          const people = await tx<{ n: number }[]>`select count(*)::int as n from app.persons`;
          const createdRows = await tx<{ n: number }[]>`
            select count(*)::int as n
            from app.audit_events
            where action = 'people.person.created'
          `;
          expect(people).toEqual([{ n: 1 }]);
          expect(createdRows).toEqual([{ n: 1 }]);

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
            givenName: "Ned",
            familyName: "Example",
            email: "ned@example.com",
            phone: null,
            actorUserId: null,
          });
          const minorRow = await tx<
            {
              is_minor: boolean;
              age_basis: string;
              birthday_md: number | null;
              given_name: string | null;
              family_name: string | null;
              given_name_restricted: Uint8Array | null;
            }[]
          >`
            select is_minor, age_basis, birthday_md, given_name, family_name, given_name_restricted
            from app.persons
            where id = ${minor.personId}::uuid
          `;
          expect(minorRow[0]).toMatchObject({
            is_minor: true,
            age_basis: "unknown",
            birthday_md: null,
            given_name: null,
            family_name: null,
          });
          const restricted = minorRow[0]?.given_name_restricted;
          if (restricted == null) {
            throw new Error("minor name ciphertext is missing");
          }
          const householdKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);
          const minorName = await decrypt(asCiphertext(restricted), async () => householdKeys.enc, {
            tag: "chub/field/v1",
            label: "people.given_name",
            rowId: uuidBytes(minor.personId),
            communityId: uuidBytes(communityId),
          });
          expect(new TextDecoder().decode(minorName)).toBe("Ned");
          await expect(
            decrypt(asCiphertext(restricted), async () => communityKeys.enc, {
              tag: "chub/field/v1",
              label: "people.given_name",
              rowId: uuidBytes(minor.personId),
              communityId: uuidBytes(communityId),
            }),
          ).rejects.toThrow();
          const communityIndex = await blindIndex(
            communityKeys.bidx,
            "people.email",
            new TextEncoder().encode("ned@example.com"),
          );
          const communityHit = await tx<{ id: string }[]>`
            select id::text as id from app.persons where email_bidx = ${communityIndex}
          `;
          expect(communityHit).toEqual([]);
          const householdIndex = await blindIndex(
            householdKeys.bidx,
            "people.email",
            new TextEncoder().encode("ned@example.com"),
          );
          const householdHit = await tx<{ id: string }[]>`
            select id::text as id from app.persons where email_bidx = ${householdIndex}
          `;
          expect(householdHit).toEqual([{ id: minor.personId }]);
          return created.personId;
        }),
      );

      await withAppTransaction(
        app,
        { orgId: otherOrganisationId, communityId: otherCommunityId },
        async (tx) => {
          const rows = await tx<{ id: string }[]>`
            select id::text as id from app.persons where id = ${adultId}::uuid
          `;
          expect(rows).toEqual([]);
        },
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("records age basis from the date, a declaration, or an unknown birth date", async () => {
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
          values (${organisationId}, 'age-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'age-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const before = await tx<{ n: number }[]>`select count(*)::int as n from app.persons`;
          await expect(
            createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: "2008-10-12",
              givenName: "Ned",
              familyName: "Example",
              email: null,
              phone: null,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "invalid_declaration" });
          const afterReject = await tx<{ n: number }[]>`
            select count(*)::int as n from app.persons
          `;
          expect(afterReject).toEqual(before);

          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const datedMinor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2008-10-12",
            givenName: "Ned",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          const datedAdult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: null,
            dateOfBirth: "2008-10-11",
            givenName: "Ada",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          const declared = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Bea",
            familyName: "Example",
            email: "bea@example.com",
            phone: null,
            actorUserId: null,
          });
          const unknown = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Cara",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          expect(datedAdult).toEqual({ personId: datedAdult.personId, isMinor: false });
          expect(unknown).toEqual({ personId: unknown.personId, isMinor: true });

          const datedMinorRead = await readPerson(tx, kms, KEY_ARN, {
            personId: datedMinor.personId,
            actorUserId: null,
          });
          const datedAdultRead = await readPerson(tx, kms, KEY_ARN, {
            personId: datedAdult.personId,
            actorUserId: null,
          });
          const declaredRead = await readPerson(tx, kms, KEY_ARN, {
            personId: declared.personId,
            actorUserId: null,
          });
          const unknownRead = await readPerson(tx, kms, KEY_ARN, {
            personId: unknown.personId,
            actorUserId: null,
          });
          // A child is read as a person that does not exist, so a child's age basis is checked on
          // the clear columns instead.
          expect(datedMinorRead).toBeNull();
          expect(unknownRead).toBeNull();
          const minorBasis = await tx<
            { id: string; is_minor: boolean; age_basis: string; has_dob: boolean }[]
          >`
            select id::text as id, is_minor, age_basis, date_of_birth is not null as has_dob
            from app.persons
            where id = any(${[datedMinor.personId, unknown.personId]}::uuid[])
          `;
          expect(new Map(minorBasis.map((row) => [row.id, row]))).toEqual(
            new Map([
              [
                datedMinor.personId,
                {
                  id: datedMinor.personId,
                  is_minor: true,
                  age_basis: "date_of_birth",
                  has_dob: true,
                },
              ],
              [
                unknown.personId,
                { id: unknown.personId, is_minor: true, age_basis: "unknown", has_dob: false },
              ],
            ]),
          );
          expect(datedAdultRead).toMatchObject({
            isMinor: false,
            ageBasis: "date_of_birth",
            givenName: "Ada",
          });
          expect(declaredRead).toMatchObject({
            isMinor: false,
            ageBasis: "declared_adult",
            givenName: "Bea",
            familyName: "Example",
            email: "bea@example.com",
            dateOfBirth: null,
          });

          const declaredRow = await tx<
            {
              given_name: string | null;
              family_name: string | null;
              given_name_restricted: Uint8Array | null;
              email: Uint8Array | null;
            }[]
          >`
            select given_name, family_name, given_name_restricted, email
            from app.persons
            where id = ${declared.personId}::uuid
          `;
          expect(declaredRow[0]).toMatchObject({
            given_name: "Bea",
            family_name: "Example",
            given_name_restricted: null,
          });
          const emailBytes = declaredRow[0]?.email;
          if (emailBytes == null) {
            throw new Error("declared adult email is missing");
          }
          const communityKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const emailPlain = await decrypt(
            asCiphertext(emailBytes),
            async () => communityKeys.enc,
            {
              tag: "chub/field/v1",
              label: "people.email",
              rowId: uuidBytes(declared.personId),
              communityId: uuidBytes(communityId),
            },
          );
          expect(new TextDecoder().decode(emailPlain)).toBe("bea@example.com");
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("hides a community's people from another community in the same organisation", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const otherCommunityId = newId();
    const kms = createLocalKmsPort();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'two-community-parish', 'au', 'explicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'north-parish', 'au')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunityId}, ${organisationId}, 'south-parish', 'au')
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
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2008-10-11",
            givenName: "Ada",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Ned",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          await linkGuardian(tx, {
            now: NOW,
            householdId: household.householdId,
            guardianPersonId: adult.personId,
            childPersonId: minor.personId,
            consent: true,
            pickup: false,
            view: false,
            manage: false,
            actorUserId: null,
          });
          const tag = await createTag(tx, { label: "Choir" });
          await attachTag(tx, {
            now: NOW,
            personId: adult.personId,
            tagId: tag.tagId,
            actorUserId: null,
          });
          const seen = await tx<Record<Counted, number>[]>`
            select
              (select count(*)::int from app.persons) as persons,
              (select count(*)::int from app.households) as households,
              (select count(*)::int from app.person_tags) as tags,
              (select count(*)::int from app.household_keys) as household_keys,
              (select count(*)::int from app.guardian_links) as guardian_links,
              (select count(*)::int from app.person_tag_links) as person_tag_links,
              (select count(*)::int from app.person_activity) as person_activity
          `;
          expect(seen).toEqual([
            {
              persons: 2,
              households: 1,
              tags: 1,
              household_keys: 1,
              guardian_links: 1,
              person_tag_links: 1,
              person_activity: 4,
            },
          ]);
        }),
      );

      await withAppTransaction(
        app,
        { orgId: organisationId, communityId: otherCommunityId },
        async (tx) => {
          const seen = await tx<Record<Counted, number>[]>`
            select
              (select count(*)::int from app.persons) as persons,
              (select count(*)::int from app.households) as households,
              (select count(*)::int from app.person_tags) as tags,
              (select count(*)::int from app.household_keys) as household_keys,
              (select count(*)::int from app.guardian_links) as guardian_links,
              (select count(*)::int from app.person_tag_links) as person_tag_links,
              (select count(*)::int from app.person_activity) as person_activity
          `;
          expect(seen).toEqual([
            {
              persons: 0,
              households: 0,
              tags: 0,
              household_keys: 0,
              guardian_links: 0,
              person_tag_links: 0,
              person_activity: 0,
            },
          ]);
        },
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects a household that belongs to another community of the same organisation", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const otherCommunityId = newId();
    const kms = createLocalKmsPort();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'household-scope-parish', 'au', 'explicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'household-scope-north', 'au')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunityId}, ${organisationId}, 'household-scope-south', 'au')
        `;
      });

      const householdId = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const created = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          return created.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(
          app,
          { orgId: organisationId, communityId: otherCommunityId },
          async (tx) => {
            await expect(
              createPerson(tx, kms, KEY_ARN, {
                now: NOW,
                declaredAdult: false,
                householdId,
                dateOfBirth: "2008-10-11",
                givenName: "Ada",
                familyName: "Example",
                email: null,
                phone: null,
                actorUserId: null,
              }),
            ).rejects.toMatchObject({ code: "not_found" });
            await expect(
              createPerson(tx, kms, KEY_ARN, {
                now: NOW,
                declaredAdult: false,
                householdId,
                dateOfBirth: null,
                givenName: "Ned",
                familyName: "Example",
                email: null,
                phone: null,
                actorUserId: null,
              }),
            ).rejects.toMatchObject({ code: "not_found" });
            const written = await tx<{ n: number }[]>`
              select count(*)::int as n from app.persons
            `;
            expect(written).toEqual([{ n: 0 }]);
          },
        ),
      );

      const home = await withAppTransaction(
        app,
        { orgId: organisationId, communityId },
        (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.persons`,
      );
      expect(home).toEqual([{ n: 0 }]);
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects a direct insert that breaks an age-basis check", async () => {
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const orgId = newId();
    const communityId = newId();
    const householdId = newId();
    const name = new Uint8Array([1]);
    try {
      await direct`
        insert into app.households (id, org_id, community_id, label)
        values (${householdId}::uuid, ${orgId}::uuid, ${communityId}::uuid, null)
      `;
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, household_id, is_minor, age_basis,
            given_name_restricted, family_name_restricted
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid, ${householdId}::uuid,
            true, 'other', ${name}, ${name}
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, is_minor, age_basis, given_name, family_name
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid,
            false, 'date_of_birth', 'Ada', 'Example'
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, household_id, is_minor, age_basis,
            given_name_restricted, family_name_restricted
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid, ${householdId}::uuid,
            true, 'declared_adult', ${name}, ${name}
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, is_minor, age_basis, given_name, family_name
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid,
            false, 'unknown', 'Ada', 'Example'
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await direct`delete from app.persons where org_id = ${orgId}::uuid`;
      await direct`delete from app.households where id = ${householdId}::uuid`;
      await direct.end({ timeout: 1 });
    }
  });

  it("rejects a clear name on a minor and a restricted name on an adult", async () => {
    const direct = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    const orgId = newId();
    const communityId = newId();
    const householdId = newId();
    const name = new Uint8Array([1]);
    try {
      await direct`
        insert into app.households (id, org_id, community_id, label)
        values (${householdId}::uuid, ${orgId}::uuid, ${communityId}::uuid, null)
      `;
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, household_id, is_minor, age_basis,
            given_name, given_name_restricted, family_name_restricted
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid, ${householdId}::uuid,
            true, 'unknown', 'Ada', ${name}, ${name}
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        direct`
          insert into app.persons (
            id, org_id, community_id, is_minor, age_basis,
            given_name, family_name, given_name_restricted
          ) values (
            ${newId()}::uuid, ${orgId}::uuid, ${communityId}::uuid,
            false, 'declared_adult', 'Ada', 'Example', ${name}
          )
        `,
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await direct`delete from app.persons where org_id = ${orgId}::uuid`;
      await direct`delete from app.households where id = ${householdId}::uuid`;
      await direct.end({ timeout: 1 });
    }
  });

  it("keeps an adult email on the community key inside a household", async () => {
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
          values (${organisationId}, 'adult-home-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'adult-home-parish', 'au')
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
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2008-10-11",
            givenName: "Ada",
            familyName: "Example",
            email: "ada.home@example.com",
            phone: null,
            actorUserId: null,
          });
          const row = await tx<{ email: Uint8Array | null; email_bidx: Uint8Array | null }[]>`
            select email, email_bidx from app.persons where id = ${adult.personId}::uuid
          `;
          const emailBytes = row[0]?.email;
          const storedIndex = row[0]?.email_bidx;
          if (emailBytes == null || storedIndex == null) {
            throw new Error("adult email is missing");
          }
          const communityKeys = await communityFieldKeys(tx, kms, KEY_ARN);
          const householdKeys = await householdFieldKeys(tx, kms, KEY_ARN, household.householdId);
          const aad = {
            tag: "chub/field/v1" as const,
            label: "people.email",
            rowId: uuidBytes(adult.personId),
            communityId: uuidBytes(communityId),
          };
          const plain = await decrypt(asCiphertext(emailBytes), async () => communityKeys.enc, aad);
          expect(new TextDecoder().decode(plain)).toBe("ada.home@example.com");
          await expect(
            decrypt(asCiphertext(emailBytes), async () => householdKeys.enc, aad),
          ).rejects.toThrow();
          const communityIndex = await blindIndex(
            communityKeys.bidx,
            "people.email",
            new TextEncoder().encode("ada.home@example.com"),
          );
          expect(Array.from(storedIndex)).toEqual(Array.from(communityIndex));
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("decrypts the organisation key once when the keys already exist", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const inner = createLocalKmsPort();
    let decrypts = 0;
    const counting: KmsPort = {
      generateDataKey: (keyId, context) => inner.generateDataKey(keyId, context),
      decrypt: async (keyId, blob, context) => {
        decrypts += 1;
        return inner.decrypt(keyId, blob, context);
      },
    };
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'one-unwrap-parish', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'one-unwrap-parish', 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await createHousehold(tx, inner, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          decrypts = 0;
          const created = await createPerson(tx, counting, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: null,
            dateOfBirth: "2008-10-11",
            givenName: "Ada",
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: null,
          });
          expect(decrypts).toBe(1);
          decrypts = 0;
          await readPerson(tx, counting, KEY_ARN, {
            personId: created.personId,
            actorUserId: null,
          });
          expect(decrypts).toBe(1);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("createPerson: writes created_at from now", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const organisationId = newId();
    const communityId = newId();
    const kms = createLocalKmsPort();
    const createdInstant = new Date("2026-05-04T12:00:00.000Z");
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, 'person-created-at-org', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'person-created-at-comm', 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const created = await createPerson(tx, kms, KEY_ARN, {
            now: createdInstant,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Created",
            familyName: "Tester",
            email: null,
            phone: null,
            actorUserId: null,
          });
          const rows = await tx<{ created_at: Date }[]>`
            select created_at from app.persons where id = ${created.personId}::uuid
          `;
          expect(new Date(rows[0]!.created_at).toISOString()).toBe(createdInstant.toISOString());
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("createPerson: stores source family_records when given", async () => {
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
          values (${organisationId}, 'person-source-org', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'person-source-comm', 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const created = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Sourced",
            familyName: "Tester",
            email: null,
            phone: null,
            actorUserId: null,
            source: "family_records",
          });
          const rows = await tx<{ source: string }[]>`
            select source from app.persons where id = ${created.personId}::uuid
          `;
          expect(rows[0]?.source).toBe("family_records");
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("readPerson: returns status and source for an adult and null for a minor", async () => {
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
          values (${organisationId}, 'person-pin39-org', 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, 'person-pin39-comm', 'au')
        `;
      });
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Pin 39 Home",
            actorUserId: null,
          });
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
            source: "family_records",
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2015-01-01",
            givenName: "Minor",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });

          const adultRead = await readPerson(tx, kms, KEY_ARN, {
            personId: adult.personId,
            actorUserId: null,
          });
          const minorRead = await readPerson(tx, kms, KEY_ARN, {
            personId: minor.personId,
            actorUserId: null,
          });

          expect(adultRead).not.toBeNull();
          expect(adultRead?.isMinor).toBe(false);
          expect((adultRead as { status?: unknown })?.status).toBe("active");
          expect((adultRead as { source?: unknown })?.source).toBe("family_records");

          expect(minorRead).toBeNull();
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});

describe("adult gender and address (Task 3)", () => {
  it("pin 4: gender and address on an adult are stored encrypted (raw bytes differ from plaintext) and decrypted on read", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const baseKms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const realNow = new Date();
    const adultDob = `${realNow.getUTCFullYear() - 40}-05-15`;
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`t3-p4-${organisationId.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`t3-p4-${communityId.slice(-8)}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const rawAddress = "  42 Wattle Street\nSydney NSW 2000  ";
          const expectedAddress = "42 Wattle Street\nSydney NSW 2000";

          const created = await createPerson(tx, baseKms, KEY_ARN, {
            now: realNow,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: adultDob,
            givenName: "Gemma",
            familyName: "Banksia",
            email: null,
            phone: null,
            gender: "female",
            address: rawAddress,
            actorUserId: null,
          });

          const rawRows = await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
            select gender, address from app.persons where id = ${created.personId}::uuid
          `;
          expect(rawRows[0]?.gender).toBeInstanceOf(Uint8Array);
          expect(rawRows[0]?.address).toBeInstanceOf(Uint8Array);
          const rawGenderText = Buffer.from(rawRows[0]!.gender!).toString("utf8");
          const rawAddressText = Buffer.from(rawRows[0]!.address!).toString("utf8");
          expect(rawGenderText).not.toContain("female");
          expect(rawAddressText).not.toContain("Wattle");
          expect(rawAddressText).not.toContain("Sydney");
          expect(rawRows[0]!.address).not.toEqual(new TextEncoder().encode(expectedAddress));

          const read = await readPerson(tx, baseKms, KEY_ARN, {
            personId: created.personId,
            actorUserId: null,
          });
          expect(read?.gender).toBe("female");
          expect(read?.address).toBe(expectedAddress);

          // Blank / whitespace address normalises to null and omits gender/address writes SQL null
          const blank = await createPerson(tx, baseKms, KEY_ARN, {
            now: realNow,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: adultDob,
            givenName: "Noel",
            familyName: "Banksia",
            email: null,
            phone: null,
            gender: null,
            address: "   \n  ",
            actorUserId: null,
          });
          const blankRows = await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
            select gender, address from app.persons where id = ${blank.personId}::uuid
          `;
          expect(blankRows[0]).toEqual({ gender: null, address: null });
          const blankRead = await readPerson(tx, baseKms, KEY_ARN, {
            personId: blank.personId,
            actorUserId: null,
          });
          expect(blankRead?.gender).toBeNull();
          expect(blankRead?.address).toBeNull();

          // Validation happens before any KMS/sealing call
          let kmsCalls = 0;
          const countingKms: KmsPort = {
            generateDataKey: async (...args) => {
              kmsCalls += 1;
              return baseKms.generateDataKey(...args);
            },
            decrypt: async (...args) => {
              kmsCalls += 1;
              return baseKms.decrypt(...args);
            },
          };
          await expect(
            createPerson(tx, countingKms, KEY_ARN, {
              now: realNow,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: adultDob,
              givenName: "Bad",
              familyName: "Gender",
              email: null,
              phone: null,
              gender: "unknown" as never,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });
          await expect(
            createPerson(tx, countingKms, KEY_ARN, {
              now: realNow,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: adultDob,
              givenName: "Long",
              familyName: "Address",
              email: null,
              phone: null,
              address: "a".repeat(501),
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });
          expect(kmsCalls).toBe(0);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 3: address and gender are sealed with their own AAD labels (swapped-label decrypt fails)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const realNow = new Date();
    const adultDob = `${realNow.getUTCFullYear() - 40}-05-15`;
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`t3-p3-${organisationId.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`t3-p3-${communityId.slice(-8)}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const created = await createPerson(tx, kms, KEY_ARN, {
            now: realNow,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: adultDob,
            givenName: "Rowan",
            familyName: "Acacia",
            email: null,
            phone: null,
            gender: "other",
            address: "17 Acacia Avenue\nMelbourne VIC 3000",
            actorUserId: null,
          });
          const row = (
            await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
              select gender, address from app.persons where id = ${created.personId}::uuid
            `
          )[0];
          expect(row?.gender).toBeInstanceOf(Uint8Array);
          expect(row?.address).toBeInstanceOf(Uint8Array);

          const communityKeys = await communityFieldKeys(tx, kms, KEY_ARN);

          const genderPlain = await decrypt(
            asCiphertext(row!.gender!),
            async () => communityKeys.enc,
            {
              tag: "chub/field/v1",
              label: "people.person_gender",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            },
          );
          expect(new TextDecoder().decode(genderPlain)).toBe("other");

          const addressPlain = await decrypt(
            asCiphertext(row!.address!),
            async () => communityKeys.enc,
            {
              tag: "chub/field/v1",
              label: "people.person_address",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            },
          );
          expect(new TextDecoder().decode(addressPlain)).toBe(
            "17 Acacia Avenue\nMelbourne VIC 3000",
          );

          // Swapped labels must fail
          await expect(
            decrypt(asCiphertext(row!.address!), async () => communityKeys.enc, {
              tag: "chub/field/v1",
              label: "people.person_gender",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            }),
          ).rejects.toThrow();

          await expect(
            decrypt(asCiphertext(row!.gender!), async () => communityKeys.enc, {
              tag: "chub/field/v1",
              label: "people.person_address",
              rowId: uuidBytes(created.personId),
              communityId: uuidBytes(communityId),
            }),
          ).rejects.toThrow();

          const read = await readPerson(tx, kms, KEY_ARN, {
            personId: created.personId,
            actorUserId: null,
          });
          expect(read?.gender).toBe("other");
          expect(read?.address).toBe("17 Acacia Avenue\nMelbourne VIC 3000");
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 31: gender and address AAD bind chub/field/v1, label, person row id and community id", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const otherCommunityId = newId();
    const realNow = new Date();
    const adultDob = `${realNow.getUTCFullYear() - 40}-05-15`;
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`t3-p31-${organisationId.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityId}, ${organisationId}, ${`t3-p31-c1-${communityId.slice(-8)}`}, 'au'),
            (${otherCommunityId}, ${organisationId}, ${`t3-p31-c2-${otherCommunityId.slice(-8)}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: realNow,
            label: "Banksia Home",
            actorUserId: null,
          });
          const person1 = await createPerson(tx, kms, KEY_ARN, {
            now: realNow,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: adultDob,
            givenName: "Arthur",
            familyName: "Banksia",
            email: null,
            phone: null,
            gender: "male",
            address: "88 Banksia Way",
            actorUserId: null,
          });
          const person2 = await createPerson(tx, kms, KEY_ARN, {
            now: realNow,
            declaredAdult: true,
            householdId: household.householdId,
            dateOfBirth: adultDob,
            givenName: "Beatrice",
            familyName: "Banksia",
            email: null,
            phone: null,
            gender: "female",
            address: "19 Waratah Place",
            actorUserId: null,
          });

          const row = (
            await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
              select gender, address from app.persons where id = ${person1.personId}::uuid
            `
          )[0];
          expect(row?.gender).toBeInstanceOf(Uint8Array);
          expect(row?.address).toBeInstanceOf(Uint8Array);

          const read1 = await readPerson(tx, kms, KEY_ARN, {
            personId: person1.personId,
            actorUserId: null,
          });
          expect(read1?.gender).toBe("male");
          expect(read1?.address).toBe("88 Banksia Way");

          const communityKeys = await communityFieldKeys(tx, kms, KEY_ARN);

          // Wrong row id (another person or the household id) must fail for both gender and address
          for (const wrongRowId of [person2.personId, household.householdId]) {
            await expect(
              decrypt(asCiphertext(row!.gender!), async () => communityKeys.enc, {
                tag: "chub/field/v1",
                label: "people.person_gender",
                rowId: uuidBytes(wrongRowId),
                communityId: uuidBytes(communityId),
              }),
            ).rejects.toThrow();
            await expect(
              decrypt(asCiphertext(row!.address!), async () => communityKeys.enc, {
                tag: "chub/field/v1",
                label: "people.person_address",
                rowId: uuidBytes(wrongRowId),
                communityId: uuidBytes(communityId),
              }),
            ).rejects.toThrow();
          }

          // Wrong community id or wrong tag must fail
          await expect(
            decrypt(asCiphertext(row!.gender!), async () => communityKeys.enc, {
              tag: "chub/field/v1",
              label: "people.person_gender",
              rowId: uuidBytes(person1.personId),
              communityId: uuidBytes(otherCommunityId),
            }),
          ).rejects.toThrow();
          await expect(
            decrypt(asCiphertext(row!.address!), async () => communityKeys.enc, {
              tag: "chub/field-identity/v1",
              label: "people.person_address",
              rowId: uuidBytes(person1.personId),
              region: "au",
            }),
          ).rejects.toThrow();
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 5: createPerson refuses gender or address for a minor with invalid_input before sealing, and updatePerson refuses minor writes", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const baseKms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const realNow = new Date();
    const minorDob = `${realNow.getUTCFullYear() - 8}-05-15`;
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`t3-p5-${organisationId.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`t3-p5-${communityId.slice(-8)}`}, 'au')
        `;
      });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const household = await createHousehold(tx, baseKms, KEY_ARN, {
            now: realNow,
            label: "Minor Guard Home",
            actorUserId: null,
          });

          let kmsCalls = 0;
          const countingKms: KmsPort = {
            generateDataKey: async (...args) => {
              kmsCalls += 1;
              return baseKms.generateDataKey(...args);
            },
            decrypt: async (...args) => {
              kmsCalls += 1;
              return baseKms.decrypt(...args);
            },
          };

          await expect(
            createPerson(tx, countingKms, KEY_ARN, {
              now: realNow,
              declaredAdult: false,
              householdId: household.householdId,
              dateOfBirth: minorDob,
              givenName: "Child",
              familyName: "Guard",
              email: null,
              phone: null,
              gender: "female",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          await expect(
            createPerson(tx, countingKms, KEY_ARN, {
              now: realNow,
              declaredAdult: false,
              householdId: household.householdId,
              dateOfBirth: minorDob,
              givenName: "Child",
              familyName: "Guard",
              email: null,
              phone: null,
              address: "99 Minor Lane",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          expect(kmsCalls).toBe(0);
          const countBefore = await tx<{ n: number }[]>`
            select count(*)::int as n from app.persons
          `;
          expect(countBefore).toEqual([{ n: 0 }]);

          // Creating the minor without gender or address succeeds with null columns
          const minor = await createPerson(tx, baseKms, KEY_ARN, {
            now: realNow,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: minorDob,
            givenName: "Child",
            familyName: "Guard",
            email: null,
            phone: null,
            actorUserId: null,
          });

          kmsCalls = 0;
          await expect(
            updatePerson(tx, countingKms, KEY_ARN, {
              personId: minor.personId,
              version: 1,
              changes: { gender: "male", address: "99 Minor Lane" },
              actorUserId: null,
              now: realNow,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
          expect(kmsCalls).toBe(0);

          const minorRow = (
            await tx<{ gender: Uint8Array | null; address: Uint8Array | null }[]>`
              select gender, address from app.persons where id = ${minor.personId}::uuid
            `
          )[0];
          expect(minorRow).toEqual({ gender: null, address: null });
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("createPerson into a cross-organisation or cross-community household with gender and address throws not_found and writes nothing", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();
    const realNow = new Date();
    const adultDob = `${realNow.getUTCFullYear() - 40}-05-15`;
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values
            (${orgA}, ${`t3-xorg-a-${orgA.slice(-8)}`}, 'au', 'implicit'),
            (${orgB}, ${`t3-xorg-b-${orgB.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${`t3-xcomm-a1-${commA1.slice(-8)}`}, 'au'),
            (${commA2}, ${orgA}, ${`t3-xcomm-a2-${commA2.slice(-8)}`}, 'au'),
            (${commB1}, ${orgB}, ${`t3-xcomm-b1-${commB1.slice(-8)}`}, 'au')
        `;
      });

      const householdA1 = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now: realNow,
            label: "Home A1",
            actorUserId: null,
          });
          return hh.householdId;
        }),
      );

      // Cross-community
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          await expect(
            createPerson(tx, kms, KEY_ARN, {
              now: realNow,
              declaredAdult: true,
              householdId: householdA1,
              dateOfBirth: adultDob,
              givenName: "Cross",
              familyName: "Comm",
              email: null,
              phone: null,
              gender: "male",
              address: "10 Cross St",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
          expect(await tx<{ n: number }[]>`select count(*)::int as n from app.persons`).toEqual([
            { n: 0 },
          ]);
        }),
      );

      // Cross-organisation
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          await expect(
            createPerson(tx, kms, KEY_ARN, {
              now: realNow,
              declaredAdult: true,
              householdId: householdA1,
              dateOfBirth: adultDob,
              givenName: "Cross",
              familyName: "Org",
              email: null,
              phone: null,
              gender: "female",
              address: "10 Cross Org St",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
          expect(await tx<{ n: number }[]>`select count(*)::int as n from app.persons`).toEqual([
            { n: 0 },
          ]);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});

function uuidBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe("add-minor refuses gender and address (Task 3)", () => {
  it("pin 57: createPerson refuses gender or address for a child with invalid_input, and writes no row", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`t3-p57-${organisationId.slice(-8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`t3-p57-${communityId.slice(-8)}`}, 'au')
        `;
      });
      const scope = { orgId: organisationId, communityId };
      const household = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, (tx) =>
          createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Pin Fifty Seven Home",
            actorUserId: null,
          }),
        ),
      );
      for (const extra of [{ gender: "female" }, { address: "9 Test Street" }] as const) {
        await expect(
          withRequest({ requestId: REQUEST_ID }, () =>
            withAppTransaction(app, scope, (tx) =>
              createPerson(tx, kms, KEY_ARN, {
                now: NOW,
                declaredAdult: false,
                householdId: household.householdId,
                dateOfBirth: "2018-05-05",
                givenName: "Pinfive",
                familyName: "Seventon",
                email: null,
                phone: null,
                actorUserId: null,
                ...extra,
              }),
            ),
          ),
        ).rejects.toMatchObject({ code: "invalid_input" });
      }
      const count = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(
          app,
          scope,
          (tx) =>
            tx<{ n: number }[]>`
            select count(*)::int as n from app.persons
            where household_id = ${household.householdId}::uuid
          `,
        ),
      );
      expect(count[0]?.n).toBe(0);
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
