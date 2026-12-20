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
  openMinorField,
  renameHousehold,
  updateMinor,
} from "../public/index.js";
import { derivePersonFieldKeys } from "./person-keys.js";
import { indexOf } from "./person.js";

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
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-10-15T00:00:00+11:00");

// Seeded child values are unusual on purpose: a substring hit is never a coincidence.
const CHILD_ONE = {
  givenName: "Zephyrine",
  familyName: "Quillonwick",
  email: "zephyrine.quillonwick@zephyr.example.test",
  phone: "+61400555301",
  dateOfBirth: "2018-05-05",
};
const CHILD_TWO = {
  givenName: "Quillon",
  familyName: "Zephyrwick",
  dateOfBirth: "2019-06-07",
};

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
let runtime: Runtime;
const kms: KmsPort = createLocalKmsPort();

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  runtime = loadRuntime();
  directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(directSql);
  platform = createPlaintextPlatformSql(roleUrl("platform"));
  app = createPlaintextAppSql(roleUrl("app"));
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
      values (${orgId}, ${`minor-update-org-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`minor-update-comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

// The same call on the RLS-bypassing connection, so that only the service's own filter can refuse.
function onBypassingConnection<T>(
  scope: Scope,
  run: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(directSql, scope, run));
}

// A second community in the same organisation, with one child in it.
async function otherCommunityWithChild(scope: Scope): Promise<{ scope: Scope; childId: string }> {
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${scope.orgId}, ${`minor-update-comm-${communityId}`}, 'au')
    `;
  });
  const other: Scope = { orgId: scope.orgId, communityId };
  const childId = await inScope(other, async (tx) => {
    const household = await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: "Elsewhere",
      actorUserId: null,
    });
    const child = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: false,
      householdId: household.householdId,
      ...CHILD_TWO,
      email: null,
      phone: null,
      actorUserId: null,
    });
    return child.personId;
  });
  return { scope: other, childId };
}

type Family = {
  householdId: string;
  adultId: string;
  childOneId: string;
  childTwoId: string;
  // Child three has no date of birth yet (age basis unknown).
  childThreeId: string;
};

async function seedFamily(scope: Scope): Promise<Family> {
  return inScope(scope, async (tx) => {
    const household = await createHousehold(tx, kms, KEY_ARN, {
      now: NOW,
      label: "Marchetti",
      actorUserId: null,
    });
    const householdId = household.householdId;
    const adult = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: true,
      householdId,
      dateOfBirth: "1984-02-02",
      givenName: "Aurelia",
      familyName: "Marchetti",
      email: "aurelia.marchetti@parish.example.test",
      phone: "+61400555300",
      actorUserId: null,
    });
    const childOne = await createPerson(tx, kms, KEY_ARN, {
      now: NOW,
      declaredAdult: false,
      householdId,
      ...CHILD_ONE,
      actorUserId: null,
    });
    // Child two has no email and no phone, so an edit can add one that clashes with child one.
    const childTwo = await createPerson(tx, kms, KEY_ARN, {
      now: new Date(NOW.getTime() + 3_600_000),
      declaredAdult: false,
      householdId,
      ...CHILD_TWO,
      email: null,
      phone: null,
      actorUserId: null,
    });
    const childThree = await createPerson(tx, kms, KEY_ARN, {
      now: new Date(NOW.getTime() + 7_200_000),
      declaredAdult: false,
      householdId,
      givenName: "Thessaly",
      familyName: "Vantrouse",
      dateOfBirth: null,
      email: null,
      phone: null,
      actorUserId: null,
    });
    return {
      householdId,
      adultId: adult.personId,
      childOneId: childOne.personId,
      childTwoId: childTwo.personId,
      childThreeId: childThree.personId,
    };
  });
}

type EditInput = {
  personId: string;
  version: number;
  fields?: {
    givenName?: string;
    familyName?: string;
    dateOfBirth?: string;
    gender?: string;
    address?: string;
    email?: string;
    phone?: string;
  };
  clear?: string[];
};

function edit(scope: Scope, input: EditInput): Promise<{ version: number }> {
  return inScope(scope, (tx) =>
    updateMinor(tx, kms, KEY_ARN, {
      now: NOW,
      actorUserId: null,
      fields: {},
      clear: [],
      ...input,
    } as Parameters<typeof updateMinor>[3]),
  );
}

type Row = {
  version: number;
  is_minor: boolean;
  household_id: string;
  birthday_md: number | null;
  age_basis: string;
  email_bidx: Uint8Array | null;
  phone_bidx: Uint8Array | null;
  deleted_at: Date | null;
};

async function rowOf(scope: Scope, personId: string): Promise<Row> {
  const rows = await directSql<Row[]>`
    select
      version,
      is_minor,
      household_id::text as household_id,
      birthday_md,
      age_basis,
      email_bidx,
      phone_bidx,
      deleted_at
    from app.persons
    where id = ${personId}::uuid and org_id = ${scope.orgId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("test row is missing");
  }
  return row;
}

async function auditRows(
  scope: Scope,
  action: string,
): Promise<{ purpose: string; ids: string[] }[]> {
  const rows = await directSql<{ purpose: string; ids: string[] }[]>`
    select purpose, target_ids::text[] as ids
    from app.audit_events
    where org_id = ${scope.orgId}::uuid and action = ${action}
    order by seq
  `;
  return rows;
}

function openValue(scope: Scope, personId: string, field: "email" | "phone" | "dateOfBirth") {
  return inScope(scope, (tx) => openMinorField(tx, kms, KEY_ARN, { personId, field }));
}

function requireIndex(bytes: Uint8Array | null): Uint8Array {
  if (bytes === null) {
    throw new Error("the phone index is missing");
  }
  return bytes;
}

// Compares index bytes as hex: the driver returns Buffer and indexOf returns Uint8Array.
function hexOf(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : Buffer.from(bytes).toString("hex");
}

describe("updateMinor edits one child's details", () => {
  it("pin 12: an edit waits for a rename's household lock, then finishes", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // The rename holds FOR NO KEY UPDATE on the family until it commits. It is a second connection.
    const holder = createPlaintextAppSql(roleUrl("app"));
    let holderPid = -1;
    let renameHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      renameHeld = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const renaming = withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(holder, scope, async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = pidRows[0]!.pid;
          await renameHousehold(tx, kms, KEY_ARN, {
            householdId: family.householdId,
            version: 1,
            label: "Marchetti Clan",
            actorUserId: null,
          });
          renameHeld();
          await released;
        }),
      );
      await held;

      let editSettled = false;
      const editing = edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { givenName: "Quillon" },
      }).finally(() => {
        editSettled = true;
      });

      // Waiting is seen in pg_stat_activity: a session of the edit is blocked by the rename's session.
      // The edit can also wait on the audit chain, which the rename holds too, so the wait must be
      // the household statement itself (the FOR SHARE in lockVisibleHousehold), not any wait.
      // No timer: each check is one query, and the loop stops at the first wait or when the edit
      // has answered.
      let waiting = 0;
      let onHousehold = false;
      for (let tries = 0; tries < 5000 && waiting === 0 && !editSettled; tries += 1) {
        const rows = await directSql<{ waiting: number; on_household: boolean }[]>`
          select
            count(*)::int as waiting,
            coalesce(bool_or(query like '%from app.households%' and query like '%for share%'), false) as on_household
          from pg_stat_activity
          where datname = current_database() and ${holderPid} = any(pg_blocking_pids(pid))
        `;
        waiting = rows[0]?.waiting ?? 0;
        onHousehold = rows[0]?.on_household === true;
      }
      expect(waiting > 0, "the edit waited for the rename's session").toBe(true);
      expect(onHousehold, "the edit waited on the household's FOR SHARE, not elsewhere").toBe(true);
      expect(editSettled).toBe(false);

      release();
      await renaming;
      await editing;
      expect(
        await inScope(scope, (tx) =>
          openMinorField(tx, kms, KEY_ARN, { personId: family.childOneId, field: "name" }),
        ),
      ).toEqual({ given: "Quillon", family: CHILD_ONE.familyName });
      expect((await rowOf(scope, family.childOneId)).version).toBe(2);
    } finally {
      release();
      await holder.end({ timeout: 1 });
    }
  });

  it("pin 13: a date of birth at 18 or over is refused with invalid_date; one day under 18 is accepted", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // At NOW (2026-10-15) a child born on 2008-10-15 has turned 18.
    await expect(
      edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { dateOfBirth: "2008-10-15" },
      }),
    ).rejects.toMatchObject({ code: "invalid_date" });
    expect((await rowOf(scope, family.childOneId)).version).toBe(1);

    // Born the day after: still 17, so the same edit is accepted.
    expect(
      await edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { dateOfBirth: "2008-10-16" },
      }),
    ).toEqual({ version: 2 });
    expect(await openValue(scope, family.childOneId, "dateOfBirth")).toBe("2008-10-16");
  });

  it("pin 14: a date of birth sets birthday_md and age_basis date_of_birth", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // Child three has no date of birth, so the age basis is unknown until one is given.
    const before = await rowOf(scope, family.childThreeId);
    expect(before.age_basis).toBe("unknown");
    expect(before.birthday_md).toBeNull();

    await edit(scope, {
      personId: family.childThreeId,
      version: 1,
      fields: { dateOfBirth: "2020-03-04" },
    });
    const after = await rowOf(scope, family.childThreeId);
    expect(after.birthday_md).toBe(304);
    expect(after.age_basis).toBe("date_of_birth");
    expect(await openValue(scope, family.childThreeId, "dateOfBirth")).toBe("2020-03-04");
  });

  it("pin 15: a new given name that the family label holds is refused with label_contains_child_name", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // The family is labelled "Marchetti". A child may not be given that name.
    await expect(
      edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { givenName: "Marchetti" },
      }),
    ).rejects.toMatchObject({ code: "label_contains_child_name" });
    const name = await inScope(scope, (tx) =>
      openMinorField(tx, kms, KEY_ARN, { personId: family.childOneId, field: "name" }),
    );
    expect(name).toEqual({ given: CHILD_ONE.givenName, family: CHILD_ONE.familyName });
    expect((await rowOf(scope, family.childOneId)).version).toBe(1);
  });

  it("pin 16: an email that a sibling already holds is refused as duplicate_contact", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // Child one holds this email. Child two may not take it: the index is the family's own.
    await expect(
      edit(scope, {
        personId: family.childTwoId,
        version: 1,
        fields: { email: CHILD_ONE.email },
      }),
    ).rejects.toMatchObject({ code: "duplicate_contact" });
    expect(await openValue(scope, family.childTwoId, "email")).toBeNull();
    expect((await rowOf(scope, family.childTwoId)).email_bidx).toBeNull();

    // A new address nobody holds is accepted, and its index is written.
    await edit(scope, {
      personId: family.childTwoId,
      version: 1,
      fields: { email: "quillon.zephyrwick@zephyr.example.test" },
    });
    expect((await rowOf(scope, family.childTwoId)).email_bidx).toBeInstanceOf(Uint8Array);
  });

  it("pin C1-M2: a phone sets the family's phone index, a sibling's phone is a duplicate, and a clear empties the index", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const keys = await inScope(scope, (tx) =>
      derivePersonFieldKeys(tx, kms, KEY_ARN, { isMinor: true, householdId: family.householdId }),
    );
    const phoneIndex = (digits: string) =>
      inScope(scope, () => indexOf(keys.bidx, "people.phone", digits));
    const holdersOf = (index: Uint8Array) =>
      inScope(
        scope,
        (tx) => tx<{ id: string }[]>`
          select id::text as id from app.persons where phone_bidx = ${index} and is_minor = true
        `,
      );

    // The phone is stored as digits, so the index is over the normalised number.
    expect(
      await edit(scope, {
        personId: family.childTwoId,
        version: 1,
        fields: { phone: "+61400555302" },
      }),
    ).toEqual({ version: 2 });
    const ownIndex = requireIndex(await phoneIndex("61400555302"));
    expect(hexOf((await rowOf(scope, family.childTwoId)).phone_bidx)).toBe(hexOf(ownIndex));
    expect((await holdersOf(ownIndex)).map((row) => row.id)).toEqual([family.childTwoId]);

    // Child one holds its phone under the family's key, so child two may not take it.
    await expect(
      edit(scope, {
        personId: family.childTwoId,
        version: 2,
        fields: { phone: CHILD_ONE.phone },
      }),
    ).rejects.toMatchObject({ code: "duplicate_contact" });
    expect((await rowOf(scope, family.childTwoId)).version).toBe(2);
    expect(hexOf((await rowOf(scope, family.childTwoId)).phone_bidx)).toBe(hexOf(ownIndex));

    expect(
      await edit(scope, { personId: family.childTwoId, version: 2, clear: ["phone"] }),
    ).toEqual({ version: 3 });
    expect(await openValue(scope, family.childTwoId, "phone")).toBeNull();
    expect((await rowOf(scope, family.childTwoId)).phone_bidx).toBeNull();
    expect(await holdersOf(ownIndex)).toEqual([]);
  });

  it("pin C1-L3b: an edit in one community answers not_found for a child of another community of the same organisation, even on a connection bypassing RLS", async () => {
    const scope = await newScope();
    await seedFamily(scope);
    const elsewhere = await otherCommunityWithChild(scope);

    await expect(
      onBypassingConnection(scope, (tx) =>
        updateMinor(tx, kms, KEY_ARN, {
          now: NOW,
          personId: elsewhere.childId,
          version: 1,
          fields: { email: "c1.l3.child@example.test" },
          clear: [],
          actorUserId: null,
        }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });

    const row = await rowOf(elsewhere.scope, elsewhere.childId);
    expect(row.version).toBe(1);
    expect(row.email_bidx).toBeNull();
  });

  it("pin 17: a stale version is refused as version_conflict, and nothing changes", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    expect(
      await edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { familyName: "Quillonhall" },
      }),
    ).toEqual({ version: 2 });

    await expect(
      edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { familyName: "Quillonstale" },
      }),
    ).rejects.toMatchObject({ code: "version_conflict" });
    expect(
      await inScope(scope, (tx) =>
        openMinorField(tx, kms, KEY_ARN, { personId: family.childOneId, field: "name" }),
      ),
    ).toEqual({ given: CHILD_ONE.givenName, family: "Quillonhall" });

    // Every accepted save writes one people.minor.updated row, with the child's id only.
    const rows = await auditRows(scope, "people.minor.updated");
    expect(rows).toEqual([{ purpose: "people.minor.updated", ids: [family.childOneId] }]);
  });

  it("pin 18: clear removes a value; a name cannot be cleared", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    expect(
      await edit(scope, {
        personId: family.childOneId,
        version: 1,
        clear: ["email"],
      }),
    ).toEqual({ version: 2 });
    expect(await openValue(scope, family.childOneId, "email")).toBeNull();
    expect((await rowOf(scope, family.childOneId)).email_bidx).toBeNull();
    expect(await openValue(scope, family.childOneId, "phone")).toBe("61400555301");

    await expect(
      edit(scope, { personId: family.childOneId, version: 2, clear: ["givenName"] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      edit(scope, { personId: family.childOneId, version: 2, clear: ["dateOfBirth"] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await rowOf(scope, family.childOneId)).version).toBe(2);
    expect(
      await inScope(scope, (tx) =>
        openMinorField(tx, kms, KEY_ARN, { personId: family.childOneId, field: "name" }),
      ),
    ).toEqual({ given: CHILD_ONE.givenName, family: CHILD_ONE.familyName });
  });

  it("pin 56: a field left blank keeps its value: only familyName is sent, then every field is opened", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    // Set gender and address first, so a blank field that is wrongly written as NULL shows.
    await edit(scope, {
      personId: family.childOneId,
      version: 1,
      fields: { gender: "female", address: "12 Zephyr Lane" },
    });

    await edit(scope, {
      personId: family.childOneId,
      version: 2,
      fields: { familyName: "Quillonsmith" },
    });

    const opened = await inScope(scope, async (tx) => ({
      name: await openMinorField(tx, kms, KEY_ARN, { personId: family.childOneId, field: "name" }),
      dateOfBirth: await openMinorField(tx, kms, KEY_ARN, {
        personId: family.childOneId,
        field: "dateOfBirth",
      }),
      email: await openMinorField(tx, kms, KEY_ARN, {
        personId: family.childOneId,
        field: "email",
      }),
      phone: await openMinorField(tx, kms, KEY_ARN, {
        personId: family.childOneId,
        field: "phone",
      }),
      gender: await openMinorField(tx, kms, KEY_ARN, {
        personId: family.childOneId,
        field: "gender",
      }),
      address: await openMinorField(tx, kms, KEY_ARN, {
        personId: family.childOneId,
        field: "address",
      }),
    }));
    expect(opened).toEqual({
      name: { given: CHILD_ONE.givenName, family: "Quillonsmith" },
      dateOfBirth: CHILD_ONE.dateOfBirth,
      email: CHILD_ONE.email,
      phone: "61400555301",
      gender: "female",
      address: "12 Zephyr Lane",
    });
    expect((await rowOf(scope, family.childOneId)).version).toBe(3);
  });

  it("refuses an empty edit and a field that is also cleared, with invalid_input", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);

    await expect(edit(scope, { personId: family.childOneId, version: 1 })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      edit(scope, {
        personId: family.childOneId,
        version: 1,
        fields: { email: "zephyrine.other@zephyr.example.test" },
        clear: ["email"],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await rowOf(scope, family.childOneId)).version).toBe(1);
  });
});
