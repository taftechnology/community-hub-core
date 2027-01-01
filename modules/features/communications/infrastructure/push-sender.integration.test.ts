import { newId } from "@community-hub/db";
import { createPerson, setPersonStatus } from "@community-hub/people";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createPushSender,
  itemChanged,
  type AudienceMembers,
  type ItemChange,
  type PushItemNow,
  type PushItems,
  type PushOutcome,
  type PushRoutes,
  type PushSend,
  type PushSenderDeps,
  purgeSenderRows,
} from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// The push sender against the real database, with a fake clock and a fake provider for each
// platform. Phones and people are synthetic.

const userId = newId();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const APP = "synthetic-app";
const TOPIC = "org.example.synthetic";

let h: Harness;
// In the past, so a notification queued "now" on this clock is due on the database's.
let clockMs = 0;
const now = () => new Date(clockMs);

beforeAll(async () => {
  h = await openHarness("push-sender");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

beforeEach(async () => {
  clockMs = Date.now() - 20 * MINUTE;
  // A claim reaches every community, so nothing left by another test may still be due.
  await h.directSql`
    update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
  `;
});

// A provider for each platform that records what it was asked to send.
function fakeProviders() {
  const box = {
    sent: [] as (PushSend & { platform: "ios" | "android" })[],
    tokens: () => box.sent.map((push) => push.token),
    answer: (async () => ({ kind: "sent" })) as (
      push: PushSend & { platform: "ios" | "android" },
    ) => Promise<PushOutcome>,
    // Null: push can't be sent for the community.
    ready: true,
    iosTopic: TOPIC as string | null,
    reads: 0,
  };
  const provider = (platform: "ios" | "android") => ({
    async send(push: PushSend) {
      const asked = { ...push, platform };
      box.sent.push(asked);
      return box.answer(asked);
    },
  });
  const ios = provider("ios");
  const android = provider("android");
  const routes = async (): Promise<PushRoutes | null> => {
    box.reads += 1;
    if (!box.ready) {
      return null;
    }
    const topic = box.iosTopic;
    return ({ platform }) =>
      platform === "android"
        ? { provider: android, topic: null }
        : topic === null
          ? null
          : { provider: ios, topic };
  };
  return { box, routes };
}

function fakeItems(state: PushItemNow = { state: "live", title: "Synthetic item" }) {
  const box = { state, reads: 0 };
  const port: PushItems = {
    async read() {
      box.reads += 1;
      return box.state;
    },
  };
  return { box, port };
}

const groups = new Map<string, string[]>();
const members: AudienceMembers = {
  async groupMemberIds(_tx, _scope, { groupIds }) {
    return (groupIds ?? [...groups.keys()]).flatMap((id) => groups.get(id) ?? []);
  },
  async rsvpPersonIds() {
    return [];
  },
  async eventExists() {
    return false;
  },
  async activeMemberIds() {
    return [];
  },
};

// Counts open transactions, and can fail one of them.
function database() {
  const db = {
    open: 0,
    calls: 0,
    failAt: 0,
    run: async <T>(run: (sql: Sql) => Promise<T>): Promise<T> => {
      db.calls += 1;
      if (db.calls === db.failAt) {
        throw new Error("synthetic stop");
      }
      db.open += 1;
      try {
        return await run(h.app as unknown as Sql);
      } finally {
        db.open -= 1;
      }
    },
  };
  return db;
}

function world(overrides: Partial<PushSenderDeps> = {}) {
  const providers = fakeProviders();
  const items = fakeItems();
  const sender = createPushSender({
    app: database().run,
    items: items.port,
    members,
    routes: providers.routes,
    blocked: async () => null,
    siteTitle: async () => "Synthetic Parish",
    facts: async () => ({ name: "Synthetic Community", siteUrl: "https://synthetic.example.test" }),
    now,
    ...overrides,
  });
  return { sender, push: providers.box, item: items.box };
}

// Phones in the order the sender takes them, by id.
async function phones(
  scope: Scope,
  count: number,
  platform: "ios" | "android" | ((n: number) => "ios" | "android") = "ios",
  personId: (n: number) => string | null = () => null,
) {
  const made: { id: string; token: string }[] = [];
  const ids = Array.from({ length: count }, () => newId()).sort();
  for (let n = 1; n <= count; n += 1) {
    const id = ids[n - 1]!;
    const token = `synthetic-token-${id}`;
    const of = typeof platform === "function" ? platform(n) : platform;
    await h.directSql`
      insert into app.push_devices
        (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at, last_seen_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, ${APP}, ${of}, ${token},
        ${personId(n)}, ${now().toISOString()}, ${now().toISOString()})
    `;
    made.push({ id, token });
  }
  return made;
}

async function notify(
  scope: Scope,
  audience: { audience: string; ids: string[] } = { audience: "everyone", ids: [] },
  over: Partial<ItemChange> = {},
) {
  const itemId = newId();
  const change: ItemChange = {
    type: "event",
    id: itemId,
    wasLive: false,
    liveAt: now(),
    wasDueAt: null,
    over: false,
    actorUserId: userId,
    pushEnabled: true,
    setting: { email: false, push: { on: true, ...audience } },
    now: now(),
    ...over,
  };
  await h.inScope(scope, (tx) => itemChanged(tx, scope, change));
  const [row] = await h.directSql<{ id: string }[]>`
    select id::text as id from app.broadcasts where item_id = ${itemId} and channel = 'push'
  `;
  return { id: row!.id, itemId, change };
}

async function message(id: string) {
  const [row] = await h.directSql<
    {
      status: string;
      stop_reason: string | null;
      finished: boolean;
      leased: boolean;
      started_at: Date | null;
      scheduled_at: Date;
      next_attempt_at: Date;
      people: number;
      sent: number;
      failed: number;
      unsure: number;
      not_sent: number;
    }[]
  >`
    select status, stop_reason, finished_at is not null as finished,
      lease_token is not null as leased, started_at, scheduled_at, next_attempt_at,
      people_count as people, sent_count as sent, failed_count as failed,
      unsure_count as unsure, not_sent_count as not_sent
    from app.broadcasts where id = ${id}
  `;
  const found = row!;
  return {
    ...found,
    started_at: found.started_at === null ? null : new Date(found.started_at),
    scheduled_at: new Date(found.scheduled_at),
    next_attempt_at: new Date(found.next_attempt_at),
  };
}

const counts = async (id: string) => {
  const { people, sent, failed, unsure, not_sent } = await message(id);
  return { people, sent, failed, unsure, notSent: not_sent };
};

const statuses = async (id: string) =>
  (
    await h.directSql<{ status: string }[]>`
      select status from app.push_recipients where broadcast_id = ${id} order by device_id
    `
  ).map((row) => row.status);

const retries = async (id: string) =>
  (
    await h.directSql<{ status: string; retry_at: string | null; platform: string }[]>`
      select r.status, r.retry_at, d.platform from app.push_recipients r
      join app.push_devices d on d.org_id = r.org_id and d.id = r.device_id
      where r.broadcast_id = ${id} order by r.device_id
    `
  ).map((row) => ({ ...row, retry_at: row.retry_at === null ? null : new Date(row.retry_at) }));

const deviceIds = async (scope: Scope) =>
  (
    await h.directSql<{ id: string }[]>`
      select id::text as id from app.push_devices where community_id = ${scope.communityId}
      order by id
    `
  ).map((row) => row.id);

// Passes until one sends nothing.
async function drain({ sender, push }: ReturnType<typeof world>) {
  for (let n = 0; n < 20; n += 1) {
    const before = push.sent.length;
    if (!(await sender.pass()) || push.sent.length === before) {
      return;
    }
  }
  throw new Error("the sender never came to rest");
}

// What a later sender finds once a stopped one's lease has run out.
async function expireLease(id: string) {
  await h.directSql`
    update app.broadcasts
    set lease_until = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
    where id = ${id}
  `;
}

describe("a pass", () => {
  it("sends each phone once, with the words of the notification, and finishes", async () => {
    const scope = await h.newScope();
    const made = await phones(scope, 3, (n) => (n === 2 ? "android" : "ios"));
    const { id, itemId } = await notify(scope);
    const due = (await message(id)).scheduled_at;
    const { sender, push } = world();

    expect(await sender.pass()).toBe(true);
    expect(await sender.pass()).toBe(false);
    expect(push.tokens().sort()).toEqual(made.map((phone) => phone.token).sort());
    const first = push.sent.find((asked) => asked.token === made[0]!.token);
    expect(first).toEqual({
      platform: "ios",
      heading: "Synthetic Parish",
      text: "New event: Synthetic item",
      data: { site_url: "https://synthetic.example.test", type: "event", id: itemId },
      token: made[0]!.token,
      topic: TOPIC,
      collapseId: id,
      expiresAt: new Date(due.getTime() + 48 * HOUR),
    });
    expect(push.sent.find((asked) => asked.token === made[1]!.token)).toMatchObject({
      platform: "android",
      topic: null,
    });
    expect(await message(id)).toMatchObject({ status: "sent", finished: true, leased: false });
    expect(await counts(id)).toEqual({ people: 3, sent: 3, failed: 0, unsure: 0, notSent: 0 });
  });

  it("uses the community's own name before there is a Site Title", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    await notify(scope);
    const { sender, push } = world({ siteTitle: async () => null });
    await sender.pass();
    expect(push.sent[0]!.heading).toBe("Synthetic Community");
  });

  it("marks the phones and commits before any request, with no transaction open", async () => {
    const scope = await h.newScope();
    await phones(scope, 2);
    const { id } = await notify(scope);
    const db = database();
    const { sender, push } = world({ app: db.run });
    const seen: unknown[] = [];
    push.answer = async () => {
      seen.push([await statuses(id), db.open]);
      return { kind: "sent" };
    };
    await sender.pass();
    expect(seen).toEqual([
      [["sending", "sending"], 0],
      [["sending", "sending"], 0],
    ]);
  });

  it("takes 100 phones a pass, and the rest at once after", async () => {
    const scope = await h.newScope();
    await phones(scope, 101);
    const { id } = await notify(scope);
    const { sender, push } = world();
    await sender.pass();
    expect(push.sent).toHaveLength(100);
    expect(await message(id)).toMatchObject({ status: "sending", leased: false });
    expect(await counts(id)).toEqual({ people: 101, sent: 100, failed: 0, unsure: 0, notSent: 1 });
    await sender.pass();
    expect(push.sent).toHaveLength(101);
    expect(await message(id)).toMatchObject({ status: "sent" });
  }, 60_000);

  it("finishes a notification with nobody to reach", async () => {
    const scope = await h.newScope();
    const { id } = await notify(scope);
    const { sender } = world();
    await sender.pass();
    expect(await message(id)).toMatchObject({ status: "sent", finished: true, people: 0 });
  });
});

describe("at most once", () => {
  it("leaves the phones a crash had marked as unsure, and sends the rest", async () => {
    const scope = await h.newScope();
    await phones(scope, 102);
    const { id } = await notify(scope);
    const db = database();
    const w = world({ app: db.run });
    const { sender, push } = w;
    // claim, take over, mark, then the write of the answers.
    db.failAt = 4;
    await expect(sender.pass()).rejects.toThrow("synthetic stop");
    expect(push.sent).toHaveLength(100);
    expect((await statuses(id)).filter((status) => status === "sending")).toHaveLength(100);

    await expireLease(id);
    await drain(w);
    expect(push.sent).toHaveLength(102);
    expect(new Set(push.tokens()).size).toBe(102);
    expect(await counts(id)).toEqual({ people: 102, sent: 2, failed: 0, unsure: 100, notSent: 0 });
    // A notification with unsure phones still finishes.
    expect(await message(id)).toMatchObject({ status: "sent", finished: true });
  }, 60_000);

  it("never sends again when the answer is lost", async () => {
    const scope = await h.newScope();
    await phones(scope, 2);
    const { id } = await notify(scope);
    const w = world();
    const { push } = w;
    push.answer = async () => {
      if (push.sent.length === 1) {
        return { kind: "unsure" };
      }
      throw new Error("synthetic: the connection dropped");
    };
    await drain(w);
    clockMs += HOUR;
    await drain(w);
    expect(push.sent).toHaveLength(2);
    expect(await statuses(id)).toEqual(["unsure", "unsure"]);
    expect(await message(id)).toMatchObject({ status: "sent", finished: true, unsure: 2 });
  });

  it("puts a phone back when nothing was sent, and tries after a minute", async () => {
    const scope = await h.newScope();
    await phones(scope, 2);
    const { id } = await notify(scope);
    const w = world();
    const { sender, push } = w;
    push.answer = async () => ({ kind: "not_sent" });
    await sender.pass();
    expect(await statuses(id)).toEqual(["pending", "pending"]);
    expect((await message(id)).next_attempt_at).toEqual(new Date(clockMs + MINUTE));
    push.answer = async () => ({ kind: "sent" });
    clockMs += MINUTE;
    await drain(w);
    expect(await statuses(id)).toEqual(["sent", "sent"]);
  });

  it("writes nothing once it has lost the lease", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    const { id } = await notify(scope);
    const { sender, push } = world();
    push.answer = async () => {
      await h.directSql`
        update app.broadcasts set lease_token = gen_random_uuid() where id = ${id}
      `;
      return { kind: "gone", at: null };
    };
    await sender.pass();
    expect(await statuses(id)).toEqual(["sending"]);
    expect(await deviceIds(scope)).toHaveLength(1);
  });
});

describe("a connection that may be dead", () => {
  const QUARTER = 15 * MINUTE;

  it("holds a platform's other phones when nothing from it was answered", async () => {
    for (const down of ["ios", "android"] as const) {
      const scope = await h.newScope();
      const other = down === "ios" ? "android" : "ios";
      // Fifty of each in the first batch, and ten more of each waiting.
      await phones(scope, 120, (n) => (n % 2 === 0 ? down : other));
      const { id } = await notify(scope);
      const w = world();
      const { push } = w;
      // Some requests left unanswered, the rest never left.
      let asked = 0;
      push.answer = async (request) => {
        if (request.platform !== down) {
          return { kind: "sent" };
        }
        asked += 1;
        return asked % 2 === 0 ? { kind: "not_sent" } : { kind: "unsure" };
      };
      await drain(w);
      // The other platform finished; the silent one was asked once.
      expect(push.sent).toHaveLength(110);
      const rows = await retries(id);
      expect(rows.filter((row) => row.platform === other && row.status === "sent")).toHaveLength(
        60,
      );
      const waiting = rows.filter((row) => row.platform === down && row.status === "pending");
      expect(waiting).toHaveLength(35);
      for (const row of waiting) {
        expect(row.retry_at).toEqual(new Date(clockMs + QUARTER));
      }
      expect(rows.filter((row) => row.status === "unsure")).toHaveLength(25);
      expect(await message(id)).toMatchObject({
        status: "sending",
        next_attempt_at: new Date(clockMs + QUARTER),
      });
      await h.directSql`update app.broadcasts set status = 'stopped' where id = ${id}`;
    }
  }, 90_000);

  it("carries on at once when other phones of that platform were answered", async () => {
    const scope = await h.newScope();
    await phones(scope, 101);
    const { id } = await notify(scope);
    const { sender, push } = world();
    let asked = 0;
    push.answer = async () => {
      asked += 1;
      return asked === 1 ? { kind: "rejected" } : { kind: "unsure" };
    };
    await sender.pass();
    expect((await message(id)).next_attempt_at).toEqual(new Date(clockMs));
    expect((await retries(id))[100]).toMatchObject({ status: "pending", retry_at: null });
    await sender.pass();
    expect(push.sent).toHaveLength(101);
  }, 60_000);
});

describe("what Apple and Google answer", () => {
  it("marks each answer, and waits as long as it says", async () => {
    const cases: [PushOutcome, string, number | null][] = [
      [{ kind: "sent" }, "sent", null],
      [{ kind: "bad_token" }, "failed", null],
      [{ kind: "rejected" }, "failed", null],
      [{ kind: "phone_wait" }, "pending", 2 * MINUTE],
      [{ kind: "platform_wait", ms: 7 * MINUTE }, "pending", 7 * MINUTE],
      [{ kind: "key_refused" }, "pending", 15 * MINUTE],
      [{ kind: "not_sent" }, "pending", MINUTE],
      [{ kind: "unsure" }, "unsure", null],
    ];
    for (const [answer, status, wait] of cases) {
      const scope = await h.newScope();
      await phones(scope, 1);
      const { id } = await notify(scope);
      const refused: string[] = [];
      const { sender, push } = world({ keyRefused: (platform) => refused.push(platform) });
      push.answer = async () => answer;
      await sender.pass();
      const [row] = await retries(id);
      expect([answer.kind, row!.status, row!.retry_at]).toEqual([
        answer.kind,
        status,
        wait === null ? null : new Date(clockMs + wait),
      ]);
      // Every answer keeps the phone but one that says it has ended.
      expect(await deviceIds(scope)).toHaveLength(1);
      expect(refused).toEqual(answer.kind === "key_refused" ? ["ios"] : []);
    }
  }, 60_000);

  it("deletes a phone whose token has ended", async () => {
    const scope = await h.newScope();
    await phones(scope, 2);
    const { id } = await notify(scope);
    const { sender, push } = world();
    push.answer = async () =>
      push.sent.length === 1
        ? { kind: "gone", at: null }
        : { kind: "gone", at: new Date(clockMs + 1) };
    await sender.pass();
    expect(await deviceIds(scope)).toEqual([]);
    expect(await statuses(id)).toEqual(["failed", "failed"]);
    expect(await message(id)).toMatchObject({ status: "sent", failed: 2 });
  });

  it("keeps a phone that said yes after its token ended, or has another token now", async () => {
    const scope = await h.newScope();
    const made = await phones(scope, 2);
    await notify(scope);
    const ended = new Date(clockMs - HOUR);
    const { sender, push } = world();
    push.answer = async (asked) => {
      if (asked.token === made[0]!.token) {
        return { kind: "gone", at: ended };
      }
      await h.directSql`
        update app.push_devices set token = ${`new-${asked.token}`} where id = ${made[1]!.id}
      `;
      return { kind: "gone", at: null };
    };
    await sender.pass();
    expect(await deviceIds(scope)).toEqual(made.map((phone) => phone.id));
  });

  it("puts off every waiting phone of a platform, and lets the other finish", async () => {
    for (const down of ["android", "ios"] as const) {
      const scope = await h.newScope();
      // 100 in the first batch of both kinds, and one more of each waiting.
      await phones(scope, 102, (n) => (n % 2 === 0 ? "android" : "ios"));
      const { id } = await notify(scope);
      const w = world();
      const { push } = w;
      push.answer = async (asked) =>
        asked.platform === down ? { kind: "platform_wait", ms: 30 * MINUTE } : { kind: "sent" };
      await drain(w);
      // The one more phone of the platform that is down was never asked.
      expect(push.sent).toHaveLength(101);
      const rows = await retries(id);
      for (const row of rows) {
        expect([row.status, row.retry_at]).toEqual(
          row.platform === down ? ["pending", new Date(clockMs + 30 * MINUTE)] : ["sent", null],
        );
      }
      expect((await message(id)).next_attempt_at).toEqual(new Date(clockMs + 30 * MINUTE));
      await h.directSql`update app.broadcasts set status = 'stopped' where id = ${id}`;
    }
  }, 90_000);

  it("takes the earliest time when only waiting phones are left", async () => {
    const scope = await h.newScope();
    await phones(scope, 2, (n) => (n === 1 ? "android" : "ios"));
    const { id } = await notify(scope);
    const { sender, push } = world();
    push.answer = async (asked) =>
      asked.platform === "android"
        ? { kind: "platform_wait", ms: 40 * MINUTE }
        : { kind: "phone_wait" };
    await sender.pass();
    expect((await message(id)).next_attempt_at).toEqual(new Date(clockMs + 2 * MINUTE));
    // Claimed again with nothing due yet: it moves on rather than spin.
    await expireLease(id);
    expect(await sender.pass()).toBe(true);
    expect(push.sent).toHaveLength(2);
    expect(await message(id)).toMatchObject({
      next_attempt_at: new Date(clockMs + 2 * MINUTE),
      leased: false,
      status: "sending",
    });
  });
});

describe("checks before each batch", () => {
  async function adult(scope: Scope): Promise<string> {
    return h.inScope(scope, async (tx) => {
      const made = await createPerson(tx, h.kms, KEY_ARN, {
        now: now(),
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Synthetic",
        familyName: "Adult",
        email: `${newId()}@mail.example.test`,
        phone: null,
        actorUserId: userId,
      });
      return made.personId;
    });
  }

  it("doesn't send to a phone that turned off, or whose person no longer belongs", async () => {
    const scope = await h.newScope();
    const people = [await adult(scope), await adult(scope), await adult(scope)];
    // The first batch is one person's, so the other two are still waiting.
    const made = await phones(scope, 102, "ios", (n) =>
      n <= 100 ? people[0]! : n === 101 ? people[1]! : people[2]!,
    );
    const { id } = await notify(scope, { audience: "contacts", ids: people });
    const w = world();
    const { sender, push } = w;
    await sender.pass();
    expect(push.sent).toHaveLength(100);

    await h.directSql`delete from app.push_devices where id = ${made[100]!.id}`;
    await h.inScope(scope, (tx) =>
      setPersonStatus(tx, {
        personId: people[2]!,
        status: "inactive",
        version: 1,
        actorUserId: userId,
        now: now(),
      }),
    );
    await drain(w);
    expect(push.sent).toHaveLength(100);
    expect(await counts(id)).toEqual({ people: 102, sent: 100, failed: 0, unsure: 0, notSent: 2 });
    expect((await statuses(id)).slice(100)).toEqual(["skipped", "skipped"]);
    expect(await message(id)).toMatchObject({ status: "sent", finished: true });
  }, 60_000);

  it("stops when the item is unpublished between two batches", async () => {
    const scope = await h.newScope();
    await phones(scope, 101);
    const { id } = await notify(scope);
    const w = world();
    const { sender, push, item } = w;
    await sender.pass();
    item.state = { state: "gone" };
    await drain(w);
    expect(push.sent).toHaveLength(100);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "withdrawn",
      finished: true,
    });
    expect((await statuses(id))[100]).toBe("skipped");
    const audits = await h.directSql`
      select 1 from app.audit_events
      where org_id = ${scope.orgId} and action = 'communications.push_announcement.stopped'
    `;
    expect(audits).toHaveLength(1);
  }, 60_000);

  it("closes the phones when staff unpublish the item", async () => {
    const scope = await h.newScope();
    await phones(scope, 2);
    const { id, change } = await notify(scope);
    const { sender, push } = world();
    push.answer = async () => ({ kind: "phone_wait" });
    await sender.pass();
    await h.directSql`
      update app.push_recipients set status = 'sending'
      where broadcast_id = ${id} and device_id = (
        select min(device_id::text)::uuid from app.push_recipients where broadcast_id = ${id})
    `;
    await h.inScope(scope, (tx) =>
      itemChanged(tx, scope, {
        ...change,
        wasLive: true,
        liveAt: null,
        setting: { email: false },
      }),
    );
    expect(await statuses(id)).toEqual(["unsure", "skipped"]);
    expect(await counts(id)).toEqual({ people: 2, sent: 0, failed: 0, unsure: 1, notSent: 1 });
    expect(await message(id)).toMatchObject({ status: "stopped", finished: true });
  });

  it("moves to the item's new time, and only looks again for one not yet public", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    const { id } = await notify(scope);
    const due = (await message(id)).scheduled_at;
    const { sender, push, item } = world();

    item.state = { state: "pending" };
    await sender.pass();
    expect(await message(id)).toMatchObject({
      scheduled_at: due,
      next_attempt_at: new Date(clockMs + MINUTE),
      leased: false,
      status: "scheduled",
    });

    await expireLease(id);
    const moved = new Date(Date.now() + HOUR);
    item.state = { state: "later", at: moved };
    await sender.pass();
    expect(await message(id)).toMatchObject({ scheduled_at: moved, next_attempt_at: moved });
    expect(push.sent).toEqual([]);
  });

  it("stops at once for a community that can't send", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    const { id } = await notify(scope);
    const { sender, push } = world({ blocked: async () => "suspended" });
    await sender.pass();
    expect(push.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "suspended" });
  });

  it("waits while the settings are off, part way through too", async () => {
    const scope = await h.newScope();
    await phones(scope, 101);
    const { id } = await notify(scope);
    const { sender, push } = world();
    push.ready = false;
    await sender.pass();
    expect(await message(id)).toMatchObject({
      status: "scheduled",
      started_at: null,
      leased: false,
      next_attempt_at: new Date(clockMs + MINUTE),
    });

    push.ready = true;
    await expireLease(id);
    await sender.pass();
    push.ready = false;
    await sender.pass();
    expect(push.sent).toHaveLength(100);
    // Read once for each batch, and never kept.
    expect(push.reads).toBe(3);
    expect(await message(id)).toMatchObject({ status: "sending", leased: false });
  }, 60_000);

  it("makes iPhones wait when the app has no iPhone id, and sends to Android", async () => {
    const scope = await h.newScope();
    await phones(scope, 2, (n) => (n === 1 ? "ios" : "android"));
    const { id } = await notify(scope);
    const w = world();
    const { push } = w;
    push.iosTopic = null;
    await drain(w);
    expect(push.sent.map((asked) => asked.platform)).toEqual(["android"]);
    expect(await statuses(id)).toEqual(["pending", "sent"]);
    expect((await message(id)).next_attempt_at).toEqual(new Date(clockMs + MINUTE));
  });

  it("lets email and push go whatever the other is doing", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    // An email due earlier, whose service is paused.
    await h.directSql`
      insert into app.broadcasts
        (org_id, community_id, id, client_key, created_by, status, scheduled_at, next_attempt_at,
         kind, item_type, item_id, audience, audience_ids, channel)
      values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${newId()}, ${userId},
        'scheduled', ${new Date(clockMs - HOUR).toISOString()},
        ${new Date(clockMs - HOUR).toISOString()}, 'announcement',
        'event', ${newId()}, 'everyone', '{}', 'email')
    `;
    const { id } = await notify(scope);
    const w = world();
    await drain(w);
    expect(await message(id)).toMatchObject({ status: "sent" });
    const email = await h.directSql<{ status: string; leased: boolean }[]>`
      select status, lease_token is not null as leased from app.broadcasts
      where community_id = ${scope.communityId} and channel = 'email'
    `;
    expect(email).toEqual([{ status: "scheduled", leased: false }]);
  });
});

describe("every notification ends", () => {
  it("stops 48 hours after it was due, with waiting phones skipped", async () => {
    const start = clockMs;
    for (const ready of [true, false]) {
      clockMs = start;
      const scope = await h.newScope();
      await phones(scope, 101);
      const { id } = await notify(scope);
      const { sender, push } = world();
      await sender.pass();
      const due = (await message(id)).scheduled_at.getTime();
      push.ready = ready;
      push.answer = async () => ({ kind: "platform_wait", ms: HOUR });
      clockMs = due + 48 * HOUR - 30_000;
      // The next wait would pass its end, so it looks again at the end.
      await sender.pass();
      expect((await message(id)).next_attempt_at).toEqual(new Date(due + 48 * HOUR));

      clockMs = due + 48 * HOUR;
      await expireLease(id);
      await sender.pass();
      expect(await message(id)).toMatchObject({
        status: "stopped",
        stop_reason: "expired",
        finished: true,
        leased: false,
      });
      expect((await statuses(id))[100]).toBe("skipped");
      expect((await statuses(id)).filter((status) => status === "pending")).toEqual([]);
    }
  }, 90_000);

  it("stops one that never started while the settings were off", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    const { id } = await notify(scope);
    const { sender, push } = world();
    push.ready = false;
    clockMs += 48 * HOUR;
    await sender.pass();
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "expired",
      finished: true,
      started_at: null,
    });
  });

  it("stops on time even when the community can't be read", async () => {
    const scope = await h.newScope();
    const { id } = await notify(scope);
    const { sender } = world({
      blocked: async () => {
        throw new Error("synthetic read failure");
      },
    });
    clockMs += 48 * HOUR;
    await sender.pass();
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "expired" });
  });
});

describe("4 in 15 minutes", () => {
  it("makes the fifth wait, then sends it", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    const w = world();
    const { sender, push } = w;
    const start = clockMs;
    for (let n = 0; n < 4; n += 1) {
      await notify(scope);
      await drain(w);
      clockMs += MINUTE;
    }
    const fifth = await notify(scope);
    const due = (await message(fifth.id)).scheduled_at;
    await sender.pass();
    expect(push.sent).toHaveLength(4);
    expect(await message(fifth.id)).toMatchObject({
      status: "scheduled",
      started_at: null,
      leased: false,
      scheduled_at: due,
      next_attempt_at: new Date(start + 15 * MINUTE),
    });
    clockMs = start + 15 * MINUTE;
    await expireLease(fifth.id);
    await drain(w);
    expect(push.sent).toHaveLength(5);

    // Another community has its own four.
    const other = await h.newScope();
    await phones(other, 1);
    await notify(other);
    await drain(w);
    expect(push.sent).toHaveLength(6);
  });

  it("holds with two senders at once", async () => {
    const scope = await h.newScope();
    await phones(scope, 1);
    for (let n = 0; n < 8; n += 1) {
      await notify(scope);
    }
    const a = world();
    const b = world();
    // Each sender claims its own, and both try to start at the same moment.
    for (let n = 0; n < 4; n += 1) {
      await Promise.all([a.sender.pass(), b.sender.pass()]);
    }
    expect(a.push.sent.length + b.push.sent.length).toBe(4);
  });
});

describe("the purge", () => {
  it("removes old phones and old recipient rows in every community", async () => {
    const scope = await h.newScope();
    const made = await phones(scope, 2);
    await h.directSql`
      update app.push_devices set last_seen_at = now() - interval '13 months'
      where id = ${made[0]!.id}
    `;
    expect(await purgeSenderRows(database().run, "push")).toBeGreaterThanOrEqual(1);
    expect(await deviceIds(scope)).toEqual([made[1]!.id]);
  });
});
