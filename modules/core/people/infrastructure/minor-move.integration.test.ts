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
  createLifeEvent,
  createPerson,
  hidePerson,
  moveMinor,
  updateMinor,
} from "../public/index.js";
import { linkGuardian } from "./guardian.js";
import { derivePersonFieldKeys, type PersonFieldKeys } from "./person-keys.js";
import { indexOf, openField, seal } from "./person.js";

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
  `key/mrk-${"cd".repeat(16)}`,
].join(":");
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const NOW = new Date("2026-10-15T00:00:00+11:00");

const SEALED = [
  "given_name_restricted",
  "family_name_restricted",
  "date_of_birth",
  "email",
  "phone",
  "gender",
  "address",
] as const;
type Sealed = (typeof SEALED)[number];

const SEALED_LABEL: Record<Sealed, string> = {
  given_name_restricted: "people.given_name",
  family_name_restricted: "people.family_name",
  date_of_birth: "people.date_of_birth",
  email: "people.email",
  phone: "people.phone",
  gender: "people.person_gender",
  address: "people.person_address",
};
const EVENT_LABELS = {
  event_type: "people.life_event_type",
  event_date: "people.life_event_date",
  place: "people.life_event_place",
  notes: "people.life_event_notes",
} as const;

// Seeded values are unusual on purpose: a substring hit is never a coincidence.
const CHILD = {
  givenName: "Zephyrine",
  familyName: "Quillonwick",
  email: "zephyrine.quillonwick@zephyr.example.test",
  phone: "+61400555301",
  dateOfBirth: "2018-05-05",
  gender: "female" as const,
  address: "4 Lantern Row, Testington",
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

async function newOrganisation(): Promise<string> {
  const orgId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`move-org-${orgId}`}, 'au', 'implicit')
    `;
  });
  return orgId;
}

async function newCommunity(orgId: string): Promise<Scope> {
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`move-comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

async function newScope(): Promise<Scope> {
  return newCommunity(await newOrganisation());
}

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

type Failure = { code: string | undefined; message: string };

// Runs a move and returns its outcome, so that a test can assert on the refusal's own code or
// message (a trigger's message is the postgres error text).
async function attemptMove(
  scope: Scope,
  input: {
    personId: string;
    version: number;
    targetHouseholdId: string;
    guardianId: string;
  },
): Promise<{
  result: { version: number; householdId: string; guardianLinkId: string } | null;
  error: Failure | null;
}> {
  try {
    const result = await inScope(scope, (tx) =>
      moveMinor(tx, kms, KEY_ARN, { now: NOW, actorUserId: null, ...input }),
    );
    return { result, error: null };
  } catch (caught) {
    const err = caught as { code?: unknown; message?: unknown };
    return {
      result: null,
      error: {
        code: typeof err.code === "string" ? err.code : undefined,
        message: typeof err.message === "string" ? err.message : String(caught),
      },
    };
  }
}

type Family = {
  h1: string; // the child's family
  h2: string; // the target family
  guardian1: string; // an adult of h1
  guardian2: string; // an adult of h2
  hidden2: string; // an adult of h2 who is hidden
  child: string; // the child who moves, with one link (to guardian1)
  childVersion: number; // the child's version after the seed's edit
  eventId: string;
  otherChild: string; // a child of h2 with one link (to guardian2)
};

async function seedFamily(scope: Scope): Promise<Family> {
  return inScope(scope, async (tx) => {
    const h1 = (
      await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: "Marchetti", actorUserId: null })
    ).householdId;
    const h2 = (
      await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: "Okonkwo", actorUserId: null })
    ).householdId;
    const guardian1 = (
      await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h1,
        dateOfBirth: "1984-02-02",
        givenName: "Aurelia",
        familyName: "Marchetti",
        email: "aurelia.marchetti@parish.example.test",
        phone: "+61400555300",
        actorUserId: null,
      })
    ).personId;
    const guardian2 = (
      await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h2,
        dateOfBirth: "1980-01-01",
        givenName: "Benedek",
        familyName: "Okonkwo",
        email: "benedek.okonkwo@parish.example.test",
        phone: "+61400555302",
        actorUserId: null,
      })
    ).personId;
    const hidden2 = (
      await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: true,
        householdId: h2,
        dateOfBirth: "1981-03-03",
        givenName: "Calliope",
        familyName: "Okonkwo",
        email: null,
        phone: null,
        actorUserId: null,
      })
    ).personId;
    await hideOf(tx, hidden2);
    const { gender, address, ...childBase } = CHILD;
    const child = (
      await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: h1,
        ...childBase,
        actorUserId: null,
      })
    ).personId;
    // Gender and address are set by an edit: a minor cannot be created with them (person.ts).
    const edited = await updateMinor(tx, kms, KEY_ARN, {
      now: NOW,
      personId: child,
      version: 1,
      fields: { gender, address },
      clear: [],
      actorUserId: null,
    });
    await linkGuardian(tx, {
      now: NOW,
      householdId: h1,
      guardianPersonId: guardian1,
      childPersonId: child,
      consent: true,
      pickup: false,
      view: true,
      manage: false,
      actorUserId: null,
    });
    const event = await createLifeEvent(tx, kms, KEY_ARN, {
      title: "Parish record",
      personId: child,
      type: "baptism",
      date: "2020-01-01",
      place: "St Testington",
      notes: "Synthetic note",
      actorUserId: null,
      now: NOW,
    });
    const otherChild = (
      await createPerson(tx, kms, KEY_ARN, {
        now: new Date(NOW.getTime() + 3_600_000),
        declaredAdult: false,
        householdId: h2,
        givenName: "Quillon",
        familyName: "Zephyrwick",
        dateOfBirth: "2019-06-07",
        email: null,
        phone: null,
        actorUserId: null,
      })
    ).personId;
    await linkGuardian(tx, {
      now: NOW,
      householdId: h2,
      guardianPersonId: guardian2,
      childPersonId: otherChild,
      consent: true,
      pickup: false,
      view: true,
      manage: false,
      actorUserId: null,
    });
    return {
      h1,
      h2,
      guardian1,
      guardian2,
      hidden2,
      child,
      eventId: event.eventId,
      otherChild,
      childVersion: edited.version,
    };
  });
}

async function hideOf(tx: AppTransaction, personId: string): Promise<void> {
  await hidePerson(tx, { personId, actorUserId: newId() });
}

type SealedRow = Record<Sealed, Uint8Array | null> & {
  household_id: string;
  version: number;
  email_bidx: Uint8Array | null;
  phone_bidx: Uint8Array | null;
};

async function rowOf(scope: Scope, personId: string): Promise<SealedRow> {
  const rows = await directSql<SealedRow[]>`
    select
      household_id::text as household_id,
      version,
      given_name_restricted,
      family_name_restricted,
      date_of_birth,
      email,
      phone,
      gender,
      address,
      email_bidx,
      phone_bidx
    from app.persons
    where id = ${personId}::uuid and org_id = ${scope.orgId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    throw new Error("test row is missing");
  }
  return row;
}

async function keysOf(tx: AppTransaction, householdId: string): Promise<PersonFieldKeys> {
  return derivePersonFieldKeys(tx, kms, KEY_ARN, { isMinor: true, householdId });
}

// Opens one sealed column of a child with a household's key. A wrong key fails to decrypt.
function openUnder(
  scope: Scope,
  householdId: string,
  personId: string,
  column: Sealed,
  bytes: Uint8Array | null,
): Promise<string | null> {
  return inScope(scope, async (tx) => {
    const keys = await keysOf(tx, householdId);
    return openField(bytes, keys.enc, personId, scope.communityId, SEALED_LABEL[column]);
  });
}

async function openAllUnder(
  scope: Scope,
  householdId: string,
  personId: string,
): Promise<Record<Sealed, string | null>> {
  const row = await rowOf(scope, personId);
  const entries = await Promise.all(
    SEALED.map(
      async (column) =>
        [column, await openUnder(scope, householdId, personId, column, row[column])] as const,
    ),
  );
  return Object.fromEntries(entries) as Record<Sealed, string | null>;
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

describe("moveMinor moves one child to another family", () => {
  it("pin 20: after a move, every field opens with the new family's key and not with the old one", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const before = await openAllUnder(scope, family.h1, family.child);

    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    // A weakened tree refuses the move with the trigger's message: that is the failure to report.
    expect({ refused: outcome.error?.message ?? null }).toEqual({ refused: null });

    const after = await openAllUnder(scope, family.h2, family.child);
    expect(after).toEqual(before);
    for (const column of SEALED) {
      const bytes = (await rowOf(scope, family.child))[column];
      if (bytes === null) {
        continue;
      }
      await expect(
        openUnder(scope, family.h1, family.child, column, bytes),
        column,
      ).rejects.toThrow();
    }
  });

  it("pin T1: a child known by year has its year and relationship re-sealed under the new key", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    // The year and the relationship, sealed under the child's own family, in place of the date.
    await inScope(scope, async (tx) => {
      const keys = await keysOf(tx, family.h1);
      const year = await seal(
        keys.enc,
        keys.keyId,
        family.child,
        scope.communityId,
        "people.birth_year",
        "2015",
      );
      const relationship = await seal(
        keys.enc,
        keys.keyId,
        family.child,
        scope.communityId,
        "people.relationship",
        "Son",
      );
      await tx`
        update app.persons
        set date_of_birth = null, birthday_md = null, age_basis = 'birth_year',
            birth_year = ${year}, relationship = ${relationship}, version = version + 1
        where id = ${family.child}::uuid
      `;
    });
    const version = family.childVersion + 1;

    const outcome = await attemptMove(scope, {
      personId: family.child,
      version,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect({ refused: outcome.error?.message ?? null }).toEqual({ refused: null });

    const rows = await directSql<
      { birth_year: Uint8Array; relationship: Uint8Array; age_basis: string }[]
    >`
      select birth_year, relationship, age_basis from app.persons
      where id = ${family.child}::uuid and org_id = ${scope.orgId}::uuid
    `;
    const row = rows[0];
    expect(row?.age_basis).toBe("birth_year");
    const opened = await inScope(scope, async (tx) => {
      const next = await keysOf(tx, family.h2);
      const previous = await keysOf(tx, family.h1);
      const open = (keys: PersonFieldKeys, bytes: Uint8Array, label: string) =>
        openField(bytes, keys.enc, family.child, scope.communityId, label);
      const year = await open(next, row?.birth_year ?? new Uint8Array(), "people.birth_year");
      const relationship = await open(
        next,
        row?.relationship ?? new Uint8Array(),
        "people.relationship",
      );
      const oldYear = await open(
        previous,
        row?.birth_year ?? new Uint8Array(),
        "people.birth_year",
      ).catch(() => "refused");
      const oldRelationship = await open(
        previous,
        row?.relationship ?? new Uint8Array(),
        "people.relationship",
      ).catch(() => "refused");
      return { year, relationship, oldYear, oldRelationship };
    });
    expect(opened).toEqual({
      year: "2015",
      relationship: "Son",
      oldYear: "refused",
      oldRelationship: "refused",
    });
  });

  it("pin 21: the email index under the new key finds the child, and the old key's index does not", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect(outcome.error?.message ?? null).toBeNull();

    const found = await inScope(scope, async (tx) => {
      const newKeys = await keysOf(tx, family.h2);
      const oldKeys = await keysOf(tx, family.h1);
      const newIndex = await indexOf(newKeys.bidx, "people.email", CHILD.email);
      const oldIndex = await indexOf(oldKeys.bidx, "people.email", CHILD.email);
      const byNew = await tx<{ id: string }[]>`
        select id::text as id from app.persons where email_bidx = ${newIndex} and is_minor = true
      `;
      const byOld = await tx<{ id: string }[]>`
        select id::text as id from app.persons where email_bidx = ${oldIndex} and is_minor = true
      `;
      return { byNew: byNew.map((r) => r.id), byOld: byOld.map((r) => r.id) };
    });
    expect(found.byNew).toEqual([family.child]);
    expect(found.byOld).toEqual([]);
  });

  it("pin 22: life events are re-sealed under the new key and their version is raised", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const eventBefore = await directSql<
      {
        version: number;
        event_type: Uint8Array;
        event_date: Uint8Array;
        place: Uint8Array | null;
        notes: Uint8Array | null;
      }[]
    >`select version, event_type, event_date, place, notes from app.life_events where id = ${family.eventId}::uuid`;
    const plainBefore = await inScope(scope, async (tx) => {
      const keys = await keysOf(tx, family.h1);
      const row = eventBefore[0];
      if (row === undefined) {
        throw new Error("test event is missing");
      }
      return {
        type: await openField(
          row.event_type,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.event_type,
        ),
        date: await openField(
          row.event_date,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.event_date,
        ),
        place: await openField(
          row.place,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.place,
        ),
        notes: await openField(
          row.notes,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.notes,
        ),
      };
    });

    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect(outcome.error?.message ?? null).toBeNull();

    const eventAfter = await directSql<
      {
        version: number;
        event_type: Uint8Array;
        event_date: Uint8Array;
        place: Uint8Array | null;
        notes: Uint8Array | null;
      }[]
    >`select version, event_type, event_date, place, notes from app.life_events where id = ${family.eventId}::uuid`;
    const row = eventAfter[0];
    expect(row?.version).toBe(2);
    const plainAfter = await inScope(scope, async (tx) => {
      const keys = await keysOf(tx, family.h2);
      if (row === undefined) {
        throw new Error("test event is missing");
      }
      return {
        type: await openField(
          row.event_type,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.event_type,
        ),
        date: await openField(
          row.event_date,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.event_date,
        ),
        place: await openField(
          row.place,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.place,
        ),
        notes: await openField(
          row.notes,
          keys.enc,
          family.eventId,
          scope.communityId,
          EVENT_LABELS.notes,
        ),
      };
    });
    expect(plainAfter).toEqual(plainBefore);
  });

  it("a move re-seals the title of every event of the child, a hidden one included", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const hidden = await inScope(scope, (tx) =>
      createLifeEvent(tx, kms, KEY_ARN, {
        title: "Lantern Row blessing",
        personId: family.child,
        type: "other",
        date: "2021-02-02",
        actorUserId: null,
        now: NOW,
      }),
    );
    // Delete arrives later, so the event is hidden as the migrator with the triggers off.
    await withAppTransaction(directSql, scope, async (tx) => {
      await tx.unsafe("ALTER TABLE app.life_events DISABLE TRIGGER USER");
      await tx`
        update app.life_events
        set deleted_at = now() - interval '1 hour', deleted_by = ${newId()}::uuid
        where id = ${hidden.eventId}::uuid
      `;
      await tx.unsafe("ALTER TABLE app.life_events ENABLE TRIGGER USER");
    });

    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect({ refused: outcome.error?.message ?? null }).toEqual({ refused: null });

    const openTitle = async (eventId: string, householdId: string) => {
      const [row] = await directSql<{ title: Uint8Array }[]>`
        select title from app.life_events where id = ${eventId}::uuid
      `;
      return inScope(scope, async (tx) => {
        const keys = await keysOf(tx, householdId);
        return openField(
          row?.title ?? null,
          keys.enc,
          eventId,
          scope.communityId,
          "people.life_event_title",
        );
      });
    };
    for (const [eventId, title] of [
      [family.eventId, "Parish record"],
      [hidden.eventId, "Lantern Row blessing"],
    ] as const) {
      expect(await openTitle(eventId, family.h2)).toBe(title);
      await expect(openTitle(eventId, family.h1)).rejects.toThrow();
    }
  });

  it("pin 23: a failure in the guardian insert rolls everything back, still under the old key", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const rowBefore = await rowOf(scope, family.child);
    const openBefore = await openAllUnder(scope, family.h1, family.child);
    const linksBefore = await directSql<{ id: string }[]>`
      select id::text as id from app.guardian_links where child_person_id = ${family.child}::uuid order by id
    `;
    await directSql`
      create or replace function public.family_records_children_test_fail_link()
      returns trigger language plpgsql as $$
      begin
        raise exception 'injected failure';
      end
      $$
    `;
    let outcome: Awaited<ReturnType<typeof attemptMove>>;
    try {
      await directSql`
        create trigger family_records_children_test_fail_link_trigger
        before insert on app.guardian_links
        for each row execute function public.family_records_children_test_fail_link()
      `;
      outcome = await attemptMove(scope, {
        personId: family.child,
        version: family.childVersion,
        targetHouseholdId: family.h2,
        guardianId: family.guardian2,
      });
    } finally {
      await directSql`drop trigger if exists family_records_children_test_fail_link_trigger on app.guardian_links`;
      await directSql`drop function if exists public.family_records_children_test_fail_link()`;
    }
    expect(outcome.error?.message ?? "").toContain("injected failure");

    const rowAfter = await rowOf(scope, family.child);
    expect(rowAfter.household_id).toBe(family.h1);
    expect(rowAfter.version).toBe(rowBefore.version);
    // Still open with the old key, and not with the new one.
    expect(await openAllUnder(scope, family.h1, family.child)).toEqual(openBefore);
    const stillOld = await rowOf(scope, family.child);
    await expect(
      openUnder(scope, family.h2, family.child, "email", stillOld.email),
    ).rejects.toThrow();
    const eventAfter = await directSql<{ version: number }[]>`
      select version from app.life_events where id = ${family.eventId}::uuid
    `;
    expect(eventAfter[0]?.version).toBe(1);
    const linksAfter = await directSql<{ id: string }[]>`
      select id::text as id from app.guardian_links where child_person_id = ${family.child}::uuid order by id
    `;
    expect(linksAfter).toEqual(linksBefore);
  });

  it("pin 24: crossing moves wait on the household lock, with no cycle, and neither deadlocks", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    // A holder keeps h2 locked. Move B (h2 -> h1) starts first, then move A (h1 -> h2).
    let holderPid = 0;
    let holderLocked = (): void => undefined;
    const locked = new Promise<void>((resolve) => {
      holderLocked = resolve;
    });
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = inScope(scope, async (tx) => {
      await tx`select id from app.households where id = ${family.h2}::uuid for no key update`;
      const [pidRow] = await tx<{ pid: number }[]>`select pg_backend_pid()::int as pid`;
      holderPid = pidRow?.pid ?? 0;
      holderLocked();
      await released;
    });
    await locked;

    const moveB = attemptMove(scope, {
      personId: family.otherChild,
      version: 1,
      targetHouseholdId: family.h1,
      guardianId: family.guardian1,
    });
    await waitForHouseholdWaiters(1);
    const moveA = attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    await waitForHouseholdWaiters(2);

    // Both moves are waiting, and the wait graph has no cycle: every waiter reaches the holder.
    const graph = await directSql<{ pid: number; blockers: number[] }[]>`
      select pid, pg_blocking_pids(pid) as blockers
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and query like '%for no key update%'
    `;
    const edges = new Map(graph.map((row) => [row.pid, row.blockers]));
    expect(edges.size).toBe(2);
    for (const start of edges.keys()) {
      const seen = new Set<number>();
      const stack = [...(edges.get(start) ?? [])];
      let reachesHolder = false;
      while (stack.length > 0) {
        const next = stack.pop() as number;
        if (next === start) {
          throw new Error("the wait graph has a cycle");
        }
        if (next === holderPid) {
          reachesHolder = true;
        }
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(...(edges.get(next) ?? []));
        }
      }
      expect(reachesHolder).toBe(true);
    }

    release();
    await holding;
    const [outcomeA, outcomeB] = await Promise.all([moveA, moveB]);
    for (const outcome of [outcomeA, outcomeB]) {
      expect(outcome.error?.code).not.toBe("40P01");
      expect(outcome.error?.message ?? "").not.toMatch(/deadlock/i);
    }
  });

  it("pin 25: a guardian who is not a live adult of the target is refused as invalid_guardian", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const otherCommunity = await newCommunity(scope.orgId);
    const otherOrgScope = await newScope();
    const outsiders = await Promise.all([
      inScope(otherCommunity, async (tx) => {
        const household = (
          await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Elsewhere",
            actorUserId: null,
          })
        ).householdId;
        return (
          await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: household,
            dateOfBirth: "1979-07-07",
            givenName: "Ottoline",
            familyName: "Elsewhere",
            email: null,
            phone: null,
            actorUserId: null,
          })
        ).personId;
      }),
      inScope(otherOrgScope, async (tx) => {
        const household = (
          await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: "Abroad", actorUserId: null })
        ).householdId;
        return (
          await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: household,
            dateOfBirth: "1977-05-05",
            givenName: "Florian",
            familyName: "Abroad",
            email: null,
            phone: null,
            actorUserId: null,
          })
        ).personId;
      }),
    ]);
    const [otherCommunityAdult, otherOrgAdult] = outsiders;

    const cases: { name: string; guardianId: string }[] = [
      { name: "an adult of the old family", guardianId: family.guardian1 },
      { name: "a child of the target family", guardianId: family.otherChild },
      { name: "a hidden adult of the target family", guardianId: family.hidden2 },
      { name: "an adult of another community", guardianId: otherCommunityAdult ?? "" },
      { name: "an adult of another organisation", guardianId: otherOrgAdult ?? "" },
    ];
    for (const { name, guardianId } of cases) {
      const outcome = await attemptMove(scope, {
        personId: family.child,
        version: family.childVersion,
        targetHouseholdId: family.h2,
        guardianId,
      });
      expect(outcome.error?.code, name).toBe("invalid_guardian");
    }
  });

  it("pin 26: a sole old guardian does not block the move; afterwards only the new link exists", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect(outcome.error?.message ?? null).toBeNull();
    const links = await directSql<{ guardian_person_id: string; household_id: string }[]>`
      select guardian_person_id::text as guardian_person_id, household_id::text as household_id
      from app.guardian_links
      where child_person_id = ${family.child}::uuid
    `;
    expect(links).toEqual([{ guardian_person_id: family.guardian2, household_id: family.h2 }]);
  });

  it("pin 27: a target label that holds the child's given name is refused", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const named = await inScope(scope, async (tx) => {
      const household = (
        await createHousehold(tx, kms, KEY_ARN, {
          now: NOW,
          label: "Zephyrine Household",
          actorUserId: null,
        })
      ).householdId;
      const adult = (
        await createPerson(tx, kms, KEY_ARN, {
          now: NOW,
          declaredAdult: true,
          householdId: household,
          dateOfBirth: "1975-04-04",
          givenName: "Hadrian",
          familyName: "Household",
          email: null,
          phone: null,
          actorUserId: null,
        })
      ).personId;
      return { household, adult };
    });
    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: named.household,
      guardianId: named.adult,
    });
    expect(outcome.error?.code).toBe("label_contains_child_name");
  });

  it("pin 28: a target in another community or another organisation is not found", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const otherCommunity = await newCommunity(scope.orgId);
    const otherOrgScope = await newScope();
    const [inOtherCommunity, inOtherOrganisation] = await Promise.all([
      inScope(
        otherCommunity,
        async (tx) =>
          (
            await createHousehold(tx, kms, KEY_ARN, {
              now: NOW,
              label: "Neighbours",
              actorUserId: null,
            })
          ).householdId,
      ),
      inScope(
        otherOrgScope,
        async (tx) =>
          (
            await createHousehold(tx, kms, KEY_ARN, {
              now: NOW,
              label: "Strangers",
              actorUserId: null,
            })
          ).householdId,
      ),
    ]);
    for (const targetHouseholdId of [inOtherCommunity, inOtherOrganisation]) {
      const outcome = await attemptMove(scope, {
        personId: family.child,
        version: family.childVersion,
        targetHouseholdId,
        guardianId: family.guardian2,
      });
      expect(outcome.error?.code).toBe("not_found");
    }
    // The child is still where it was.
    expect((await rowOf(scope, family.child)).household_id).toBe(family.h1);
  });

  it("pin C1-M1: a move from a stale version is refused, and the child and its links stay where they were", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    // seedFamily's edit took the child to version 2, so version 1 is stale.
    expect(family.childVersion).toBe(2);
    const rowBefore = await rowOf(scope, family.child);
    const linksOf = () =>
      directSql<{ id: string; household_id: string; guardian_person_id: string }[]>`
        select id::text as id, household_id::text as household_id,
          guardian_person_id::text as guardian_person_id
        from app.guardian_links where child_person_id = ${family.child}::uuid order by id
      `;
    const linksBefore = await linksOf();

    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: 1,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });

    expect(outcome.error?.code).toBe("version_conflict");
    expect(outcome.result).toBeNull();
    const rowAfter = await rowOf(scope, family.child);
    expect(rowAfter.household_id).toBe(family.h1);
    expect(rowAfter.version).toBe(rowBefore.version);
    expect(await linksOf()).toEqual(linksBefore);
    expect(linksBefore.map((link) => link.household_id)).toEqual([family.h1]);
    expect(await auditRows(scope, "people.minor.moved")).toEqual([]);
  });

  it("pin C1-L3c: a move in one community answers not_found for a child of another community of the same organisation, even on a connection bypassing RLS", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const elsewhere = await newCommunity(scope.orgId);
    const elsewhereChild = await inScope(elsewhere, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: "Elsewhere",
        actorUserId: null,
      });
      const child = await createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: false,
        householdId: household.householdId,
        givenName: "Quillon",
        familyName: "Zephyrwick",
        dateOfBirth: "2019-06-07",
        email: null,
        phone: null,
        actorUserId: null,
      });
      return child.personId;
    });

    await expect(
      withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(directSql, scope, (tx) =>
          moveMinor(tx, kms, KEY_ARN, {
            now: NOW,
            actorUserId: null,
            personId: elsewhereChild,
            version: 1,
            targetHouseholdId: family.h2,
            guardianId: family.guardian2,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a move to the same family as same_household", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h1,
      guardianId: family.guardian1,
    });
    expect(outcome.error?.code).toBe("same_household");
  });

  it("audits the move with the child, both families and the new link only", async () => {
    const scope = await newScope();
    const family = await seedFamily(scope);
    const outcome = await attemptMove(scope, {
      personId: family.child,
      version: family.childVersion,
      targetHouseholdId: family.h2,
      guardianId: family.guardian2,
    });
    expect(outcome.result).not.toBeNull();
    const rows = await auditRows(scope, "people.minor.moved");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ids).toEqual([
      family.child,
      family.h1,
      family.h2,
      outcome.result?.guardianLinkId,
    ]);
    expect(outcome.result?.version).toBe(family.childVersion + 1);
  });
});

// Counts the household-lock waits of the moves (the holder is not one of them).
async function waitForHouseholdWaiters(count: number): Promise<void> {
  // No timer: each check is one query, and the loop stops when the waiters are seen or after the
  // bound. The bound fails the test instead of hanging it.
  for (let tries = 0; tries < 5000; tries += 1) {
    const rows = await directSql<{ waiting: number }[]>`
      select count(*)::int as waiting
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and query like '%for no key update%'
    `;
    if ((rows[0]?.waiting ?? 0) >= count) {
      return;
    }
  }
  throw new Error(`fewer than ${count} household waiters were seen`);
}
