import { newId, type AppTransaction } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createBroadcast,
  deleteBroadcast,
  itemChanged,
  listBroadcasts,
  readAnnouncements,
  readBroadcast,
  type AnnouncementItemType,
  type AnnouncementSettingInput,
  type ItemChange,
} from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// Every change to an item against what becomes of its email. The items belong to engagement, so
// an item here is only an id, a type and when it is live.

const userId = newId();
const otherUserId = newId();
const HOUR = 3_600_000;
const NOW = new Date("2031-03-04T05:06:07.000Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

let h: Harness;

beforeAll(async () => {
  h = await openHarness("announcements");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const ON: AnnouncementSettingInput = { email: true, audience: "everyone", ids: [] };
const OFF: AnnouncementSettingInput = { email: false, audience: "everyone", ids: [] };

interface Step {
  // The time of the change, in hours after NOW.
  time?: number;
  wasLive?: boolean;
  // Hours after NOW; null for a draft, rejected, inactive or deleted item.
  liveAt: number | null;
  wasDueAt?: number | null;
  over?: boolean;
  setting?: AnnouncementSettingInput;
  actorUserId?: string | null;
}

type Item = { scope: Scope; type: AnnouncementItemType; id: string };

const newItem = async (type: AnnouncementItemType = "event"): Promise<Item> => ({
  scope: await h.newScope(),
  type,
  id: newId(),
});

function change(item: Item, step: Step): ItemChange {
  return {
    type: item.type,
    id: item.id,
    wasLive: step.wasLive ?? false,
    liveAt: step.liveAt === null ? null : at(step.liveAt),
    wasDueAt: step.wasDueAt === undefined || step.wasDueAt === null ? null : at(step.wasDueAt),
    over: step.over ?? false,
    ...(step.setting === undefined ? {} : { setting: step.setting }),
    actorUserId: step.actorUserId === undefined ? userId : step.actorUserId,
    pushEnabled: true,
    now: at(step.time ?? 0),
  };
}

type Channel = "email" | "push";

// The same step with its setting given to push, and email left off.
const forPush = (step: Step): Step =>
  step.setting === undefined
    ? step
    : {
        ...step,
        setting: {
          email: false,
          push: {
            on: step.setting.email,
            audience: step.setting.audience,
            ids: step.setting.ids,
          },
        },
      };

const apply = (item: Item, step: Step) =>
  h.inScope(item.scope, (tx) => itemChanged(tx, item.scope, change(item, step)));

async function emails(item: Item, channel: Channel = "email") {
  const rows = await h.directSql<
    {
      status: string;
      reason: string | null;
      scheduled_at: Date;
      next_attempt_at: Date;
      audience: string;
      created_by: string;
    }[]
  >`
    select status, stop_reason as reason, scheduled_at, next_attempt_at, audience,
      created_by::text as created_by
    from app.broadcasts
    where org_id = ${item.scope.orgId}::uuid and item_id = ${item.id}::uuid
      and channel = ${channel}
    order by id
  `;
  return rows.map((row) => {
    expect(row.next_attempt_at).toEqual(row.scheduled_at);
    const hours = (new Date(row.scheduled_at).getTime() - NOW.getTime()) / HOUR;
    return row.status === "stopped" ? `${row.reason}@${hours}` : `${row.status}@${hours}`;
  });
}

async function row(item: Item, channel: Channel = "email") {
  const [found] = await h.directSql<
    { enabled: boolean; audience: string; outcome: string | null; set_by: string }[]
  >`
    select enabled, audience, outcome, set_by::text as set_by from app.announcements
    where org_id = ${item.scope.orgId}::uuid and item_id = ${item.id}::uuid
      and channel = ${channel}
  `;
  return found ?? null;
}

// What the sender does when it takes a due email: the statuses and the start time only.
const sender = (item: Item, status: "sending" | "sent") =>
  h.directSql`
    update app.broadcasts set status = ${status}, started_at = now()
    where org_id = ${item.scope.orgId}::uuid and item_id = ${item.id}::uuid
      and status = 'scheduled'
  `;

type Expected = {
  // Each step's email effect.
  email: string[];
  // Every message the item ever had, oldest first: status or stop reason, @ hours after NOW.
  messages: string[];
  outcome: string | null | undefined;
};

const q = "queues";
const m = "moves";
const n = "none";

const TABLE: [string, AnnouncementItemType, (Step | "start" | "finish")[], Expected][] = [
  [
    "a draft with the switch on has no email",
    "event",
    [{ liveAt: null, setting: ON }],
    { email: [n], messages: [], outcome: null },
  ],
  [
    "published at once",
    "event",
    [{ liveAt: 0, setting: ON }],
    { email: [q], messages: ["scheduled@0"], outcome: "queued" },
  ],
  [
    "published later",
    "event",
    [{ liveAt: 24, setting: ON }],
    { email: [q], messages: ["scheduled@24"], outcome: null },
  ],
  [
    "saved again with nothing changed",
    "notice",
    [
      { liveAt: 24, setting: ON },
      { liveAt: 24, setting: ON },
      { liveAt: 24, actorUserId: otherUserId },
    ],
    { email: [q, n, n], messages: ["scheduled@24"], outcome: null },
  ],
  [
    "its time moved",
    "event",
    [{ liveAt: 24, setting: ON }, { liveAt: 48 }],
    { email: [q, m], messages: ["scheduled@48"], outcome: null },
  ],
  [
    "a queued email moved into the past goes at once",
    "event",
    [{ liveAt: 24, setting: ON }, { liveAt: -5 }],
    { email: [q, m], messages: ["scheduled@0"], outcome: "queued" },
  ],
  [
    "unpublished before going live",
    "event",
    [{ liveAt: 24, setting: ON }, { liveAt: null }],
    { email: [q, n], messages: ["withdrawn@24"], outcome: null },
  ],
  [
    "republished before going live",
    "event",
    [{ liveAt: 24, setting: ON }, { liveAt: null }, { liveAt: 30 }],
    { email: [q, n, q], messages: ["withdrawn@24", "scheduled@30"], outcome: null },
  ],
  [
    "a cancelled email is queued again by a later publish",
    "notice",
    [{ liveAt: 24, setting: ON }, { liveAt: null }, { time: 2, liveAt: 2 }],
    { email: [q, n, q], messages: ["withdrawn@24", "scheduled@2"], outcome: "queued" },
  ],
  [
    "deleted before going live",
    "notice",
    [{ liveAt: 24, setting: ON }, { liveAt: null }],
    { email: [q, n], messages: ["withdrawn@24"], outcome: null },
  ],
  [
    "switched off before going live",
    "event",
    [
      { liveAt: 24, setting: ON },
      { liveAt: 24, setting: OFF },
    ],
    { email: [q, n], messages: ["withdrawn@24"], outcome: null },
  ],
  [
    "live with the switch off is never emailed",
    "event",
    [
      { liveAt: 0, setting: OFF },
      { wasLive: true, liveAt: 0, setting: ON },
    ],
    { email: [n, n], messages: [], outcome: "skipped" },
  ],
  [
    "switched on after going live",
    "event",
    [{ wasLive: true, liveAt: -48, setting: ON }],
    { email: [n], messages: [], outcome: "skipped" },
  ],
  [
    "unpublished while its email waits",
    "event",
    [
      { liveAt: 0, setting: ON },
      { wasLive: true, liveAt: null },
    ],
    { email: [q, n], messages: ["withdrawn@0"], outcome: "queued" },
  ],
  [
    "unpublished while sending",
    "event",
    [{ liveAt: 0, setting: ON }, "start", { wasLive: true, liveAt: null }],
    { email: [q, n], messages: ["withdrawn@0"], outcome: "queued" },
  ],
  [
    "republished after going live",
    "event",
    [
      { liveAt: 0, setting: ON },
      { wasLive: true, liveAt: null },
      { liveAt: 0, setting: ON },
      { liveAt: 24 },
    ],
    { email: [q, n, n, n], messages: ["withdrawn@0"], outcome: "queued" },
  ],
  [
    "republished after going live without an email",
    "notice",
    [{ liveAt: 0 }, { wasLive: true, liveAt: null }, { liveAt: 0, setting: ON }],
    { email: [n, n, n], messages: [], outcome: "skipped" },
  ],
  [
    "edited after it was emailed",
    "notice",
    [{ liveAt: 0, setting: ON }, "finish", { wasLive: true, liveAt: 0, setting: OFF }],
    { email: [q, n], messages: ["sent@0"], outcome: "queued" },
  ],
  [
    "a live item's time moved ahead while its email waits",
    "event",
    [
      { liveAt: 0, setting: ON },
      { wasLive: true, liveAt: 24 },
    ],
    { email: [q, m], messages: ["scheduled@24"], outcome: "queued" },
  ],
  [
    "time passed with no write, then an edit",
    "event",
    [
      { liveAt: 24, setting: ON },
      { time: 30, wasLive: true, liveAt: 24, setting: OFF },
    ],
    { email: [q, n], messages: ["scheduled@24"], outcome: "queued" },
  ],
  [
    "time passed with no write, then unpublished",
    "notice",
    [{ liveAt: 24, setting: ON }, "finish", { time: 30, wasLive: true, liveAt: null }],
    { email: [q, n], messages: ["sent@24"], outcome: "queued" },
  ],
  [
    "time passed with the switch off, then switched on",
    "event",
    [
      { liveAt: 24, setting: OFF },
      { time: 30, wasLive: true, liveAt: 24, setting: ON },
    ],
    { email: [n, n], messages: [], outcome: "skipped" },
  ],
  [
    "an event that is over",
    "event",
    [{ liveAt: 0, over: true, setting: ON }],
    { email: [n], messages: [], outcome: "skipped" },
  ],
  [
    "a notice that has expired by the time it would go live",
    "notice",
    [
      { liveAt: 24, setting: ON },
      { liveAt: 24, over: true },
    ],
    { email: [q, n], messages: ["withdrawn@24"], outcome: null },
  ],
  [
    "a scheduled bulletin has no email until it is published",
    "bulletin",
    [
      { liveAt: 24, setting: ON },
      { liveAt: 24, wasDueAt: 24 },
      { liveAt: 48, wasDueAt: 24 },
    ],
    { email: [q, n, m], messages: [], outcome: null },
  ],
  [
    "the timer publishes a scheduled bulletin",
    "bulletin",
    [
      { liveAt: 24, setting: ON },
      { time: 24, liveAt: 24, wasDueAt: 24, actorUserId: null },
    ],
    { email: [q, q], messages: ["scheduled@24"], outcome: "queued" },
  ],
  [
    "a scheduled bulletin with the switch off",
    "bulletin",
    [
      { liveAt: 24, setting: OFF },
      { time: 24, liveAt: 24, actorUserId: null },
    ],
    { email: [n, n], messages: [], outcome: "skipped" },
  ],
  [
    "a published bulletin put back to scheduled",
    "bulletin",
    [{ liveAt: 0, setting: ON }, { wasLive: true, liveAt: 24 }, { liveAt: 0 }],
    { email: [q, n, n], messages: ["withdrawn@0"], outcome: "queued" },
  ],
  [
    "the timer and no row leaves it for a later write to settle",
    "bulletin",
    [
      { liveAt: 0, actorUserId: null },
      { wasLive: true, liveAt: null },
      { liveAt: 0, setting: ON },
    ],
    { email: [n, n, n], messages: [], outcome: "skipped" },
  ],
  [
    "a draft with no setting is left alone",
    "bulletin",
    [{ liveAt: null }],
    { email: [n], messages: [], outcome: undefined },
  ],
];

describe.each<Channel>(["email", "push"])("a change to an item: %s", (channel) => {
  it.each(TABLE)("%s", async (_name, type, steps, expected) => {
    const item = await newItem(type);
    const effects: string[] = [];
    for (const step of steps) {
      if (step === "start" || step === "finish") {
        await sender(item, step === "start" ? "sending" : "sent");
      } else {
        const made = await apply(item, channel === "email" ? step : forPush(step));
        effects.push(made[channel]);
      }
    }
    expect({
      email: effects,
      messages: await emails(item, channel),
      outcome: (await row(item, channel))?.outcome,
    }).toEqual(expected);
  });
});

describe("a change to an item", () => {
  it("queues anew when the audience or who set the switch changes while it waits", async () => {
    const item = await newItem();
    const contact = newId();
    await apply(item, { liveAt: 24, setting: ON });
    const chosen = await apply(item, {
      liveAt: 24,
      setting: { email: true, audience: "contacts", ids: [contact] },
      actorUserId: otherUserId,
    });
    expect(chosen.email).toBe("queues");
    expect(await emails(item)).toEqual(["withdrawn@24", "scheduled@24"]);
    const [, waiting] = await h.directSql<{ audience: string; ids: string[]; by: string }[]>`
      select audience, audience_ids::text[] as ids, created_by::text as by from app.broadcasts
      where item_id = ${item.id}::uuid order by id
    `;
    expect(waiting).toEqual({ audience: "contacts", ids: [contact], by: otherUserId });
    expect(await row(item)).toMatchObject({ audience: "contacts", set_by: otherUserId });
  });

  it("keeps the chosen audience when a setting leaves it out", async () => {
    const item = await newItem();
    const setting = { email: true, audience: "contacts", ids: [newId()] };
    await apply(item, { liveAt: 24, setting });
    const kept = await apply(item, {
      liveAt: 24,
      setting: { email: true },
      actorUserId: otherUserId,
    });
    expect(kept.email).toBe("none");
    expect(await row(item)).toMatchObject({ audience: "contacts", set_by: userId });
  });

  it("refuses a bad setting and writes nothing", async () => {
    const item = await newItem();
    for (const setting of [
      { email: "yes" },
      { email: true, audience: "contacts", ids: [] },
      { email: true, audience: "groups", ids: Array.from({ length: 101 }, () => newId()) },
      { email: true, ids: [] },
    ]) {
      await expect(apply(item, { liveAt: 0, setting })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(apply(item, { liveAt: 0, setting: ON, actorUserId: null })).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(await row(item)).toBeNull();
  });

  it("is undone with the caller's transaction", async () => {
    const item = await newItem();
    await expect(
      h.inScope(item.scope, async (tx) => {
        await itemChanged(tx, item.scope, change(item, { liveAt: 0, setting: ON }));
        throw new Error("the item write failed");
      }),
    ).rejects.toThrow("the item write failed");
    expect(await row(item)).toBeNull();
    expect(await emails(item)).toEqual([]);
  });

  it("is kept apart from another community's item of the same id", async () => {
    const item = await newItem();
    await apply(item, { liveAt: 0, setting: ON });
    const elsewhere = { ...item, scope: await h.newScope() };
    const read = await h.inScope(elsewhere.scope, (tx) =>
      readAnnouncements(tx, elsewhere.scope, { type: item.type, itemIds: [item.id] }),
    );
    expect(read.size).toBe(0);
  });
});

// Two transactions for one item: the second starts while the first still holds the row.
async function together(item: Item, step: Step) {
  let second!: Promise<{ email: string }>;
  const first = await h.inScope(item.scope, async (tx: AppTransaction) => {
    const made = await itemChanged(tx, item.scope, change(item, step));
    second = apply(item, step);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return made;
  });
  return [first.email, (await second).email];
}

describe("two saves at once", () => {
  it("queue one email when neither found a row", async () => {
    const item = await newItem();
    expect(await together(item, { liveAt: 0, setting: ON })).toEqual(["queues", "none"]);
    expect(await emails(item)).toEqual(["scheduled@0"]);
  });

  it("queue one email on a row that was there", async () => {
    const item = await newItem();
    await apply(item, { liveAt: null, setting: OFF });
    expect(await together(item, { liveAt: 24, setting: ON })).toEqual(["queues", "none"]);
    expect(await emails(item)).toEqual(["scheduled@24"]);
  });
});

describe("reading the setting", () => {
  it("gives the state and counts, and who was chosen only when asked", async () => {
    const item = await newItem();
    const ids = [newId()];
    await apply(item, { liveAt: 24, setting: { email: true, audience: "contacts", ids } });
    const read = (withIds?: boolean) =>
      h.inScope(item.scope, async (tx) => {
        const found = await readAnnouncements(tx, item.scope, {
          type: item.type,
          itemIds: [item.id, newId()],
          ...(withIds === undefined ? {} : { withIds }),
        });
        expect(found.size).toBe(1);
        return found.get(item.id);
      });
    const state = {
      email: true,
      audience: "contacts",
      outcome: null,
      message: {
        status: "scheduled",
        stopReason: null,
        scheduledAt: at(24),
        counts: { people: 0, sent: 0, failed: 0, unsure: 0, notSent: 0 },
      },
      push: { on: false, audience: "everyone", outcome: null, message: null },
    };
    expect(await read()).toEqual(state);
    expect(await read(true)).toEqual({ ...state, ids });
    // Cancelled before going live: it will be queued again, so there is no message to show.
    await apply(item, { liveAt: null });
    expect(await read()).toEqual({ ...state, message: null });
  });
});

describe("the audit", () => {
  it("records switching on, a change of audience, queued and stopped, with ids only", async () => {
    const item = await newItem();
    const { orgId, communityId } = item.scope;
    await apply(item, { liveAt: 0, setting: ON });
    await apply(item, { wasLive: true, liveAt: null });
    const later = { ...item, id: newId() };
    await apply(later, {
      liveAt: 24,
      setting: { email: true, audience: "contacts", ids: [newId()] },
    });
    const rows = await h.directSql<
      { action: string; actor_kind: string; actor: string | null; targets: string[] }[]
    >`
      select action, actor_kind, actor_id::text as actor, target_ids::text[] as targets
      from app.audit_events where org_id = ${orgId}::uuid order by seq
    `;
    const messages = await h.directSql<{ id: string; item_id: string }[]>`
      select id::text as id, item_id::text as item_id from app.broadcasts
      where org_id = ${orgId}::uuid
    `;
    const of = (id: string) => messages.find((message) => message.item_id === id)!.id;
    const entry = (name: string, ...targets: string[]) => ({
      action: `communications.announcement.${name}`,
      actor_kind: "user",
      actor: userId,
      targets: [orgId, communityId, ...targets],
    });
    expect(rows).toEqual([
      entry("enabled", item.id),
      entry("queued", item.id, of(item.id)),
      entry("stopped", item.id, of(item.id)),
      entry("enabled", later.id),
      entry("audience_changed", later.id),
      entry("queued", later.id, of(later.id)),
    ]);
  });

  it("names the system when the timer publishes", async () => {
    const item = await newItem("bulletin");
    await apply(item, { liveAt: 24, setting: ON });
    await apply(item, { time: 24, liveAt: 24, actorUserId: null });
    const rows = await h.directSql<{ actor_kind: string; actor: string | null }[]>`
      select actor_kind, actor_id::text as actor from app.audit_events
      where org_id = ${item.scope.orgId}::uuid and action = 'communications.announcement.queued'
    `;
    expect(rows).toEqual([{ actor_kind: "system", actor: null }]);
  });
});

describe("an announcement and Broadcast Messages", () => {
  it("never appears in the history, its counts or the delete route", async () => {
    const item = await newItem();
    await apply(item, { liveAt: 0, setting: ON });
    const ctx = { ...item.scope, userId, kms: h.kms, keyArn: KEY_ARN, now: NOW };
    const made = await h.inScope(item.scope, (tx) =>
      createBroadcast(tx, ctx, {
        clientKey: newId(),
        subject: "Synthetic subject",
        body: "Synthetic body",
        scheduledAt: null,
      }),
    );
    const page = await h.inScope(item.scope, (tx) => listBroadcasts(tx, ctx));
    expect(page.broadcasts.map((found) => found.id)).toEqual([made.id]);
    expect(page.totals).toEqual({ total: 1, sent: 0, scheduled: 1 });

    const [announcement] = await h.directSql<{ id: string }[]>`
      select id::text as id from app.broadcasts where item_id = ${item.id}::uuid
    `;
    for (const run of [readBroadcast, deleteBroadcast]) {
      await expect(
        h.inScope<unknown>(item.scope, (tx) => run(tx, ctx, { broadcastId: announcement!.id })),
      ).rejects.toMatchObject({ code: "not_found" });
    }
    expect(await emails(item)).toEqual(["scheduled@0"]);
  });
});
