import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";

import { MembershipError } from "../domain/error.js";
import type { RawPlanInput } from "../domain/plan.js";
import { parsePlan } from "../domain/plan.js";
import {
  adult,
  allAuditText,
  auditRows,
  connect,
  createFakeSealer,
  inScope,
  inScopeWithoutRls,
  leaks,
  makeScope,
  minor,
  setHidden,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { activeMemberIds } from "./active-members.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { claimEmailIn, findDueEmailsIn, listEmailsIn, removeEmailsIn } from "./emails.js";
import { listTemplatesIn, saveTemplateIn } from "./templates.js";
import {
  createMembershipIn,
  deleteMembershipIn,
  listMembershipsIn,
  membershipCardsIn,
  quoteMembershipIn,
  readMembershipIn,
  renewMembershipIn,
  setMembershipStatusIn,
  updateMembershipIn,
  type ListMembershipsInput,
} from "./memberships.js";
import { createPlanIn, deletePlanIn, listPlansIn, updatePlanIn } from "./plans.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();

let direct: Direct;
let app: AppSql;
let owner: AppSql;
const sealer = createFakeSealer();
const deps = { sealer };

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  owner = connection.owner;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await owner.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

const run = <T>(scope: Scope, work: (tx: AppTransaction) => Promise<T>) =>
  inScope(app, scope, work);

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof MembershipError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

const unique = () =>
  newId().replace(/\d/g, (digit) => String.fromCharCode("g".charCodeAt(0) + Number(digit)));

const planFields = (over: Partial<RawPlanInput> = {}) =>
  parsePlan({
    name: `Plan ${unique()}`,
    type: "annual",
    priceCents: 12000,
    partYearPrice: false,
    status: "published",
    ...over,
  });

const addPlan = (scope: Scope, over: Partial<RawPlanInput> = {}) =>
  run(scope, (tx) =>
    createPlanIn(tx, { actorUserId: ACTOR, now: NOW, fields: planFields(over) }),
  ).then(({ id }) => id);

const changePlan = (scope: Scope, id: string, version: number, over: Partial<RawPlanInput>) =>
  run(scope, (tx) =>
    updatePlanIn(tx, { actorUserId: ACTOR, now: NOW, id, version, fields: planFields(over) }),
  );

const removePlan = (scope: Scope, id: string) =>
  run(scope, (tx) => deletePlanIn(tx, { actorUserId: ACTOR, now: NOW, id }));

const plans = (scope: Scope) => run(scope, (tx) => listPlansIn(tx, { today: TODAY }));

interface Add {
  personId: string;
  planId: string;
  startsOn?: string;
  status?: "active" | "pending";
  notes?: string | null;
  actorUserId?: string | null;
}

const addIn = (tx: AppTransaction, input: Add) =>
  createMembershipIn(tx, deps, {
    actorUserId: input.actorUserId === undefined ? ACTOR : input.actorUserId,
    now: NOW,
    today: TODAY,
    personId: input.personId,
    planId: input.planId,
    startsOn: input.startsOn ?? TODAY,
    status: input.status ?? "active",
    notes: input.notes ?? null,
  });

const add = (scope: Scope, input: Add) => run(scope, (tx) => addIn(tx, input));

const read = (scope: Scope, id: string) =>
  run(scope, (tx) => readMembershipIn(tx, deps, { id, today: TODAY }));

async function found(scope: Scope, id: string) {
  const detail = await read(scope, id);
  if (detail === null) {
    throw new Error("expected a membership");
  }
  return detail;
}

const list = (scope: Scope, input: Partial<ListMembershipsInput> = {}) =>
  run(scope, (tx) => listMembershipsIn(tx, deps, { today: TODAY, ...input }));

const listed = async (scope: Scope, input: Partial<ListMembershipsInput> = {}) =>
  (await list(scope, input)).items.map((item) => item.id);

const cards = (scope: Scope) =>
  run(scope, (tx) => membershipCardsIn(tx, { today: TODAY, timeZone: "Australia/Sydney" }));

const renew = (scope: Scope, id: string, planId: string, startsOn?: string, version?: number) =>
  run(scope, async (tx) =>
    renewMembershipIn(tx, {
      actorUserId: ACTOR,
      now: NOW,
      today: TODAY,
      id,
      version: version ?? (await readMembershipIn(tx, deps, { id, today: TODAY }))!.version,
      planId,
      startsOn,
    }),
  );

const edit = (
  scope: Scope,
  id: string,
  over: {
    planId?: string;
    startsOn?: string;
    notes?: string | null;
    emailsEnabled?: boolean;
    version?: number;
  } = {},
) =>
  run(scope, async (tx) => {
    const current = (await readMembershipIn(tx, deps, { id, today: TODAY }))!;
    return updateMembershipIn(tx, deps, {
      actorUserId: ACTOR,
      now: NOW,
      today: TODAY,
      id,
      version: over.version ?? current.version,
      planId: over.planId ?? current.planId,
      startsOn: over.startsOn ?? current.startsOn,
      notes: over.notes === undefined ? current.notes : over.notes,
      emailsEnabled: over.emailsEnabled ?? current.emailsEnabled,
    });
  });

const setStatus = (scope: Scope, id: string, status: "active" | "inactive") =>
  run(scope, (tx) =>
    setMembershipStatusIn(tx, { actorUserId: ACTOR, now: NOW, today: TODAY, id, status }),
  );

const remove = (scope: Scope, id: string) =>
  run(scope, (tx) => deleteMembershipIn(tx, { actorUserId: ACTOR, id }));

/** A community with a published annual plan and one adult contact. */
async function setup(over: Partial<RawPlanInput> = {}) {
  const scope = await makeScope(direct);
  const planId = await addPlan(scope, over);
  const personId = await adult(direct, scope, sealer);
  return { scope, planId, personId };
}

const activity = (personId: string) =>
  direct<{ kind: string; actor: string | null; detail: unknown }[]>`
    select kind, actor_user_id::text as actor, detail
    from app.person_activity where person_id = ${personId}
    order by occurred_at, id
  `.then((rows) =>
    rows.map((row) => ({
      kind: row.kind,
      actor: row.actor,
      detail: typeof row.detail === "string" ? (JSON.parse(row.detail) as unknown) : row.detail,
    })),
  );

const termRows = (membershipId: string) =>
  direct<{ starts_on: string; ends_on: string; amount_cents: number; noted: boolean }[]>`
    select starts_on::text as starts_on, ends_on::text as ends_on, amount_cents,
      expired_noted_at is not null as noted
    from app.membership_terms where membership_id = ${membershipId} order by starts_on
  `;

describe("plans", () => {
  it("lists a plan with its fields and how many active members it has", async () => {
    const scope = await makeScope(direct);
    const id = await addPlan(scope, {
      name: "Family",
      partYearPrice: true,
      termStartMonth: 7,
      description: "For a household",
      features: ["Hall hire"],
    });
    await add(scope, { personId: await adult(direct, scope, sealer), planId: id });
    await add(scope, {
      personId: await adult(direct, scope, sealer),
      planId: id,
      status: "pending",
    });
    await add(scope, {
      personId: await adult(direct, scope, sealer),
      planId: id,
      startsOn: "2020-01-05",
    });
    expect(await plans(scope)).toEqual([
      {
        id,
        version: 1,
        name: "Family",
        type: "annual",
        priceCents: 12000,
        partYearPrice: true,
        termStartMonth: 7,
        description: "For a household",
        features: ["Hall hire"],
        status: "published",
        activeMembers: 1,
      },
    ]);
  });

  it("holds 50 plans at most, not counting deleted ones", async () => {
    const scope = await makeScope(direct);
    const first = await addPlan(scope);
    for (let n = 1; n < 50; n += 1) {
      await addPlan(scope);
    }
    expect(await codeOf(addPlan(scope))).toBe("limit_reached");
    await removePlan(scope, first);
    expect(await codeOf(addPlan(scope))).toBe("done");
  });

  it("keeps names apart whatever the capitals, until a plan is deleted", async () => {
    const scope = await makeScope(direct);
    const id = await addPlan(scope, { name: "Family" });
    const other = await addPlan(scope, { name: "Single" });
    expect(await codeOf(addPlan(scope, { name: "FAMILY" }))).toBe("name_taken");
    expect(await codeOf(changePlan(scope, other, 1, { name: "family" }))).toBe("name_taken");
    expect(await codeOf(changePlan(scope, id, 1, { name: "FAMILY" }))).toBe("done");
    await removePlan(scope, id);
    expect(await codeOf(addPlan(scope, { name: "Family" }))).toBe("done");
  });

  it("refuses a stale version and a plan that is gone", async () => {
    const scope = await makeScope(direct);
    const id = await addPlan(scope);
    await changePlan(scope, id, 1, { priceCents: 100 });
    expect(await codeOf(changePlan(scope, id, 1, { priceCents: 200 }))).toBe("conflict");
    await removePlan(scope, id);
    expect(await codeOf(changePlan(scope, id, 3, {}))).toBe("not_found");
    expect(await codeOf(removePlan(scope, id))).toBe("not_found");
    expect(await codeOf(removePlan(scope, "nonsense"))).toBe("not_found");
    expect(await plans(scope)).toEqual([]);
  });

  it("leaves old terms alone when a plan changes or is deleted", async () => {
    const { scope, planId, personId } = await setup({ name: "Family" });
    const { id } = await add(scope, { personId, planId });
    await changePlan(scope, planId, 1, { name: "Household", priceCents: 500, type: "monthly" });
    const before = {
      planName: "Family",
      planType: "annual",
      amountCents: 12000,
      endsOn: "2028-03-09",
    };
    expect((await found(scope, id)).terms).toMatchObject([before]);
    await removePlan(scope, planId);
    expect((await found(scope, id)).terms).toMatchObject([before]);
    const other = await adult(direct, scope, sealer);
    expect(await codeOf(add(scope, { personId: other, planId }))).toBe("plan_unavailable");
    expect(await codeOf(renew(scope, id, planId))).toBe("plan_unavailable");
  });
});

describe("adding a member", () => {
  it("numbers each membership and term, and prices the term from the plan", async () => {
    const { scope, planId, personId } = await setup({ partYearPrice: true, termStartMonth: 7 });
    const first = await add(scope, { personId, planId });
    const second = await add(scope, { personId: await adult(direct, scope, sealer), planId });
    expect(await found(scope, first.id)).toMatchObject({
      number: 1,
      invoiceNumber: 1,
      status: "active",
      startsOn: TODAY,
      endsOn: "2027-06-30",
      renewalDate: "2027-07-01",
      terms: [{ id: first.termId, amountCents: 4000 }],
    });
    expect(await found(scope, second.id)).toMatchObject({ number: 2, invoiceNumber: 2 });
  });

  it("refuses a child, a deleted contact, another community's and a draft plan", async () => {
    const { scope, planId, personId } = await setup();
    const elsewhere = await setup();
    const hidden = await adult(direct, scope, sealer);
    await setHidden(direct, hidden, true);
    for (const person of [await minor(direct, scope), hidden, elsewhere.personId, "x", newId()]) {
      expect(await codeOf(add(scope, { personId: person, planId }))).toBe("contact_gone");
    }
    const draft = await addPlan(scope, { status: "draft" });
    for (const plan of [draft, elsewhere.planId, "x"]) {
      expect(await codeOf(add(scope, { personId, planId: plan }))).toBe("plan_unavailable");
    }
    expect(await listed(scope)).toEqual([]);
    expect(await activity(personId)).toEqual([]);
  });

  it("takes a past start, and one up to a year ahead", async () => {
    const { scope, planId, personId } = await setup();
    const past = await add(scope, { personId, planId, startsOn: "2020-05-05" });
    expect(await found(scope, past.id)).toMatchObject({ status: "expired", endsOn: "2021-05-04" });
    const later = await adult(direct, scope, sealer);
    expect(await codeOf(add(scope, { personId: later, planId, startsOn: "2028-03-11" }))).toBe(
      "invalid_input",
    );
    const ahead = await add(scope, { personId: later, planId, startsOn: "2028-03-10" });
    expect(await found(scope, ahead.id)).toMatchObject({
      status: "active",
      startsOn: "2028-03-10",
    });
  });

  it("marks a term that had ended when added, so no Expired line is written for it", async () => {
    const { scope, planId, personId } = await setup({ type: "monthly" });
    const ended = await add(scope, { personId, planId, startsOn: "2027-02-01" });
    const running = await add(scope, {
      personId: await adult(direct, scope, sealer),
      planId,
    });
    expect((await termRows(ended.id))[0]).toMatchObject({ ends_on: "2027-02-28", noted: true });
    expect((await termRows(running.id))[0]).toMatchObject({ noted: false });
    expect((await activity(personId)).map((a) => a.kind)).toEqual(["membership_added"]);
  });

  it("gives two adds at once two numbers", async () => {
    const { scope, planId, personId } = await setup();
    const other = await adult(direct, scope, sealer);
    const made = await Promise.all([
      add(scope, { personId, planId }),
      add(scope, { personId: other, planId }),
    ]);
    const numbers = await Promise.all(made.map(async (m) => (await found(scope, m.id)).number));
    expect(numbers.sort()).toEqual([1, 2]);
  });

  it("makes one membership of two adds of one plan at once", async () => {
    const { scope, planId, personId } = await setup();
    let added!: () => void;
    const firstAdded = new Promise<void>((resolve) => {
      added = resolve;
    });
    // The first stays open for a while after its insert: the second must wait for it.
    const first = codeOf(
      run(scope, async (tx) => {
        await addIn(tx, { personId, planId });
        added();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }),
    );
    await firstAdded;
    const second = codeOf(add(scope, { personId, planId }));
    expect(await Promise.all([first, second])).toEqual(["done", "already_member"]);
    expect(await listed(scope)).toHaveLength(1);
  });

  // Activate takes no number, so only the lock on the settings row makes the second wait.
  it("makes one Active membership of two activations of one plan at once", async () => {
    const { scope, planId, personId } = await setup();
    const ids: string[] = [];
    for (let n = 0; n < 2; n += 1) {
      const { id } = await add(scope, { personId, planId });
      await setStatus(scope, id, "inactive");
      ids.push(id);
    }
    const activate = (tx: AppTransaction, id: string) =>
      setMembershipStatusIn(tx, {
        actorUserId: ACTOR,
        now: NOW,
        today: TODAY,
        id,
        status: "active",
      });
    let activated!: () => void;
    const firstActivated = new Promise<void>((resolve) => {
      activated = resolve;
    });
    const first = codeOf(
      run(scope, async (tx) => {
        await activate(tx, ids[0]!);
        activated();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }),
    );
    await firstActivated;
    const second = codeOf(run(scope, (tx) => activate(tx, ids[1]!)));
    expect(await Promise.all([first, second])).toEqual(["done", "already_member"]);
  });

  it("needs no staff author", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId, actorUserId: null });
    const [row] = await direct<{ membership: string | null; term: string | null }[]>`
      select m.created_by::text as membership, t.created_by::text as term
      from app.memberships m join app.membership_terms t on t.membership_id = m.id
      where m.id = ${id}
    `;
    expect(row).toEqual({ membership: null, term: null });
    expect(await activity(personId)).toMatchObject([{ actor: null }]);
    expect((await auditRows(direct, scope)).at(-1)).toMatchObject({
      action: MEMBERSHIP_AUDIT.created,
      actor_kind: "system",
    });
  });
});

describe("one membership of a plan", () => {
  it("is kept by create, renew, activate and edit", async () => {
    const { scope, planId, personId } = await setup({ type: "monthly" });
    const other = await addPlan(scope);
    const held = await add(scope, { personId, planId, status: "pending" });
    expect(await codeOf(add(scope, { personId, planId }))).toBe("already_member");
    const second = await add(scope, { personId, planId: other });
    expect(await codeOf(renew(scope, second.id, planId))).toBe("already_member");
    expect(await codeOf(edit(scope, second.id, { planId }))).toBe("already_member");
    // An Inactive one does not count, until it is brought back.
    await setStatus(scope, held.id, "inactive");
    const third = await add(scope, { personId, planId });
    expect(await codeOf(setStatus(scope, held.id, "active"))).toBe("already_member");
    expect(await codeOf(renew(scope, held.id, planId))).toBe("already_member");
    // An Expired one does.
    await edit(scope, third.id, { startsOn: "2020-01-01" });
    expect((await found(scope, third.id)).status).toBe("expired");
    expect(await codeOf(add(scope, { personId, planId }))).toBe("already_member");
  });

  it("counts the plan of the term that runs now as well as of the next", async () => {
    const { scope, planId, personId } = await setup();
    const next = await addPlan(scope);
    const { id } = await add(scope, { personId, planId });
    await renew(scope, id, next);
    expect(await codeOf(add(scope, { personId, planId }))).toBe("already_member");
    expect(await codeOf(add(scope, { personId, planId: next }))).toBe("already_member");
  });
});

describe("renewing", () => {
  it("adds a term from the day after the last, keeps the number and makes it Active", async () => {
    const { scope, planId, personId } = await setup({ partYearPrice: true, termStartMonth: 7 });
    const { id } = await add(scope, { personId, planId, status: "pending" });
    const { termId } = await renew(scope, id, planId);
    expect(await found(scope, id)).toMatchObject({
      number: 1,
      version: 2,
      status: "active",
      terms: [
        {
          id: termId,
          startsOn: "2027-07-01",
          endsOn: "2028-06-30",
          amountCents: 12000,
          invoiceNumber: 2,
        },
        { startsOn: TODAY, amountCents: 4000, invoiceNumber: 1 },
      ],
    });
  });

  it("starts today once the last term has passed, onto another plan", async () => {
    const { scope, planId, personId } = await setup();
    const monthly = await addPlan(scope, { type: "monthly", priceCents: 1500, name: "Monthly" });
    const { id } = await add(scope, { personId, planId, startsOn: "2020-01-01" });
    await renew(scope, id, monthly);
    expect(await found(scope, id)).toMatchObject({
      status: "active",
      planName: "Monthly",
      planType: "monthly",
      startsOn: TODAY,
      endsOn: "2027-04-09",
      terms: [{ amountCents: 1500 }, { amountCents: 12000 }],
    });
  });

  it("refuses a start inside a term, a second term that has not started, and a stale version", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId });
    expect(await codeOf(renew(scope, id, planId, "2028-03-09"))).toBe("overlaps_term");
    expect(await codeOf(renew(scope, id, planId, "2001-01-01"))).toBe("overlaps_term");
    expect(await codeOf(renew(scope, id, planId, "2028-03-11"))).toBe("invalid_input");
    expect(await codeOf(renew(scope, id, planId, undefined, 9))).toBe("conflict");
    await renew(scope, id, planId, "2028-03-10");
    expect(await codeOf(renew(scope, id, planId))).toBe("term_not_started");
    expect(await codeOf(renew(scope, newId(), planId, undefined, 1))).toBe("not_found");
    const draft = await addPlan(scope, { status: "draft" });
    const other = await add(scope, { personId: await adult(direct, scope, sealer), planId });
    expect(await codeOf(renew(scope, other.id, draft))).toBe("plan_unavailable");
  });
});

describe("editing", () => {
  it("leaves the amount alone when only the notes or the email switch change", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId });
    await changePlan(scope, planId, 1, { priceCents: 999 });
    await edit(scope, id, { notes: "Paid in cash", emailsEnabled: false });
    expect(await found(scope, id)).toMatchObject({
      version: 2,
      notes: "Paid in cash",
      emailsEnabled: false,
      terms: [{ amountCents: 12000, endsOn: "2028-03-09" }],
    });
  });

  it("works out the last term again when its plan or start changes", async () => {
    const { scope, planId, personId } = await setup();
    const part = await addPlan(scope, { partYearPrice: true, termStartMonth: 7, name: "Part" });
    const { id } = await add(scope, { personId, planId });
    await edit(scope, id, { planId: part });
    expect(await found(scope, id)).toMatchObject({
      planName: "Part",
      terms: [{ amountCents: 4000, endsOn: "2027-06-30", invoiceNumber: 1 }],
    });
    await edit(scope, id, { startsOn: "2027-05-20" });
    expect((await found(scope, id)).terms).toMatchObject([
      { startsOn: "2027-05-20", amountCents: 2000 },
    ]);
    expect(await codeOf(edit(scope, id, { startsOn: "2028-03-11" }))).toBe("invalid_input");
  });

  it("prices a renewed term as a renewal, and keeps it out of earlier terms", async () => {
    const { scope, planId, personId } = await setup({ partYearPrice: true, termStartMonth: 7 });
    const { id } = await add(scope, { personId, planId });
    await renew(scope, id, planId);
    expect(await codeOf(edit(scope, id, { startsOn: "2027-06-30" }))).toBe("overlaps_term");
    expect(await codeOf(edit(scope, id, { startsOn: "2001-01-01" }))).toBe("overlaps_term");
    await edit(scope, id, { startsOn: "2027-08-15" });
    expect((await found(scope, id)).terms[0]).toMatchObject({
      endsOn: "2028-08-14",
      amountCents: 12000,
    });
  });

  it("refuses a change of dates on a deleted plan, and a stale version", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId });
    expect(await codeOf(edit(scope, id, { version: 7, notes: "x" }))).toBe("conflict");
    await removePlan(scope, planId);
    expect(await codeOf(edit(scope, id, { startsOn: "2027-03-01" }))).toBe("plan_unavailable");
    expect(await codeOf(edit(scope, id, { notes: "still editable" }))).toBe("done");
  });

  it("quotes what saving would do, and saves nothing", async () => {
    const { scope, planId, personId } = await setup({ partYearPrice: true, termStartMonth: 7 });
    const quote = (input: object) =>
      run(scope, (tx) => quoteMembershipIn(tx, { today: TODAY, planId, ...input } as never));
    expect(await quote({ kind: "join", startsOn: "2027-04-01" })).toEqual({
      startsOn: "2027-04-01",
      endsOn: "2027-06-30",
      renewalDate: "2027-07-01",
      amountCents: 3000,
    });
    expect(await listed(scope)).toEqual([]);
    const { id } = await add(scope, { personId, planId });
    expect(await quote({ kind: "renew", membershipId: id })).toMatchObject({
      startsOn: "2027-07-01",
      amountCents: 12000,
    });
    await changePlan(scope, planId, 1, {
      priceCents: 24000,
      partYearPrice: true,
      termStartMonth: 7,
    });
    expect(await quote({ kind: "edit", membershipId: id, startsOn: TODAY })).toMatchObject({
      amountCents: 4000,
    });
    expect(await quote({ kind: "edit", membershipId: id, startsOn: "2027-06-01" })).toMatchObject({
      amountCents: 2000,
    });
    expect((await found(scope, id)).terms).toHaveLength(1);
  });
});

describe("activate and make inactive", () => {
  it("moves between the statuses the rules allow", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId, status: "pending" });
    await setStatus(scope, id, "active");
    expect(await codeOf(setStatus(scope, id, "active"))).toBe("invalid_status");
    await setStatus(scope, id, "inactive");
    expect((await found(scope, id)).status).toBe("inactive");
    expect(await codeOf(setStatus(scope, id, "inactive"))).toBe("invalid_status");
    await setStatus(scope, id, "active");
    expect(await found(scope, id)).toMatchObject({ status: "active", version: 4 });
    expect(await codeOf(setStatus(scope, newId(), "active"))).toBe("not_found");
  });

  it("does not activate once the term has ended, which is renewed instead", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, {
      personId,
      planId,
      startsOn: "2020-01-01",
      status: "pending",
    });
    expect(await codeOf(setStatus(scope, id, "active"))).toBe("term_ended");
    await setStatus(scope, id, "inactive");
    expect(await codeOf(setStatus(scope, id, "active"))).toBe("term_ended");
    await renew(scope, id, planId);
    expect((await found(scope, id)).status).toBe("active");
  });
});

describe("the activity lines", () => {
  it("writes one for joining, renewing, making inactive and activating, with the plan's name", async () => {
    const { scope, planId, personId } = await setup({ name: "Family" });
    const { id } = await add(scope, { personId, planId, status: "pending" });
    const next = await addPlan(scope, { name: "Single" });
    await renew(scope, id, next);
    await setStatus(scope, id, "inactive");
    await setStatus(scope, id, "active");
    await edit(scope, id, { notes: "no line" });
    await remove(scope, id);
    const line = { membershipId: id };
    expect(await activity(personId)).toEqual([
      { kind: "membership_added", actor: ACTOR, detail: { ...line, planName: "Family" } },
      { kind: "membership_renewed", actor: ACTOR, detail: { ...line, planName: "Single" } },
      {
        kind: "membership_status_changed",
        actor: ACTOR,
        detail: { ...line, planName: "Single", status: "inactive" },
      },
      {
        kind: "membership_status_changed",
        actor: ACTOR,
        detail: { ...line, planName: "Single", status: "active" },
      },
    ]);
  });
});

describe("the list", () => {
  it("finds by name, membership number and whole email address", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope, { name: "Family" });
    const jo = await adult(direct, scope, sealer, {
      given: "Jo",
      family: "Nguyen",
      email: "jo@example.org",
      phone: "0400000000",
    });
    const sam = await adult(direct, scope, sealer, { given: "Sam", family: "Lee" });
    const first = await add(scope, { personId: jo, planId });
    const second = await add(scope, { personId: sam, planId, status: "pending" });
    expect((await list(scope)).items).toEqual([
      expect.objectContaining({ id: second.id, name: "Sam Lee", email: null }),
      expect.objectContaining({
        id: first.id,
        name: "Jo Nguyen",
        email: "jo@example.org",
        number: 1,
        planName: "Family",
        startsOn: TODAY,
        endsOn: "2028-03-09",
        renewalDate: "2028-03-10",
        status: "active",
        invoiceNumber: 1,
      }),
    ]);
    expect(await found(scope, first.id)).toMatchObject({ phone: "0400000000" });
    for (const search of ["nguy", "Jo Nguyen", "MEM000001", "1", " JO@example.org "]) {
      expect(await listed(scope, { search }), search).toEqual([first.id]);
    }
    for (const search of ["jo@example", "MEM000009", "0400000000", "%", "@"]) {
      expect(await listed(scope, { search }), search).toEqual([]);
    }
    expect(await codeOf(list(scope, { search: "a".repeat(101) }))).toBe("invalid_input");
  });

  it("filters by the status staff see", async () => {
    const { scope, planId } = await setup();
    const make = async (over: Partial<Add>) =>
      (await add(scope, { personId: await adult(direct, scope, sealer), planId, ...over })).id;
    const active = await make({});
    const pending = await make({ status: "pending" });
    const expired = await make({ startsOn: "2020-01-01" });
    const inactive = await make({});
    await setStatus(scope, inactive, "inactive");
    expect(await listed(scope, { status: "active" })).toEqual([active]);
    expect(await listed(scope, { status: "pending" })).toEqual([pending]);
    expect(await listed(scope, { status: "expired" })).toEqual([expired]);
    expect(await listed(scope, { status: "inactive" })).toEqual([inactive]);
    expect(await codeOf(list(scope, { status: "gone" as never }))).toBe("invalid_input");
  });

  it("pages 50 at a time, newest first", async () => {
    const { scope, planId } = await setup();
    const ids: string[] = [];
    for (let n = 0; n < 51; n += 1) {
      const personId = await adult(direct, scope, sealer);
      ids.unshift((await add(scope, { personId, planId })).id);
    }
    const first = await list(scope);
    const rest = await list(scope, { cursor: first.nextCursor });
    expect(first.items).toHaveLength(50);
    expect(rest.nextCursor).toBeNull();
    // Every row was made at one moment, so the id decides.
    expect([...first.items, ...rest.items].map((i) => i.id)).toEqual([...ids].sort().reverse());
    expect(await codeOf(list(scope, { cursor: "nonsense" }))).toBe("invalid_input");
  });

  it("does not list, count, find or change the membership of a hidden contact", async () => {
    const { scope, planId } = await setup({ type: "monthly" });
    const personId = await adult(direct, scope, sealer, {
      given: "Hidden",
      family: "Person",
      email: "hidden@example.org",
    });
    const { id } = await add(scope, { personId, planId });
    await setHidden(direct, personId, true);
    for (const search of [undefined, "Hidden", "MEM000001", "hidden@example.org"]) {
      expect(await listed(scope, { search })).toEqual([]);
    }
    expect(await read(scope, id)).toBeNull();
    expect(await cards(scope)).toMatchObject({ total: 0, active: 0, monthlyFeesCents: 0 });
    expect(await plans(scope)).toMatchObject([{ activeMembers: 0 }]);
    for (const write of [
      () => renew(scope, id, planId, undefined, 1),
      () => setStatus(scope, id, "inactive"),
      () => remove(scope, id),
      () =>
        run(scope, (tx) =>
          quoteMembershipIn(tx, {
            kind: "renew",
            today: TODAY,
            membershipId: id,
            planId,
          }),
        ),
      () =>
        run(scope, (tx) =>
          updateMembershipIn(tx, deps, {
            actorUserId: ACTOR,
            now: NOW,
            today: TODAY,
            id,
            version: 1,
            planId,
            startsOn: TODAY,
            notes: null,
            emailsEnabled: true,
          }),
        ),
    ]) {
      expect(await codeOf(write())).toBe("not_found");
    }
    await setHidden(direct, personId, false);
    expect(await listed(scope)).toEqual([id]);
  });

  it("adds up the cards", async () => {
    const scope = await makeScope(direct);
    const monthly = await addPlan(scope, { type: "monthly", priceCents: 1000 });
    const annual = await addPlan(scope);
    await addPlan(scope, { status: "draft" });
    const make = async (planId: string, over: Partial<Add> = {}) =>
      (await add(scope, { personId: await adult(direct, scope, sealer), planId, ...over })).id;
    await make(monthly);
    await make(monthly);
    await make(monthly, { status: "pending" });
    await make(monthly, { startsOn: "2020-01-01" });
    const old = await make(annual);
    // 31 January in Sydney: last month.
    await direct`update app.memberships set created_at = '2027-01-31T12:00:00Z' where id = ${old}`;
    expect(await cards(scope)).toEqual({
      total: 5,
      joinedThisMonth: 4,
      active: 3,
      publishedPlans: 2,
      monthlyFeesCents: 2000,
    });
  });
});

describe("delete", () => {
  it("removes the membership, its terms and its emails, and keeps the contact and numbers", async () => {
    const { scope, planId, personId } = await setup();
    const { id, termId } = await add(scope, { personId, planId });
    await direct`
      insert into app.membership_emails (org_id, community_id, id, membership_id, term_id, kind, status, next_attempt_at, created_at)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${id}, ${termId}, 'welcome', 'waiting', now(), now())
    `;
    await remove(scope, id);
    const [left] = await direct<{ n: number }[]>`
      select (select count(*) from app.membership_emails where membership_id = ${id})::int
        + (select count(*) from app.membership_terms where membership_id = ${id})::int
        + (select count(*) from app.memberships where id = ${id})::int as n
    `;
    expect(left?.n).toBe(0);
    expect(await codeOf(remove(scope, id))).toBe("not_found");
    const again = await add(scope, { personId, planId });
    expect(await found(scope, again.id)).toMatchObject({ number: 2, invoiceNumber: 2 });
  });
});

describe("what is stored and logged", () => {
  it("seals the notes", async () => {
    const { scope, planId, personId } = await setup();
    const { id } = await add(scope, { personId, planId, notes: "SENTINEL-NOTE" });
    const stored = async () => {
      const [row] = await direct<{ notes: Uint8Array }[]>`
        select notes from app.memberships where id = ${id}
      `;
      return Buffer.from(row!.notes);
    };
    expect(leaks((await stored()).toString("utf8"), "SENTINEL-NOTE")).toBe(false);
    expect((await found(scope, id)).notes).toBe("SENTINEL-NOTE");
    await edit(scope, id, { notes: "SENTINEL-EDIT" });
    expect(leaks((await stored()).toString("utf8"), "SENTINEL-EDIT")).toBe(false);
    expect((await found(scope, id)).notes).toBe("SENTINEL-EDIT");
    await edit(scope, id, { notes: null });
    expect((await found(scope, id)).notes).toBeNull();
  });

  it("audits every change with ids only", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope, { name: "Sentinel plan" });
    await changePlan(scope, planId, 1, { name: "Sentinel plan" });
    const personId = await adult(direct, scope, sealer, {
      given: "Sentinelgiven",
      family: "Sentinelfamily",
      email: "sentinel@example.org",
    });
    const { id, termId } = await add(scope, {
      personId,
      planId,
      notes: "SENTINEL-NOTE",
      status: "pending",
    });
    await edit(scope, id, { notes: "SENTINEL-EDIT" });
    const renewal = await renew(scope, id, planId);
    await setStatus(scope, id, "inactive");
    await remove(scope, id);
    await removePlan(scope, planId);
    const rows = await auditRows(direct, scope);
    expect(rows.map((r) => [r.action, r.actor_id, r.target_ids])).toEqual([
      [MEMBERSHIP_AUDIT.planCreated, ACTOR, [planId]],
      [MEMBERSHIP_AUDIT.planUpdated, ACTOR, [planId]],
      [MEMBERSHIP_AUDIT.created, ACTOR, [id, termId]],
      [MEMBERSHIP_AUDIT.updated, ACTOR, [id]],
      [MEMBERSHIP_AUDIT.renewed, ACTOR, [id, renewal.termId]],
      [MEMBERSHIP_AUDIT.statusChanged, ACTOR, [id]],
      [MEMBERSHIP_AUDIT.deleted, ACTOR, [id]],
      [MEMBERSHIP_AUDIT.planDeleted, ACTOR, [planId]],
    ]);
    const text = await allAuditText(direct, scope);
    for (const sentinel of ["Sentinel", "SENTINEL", "sentinel@", "MEM0", "INV0"]) {
      expect(text).not.toContain(sentinel);
    }
  });
});

describe("another community", () => {
  // On the owner's connection, so only the queries' own organisation and community hold.
  it("is left out by every query, also where row-level security does not apply", async () => {
    const mine = await setup({ type: "monthly" });
    const orgId = mine.scope.orgId;
    const theirs = await makeScope(direct, orgId);
    const planId = await addPlan(theirs, { name: "Theirs", type: "monthly" });
    const personId = await adult(direct, theirs, sealer, {
      given: "Their",
      email: "their@example.org",
    });
    const { id } = await add(theirs, { personId, planId });
    const here = <T>(work: (tx: AppTransaction) => Promise<T>) =>
      inScopeWithoutRls(owner, mine.scope, work);

    expect((await here((tx) => listPlansIn(tx, { today: TODAY }))).map((p) => p.id)).toEqual([
      mine.planId,
    ]);
    for (const search of [undefined, "Their", "MEM000001", "their@example.org"]) {
      const page = await here((tx) => listMembershipsIn(tx, deps, { today: TODAY, search }));
      expect(page.items).toEqual([]);
    }
    expect(
      await here((tx) => membershipCardsIn(tx, { today: TODAY, timeZone: "Australia/Sydney" })),
    ).toEqual({
      total: 0,
      joinedThisMonth: 0,
      active: 0,
      publishedPlans: 1,
      monthlyFeesCents: 0,
    });
    expect(await here((tx) => readMembershipIn(tx, deps, { id, today: TODAY }))).toBeNull();
    const refused: [string, (tx: AppTransaction) => Promise<unknown>][] = [
      ["contact_gone", (tx) => addIn(tx, { personId, planId: mine.planId })],
      ["plan_unavailable", (tx) => addIn(tx, { personId: mine.personId, planId })],
      [
        "not_found",
        (tx) =>
          updatePlanIn(tx, {
            actorUserId: ACTOR,
            now: NOW,
            id: planId,
            version: 1,
            fields: planFields(),
          }),
      ],
      ["not_found", (tx) => deletePlanIn(tx, { actorUserId: ACTOR, now: NOW, id: planId })],
      [
        "not_found",
        (tx) =>
          setMembershipStatusIn(tx, {
            actorUserId: ACTOR,
            now: NOW,
            today: TODAY,
            id,
            status: "inactive",
          }),
      ],
      ["not_found", (tx) => deleteMembershipIn(tx, { actorUserId: ACTOR, id })],
    ];
    for (const [code, work] of refused) {
      expect(await codeOf(here(work))).toBe(code);
    }
    // Their name, numbers and membership of the same person count for nothing here.
    await here((tx) =>
      createPlanIn(tx, { actorUserId: ACTOR, now: NOW, fields: planFields({ name: "Theirs" }) }),
    );
    const made = await here((tx) => addIn(tx, { personId: mine.personId, planId: mine.planId }));
    expect(await here((tx) => readMembershipIn(tx, deps, { id: made.id, today: TODAY }))).toEqual(
      expect.objectContaining({ number: 1, invoiceNumber: 1 }),
    );
    expect((await found(theirs, id)).status).toBe("active");
  });

  it("leaves another community's emails and texts alone, also without row-level security", async () => {
    const mine = await setup({ type: "monthly" });
    const theirs = await makeScope(direct, mine.scope.orgId);
    const planId = await addPlan(theirs, { name: "Theirs", type: "monthly" });
    const personId = await adult(direct, theirs, sealer, {
      given: "Their",
      email: "their@example.org",
    });
    const { id, termId } = await add(theirs, { personId, planId });
    await run(theirs, (tx) =>
      setMembershipStatusIn(tx, {
        actorUserId: ACTOR,
        now: NOW,
        today: TODAY,
        id,
        status: "inactive",
      }),
    );
    await run(theirs, (tx) =>
      setMembershipStatusIn(tx, {
        actorUserId: ACTOR,
        now: NOW,
        today: TODAY,
        id,
        status: "active",
        sendWelcome: true,
      }),
    );
    await run(theirs, (tx) =>
      saveTemplateIn(tx, {
        actorUserId: ACTOR,
        communityId: theirs.communityId,
        kind: "welcome",
        enabled: false,
        subject: "Theirs",
        body: "Theirs",
      }),
    );
    const [line] = (await run(theirs, (tx) => listEmailsIn(tx, deps, {}))).items;
    const here = <T>(work: (tx: AppTransaction) => Promise<T>) =>
      inScopeWithoutRls(owner, mine.scope, work);

    expect(await here((tx) => listEmailsIn(tx, deps, {}))).toEqual({
      items: [],
      nextCursor: null,
      sent: 0,
    });
    expect(await here((tx) => claimEmailIn(tx, { now: NOW, welcomeOnly: false }))).toBeNull();
    expect(
      await here((tx) => removeEmailsIn(tx, { actorUserId: ACTOR, now: NOW, ids: [line!.id] })),
    ).toBe(0);
    expect((await here((tx) => listTemplatesIn(tx)))[0]).toMatchObject({
      enabled: true,
      subject: "Welcome to Our Community!",
    });
    // Their term has ended by this later day; from here it is neither noted nor queued.
    await direct`
      update app.membership_terms
      set starts_on = ${TODAY}::date - 366, ends_on = ${TODAY}::date - 1, expired_noted_at = null
      where id = ${termId}
    `;
    await here((tx) => findDueEmailsIn(tx, { now: NOW, today: TODAY, queue: true }));
    const after = await run(theirs, (tx) => listEmailsIn(tx, deps, {}));
    expect(after.items.map((item) => [item.kind, item.status])).toEqual([["welcome", "waiting"]]);
    const [term] = await direct<{ expired_noted_at: Date | null }[]>`
      select expired_noted_at from app.membership_terms where id = ${termId}
    `;
    expect(term!.expired_noted_at).toBeNull();
  });
});

describe("the active members, for Broadcast Messages", () => {
  const active = (scope: Scope, today = TODAY, personId?: string) =>
    run(scope, (tx) =>
      activeMemberIds(tx, { today, ...(personId === undefined ? {} : { personId }) }),
    ).then((ids) => ids.sort());

  it("are the Active ones by the day given, each contact once", async () => {
    const { scope, planId, personId } = await setup();
    const second = await addPlan(scope);
    const contact = () => adult(direct, scope, sealer);
    await add(scope, { personId, planId });
    await add(scope, { personId, planId: second });
    const lastDay = await contact();
    const ending = await add(scope, { personId: lastDay, planId });
    await direct`
      update app.membership_terms set starts_on = ${TODAY}::date - 364, ends_on = ${TODAY}
      where id = ${ending.termId}
    `;
    const later = await contact();
    await add(scope, { personId: later, planId, startsOn: "2027-04-01" });
    await add(scope, { personId: await contact(), planId, status: "pending" });
    const ended = await add(scope, { personId: await contact(), planId });
    await setStatus(scope, ended.id, "inactive");
    await add(scope, { personId: await contact(), planId, startsOn: "2020-01-05" });
    const hidden = await contact();
    await add(scope, { personId: hidden, planId });
    await setHidden(direct, hidden, true);

    expect(await active(scope)).toEqual([personId, lastDay, later].sort());
    // The day after its last day.
    expect(await active(scope, "2027-03-11")).toEqual([personId, later].sort());
    // Asked about one contact.
    expect(await active(scope, TODAY, personId)).toEqual([personId]);
    expect(await active(scope, TODAY, hidden)).toEqual([]);
  });

  it("never include another community's, even with row security off", async () => {
    const mine = await setup();
    const theirs = await setup();
    await add(mine.scope, { personId: mine.personId, planId: mine.planId });
    await add(theirs.scope, { personId: theirs.personId, planId: theirs.planId });
    const sibling = await makeScope(direct, mine.scope.orgId);
    const siblingPlan = await addPlan(sibling);
    await add(sibling, { personId: await adult(direct, sibling, sealer), planId: siblingPlan });
    expect(
      await inScopeWithoutRls(owner, mine.scope, (tx) => activeMemberIds(tx, { today: TODAY })),
    ).toEqual([mine.personId]);
  });
});
