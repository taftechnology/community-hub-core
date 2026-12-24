import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createBulletinsRepository,
  createEventsRepository,
  type CreateEventInput,
} from "@community-hub/engagement";
import { createFilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { publishDueBulletins, startBulletinTimer } from "./bulletin-timer.js";
import type { Checkout } from "./checkout.js";
import {
  AnnouncementRefusal,
  createItemAnnouncer,
  savedZoneIn,
  type AnnouncementRequest,
} from "./item-announcer.js";

// The items connected to their email as the service connects them: the repositories, the adapter,
// the communications module and the publishing timer, against the real tables. Synthetic data only.

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const STAFF = newId();
const HOUR = 3_600_000;
// Days ago: the database's own clock says which bulletins are due.
const T0 = new Date(Date.now() - 100 * 3_600_000);
const later = (hours: number) => new Date(T0.getTime() + hours * HOUR);

type Scope = { orgId: string; communityId: string };

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let clock: Date;

const checkout: Checkout<unknown> = async (role, run) => run(role === "app" ? appSql : platform);

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const url = (role: "app" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(url("platform"));
  appSql = createPlaintextAppSql(url("app"));
}, 120_000);

afterAll(async () => {
  await Promise.all([platform?.end(), appSql?.end(), direct?.end()]);
});

beforeEach(async () => {
  clock = new Date(T0);
  // The timer reaches every community, so nothing left by another test may still be scheduled.
  await direct`
    update app.bulletins set status = 'draft', publish_at = null where status = 'scheduled'
  `;
});

async function newScope(): Promise<Scope> {
  const slug = `announce-${newId().replaceAll("-", "").slice(-12)}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  return { orgId: created.organisationId, communityId: created.communityId };
}

const inRequest = <T>(fn: () => Promise<T>): Promise<T> => withRequest({ requestId: newId() }, fn);

type AppPool = Parameters<typeof createBulletinsRepository>[0]["sql"];

function bulletins(sql: unknown = appSql, announcer = createItemAnnouncer()) {
  return createBulletinsRepository({
    sql: sql as AppPool,
    files: createFilesService({
      sql: sql as AppPool,
      store: new FakeObjectStore(),
      cdn: new FakePublicFileCdn(),
      now: () => clock,
    }),
    publicBaseUrl: "https://files.example.test",
    announcer,
    now: () => clock,
  });
}

/** The adapter as the service builds it when notifications can be sent. */
const pushing = () => createItemAnnouncer({ pushReady: async () => true });

async function pushCount(scope: Scope) {
  const [found] = await direct<{ n: number }[]>`
    select count(*)::int as n from app.broadcasts
    where org_id = ${scope.orgId}::uuid and channel = 'push'
  `;
  return found?.n;
}

function events() {
  return createEventsRepository({
    sql: appSql,
    people: {} as never,
    announcer: createItemAnnouncer(),
    communityZone: savedZoneIn,
    now: () => clock,
  });
}

const ON = { email: true, audience: "everyone", ids: [] } as const;
const staff = (over: Partial<AnnouncementRequest> = {}): AnnouncementRequest => ({
  confirmed: false,
  actorKind: "user",
  ...over,
});
const support = (over: Partial<AnnouncementRequest> = {}) =>
  staff({ actorKind: "support", ...over });

function eventInput(announcement: AnnouncementRequest, over: Partial<CreateEventInput> = {}) {
  return {
    title: "Parish Picnic",
    description: "Bring a plate to share.",
    categories: ["Community"],
    tags: [],
    startDate: "2031-03-20",
    startTime: "10:00",
    endDate: "2031-03-20",
    endTime: "11:30",
    locationType: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    onlinePlatform: null,
    meetingLink: null,
    capacity: null,
    requireRsvp: false,
    externalTicketingUrl: null,
    videoUrl: null,
    action: "publish",
    publishAt: null,
    timeZone: "Australia/Sydney",
    announcement,
    ...over,
  } as CreateEventInput;
}

const createEvent = (scope: Scope, announcement: AnnouncementRequest, hoursAhead?: number) =>
  inRequest(() =>
    events().create(
      scope,
      eventInput(announcement, {
        publishAt: hoursAhead === undefined ? null : later(hoursAhead),
      }),
      { actorUserId: STAFF },
    ),
  );

async function rows(scope: Scope) {
  const [found] = await direct<{ events: number; announcements: number; emails: number }[]>`
    select
      (select count(*)::int from app.events where org_id = ${scope.orgId}::uuid) as events,
      (select count(*)::int from app.announcements where org_id = ${scope.orgId}::uuid
        and channel = 'email')
        as announcements,
      (select count(*)::int from app.broadcasts where org_id = ${scope.orgId}::uuid) as emails
  `;
  return found;
}

async function refusalOf(write: Promise<unknown>): Promise<string> {
  const error: unknown = await write.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AnnouncementRefusal);
  return (error as AnnouncementRefusal).code;
}

describe("the adapter's refusals", () => {
  it("leaves the item unwritten until staff confirm an email that would go", async () => {
    const scope = await newScope();
    expect(await refusalOf(createEvent(scope, staff({ setting: ON })))).toBe(
      "email_confirm_required",
    );
    expect(await rows(scope)).toEqual({ events: 0, announcements: 0, emails: 0 });

    await createEvent(scope, staff({ setting: ON, confirmed: true }));
    expect(await rows(scope)).toEqual({ events: 1, announcements: 1, emails: 1 });
  });

  it("asks for no confirmation when nothing would be emailed", async () => {
    const scope = await newScope();
    await createEvent(scope, staff());
    expect((await rows(scope))?.events).toBe(1);
  });

  it("refuses a support session that would set or cause an email", async () => {
    const scope = await newScope();
    for (const request of [
      support({ setting: ON, confirmed: true }),
      support({ setting: { email: false } }),
    ]) {
      expect(await refusalOf(createEvent(scope, request))).toBe("announcement_needs_staff");
    }
    expect((await rows(scope))?.events).toBe(0);

    // Staff chose the email; the operator moving the item would move it.
    const due = await createEvent(scope, staff({ setting: ON, confirmed: true }), 5);
    const moved = inRequest(() =>
      events().update(scope, {
        ...eventInput(support({ confirmed: true }), { publishAt: null }),
        id: due.id,
        expectedUpdatedAt: due.updatedAt,
        actorUserId: STAFF,
      }),
    );
    expect(await refusalOf(moved)).toBe("announcement_needs_staff");
  });

  it("records an operator's unpublish as support", async () => {
    const scope = await newScope();
    const due = await createEvent(scope, staff({ setting: ON, confirmed: true }));
    await inRequest(() =>
      events().unpublish(scope, {
        id: due.id,
        expectedUpdatedAt: due.updatedAt,
        timeZone: "Australia/Sydney",
        actorUserId: STAFF,
        announcement: support(),
      }),
    );
    const audit = await direct<{ actor_kind: string }[]>`
      select actor_kind from app.audit_events
      where org_id = ${scope.orgId}::uuid and action = 'communications.announcement.stopped'
    `;
    expect(audit).toEqual([{ actor_kind: "support" }]);
  });
});

function scheduleBulletin(scope: Scope, hoursAhead = 1) {
  return inRequest(() =>
    bulletins().save(scope, {
      title: "Weekly bulletin",
      kind: "text",
      html: "<p>News</p>",
      status: "publish",
      publishAt: later(hoursAhead),
      publishDate: null,
      timeZone: "Australia/Sydney",
      actorUserId: STAFF,
      announcement: staff({ setting: ON, confirmed: true }),
    }),
  );
}

async function status(id: string) {
  const [found] = await direct<{ status: string }[]>`
    select status from app.bulletins where id = ${id}::uuid
  `;
  return found?.status;
}

const log = vi.fn();

const pass = () =>
  inRequest(() =>
    publishDueBulletins({
      checkout,
      now: () => clock,
      promoteDue: (sql, scope) => bulletins(sql).promoteDue(scope),
      log,
    }),
  );

const suspend = (scope: Scope) => direct`
  update platform.communities set suspended_at = now(), suspended_reason = 'other'
  where id = ${scope.communityId}::uuid
`;

const unsuspend = (scope: Scope) => direct`
  update platform.communities set suspended_at = null, suspended_reason = null
  where id = ${scope.communityId}::uuid
`;

describe("a notification", () => {
  const PUSH = { email: false, push: { on: true } };
  const scheduled = (scope: Scope, request: AnnouncementRequest) =>
    inRequest(() =>
      bulletins(appSql, pushing()).save(scope, {
        title: "Weekly bulletin",
        kind: "text",
        html: "<p>News</p>",
        status: "publish",
        publishAt: later(1),
        publishDate: null,
        timeZone: "Australia/Sydney",
        actorUserId: STAFF,
        announcement: request,
      }),
    );

  it("has a confirmation of its own, asked after the email one", async () => {
    const scope = await newScope();
    const both = { ...ON, push: { on: true } };
    for (const [request, code] of [
      [staff({ setting: PUSH }), "push_confirm_required"],
      [staff({ setting: PUSH, confirmed: true }), "push_confirm_required"],
      [staff({ setting: both, pushConfirmed: true }), "email_confirm_required"],
      [staff({ setting: both }), "email_confirm_required"],
      [support({ setting: PUSH, pushConfirmed: true }), "announcement_needs_staff"],
    ] as const) {
      expect(await refusalOf(scheduled(scope, request))).toBe(code);
    }
    expect(await pushCount(scope)).toBe(0);
  });

  it("asks nobody when a scheduled bulletin publishes on time", async () => {
    const scope = await newScope();
    const due = await scheduled(scope, staff({ setting: PUSH, pushConfirmed: true }));
    expect(await pushCount(scope)).toBe(0);
    clock = later(2);
    log.mockClear();
    await inRequest(() =>
      publishDueBulletins({
        checkout,
        now: () => clock,
        promoteDue: (sql, found) => bulletins(sql, pushing()).promoteDue(found),
        log,
      }),
    );
    expect(await status(due.id)).toBe("published");
    expect(await pushCount(scope)).toBe(1);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("publishing on time", () => {
  it("queues the email when it publishes, and not before", async () => {
    const scope = await newScope();
    const due = await scheduleBulletin(scope);
    await pass();
    expect(await status(due.id)).toBe("scheduled");
    expect((await rows(scope))?.emails).toBe(0);

    clock = later(2);
    await pass();
    expect(await status(due.id)).toBe("published");
    expect((await rows(scope))?.emails).toBe(1);
  });

  it("leaves a suspended community waiting, and publishes once it can write", async () => {
    const suspended = await newScope();
    const open = await newScope();
    const waiting = await scheduleBulletin(suspended);
    const due = await scheduleBulletin(open, 1.5);
    await suspend(suspended);
    clock = later(2);
    await pass();
    expect(await status(waiting.id)).toBe("scheduled");
    expect(await status(due.id)).toBe("published");
    expect((await rows(suspended))?.emails).toBe(0);

    await unsuspend(suspended);
    await pass();
    expect(await status(waiting.id)).toBe("published");
    expect((await rows(suspended))?.emails).toBe(1);
  });

  it("goes on to the next community when one fails", async () => {
    const first = await newScope();
    const second = await newScope();
    const failing = await scheduleBulletin(first);
    const due = await scheduleBulletin(second, 1.5);
    clock = later(2);
    log.mockClear();
    await inRequest(() =>
      publishDueBulletins({
        checkout,
        now: () => clock,
        promoteDue: (sql, scope) =>
          scope.communityId === first.communityId
            ? Promise.reject(new Error("synthetic"))
            : bulletins(sql).promoteDue(scope),
        log,
      }),
    );
    expect(await status(failing.id)).toBe("scheduled");
    expect(await status(due.id)).toBe("published");
    expect(log.mock.calls).toEqual([["bulletin_publish_failed", { errorClass: "Error" }]]);
  });
});

describe("the publishing timer", () => {
  it("passes a minute after the last pass ends, never over itself, and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const passes: (() => void)[] = [];
      const timer = startBulletinTimer({
        checkout: (() =>
          new Promise((resolve) => {
            passes.push(() => resolve([] as never));
          })) as Checkout<unknown>,
        now: () => clock,
        promoteDue: () => Promise.resolve(0),
        log,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(passes).toHaveLength(1);
      // A slow pass: nothing else starts however long it takes.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(passes).toHaveLength(1);
      passes[0]!();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(passes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(passes).toHaveLength(2);

      let stopped = false;
      const stop = timer.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      passes[1]!();
      await stop;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(passes).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
