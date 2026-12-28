import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createMembershipIn,
  createPlanIn,
  hourIn,
  listEmailsIn,
  parsePlan,
  removeEmailsIn,
  renewMembershipIn,
  saveTemplateIn,
  setMembershipStatusIn,
  todayIn,
} from "@community-hub/membership";
import { createPerson, updatePerson } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { MembershipMail, MembershipMessage } from "./mail/ses-membership.js";
import { sendDueMembershipEmails } from "./membership-email-timer.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type Scope } from "./test-support/forms-public-harness.js";

// Task 5 of the membership plan: the email pass over real Postgres through the roles, with a mail
// fake. Everything here is synthetic.

const PORT = 18798;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => createLocalKmsPort(),
};

const SYDNEY = "Australia/Sydney";
const ACTOR = newId();
const HOUR = 3_600_000;

function addDays(date: string, days: number): string {
  const time = new Date(`${date}T00:00:00Z`);
  time.setUTCDate(time.getUTCDate() + days);
  return time.toISOString().slice(0, 10);
}

/** The instant at which it is `hour`:00 on `day` in Sydney. */
function at(day: string, hour: number): Date {
  const start = Date.parse(`${addDays(day, -1)}T00:00:00Z`);
  for (let i = 0; i < 72; i += 1) {
    const instant = new Date(start + i * HOUR);
    if (todayIn(instant, SYDNEY) === day && hourIn(instant, SYDNEY) === hour) {
      return instant;
    }
  }
  throw new Error("no such hour");
}

// The database lists a community by its own clock, so the fixed clock stays near the real day.
const DAY = addDays(todayIn(new Date(), SYDNEY), -1);
const NOON = at(DAY, 12);
const later = (ms: number) => new Date(NOON.getTime() + ms);
const minutes = (n: number) => later(n * 60_000);

describe("the membership email pass", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: never;
  let scope: Scope;
  let planId: string;
  let sent: MembershipMessage[];
  let logged: unknown[];
  let held: boolean;
  let counted: number;
  let seq = 0;

  const sealer = () => createMembershipsSealer({ kms: () => t.kms, keyArn: arn() });
  const brake = { holds: async () => held, sent: () => void (counted += 1) };
  const mail: MembershipMail = { send: async (message) => void sent.push(message) };

  async function world(label: string, entitled = true): Promise<Scope> {
    const made = await t.h.newWorld(label);
    if (entitled) {
      await entitle(made.scope);
    }
    return made.scope;
  }

  async function entitle(where: Scope) {
    const planKey = `synth_memmail_${where.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.membership", limit: null },
        { key: "people.directory", limit: null },
      ],
    });
    await assignPlan(t.platform, { organisationId: where.orgId, planKey, now: CLOCK });
  }

  async function newPlan(where: Scope): Promise<string> {
    seq += 1;
    const fields = parsePlan({
      name: `Friends ${"abcdefghij"[seq % 10]}${"abcdefghij"[Math.floor(seq / 10) % 10]}`,
      type: "annual",
      priceCents: 5000,
      partYearPrice: false,
      status: "published",
    });
    return (
      await t.inScope(where, (tx) => createPlanIn(tx, { actorUserId: ACTOR, now: NOON, fields }))
    ).id;
  }

  interface Member {
    where?: Scope;
    planId?: string;
    /** The last day of the term, in days from the pass day. */
    endsIn?: number;
    /** How many days the term covers. */
    length?: number;
    email?: string | null;
    name?: string;
    status?: "active" | "pending";
    welcome?: boolean;
    now?: Date;
  }

  async function member(options: Member = {}) {
    const where = options.where ?? scope;
    seq += 1;
    const email = options.email === undefined ? `member${seq}@example.com` : options.email;
    const now = options.now ?? NOON;
    const plan = options.planId ?? (where === scope ? planId : await newPlan(where));
    const made = await t.inScope(where, async (tx) => {
      const person = await createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: options.name ?? "Alex",
        familyName: `Member${seq}`,
        email,
        phone: null,
        actorUserId: null,
      });
      const added = await createMembershipIn(
        tx,
        { sealer: sealer() },
        {
          actorUserId: ACTOR,
          now,
          today: todayIn(now, SYDNEY),
          personId: person.personId,
          planId: plan,
          startsOn: todayIn(now, SYDNEY),
          status: options.status ?? "active",
          notes: null,
          sendWelcome: options.welcome ?? false,
        },
      );
      return { ...added, personId: person.personId };
    });
    if (options.endsIn !== undefined) {
      const endsOn = addDays(DAY, options.endsIn);
      await term(made.termId, addDays(endsOn, 1 - (options.length ?? 365)), endsOn);
    }
    return { ...made, email, planId: plan };
  }

  async function term(termId: string, startsOn: string, endsOn: string) {
    await t.direct`
      update app.membership_terms
      set starts_on = ${startsOn}::date, ends_on = ${endsOn}::date, expired_noted_at = null
      where id = ${termId}
    `;
  }

  async function lines(membershipId: string) {
    return t.direct<{ kind: string; status: string; reason: string | null; attempts: number }[]>`
      select kind, status, reason, attempts from app.membership_emails
      where membership_id = ${membershipId} order by created_at, kind
    `;
  }

  const activity = async (personId: string) =>
    (
      await t.direct<{ kind: string }[]>`
        select kind from app.person_activity
        where person_id = ${personId} and kind = 'membership_expired'
      `
    ).length;

  const status = (
    id: string,
    to: "active" | "inactive",
    sendWelcome = false,
    where: Scope = scope,
  ) =>
    t.inScope(where, (tx) =>
      setMembershipStatusIn(tx, {
        actorUserId: ACTOR,
        now: NOON,
        today: DAY,
        id,
        status: to,
        sendWelcome,
      }),
    );

  const template = (kind: "welcome" | "renewal" | "expired", over: Record<string, unknown> = {}) =>
    t.inScope(scope, (tx) =>
      saveTemplateIn(tx, {
        actorUserId: ACTOR,
        communityId: scope.communityId,
        kind,
        enabled: true,
        subject: "Subject",
        body: "Dear {{member_name}}",
        ...over,
      }),
    );

  function pass(
    now: Date = NOON,
    options: {
      send?: MembershipMail["send"];
      off?: boolean;
      pageSize?: number;
      perCommunity?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ): Promise<boolean> {
    return sendDueMembershipEmails({
      checkout,
      kms: t.kms,
      keyArn: arn(),
      now: () => now,
      mail: options.off === true ? undefined : options.send ? { send: options.send } : mail,
      brake,
      mailPerSecond: 1,
      sleep: options.sleep ?? (async () => {}),
      log: (message, fields) => logged.push({ message, ...fields }),
      ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
      ...(options.perCommunity === undefined ? {} : { perCommunity: options.perCommunity }),
    });
  }

  const to = () => sent.map((message) => message.to).sort();

  async function profile(fields: {
    generalEmail?: string | null;
    mailingAddress?: string | null;
    timeZone?: string;
  }) {
    await t.direct`delete from app.community_profiles where community_id = ${scope.communityId}`;
    await t.direct`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone, general_email, mailing_address, version, updated_at, updated_by_user_id)
      values (${scope.orgId}, ${scope.communityId}, 'Sample Parish', ${fields.timeZone ?? SYDNEY}, ${fields.generalEmail ?? null}, ${fields.mailingAddress ?? null}, 1, now(), ${newId()})
    `;
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
    scope = await world("memmail");
    planId = await newPlan(scope);
  }, 300_000);

  beforeEach(async () => {
    // Other files' join requests and repeats would list their communities in the pass too.
    await t.direct`delete from app.membership_payments`;
    await t.direct`delete from app.membership_subscriptions`;
    await t.direct`delete from app.membership_emails`;
    await t.direct`delete from app.membership_terms`;
    await t.direct`delete from app.memberships`;
    await t.direct`delete from app.membership_settings`;
    await t.direct`delete from app.community_profiles where community_id = ${scope.communityId}`;
    sent = [];
    logged = [];
    held = false;
    counted = 0;
  });

  afterAll(async () => {
    await t?.stop();
  });

  it.each([
    [31, 365, []],
    [30, 365, ["renewal"]],
    [0, 365, ["renewal"]],
    [6, 60, []],
    [5, 60, ["renewal"]],
    [30, 61, ["renewal"]],
    [-1, 365, ["expired"]],
    [-7, 365, ["expired"]],
    [-8, 365, []],
  ])("a term ending in %i days, %i long, gets %j", async (endsIn, length, kinds) => {
    const made = await member({ endsIn, length });
    await pass();
    expect((await lines(made.id)).map((line) => line.kind)).toEqual(kinds);
    expect(sent).toHaveLength(kinds.length);
    expect(await activity(made.personId)).toBe(kinds.includes("expired") ? 1 : 0);
  });

  it("sends each kind once for a term, over two passes and two timers at once", async () => {
    const renewal = await member({ endsIn: 10 });
    const expired = await member({ endsIn: -2 });
    const welcome = await member({ welcome: true });
    await Promise.all([pass(), pass()]);
    await pass(minutes(20));
    await pass(at(addDays(DAY, 1), 12));
    expect(to()).toEqual([renewal.email, expired.email, welcome.email].sort());
    expect(await activity(expired.personId)).toBe(1);
    for (const made of [renewal, expired, welcome]) {
      expect(await lines(made.id)).toHaveLength(1);
    }
  });

  it("does not send again after an edited term or a line removed from the log", async () => {
    const made = await member({ endsIn: 10 });
    await pass();
    await term(made.termId, addDays(DAY, -300), addDays(DAY, 8));
    await pass(minutes(20));
    const listed = await t.inScope(scope, (tx) => listEmailsIn(tx, { sealer: sealer() }, {}));
    expect(listed.sent).toBe(1);
    await t.inScope(scope, (tx) =>
      removeEmailsIn(tx, { actorUserId: ACTOR, now: NOON, ids: [listed.items[0]!.id] }),
    );
    await pass(minutes(40));
    expect(sent).toHaveLength(1);
    const after = await t.inScope(scope, (tx) => listEmailsIn(tx, { sealer: sealer() }, {}));
    expect(after).toMatchObject({ items: [], sent: 0 });
  });

  it("never sends a waiting line that staff removed", async () => {
    held = true;
    const made = await member({ endsIn: 10 });
    await pass();
    const [line] = (await t.inScope(scope, (tx) => listEmailsIn(tx, { sealer: sealer() }, {})))
      .items;
    expect(line).toMatchObject({ status: "waiting", email: made.email });
    await t.inScope(scope, (tx) =>
      removeEmailsIn(tx, { actorUserId: ACTOR, now: NOON, ids: [line!.id] }),
    );
    held = false;
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(made.id)).toMatchObject([{ status: "not_sent", reason: "switched_off" }]);
  });

  it("waits an edited term's email until its new day", async () => {
    held = true;
    const made = await member({ endsIn: 10 });
    await pass();
    await term(made.termId, addDays(DAY, -100), addDays(DAY, 31));
    held = false;
    await pass();
    expect(await lines(made.id)).toEqual([]);
    await pass(at(addDays(DAY, 1), 12));
    expect(sent).toHaveLength(1);
  });

  it("gets neither email for a renewed term, and none while Pending or Inactive", async () => {
    held = true;
    const renewed = await member({ endsIn: 10 });
    const inactive = await member({ endsIn: 10 });
    await pass();
    await t.inScope(scope, (tx) =>
      renewMembershipIn(tx, {
        actorUserId: ACTOR,
        now: NOON,
        today: DAY,
        id: renewed.id,
        version: 1,
        planId,
      }),
    );
    await status(inactive.id, "inactive");
    const already = await member({ endsIn: 10 });
    await status(already.id, "inactive");
    const pending = await member({ endsIn: -2, status: "pending" });
    held = false;
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(renewed.id)).toMatchObject([{ status: "not_sent", reason: "too_late" }]);
    expect(await lines(inactive.id)).toMatchObject([
      { status: "not_sent", reason: "switched_off" },
    ]);
    expect(await lines(already.id)).toEqual([]);
    expect(await lines(pending.id)).toEqual([]);
    expect(await activity(pending.personId)).toBe(0);
  });

  it("says why it sends nothing: inactive contact, no address, hidden contact", async () => {
    const inactive = await member({ endsIn: 10 });
    await t.direct`update app.persons set status = 'inactive' where id = ${inactive.personId}`;
    const bare = await member({ endsIn: -1, email: null });
    held = true;
    const gone = await member({ welcome: true });
    const hidden = await member({ endsIn: -1 });
    for (const made of [gone, hidden]) {
      await t.direct.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid where id = ${made.personId}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
    }
    held = false;
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(inactive.id)).toMatchObject([
      { status: "not_sent", reason: "contact_unavailable" },
    ]);
    expect(await lines(bare.id)).toMatchObject([{ status: "not_sent", reason: "no_address" }]);
    expect(await activity(bare.personId)).toBe(1);
    expect(await lines(gone.id)).toMatchObject([
      { status: "not_sent", reason: "contact_unavailable" },
    ]);
    // Hidden before the expiry was noted: nothing is written until it is restored.
    expect(await lines(hidden.id)).toEqual([]);
    expect(await activity(hidden.personId)).toBe(0);
  });

  it("sends nothing for a switched-off template, and nothing for a member's own switch", async () => {
    await template("renewal", { enabled: false });
    const off = await member({ endsIn: 10 });
    const quiet = await member({ endsIn: 10 });
    const lapsed = await member({ endsIn: -1 });
    await t.direct`update app.memberships set emails_enabled = false where id = any(${[quiet.id, lapsed.id]}::uuid[])`;
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(off.id)).toMatchObject([{ status: "not_sent", reason: "switched_off" }]);
    expect(await lines(quiet.id)).toEqual([]);
    expect(await lines(lapsed.id)).toEqual([]);
    expect(await activity(lapsed.personId)).toBe(1);
  });

  it("stops an email already waiting when the member's switch goes off", async () => {
    held = true;
    const made = await member({ welcome: true });
    await t.direct`update app.memberships set emails_enabled = false where id = ${made.id}`;
    held = false;
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(made.id)).toMatchObject([{ status: "not_sent", reason: "switched_off" }]);
  });

  it("uses the edited words, fills each once, and closes with how to stop", async () => {
    await profile({
      generalEmail: "office@parish.example.com",
      mailingAddress: "1 Sample Street",
    });
    await template("welcome", {
      subject: "Hello {{member_name}}",
      body: "{{member_name}} {{membership_number}}",
    });
    const made = await member({ welcome: true, name: "{{membership_number}} <b>" });
    await pass();
    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message).toMatchObject({
      to: made.email,
      fromName: "Sample Parish",
      replyTo: "office@parish.example.com",
    });
    expect(message!.subject).toMatch(/^Hello \{\{membership_number\}\} <b> Member\d+$/);
    expect(message!.text).toMatch(/^\{\{membership_number\}\} <b> Member\d+ MEM\d{6}\n/);
    expect(message!.text).toContain("\n\n--\nSample Parish\n1 Sample Street\n\n");
    expect(message!.text).toContain("To stop emails about your membership, reply to this email.");
  });

  it("says to contact the community where a reply reaches nobody", async () => {
    await profile({});
    await member({ welcome: true });
    await pass();
    expect(sent[0]).toMatchObject({ replyTo: null });
    expect(sent[0]!.text).toContain("To stop emails about your membership, contact the community.");
  });

  it("reads the address just before sending", async () => {
    held = true;
    const made = await member({ welcome: true });
    await pass();
    await t.inScope(scope, (tx) =>
      updatePerson(tx, t.kms, arn(), {
        personId: made.personId,
        version: 1,
        changes: { email: "changed@example.com" },
        actorUserId: ACTOR,
        now: NOON,
      }),
    );
    held = false;
    await pass();
    expect(to()).toEqual(["changed@example.com"]);
  });

  it("sends a welcome at any hour, and the other two from 8:00 in the community's zone", async () => {
    const renewal = await member({ endsIn: 10 });
    const expired = await member({ endsIn: -1 });
    const welcome = await member({ welcome: true, now: at(DAY, 3) });
    await pass(at(DAY, 7));
    expect(to()).toEqual([welcome.email]);
    expect(await activity(expired.personId)).toBe(0);
    const evening = await member({ welcome: true, now: new Date(`${DAY}T21:00:00Z`) });
    await pass(new Date(`${DAY}T21:00:00Z`));
    expect(to()).toContain(evening.email);
    await pass(at(DAY, 8));
    expect(to()).toContain(renewal.email);
    expect(to()).toContain(expired.email);
  });

  it("counts days by the community's day: at 22:00 UTC Sydney is on the next one", async () => {
    const made = await member({ endsIn: 31 });
    await pass(new Date(`${addDays(DAY, -1)}T12:00:00Z`));
    expect(await lines(made.id)).toEqual([]);
    await pass(new Date(`${DAY}T22:00:00Z`));
    expect(to()).toEqual([made.email]);
  });

  it("does not send a welcome more than 48 hours old", async () => {
    held = true;
    const old = await member({ welcome: true });
    held = false;
    await pass(later(48 * HOUR + 60_000));
    expect(sent).toEqual([]);
    expect(await lines(old.id)).toMatchObject([{ status: "not_sent", reason: "too_late" }]);
  });

  it("waits while the brake holds, and counts no try", async () => {
    held = true;
    const made = await member({ welcome: true });
    await pass();
    await pass(minutes(20));
    expect(sent).toEqual([]);
    expect(counted).toBe(0);
    expect(await lines(made.id)).toEqual([
      { kind: "welcome", status: "waiting", reason: null, attempts: 0 },
    ]);
    held = false;
    await pass(minutes(30));
    expect(sent).toHaveLength(1);
    expect(counted).toBe(1);
  });

  it("keeps the pace between two emails", async () => {
    await member({ welcome: true });
    await member({ welcome: true });
    const waits: number[] = [];
    await pass(NOON, { sleep: async (ms) => void waits.push(ms) });
    expect(sent).toHaveLength(2);
    expect(waits).toContain(1000);
  });

  it("tries a failed send five times, 15 minutes apart, and keeps no answer of the service", async () => {
    const made = await member({ welcome: true });
    let calls = 0;
    const send = async (message: MembershipMessage) => {
      calls += 1;
      throw new Error(`refused ${message.to}`);
    };
    await pass(minutes(0), { send });
    await pass(minutes(14), { send });
    expect(calls).toBe(1);
    for (const n of [15, 30, 45]) {
      await pass(minutes(n), { send });
    }
    expect(await lines(made.id)).toMatchObject([{ status: "waiting", attempts: 4 }]);
    await pass(minutes(60), { send });
    await pass(minutes(75), { send });
    expect(calls).toBe(5);
    // One line a try, by its class alone: nothing else went wrong on the way.
    expect(logged).toEqual(
      Array.from({ length: 5 }, () => ({
        message: "membership_email_failed",
        errorClass: "Error",
      })),
    );
    expect(await lines(made.id)).toEqual([
      { kind: "welcome", status: "failed", reason: null, attempts: 5 },
    ]);
    const stored = JSON.stringify(await t.direct`select * from app.membership_emails`);
    for (const text of [stored, JSON.stringify(logged)]) {
      expect(text).not.toContain(made.email!);
      expect(text).not.toContain("refused");
      expect(text).not.toContain("Member");
    }
  });

  it("holds a read-only, suspended or unentitled community until it is back", async () => {
    const readOnly = await world("memmailro");
    const suspended = await world("memmailsus");
    const unentitled = await world("memmailplain");
    const made = [];
    for (const where of [readOnly, suspended, unentitled]) {
      await t.owner(where);
      made.push(await member({ where, welcome: true }));
      made.push(await member({ where, endsIn: -1 }));
    }
    const billing = async (stripe: string) => t.direct`
      update platform.billing_accounts
      set mode = 'self_serve', stripe_customer_id = coalesce(stripe_customer_id, ${`cus_${newId().replaceAll("-", "")}`}),
        stripe_subscription_id = coalesce(stripe_subscription_id, ${`sub_${newId().replaceAll("-", "")}`}),
        stripe_status = ${stripe}
      where organisation_id = ${readOnly.orgId}
    `;
    await billing("canceled");
    await t.direct`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${suspended.communityId}`;
    await t.direct`delete from platform.organisation_plans where organisation_id = ${unentitled.orgId}`;
    await pass(NOON, { pageSize: 1 });
    expect(sent).toEqual([]);
    for (let i = 0; i < made.length; i += 2) {
      expect(await lines(made[i]!.id)).toMatchObject([{ status: "waiting", attempts: 0 }]);
      expect(await lines(made[i + 1]!.id)).toEqual([]);
      expect(await activity(made[i + 1]!.personId)).toBe(0);
    }
    await billing("active");
    await t.direct`update platform.communities set suspended_at = null, suspended_reason = null where id = ${suspended.communityId}`;
    await entitle(unentitled);
    await pass(NOON, { pageSize: 1 });
    expect(to()).toEqual(made.map((m) => m.email).sort());
  });

  it("does not stop for one community's failure, and does not let one keep the rest waiting", async () => {
    const other = await world("memmailother");
    const many = [await member({ welcome: true }), await member({ welcome: true })];
    const theirs = await member({ where: other, welcome: true });
    expect(await pass(NOON, { perCommunity: 1, pageSize: 1 })).toBe(true);
    expect(sent).toHaveLength(2);
    expect(to()).toContain(theirs.email);
    await pass();
    expect(to()).toEqual([...many.map((m) => m.email), theirs.email].sort());

    sent = [];
    const broken = await member({ welcome: true });
    const fine = await member({ where: other, welcome: true });
    let first = true;
    await sendDueMembershipEmails({
      checkout: (async (role: string, run: (sql: never) => Promise<unknown>) => {
        if (role === "platform" && first) {
          first = false;
          throw new Error("synthetic");
        }
        return (checkout as (r: string, f: typeof run) => Promise<unknown>)(role, run);
      }) as never,
      kms: t.kms,
      keyArn: arn(),
      now: () => NOON,
      mail,
      brake,
      mailPerSecond: 1,
      sleep: async () => {},
      log: (message, fields) => logged.push({ message, ...fields }),
    });
    expect(logged).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect([broken.email, fine.email]).toContain(sent[0]!.to);
  });

  it("notes an expiry with emails off, and queues and sends nothing", async () => {
    const lapsed = await member({ endsIn: -1 });
    await member({ endsIn: 10 });
    const welcome = await member({ welcome: true });
    await pass(NOON, { off: true });
    expect(sent).toEqual([]);
    expect(await activity(lapsed.personId)).toBe(1);
    expect(await lines(lapsed.id)).toEqual([]);
    expect(await lines(welcome.id)).toMatchObject([{ status: "waiting", attempts: 0 }]);
    expect((await t.direct`select 1 from app.membership_emails`).length).toBe(1);
  });

  it("gives a term that had ended when it was added neither the line nor the email", async () => {
    const made = await member({ welcome: false });
    await t.direct`delete from app.membership_terms where id = ${made.termId}`;
    await t.direct`delete from app.memberships where id = ${made.id}`;
    const added = await t.inScope(scope, async (tx) =>
      createMembershipIn(
        tx,
        { sealer: sealer() },
        {
          actorUserId: ACTOR,
          now: NOON,
          today: DAY,
          personId: made.personId,
          planId,
          startsOn: addDays(DAY, -368),
          status: "active",
          notes: null,
          sendWelcome: true,
        },
      ),
    );
    await pass();
    expect(sent).toEqual([]);
    expect(await lines(added.id)).toEqual([]);
    expect(await activity(made.personId)).toBe(0);
  });

  it("queues a welcome on activate only when asked, and once", async () => {
    const asked = await member({ status: "pending", welcome: true });
    expect(await lines(asked.id)).toEqual([]);
    const silent = await member({ status: "pending" });
    await status(asked.id, "active", true);
    await status(silent.id, "active");
    await pass();
    await status(asked.id, "inactive");
    await status(asked.id, "active", true);
    await pass(minutes(20));
    expect(to()).toEqual([asked.email]);
    expect(await lines(silent.id)).toEqual([]);
  });
});
