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
import { addDays, hourIn, todayIn, updateRecordIn } from "@community-hub/records";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { sendDueRecordReminders } from "./record-reminder-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, type Scope } from "./test-support/forms-public-harness.js";

// Task 5 of the records plan: the reminder pass over real Postgres through the roles, with a mail
// fake. Everything here is synthetic.

const PORT = 18796;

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
const PERTH = "Australia/Perth";

/** The instant at which it is `hour`:00 on `day` in `zone`. */
function at(day: string, hour: number, zone = SYDNEY): Date {
  const start = Date.parse(`${addDays(day, -1)}T00:00:00Z`);
  for (let i = 0; i < 72; i += 1) {
    const instant = new Date(start + i * 3_600_000);
    if (todayIn(instant, zone) === day && hourIn(instant, zone) === hour) {
      return instant;
    }
  }
  throw new Error("no such hour");
}

// The database lists a community by its own clock, so the fixed clock stays in the past and the
// records are due well ahead.
const YESTERDAY = addDays(todayIn(new Date(), SYDNEY), -1);
const DUE = addDays(todayIn(new Date(), SYDNEY), 100);

/** The latest past day on which Sydney's clocks changed. */
function lastClockChange(): string {
  const offset = (day: string) => hourIn(new Date(`${day}T00:00:00Z`), SYDNEY);
  let day = YESTERDAY;
  while (offset(day) === offset(addDays(day, -1))) {
    day = addDays(day, -1);
  }
  return day;
}

type Sent = { to: string; title: string; dueDate: string; autoRenewal: boolean };

describe("the record reminder pass", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: never;
  let scope: Scope;
  let communityAdmin: Session;
  let custom: Session;
  let owner: Session;
  let outsider: Session;
  let stranger: Session;
  let neighbour: Session;
  let sent: Sent[];
  let failing: Set<string>;
  let logged: unknown[];

  const address = (userId: string) => `${userId}@example.test`;

  async function world(label: string, entitled = true): Promise<Scope> {
    const made = await t.h.newWorld(label);
    if (entitled) {
      const planKey = `synth_rem_plan_${made.scope.orgId.slice(-12)}`;
      await upsertPlan(t.platform, {
        key: planKey,
        entitlements: [{ key: "module.records", limit: null }],
      });
      await assignPlan(t.platform, {
        organisationId: made.scope.orgId,
        planKey,
        now: CLOCK,
      });
    }
    return made.scope;
  }

  async function record(
    where: Scope,
    options: { notify?: number; due?: string; closedAs?: string | null; title?: string } = {},
  ): Promise<string> {
    const id = newId();
    await t.direct`
      insert into app.records (org_id, community_id, id, version, title, due_date, notify_before_days, auto_renewal, closed_as, created_by, created_at, updated_at)
      values (${where.orgId}, ${where.communityId}, ${id}, 1, ${options.title ?? "Titlesentinel insurance"}, ${options.due ?? DUE}::date, ${options.notify ?? 365}, true, ${options.closedAs ?? null}, ${newId()}, now(), now())
    `;
    return id;
  }

  async function zone(where: Scope, timeZone: string): Promise<void> {
    await t.direct`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${where.orgId}, ${where.communityId}, 'Parish', ${timeZone}, 1, now(), ${newId()})
    `;
  }

  async function state(id: string) {
    const [row] = await t.direct<{ sent: boolean; attempts: number }[]>`
      select reminded_at is not null as sent, reminder_attempts as attempts
      from app.records where id = ${id}
    `;
    return row;
  }

  function pass(
    now: Date,
    options: { pageSize?: number; send?: (mail: Sent) => Promise<void> } = {},
  ): Promise<void> {
    return sendDueRecordReminders({
      checkout,
      now: () => now,
      readEmails: async (userIds) => new Map(userIds.map((id) => [id, address(id)])),
      mail: {
        send:
          options.send ??
          (async (mail) => {
            if (failing.has(mail.to)) {
              throw new Error("synthetic");
            }
            sent.push(mail);
          }),
      },
      log: (message, fields) => logged.push({ message, ...fields }),
      ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    });
  }

  const recipients = () => sent.map((mail) => mail.to).sort();
  const everyone = () => [communityAdmin, custom, owner].map((s) => address(s.userId)).sort();
  const noon = () => at(YESTERDAY, 12);

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
    scope = await world("rem");
    owner = await t.owner(scope);
    communityAdmin = await t.withRole(scope, owner, "admin", { builtIn: "community_admin" });
    custom = await t.withRole(scope, owner, "keeper", { permissions: ["records.manage"] });
    outsider = await t.withRole(scope, owner, "outsider", { permissions: ["enquiries.view"] });
    const other = await world("remother");
    stranger = await t.owner(other);
    // A second community of the same organisation, with its own holder of records.manage.
    const second: Scope = { orgId: scope.orgId, communityId: newId() };
    await t.platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${second.communityId}::uuid, ${second.orgId}::uuid, ${`rem-second-${second.communityId.slice(-12)}`}, 'au')
    `;
    neighbour = await t.withRole(second, owner, "neighbour", { permissions: ["records.manage"] });
  }, 300_000);

  beforeEach(async () => {
    await t.direct`delete from app.record_documents`;
    await t.direct`delete from app.records`;
    await t.direct`delete from app.community_profiles where community_id = ${scope.communityId}`;
    sent = [];
    failing = new Set();
    logged = [];
  });

  afterAll(async () => {
    await t?.stop();
  });

  it("sends each holder of records.manage one email, and nobody else", async () => {
    const id = await record(scope);
    await pass(noon());
    expect(recipients()).toEqual(everyone());
    expect(recipients()).not.toContain(address(outsider.userId));
    expect(recipients()).not.toContain(address(stranger.userId));
    expect(recipients()).not.toContain(address(neighbour.userId));
    expect(sent[0]).toMatchObject({
      title: "Titlesentinel insurance",
      dueDate: DUE,
      autoRenewal: true,
    });
    expect(await state(id)).toEqual({ sent: true, attempts: 1 });
    await pass(noon());
    expect(sent).toHaveLength(3);
  });

  it.each([SYDNEY, PERTH])("waits for 8:00 in %s", async (timeZone) => {
    await zone(scope, timeZone);
    await record(scope);
    await pass(at(YESTERDAY, 7, timeZone));
    expect(sent).toEqual([]);
    await pass(at(YESTERDAY, 8, timeZone));
    expect(sent).toHaveLength(3);
  });

  it("uses Sydney's clock for a community with no saved time zone", async () => {
    await record(scope);
    // 8:00 in Perth is already past 8:00 in Sydney; 7:00 in Sydney is not.
    await pass(at(YESTERDAY, 7, SYDNEY));
    expect(sent).toEqual([]);
    await pass(at(YESTERDAY, 8, SYDNEY));
    expect(sent).toHaveLength(3);
  });

  it("sends at 8:00 on the day the clocks change", async () => {
    const day = lastClockChange();
    await record(scope);
    await pass(at(day, 7));
    expect(sent).toEqual([]);
    await pass(at(day, 8));
    expect(sent).toHaveLength(3);
  });

  it("sends once when two passes run at the same time", async () => {
    await record(scope);
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const sending = new Promise<void>((resolve) => (started = resolve));
    const first = pass(noon(), {
      send: async (mail) => {
        started();
        await blocked;
        sent.push(mail);
      },
    });
    await sending;
    await pass(noon());
    release();
    await first;
    expect(sent).toHaveLength(3);
  });

  it("tries a failed send again after 15 minutes, five times in all", async () => {
    const id = await record(scope);
    let calls = 0;
    const send = async () => {
      calls += 1;
      throw new Error("synthetic");
    };
    const minutes = (n: number) => new Date(noon().getTime() + n * 60_000);
    await pass(minutes(0), { send });
    await pass(minutes(14), { send });
    expect(calls).toBe(3);
    for (const n of [15, 30, 45, 60, 75, 90]) {
      await pass(minutes(n), { send });
    }
    expect(calls).toBe(15);
    expect(await state(id)).toEqual({ sent: false, attempts: 5 });
  });

  it("reads the clock again for each claim of a long pass", async () => {
    await record(scope);
    const later = await record(scope, { due: addDays(DUE, 1), title: "Second" });
    let current = noon().getTime();
    await sendDueRecordReminders({
      checkout,
      now: () => new Date(current),
      readEmails: async (userIds) => new Map(userIds.map((id) => [id, address(id)])),
      mail: {
        send: async (mail) => {
          if (mail.title === "Second") {
            throw new Error("synthetic");
          }
          current += 10 * 60_000;
        },
      },
      log: () => {},
    });
    const [row] = await t.direct<{ next: Date }[]>`
      select reminder_next_at as next from app.records where id = ${later}
    `;
    // Three holders, 10 minutes each, then the second claim's own 15.
    expect(row!.next).toEqual(new Date(noon().getTime() + 45 * 60_000));
  });

  it("counts it done when one address was accepted", async () => {
    const id = await record(scope);
    failing = new Set([address(owner.userId), address(custom.userId)]);
    await pass(noon());
    expect(recipients()).toEqual([address(communityAdmin.userId)]);
    expect(await state(id)).toEqual({ sent: true, attempts: 1 });
  });

  it("goes through every page, so a community that cannot write holds up nobody", async () => {
    const suspended = await world("remsusp");
    await t.platform`
      update platform.billing_accounts
      set mode = 'self_serve', stripe_customer_id = ${`cus_${newId().replaceAll("-", "")}`},
        stripe_subscription_id = ${`sub_${newId().replaceAll("-", "")}`}, stripe_status = 'canceled'
      where organisation_id = ${suspended.orgId}
    `;
    const unentitled = await world("remplain", false);
    await t.owner(suspended);
    await t.owner(unentitled);
    const held = [await record(suspended), await record(unentitled)];
    await record(scope);
    await pass(noon(), { pageSize: 1 });
    expect(recipients()).toEqual(everyone());
    for (const id of held) {
      expect(await state(id)).toEqual({ sent: false, attempts: 0 });
    }
  });

  it("sends nothing for a closed or an overdue record, or before the reminder day", async () => {
    await record(scope, { closedAs: "completed" });
    await record(scope, { closedAs: "renewed" });
    await record(scope, { due: addDays(YESTERDAY, -1) });
    await record(scope, { notify: 0 });
    await pass(noon());
    expect(sent).toEqual([]);
  });

  it("sends nothing for a deleted record, beside one that is due or alone", async () => {
    const gone = await record(scope, { title: "Deleted lease" });
    await record(scope, { title: "Kept lease" });
    await t.direct`update app.records set deleted_at = now(), deleted_by = ${newId()} where id = ${gone}`;
    await pass(noon());
    await pass(noon());
    expect(sent).toHaveLength(3);
    expect(sent.map((mail) => (mail as unknown as { title: string }).title)).not.toContain(
      "Deleted lease",
    );
    expect(await state(gone)).toEqual({ sent: false, attempts: 0 });
  });

  it("reminds again after the date changes", async () => {
    const id = await record(scope);
    await pass(noon());
    await t.inScope(scope, (tx) =>
      updateRecordIn(tx, {
        actorUserId: newId(),
        id,
        version: 1,
        fields: {
          title: "Titlesentinel insurance",
          dueDate: addDays(DUE, 1),
          notifyBeforeDays: 365,
          autoRenewal: true,
          state: "open",
        },
        now: noon(),
      }),
    );
    await pass(noon());
    expect(sent).toHaveLength(6);
  });

  it("logs no title and no address", async () => {
    await record(scope);
    failing = new Set(everyone());
    await pass(noon());
    expect(JSON.stringify(logged)).not.toContain("Titlesentinel");
    expect(JSON.stringify(logged)).not.toContain("@example.test");
  });
});
