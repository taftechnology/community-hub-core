import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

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
  createLifeEvent,
  createPerson,
  hideLifeEvent,
  listHouseholds,
  PeopleError,
} from "../public/index.js";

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
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-11-01T00:00:00+11:00");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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

async function createScope(platform: ReturnType<typeof createPlaintextPlatformSql>): Promise<{
  orgId: string;
  communityId: string;
}> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`scope-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

async function createCommunityInOrg(
  platform: ReturnType<typeof createPlaintextPlatformSql>,
  orgId: string,
): Promise<string> {
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`comm-${communityId}`}, 'au')
    `;
  });
  return communityId;
}

async function cleanScope(
  directSql: ReturnType<typeof createPlaintextDirectSql>,
  scope: { orgId: string },
): Promise<void> {
  await directSql`delete from app.usage_facts_daily where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.person_activity where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.guardian_links where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.life_events where org_id = ${scope.orgId}::uuid`;
  await directSql`delete from app.persons where org_id = ${scope.orgId}::uuid`.catch(() => {});
  await directSql`delete from app.household_keys where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.households where org_id = ${scope.orgId}::uuid`.catch(() => {});
  await directSql`delete from app.community_keys where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.organisation_keys where org_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from app.audit_events where org_id = ${scope.orgId}::uuid`.catch(() => {});
  await directSql`delete from platform.communities where organisation_id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
  await directSql`delete from platform.organisations where id = ${scope.orgId}::uuid`.catch(
    () => {},
  );
}

describe("household list", () => {
  it("pin 16: page of 5 households writes exactly one audit event whose targetIds equal the returned ids; audit row contains none of the synthetic names", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const scope = await createScope(platform);

    try {
      const createdIds: string[] = [];
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          for (let i = 0; i < 5; i += 1) {
            const hh = await createHousehold(tx, kms, KEY_ARN, {
              now: NOW,
              label: `Synthetic House ${i}`,
              actorUserId: null,
            });
            createdIds.push(hh.householdId);

            // Add an adult to some households
            if (i % 2 === 0) {
              await createPerson(tx, kms, KEY_ARN, {
                now: NOW,
                declaredAdult: true,
                householdId: hh.householdId,
                dateOfBirth: null,
                givenName: `Adult${i}`,
                familyName: "Member",
                email: `adult${i}@example.test`,
                phone: null,
                actorUserId: null,
              });
            }
            // Add a minor to one household (minor must NOT be counted in adultCount)
            if (i === 0) {
              await createPerson(tx, kms, KEY_ARN, {
                now: NOW,
                declaredAdult: false,
                householdId: hh.householdId,
                dateOfBirth: "2016-01-01",
                givenName: "Minor0",
                familyName: "Member",
                email: null,
                phone: null,
                actorUserId: null,
              });
            }
          }
        }),
      );

      // Clean existing audits from creation
      await directSql`delete from app.audit_events where org_id = ${scope.orgId}::uuid`;

      // List households with includeRestricted: true
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            limit: 5,
            includeRestricted: true,
            actorUserId: null,
          });

          expect(res.items).toHaveLength(5);
          const returnedIds = res.items.map((it) => it.householdId);
          expect(returnedIds.sort()).toEqual(createdIds.sort());

          // Verify adultCount
          for (const item of res.items) {
            const idx = createdIds.indexOf(item.householdId);
            if (idx % 2 === 0) {
              expect(item.adultCount).toBe(1); // minor in household 0 is excluded!
            } else {
              expect(item.adultCount).toBe(0);
            }
            expect(item.label).toBe(`Synthetic House ${idx}`);
          }
        }),
      );

      // Check audit: exactly one list audit event
      const audits = await directSql<{ action: string; purpose: string; target_ids: string[] }[]>`
        select action, purpose, target_ids::text[] as target_ids
        from app.audit_events
        where org_id = ${scope.orgId}::uuid
      `;
      expect(audits).toHaveLength(1);
      expect(audits[0]!.action).toBe("people.household.listed");
      expect(audits[0]!.purpose).toBe("people.household.listed");
      expect(audits[0]!.target_ids.sort()).toEqual(createdIds.sort());

      const auditJson = JSON.stringify(audits[0]);
      for (let i = 0; i < 5; i += 1) {
        expect(auditJson).not.toContain(`Synthetic House ${i}`);
        expect(auditJson).not.toContain(`Adult${i}`);
        expect(auditJson).not.toContain("Minor0");
      }
    } finally {
      try {
        await cleanScope(directSql, scope);
      } finally {
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
        await directSql.end({ timeout: 1 });
      }
    }
  });

  it("keyset paging on id alone, default and max limit 25, label null when includeRestricted is false", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const scope = await createScope(platform);

    try {
      const createdIds: string[] = [];
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          for (let i = 0; i < 6; i += 1) {
            const hh = await createHousehold(tx, kms, KEY_ARN, {
              now: NOW,
              label: `Family ${i}`,
              actorUserId: null,
            });
            createdIds.push(hh.householdId);
          }
        }),
      );

      // Keyset order by id asc
      const sortedIds = [...createdIds].sort();

      // Page 1: limit 3, includeRestricted false
      let nextCursor: string | null = null;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            limit: 3,
            includeRestricted: false,
            actorUserId: null,
          });

          expect(res.items).toHaveLength(3);
          expect(res.items.map((it) => it.householdId)).toEqual(sortedIds.slice(0, 3));
          for (const item of res.items) {
            expect(item.label).toBeNull(); // restricted read off -> label: null
          }
          expect(res.nextCursor).not.toBeNull();
          nextCursor = res.nextCursor;
        }),
      );

      // Page 2: with cursor
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            cursor: nextCursor,
            limit: 3,
            includeRestricted: true,
            actorUserId: null,
          });

          expect(res.items).toHaveLength(3);
          expect(res.items.map((it) => it.householdId)).toEqual(sortedIds.slice(3, 6));
          for (const item of res.items) {
            expect(item.label).not.toBeNull();
          }
          expect(res.nextCursor).toBeNull();
        }),
      );
    } finally {
      try {
        await cleanScope(directSql, scope);
      } finally {
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
        await directSql.end({ timeout: 1 });
      }
    }
  });

  it("pin 12: cross-organisation and cross-community households are not returned", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const scopeA = await createScope(platform);
    const scopeB = await createScope(platform);
    const communityA2 = await createCommunityInOrg(platform, scopeA.orgId);

    try {
      let hhA = "";
      let hhB = "";
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scopeA, async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Scope A HH",
            actorUserId: null,
          });
          hhA = hh.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scopeB, async (tx) => {
          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Scope B HH",
            actorUserId: null,
          });
          hhB = hh.householdId;
        }),
      );

      // List in scope A
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scopeA, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            includeRestricted: true,
            actorUserId: null,
          });
          const ids = res.items.map((it) => it.householdId);
          expect(ids).toContain(hhA);
          expect(ids).not.toContain(hhB);
        }),
      );

      // List in community A2 (different community in same org)
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: scopeA.orgId, communityId: communityA2 }, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            includeRestricted: true,
            actorUserId: null,
          });
          expect(res.items).toHaveLength(0);
        }),
      );
    } finally {
      try {
        await cleanScope(directSql, scopeA);
        await cleanScope(directSql, scopeB);
      } finally {
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
        await directSql.end({ timeout: 1 });
      }
    }
  });

  it("page cap of 25: 26 households defaults to 25 with cursor; limit > 25 throws invalid_input", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const scope = await createScope(platform);

    try {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          for (let i = 0; i < 26; i += 1) {
            await createHousehold(tx, kms, KEY_ARN, {
              now: NOW,
              label: `Cap Household ${i}`,
              actorUserId: null,
            });
          }
        }),
      );

      // Default limit returns 25 items and nextCursor
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const res = await listHouseholds(tx, kms, KEY_ARN, {
            includeRestricted: false,
            actorUserId: null,
          });

          expect(res.items).toHaveLength(25);
          expect(res.nextCursor).not.toBeNull();
        }),
      );

      // limit: 26 is rejected with invalid_input
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          let err: unknown = null;
          try {
            await listHouseholds(tx, kms, KEY_ARN, {
              limit: 26,
              includeRestricted: false,
              actorUserId: null,
            });
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(PeopleError);
          expect((err as PeopleError).code).toBe("invalid_input");
        }),
      );
    } finally {
      try {
        await cleanScope(directSql, scope);
      } finally {
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
        await directSql.end({ timeout: 1 });
      }
    }
  });
});

type Scope = { orgId: string; communityId: string };

type CountWorld = {
  home: Scope;
  // Another community of the same organisation, and another organisation.
  sibling: Scope;
  otherOrg: Scope;
  household: (scope?: Scope) => Promise<string>;
  adult: (householdId: string, scope?: Scope) => Promise<string>;
  child: (householdId: string) => Promise<string>;
  event: (
    subject: { personId: string } | { householdId: string },
    scope?: Scope,
  ) => Promise<string>;
  hideEvent: (eventId: string) => Promise<void>;
  hidePerson: (personId: string) => Promise<void>;
  // lifeEventCount of each listed family, by id.
  counts: (scope?: Scope) => Promise<Record<string, number | undefined>>;
  list: (includeLifeEventCount?: boolean) => ReturnType<typeof listHouseholds>;
};

async function withCountWorld(run: (world: CountWorld) => Promise<void>): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  const kms = createLocalKmsPort();
  const home = await createScope(platform);
  const sibling = {
    orgId: home.orgId,
    communityId: await createCommunityInOrg(platform, home.orgId),
  };
  const otherOrg = await createScope(platform);
  const actor = newId();
  const inScope = <T>(
    scope: Scope,
    work: Parameters<typeof withAppTransaction<T>>[2],
  ): Promise<T> =>
    withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, work));
  const person = (householdId: string, dateOfBirth: string | null, scope: Scope) =>
    inScope(scope, async (tx) => {
      const created = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId,
        dateOfBirth,
        givenName: "Count",
        familyName: "Subject",
        email: null,
        phone: null,
        actorUserId: null,
      });
      return created.personId;
    });
  const list = (scope: Scope, includeLifeEventCount?: boolean) =>
    inScope(scope, (tx) =>
      listHouseholds(tx, kms, KEY_ARN, {
        includeRestricted: false,
        ...(includeLifeEventCount === undefined ? {} : { includeLifeEventCount }),
        actorUserId: null,
      }),
    );

  try {
    await run({
      home,
      sibling,
      otherOrg,
      household: async (scope = home) => {
        const created = await inScope(scope, (tx) =>
          createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }),
        );
        return created.householdId;
      },
      adult: (householdId, scope = home) => person(householdId, "1990-05-15", scope),
      child: (householdId) => person(householdId, null, home),
      event: async (subject, scope = home) => {
        const created = await inScope(scope, (tx) =>
          createLifeEvent(tx, kms, KEY_ARN, {
            ...subject,
            title: "Parish record",
            type: "other",
            date: "2020-02-02",
            actorUserId: null,
            now: NOW,
          }),
        );
        return created.eventId;
      },
      hideEvent: async (eventId) => {
        await inScope(home, (tx) =>
          hideLifeEvent(tx, {
            eventId,
            version: 1,
            actorUserId: actor,
            childView: "presence",
            now: NOW,
          }),
        );
      },
      // With the table's user triggers off, as the plan preamble says.
      hidePerson: async (personId) => {
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(directSql, home, async (tx) => {
            await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
            const rows = await tx`
              update app.persons
              set deleted_at = now() - interval '1 hour', deleted_by = ${actor}::uuid
              where id = ${personId}::uuid
              returning id
            `;
            expect(rows).toHaveLength(1);
            await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
          }),
        );
      },
      counts: async (scope = home) => {
        const result = await list(scope, true);
        return Object.fromEntries(result.items.map((i) => [i.householdId, i.lifeEventCount]));
      },
      list: (includeLifeEventCount) => list(home, includeLifeEventCount),
    });
  } finally {
    try {
      await cleanScope(directSql, home);
      await cleanScope(directSql, otherOrg);
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  }
}

describe("household list: life event count", () => {
  it("counts a family's own events and its adults' events, family by family", async () => {
    await withCountWorld(async (world) => {
      const householdId = await world.household();
      const emptyId = await world.household();
      const first = await world.adult(householdId);
      const second = await world.adult(householdId);
      await world.event({ householdId });
      await world.event({ personId: first });
      await world.event({ personId: first });
      await world.event({ personId: second });
      await world.adult(emptyId);

      expect(await world.counts()).toEqual({ [householdId]: 4, [emptyId]: 0 });
    });
  });

  it("leaves the field out unless it is asked for", async () => {
    await withCountWorld(async (world) => {
      const householdId = await world.household();
      await world.event({ householdId });

      for (const flag of [undefined, false]) {
        const result = await world.list(flag);
        expect(result.items).toHaveLength(1);
        expect(result.items[0]).not.toHaveProperty("lifeEventCount");
      }
      expect((await world.list(true)).items[0]!.lifeEventCount).toBe(1);
    });
  });

  it("never counts a child's events", async () => {
    await withCountWorld(async (world) => {
      const householdId = await world.household();
      const childId = await world.child(householdId);
      await world.event({ householdId });
      await world.event({ personId: childId });
      await world.event({ personId: childId });

      expect(await world.counts()).toEqual({ [householdId]: 1 });
    });
  });

  it("does not count a hidden event, a family's or an adult's", async () => {
    await withCountWorld(async (world) => {
      const householdId = await world.household();
      const personId = await world.adult(householdId);
      await world.event({ householdId });
      await world.event({ personId });
      await world.hideEvent(await world.event({ householdId }));
      await world.hideEvent(await world.event({ personId }));

      expect(await world.counts()).toEqual({ [householdId]: 2 });
    });
  });

  it("does not count the events of a hidden adult", async () => {
    await withCountWorld(async (world) => {
      const householdId = await world.household();
      const kept = await world.adult(householdId);
      const gone = await world.adult(householdId);
      await world.event({ personId: kept });
      await world.event({ personId: gone });
      await world.event({ personId: gone });
      await world.hidePerson(gone);

      expect(await world.counts()).toEqual({ [householdId]: 1 });
    });
  });

  it("counts within its own community and organisation", async () => {
    await withCountWorld(async (world) => {
      const scopes = [world.home, world.sibling, world.otherOrg];
      const families: string[] = [];
      for (const [index, scope] of scopes.entries()) {
        const householdId = await world.household(scope);
        families.push(householdId);
        const personId = await world.adult(householdId, scope);
        await world.event({ householdId }, scope);
        for (let i = 0; i < index; i += 1) {
          await world.event({ personId }, scope);
        }
      }

      for (const [index, scope] of scopes.entries()) {
        expect(await world.counts(scope)).toEqual({ [families[index]!]: index + 1 });
      }
    });
  });
});
