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
import { addDays, hourIn, todayIn } from "@community-hub/volunteers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { sendDueVolunteerReminders } from "./volunteer-reminder-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, type Scope } from "./test-support/forms-public-harness.js";

// Task 6 of the volunteers plan: the reminder pass over real Postgres through the roles, with a mail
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

// The database lists a community by its own clock, so the fixed clock stays near the real day.
const YESTERDAY = addDays(todayIn(new Date(), SYDNEY), -1);
const SOON = addDays(YESTERDAY, 10);

/** The latest past day on which Sydney's clocks changed. */
function lastClockChange(): string {
  const offset = (day: string) => hourIn(new Date(`${day}T00:00:00Z`), SYDNEY);
  let day = YESTERDAY;
  while (offset(day) === offset(addDays(day, -1))) {
    day = addDays(day, -1);
  }
  return day;
}

type Sent = { to: string; count: number };

const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");

describe("the volunteer reminder pass", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: never;
  let scope: Scope;
  let communityAdmin: Session;
  let coordinator: Session;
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
    const planKey = `synth_volrem_plan_${made.scope.orgId.slice(-12)}`;
    if (entitled) {
      await upsertPlan(t.platform, {
        key: planKey,
        entitlements: [{ key: "module.volunteers", limit: null }],
      });
      await assignPlan(t.platform, { organisationId: made.scope.orgId, planKey, now: CLOCK });
    }
    return made.scope;
  }

  /** An approved volunteer who works with children, with one cleared check. */
  async function check(
    where: Scope,
    options: { expiresOn?: string; checkedOn?: string; volunteerId?: string } = {},
  ): Promise<{ id: string; volunteerId: string }> {
    let volunteerId = options.volunteerId;
    if (volunteerId === undefined) {
      const personId = newId();
      volunteerId = newId();
      await t.direct`
        insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
        values (${personId}, ${where.orgId}, ${where.communityId}, 1, false, 'declared_adult', 'Alex', 'Sample')
      `;
      await t.direct`
        insert into app.volunteers (org_id, community_id, id, version, person_id, role_title, ministry_areas, works_with_children, status, created_by, created_at, updated_at)
        values (${where.orgId}, ${where.communityId}, ${volunteerId}, 1, ${personId}, ${BLOB}, array['hospitality'], true, 'approved', ${newId()}, now(), now())
      `;
    }
    const id = newId();
    await t.direct`
      insert into app.volunteer_checks (org_id, community_id, id, volunteer_id, kind, state, checked_person, result, checked_on, expires_on, recorded_by, created_at)
      values (${where.orgId}, ${where.communityId}, ${id}, ${volunteerId}, 'blue_card', 'QLD', ${BLOB}, 'cleared', ${options.checkedOn ?? "2026-01-01"}::date, ${options.expiresOn ?? SOON}::date, ${newId()}, now())
    `;
    return { id, volunteerId };
  }

  async function zone(where: Scope, timeZone: string): Promise<void> {
    await t.direct`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${where.orgId}, ${where.communityId}, 'Parish', ${timeZone}, 1, now(), ${newId()})
    `;
  }

  async function state(id: string) {
    const [row] = await t.direct<{ sent: boolean; attempts: number }[]>`
      select soon_reminded_at is not null as sent, reminder_attempts as attempts
      from app.volunteer_checks where id = ${id}
    `;
    return row;
  }

  function pass(
    now: Date,
    options: { pageSize?: number; send?: (mail: Sent) => Promise<void> } = {},
  ): Promise<void> {
    return sendDueVolunteerReminders({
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
  const everyone = () => [communityAdmin, coordinator, owner].map((s) => address(s.userId)).sort();
  const noon = () => at(YESTERDAY, 12);

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
    scope = await world("volrem");
    owner = await t.owner(scope);
    communityAdmin = await t.withRole(scope, owner, "admin", { builtIn: "community_admin" });
    coordinator = await t.withRole(scope, owner, "keeper", {
      permissions: ["volunteers.manage"],
    });
    outsider = await t.withRole(scope, owner, "outsider", { permissions: ["records.manage"] });
    const other = await world("volremother");
    stranger = await t.owner(other);
    // A second community of the same organisation, with its own holder of volunteers.manage.
    const second: Scope = { orgId: scope.orgId, communityId: newId() };
    await t.platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${second.communityId}::uuid, ${second.orgId}::uuid, ${`volrem-second-${second.communityId.slice(-12)}`}, 'au')
    `;
    neighbour = await t.withRole(second, owner, "neighbour", {
      permissions: ["volunteers.manage"],
    });
  }, 300_000);

  beforeEach(async () => {
    await t.direct`delete from app.volunteer_documents`;
    await t.direct`delete from app.volunteer_checks`;
    await t.direct`delete from app.volunteers`;
    await t.direct`delete from app.community_profiles where community_id = ${scope.communityId}`;
    sent = [];
    failing = new Set();
    logged = [];
  });

  afterAll(async () => {
    await t?.stop();
  });

  it("sends each holder of volunteers.manage one email with the count, and nobody else", async () => {
    const first = await check(scope);
    const second = await check(scope, { expiresOn: addDays(YESTERDAY, -5) });
    await pass(noon());
    expect(recipients()).toEqual(everyone());
    expect(recipients()).not.toContain(address(outsider.userId));
    expect(recipients()).not.toContain(address(stranger.userId));
    expect(recipients()).not.toContain(address(neighbour.userId));
    for (const mail of sent) {
      expect(mail).toEqual({ to: mail.to, count: 2 });
    }
    expect(await state(first.id)).toEqual({ sent: true, attempts: 0 });
    expect(second.id).not.toBe(first.id);
    await pass(noon());
    expect(sent).toHaveLength(3);
  });

  it("leaves a deleted volunteer's check out of the count, and sends nothing for it alone", async () => {
    const gone = await check(scope);
    await t.direct`update app.volunteers set deleted_at = now(), deleted_by = ${newId()} where id = ${gone.volunteerId}`;
    await pass(noon());
    expect(sent).toEqual([]);
    await check(scope);
    await pass(noon());
    expect(sent).toHaveLength(3);
    for (const mail of sent) {
      expect(mail.count).toBe(1);
    }
    expect(await state(gone.id)).toEqual({ sent: false, attempts: 0 });
  });

  it("emails a check recorded with 10 days left, and again once it has run out", async () => {
    // The database lists a sent check again only once it has run out by its own clock.
    await check(scope, { expiresOn: YESTERDAY });
    await pass(at(addDays(YESTERDAY, -10), 12));
    expect(sent).toHaveLength(3);
    await pass(noon());
    expect(sent).toHaveLength(3);
    await pass(at(addDays(YESTERDAY, 1), 12));
    expect(sent).toHaveLength(6);
    await pass(at(addDays(YESTERDAY, 2), 12));
    expect(sent).toHaveLength(6);
  });

  it("says nothing more about an older clearance once a newer one is recorded", async () => {
    const older = await check(scope);
    await check(scope, {
      volunteerId: older.volunteerId,
      expiresOn: "2030-01-01",
      checkedOn: YESTERDAY,
    });
    await pass(noon());
    await pass(at(addDays(SOON, 1), 12));
    expect(sent).toEqual([]);
  });

  it.each([SYDNEY, PERTH])("waits for 8:00 in %s", async (timeZone) => {
    await zone(scope, timeZone);
    await check(scope);
    await pass(at(YESTERDAY, 7, timeZone));
    expect(sent).toEqual([]);
    await pass(at(YESTERDAY, 8, timeZone));
    expect(sent).toHaveLength(3);
  });

  it("uses Sydney's clock for a community with no saved time zone", async () => {
    await check(scope);
    await pass(at(YESTERDAY, 7, SYDNEY));
    expect(sent).toEqual([]);
    await pass(at(YESTERDAY, 8, SYDNEY));
    expect(sent).toHaveLength(3);
  });

  it("sends at 8:00 on the day the clocks change", async () => {
    const day = lastClockChange();
    // Far enough ahead of the real day for the database to list it, and due on the day of the change.
    await check(scope, { expiresOn: addDays(day, 10) });
    await pass(at(day, 7));
    expect(sent).toEqual([]);
    await pass(at(day, 8));
    expect(sent).toHaveLength(3);
  });

  it("sends once when two passes run at the same time", async () => {
    await check(scope);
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
    const made = await check(scope);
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
    expect(await state(made.id)).toEqual({ sent: false, attempts: 5 });
  });

  it("reads the clock again for each community's claim of a long pass", async () => {
    const other = await world("volremclock");
    await t.owner(other);
    const made = [await check(scope), await check(other)];
    let current = noon().getTime();
    await sendDueVolunteerReminders({
      checkout,
      now: () => new Date(current),
      readEmails: async (userIds) => new Map(userIds.map((id) => [id, address(id)])),
      mail: {
        send: async () => {
          current += 20 * 60_000;
          throw new Error("synthetic");
        },
      },
      log: () => {},
    });
    const rows = await t.direct<{ next: Date }[]>`
      select reminder_next_at as next from app.volunteer_checks
      where id = any(${made.map((m) => m.id)}::uuid[]) order by reminder_next_at
    `;
    expect(rows[0]!.next).toEqual(new Date(noon().getTime() + 15 * 60_000));
    expect(rows[1]!.next.getTime()).toBeGreaterThanOrEqual(noon().getTime() + 35 * 60_000);
  });

  it("counts it done when one address was accepted", async () => {
    const made = await check(scope);
    failing = new Set([address(owner.userId), address(coordinator.userId)]);
    await pass(noon());
    expect(recipients()).toEqual([address(communityAdmin.userId)]);
    expect(await state(made.id)).toEqual({ sent: true, attempts: 0 });
  });

  it("emails a read-only community, and one without the module, once it is back", async () => {
    const readOnly = await world("volremro");
    const unentitled = await world("volremplain", false);
    await t.owner(readOnly);
    await t.owner(unentitled);
    const billing = async (status: string) => t.direct`
      update platform.billing_accounts
      set mode = 'self_serve', stripe_customer_id = coalesce(stripe_customer_id, ${`cus_${newId().replaceAll("-", "")}`}),
        stripe_subscription_id = coalesce(stripe_subscription_id, ${`sub_${newId().replaceAll("-", "")}`}),
        stripe_status = ${status}
      where organisation_id = ${readOnly.orgId}
    `;
    await billing("canceled");
    const held = [await check(readOnly), await check(unentitled)];
    await check(scope);
    await pass(noon(), { pageSize: 1 });
    expect(recipients()).toEqual(everyone());
    for (const made of held) {
      expect(await state(made.id)).toEqual({ sent: false, attempts: 0 });
    }
    await billing("active");
    const planKey = `synth_volrem_back_${unentitled.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [{ key: "module.volunteers", limit: null }],
    });
    await assignPlan(t.platform, { organisationId: unentitled.orgId, planKey, now: CLOCK });
    await pass(noon(), { pageSize: 1 });
    expect(sent).toHaveLength(5);
    for (const made of held) {
      expect(await state(made.id)).toEqual({ sent: true, attempts: 0 });
    }
  });

  it("logs no address", async () => {
    await check(scope);
    failing = new Set(everyone());
    await pass(noon());
    expect(logged).toHaveLength(3);
    expect(JSON.stringify(logged)).not.toContain("@example.test");
  });
});
