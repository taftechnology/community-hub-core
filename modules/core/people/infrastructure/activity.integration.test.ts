import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  createLifeEvent,
  createPerson,
  linkGuardian,
  listPersonActivity,
  moveAdult,
  PeopleError,
  recordPersonActivity,
  setPersonStatus,
  type PersonActivityKind,
  unlinkGuardian,
  updateLifeEvent,
  updatePerson,
} from "../public/index.js";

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
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";

// Fixture dates follow the real clock: minors are about 8 years old, adults about 40.
const NOW = new Date();

function yearsAgo(years: number): string {
  const date = new Date(NOW.getTime());
  date.setUTCFullYear(date.getUTCFullYear() - years);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
}

const ADULT_DOB = yearsAgo(40);
const MINOR_DOB = yearsAgo(8);

// Unusual values: a substring hit in a stored `detail` is never a coincidence.
const PHONE_VALUE = "+61400777123";
const ADDRESS_VALUE = "14 Quillonwick Terrace, Zephyrtown";

const NEW_KINDS_WITH_DETAIL: { kind: string; detail: (id: string) => unknown }[] = [
  { kind: "updated", detail: () => ({ fields: ["phone"] }) },
  { kind: "group_added", detail: (id) => ({ groupId: id }) },
  { kind: "group_removed", detail: (id) => ({ groupId: id }) },
  { kind: "group_role_changed", detail: (id) => ({ groupId: id, role: "leader" }) },
  { kind: "household_joined", detail: (id) => ({ householdId: id }) },
  { kind: "household_left", detail: (id) => ({ householdId: id }) },
  { kind: "life_event_added", detail: (id) => ({ lifeEventId: id }) },
  { kind: "life_event_updated", detail: (id) => ({ lifeEventId: id }) },
  { kind: "life_event_deleted", detail: (id) => ({ lifeEventId: id }) },
  { kind: "life_event_restored", detail: (id) => ({ lifeEventId: id }) },
  { kind: "status_changed", detail: () => ({ status: "inactive" }) },
];

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let directSql: ReturnType<typeof createPlaintextDirectSql>;
const kms = createLocalKmsPort();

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
      values (${orgId}, ${`activity-org-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`activity-comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
}

async function adultIn(
  tx: AppTransaction,
  householdId: string | null,
  actorUserId: string | null,
  givenName = "Aurelia",
): Promise<string> {
  const created = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: true,
    householdId,
    dateOfBirth: ADULT_DOB,
    givenName,
    familyName: "Marchetti",
    email: null,
    phone: null,
    actorUserId,
  });
  return created.personId;
}

async function minorIn(
  tx: AppTransaction,
  householdId: string,
  actorUserId: string | null,
): Promise<string> {
  const created = await createPerson(tx, kms, KEY_ARN, {
    now: NOW,
    declaredAdult: false,
    householdId,
    dateOfBirth: MINOR_DOB,
    givenName: "Zephyrine",
    familyName: "Marchetti",
    email: null,
    phone: null,
    actorUserId,
  });
  return created.personId;
}

type Row = { kind: string; detail: unknown };

async function rowsOf(tx: AppTransaction, personId: string, kind?: string): Promise<Row[]> {
  if (kind === undefined) {
    return tx<Row[]>`
      select kind, detail from app.person_activity
      where person_id = ${personId}::uuid
      order by occurred_at, id
    `;
  }
  return tx<Row[]>`
    select kind, detail from app.person_activity
    where person_id = ${personId}::uuid and kind = ${kind}
    order by occurred_at, id
  `;
}

async function refusal(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return error instanceof PeopleError ? error.code : "other";
  }
  return undefined;
}

describe("recordPersonActivity", () => {
  it("pin 6: only the per-kind detail keys of the spec are accepted, anything else is refused", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await adultIn(tx, null, null);
      const thing = newId();

      for (const { kind, detail } of NEW_KINDS_WITH_DETAIL) {
        const written = await recordPersonActivity(tx, {
          personId: adult,
          kind: kind as never,
          actorUserId: null,
          now: NOW,
          detail: detail(thing) as never,
        });
        expect(written, kind).toBe(true);
      }
      const stored = await rowsOf(tx, adult);
      expect(stored.map((row) => row.kind).sort()).toEqual(
        ["created", ...NEW_KINDS_WITH_DETAIL.map((entry) => entry.kind)].sort(),
      );
      expect(stored.find((row) => row.kind === "updated")?.detail).toEqual({ fields: ["phone"] });
      expect(stored.find((row) => row.kind === "group_role_changed")?.detail).toEqual({
        groupId: thing,
        role: "leader",
      });

      const before = (await rowsOf(tx, adult)).length;
      const refused: { kind: string; detail: unknown }[] = [
        // A value, a name or free text is never a key.
        { kind: "updated", detail: { fields: ["phone"], value: PHONE_VALUE } },
        { kind: "updated", detail: { fields: ["phone"], name: "Aurelia" } },
        { kind: "updated", detail: { fields: ["phone"], note: "free text" } },
        { kind: "updated", detail: { fields: ["notes"] } },
        { kind: "updated", detail: { fields: [PHONE_VALUE] } },
        { kind: "updated", detail: { fields: [] } },
        { kind: "updated", detail: { fields: ["phone", "phone"] } },
        { kind: "updated", detail: { fields: "phone" } },
        { kind: "updated", detail: null },
        { kind: "updated", detail: {} },
        { kind: "group_added", detail: { groupId: thing, name: "Choir" } },
        { kind: "group_added", detail: { groupId: "not-a-uuid" } },
        { kind: "group_added", detail: { groupId: thing, role: "leader" } },
        { kind: "group_added", detail: null },
        { kind: "group_role_changed", detail: { groupId: thing } },
        { kind: "group_role_changed", detail: { groupId: thing, role: "boss" } },
        { kind: "household_joined", detail: { householdId: thing, label: "Marchetti" } },
        { kind: "household_left", detail: { householdId: "x" } },
        { kind: "life_event_added", detail: { lifeEventId: thing, type: "baptism" } },
        { kind: "life_event_updated", detail: { lifeEventId: 42 } },
        { kind: "status_changed", detail: { status: "deleted" } },
        { kind: "status_changed", detail: { status: "active", reason: "moved" } },
        { kind: "created", detail: { anything: 1 } },
        { kind: "tagged", detail: { fields: ["phone"] } },
        { kind: "not_a_kind", detail: null },
      ];
      for (const entry of refused) {
        const code = await refusal(() =>
          recordPersonActivity(tx, {
            personId: adult,
            kind: entry.kind as never,
            actorUserId: null,
            now: NOW,
            detail: entry.detail as never,
          }),
        );
        expect(code, JSON.stringify(entry)).toBe("invalid_input");
      }
      expect((await rowsOf(tx, adult)).length).toBe(before);
    });
  });

  it("pin 37: event_rsvp keeps only eventId, action and source, and never a title; a minor gets no line", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const child = await minorIn(tx, household.householdId, null);
      const eventId = newId();
      const base = { eventId, action: "added", source: "public" };

      const written = await recordPersonActivity(tx, {
        personId: adult,
        kind: "event_rsvp",
        actorUserId: null,
        now: NOW,
        detail: base as never,
      });
      expect(written).toBe(true);
      const removed = await recordPersonActivity(tx, {
        personId: adult,
        kind: "event_rsvp",
        actorUserId: null,
        // Later than the first line, so the order read back is real and not a tie broken by a random id.
        now: new Date(NOW.getTime() + 1000),
        detail: { eventId, action: "removed", source: "staff" },
      });
      expect(removed).toBe(true);
      const stored = await rowsOf(tx, adult, "event_rsvp");
      expect(stored.map((row) => row.detail)).toEqual([
        { eventId, action: "added", source: "public" },
        { eventId, action: "removed", source: "staff" },
      ]);

      const before = (await rowsOf(tx, adult)).length;
      const refused: unknown[] = [
        { ...base, title: "Christmas Mass" },
        { ...base, eventTitle: "Christmas Mass" },
        { eventId, action: "added" },
        { eventId, source: "public" },
        { action: "added", source: "public" },
        { ...base, action: "toggled" },
        { ...base, source: "web" },
        { ...base, eventId: "not-a-uuid" },
        { ...base, eventId: 42 },
        null,
        {},
      ];
      for (const detail of refused) {
        const code = await refusal(() =>
          recordPersonActivity(tx, {
            personId: adult,
            kind: "event_rsvp",
            actorUserId: null,
            now: NOW,
            detail: detail as never,
          }),
        );
        expect(code, JSON.stringify(detail)).toBe("invalid_input");
      }
      expect((await rowsOf(tx, adult)).length).toBe(before);

      // A row that was stored with a title reads as having no detail.
      await tx`
        insert into app.person_activity (
          id, org_id, community_id, person_id, actor_user_id, kind, occurred_at, detail
        ) values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${adult}::uuid, null, 'event_rsvp', ${NOW},
          ${JSON.stringify({ ...base, title: "Christmas Mass" })}::text::jsonb
        )
      `;
      const listed = await listPersonActivity(tx, adult);
      const details = (listed ?? [])
        .filter((entry) => entry.kind === "event_rsvp")
        .map((entry) => entry.detail);
      expect(details).toHaveLength(3);
      expect(details.filter((detail) => detail === null)).toHaveLength(1);
      expect(JSON.stringify(details)).not.toContain("Christmas Mass");

      // A minor gets no line.
      const minorWritten = await recordPersonActivity(tx, {
        personId: child,
        kind: "event_rsvp",
        actorUserId: null,
        now: NOW,
        detail: base as never,
      });
      expect(minorWritten).toBe(false);
      expect(await rowsOf(tx, child, "event_rsvp")).toEqual([]);
    });
  });

  it("pin 37b: event_rsvp accepts the changed action and the member and app guest sources", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const eventId = newId();
      const lines = [
        { eventId, action: "added", source: "member" },
        { eventId, action: "changed", source: "member" },
        { eventId, action: "removed", source: "member" },
        { eventId, action: "added", source: "app_guest" },
      ] as const;
      for (const [index, detail] of lines.entries()) {
        const written = await recordPersonActivity(tx, {
          personId: adult,
          kind: "event_rsvp",
          actorUserId: null,
          now: new Date(NOW.getTime() + index * 1000),
          detail,
        });
        expect(written).toBe(true);
      }
      expect((await rowsOf(tx, adult, "event_rsvp")).map((row) => row.detail)).toEqual([...lines]);
      const refused = await refusal(() =>
        recordPersonActivity(tx, {
          personId: adult,
          kind: "event_rsvp",
          actorUserId: null,
          now: NOW,
          detail: { eventId, action: "changed", source: "app" } as never,
        }),
      );
      expect(refused).toBe("invalid_input");
    });
  });

  it("form_submission and newsletter_signed_up keep one id only, never a title; a minor gets no line", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const child = await minorIn(tx, household.householdId, null);
      const id = newId();
      const lines = [
        { kind: "form_submission", detail: { submissionId: id } },
        { kind: "newsletter_signed_up", detail: { signUpId: id } },
      ] as const;
      for (const { kind, detail } of lines) {
        expect(
          await recordPersonActivity(tx, {
            personId: adult,
            kind,
            actorUserId: null,
            now: NOW,
            detail,
          }),
        ).toBe(true);
        expect(await rowsOf(tx, adult, kind)).toEqual([{ kind, detail }]);
        expect(
          await recordPersonActivity(tx, {
            personId: child,
            kind,
            actorUserId: null,
            now: NOW,
            detail,
          }),
        ).toBe(false);
        expect(await rowsOf(tx, child, kind)).toEqual([]);
      }

      const before = (await rowsOf(tx, adult)).length;
      const refused: { kind: string; detail: unknown }[] = [
        { kind: "form_submission", detail: { submissionId: id, formTitle: "Prayer request" } },
        { kind: "form_submission", detail: { submissionId: id, title: "Prayer request" } },
        { kind: "form_submission", detail: { submissionId: id, signUpId: id } },
        { kind: "form_submission", detail: { submissionId: "not-a-uuid" } },
        { kind: "form_submission", detail: { signUpId: id } },
        { kind: "form_submission", detail: {} },
        { kind: "form_submission", detail: null },
        { kind: "newsletter_signed_up", detail: { signUpId: id, email: "a@example.test" } },
        { kind: "newsletter_signed_up", detail: { signUpId: 42 } },
        { kind: "newsletter_signed_up", detail: { submissionId: id } },
        { kind: "newsletter_signed_up", detail: {} },
        { kind: "newsletter_signed_up", detail: null },
      ];
      for (const entry of refused) {
        const code = await refusal(() =>
          recordPersonActivity(tx, {
            personId: adult,
            kind: entry.kind as never,
            actorUserId: null,
            now: NOW,
            detail: entry.detail as never,
          }),
        );
        expect(code, JSON.stringify(entry)).toBe("invalid_input");
      }
      expect((await rowsOf(tx, adult)).length).toBe(before);
    });
  });

  it("the four volunteer kinds keep one volunteer id only; a minor gets no line", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const child = await minorIn(tx, household.householdId, null);
      const id = newId();
      for (const kind of [
        "volunteer_added",
        "volunteer_approved",
        "volunteer_rejected",
        "volunteer_archived",
      ] as const) {
        const line = { kind, actorUserId: null, now: NOW, detail: { volunteerId: id } };
        expect(await recordPersonActivity(tx, { ...line, personId: adult })).toBe(true);
        expect(await rowsOf(tx, adult, kind)).toEqual([{ kind, detail: { volunteerId: id } }]);
        expect(await recordPersonActivity(tx, { ...line, personId: child })).toBe(false);
        expect(await rowsOf(tx, child, kind)).toEqual([]);
        for (const detail of [
          { volunteerId: id, role: "Reader" },
          { volunteerId: "not-a-uuid" },
          {},
          null,
        ]) {
          const code = await refusal(() =>
            recordPersonActivity(tx, { ...line, personId: adult, detail: detail as never }),
          );
          expect(code, JSON.stringify(detail)).toBe("invalid_input");
        }
      }
    });
  });

  it("the membership kinds keep the membership, the plan's name and, for a status change, the status; a minor gets no line", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const child = await minorIn(tx, household.householdId, null);
      const named = { membershipId: newId(), planName: "Family plan" };
      for (const [kind, detail] of [
        ["membership_added", named],
        ["membership_renewed", named],
        ["membership_expired", named],
        ["membership_status_changed", { ...named, status: "active" }],
        ["membership_status_changed", { ...named, status: "inactive" }],
      ] as const) {
        const line = { kind, actorUserId: null, now: NOW, detail };
        expect(await recordPersonActivity(tx, { ...line, personId: adult })).toBe(true);
        expect(await rowsOf(tx, adult, kind)).toContainEqual({ kind, detail });
        expect(await recordPersonActivity(tx, { ...line, personId: child })).toBe(false);
        expect(await rowsOf(tx, child, kind)).toEqual([]);
      }
      const refused = async (kind: PersonActivityKind, detail: unknown) => {
        const code = await refusal(() =>
          recordPersonActivity(tx, {
            kind,
            actorUserId: null,
            now: NOW,
            personId: adult,
            detail: detail as never,
          }),
        );
        expect(code, `${kind} ${JSON.stringify(detail)}`).toBe("invalid_input");
      };
      for (const kind of [
        "membership_added",
        "membership_renewed",
        "membership_expired",
      ] as const) {
        for (const detail of [
          { ...named, status: "active" },
          { ...named, amountCents: 100 },
          { membershipId: named.membershipId },
          { ...named, planName: "" },
          { ...named, planName: "x".repeat(121) },
          { ...named, membershipId: "not-a-uuid" },
          null,
        ]) {
          await refused(kind, detail);
        }
      }
      for (const detail of [named, { ...named, status: "pending" }]) {
        await refused("membership_status_changed", detail);
      }
    });
  });

  it("a statement line keeps the financial year, never an amount or an address", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const detail = { financialYear: 2027 };
      const line = { kind: "giving_statement_sent" as const, actorUserId: null, now: NOW, detail };
      expect(await recordPersonActivity(tx, { ...line, personId: adult })).toBe(true);
      expect(await rowsOf(tx, adult, "giving_statement_sent")).toContainEqual({
        kind: "giving_statement_sent",
        detail,
      });
      for (const bad of [
        { ...detail, amountCents: 1500 },
        { financialYear: "2027" },
        { financialYear: 2027.5 },
        null,
      ]) {
        const code = await refusal(() =>
          recordPersonActivity(tx, { ...line, personId: adult, detail: bad as never }),
        );
        expect(code).toBe("invalid_input");
      }
    });
  });

  it("an order line keeps the order and its number, never an amount; a minor gets no line", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const adult = await adultIn(tx, household.householdId, null);
      const child = await minorIn(tx, household.householdId, null);
      const detail = { orderId: newId(), number: 12 };
      const line = { kind: "order_placed" as const, actorUserId: null, now: NOW, detail };
      expect(await recordPersonActivity(tx, { ...line, personId: adult })).toBe(true);
      expect(await rowsOf(tx, adult, "order_placed")).toContainEqual({
        kind: "order_placed",
        detail,
      });
      expect(await recordPersonActivity(tx, { ...line, personId: child })).toBe(false);
      expect(await rowsOf(tx, child, "order_placed")).toEqual([]);
      for (const bad of [
        { ...detail, amountCents: 1500 },
        { orderId: detail.orderId },
        { ...detail, orderId: "not-a-uuid" },
        { ...detail, number: 0 },
        { ...detail, number: 1.5 },
        { ...detail, number: "12" },
        null,
      ]) {
        const code = await refusal(() =>
          recordPersonActivity(tx, { ...line, personId: adult, detail: bad as never }),
        );
        expect(code, JSON.stringify(bad)).toBe("invalid_input");
      }
    });
  });

  it("pin 7: no row of a new kind is written for a minor", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: null,
      });
      const child = await minorIn(tx, household.householdId, null);
      const thing = newId();
      const before = (await rowsOf(tx, child)).length;
      expect(before).toBe(1);

      for (const { kind, detail } of NEW_KINDS_WITH_DETAIL) {
        const written = await recordPersonActivity(tx, {
          personId: child,
          kind: kind as never,
          actorUserId: null,
          now: NOW,
          detail: detail(thing) as never,
        });
        expect(written, kind).toBe(false);
      }
      // A person that does not exist or is not visible gets no row either.
      const missing = await recordPersonActivity(tx, {
        personId: newId(),
        kind: "updated",
        actorUserId: null,
        now: NOW,
        detail: { fields: ["phone"] },
      });
      expect(missing).toBe(false);
      expect((await rowsOf(tx, child)).length).toBe(before);
    });
  });

  it("pin 7: every new writer writes one row of its kind for an adult and none for a minor", async () => {
    const scope = await newScope();
    const actor = newId();
    await inScope(scope, async (tx) => {
      const houseA = (
        await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: actor })
      ).householdId;
      const houseB = (
        await createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: actor })
      ).householdId;
      const adult = await adultIn(tx, houseA, actor);
      const child = await minorIn(tx, houseA, actor);

      // update-person: kind `updated`, field names only, in the fixed order.
      const updated = await updatePerson(tx, kms, KEY_ARN, {
        personId: adult,
        version: 1,
        changes: { address: ADDRESS_VALUE, phone: PHONE_VALUE },
        actorUserId: actor,
        now: NOW,
      });
      const updatedRows = await rowsOf(tx, adult, "updated");
      expect(updatedRows).toHaveLength(1);
      expect(updatedRows[0]?.detail).toEqual({ fields: ["phone", "address"] });
      const stored = JSON.stringify(await rowsOf(tx, adult));
      expect(stored).not.toContain(PHONE_VALUE);
      expect(stored).not.toContain(ADDRESS_VALUE);

      // A stale version writes no row, and a minor is refused as not found.
      expect(
        await refusal(() =>
          updatePerson(tx, kms, KEY_ARN, {
            personId: adult,
            version: 1,
            changes: { givenName: "Stale" },
            actorUserId: actor,
            now: NOW,
          }),
        ),
      ).toBe("conflict");
      expect(
        await refusal(() =>
          updatePerson(tx, kms, KEY_ARN, {
            personId: child,
            version: 1,
            changes: { givenName: "Child" },
            actorUserId: actor,
            now: NOW,
          }),
        ),
      ).toBe("not_found");
      expect(await rowsOf(tx, adult, "updated")).toHaveLength(1);
      expect(await rowsOf(tx, child, "updated")).toHaveLength(0);

      // person-status: kind `status_changed`, written only when the status changes.
      const status = await setPersonStatus(tx, {
        now: NOW,
        personId: adult,
        version: updated.version,
        status: "inactive",
        actorUserId: actor,
      });
      expect(await rowsOf(tx, adult, "status_changed")).toEqual([
        { kind: "status_changed", detail: { status: "inactive" } },
      ]);
      await setPersonStatus(tx, {
        now: NOW,
        personId: adult,
        version: status.version,
        status: "inactive",
        actorUserId: actor,
      });
      expect(await rowsOf(tx, adult, "status_changed")).toHaveLength(1);
      expect(
        await refusal(() =>
          setPersonStatus(tx, {
            now: NOW,
            personId: child,
            version: 1,
            status: "inactive",
            actorUserId: actor,
          }),
        ),
      ).toBe("not_found");
      expect(await rowsOf(tx, child, "status_changed")).toHaveLength(0);

      // household-members: a move out of one family and into another writes both kinds.
      const moved = await moveAdult(tx, {
        personId: adult,
        version: status.version,
        householdId: houseB,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, adult, "household_left")).toEqual([
        { kind: "household_left", detail: { householdId: houseA } },
      ]);
      expect(await rowsOf(tx, adult, "household_joined")).toEqual([
        { kind: "household_joined", detail: { householdId: houseB } },
      ]);
      const out = await moveAdult(tx, {
        personId: adult,
        version: moved.version,
        householdId: null,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, adult, "household_left")).toHaveLength(2);
      expect(await rowsOf(tx, adult, "household_joined")).toHaveLength(1);
      await moveAdult(tx, {
        personId: adult,
        version: out.version,
        householdId: houseA,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, adult, "household_joined")).toHaveLength(2);
      expect(
        await refusal(() =>
          moveAdult(tx, {
            personId: child,
            version: 1,
            householdId: houseB,
            actorUserId: actor,
            now: NOW,
          }),
        ),
      ).toBe("minor_not_movable");
      expect(await rowsOf(tx, child, "household_left")).toHaveLength(0);
      expect(await rowsOf(tx, child, "household_joined")).toHaveLength(0);

      // addAdult joins the family; addMinor writes nothing of the new kinds for the child.
      const added = await addAdult(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: houseA,
        givenName: "Benedikta",
        familyName: "Marchetti",
        email: null,
        phone: null,
        dateOfBirth: ADULT_DOB,
        actorUserId: actor,
      });
      expect(await rowsOf(tx, added.personId, "created")).toEqual([
        { kind: "created", detail: null },
      ]);
      expect(await rowsOf(tx, added.personId, "household_joined")).toEqual([
        { kind: "household_joined", detail: { householdId: houseA } },
      ]);
      expect(await rowsOf(tx, added.personId)).toHaveLength(2);
      const addedChild = await addMinor(tx, kms, KEY_ARN, {
        now: NOW,
        householdId: houseA,
        givenName: "Cassiopeia",
        familyName: "Marchetti",
        dateOfBirth: MINOR_DOB,
        guardianId: added.personId,
        actorUserId: actor,
      });
      expect((await rowsOf(tx, addedChild.personId)).map((row) => row.kind).sort()).toEqual([
        "created",
        "guardian_linked",
      ]);

      // life events: one row for an adult's event, none for a child's.
      const adultEvent = await createLifeEvent(tx, kms, KEY_ARN, {
        title: "Parish record",
        personId: adult,
        type: "marriage",
        date: "2020-06-20",
        place: "St Joseph's",
        notes: null,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, adult, "life_event_added")).toEqual([
        { kind: "life_event_added", detail: { lifeEventId: adultEvent.eventId } },
      ]);
      await updateLifeEvent(tx, kms, KEY_ARN, {
        title: "Parish record",
        eventId: adultEvent.eventId,
        version: adultEvent.version,
        type: "marriage",
        date: "2020-06-21",
        place: null,
        notes: null,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, adult, "life_event_updated")).toEqual([
        { kind: "life_event_updated", detail: { lifeEventId: adultEvent.eventId } },
      ]);
      const childEvent = await createLifeEvent(tx, kms, KEY_ARN, {
        title: "Parish record",
        personId: child,
        type: "baptism",
        date: "2024-03-10",
        place: null,
        notes: null,
        actorUserId: actor,
        now: NOW,
      });
      await updateLifeEvent(tx, kms, KEY_ARN, {
        title: "Parish record",
        eventId: childEvent.eventId,
        version: childEvent.version,
        type: "baptism",
        date: "2024-03-11",
        place: null,
        notes: null,
        actorUserId: actor,
        now: NOW,
      });
      expect(await rowsOf(tx, child, "life_event_added")).toHaveLength(0);
      expect(await rowsOf(tx, child, "life_event_updated")).toHaveLength(0);
    });
  });
});

describe("listPersonActivity", () => {
  it("returns detail, newest first, at most 100, and reads rows that have no detail", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await adultIn(tx, null, null);
      // A row from before the detail column: no detail at all.
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, actor_user_id, kind, occurred_at)
        values (
          ${newId()}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${adult}::uuid,
          null,
          'tagged',
          ${new Date(NOW.getTime() - 60_000)}
        )
      `;
      const first = await listPersonActivity(tx, adult);
      expect(first?.map((row) => row.kind)).toEqual(["created", "tagged"]);
      for (const row of first ?? []) {
        expect(row.detail).toBeNull();
        expect(Object.keys(row).sort()).toEqual([
          "actorUserId",
          "detail",
          "id",
          "kind",
          "occurredAt",
        ]);
      }

      for (let index = 0; index < 105; index += 1) {
        await recordPersonActivity(tx, {
          personId: adult,
          kind: "updated",
          actorUserId: null,
          now: new Date(NOW.getTime() + (index + 1) * 1000),
          detail: { fields: ["phone"] },
        });
      }
      const feed = await listPersonActivity(tx, adult);
      expect(feed).toHaveLength(100);
      const times = (feed ?? []).map((row) => row.occurredAt.getTime());
      expect(times).toEqual([...times].sort((left, right) => right - left));
      expect(times[0]).toBe(NOW.getTime() + 105 * 1000);
      expect(feed?.[0]?.detail).toEqual({ fields: ["phone"] });
      // The oldest rows fall off the end: neither `created` nor `tagged` is in the newest 100.
      expect(feed?.some((row) => row.kind === "created")).toBe(false);
    });
  });

  it("orders rows with the same time by id, newest id first", async () => {
    const scope = await newScope();
    await inScope(scope, async (tx) => {
      const adult = await adultIn(tx, null, null);
      for (const field of ["phone", "email", "address"] as const) {
        await recordPersonActivity(tx, {
          personId: adult,
          kind: "updated",
          actorUserId: null,
          now: NOW,
          detail: { fields: [field] },
        });
      }
      const feed = await listPersonActivity(tx, adult);
      const ids = (feed ?? []).map((row) => row.id);
      expect(ids).toEqual([...ids].sort().reverse());
    });
  });

  it("pin 40: a minor is refused and guardian rows stay on the child's row, never on an adult's feed", async () => {
    const scope = await newScope();
    const actor = newId();
    await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: NOW,
        label: null,
        actorUserId: actor,
      });
      const guardianOne = await adultIn(tx, household.householdId, actor, "Aurelia");
      const guardianTwo = await adultIn(tx, household.householdId, actor, "Benedikta");
      const child = await minorIn(tx, household.householdId, actor);
      const first = await linkGuardian(tx, {
        now: NOW,
        householdId: household.householdId,
        guardianPersonId: guardianOne,
        childPersonId: child,
        consent: true,
        pickup: true,
        view: true,
        manage: false,
        actorUserId: actor,
      });
      await linkGuardian(tx, {
        now: NOW,
        householdId: household.householdId,
        guardianPersonId: guardianTwo,
        childPersonId: child,
        consent: true,
        pickup: false,
        view: true,
        manage: false,
        actorUserId: actor,
      });
      await unlinkGuardian(tx, {
        now: NOW,
        householdId: household.householdId,
        linkId: first.linkId,
        actorUserId: actor,
      });

      // Still written on the child's row, as before.
      expect((await rowsOf(tx, child)).map((row) => row.kind).sort()).toEqual([
        "created",
        "guardian_linked",
        "guardian_linked",
        "guardian_unlinked",
      ]);
      for (const guardian of [guardianOne, guardianTwo]) {
        const kinds = (await rowsOf(tx, guardian)).map((row) => row.kind);
        expect(kinds).not.toContain("guardian_linked");
        expect(kinds).not.toContain("guardian_unlinked");
        const feed = await listPersonActivity(tx, guardian);
        expect(feed?.map((row) => row.kind)).toEqual(["created"]);
      }

      // The reader answers a minor as for a person that does not exist.
      expect(await listPersonActivity(tx, child)).toBeNull();
      expect(await listPersonActivity(tx, newId())).toBeNull();
    });
  });
});
