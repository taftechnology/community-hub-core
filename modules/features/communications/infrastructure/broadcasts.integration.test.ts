import { newId } from "@community-hub/db";
import { openCommunityField } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BROADCAST_PAGE_SIZE,
  createBroadcast,
  deleteBroadcast,
  listBroadcasts,
  readBroadcast,
  type BroadcastContext,
  type CreateBroadcastInput,
} from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// Split literals, so a secret scanner never matches a sentinel.
const SUBJECT = "SUBJECT-" + "SENTINEL-1";
const BODY = "BODY-" + "SENTINEL-1\nsecond line";

const T0 = new Date("2031-03-04T05:06:07.000Z");
const userId = newId();

let h: Harness;

beforeAll(async () => {
  h = await openHarness("broadcasts");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

function ctx(scope: Scope, now = T0): BroadcastContext {
  return { ...scope, userId, kms: h.kms, keyArn: KEY_ARN, now };
}

function create(scope: Scope, input: Partial<CreateBroadcastInput> = {}, now = T0) {
  return h.inScope(scope, (tx) =>
    createBroadcast(tx, ctx(scope, now), {
      clientKey: newId(),
      subject: SUBJECT,
      body: BODY,
      scheduledAt: null,
      ...input,
    }),
  );
}

const list = (scope: Scope, input: { status?: unknown; cursor?: unknown } = {}) =>
  h.inScope(scope, (tx) => listBroadcasts(tx, ctx(scope), input));
const read = (scope: Scope, broadcastId: string) =>
  h.inScope(scope, (tx) => readBroadcast(tx, ctx(scope), { broadcastId }));
const remove = (scope: Scope, broadcastId: string) =>
  h.inScope(scope, (tx) => deleteBroadcast(tx, ctx(scope), { broadcastId }));

async function stored(broadcastId: string) {
  const [row] = await h.directSql<
    {
      subject: Uint8Array | null;
      body: Uint8Array | null;
      status: string;
      stop_reason: string | null;
      deleted: boolean;
      due_now: boolean;
    }[]
  >`
    select subject, body, status, stop_reason, deleted_at is not null as deleted,
      next_attempt_at = scheduled_at as due_now
    from app.broadcasts where id = ${broadcastId}::uuid
  `;
  return row;
}

async function audits(orgId: string) {
  return h.directSql<{ action: string; actor: string; targets: string[] }[]>`
    select action, actor_id::text as actor, target_ids::text[] as targets
    from app.audit_events
    where org_id = ${orgId}::uuid and action like 'communications.%'
    order by seq
  `;
}

const setStatus = (broadcastId: string, status: string) =>
  h.directSql`update app.broadcasts set status = ${status} where id = ${broadcastId}::uuid`;

describe("createBroadcast", () => {
  it("stores the subject and message sealed and queues it for now", async () => {
    const scope = await h.newScope();
    const made = await create(scope);
    expect(made.created).toBe(true);

    const row = await stored(made.id);
    expect(row?.status).toBe("scheduled");
    expect(row?.due_now).toBe(true);
    for (const bytes of [row?.subject, row?.body]) {
      expect(Buffer.from(bytes!).includes(Buffer.from("SENTINEL"))).toBe(false);
    }
    // Sealed with their own labels.
    await h.inScope(scope, async (tx) => {
      const open = (label: string, bytes: Uint8Array) =>
        openCommunityField(tx, h.kms, KEY_ARN, { label, rowId: made.id, bytes });
      expect(await open("communications.broadcasts.subject", new Uint8Array(row!.subject!))).toBe(
        SUBJECT,
      );
      expect(await open("communications.broadcasts.body", new Uint8Array(row!.body!))).toBe(BODY);
    });
    expect(await audits(scope.orgId)).toEqual([
      {
        action: "communications.broadcast.queued",
        actor: userId,
        targets: [scope.orgId, scope.communityId, made.id],
      },
    ]);
  });

  it("keeps a scheduled time", async () => {
    const scope = await h.newScope();
    const scheduledAt = new Date(T0.getTime() + 3_600_000);
    const made = await create(scope, { scheduledAt });
    expect((await read(scope, made.id)).scheduledAt).toEqual(scheduledAt);
  });

  it("refuses bad input and writes nothing", async () => {
    const scope = await h.newScope();
    for (const input of [
      { subject: "" },
      { body: "a".repeat(10_001) },
      { scheduledAt: new Date(T0.getTime() + 60_000) },
      { clientKey: "not-an-id" },
    ]) {
      await expect(create(scope, input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect((await list(scope)).broadcasts).toEqual([]);
    expect(await audits(scope.orgId)).toEqual([]);
  });

  it("makes one message for the same key twice, even after the schedule is too near", async () => {
    const scope = await h.newScope();
    const clientKey = newId();
    const scheduledAt = new Date(T0.getTime() + 600_000);
    const first = await create(scope, { clientKey, scheduledAt });
    const later = new Date(T0.getTime() + 590_000);
    const again = await create(scope, { clientKey, scheduledAt }, later);
    expect(again).toEqual({ id: first.id, created: false });
    expect((await list(scope)).broadcasts).toHaveLength(1);
    expect(await audits(scope.orgId)).toHaveLength(1);
  });

  it("makes one message when the same key arrives twice at once", async () => {
    const scope = await h.newScope();
    // The community key exists before the race, as it does for a community with contacts.
    await create(scope);
    const clientKey = newId();
    const [a, b] = await Promise.all([create(scope, { clientKey }), create(scope, { clientKey })]);
    expect(a.id).toBe(b.id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect((await list(scope)).broadcasts).toHaveLength(2);
  });

  it("refuses the same key with different text, or for a deleted message", async () => {
    const scope = await h.newScope();
    const clientKey = newId();
    const made = await create(scope, { clientKey });
    for (const input of [{ subject: "Other" }, { body: "Other" }]) {
      await expect(create(scope, { clientKey, ...input })).rejects.toMatchObject({
        code: "key_reused",
      });
    }
    await remove(scope, made.id);
    await expect(create(scope, { clientKey })).rejects.toMatchObject({ code: "key_reused" });
  });

  it("refuses the same key with a different time", async () => {
    const scope = await h.newScope();
    const at = (ms: number) => new Date(T0.getTime() + ms);
    const scheduled = newId();
    await create(scope, { clientKey: scheduled, scheduledAt: at(3_600_000) });
    for (const scheduledAt of [at(7_200_000), null]) {
      await expect(create(scope, { clientKey: scheduled, scheduledAt })).rejects.toMatchObject({
        code: "key_reused",
      });
    }
    const sentNow = newId();
    await create(scope, { clientKey: sentNow });
    await expect(
      create(scope, { clientKey: sentNow, scheduledAt: at(3_600_000) }),
    ).rejects.toMatchObject({ code: "key_reused" });
    expect((await list(scope)).broadcasts).toHaveLength(2);
  });

  it("returns the first message to a retry after its time has passed", async () => {
    const scope = await h.newScope();
    const clientKey = newId();
    const scheduledAt = new Date(T0.getTime() + 600_000);
    const first = await create(scope, { clientKey, scheduledAt });
    const later = new Date(T0.getTime() + 900_000);
    expect(await create(scope, { clientKey, scheduledAt }, later)).toEqual({
      id: first.id,
      created: false,
    });
    // Once it is due, "send now" asks for nothing that has not happened.
    expect(await create(scope, { clientKey, scheduledAt: null }, later)).toEqual({
      id: first.id,
      created: false,
    });
  });

  it("lets two communities use the same key", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const clientKey = newId();
    const a = await create(scope, { clientKey });
    const b = await create(sibling, { clientKey });
    expect(b.created).toBe(true);
    expect(a.id).not.toBe(b.id);
  });
});

describe("listBroadcasts", () => {
  it("is empty for a community that never sent, and makes no key", async () => {
    const scope = await h.newScope();
    expect(await list(scope)).toEqual({
      broadcasts: [],
      nextCursor: null,
      totals: { total: 0, sent: 0, scheduled: 0 },
    });
    const keys = await h.directSql`
      select 1 from app.community_keys where community_id = ${scope.communityId}::uuid
    `;
    expect(keys).toHaveLength(0);
  });

  it("pages newest first, 25 at a time, with who sent each and its counts", async () => {
    const scope = await h.newScope();
    const ids: string[] = [];
    for (let i = 0; i < BROADCAST_PAGE_SIZE + 1; i += 1) {
      ids.push((await create(scope)).id);
    }
    const newestFirst = [...ids].sort().reverse();
    const first = await list(scope);
    expect(BROADCAST_PAGE_SIZE).toBe(25);
    expect(first.broadcasts.map((b) => b.id)).toEqual(newestFirst.slice(0, 25));
    expect(first.broadcasts[0]).toMatchObject({
      subject: SUBJECT,
      createdBy: userId,
      status: "scheduled",
      counts: { people: 0, sent: 0, failed: 0, unsure: 0, notSent: 0 },
    });
    expect(first.broadcasts[0]).not.toHaveProperty("body");
    const second = await list(scope, { cursor: first.nextCursor });
    expect(second.broadcasts.map((b) => b.id)).toEqual(newestFirst.slice(25));
    expect(second.nextCursor).toBeNull();
  });

  it("filters by status and counts the cards over all of them", async () => {
    const scope = await h.newScope();
    const waiting = await create(scope);
    const sent = await create(scope);
    await setStatus(sent.id, "sent");
    const page = await list(scope, { status: "sent" });
    expect(page.broadcasts.map((b) => b.id)).toEqual([sent.id]);
    expect(page.totals).toEqual({ total: 2, sent: 1, scheduled: 1 });
    expect((await list(scope, { status: "scheduled" })).broadcasts.map((b) => b.id)).toEqual([
      waiting.id,
    ]);
    for (const input of [{ status: "delivered" }, { cursor: "x" }]) {
      await expect(list(scope, input)).rejects.toMatchObject({ code: "invalid_input" });
    }
  });
});

describe("how many may already have a message", () => {
  async function recipients(scope: Scope, broadcastId: string, statuses: string[]) {
    for (const status of statuses) {
      await h.directSql`
        insert into app.broadcast_recipients
          (org_id, community_id, broadcast_id, person_id, status)
        values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${broadcastId}::uuid,
          ${newId()}::uuid, ${status})
      `;
    }
  }

  it("counts sent, unsure and anyone in hand, before the stored counts catch up", async () => {
    const scope = await h.newScope();
    const made = await create(scope);
    expect((await read(scope, made.id)).mayHaveIt).toBe(0);
    await recipients(scope, made.id, ["sent", "unsure", "sending", "pending", "failed", "skipped"]);
    expect((await read(scope, made.id)).mayHaveIt).toBe(3);
  });

  it("keeps the stored counts once the recipient rows are purged", async () => {
    const scope = await h.newScope();
    const made = await create(scope);
    await h.directSql`
      update app.broadcasts set people_count = 5, sent_count = 3, unsure_count = 1,
        failed_count = 1
      where id = ${made.id}::uuid
    `;
    expect((await read(scope, made.id)).mayHaveIt).toBe(4);
  });
});

describe("another community", () => {
  it("can't list, read or delete the message", async () => {
    const scope = await h.newScope();
    const sibling = await h.newCommunityIn(scope.orgId);
    const other = await h.newScope();
    const made = await create(scope);
    for (const outside of [sibling, other]) {
      expect((await list(outside)).totals.total).toBe(0);
      await expect(read(outside, made.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(remove(outside, made.id)).rejects.toMatchObject({ code: "not_found" });
    }
    expect((await stored(made.id))?.deleted).toBe(false);
  });
});

describe("deleteBroadcast", () => {
  it.each([
    ["scheduled", "stopped", "deleted"],
    ["sending", "stopped", "deleted"],
    ["sent", "sent", null],
    ["stopped", "stopped", null],
  ])(
    "removes the text and the history entry of a %s message",
    async (status, after, stopReason) => {
      const scope = await h.newScope();
      const made = await create(scope);
      await setStatus(made.id, status);
      await h.directSql`
        insert into app.broadcast_recipients
          (org_id, community_id, broadcast_id, person_id, status)
        values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${made.id}::uuid,
          ${newId()}::uuid, 'pending')
      `;
      await remove(scope, made.id);

      expect(await stored(made.id)).toMatchObject({
        subject: null,
        body: null,
        deleted: true,
        status: after,
        stop_reason: stopReason,
      });
      const page = await list(scope);
      expect(page.broadcasts).toEqual([]);
      expect(page.totals).toEqual({ total: 0, sent: 0, scheduled: 0 });
      const detail = await read(scope, made.id);
      expect(detail).toMatchObject({ id: made.id, subject: null, body: null, createdBy: userId });
      expect(detail.deletedAt).toEqual(T0);
      // The rows stay, so the unsubscribe links already sent keep working.
      const rows = await h.directSql`
        select 1 from app.broadcast_recipients where broadcast_id = ${made.id}::uuid
      `;
      expect(rows).toHaveLength(1);
      expect((await audits(scope.orgId)).map((a) => a.action)).toEqual([
        "communications.broadcast.queued",
        "communications.broadcast.deleted",
      ]);
    },
  );

  it("does nothing the second time and refuses an unknown id", async () => {
    const scope = await h.newScope();
    const made = await create(scope);
    await remove(scope, made.id);
    await remove(scope, made.id);
    expect(await audits(scope.orgId)).toHaveLength(2);
    await expect(remove(scope, newId())).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("a message to the people who RSVP'd", () => {
  it("is stored with its event, and the key can't be reused for another audience", async () => {
    const scope = await h.newScope();
    const clientKey = newId();
    const eventId = newId();
    const audience = { audience: "event_rsvps", ids: [eventId] };
    const made = await create(scope, { clientKey, audience });
    expect(await create(scope, { clientKey, audience })).toEqual({ id: made.id, created: false });
    for (const other of [undefined, { audience: "event_rsvps", ids: [newId()] }]) {
      await expect(create(scope, { clientKey, audience: other })).rejects.toMatchObject({
        code: "key_reused",
      });
    }
    expect((await read(scope, made.id)).eventId).toBe(eventId);
    expect((await list(scope)).broadcasts.map((row) => row.eventId)).toEqual([eventId]);
  });

  it("is stored without ids when it is for the active members", async () => {
    const scope = await h.newScope();
    const clientKey = newId();
    const audience = { audience: "members", ids: [] };
    const made = await create(scope, { clientKey, audience });
    expect(await create(scope, { clientKey, audience })).toEqual({ id: made.id, created: false });
    await expect(create(scope, { clientKey })).rejects.toMatchObject({ code: "key_reused" });
    expect(await read(scope, made.id)).toMatchObject({ audience: "members", eventId: null });
    expect((await list(scope)).broadcasts.map((row) => row.audience)).toEqual(["members"]);
  });

  it("is refused for an audience a message can't have", async () => {
    const scope = await h.newScope();
    for (const audience of [
      { audience: "contacts", ids: [newId()] },
      { audience: "event_rsvps", ids: [] },
      { audience: "members", ids: [newId()] },
    ]) {
      await expect(create(scope, { audience })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect((await list(scope)).broadcasts).toEqual([]);
  });
});
