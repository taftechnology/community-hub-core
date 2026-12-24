import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  createHousehold,
  createPerson,
  hidePerson,
  PeopleError,
  readRosterContacts,
} from "../public/index.js";

// readRosterContacts (groups plan Task 6): the email, phone, gender and address of adults, for a
// roster file. A minor is never read. Fixture people are synthetic, adults about 40 and children
// about 8 years old from the real clock.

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
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const NOW = new Date(Date.now() - 3_600_000);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function yearsAgo(years: number): string {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

function countingKms(base: KmsPort): { kms: KmsPort; count: () => number } {
  let unwraps = 0;
  return {
    count: () => unwraps,
    kms: {
      generateDataKey: (keyId, context) => base.generateDataKey(keyId, context),
      decrypt: async (keyId, blob, context) => {
        unwraps += 1;
        return base.decrypt(keyId, blob, context);
      },
    },
  };
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function cleanOrganisation(
  direct: ReturnType<typeof createPlaintextDirectSql>,
  orgId: string,
): Promise<void> {
  const none = (): void => {};
  await direct`delete from app.person_activity where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.audit_events where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.life_events where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.persons where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.household_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.households where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.community_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from app.organisation_keys where org_id = ${orgId}::uuid`.catch(none);
  await direct`delete from platform.communities where organisation_id = ${orgId}::uuid`.catch(
    () => {},
  );
  await direct`delete from platform.organisations where id = ${orgId}::uuid`.catch(() => {});
}

async function withScopes<T>(
  run: (ctx: {
    app: ReturnType<typeof createPlaintextAppSql>;
    first: { orgId: string; communityId: string };
    sibling: { orgId: string; communityId: string };
    other: { orgId: string; communityId: string };
  }) => Promise<T>,
): Promise<T> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const orgA = newId();
  const orgB = newId();
  const first = { orgId: orgA, communityId: newId() };
  const sibling = { orgId: orgA, communityId: newId() };
  const other = { orgId: orgB, communityId: newId() };
  try {
    await platform.begin(async (tx) => {
      for (const org of [orgA, orgB]) {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${org}, ${`rc-org-${org}`}, 'au', 'implicit')
        `;
      }
      for (const scope of [first, sibling, other]) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${scope.communityId}, ${scope.orgId}, ${`rc-comm-${scope.communityId}`}, 'au')
        `;
      }
    });
    return await run({ app, first, sibling, other });
  } finally {
    for (const orgId of [orgA, orgB]) {
      await cleanOrganisation(direct, orgId);
    }
    await Promise.all([
      platform.end({ timeout: 1 }),
      app.end({ timeout: 1 }),
      direct.end({ timeout: 1 }),
    ]);
  }
}

describe("readRosterContacts", () => {
  it("returns an adult's email, phone, gender and address decrypted, and null for a value never recorded", async () => {
    const kms = createLocalKmsPort();
    await withScopes(async ({ app, first }) => {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, first, async (tx) => {
          const actorUserId = newId();
          const full = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: null,
            dateOfBirth: yearsAgo(40),
            givenName: "Rosalind",
            familyName: "Contactfield",
            email: "rosalind.contactfield@roster.example.test",
            phone: "0400 555 321",
            gender: "female",
            address: "4 Quillonwick Way\nZephyrtown",
            actorUserId,
          });
          const bare = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Barnaby",
            familyName: "Contactfield",
            email: null,
            phone: null,
            actorUserId,
          });

          const contacts = await readRosterContacts(tx, kms, KEY_ARN, {
            personIds: [bare.personId, full.personId, full.personId],
          });
          expect(contacts).toHaveLength(2);
          const byId = new Map(contacts.map((contact) => [contact.personId, contact]));
          expect(byId.get(full.personId)).toMatchObject({
            email: "rosalind.contactfield@roster.example.test",
            gender: "female",
            address: "4 Quillonwick Way\nZephyrtown",
          });
          expect(byId.get(full.personId)?.phone).toMatch(/0400/u);
          expect(byId.get(bare.personId)).toEqual({
            personId: bare.personId,
            email: null,
            phone: null,
            gender: null,
            address: null,
          });
        }),
      );
    });
  });

  it("returns nothing for a child, a hidden contact or an id of another community or organisation, and opens no household key for a child", async () => {
    const base = createLocalKmsPort();
    await withScopes(async ({ app, first, sibling, other }) => {
      const actorUserId = newId();
      const outside: string[] = [];
      for (const scope of [sibling, other]) {
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, scope, async (tx) => {
            const person = await createPerson(tx, base, KEY_ARN, {
              now: NOW,
              declaredAdult: false,
              householdId: null,
              dateOfBirth: yearsAgo(40),
              givenName: "Outsider",
              familyName: "Elsewhere",
              email: "outsider@roster.example.test",
              phone: null,
              actorUserId,
            });
            outside.push(person.personId);
          }),
        );
      }

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, first, async (tx) => {
          const household = await createHousehold(tx, base, KEY_ARN, {
            now: NOW,
            label: "Contact family",
            actorUserId,
          });
          const child = await createPerson(tx, base, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: yearsAgo(8),
            givenName: "Tiny",
            familyName: "Contactfield",
            email: "tiny.contactfield@roster.example.test",
            phone: null,
            actorUserId,
          });
          const hidden = await createPerson(tx, base, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Vanished",
            familyName: "Contactfield",
            email: "vanished@roster.example.test",
            phone: null,
            actorUserId,
          });
          await hidePerson(tx, { personId: hidden.personId, actorUserId });

          const counting = countingKms(base);
          const contacts = await readRosterContacts(tx, counting.kms, KEY_ARN, {
            personIds: [child.personId, hidden.personId, ...outside],
          });
          expect(contacts).toEqual([]);
          // No row was found, so no key was opened at all.
          expect(counting.count()).toBe(0);
        }),
      );
    });
  });

  it("refuses a malformed id and answers an empty list without a query", async () => {
    const kms = createLocalKmsPort();
    await withScopes(async ({ app, first }) => {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, first, async (tx) => {
          await expect(
            readRosterContacts(tx, kms, KEY_ARN, { personIds: ["not-a-uuid"] }),
          ).rejects.toBeInstanceOf(PeopleError);
          await expect(readRosterContacts(tx, kms, KEY_ARN, { personIds: [] })).resolves.toEqual(
            [],
          );
        }),
      );
    });
  });
});
