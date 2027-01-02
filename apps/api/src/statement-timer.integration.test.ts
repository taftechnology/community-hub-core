import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createStatementsRepository,
  STATEMENT_RUN_MAX_MS,
  STATEMENT_SENDING_TIMEOUT_MS,
  type StatementMailResult,
} from "@community-hub/giving";
import { plantManualGift } from "@community-hub/giving/testing";
import { createPerson, readMailableAddress } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createDonorSealer } from "./giving-donor-sealer.js";
import { createGiftContacts } from "./giving-gift-contacts.js";
import {
  sendDueStatements,
  startStatementTimer,
  statementSending,
  type StatementSending,
  type StatementTimerOptions,
} from "./statement-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type Scope } from "./test-support/forms-public-harness.js";

// Task 3 of the statements-for-all-donors plan: the send pass over real Postgres through the
// roles, with real sealing and a mail fake. Everything here is synthetic.

const PORT = 18816;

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

const STAFF = newId();
const NOW = new Date("2027-08-02T02:00:00Z");
const YEAR = 2027;

interface Parish {
  readonly scope: Scope;
  readonly campaignId: string;
}

describe("the yearly statement pass", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: StatementTimerOptions["checkout"];
  let clock: Date;
  let mailed: { to: string; text: string }[];
  let answer: (to: string) => Promise<StatementMailResult>;
  let held: () => boolean;
  let counted: number;
  let slept: number[];
  let logged: unknown[];

  const sealer = () => createDonorSealer({ kms: () => t.kms, keyArn: arn() });
  const repository = (sql: unknown) =>
    createStatementsRepository({
      sql: sql as Parameters<typeof createStatementsRepository>[0]["sql"],
      now: () => clock,
      sealer: sealer(),
      contacts: createGiftContacts({ kms: () => t.kms, keyArn: arn() }),
      mail: {
        send: async (message) => {
          mailed.push({ to: message.to, text: message.text });
          return answer(message.to);
        },
      },
      mailable: (tx, personId) => readMailableAddress(tx, t.kms, arn(), { personId }),
    });

  const options = (over: Partial<StatementTimerOptions> = {}): StatementTimerOptions => ({
    checkout,
    now: () => clock,
    statements: (sql) => repository(sql),
    brake: { holds: async () => held(), sent: () => void (counted += 1) },
    mailPerSecond: 10,
    // No test waits: the sleep moves the clock.
    sleep: async (ms) => {
      slept.push(ms);
      clock = new Date(clock.getTime() + ms);
    },
    log: (message, fields) => logged.push({ message, ...fields }),
    ...over,
  });
  const pass = (over: Partial<StatementTimerOptions> = {}, sending?: StatementSending) =>
    sendDueStatements(options(over), () => false, sending);

  const app = <T>(work: (repo: ReturnType<typeof repository>) => Promise<T>) =>
    checkout("app", (sql) => work(repository(sql)));

  async function entitle(scope: Scope, keys = ["module.giving", "people.directory"]) {
    const planKey = `synth_stmt_${scope.orgId.slice(-12)}_${keys.length}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: keys.map((key) => ({ key, limit: null })),
    });
    await assignPlan(t.platform, { organisationId: scope.orgId, planKey, now: CLOCK });
  }

  async function parish(label: string): Promise<Parish> {
    const { scope } = await t.h.newWorld(label);
    await entitle(scope);
    const campaignId = newId();
    await t.direct`insert into app.giving_settings (org_id, community_id, legal_name, abn, is_dgr)
      values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', '51824753556', true)`;
    await t.direct`
      insert into app.giving_campaigns
        (org_id, community_id, id, title, description, slug, status, author_user_id,
         created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
        ${`roof-${campaignId}`}, 'active', ${STAFF}, now(), now())`;
    return { scope, campaignId };
  }

  async function addressGift(where: Parish, email: string, cents = 5000) {
    const sealed = await t.inScope(where.scope, async (tx) => {
      const index = await sealer().index(tx, { purpose: "giving.donor_email", value: email });
      return { index };
    });
    const gift = await plantManualGift(t.direct as never, where.scope, {
      campaignId: where.campaignId,
      cents,
      at: "2027-03-01T02:00:00Z",
      // Replaced below: the address is sealed to the gift's own id.
      donorEmail: new Uint8Array([0]),
      emailBidx: sealed.index,
    });
    const bytes = await t.inScope(where.scope, (tx) =>
      sealer().seal(tx, {
        label: "giving.donations.donor_email",
        rowId: gift.donationId,
        value: email,
      }),
    );
    await t.direct`update app.donations set donor_email = ${bytes} where id = ${gift.donationId}`;
    return gift;
  }

  async function contactGift(where: Parish, email: string, cents = 5000) {
    const person = await t.inScope(where.scope, (tx) =>
      createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Alex",
        familyName: "Donor",
        email,
        phone: null,
        actorUserId: null,
      }),
    );
    await plantManualGift(t.direct as never, where.scope, {
      campaignId: where.campaignId,
      cents,
      at: "2027-03-01T02:00:00Z",
      personId: person.personId,
    });
    return person.personId;
  }

  async function parishOf(label: string, donors: number): Promise<Parish> {
    const where = await parish(label);
    for (let i = 0; i < donors; i += 1) {
      await addressGift(where, `${label}${i}@example.test`);
    }
    return where;
  }

  const start = (where: Parish) =>
    app((repo) => repo.startRun(where.scope, YEAR, { actorUserId: STAFF, includeChanged: false }));

  const statuses = async (where: Parish) =>
    (
      await t.direct<{ status: string }[]>`
        select status from app.giving_statements where community_id = ${where.scope.communityId}
        order by status`
    ).map((row) => row.status);

  const ended = async (where: Parish) =>
    (
      await t.direct<{ end_reason: string | null }[]>`
        select end_reason from app.giving_statement_runs
        where community_id = ${where.scope.communityId} order by started_at`
    ).map((row) => row.end_reason);

  const to = () => mailed.map((m) => m.to).sort();

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  beforeEach(async () => {
    clock = NOW;
    mailed = [];
    answer = async () => "sent";
    held = () => false;
    counted = 0;
    slept = [];
    logged = [];
    await t.direct`delete from app.giving_statements`;
    await t.direct`delete from app.giving_statement_runs`;
  });

  it("sends a run, records each one and ends it", async () => {
    const where = await parish("stmtwhole");
    const personId = await contactGift(where, "contact@example.test", 100);
    const gift = await addressGift(where, "typed@example.test", 200);
    const { runId } = await start(where);
    await pass();

    expect(to()).toEqual(["contact@example.test", "typed@example.test"]);
    expect(await statuses(where)).toEqual(["sent", "sent"]);
    expect(await ended(where)).toEqual(["finished"]);
    expect(counted).toBe(2);
    const audit = await t.direct<
      { actor_kind: string; actor_id: string | null; targets: string[] }[]
    >`
      select actor_kind, actor_id::text as actor_id, target_ids::text[] as targets
      from app.audit_events
      where action = 'giving.statement.sent' and ${runId}::uuid = any(target_ids)`;
    expect(audit.map((row) => [row.actor_kind, row.actor_id])).toEqual([
      ["system", null],
      ["system", null],
    ]);
    expect(audit.map((row) => row.targets).sort()).toEqual(
      [
        [personId, runId],
        [gift.donationId, runId],
      ].sort(),
    );
    const activity = await t.direct<{ actor_user_id: string }[]>`
      select actor_user_id::text as actor_user_id from app.person_activity
      where person_id = ${personId} and kind = 'giving_statement_sent'`;
    expect(activity).toEqual([{ actor_user_id: STAFF }]);
    // A second pass has nothing to do.
    await pass();
    expect(mailed).toHaveLength(2);
  });

  it("holds no transaction or lock while a mail goes, and has committed the claim", async () => {
    const where = await parishOf("stmttx", 2);
    await start(where);
    const seen: unknown[] = [];
    answer = async () => {
      const [row] = await t.direct<{ open: number; locks: number; sending: number }[]>`
        select
          (select count(*)::int from pg_stat_activity
            where datname = current_database() and state like 'idle in transaction%') as open,
          (select count(*)::int from pg_locks where locktype = 'advisory') as locks,
          (select count(*)::int from app.giving_statements
            where community_id = ${where.scope.communityId} and status = 'sending') as sending`;
      seen.push(row);
      return "sent";
    };
    await pass();
    expect(seen).toEqual(Array(2).fill({ open: 0, locks: 0, sending: 1 }));
  });

  it("sends each donor once with two timers at once", async () => {
    const where = await parishOf("stmttwo", 6);
    await start(where);
    const real = options({ sleep: async () => undefined });
    await Promise.all([sendDueStatements(real), sendDueStatements(real)]);
    await sendDueStatements(real);
    expect(to()).toEqual(Array.from({ length: 6 }, (_, i) => `stmttwo${i}@example.test`));
    expect(await statuses(where)).toEqual(Array(6).fill("sent"));
    expect(await ended(where)).toEqual(["finished"]);
  });

  it.each(["before", "after"] as const)(
    "does not send again after a crash %s the mail service answers",
    async (when) => {
      const where = await parishOf(`stmtcrash${when}`, 1);
      await start(where);
      let mailedBeforeCrash = 0;
      // The process dies: the claim is committed and nothing settles it.
      await pass({
        statements: (sql) => {
          const repo = repository(sql);
          return {
            ...repo,
            ...(when === "before"
              ? {
                  deliverStatement: async () => {
                    throw new Error("synthetic: crash");
                  },
                }
              : {
                  settleStatement: async () => {
                    mailedBeforeCrash = mailed.length;
                    throw new Error("synthetic: crash");
                  },
                }),
          };
        },
      });
      expect(mailedBeforeCrash).toBe(when === "after" ? 1 : 0);
      expect(await statuses(where)).toEqual(["sending"]);

      clock = new Date(NOW.getTime() + STATEMENT_SENDING_TIMEOUT_MS);
      await pass();
      expect(await statuses(where)).toEqual(["unsure"]);
      expect(await ended(where)).toEqual(["finished"]);
      expect(mailed).toHaveLength(when === "after" ? 1 : 0);
    },
  );

  it.each(["the mail times out", "the service crashes"] as const)(
    "does not state an address's gift to a contact who waits when %s",
    async (how) => {
      const where = await parish(`stmtgift${how.length}`);
      const gift = await addressGift(where, "typed@example.test", 200);
      const personId = await contactGift(where, "contact@example.test", 100);
      await start(where);
      // The address's goes first.
      await t.direct`update app.giving_statements set status_at = ${new Date(NOW.getTime() - 1000)}
        where community_id = ${where.scope.communityId} and person_id is null`;
      if (how === "the mail times out") {
        answer = async () => "unsure";
        await pass();
        answer = async () => "sent";
      } else {
        await pass({
          statements: (sql) => ({
            ...repository(sql),
            settleStatement: async () => {
              throw new Error("synthetic: crash");
            },
          }),
        });
      }
      expect(to()).toEqual(["typed@example.test"]);
      await t.direct`update app.donations set person_id = ${personId} where id = ${gift.donationId}`;
      if (how === "the service crashes") {
        // Too soon to tell what became of the first: the contact's waits.
        await pass();
        expect(await statuses(where)).toEqual(["sending", "waiting"]);
      }
      clock = new Date(clock.getTime() + STATEMENT_SENDING_TIMEOUT_MS);
      await pass();

      expect(to()).toEqual(["typed@example.test"]);
      expect(await statuses(where)).toEqual(["unsure"]);
      expect(await ended(where)).toEqual(["finished"]);
      const listed = await app((repo) => repo.listYearDonors(where.scope, YEAR));
      expect(listed.donors.map((d) => [d.key, d.state])).toEqual([[personId, "changed"]]);
    },
  );

  it("stops in the middle of a run while the brake holds, and goes on after", async () => {
    const where = await parishOf("stmtbrake", 3);
    await start(where);
    held = () => mailed.length === 1;
    await pass();
    expect(mailed).toHaveLength(1);
    expect(await statuses(where)).toEqual(["sent", "waiting", "waiting"]);
    held = () => false;
    await pass();
    expect(mailed).toHaveLength(3);
    expect(counted).toBe(3);
    // At 10 a second, each after the first waits for its turn.
    expect(slept.length).toBeGreaterThan(0);
    expect(slept.every((ms) => ms > 0 && ms <= 100)).toBe(true);
  });

  it.each([
    ["throttled", ["waiting", "waiting"], "rejected"],
    ["unsure", ["unsure", "waiting"], "timeout"],
  ] as const)("pauses all sending for 15 minutes on %s", async (result, left, outcome) => {
    const first = await parishOf(`stmtpa${result}`, 2);
    const second = await parishOf(`stmtpb${result}`, 2);
    await start(first);
    await start(second);
    const sending = statementSending(options());
    answer = async () => result;
    expect(await pass({}, sending)).toBe(false);
    expect(mailed).toHaveLength(1);
    expect([...(await statuses(first)), ...(await statuses(second))].sort()).toEqual(
      [...left, "waiting", "waiting"].sort(),
    );
    expect(logged).toEqual([{ message: "giving_statements_paused", outcome }]);
    answer = async () => "sent";
    await pass({}, sending);
    expect(mailed).toHaveLength(1);
    clock = new Date(clock.getTime() + STATEMENT_SENDING_TIMEOUT_MS);
    await pass({}, sending);
    expect(mailed).toHaveLength(result === "unsure" ? 4 : 5);
    expect(await ended(first)).toEqual(["finished"]);
    expect(await ended(second)).toEqual(["finished"]);
  });

  it("lets a refused one go on to the next", async () => {
    const where = await parishOf("stmtrefused", 2);
    await start(where);
    answer = async () => "refused";
    await pass();
    expect(await statuses(where)).toEqual(["failed", "failed"]);
    expect(await ended(where)).toEqual(["finished"]);
  });

  it("waits while suspended, read-only or without Giving or contacts, then goes on", async () => {
    const suspended = await parishOf("stmtsus", 1);
    const readOnly = await parishOf("stmtro", 1);
    const noGiving = await parishOf("stmtnog", 1);
    const noDirectory = await parishOf("stmtnod", 1);
    const all = [suspended, readOnly, noGiving, noDirectory];
    for (const where of all) {
      await start(where);
    }
    const billing = async (stripe: string) => t.direct`
      update platform.billing_accounts
      set mode = 'self_serve', stripe_customer_id = coalesce(stripe_customer_id, ${`cus_${newId().replaceAll("-", "")}`}),
        stripe_subscription_id = coalesce(stripe_subscription_id, ${`sub_${newId().replaceAll("-", "")}`}),
        stripe_status = ${stripe}
      where organisation_id = ${readOnly.scope.orgId}
    `;
    await billing("canceled");
    await t.direct`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${suspended.scope.communityId}`;
    await entitle(noGiving.scope, ["people.directory"]);
    await entitle(noDirectory.scope, ["module.giving"]);
    await pass({ pageSize: 1 });
    expect(mailed).toEqual([]);
    for (const where of all) {
      expect(await statuses(where)).toEqual(["waiting"]);
    }
    await billing("active");
    await t.direct`update platform.communities set suspended_at = null, suspended_reason = null where id = ${suspended.scope.communityId}`;
    await entitle(noGiving.scope);
    await entitle(noDirectory.scope);
    await pass({ pageSize: 1 });
    expect(mailed).toHaveLength(4);
  });

  it("ends a suspended community's run after 14 days, having sent nothing", async () => {
    const where = await parishOf("stmtold", 2);
    await start(where);
    await t.direct`update platform.communities set suspended_at = now(), suspended_reason = 'other' where id = ${where.scope.communityId}`;
    clock = new Date(NOW.getTime() + STATEMENT_RUN_MAX_MS);
    await pass();
    expect(await ended(where)).toEqual(["too_old"]);
    expect(await statuses(where)).toEqual([]);
    expect(mailed).toEqual([]);
  });

  it("gives two long runs turns", async () => {
    const first = await parishOf("stmtturna", 5);
    const second = await parishOf("stmtturnb", 5);
    await start(first);
    await start(second);
    expect(await pass({ perCommunity: 2, pageSize: 1 })).toBe(true);
    expect(mailed.filter((m) => m.to.startsWith("stmtturna"))).toHaveLength(2);
    expect(mailed.filter((m) => m.to.startsWith("stmtturnb"))).toHaveLength(2);
    await pass({ perCommunity: 2 });
    expect(await pass({ perCommunity: 2 })).toBe(false);
    expect(mailed).toHaveLength(10);
  });

  // Each leaves the run open with nothing that could go now, so the next pass must not follow at once.
  const stuck = {
    "there is no legal name": async (where: Parish) => {
      await start(where);
      await t.direct`update app.giving_settings set legal_name = null
        where community_id = ${where.scope.communityId}`;
    },
    "the only row is being sent": async (where: Parish) => {
      await start(where);
      await t.direct`update app.giving_statements set status = 'sending', status_at = ${NOW}
        where community_id = ${where.scope.communityId}`;
    },
    "a gift is on a send that is going": async (where: Parish) => {
      await start(where);
      const other = await contactGift(where, "other@example.test");
      const sending = newId();
      await t.direct`
        insert into app.giving_statements
          (org_id, community_id, id, financial_year, person_id, status, status_at, again,
           total_cents)
        values (${where.scope.orgId}, ${where.scope.communityId}, ${sending}, ${YEAR}, ${other},
          'sending', ${NOW}, false, 100)`;
      await t.direct`
        insert into app.giving_statement_gifts (org_id, community_id, statement_id, donation_id)
        select org_id, community_id, ${sending}, donation_id from app.giving_statements
        where community_id = ${where.scope.communityId} and donation_id is not null`;
    },
  };

  it.each(Object.keys(stuck) as (keyof typeof stuck)[])(
    "waits its minute before the next pass when %s",
    async (why) => {
      const where = await parishOf(`stmtstuck${Object.keys(stuck).indexOf(why)}`, 1);
      await stuck[why](where);
      expect(await pass()).toBe(false);

      let claims = 0;
      const delays = vi.spyOn(globalThis, "setTimeout");
      const timer = startStatementTimer(
        options({
          statements: (sql) => {
            const repo = repository(sql);
            return {
              ...repo,
              claimQueued: (scope) => {
                claims += 1;
                return repo.claimQueued(scope);
              },
            };
          },
        }),
      );
      try {
        await vi.waitFor(() => expect(claims).toBeGreaterThan(0), { timeout: 10_000 });
        // Long enough for many passes that don't pause.
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(claims).toBe(1);
        expect(delays.mock.calls.map((call) => call[1])).toContain(60_000);
      } finally {
        await timer.stop();
        delays.mockRestore();
      }
      expect(mailed).toEqual([]);
    },
  );

  it("goes straight on past donors who leave the run, within a community's share", async () => {
    const where = await parishOf("stmtleft", 5);
    await start(where);
    // Every gift but one is deleted after the start, so their donors have nothing to state.
    await t.direct`
      update app.donations set deleted_at = now(), deleted_by = ${STAFF}
      where community_id = ${where.scope.communityId}
        and id in (
          select donation_id from app.giving_statements
          where community_id = ${where.scope.communityId}
          order by id limit 4
        )`;
    expect(await pass({ perCommunity: 2 })).toBe(true);
    for (let i = 0; i < 5 && (await pass({ perCommunity: 2 })); i += 1);
    expect(await statuses(where)).toEqual(["sent"]);
    expect(await ended(where)).toEqual(["finished"]);
    expect(mailed).toHaveLength(1);
  });

  it("does not stop for one community's failure", async () => {
    const first = await parishOf("stmtfaila", 1);
    const second = await parishOf("stmtfailb", 1);
    await start(first);
    await start(second);
    let failed = false;
    await pass({
      statements: (sql) => {
        const repo = repository(sql);
        return {
          ...repo,
          claimQueued: (scope) => {
            if (!failed) {
              failed = true;
              throw new Error("synthetic: one fails");
            }
            return repo.claimQueued(scope);
          },
        };
      },
    });
    expect(mailed).toHaveLength(1);
    expect(logged).toEqual([{ message: "giving_statement_failed", errorClass: "Error" }]);
  });

  it("stops the timer only when the statement in hand is recorded", async () => {
    const where = await parishOf("stmtstop", 2);
    await start(where);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const inHand = new Promise<void>((resolve) => (reached = resolve));
    answer = async () => {
      reached();
      await released;
      return "sent";
    };
    const timer = startStatementTimer(options());
    await inHand;
    let stopped = false;
    const stopping = timer.stop().then(() => (stopped = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await statuses(where)).toEqual(["sent", "waiting"]);
    expect(mailed).toHaveLength(1);
  });
});
