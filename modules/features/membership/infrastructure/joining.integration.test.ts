import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  appendAuditEvent,
  applyProductMigrations,
  newId,
  type AppTransaction,
} from "@community-hub/db";
import { findAdultByContact, PeopleError } from "@community-hub/people";

import { parseJoinDetails } from "../domain/join.js";
import { parsePlan, type RawPlanInput } from "../domain/plan.js";
import {
  adult,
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
import { resolveRequestIn } from "./attention.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { findDueEmailsIn, prepareEmailIn, claimEmailIn } from "./emails.js";
import {
  eraseUnpaidRequestsIn,
  joinWithoutPaymentIn,
  openJoinRequestIn,
  publishedPlansIn,
  quoteJoinIn,
  requestPlanNameIn,
  type ResolveMemberContact,
} from "./join.js";
import {
  createMembershipIn,
  deleteMembershipIn,
  listMembershipsIn,
  membershipCardsIn,
  readMembershipIn,
  renewMembershipIn,
  setMembershipStatusIn,
} from "./memberships.js";
import { createMembershipPayments } from "./payments.js";
import { createPlanIn, deletePlanIn, listPlansIn, updatePlanIn } from "./plans.js";
import { linkRepeatIn } from "./repeats.js";

const NOW = new Date("2027-03-10T01:00:00Z");
const TODAY = "2027-03-10";
const ACTOR = randomUUID();
const ACCOUNT = "acct_test";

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

const monthly = (scope: Scope) => addPlan(scope, { type: "monthly", priceCents: 1000 });

const changePlan = (scope: Scope, id: string, over: Partial<RawPlanInput>) =>
  run(scope, async (tx) => {
    const current = (await listPlansIn(tx, { today: TODAY })).find((plan) => plan.id === id)!;
    await updatePlanIn(tx, {
      actorUserId: ACTOR,
      now: NOW,
      id,
      version: current.version,
      fields: planFields(over),
    });
  });

/** A person who types their own details, and whose contact the resolver finds by email. */
function someone(over: Partial<{ name: string; email: string; notes: string | null }> = {}) {
  return parseJoinDetails({
    name: "Sentinelgiven Sentinelfamily",
    email: `${unique()}@example.org`,
    phone: "0400000000",
    notes: "sentinelnote",
    ...over,
  });
}

/** Finds a contact by email as the regional service does, or makes one. */
const resolveContact: ResolveMemberContact = async (tx, input) => {
  const { emailBidx } = await sealer.session.contactIndexes({ email: input.email, phone: null });
  const found = await findAdultByContact(tx, { emailBidx });
  if (found !== null) {
    return found.hidden ? null : found.personId;
  }
  return adult(direct, { orgId: input.orgId, communityId: input.communityId }, sealer, {
    given: input.givenName,
    family: input.familyName,
    email: input.email,
  });
};

const portWith = (over: Partial<Parameters<typeof createMembershipPayments>[0]> = {}) =>
  createMembershipPayments({ sealer, now: () => NOW, resolveContact, ...over });

const port = portWith();

/** The ledger's payment row, as it writes it. */
async function payment(
  tx: AppTransaction,
  input: { requestId: string; amountCents: number; status?: string },
): Promise<{ paymentId: string }> {
  const paymentId = newId();
  const status = input.status ?? "pending";
  await tx`
    insert into app.payments (org_id, community_id, id, reference, purpose, purpose_id,
      amount_cents, provider_account_id, status, created_at, review_reason)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${paymentId}::uuid, ${`ref_${paymentId}`}, 'membership', ${input.requestId}::uuid,
      ${input.amountCents}, ${ACCOUNT}, ${status}, ${NOW},
      ${status === "review" ? "amount_mismatch" : null})
  `;
  return { paymentId };
}

interface Opened {
  requestId: string;
  paymentId: string;
  amountCents: number;
}

async function open(
  scope: Scope,
  planId: string,
  details = someone(),
  over: { startsOn?: string; now?: Date } = {},
): Promise<Opened> {
  const opened = await run(scope, (tx) =>
    openJoinRequestIn(
      tx,
      { sealer, now: () => over.now ?? NOW },
      { planId, today: TODAY, startsOn: over.startsOn ?? TODAY, details },
      (request) => payment(tx, request),
    ),
  );
  return {
    requestId: opened.requestId,
    paymentId: opened.payment.paymentId,
    amountCents: opened.quote.amountCents,
  };
}

const event = (opened: Opened, subscriptionId: string | null = null) => ({
  paymentId: opened.paymentId,
  requestId: opened.requestId,
  amountCents: opened.amountCents,
  paidAt: NOW,
  providerAccountId: ACCOUNT,
  subscriptionId,
});

async function pay(
  scope: Scope,
  opened: Opened,
  subscriptionId: string | null = null,
  using = port,
) {
  await direct`update app.payments set status = 'paid' where id = ${opened.paymentId}`;
  await run(scope, (tx) => using.paid(tx, scope, event(opened, subscriptionId)));
}

/** A later payment of a repeat, on the new paid row the ledger writes. */
async function payAgain(
  scope: Scope,
  first: Opened,
  subscriptionId: string,
  over: { at?: Date; amountCents?: number; requestId?: string; times?: number } = {},
) {
  const at = over.at ?? NOW;
  const requestId = over.requestId ?? newId();
  const amountCents = over.amountCents ?? first.amountCents;
  const { paymentId } = await run(scope, (tx) =>
    payment(tx, { requestId, amountCents, status: "paid" }),
  );
  for (let time = 0; time < (over.times ?? 1); time += 1) {
    await run(scope, (tx) =>
      portWith({ now: () => at }).paidAgain(tx, scope, {
        paymentId,
        requestId,
        firstRequestId: first.requestId,
        amountCents,
        paidAt: at,
        providerAccountId: ACCOUNT,
        subscriptionId,
      }),
    );
  }
  return requestId;
}

const changed = (
  scope: Scope,
  subscriptionId: string,
  over: {
    requestId?: string | null;
    status?: "active" | "past_due" | "cancelled" | "pending" | null;
    nextPaymentAt?: Date | null | undefined;
  } = {},
) =>
  run(scope, (tx) =>
    port.repeatChanged(tx, scope, {
      subscriptionId,
      providerAccountId: ACCOUNT,
      requestId: over.requestId === undefined ? null : over.requestId,
      status: over.status === undefined ? null : over.status,
      nextPaymentAt: over.nextPaymentAt,
    }),
  );

/** A stored row with each sealed column read as the text a clear one would hold. */
const stored = (row: Record<string, unknown>) =>
  JSON.stringify(
    Object.values(row).map((value) => (Buffer.isBuffer(value) ? value.toString("utf8") : value)),
  );

const sub = () => `sub_${unique().replaceAll("-", "")}`;

async function requestRow(id: string) {
  const [row] = await direct<Record<string, unknown>[]>`
    select *, starts_on::text as starts_on, ends_on::text as ends_on,
      ${instant("receipt_next_at")}
    from app.membership_payments where id = ${id}
  `;
  return row;
}

/** A time as a Date, whatever this connection reads it as. */
const instant = (column: string) =>
  direct`(extract(epoch from ${direct(column)}) * 1000)::float8 as ${direct(column)}`;

async function repeats(scope: Scope) {
  return direct<
    {
      membership_id: string | null;
      status: string;
      next_payment_at: number | null;
      cancel_requested_at: Date | null;
      cancelled_at: number | null;
      provider_subscription_id: string;
    }[]
  >`
    select *, ${instant("next_payment_at")}, ${instant("cancelled_at")}
    from app.membership_subscriptions where community_id = ${scope.communityId}
    order by provider_subscription_id
  `;
}

const memberships = (scope: Scope) => direct<
  { id: string; person_id: string; status: string; notes: Uint8Array | null }[]
>`
  select id::text as id, person_id::text as person_id, status, notes from app.memberships
  where community_id = ${scope.communityId} order by number
`;

const terms = (membershipId: string) => direct<
  { id: string; starts_on: string; ends_on: string; amount_cents: number; plan_name: string }[]
>`
  select id::text as id, starts_on::text as starts_on, ends_on::text as ends_on, amount_cents,
    plan_name
  from app.membership_terms where membership_id = ${membershipId} order by starts_on
`;

const emails = (scope: Scope) => direct<{ kind: string; status: string }[]>`
  select kind, status from app.membership_emails where community_id = ${scope.communityId}
  order by created_at, kind
`;

const activity = async (personId: string) =>
  (
    await direct<{ kind: string }[]>`
      select kind from app.person_activity where person_id = ${personId}
        and kind like 'membership%' order by occurred_at, id
    `
  ).map((row) => row.kind);

const staffAdd = (
  scope: Scope,
  personId: string,
  planId: string,
  over: { status?: "active" | "pending"; startsOn?: string } = {},
) =>
  run(scope, (tx) =>
    createMembershipIn(tx, deps, {
      actorUserId: ACTOR,
      now: NOW,
      today: TODAY,
      personId,
      planId,
      startsOn: over.startsOn ?? TODAY,
      status: over.status ?? "active",
      notes: "staffnote",
    }),
  );

const inactivate = (scope: Scope, id: string) =>
  run(scope, (tx) =>
    setMembershipStatusIn(tx, {
      actorUserId: ACTOR,
      now: NOW,
      today: TODAY,
      id,
      status: "inactive",
    }),
  );

const contact = (scope: Scope, email: string) =>
  adult(direct, scope, sealer, { email, given: "Known", family: "Contact" });

/** A monthly plan joined and paid with a repeat: one membership, from today. */
async function repeating() {
  const scope = await makeScope(direct);
  const planId = await monthly(scope);
  const details = someone();
  const opened = await open(scope, planId, details);
  const subscriptionId = sub();
  await pay(scope, opened, subscriptionId);
  const [membership] = await memberships(scope);
  return { scope, planId, details, opened, subscriptionId, membership: membership! };
}

describe("quoting and opening a request", () => {
  it("prices from the plan, starting today for Monthly and up to a year ahead for Annual", async () => {
    const scope = await makeScope(direct);
    const month = await monthly(scope);
    const year = await addPlan(scope, { partYearPrice: true, termStartMonth: 7 });
    const quote = (planId: string, startsOn?: string) =>
      run(scope, (tx) => quoteJoinIn(tx, { planId, startsOn, today: TODAY }));

    expect(await quote(month, "2027-09-01")).toMatchObject({
      startsOn: TODAY,
      endsOn: "2027-04-09",
      amountCents: 1000,
    });
    expect(await quote(year, "2027-04-01")).toMatchObject({
      startsOn: "2027-04-01",
      endsOn: "2027-06-30",
      renewalDate: "2027-07-01",
      amountCents: 3000,
    });
    expect((await quote(year, "2028-03-10")).startsOn).toBe("2028-03-10");
    for (const bad of [undefined, "2027-03-09", "2028-03-11", "soon"]) {
      await expect(quote(year, bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(quote(await addPlan(scope, { status: "draft" }), TODAY)).rejects.toMatchObject({
      code: "plan_unavailable",
    });
  });

  it("writes a waiting request with the details sealed, after its payment", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    await direct`
      insert into app.membership_settings (org_id, community_id, prices_include_gst)
      values (${scope.orgId}, ${scope.communityId}, true)
      on conflict (org_id, community_id) do update set prices_include_gst = true
    `;
    const details = someone({ email: "sentinelmail@example.org" });
    const opened = await open(scope, planId, details);

    const row = (await requestRow(opened.requestId))!;
    expect(row).toMatchObject({
      state: "waiting",
      payment_id: opened.paymentId,
      amount_cents: 12000,
      starts_on: TODAY,
      ends_on: "2028-03-09",
      gst_included: true,
      membership_id: null,
      receipt_status: null,
    });
    const text = stored(row);
    expect(row.name).toBeInstanceOf(Buffer);
    for (const sentinel of [
      "Sentinelgiven",
      "Sentinelfamily",
      "sentinelmail",
      "0400000000",
      "sentinelnote",
    ]) {
      expect(leaks(text, sentinel)).toBe(false);
    }
  });
});

describe("saving without online payment", () => {
  const join = (scope: Scope, planId: string, details = someone()) =>
    run(scope, (tx) =>
      joinWithoutPaymentIn(tx, { sealer, now: () => NOW, resolveContact }, scope, {
        planId,
        startsOn: TODAY,
        today: TODAY,
        details,
      }),
    );
  const attention = (scope: Scope) => direct<
    { attention_reason: string; payment_id: string | null; state: string }[]
  >`
    select attention_reason, payment_id, state from app.membership_payments
    where community_id = ${scope.communityId}
  `;

  it("adds a Pending member with their notes, and sends nothing", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const answer = await join(scope, planId);
    expect(answer.quote).toMatchObject({ amountCents: 12000, startsOn: TODAY });

    const [member] = await memberships(scope);
    expect(member!.status).toBe("pending");
    const detail = await run(scope, (tx) =>
      readMembershipIn(tx, deps, { id: member!.id, today: TODAY }),
    );
    expect(detail!.notes).toBe("sentinelnote");
    expect(await emails(scope)).toEqual([]);
    expect(await attention(scope)).toEqual([]);
    expect(await activity(member!.person_id)).toEqual(["membership_added"]);
  });

  it("answers the same for a stranger, a member and a payer nobody can be matched to", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const details = someone();
    const personId = await contact(scope, details.email);
    await staffAdd(scope, personId, planId);
    const known = await join(scope, planId, details);
    const stranger = await join(scope, planId);
    const hidden = someone();
    await setHidden(direct, await contact(scope, hidden.email), true);
    const nobody = await join(scope, planId, hidden);

    expect(known).toEqual(stranger);
    expect(nobody).toEqual(stranger);
    expect(
      (await attention(scope)).map((row) => [row.state, row.attention_reason, row.payment_id]),
    ).toEqual([
      ["attention", "already_has_plan", null],
      ["attention", "no_single_contact", null],
    ]);
    expect(await memberships(scope)).toHaveLength(2);
  });

  it("counts Pending and Expired as having the plan, and not Inactive", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const pending = someone();
    const expired = someone();
    const inactive = someone();
    await staffAdd(scope, await contact(scope, pending.email), planId, { status: "pending" });
    await staffAdd(scope, await contact(scope, expired.email), planId, {
      startsOn: "2025-01-01",
    });
    const gone = await staffAdd(scope, await contact(scope, inactive.email), planId);
    await inactivate(scope, gone.id);

    await join(scope, planId, pending);
    await join(scope, planId, expired);
    expect(await attention(scope)).toHaveLength(2);
    await join(scope, planId, inactive);
    expect(await attention(scope)).toHaveLength(2);
    expect(await memberships(scope)).toHaveLength(4);
  });
});

describe("a paid request", () => {
  it("makes an Active member with what they saw, whatever happened to the plan", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope, { name: "Friends" });
    const changedPlan = await addPlan(scope);
    const opened = await open(scope, planId);
    const other = await open(scope, changedPlan);
    await changePlan(scope, planId, { name: "Friends", priceCents: 99900, status: "draft" });
    await run(scope, (tx) => deletePlanIn(tx, { actorUserId: ACTOR, now: NOW, id: changedPlan }));
    await pay(scope, opened);
    await pay(scope, other);

    const [member] = await memberships(scope);
    expect(member!.status).toBe("active");
    const [term] = await terms(member!.id);
    expect(term).toMatchObject({
      starts_on: TODAY,
      ends_on: "2028-03-09",
      amount_cents: 12000,
      plan_name: "Friends",
    });
    expect(await activity(member!.person_id)).toEqual(["membership_added"]);
    expect((await emails(scope)).map((email) => email.kind)).toEqual(["welcome", "welcome"]);
    expect(await requestRow(opened.requestId)).toMatchObject({
      state: "done",
      membership_id: member!.id,
      term_id: term!.id,
      invoice_number: 1,
      phone: null,
      notes: null,
      receipt_status: "pending",
      receipt_next_at: NOW.getTime(),
    });
  });

  it("is told twice and makes one member", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await addPlan(scope));
    await pay(scope, opened);
    await pay(scope, opened);
    expect(await memberships(scope)).toHaveLength(1);
    expect(await emails(scope)).toHaveLength(1);
  });

  it("goes to Needs attention when there is no single contact, or the name is refused", async () => {
    const scope = await makeScope(direct);
    const planId = await monthly(scope);
    const none = await open(scope, planId);
    await pay(scope, none, sub(), portWith({ resolveContact: async () => null }));
    const refused = await open(scope, planId);
    await pay(
      scope,
      refused,
      null,
      portWith({
        resolveContact: async () => {
          throw new PeopleError("invalid_name");
        },
      }),
    );
    const child = await open(scope, planId);
    const childId = await minor(direct, scope);
    await pay(scope, child, null, portWith({ resolveContact: async () => childId }));

    for (const opened of [none, refused, child]) {
      expect(await requestRow(opened.requestId)).toMatchObject({
        state: "attention",
        attention_reason: "no_single_contact",
        membership_id: null,
        receipt_status: null,
      });
    }
    expect(await memberships(scope)).toEqual([]);
    const [repeat] = await repeats(scope);
    expect(repeat).toMatchObject({ membership_id: null, cancel_requested_at: null });
  });

  it("matches nobody when the contact was hidden after the form was sent", async () => {
    const scope = await makeScope(direct);
    const details = someone();
    const personId = await contact(scope, details.email);
    const opened = await open(scope, await addPlan(scope), details);
    await setHidden(direct, personId, true);
    await pay(scope, opened);
    expect(await requestRow(opened.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "no_single_contact",
    });
    expect(await memberships(scope)).toEqual([]);
  });

  it("marks the repeat of a contact hidden between resolving and linking", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    await pay(
      scope,
      opened,
      sub(),
      portWith({
        resolveContact: async (tx, input) => {
          const personId = (await resolveContact(tx, input))!;
          await setHidden(direct, personId, true);
          return personId;
        },
      }),
    );
    expect(await requestRow(opened.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "no_single_contact",
    });
    const [repeat] = await repeats(scope);
    expect(repeat!.cancel_requested_at).not.toBeNull();
  });

  it("marks a repeat that is linked to the membership of a hidden contact", async () => {
    const { scope, planId } = await repeating();
    const personId = await adult(direct, scope, sealer);
    const hidden = await staffAdd(scope, personId, planId);
    await setHidden(direct, personId, true);
    const subscriptionId = sub();
    const opened = await open(scope, planId);
    await changed(scope, subscriptionId, { requestId: opened.requestId });
    const [row] = await direct<{ id: string }[]>`
      select id::text as id from app.membership_subscriptions
      where provider_subscription_id = ${subscriptionId}
    `;
    await run(scope, (tx) => linkRepeatIn(tx, { id: row!.id, membershipId: hidden.id, now: NOW }));
    const linked = (await repeats(scope)).find(
      (repeat) => repeat.provider_subscription_id === subscriptionId,
    )!;
    expect(linked.membership_id).toBe(hidden.id);
    expect(linked.cancel_requested_at).not.toBeNull();
  });

  it("throws what a later try may mend, and names nobody", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await addPlan(scope));
    await expect(
      pay(
        scope,
        opened,
        null,
        portWith({
          resolveContact: async () => {
            throw new Error("database is away");
          },
        }),
      ),
    ).rejects.toThrow("database is away");
    expect(await requestRow(opened.requestId)).toMatchObject({ state: "waiting" });
    await expect(
      run(scope, (tx) => port.paid(tx, scope, { ...event(opened), requestId: newId() })),
    ).rejects.toMatchObject({ message: "not_found" });
  });

  it.each([
    ["Active", "2027-03-01", "2028-03-01", "2028-02-29"],
    ["Expired", "2025-01-01", TODAY, "2025-12-31"],
  ])(
    "renews the plan the person already has, %s",
    async (_state, staffStart, nextStart, lastEnd) => {
      const scope = await makeScope(direct);
      const planId = await addPlan(scope);
      const details = someone();
      const personId = await contact(scope, details.email);
      const before = await staffAdd(scope, personId, planId, { startsOn: staffStart });
      const opened = await open(scope, planId, details);
      await changePlan(scope, planId, { priceCents: 99900 });
      await pay(scope, opened);

      expect(await memberships(scope)).toHaveLength(1);
      const all = await terms(before.id);
      expect(all[0]!.ends_on).toBe(lastEnd);
      const next = all[1]!;
      expect(next).toMatchObject({ starts_on: nextStart, amount_cents: 12000 });
      expect(await requestRow(opened.requestId)).toMatchObject({
        state: "done",
        membership_id: before.id,
        term_id: next.id,
        starts_on: next.starts_on,
        ends_on: next.ends_on,
        receipt_status: "pending",
      });
      expect(await activity(personId)).toEqual(["membership_added", "membership_renewed"]);
      expect(await emails(scope)).toEqual([]);
      const detail = await run(scope, (tx) =>
        readMembershipIn(tx, deps, { id: before.id, today: TODAY }),
      );
      expect(detail!.notes).toBe("staffnote");
    },
  );

  it("starts a renewal on the date asked for when that is later", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const details = someone();
    const before = await staffAdd(scope, await contact(scope, details.email), planId, {
      startsOn: "2026-04-01",
    });
    const opened = await open(scope, planId, details, { startsOn: "2027-06-01" });
    await pay(scope, opened);
    expect((await terms(before.id))[1]).toMatchObject({ starts_on: "2027-06-01" });
  });

  it.each([
    ["Pending", { status: "pending" as const }],
    ["Inactive", { inactive: true }],
    ["waiting for a term that hasn't started", { startsOn: "2027-05-01" }],
    ["on a part-year price", { partYear: true }],
    ["priced part-year, the plan changed since", { partYear: true, changedAfter: true }],
  ])("goes to Needs attention for a member who is %s", async (_case, setup) => {
    const scope = await makeScope(direct);
    const partYear = "partYear" in setup;
    const planId = await addPlan(scope, partYear ? { partYearPrice: true, termStartMonth: 7 } : {});
    const details = someone();
    const before = await staffAdd(scope, await contact(scope, details.email), planId, {
      ...("status" in setup ? { status: setup.status } : {}),
      ...("startsOn" in setup ? { startsOn: setup.startsOn } : {}),
    });
    if ("inactive" in setup) {
      await inactivate(scope, before.id);
    }
    const opened = await open(scope, planId, details);
    if ("changedAfter" in setup) {
      await changePlan(scope, planId, {});
    }
    await pay(scope, opened);
    expect(await requestRow(opened.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "already_has_plan",
      membership_id: null,
    });
    expect(await terms(before.id)).toHaveLength(1);
    expect(await memberships(scope)).toHaveLength(1);
  });

  it("cancels a second repeat at once and adds no term", async () => {
    const { scope, planId, details, membership } = await repeating();
    const second = await open(scope, planId, details);
    const subscriptionId = sub();
    await pay(scope, second, subscriptionId);

    expect(await requestRow(second.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "second_repeat",
      term_id: null,
    });
    expect(await terms(membership.id)).toHaveLength(1);
    const added = (await repeats(scope)).find(
      (repeat) => repeat.provider_subscription_id === subscriptionId,
    )!;
    expect(added.cancel_requested_at).not.toBeNull();
    expect((await repeats(scope)).filter((r) => r.cancel_requested_at === null)).toHaveLength(1);
  });

  it("holds an amount that differs, with no contact looked for", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    let asked = 0;
    const counting = portWith({
      resolveContact: async () => {
        asked += 1;
        return null;
      },
    });
    const subscriptionId = sub();
    for (let time = 0; time < 2; time += 1) {
      await run(scope, (tx) =>
        counting.amountDiffers(tx, scope, {
          ...event(opened, subscriptionId),
          amountCents: 5,
        }),
      );
    }
    expect(asked).toBe(0);
    expect(await requestRow(opened.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "amount_differs",
    });
    expect(await repeats(scope)).toHaveLength(1);
    expect((await repeats(scope))[0]!.membership_id).toBeNull();
    expect(await memberships(scope)).toEqual([]);
  });

  it.each([
    ["once", false],
    ["repeating", true],
  ])("makes one membership of two sessions for one person, both paid, %s", async (_c, isSub) => {
    const scope = await makeScope(direct);
    const planId = isSub ? await monthly(scope) : await addPlan(scope);
    const details = someone();
    await contact(scope, details.email);
    const first = await open(scope, planId, details);
    const second = await open(scope, planId, details);
    await Promise.all([
      pay(scope, first, isSub ? sub() : null),
      pay(scope, second, isSub ? sub() : null),
    ]);

    const [member, ...others] = await memberships(scope);
    expect(others).toEqual([]);
    const rows = [await requestRow(first.requestId), await requestRow(second.requestId)];
    expect(await terms(member!.id)).toHaveLength(isSub ? 1 : 2);
    expect(rows.map((row) => row!.attention_reason).sort()).toEqual(
      isSub ? [null, "second_repeat"].sort() : [null, null],
    );
    const live = (await repeats(scope)).filter((r) => r.cancel_requested_at === null);
    expect(live).toHaveLength(isSub ? 1 : 0);
  });

  it("makes one member of one request told twice at once, and of a new email twice", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const opened = await open(scope, planId);
    await Promise.all([pay(scope, opened), pay(scope, opened)]);
    expect(await memberships(scope)).toHaveLength(1);
    const details = someone();
    const a = await open(scope, planId, details);
    const b = await open(scope, planId, details);
    await Promise.all([pay(scope, a), pay(scope, b)]);
    expect(await memberships(scope)).toHaveLength(2);
  });

  it("cannot deadlock with a staff write when making the contact writes an audit row", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const personId = await adult(direct, scope, sealer);
    const opened = await open(scope, planId);
    let staff: Promise<unknown> = Promise.resolve();
    await pay(
      scope,
      opened,
      null,
      portWith({
        resolveContact: async (tx, input) => {
          await appendAuditEvent(tx, {
            actorKind: "system",
            actorId: null,
            action: MEMBERSHIP_AUDIT.created,
            purpose: MEMBERSHIP_AUDIT.created,
            targetIds: [],
          });
          staff = staffAdd(scope, personId, planId);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return resolveContact(tx, input);
        },
      }),
    );
    await staff;
    expect(await memberships(scope)).toHaveLength(2);
  });
});

describe("a repeat's own events", () => {
  it.each([
    ["before", true],
    ["after", false],
  ])("make one row when the change comes %s the payment", async (_order, before) => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    const subscriptionId = sub();
    const next = new Date("2027-04-10T00:00:00Z");
    const change = () =>
      changed(scope, subscriptionId, { requestId: opened.requestId, nextPaymentAt: next });
    if (before) {
      await change();
      await change();
      await pay(scope, opened, subscriptionId);
    } else {
      await pay(scope, opened, subscriptionId);
      await change();
    }
    const [member] = await memberships(scope);
    const rows = await repeats(scope);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      membership_id: member!.id,
      status: "active",
      next_payment_at: next.getTime(),
      cancel_requested_at: null,
    });
    expect(await requestRow(opened.requestId)).toMatchObject({ state: "done" });
    expect(
      await run(scope, (tx) =>
        port.findRepeat(tx, scope, { subscriptionId, providerAccountId: ACCOUNT }),
      ),
    ).toEqual({ requestId: opened.requestId });
  });

  it("keeps what an event says nothing of, and never revives a cancelled repeat", async () => {
    const { scope, subscriptionId } = await repeating();
    const next = new Date("2027-04-10T00:00:00Z");
    await changed(scope, subscriptionId, { status: "past_due", nextPaymentAt: next });
    await changed(scope, subscriptionId);
    expect((await repeats(scope))[0]).toMatchObject({
      status: "past_due",
      next_payment_at: next.getTime(),
    });
    await changed(scope, subscriptionId, { status: "cancelled", nextPaymentAt: null });
    const cancelledAt = (await repeats(scope))[0]!.cancelled_at;
    await changed(scope, subscriptionId, { status: "active", nextPaymentAt: next });
    await changed(scope, subscriptionId, { status: "cancelled" });
    expect((await repeats(scope))[0]).toMatchObject({
      status: "cancelled",
      cancelled_at: cancelledAt,
      next_payment_at: null,
    });
  });

  it("is cancelled at once when first seen so", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    const subscriptionId = sub();
    await changed(scope, subscriptionId, { requestId: opened.requestId, status: "cancelled" });
    expect((await repeats(scope))[0]!.cancelled_at).toBe(NOW.getTime());
    await pay(scope, opened, subscriptionId);
    expect(await requestRow(opened.requestId)).toMatchObject({ state: "done" });
    expect((await repeats(scope))[0]!.status).toBe("cancelled");
  });

  it("cannot be placed without a request", async () => {
    const scope = await makeScope(direct);
    await expect(changed(scope, sub())).rejects.toMatchObject({ code: "not_found" });
  });

  it("is left out of another community, also without row-level security", async () => {
    const { scope, subscriptionId, opened } = await repeating();
    const other = await makeScope(direct, scope.orgId);
    const find = (at: Scope, account = ACCOUNT) =>
      inScopeWithoutRls(owner, at, (tx) =>
        port.findRepeat(tx, at, { subscriptionId, providerAccountId: account }),
      );
    expect(await find(scope)).toEqual({ requestId: opened.requestId });
    expect(await find(other)).toBeNull();
    expect(await find(scope, "acct_other")).toBeNull();
    await expect(
      inScopeWithoutRls(owner, other, (tx) => port.paid(tx, other, event(opened))),
    ).rejects.toMatchObject({ code: "not_found" });
    const personId = await adult(direct, scope, sealer);
    const planId = await monthly(other);
    const elsewhere = await open(other, planId);
    await pay(other, elsewhere, null, portWith({ resolveContact: async () => personId }));
    expect(await requestRow(elsewhere.requestId)).toMatchObject({
      attention_reason: "no_single_contact",
    });
  });
});

const at = (day: string) => new Date(`${day}T01:00:00Z`);

describe("a later payment of a repeat", () => {
  it("adds the next month, a receipt and Renewed membership, once", async () => {
    const { scope, opened, subscriptionId, membership } = await repeating();
    const requestId = await payAgain(scope, opened, subscriptionId, {
      at: at("2027-04-10"),
      times: 2,
    });
    const all = await terms(membership.id);
    expect(all.map((term) => [term.starts_on, term.ends_on, term.amount_cents])).toEqual([
      [TODAY, "2027-04-09", 1000],
      ["2027-04-10", "2027-05-09", 1000],
    ]);
    const row = (await requestRow(requestId))!;
    expect(row).toMatchObject({
      state: "done",
      membership_id: membership.id,
      term_id: all[1]!.id,
      receipt_status: "pending",
      phone: null,
      notes: null,
    });
    expect(leaks(stored(row), "Sentinelgiven")).toBe(false);
    expect(await activity(membership.person_id)).toEqual([
      "membership_added",
      "membership_renewed",
    ]);
    expect((await emails(scope)).map((email) => email.kind)).toEqual(["welcome"]);
    expect(await repeats(scope)).toHaveLength(1);
  });

  it("passes over a month nobody paid", async () => {
    const { scope, opened, subscriptionId, membership } = await repeating();
    await payAgain(scope, opened, subscriptionId, { at: at("2027-05-20") });
    expect((await terms(membership.id))[1]).toMatchObject({
      starts_on: "2027-05-10",
      ends_on: "2027-06-09",
    });
  });

  it("follows a term staff renewed in the middle", async () => {
    const { scope, planId, opened, subscriptionId, membership } = await repeating();
    await run(scope, async (tx) => {
      const { version } = (await readMembershipIn(tx, deps, {
        id: membership.id,
        today: TODAY,
      }))!;
      await renewMembershipIn(tx, {
        actorUserId: ACTOR,
        now: NOW,
        today: TODAY,
        id: membership.id,
        version,
        planId,
      });
    });
    await payAgain(scope, opened, subscriptionId, { at: at("2027-04-10") });
    expect((await terms(membership.id)).map((term) => term.starts_on)).toEqual([
      TODAY,
      "2027-04-10",
      "2027-05-10",
    ]);
  });

  it("holds an amount that isn't the repeat's", async () => {
    const { scope, opened, subscriptionId, membership } = await repeating();
    const requestId = await payAgain(scope, opened, subscriptionId, { amountCents: 2000 });
    expect(await requestRow(requestId)).toMatchObject({
      state: "attention",
      attention_reason: "amount_differs",
      amount_cents: 2000,
    });
    expect(await terms(membership.id)).toHaveLength(1);
  });

  it("follows a first payment that is still held", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    const subscriptionId = sub();
    await pay(scope, opened, subscriptionId, portWith({ resolveContact: async () => null }));
    const requestId = await payAgain(scope, opened, subscriptionId);
    expect(await requestRow(requestId)).toMatchObject({
      state: "attention",
      attention_reason: "no_single_contact",
    });
  });

  it.each([
    ["deleted", "delete"],
    ["made inactive with its repeat marked", "mark"],
    ["cancelled", "cancel"],
    ["hidden with its contact", "hide"],
  ])("adds no term to a membership that is %s", async (_case, how) => {
    const { scope, opened, subscriptionId, membership } = await repeating();
    if (how === "delete") {
      await run(scope, (tx) => deleteMembershipIn(tx, { actorUserId: ACTOR, id: membership.id }));
    } else if (how === "mark") {
      await inactivate(scope, membership.id);
      await direct`
        update app.membership_subscriptions set cancel_requested_at = now()
        where community_id = ${scope.communityId}
      `;
    } else if (how === "cancel") {
      await changed(scope, subscriptionId, { status: "cancelled" });
    } else {
      // As a staff delete does, its trigger running.
      await direct.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${scope.orgId}, true), set_config('app.community_id', ${scope.communityId}, true)`;
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${membership.person_id}`;
      });
    }
    const requestId = await payAgain(scope, opened, subscriptionId);
    expect(await requestRow(requestId)).toMatchObject({
      state: "attention",
      attention_reason: "membership_gone",
      term_id: null,
    });
    expect(await terms(membership.id)).toHaveLength(how === "delete" ? 0 : 1);
  });

  it("marks the repeat of a contact hidden without its trigger", async () => {
    const { scope, opened, subscriptionId, membership } = await repeating();
    await setHidden(direct, membership.person_id, true);
    await payAgain(scope, opened, subscriptionId);
    expect((await repeats(scope))[0]!.cancel_requested_at).not.toBeNull();
  });

  it("cannot be placed before the first payment is", async () => {
    const scope = await makeScope(direct);
    const opened = await open(scope, await monthly(scope));
    await expect(payAgain(scope, opened, sub())).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("the 3 days' grace", () => {
  /** A repeating member whose only term ended `days` ago, and a member without a repeat. */
  async function ended(days: number) {
    const set = await repeating();
    const plain = await staffAdd(set.scope, await adult(direct, set.scope, sealer), set.planId);
    await direct`
      update app.membership_terms
      set starts_on = ${TODAY}::date - 40, ends_on = ${TODAY}::date - ${days}::int
      where community_id = ${set.scope.communityId}
    `;
    await direct`delete from app.membership_emails where community_id = ${set.scope.communityId}`;
    return { ...set, plain };
  }

  const seen = (scope: Scope) =>
    run(scope, async (tx) => {
      const all = await listMembershipsIn(tx, deps, { today: TODAY });
      const active = await listMembershipsIn(tx, deps, { today: TODAY, status: "active" });
      const expired = await listMembershipsIn(tx, deps, { today: TODAY, status: "expired" });
      const cards = await membershipCardsIn(tx, { today: TODAY, timeZone: "Australia/Sydney" });
      return {
        statuses: all.items.map((item) => item.status).sort(),
        active: active.items.map((item) => item.id),
        expired: expired.items.length,
        cards: [cards.active, cards.monthlyFeesCents],
        members: await activeMemberIds(tx, { today: TODAY }),
        plan: (await listPlansIn(tx, { today: TODAY }))[0]!.activeMembers,
      };
    });

  it("keeps a repeating member Active on the 3rd day, everywhere", async () => {
    const { scope, membership } = await ended(3);
    expect(await seen(scope)).toEqual({
      statuses: ["active", "expired"],
      active: [membership.id],
      expired: 1,
      cards: [1, 1000],
      members: [membership.person_id],
      plan: 1,
    });
    await run(scope, (tx) => findDueEmailsIn(tx, { now: NOW, today: TODAY, queue: true }));
    expect((await emails(scope)).map((email) => email.kind)).toEqual(["expired"]);
    expect(await activity(membership.person_id)).toEqual(["membership_added"]);
  });

  it("ends it on the 4th, with the line and the email, until a payment comes", async () => {
    const { scope, opened, subscriptionId, membership } = await ended(4);
    expect((await seen(scope)).cards).toEqual([0, 0]);
    await run(scope, (tx) => findDueEmailsIn(tx, { now: NOW, today: TODAY, queue: true }));
    expect((await emails(scope)).map((email) => email.kind)).toEqual(["expired", "expired"]);
    expect(await activity(membership.person_id)).toEqual([
      "membership_added",
      "membership_expired",
    ]);
    await payAgain(scope, opened, subscriptionId);
    expect((await seen(scope)).members).toEqual([membership.person_id]);
  });

  it("gives none once the repeat is marked or cancelled", async () => {
    for (const column of ["cancel_requested_at", "cancelled_at"] as const) {
      const { scope } = await ended(1);
      await direct`
        update app.membership_subscriptions
        set ${direct(column)} = now(),
          status = ${column === "cancelled_at" ? "cancelled" : "active"}
        where community_id = ${scope.communityId}
      `;
      expect((await seen(scope)).statuses).toEqual(["expired", "expired"]);
    }
  });

  it("sends a repeating member no renewal email, also one that was waiting", async () => {
    const { scope, membership, plain } = await ended(0);
    const due = () =>
      run(scope, (tx) => findDueEmailsIn(tx, { now: NOW, today: TODAY, queue: true }));
    await due();
    const queued = await direct<{ membership_id: string }[]>`
      select membership_id::text as membership_id from app.membership_emails
      where community_id = ${scope.communityId}
    `;
    expect(queued.map((email) => email.membership_id)).toEqual([plain.id]);
    await direct`
      update app.membership_emails set membership_id = ${membership.id},
        term_id = (select id from app.membership_terms where membership_id = ${membership.id})
      where community_id = ${scope.communityId}
    `;
    await run(scope, async (tx) => {
      const claim = await claimEmailIn(tx, { now: NOW, welcomeOnly: false });
      expect(await prepareEmailIn(tx, { claim: claim!, now: NOW, today: TODAY })).toBeNull();
    });
    expect(await emails(scope)).toEqual([]);
  });
});

describe("erasing what was never paid", () => {
  const NOBODY = { name: null, email: null, phone: null, notes: null };
  const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
  const erase = (scope: Scope) => run(scope, (tx) => eraseUnpaidRequestsIn(tx, scope, NOW));

  it("takes an unpaid request after 7 days, and no other", async () => {
    const scope = await makeScope(direct);
    const other = await makeScope(direct, scope.orgId);
    const planId = await addPlan(scope);
    const old = async (status: string, hours = 169) => {
      const opened = await open(scope, planId, someone(), { now: hoursAgo(hours) });
      await direct`
        update app.payments set status = ${status},
          review_reason = ${status === "review" ? "amount_mismatch" : null}
        where id = ${opened.paymentId}
      `;
      return opened.requestId;
    };
    const gone = [await old("pending"), await old("failed"), await old("expired")];
    const kept = [await old("pending", 167)];
    for (const status of ["paid", "review", "disputed", "dispute_lost"]) {
      kept.push(await old(status, 10_000));
    }
    const done = await open(scope, planId, someone(), { now: hoursAgo(10_000) });
    await pay(scope, done);
    await direct`update app.payments set status = 'failed' where id = ${done.paymentId}`;
    const theirs = await open(other, await addPlan(other), someone(), { now: hoursAgo(200) });

    expect(await erase(scope)).toBe(3);
    for (const id of gone) {
      expect(await requestRow(id)).toMatchObject({ state: "waiting", ...NOBODY });
    }
    for (const id of [...kept, done.requestId, theirs.requestId]) {
      expect((await requestRow(id))!.name).not.toBeNull();
    }
    // What is left is not written again.
    expect(await erase(scope)).toBe(0);
    expect(
      await inScopeWithoutRls(owner, scope, (tx) => eraseUnpaidRequestsIn(tx, scope, NOW)),
    ).toBe(0);
    expect((await requestRow(theirs.requestId))!.name).not.toBeNull();
  });

  /** A request made 8 days ago, never paid and then erased. */
  async function stub(scope: Scope, planId: string, repeatId: string | null = null) {
    const opened = await open(scope, planId, someone(), { now: hoursAgo(192) });
    if (repeatId !== null) {
      // The provider told of the repeat before any money moved.
      await changed(scope, repeatId, { requestId: opened.requestId });
    }
    const before = (await requestRow(opened.requestId))!;
    expect(await erase(scope)).toBe(1);
    return { ...opened, before };
  }

  it("leaves a stub with everything but the person, and no personal data in it", async () => {
    const scope = await makeScope(direct);
    const planId = await monthly(scope);
    const subscriptionId = sub();
    const { requestId, before } = await stub(scope, planId, subscriptionId);
    const after = (await requestRow(requestId))!;
    expect(before.subscription_id).not.toBeNull();
    expect(after).toEqual({ ...before, ...NOBODY });
    const [bytes] = await direct<Record<string, number | null>[]>`
      select octet_length(name) as name, octet_length(email) as email,
        octet_length(phone) as phone, octet_length(notes) as notes
      from app.membership_payments where id = ${requestId}
    `;
    expect(bytes).toEqual(NOBODY);
    const text = stored(after);
    for (const sentinel of ["Sentinel", "sentinel", "@example.org", "0400000000"]) {
      expect(text).not.toContain(sentinel);
    }
    // The return page still says which plan it was.
    expect(await run(scope, (tx) => requestPlanNameIn(tx, requestId))).toBe(before.plan_name);
  });

  it("lists a stub that is paid later, and makes no contact and no member", async () => {
    const scope = await makeScope(direct);
    const planId = await addPlan(scope);
    const late = await stub(scope, planId);
    let asked = 0;
    const resolveContact = async () => {
      asked += 1;
      return null;
    };
    await pay(scope, late, null, portWith({ resolveContact }));

    expect(asked).toBe(0);
    expect(await requestRow(late.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "no_single_contact",
      receipt_status: null,
      ...NOBODY,
    });
    expect(await memberships(scope)).toEqual([]);

    const differs = await stub(scope, planId);
    await direct`
      update app.payments set status = 'review', review_reason = 'amount_mismatch'
      where id = ${differs.paymentId}
    `;
    await run(scope, (tx) => port.amountDiffers(tx, scope, { ...event(differs), amountCents: 1 }));
    expect(await requestRow(differs.requestId)).toMatchObject({
      state: "attention",
      attention_reason: "amount_differs",
      ...NOBODY,
    });
  });

  it("records a paid stub's repeat, unmarked, and lists later payments without details", async () => {
    const scope = await makeScope(direct);
    const planId = await monthly(scope);
    const late = await stub(scope, planId);
    const subscriptionId = sub();
    await pay(scope, late, subscriptionId);
    const second = await payAgain(scope, late, subscriptionId);

    expect(await repeats(scope)).toMatchObject([
      { membership_id: null, status: "active", cancel_requested_at: null },
    ]);
    for (const id of [late.requestId, second]) {
      expect(await requestRow(id)).toMatchObject({
        state: "attention",
        attention_reason: "no_single_contact",
        receipt_status: null,
        ...NOBODY,
      });
    }
  });

  it("finishes a paid stub by staff with no notes and no receipt, then and later", async () => {
    const scope = await makeScope(direct);
    const planId = await monthly(scope);
    const late = await stub(scope, planId);
    const subscriptionId = sub();
    await pay(scope, late, subscriptionId);
    const waiting = await payAgain(scope, late, subscriptionId);
    const personId = await adult(direct, scope, sealer, { given: "Found", family: "Byname" });
    await run(scope, (tx) =>
      resolveRequestIn(tx, deps, scope, {
        actorUserId: ACTOR,
        now: NOW,
        today: TODAY,
        timeZone: "Australia/Sydney",
        id: late.requestId,
        personId,
      }),
    );
    const [membership] = await memberships(scope);
    expect(membership).toMatchObject({ person_id: personId, status: "active", notes: null });
    const next = await payAgain(scope, late, subscriptionId);

    for (const id of [late.requestId, waiting, next]) {
      expect(await requestRow(id)).toMatchObject({
        state: "done",
        membership_id: membership!.id,
        receipt_status: null,
        receipt_next_at: null,
        ...NOBODY,
      });
    }
  });
});

describe("the public list of plans", () => {
  it("gives published plans only, by the columns named", async () => {
    const scope = await makeScope(direct);
    const shown = await addPlan(scope, {
      name: "Friends",
      description: "For all",
      features: ["Newsletter"],
    });
    await addPlan(scope, { name: "Draftsentinel", status: "draft" });
    const deleted = await addPlan(scope, { name: "Deletedsentinel" });
    await run(scope, (tx) => deletePlanIn(tx, { actorUserId: ACTOR, now: NOW, id: deleted }));
    await staffAdd(scope, await adult(direct, scope, sealer, { given: "Membersentinel" }), shown);
    const other = await makeScope(direct, scope.orgId);
    await addPlan(other);

    const list = await inScopeWithoutRls(owner, scope, (tx) => publishedPlansIn(tx));
    expect(list).toEqual([
      {
        id: shown,
        name: "Friends",
        type: "annual",
        priceCents: 12000,
        termStartMonth: null,
        partYearPrice: false,
        description: "For all",
        features: ["Newsletter"],
      },
    ]);
    expect(JSON.stringify(list)).not.toContain("sentinel");
  });
});
