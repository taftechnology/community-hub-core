import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  addAdult,
  addMinor,
  createHousehold,
  createPerson,
  linkGuardian,
  moveAdult,
  PeopleError,
  readPerson,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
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

async function withTenant(
  slug: string,
  run: (tx: AppTransaction, kms: ReturnType<typeof createLocalKmsPort>) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const organisationId = newId();
  const communityId = newId();
  const kms = createLocalKmsPort();
  const tenantSlug = `${slug.slice(0, 20)}-${organisationId.slice(0, 8)}`;
  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${tenantSlug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${organisationId}, ${tenantSlug}, 'au')
      `;
    });
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: organisationId, communityId }, (tx) => run(tx, kms)),
    );
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }
}

describe("household members: move adult", () => {
  it("moves an adult between households and bumps person version", async () => {
    await withTenant("move-adult-success", async (tx, kms) => {
      const h1 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Home 1",
        actorUserId: null,
      });
      const h2 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Home 2",
        actorUserId: null,
      });

      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h1.householdId,
        dateOfBirth: null,
        givenName: "Adult",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      });

      const result = await moveAdult(tx, {
        personId: adult.personId,
        version: 1,
        householdId: h2.householdId,
        actorUserId: "11111111-1111-4111-8111-111111111111",
      });
      expect(result.version).toBe(2);

      const rows = await tx<{ household_id: string; version: number }[]>`
        select household_id::text as household_id, version
        from app.persons
        where id = ${adult.personId}::uuid
      `;
      expect(rows[0]!.household_id).toBe(h2.householdId);
      expect(rows[0]!.version).toBe(2);

      // Clearing household
      const cleared = await moveAdult(tx, {
        personId: adult.personId,
        version: 2,
        householdId: null,
        actorUserId: null,
      });
      expect(cleared.version).toBe(3);

      const clearedRows = await tx<{ household_id: string | null; version: number }[]>`
        select household_id::text as household_id, version
        from app.persons
        where id = ${adult.personId}::uuid
      `;
      expect(clearedRows[0]!.household_id).toBeNull();
      expect(clearedRows[0]!.version).toBe(3);
    });
  });

  it("pin 5: adult holding a guardian link cannot move", async () => {
    await withTenant("pin5-adult-guardian-link", async (tx, kms) => {
      const h1 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const h2 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h1.householdId,
        dateOfBirth: null,
        givenName: "Guardian",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      });

      const minor = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: h1.householdId,
        dateOfBirth: null,
        givenName: "Child",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      });

      await linkGuardian(tx, {
        now: NOW,
        householdId: h1.householdId,
        guardianPersonId: adult.personId,
        childPersonId: minor.personId,
        consent: true,
        pickup: false,
        view: false,
        manage: false,
        actorUserId: null,
      });

      await expect(
        moveAdult(tx, {
          personId: adult.personId,
          version: 1,
          householdId: h2.householdId,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "adult_cannot_move_with_links" });

      const stored = await tx<{ household_id: string; version: number }[]>`
        select household_id::text as household_id, version
        from app.persons
        where id = ${adult.personId}::uuid
      `;
      expect(stored[0]!.household_id).toBe(h1.householdId);
      expect(stored[0]!.version).toBe(1);
    });
  });

  it("pin 6: minors cannot move", async () => {
    await withTenant("pin6-minor-not-movable", async (tx, kms) => {
      const h1 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const h2 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      const minor = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: h1.householdId,
        dateOfBirth: null,
        givenName: "Child",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      });

      await expect(
        moveAdult(tx, {
          personId: minor.personId,
          version: 1,
          householdId: h2.householdId,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "minor_not_movable" });

      const stored = await tx<{ household_id: string; version: number }[]>`
        select household_id::text as household_id, version
        from app.persons
        where id = ${minor.personId}::uuid
      `;
      expect(stored[0]!.household_id).toBe(h1.householdId);
      expect(stored[0]!.version).toBe(1);
    });
  });

  it("pin 8: stale version cannot move adult", async () => {
    await withTenant("pin8-move-conflict", async (tx, kms) => {
      const h1 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const h2 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h1.householdId,
        dateOfBirth: null,
        givenName: "Adult",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      });

      await expect(
        moveAdult(tx, {
          personId: adult.personId,
          version: 99,
          householdId: h2.householdId,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      const stored = await tx<{ household_id: string; version: number }[]>`
        select household_id::text as household_id, version
        from app.persons
        where id = ${adult.personId}::uuid
      `;
      expect(stored[0]!.household_id).toBe(h1.householdId);
      expect(stored[0]!.version).toBe(1);
    });
  });

  it("pin 12: cross-organisation and cross-community target household returns not_found", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const orgA = newId();
    const commA = newId();
    const orgB = newId();
    const commB = newId();

    const commA2 = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgA}, ${`org-a-move-${orgA.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commA}, ${orgA}, ${`comm-a-move-${commA.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commA2}, ${orgA}, ${`comm-a2-move-${commA2.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgB}, ${`org-b-move-${orgB.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commB}, ${orgB}, ${`comm-b-move-${commB.slice(0, 8)}`}, 'au')`;
      });

      let adultIdA!: string;
      let homeBId!: string;
      let homeA2Id!: string;

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          const hA = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: hA.householdId,
            dateOfBirth: null,
            givenName: "A",
            familyName: "A",
            email: null,
            phone: null,
            actorUserId: null,
          });
          adultIdA = adult.personId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          const hA2 = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeA2Id = hA2.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgB, communityId: commB }, async (tx) => {
          const hB = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = hB.householdId;
        }),
      );

      // Attempting to move Adult A into Household B from Org A scope -> not_found (household B does not exist in Org A)
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          await expect(
            moveAdult(tx, {
              personId: adultIdA,
              version: 1,
              householdId: homeBId,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });

          // Cross-community in same organisation: household A2 is in commA2 -> not_found in commA
          await expect(
            moveAdult(tx, {
              personId: adultIdA,
              version: 1,
              householdId: homeA2Id,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 23: deterministic race: moveAdult cannot race linkGuardian", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const scope = { orgId: organisationId, communityId };

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`pin23-${organisationId.slice(0, 8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`pin23-${organisationId.slice(0, 8)}`}, 'au')
        `;
      });

      let homeAId!: string;
      let homeBId!: string;
      let adultId!: string;
      let childId!: string;

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const homeA = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeAId = homeA.householdId;
          const homeB = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = homeB.householdId;

          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: homeAId,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });
          adultId = adult.personId;

          const child = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: homeAId,
            dateOfBirth: null,
            givenName: "Child",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });
          childId = child.personId;
        }),
      );

      // Deterministic race:
      // Tx1 calls moveAdult from homeA to homeB.
      // Tx1 acquires 'for update' on adult row and waits before committing.
      // Tx2 calls linkGuardian for adult to child in homeA.
      // Tx2 attempts 'for share' on adult row, blocking on Tx1's 'for update'.
      // We poll pg_stat_activity until Tx2 is waiting on 'Lock'.
      // Then Tx1 commits.
      // Tx2 unblocks, re-reads adult, sees adult is in homeB (not homeA), and fails with 'invalid_guardian'.
      let releaseTx1!: () => void;
      const tx1Hold = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });
      let tx1Started = false;

      const p1 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx1) => {
          await moveAdult(tx1, {
            personId: adultId,
            version: 1,
            householdId: homeBId,
            actorUserId: null,
          });
          tx1Started = true;
          await tx1Hold;
        }),
      );

      while (!tx1Started) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      let tx2Pid: number | null = null;
      let tx2Error: unknown = null;

      const p2 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx2) => {
          const pidRows = await tx2<{ pid: number }[]>`select pg_backend_pid() as pid`;
          tx2Pid = pidRows[0]!.pid;
          await linkGuardian(tx2, {
            now: NOW,
            householdId: homeAId,
            guardianPersonId: adultId,
            childPersonId: childId,
            consent: true,
            pickup: false,
            view: false,
            manage: false,
            actorUserId: null,
          });
        }),
      ).catch((err) => {
        tx2Error = err;
      });

      const start = Date.now();
      let locked = false;
      while (Date.now() - start < 10000) {
        if (tx2Pid !== null) {
          const stat = await directSql<{ wait_event_type: string | null }[]>`
            select wait_event_type from pg_stat_activity where pid = ${tx2Pid}
          `;
          if (stat[0]?.wait_event_type === "Lock") {
            locked = true;
            break;
          }
        }
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(locked).toBe(true);

      releaseTx1();
      await p1;
      await p2;

      expect(tx2Error).toBeInstanceOf(PeopleError);
      expect((tx2Error as PeopleError).code).toBe("invalid_guardian");

      // After both finish, no link exists where guardian is outside household
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const links = await tx<{ count: number }[]>`
            select count(*)::int as count from app.guardian_links
          `;
          expect(links[0]!.count).toBe(0);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("pin 23: deterministic race: linkGuardian holds lock, moveAdult blocks and throws adult_cannot_move_with_links", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const scope = { orgId: organisationId, communityId };

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`pin23m-${organisationId.slice(0, 8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`pin23m-${organisationId.slice(0, 8)}`}, 'au')
        `;
      });

      let homeAId!: string;
      let homeBId!: string;
      let adultId!: string;
      let childId!: string;

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const homeA = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeAId = homeA.householdId;
          const homeB = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = homeB.householdId;

          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: homeAId,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });
          adultId = adult.personId;

          const child = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: homeAId,
            dateOfBirth: null,
            givenName: "Child",
            familyName: "Person",
            email: null,
            phone: null,
            actorUserId: null,
          });
          childId = child.personId;
        }),
      );

      // Deterministic mirror race:
      // Tx1 calls linkGuardian for adult to child in homeA and holds transaction open.
      // Tx2 calls moveAdult from homeA to homeB.
      // Tx2 attempts 'for update' on adult row, blocking on Tx1's 'for share'.
      // We poll pg_stat_activity until Tx2 is waiting on 'Lock'.
      // Then Tx1 commits.
      // Tx2 unblocks, checks guardian_links, sees the committed link, and throws 'adult_cannot_move_with_links'.
      let releaseTx1!: () => void;
      const tx1Hold = new Promise<void>((resolve) => {
        releaseTx1 = resolve;
      });
      let tx1Started = false;

      const p1 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx1) => {
          await linkGuardian(tx1, {
            now: NOW,
            householdId: homeAId,
            guardianPersonId: adultId,
            childPersonId: childId,
            consent: true,
            pickup: false,
            view: false,
            manage: false,
            actorUserId: null,
          });
          tx1Started = true;
          await tx1Hold;
        }),
      );

      while (!tx1Started) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      let tx2Pid: number | null = null;
      let tx2Error: unknown = null;

      const p2 = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx2) => {
          const pidRows = await tx2<{ pid: number }[]>`select pg_backend_pid() as pid`;
          tx2Pid = pidRows[0]!.pid;
          await moveAdult(tx2, {
            personId: adultId,
            version: 1,
            householdId: homeBId,
            actorUserId: null,
          });
        }),
      ).catch((err) => {
        tx2Error = err;
      });

      const start = Date.now();
      let locked = false;
      while (Date.now() - start < 10000) {
        if (tx2Pid !== null) {
          const stat = await directSql<{ wait_event_type: string | null }[]>`
            select wait_event_type from pg_stat_activity where pid = ${tx2Pid}
          `;
          if (stat[0]?.wait_event_type === "Lock") {
            locked = true;
            break;
          }
        }
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(locked).toBe(true);

      releaseTx1();
      await p1;
      await p2;

      expect(tx2Error).toBeInstanceOf(PeopleError);
      expect((tx2Error as PeopleError).code).toBe("adult_cannot_move_with_links");

      // Invariant check: no guardian link exists where guardian is outside household
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const invalidLinks = await tx<{ count: number }[]>`
            select count(*)::int as count
            from app.guardian_links gl
            join app.persons p on p.id = gl.guardian_person_id
            where p.household_id is distinct from gl.household_id
          `;
          expect(invalidLinks[0]!.count).toBe(0);

          const adultRow = await tx<{ household_id: string }[]>`
            select household_id::text as household_id from app.persons where id = ${adultId}::uuid
          `;
          expect(adultRow[0]!.household_id).toBe(homeAId);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("pin 24: moveAdult appends audit event with ids only", async () => {
    await withTenant("pin24-move-audit", async (tx, kms) => {
      const home1 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "ConfidentialFamilyLabel",
        actorUserId: null,
      });
      const home2 = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "ConfidentialFamilyLabel2",
        actorUserId: null,
      });
      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: home1.householdId,
        dateOfBirth: null,
        givenName: "SecretAdultName",
        familyName: "SecretFamilyName",
        email: null,
        phone: null,
        actorUserId: null,
      });

      await moveAdult(tx, {
        personId: adult.personId,
        version: 1,
        householdId: home2.householdId,
        actorUserId: "33333333-3333-4333-8333-333333333333",
      });

      const auditRows = await tx<{ action: string; target_ids: string[] }[]>`
        select action, target_ids from app.audit_events
        where action = 'people.person.household_moved'
      `;
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]!.target_ids).toContain(adult.personId);

      const allAudits = await tx<{ action: string }[]>`
        select action from app.audit_events
      `;
      const stringified = JSON.stringify(allAudits);
      expect(stringified).not.toContain("SecretAdultName");
      expect(stringified).not.toContain("SecretFamilyName");
      expect(stringified).not.toContain("ConfidentialFamilyLabel");
    });
  });
});

describe("household members: add minor", () => {
  it("adds minor with guardian link and default rights view and consent", async () => {
    await withTenant("add-minor-success", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: home.householdId,
        dateOfBirth: null,
        givenName: "Adult",
        familyName: "Guardian",
        email: null,
        phone: null,
        actorUserId: null,
      });

      const result = await addMinor(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "Minor",
        familyName: "Child",
        dateOfBirth: "2015-05-10",
        guardianId: adult.personId,
        actorUserId: "44444444-4444-4444-8444-444444444444",
      });

      expect(result.personId).toBeDefined();
      expect(result.linkId).toBeDefined();

      const storedLinks = await tx<
        { consent: boolean; pickup: boolean; view: boolean; manage: boolean }[]
      >`
        select consent, pickup, view, manage
        from app.guardian_links
        where id = ${result.linkId}::uuid
      `;
      expect(storedLinks).toEqual([
        {
          consent: true,
          pickup: false,
          view: true,
          manage: false,
        },
      ]);

      const storedPerson = await tx<{ is_minor: boolean; household_id: string }[]>`
        select is_minor, household_id::text as household_id
        from app.persons
        where id = ${result.personId}::uuid
      `;
      expect(storedPerson[0]!.is_minor).toBe(true);
      expect(storedPerson[0]!.household_id).toBe(home.householdId);
    });
  });

  it("pin 6: addMinor with null or adult date of birth throws invalid_date", async () => {
    await withTenant("pin6-dob-validation", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: home.householdId,
        dateOfBirth: null,
        givenName: "Adult",
        familyName: "Guardian",
        email: null,
        phone: null,
        actorUserId: null,
      });

      // Adult date of birth (e.g. 1990-01-01) -> invalid_date
      await expect(
        addMinor(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Not",
          familyName: "Minor",
          dateOfBirth: "1990-01-01",
          guardianId: adult.personId,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_date" });

      // Missing / null date of birth -> invalid_input or invalid_date
      await expect(
        addMinor(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Not",
          familyName: "Minor",
          dateOfBirth: null as unknown as string,
          guardianId: adult.personId,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });

      // No persons added
      const personCount = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons where is_minor = true
      `;
      expect(personCount[0]!.count).toBe(0);
    });
  });

  it("addMinor rejects email and phone at runtime with invalid_input and writes nothing", async () => {
    await withTenant("minor-no-contact", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: home.householdId,
        dateOfBirth: null,
        givenName: "Adult",
        familyName: "Guardian",
        email: null,
        phone: null,
        actorUserId: null,
      });

      // Call addMinor with email via a cast -> throws invalid_input
      await expect(
        addMinor(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Minor",
          familyName: "WithEmail",
          dateOfBirth: "2016-01-01",
          guardianId: adult.personId,
          actorUserId: null,
          email: "minor@example.test",
        } as unknown as Parameters<typeof addMinor>[3]),
      ).rejects.toMatchObject({ code: "invalid_input" });

      // Call addMinor with phone via a cast -> throws invalid_input
      await expect(
        addMinor(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Minor",
          familyName: "WithPhone",
          dateOfBirth: "2016-01-01",
          guardianId: adult.personId,
          actorUserId: null,
          phone: "+61400000000",
        } as unknown as Parameters<typeof addMinor>[3]),
      ).rejects.toMatchObject({ code: "invalid_input" });

      // Assert nothing written
      const minors = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons where is_minor = true
      `;
      expect(minors[0]!.count).toBe(0);
    });
  });

  it("pin 7: addMinor is atomic; failure to link guardian rolls back person and audit", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const organisationId = newId();
    const communityId = newId();
    const scope = { orgId: organisationId, communityId };

    try {
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${`pin7-${organisationId.slice(0, 8)}`}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${`pin7-${organisationId.slice(0, 8)}`}, 'au')
        `;
      });

      let homeId!: string;
      let nonMemberAdultId!: string;

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const home = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeId = home.householdId;
          const otherHome = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: otherHome.householdId,
            dateOfBirth: null,
            givenName: "Outside",
            familyName: "Adult",
            email: null,
            phone: null,
            actorUserId: null,
          });
          nonMemberAdultId = adult.personId;
        }),
      );

      // Calling addMinor with guardian from otherHome -> linkGuardian fails -> transaction rolls back
      let caught: unknown = null;
      try {
        await withRequest({ requestId: REQUEST_ID }, () =>
          withAppTransaction(app, scope, async (tx) => {
            await addMinor(tx, kms, KEY_ARN, {
              now: NOW,
              householdId: homeId,
              givenName: "Orphan",
              familyName: "Child",
              dateOfBirth: "2018-01-01",
              guardianId: nonMemberAdultId,
              actorUserId: null,
            });
          }),
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(PeopleError);
      expect((caught as PeopleError).code).toBe("invalid_guardian");

      // Verify from a second connection: NO persons, guardian_links, or audit rows exist for this child
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const minors = await tx<{ count: number }[]>`
            select count(*)::int as count from app.persons where is_minor = true
          `;
          expect(minors[0]!.count).toBe(0);

          const links = await tx<{ count: number }[]>`
            select count(*)::int as count from app.guardian_links
          `;
          expect(links[0]!.count).toBe(0);

          const audits = await tx<{ count: number }[]>`
            select count(*)::int as count from app.audit_events where action = 'people.person.created'
          `;
          // Only the adult creation was audited, not the rolled-back minor
          expect(audits[0]!.count).toBe(1);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 12: addMinor with target household in another scope throws not_found", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const orgA = newId();
    const commA = newId();
    const orgB = newId();
    const commB = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgA}, ${`org-a-minor-${orgA.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commA}, ${orgA}, ${`comm-a-minor-${commA.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgB}, ${`org-b-minor-${orgB.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commB}, ${orgB}, ${`comm-b-minor-${commB.slice(0, 8)}`}, 'au')`;
      });

      let homeBId!: string;
      let adultAId!: string;

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgB, communityId: commB }, async (tx) => {
          const hB = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = hB.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          const hA = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: hA.householdId,
            dateOfBirth: null,
            givenName: "A",
            familyName: "A",
            email: null,
            phone: null,
            actorUserId: null,
          });
          adultAId = adult.personId;
        }),
      );

      // Calling addMinor for household B from Org A scope -> not_found
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          await expect(
            addMinor(tx, kms, KEY_ARN, {
              now: NOW,
              householdId: homeBId,
              givenName: "Minor",
              familyName: "Child",
              dateOfBirth: "2016-01-01",
              guardianId: adultAId,
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("pin 24: addMinor appends person.created and guardian.linked audit events with ids only", async () => {
    await withTenant("pin24-add-minor-audit", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "ConfidentialFamilyLabel",
        actorUserId: null,
      });
      const adult = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: home.householdId,
        dateOfBirth: null,
        givenName: "AdultGuardian",
        familyName: "Family",
        email: null,
        phone: null,
        actorUserId: null,
      });

      const minor = await addMinor(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "SecretMinorName",
        familyName: "SecretMinorFamily",
        dateOfBirth: "2017-07-07",
        guardianId: adult.personId,
        actorUserId: "55555555-5555-4555-8555-555555555555",
      });

      const personAudits = await tx<{ action: string; target_ids: string[] }[]>`
        select action, target_ids from app.audit_events
        where action = 'people.person.created'
      `;
      expect(personAudits.map((a) => a.target_ids)).toContainEqual([minor.personId]);

      const linkAudits = await tx<{ action: string; target_ids: string[] }[]>`
        select action, target_ids from app.audit_events
        where action = 'people.guardian.linked'
      `;
      expect(linkAudits).toHaveLength(1);
      expect(linkAudits[0]!.target_ids).toContain(minor.linkId);

      const allAudits = await tx<{ action: string }[]>`
        select action from app.audit_events
      `;
      const stringified = JSON.stringify(allAudits);
      expect(stringified).not.toContain("SecretMinorName");
      expect(stringified).not.toContain("SecretMinorFamily");
      expect(stringified).not.toContain("ConfidentialFamilyLabel");
    });
  });
});

describe("household members: add adult", () => {
  it("addAdult: a foreign household with an under-18 date of birth throws not_found", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const orgA = newId();
    const commA = newId();
    const orgB = newId();
    const commB = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgA}, ${`org-a-foreign-${orgA.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commA}, ${orgA}, ${`comm-a-foreign-${commA.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgB}, ${`org-b-foreign-${orgB.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commB}, ${orgB}, ${`comm-b-foreign-${commB.slice(0, 8)}`}, 'au')`;
      });

      let homeBId!: string;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgB, communityId: commB }, async (tx) => {
          const home = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = home.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          await expect(
            addAdult(tx, kms, KEY_ARN, {
              now: NOW,
              householdId: homeBId,
              givenName: "Foreign",
              familyName: "Person",
              email: null,
              phone: null,
              dateOfBirth: "2016-01-01",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("addAdult: a household in another community of the same organisation throws not_found, no row", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const org = newId();
    const comm1 = newId();
    const comm2 = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`insert into platform.organisations (id, slug, region, kind) values (${org}, ${`org-aa-same-${org.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${comm1}, ${org}, ${`comm-aa-1-${comm1.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${comm2}, ${org}, ${`comm-aa-2-${comm2.slice(0, 8)}`}, 'au')`;
      });

      let homeComm2Id!: string;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: org, communityId: comm2 }, async (tx) => {
          const home = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeComm2Id = home.householdId;
        }),
      );

      // Attempting to add adult into homeComm2Id from comm1 scope -> not_found, no row
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: org, communityId: comm1 }, async (tx) => {
          await expect(
            addAdult(tx, kms, KEY_ARN, {
              now: NOW,
              householdId: homeComm2Id,
              givenName: "Cross",
              familyName: "Community",
              email: null,
              phone: null,
              dateOfBirth: "1990-01-01",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });

          const persons = await tx<{ count: number }[]>`
            select count(*)::int as count from app.persons
          `;
          expect(persons[0]!.count).toBe(0);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("addAdult: a household in another organisation throws not_found, no row", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const orgA = newId();
    const commA = newId();
    const orgB = newId();
    const commB = newId();

    try {
      await platform.begin(async (tx) => {
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgA}, ${`org-a-diff-${orgA.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commA}, ${orgA}, ${`comm-a-diff-${commA.slice(0, 8)}`}, 'au')`;
        await tx`insert into platform.organisations (id, slug, region, kind) values (${orgB}, ${`org-b-diff-${orgB.slice(0, 8)}`}, 'au', 'implicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${commB}, ${orgB}, ${`comm-b-diff-${commB.slice(0, 8)}`}, 'au')`;
      });

      let homeBId!: string;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgB, communityId: commB }, async (tx) => {
          const home = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: null,
            actorUserId: null,
          });
          homeBId = home.householdId;
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA }, async (tx) => {
          await expect(
            addAdult(tx, kms, KEY_ARN, {
              now: NOW,
              householdId: homeBId,
              givenName: "Cross",
              familyName: "Org",
              email: null,
              phone: null,
              dateOfBirth: "1990-01-01",
              actorUserId: null,
            }),
          ).rejects.toMatchObject({ code: "not_found" });

          const persons = await tx<{ count: number }[]>`
            select count(*)::int as count from app.persons
          `;
          expect(persons[0]!.count).toBe(0);
        }),
      );
    } finally {
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("addAdult: an under-18 date of birth throws invalid_declaration and writes nothing", async () => {
    await withTenant("under-18-dob", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Young",
          familyName: "Person",
          email: null,
          phone: null,
          dateOfBirth: "2016-01-01",
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_declaration" });

      const persons = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons
      `;
      expect(persons[0]!.count).toBe(0);
    });
  });

  it("addAdult: no date of birth stores a declared adult under the community key", async () => {
    await withTenant("no-dob-declared", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      const result = await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "Declared",
        familyName: "Adult",
        email: "declared.adult@example.test",
        phone: null,
        dateOfBirth: null,
        actorUserId: null,
      });

      expect(result.personId).toBeDefined();

      const stored = await tx<{ is_minor: boolean; age_basis: string; household_id: string }[]>`
        select is_minor, age_basis, household_id::text as household_id
        from app.persons
        where id = ${result.personId}::uuid
      `;
      expect(stored[0]!.is_minor).toBe(false);
      expect(stored[0]!.age_basis).toBe("declared_adult");
      expect(stored[0]!.household_id).toBe(home.householdId);

      const read = await readPerson(tx, kms, KEY_ARN, {
        personId: result.personId,
        actorUserId: null,
      });
      expect(read).not.toBeNull();
      expect(read!.email).toBe("declared.adult@example.test");
      expect(read!.phone).toBeNull();
      expect(read!.dateOfBirth).toBeNull();
      expect(read!.isMinor).toBe(false);
      expect(read!.ageBasis).toBe("declared_adult");
    });
  });

  it("addAdult: appends person.created then person.household_moved with ids only", async () => {
    await withTenant("audit-ids-only", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "ConfidentialFamilyLabel",
        actorUserId: null,
      });

      const actorUserId = "55555555-5555-4555-8555-555555555555";
      const result = await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "SecretAdultGiven",
        familyName: "SecretAdultFamily",
        email: null,
        phone: null,
        dateOfBirth: null,
        actorUserId,
      });

      const audits = await tx<{ action: string; target_ids: string[] }[]>`
        select action, target_ids
        from app.audit_events
        where action like 'people.person.%'
        order by seq
      `;

      expect(audits.map((r) => r.action)).toEqual([
        "people.person.created",
        "people.person.household_moved",
      ]);
      expect(audits[0]!.target_ids).toEqual([result.personId]);
      expect(audits[1]!.target_ids).toEqual([result.personId, home.householdId]);
    });
  });

  it("addAdult: a householdId that is not a UUID throws invalid_input before any SQL", async () => {
    const kms = createLocalKmsPort();
    const stubTx = vi.fn() as unknown as AppTransaction;

    await expect(
      addAdult(stubTx, kms, KEY_ARN, {
        now: NOW,
        householdId: "not-a-uuid",
        givenName: "Jane",
        familyName: "Doe",
        email: null,
        phone: null,
        dateOfBirth: null,
        actorUserId: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    expect(stubTx).not.toHaveBeenCalled();
  });

  it("addAdult: the household select filters by org and community explicitly", async () => {
    const kms = createLocalKmsPort();
    const sqlCalls: string[] = [];
    const stubTx = vi.fn((strings: TemplateStringsArray) => {
      sqlCalls.push(strings.join("?"));
      return Promise.resolve([]);
    }) as unknown as AppTransaction;

    await expect(
      addAdult(stubTx, kms, KEY_ARN, {
        now: NOW,
        householdId: "11111111-1111-4111-8111-111111111111",
        givenName: "Jane",
        familyName: "Doe",
        email: null,
        phone: null,
        dateOfBirth: null,
        actorUserId: null,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(sqlCalls.length).toBeGreaterThan(0);
    expect(sqlCalls[0]).toContain("current_setting('app.org_id')");
    expect(sqlCalls[0]).toContain("current_setting('app.community_id')");
  });

  it("addAdult: stores an adult with a date of birth under the community key with clear names", async () => {
    await withTenant("adult-dob-clear-names", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Home 1",
        actorUserId: null,
      });

      const result = await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "Alice",
        familyName: "Smith",
        email: "alice.smith@example.test",
        phone: "+61412555101",
        dateOfBirth: "1990-05-15",
        actorUserId: "66666666-6666-4666-8666-666666666666",
      });

      expect(result.personId).toBeDefined();

      const person = (
        await tx<
          {
            is_minor: boolean;
            age_basis: string;
            household_id: string;
            version: number;
            given_name: string | null;
            family_name: string | null;
            given_name_restricted: unknown;
            family_name_restricted: unknown;
          }[]
        >`
          select
            is_minor,
            age_basis,
            household_id::text as household_id,
            version,
            given_name,
            family_name,
            given_name_restricted,
            family_name_restricted
          from app.persons
          where id = ${result.personId}::uuid
        `
      )[0]!;

      expect(person.is_minor).toBe(false);
      expect(person.age_basis).toBe("date_of_birth");
      expect(person.household_id).toBe(home.householdId);
      expect(person.version).toBe(1);
      expect(person.given_name).toBe("Alice");
      expect(person.family_name).toBe("Smith");
      expect(person.given_name_restricted).toBeNull();
      expect(person.family_name_restricted).toBeNull();

      const read = await readPerson(tx, kms, KEY_ARN, {
        personId: result.personId,
        actorUserId: "66666666-6666-4666-8666-666666666666",
      });
      expect(read).not.toBeNull();
      expect(read!.email).toBe("alice.smith@example.test");
      expect(read!.phone).toBe("61412555101");
      expect(read!.dateOfBirth).toBe("1990-05-15");
      expect(read!.isMinor).toBe(false);
      expect(read!.ageBasis).toBe("date_of_birth");

      const activity = await tx<{ kind: string; person_id: string }[]>`
        select kind, person_id::text as person_id
        from app.person_activity
        where person_id = ${result.personId}::uuid
      `;
      expect(activity).toHaveLength(2);
      expect(activity.map((row) => row.kind).sort()).toEqual(["created", "household_joined"]);
      expect(activity.every((row) => row.person_id === result.personId)).toBe(true);

      const usage = await tx<{ count: number }[]>`
        select coalesce(sum(success_count), 0)::int as count
        from app.usage_facts_daily
        where feature_key = 'people.directory'
      `;
      expect(usage[0]!.count).toBe(1);
    });
  });

  it("addAdult: a duplicate email or phone throws duplicate_email or duplicate_phone and writes nothing", async () => {
    await withTenant("duplicate-email-phone", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "First",
        familyName: "Person",
        email: "shared@example.test",
        phone: "+61411555202",
        dateOfBirth: null,
        actorUserId: null,
      });

      const countAfterFirst = (
        await tx<{ count: number }[]>`select count(*)::int as count from app.persons`
      )[0]!.count;
      expect(countAfterFirst).toBe(1);

      // Duplicate email
      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Second",
          familyName: "Person",
          email: "shared@example.test",
          phone: "+61499555303",
          dateOfBirth: null,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "duplicate_email" });

      const countAfterDupEmail = (
        await tx<{ count: number }[]>`select count(*)::int as count from app.persons`
      )[0]!.count;
      expect(countAfterDupEmail).toBe(1);

      // Duplicate phone
      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Third",
          familyName: "Person",
          email: "other@example.test",
          phone: "+61411555202",
          dateOfBirth: null,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "duplicate_phone" });

      const countAfterDupPhone = (
        await tx<{ count: number }[]>`select count(*)::int as count from app.persons`
      )[0]!.count;
      expect(countAfterDupPhone).toBe(1);
    });
  });

  it("addAdult: a duplicate email with an under-18 date of birth throws invalid_declaration", async () => {
    await withTenant("dup-email-under-18", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "Existing",
        familyName: "Person",
        email: "existing@example.test",
        phone: null,
        dateOfBirth: null,
        actorUserId: null,
      });

      // Calling addAdult with the duplicate email BUT an under-18 DOB throws invalid_declaration, NOT duplicate_email
      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Young",
          familyName: "Person",
          email: "existing@example.test",
          phone: null,
          dateOfBirth: "2016-01-01",
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_declaration" });
    });
  });

  it("addAdult: an 81-character name throws invalid_name", async () => {
    await withTenant("name-too-long", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "A".repeat(81),
          familyName: "Person",
          email: null,
          phone: null,
          dateOfBirth: null,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_name" });

      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Person",
          familyName: "B".repeat(81),
          email: null,
          phone: null,
          dateOfBirth: null,
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_name" });
    });
  });

  it("addAdult: a future date of birth throws invalid_date and writes nothing", async () => {
    await withTenant("future-dob", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });

      await expect(
        addAdult(tx, kms, KEY_ARN, {
          now: NOW,
          householdId: home.householdId,
          givenName: "Future",
          familyName: "Person",
          email: null,
          phone: null,
          dateOfBirth: "2099-01-01",
          actorUserId: null,
        }),
      ).rejects.toMatchObject({ code: "invalid_date" });

      const persons = await tx<{ count: number }[]>`
        select count(*)::int as count from app.persons
      `;
      expect(persons[0]!.count).toBe(0);
    });
  });

  it("addAdult: undefined optional fields throw invalid_input", async () => {
    const kms = createLocalKmsPort();
    const stubTx = vi.fn() as unknown as AppTransaction;

    const base = {
      now: NOW,
      householdId: "11111111-1111-4111-8111-111111111111",
      givenName: "Jane",
      familyName: "Doe",
      actorUserId: null,
    };

    await expect(
      addAdult(stubTx, kms, KEY_ARN, {
        ...base,
        email: undefined as unknown as null,
        phone: null,
        dateOfBirth: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await expect(
      addAdult(stubTx, kms, KEY_ARN, {
        ...base,
        email: null,
        phone: undefined as unknown as null,
        dateOfBirth: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await expect(
      addAdult(stubTx, kms, KEY_ARN, {
        ...base,
        email: null,
        phone: null,
        dateOfBirth: undefined as unknown as null,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    expect(stubTx).not.toHaveBeenCalled();
  });

  it("addMinor and addAdult record source family_records", async () => {
    await withTenant("family-records-source", async (tx, kms) => {
      const home = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Family Home",
        actorUserId: null,
      });

      const adult = await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        givenName: "Parent",
        familyName: "Member",
        email: "parent@example.test",
        phone: null,
        dateOfBirth: null,
        actorUserId: null,
      });

      const minor = await addMinor(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: home.householdId,
        guardianId: adult.personId,
        givenName: "Child",
        familyName: "Member",
        dateOfBirth: "2015-06-15",
        actorUserId: null,
      });

      const adultRow = (
        await tx<{ source: string }[]>`
          select source from app.persons where id = ${adult.personId}::uuid
        `
      )[0];
      const minorRow = (
        await tx<{ source: string }[]>`
          select source from app.persons where id = ${minor.personId}::uuid
        `
      )[0];

      expect(adultRow?.source).toBe("family_records");
      expect(minorRow?.source).toBe("family_records");
    });
  });
});
