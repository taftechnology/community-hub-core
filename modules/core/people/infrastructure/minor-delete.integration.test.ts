import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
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
  createHousehold,
  createPerson,
  hideMinor,
  listDeletedChildren,
  PeopleError,
  restoreMinor,
} from "../public/index.js";
import { linkGuardian } from "./guardian.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

type Scope = { orgId: string; communityId: string };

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
  `key/mrk-${"ef".repeat(16)}`,
].join(":");
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const NOW = new Date("2026-11-28T09:00:00+11:00");
const ACTOR = "00000000-0000-4000-8000-0000000000b1";
const HOUR_MS = 3_600_000;

// Seeded child values are unusual on purpose: a substring hit is never a coincidence.
const CHILD = {
  givenName: "Zephyrine",
  familyName: "Quillonwick",
  dateOfBirth: "2018-05-05",
};

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const kms: KmsPort = createLocalKmsPort();

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
});

afterAll(async () => {
  await Promise.all([
    platform?.end({ timeout: 1 }),
    app?.end({ timeout: 1 }),
    directSql?.end({ timeout: 1 }),
  ]);
});

async function newScope(): Promise<Scope> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`minor-delete-org-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`minor-delete-comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

// A second community of the same organisation.
async function newCommunityIn(scope: Scope): Promise<Scope> {
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${scope.orgId}, ${`minor-delete-comm-${communityId}`}, 'au')
    `;
  });
  return { orgId: scope.orgId, communityId };
}

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

// How a write ended: "resolved", or the code it was refused with.
async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof PeopleError) {
      return error.code;
    }
    throw error;
  }
  return "resolved";
}

type Family = {
  householdId: string;
  guardianIds: [string, string];
  childId: string;
};

// A family with two adult guardians, each linked to one child (version 1).
async function seedFamily(scope: Scope): Promise<Family> {
  return inScope(scope, async (tx) => {
    const { householdId } = await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: "Okafor",
      actorUserId: null,
    });
    const guardianA = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: true,
      householdId,
      dateOfBirth: null,
      givenName: "Linh",
      familyName: "Okafor",
      email: null,
      phone: null,
      actorUserId: null,
    });
    const guardianB = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: true,
      householdId,
      dateOfBirth: null,
      givenName: "Mateo",
      familyName: "Okafor",
      email: null,
      phone: null,
      actorUserId: null,
    });
    const child = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: false,
      householdId,
      ...CHILD,
      email: null,
      phone: null,
      actorUserId: null,
    });
    for (const guardian of [guardianA, guardianB]) {
      await linkGuardian(tx, {
        now: NOW,
        householdId,
        guardianPersonId: guardian.personId,
        childPersonId: child.personId,
        consent: true,
        pickup: false,
        view: true,
        manage: false,
        actorUserId: null,
      });
    }
    return {
      householdId,
      guardianIds: [guardianA.personId, guardianB.personId],
      childId: child.personId,
    };
  });
}

type PersonRow = {
  version: number;
  is_minor: boolean;
  deleted_at: Date | null;
  deleted_by: string | null;
};

async function personRow(scope: Scope, personId: string): Promise<PersonRow> {
  const rows = await directSql<PersonRow[]>`
    select version, is_minor, deleted_at, deleted_by::text as deleted_by
    from app.persons
    where id = ${personId}::uuid and org_id = ${scope.orgId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("no person");
  }
  return row;
}

async function auditRows(
  scope: Scope,
  action: string,
): Promise<{ purpose: string; ids: string[] }[]> {
  return directSql<{ purpose: string; ids: string[] }[]>`
    select purpose, target_ids::text[] as ids
    from app.audit_events
    where org_id = ${scope.orgId}::uuid and action = ${action}
    order by seq
  `;
}

// Backdates a person's hide (or hides an adult) without the service, with the person triggers off for
// the one statement. Test seeding only: the service has no such path.
async function setHidden(scope: Scope, personId: string, hoursAgo: number | null): Promise<void> {
  await withAppTransaction(directSql, scope, async (tx) => {
    await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
    await tx`
      update app.persons
      set deleted_at = case
            when ${hoursAgo}::int is null then now()
            else now() - (${hoursAgo}::int * interval '1 hour')
          end,
          deleted_by = ${ACTOR}::uuid
      where id = ${personId}::uuid
    `;
    await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
  });
}

describe("hideMinor and restoreMinor hide and restore one child for 720 hours", () => {
  // Pin 29: hide and restore check the version
  it("pin 29: hide and restore check the version", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // A stale version on hide changes nothing.
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: family.childId, version: 99, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("version_conflict");
    expect(await personRow(scope, family.childId)).toMatchObject({
      version: 1,
      deleted_at: null,
      deleted_by: null,
    });

    const hidden = await inScope(scope, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );
    expect(hidden.version).toBe(2);
    expect(await personRow(scope, family.childId)).toMatchObject({
      version: 2,
      deleted_by: ACTOR,
    });
    expect(hidden.purgeAfter.getTime()).toBeGreaterThan(Date.now() + 719 * HOUR_MS);

    // A stale version on restore changes nothing: the child stays hidden.
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("version_conflict");
    expect(await personRow(scope, family.childId)).toMatchObject({
      version: 2,
      deleted_by: ACTOR,
    });
    expect((await personRow(scope, family.childId)).deleted_at).not.toBeNull();

    const restored = await inScope(scope, (tx) =>
      restoreMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
    );
    expect(restored.version).toBe(3);
    expect(await personRow(scope, family.childId)).toMatchObject({
      version: 3,
      deleted_at: null,
      deleted_by: null,
    });
  });

  // Pin 31: listDeletedChildren returns ids and dates only
  it("pin 31: listDeletedChildren returns ids and dates only", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    expect(await inScope(scope, (tx) => listDeletedChildren(tx, family.householdId))).toEqual([]);

    const hidden = await inScope(scope, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );
    const listed = await inScope(scope, (tx) => listDeletedChildren(tx, family.householdId));

    expect(listed).toHaveLength(1);
    const [item] = listed;
    expect(Object.keys(item ?? {}).sort()).toEqual([
      "deletedAt",
      "personId",
      "purgeAfter",
      "version",
    ]);
    expect(item).toMatchObject({ personId: family.childId, version: 2 });
    expect(item?.purgeAfter.getTime()).toBe((item?.deletedAt.getTime() ?? 0) + 720 * HOUR_MS);
    expect(item?.purgeAfter.getTime()).toBe(hidden.purgeAfter.getTime());

    // No name, label or other value of the child comes back.
    const text = JSON.stringify(listed);
    expect(text).not.toContain(CHILD.givenName);
    expect(text).not.toContain(CHILD.familyName);
    expect(text).not.toContain("Child 1");
  });

  it("pin C1-L3a: listDeletedChildren in one community lists nothing of a family in another community, even on a connection bypassing RLS", async () => {
    const scope = await newScope();
    const elsewhere = await newCommunityIn(scope);
    const family = await seedFamily(elsewhere);
    await inScope(elsewhere, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );

    // Positive control: the other community lists its own hidden child.
    const own = await inScope(elsewhere, (tx) => listDeletedChildren(tx, family.householdId));
    expect(own.map((item) => item.personId)).toEqual([family.childId]);

    const bypassing = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(directSql, scope, (tx) => listDeletedChildren(tx, family.householdId)),
    );
    expect(bypassing).toEqual([]);
  });

  // Pin 32: restore with every guardian hidden succeeds
  it("pin 32: restore with every guardian hidden succeeds", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // Both guardians are hidden while the child is still live: the sole-guardian rule for hiding
    // refuses the last one, so the state is set here directly. The child is then hidden by the service.
    for (const guardianId of family.guardianIds) {
      await setHidden(scope, guardianId, null);
    }
    await inScope(scope, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );

    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("resolved");
    expect(await personRow(scope, family.childId)).toMatchObject({
      version: 3,
      deleted_at: null,
      deleted_by: null,
    });
  });

  it("a child hidden more than 720 hours ago is not found, so it cannot be restored or listed", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    await setHidden(scope, family.childId, 721);

    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    expect(await inScope(scope, (tx) => listDeletedChildren(tx, family.householdId))).toEqual([]);
  });

  it("refuses an adult, a live child for restore, a hidden child for hide, and a child of another community or organisation", async () => {
    const scope = await newScope();
    const otherCommunity = await newCommunityIn(scope);
    const otherOrganisation = await newScope();
    const family = await seedFamily(scope);
    const otherFamily = await seedFamily(otherOrganisation);

    // An adult is not a child.
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: family.guardianIds[0], version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    // A live child cannot be restored.
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    // Another community of the same organisation, and another organisation, see nothing.
    expect(
      await codeOf(() =>
        inScope(otherCommunity, (tx) =>
          hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(() =>
        inScope(otherOrganisation, (tx) =>
          hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: otherFamily.childId, version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    expect(await personRow(scope, family.childId)).toMatchObject({ version: 1, deleted_at: null });

    // Once hidden, a second hide is not found.
    await inScope(scope, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    // And a restore from another community finds nothing to restore.
    expect(
      await codeOf(() =>
        inScope(otherCommunity, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("not_found");
    expect(await personRow(scope, family.childId)).toMatchObject({ version: 2 });
  });

  it("writes one audit row per hide and per restore, naming the child id only", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    await inScope(scope, (tx) =>
      hideMinor(tx, { personId: family.childId, version: 1, actorUserId: ACTOR }),
    );
    await inScope(scope, (tx) =>
      restoreMinor(tx, { personId: family.childId, version: 2, actorUserId: ACTOR }),
    );

    const deleted = await auditRows(scope, "people.minor.deleted");
    const restored = await auditRows(scope, "people.minor.restored");
    expect(deleted).toEqual([{ purpose: "people.minor.deleted", ids: [family.childId] }]);
    expect(restored).toEqual([{ purpose: "people.minor.restored", ids: [family.childId] }]);
  });

  it("validates input before any read", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: "not-a-uuid", version: 1, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("invalid_input");
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          hideMinor(tx, { personId: family.childId, version: 0, actorUserId: ACTOR }),
        ),
      ),
    ).toBe("invalid_input");
    expect(
      await codeOf(() =>
        inScope(scope, (tx) =>
          restoreMinor(tx, { personId: family.childId, version: 1, actorUserId: "nobody" }),
        ),
      ),
    ).toBe("invalid_input");
    expect(await codeOf(() => inScope(scope, (tx) => listDeletedChildren(tx, "not-a-uuid")))).toBe(
      "invalid_input",
    );
  });
});
