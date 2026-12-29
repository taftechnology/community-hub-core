import { createHash } from "node:crypto";

import { newId } from "@community-hub/db";
import {
  createHousehold,
  createPerson,
  hidePerson,
  setPersonStatus,
  updatePerson,
} from "@community-hub/people";
import type { Sql } from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createBroadcast,
  createBroadcastSender,
  deleteBroadcast,
  itemChanged,
  type AnnouncementItemNow,
  type AnnouncementItems,
  type AnnouncementSettingInput,
  type AudienceMembers,
  type BroadcastSenderDeps,
  type BulkMailMessage,
  type BulkMailResult,
  type CommunityBlock,
} from "../public/index.js";
import { KEY_ARN, openHarness, type Harness, type Scope } from "../test/fixtures/harness.js";

// The sender against the real database, with a fake clock and a fake mail port. Fixture people are
// synthetic.

const actorUserId = newId();
const HOUR = 3_600_000;
const BASE = "https://api.example.test";

let h: Harness;
// In the past, so a message queued "now" on this clock is due on the database's.
let clockMs = 0;
const now = () => new Date(clockMs);

beforeAll(async () => {
  h = await openHarness("sender");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

beforeEach(async () => {
  clockMs = Date.now() - 2 * HOUR;
  // A claim reaches every community, so nothing left by another test may still be due.
  await h.directSql`
    update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
  `;
});

async function person(
  scope: Scope,
  email: string,
  householdId: string | null = null,
): Promise<string> {
  return h.inScope(scope, async (tx) => {
    const made = await createPerson(tx, h.kms, KEY_ARN, {
      now: now(),
      // A person in a household has a date of birth, which can later be corrected.
      declaredAdult: householdId === null,
      householdId,
      dateOfBirth: householdId === null ? null : "1990-01-01",
      givenName: "Synthetic",
      familyName: "Adult",
      email,
      phone: null,
      actorUserId,
    });
    return made.personId;
  });
}

const address = (n: number) => `person${String(n)}@mail.example.test`;

// A community with `count` adults. Ids are UUIDv7, so the sender takes them in this order.
// `inFamily` puts the nth adult in a household, so that they can be corrected to a child.
async function community(count: number, inFamily: number | null = null) {
  const scope = await h.newScope();
  const people: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    const household =
      n === inFamily
        ? await h.inScope(scope, (tx) =>
            createHousehold(tx, h.kms, KEY_ARN, { now: now(), label: "Family", actorUserId }),
          )
        : null;
    people.push(await person(scope, address(n), household?.householdId ?? null));
  }
  return { scope, people };
}

async function queue(scope: Scope, scheduledAt: Date | null = null): Promise<string> {
  const made = await h.inScope(scope, (tx) =>
    createBroadcast(
      tx,
      { ...scope, userId: actorUserId, kms: h.kms, keyArn: KEY_ARN, now: now() },
      { clientKey: newId(), subject: "Synthetic subject", body: "Synthetic body", scheduledAt },
    ),
  );
  return made.id;
}

type Mailbox = {
  sent: BulkMailMessage[];
  to: () => string[];
  onSend: (message: BulkMailMessage, n: number) => Promise<BulkMailResult>;
  send: (message: BulkMailMessage) => Promise<BulkMailResult>;
};

function mailbox(): Mailbox {
  const box: Mailbox = {
    sent: [],
    to: () => box.sent.map((message) => message.to),
    onSend: async () => "sent",
    send: async (message) => {
      box.sent.push(message);
      return box.onSend(message, box.sent.length);
    },
  };
  return box;
}

// Runs each transaction on the app pool, and can stop the sender at one of them.
function database() {
  const db = {
    calls: 0,
    open: 0,
    failAt: 0,
    failAfterCommit: false,
    run: async <T>(run: (sql: Sql) => Promise<T>): Promise<T> => {
      db.calls += 1;
      const failing = db.calls === db.failAt;
      if (failing && !db.failAfterCommit) {
        throw new Error("synthetic stop before the transaction");
      }
      db.open += 1;
      try {
        const result = await run(h.app as unknown as Sql);
        if (failing) {
          throw new Error("synthetic stop after the transaction");
        }
        return result;
      } finally {
        db.open -= 1;
      }
    },
  };
  return db;
}

// The items as engagement would answer for them, by id. An id with nothing set is gone.
function fakeItems() {
  const now = new Map<string, AnnouncementItemNow>();
  const asked: { type: string; id: string; website: string | null }[] = [];
  const port: AnnouncementItems = {
    async read(_tx, _scope, { type, id, website }) {
      asked.push({ type, id, website });
      return now.get(id) ?? { state: "gone" };
    },
  };
  const live = (id: string, title = "Synthetic item", text = "Synthetic item text") => {
    now.set(id, { state: "live", title, text });
  };
  return { now, asked, live, port };
}

// Groups and events held in memory.
function fakeMembers() {
  const groups = new Map<string, string[]>();
  const events = new Map<string, string[]>();
  const memberships = new Set<string>();
  const narrow = (ids: string[], personId?: string) =>
    personId === undefined ? ids : ids.filter((id) => id === personId);
  const port: AudienceMembers = {
    async groupMemberIds(_tx, _scope, { groupIds, personId }) {
      const chosen = groupIds ?? [...groups.keys()];
      return narrow(
        chosen.flatMap((id) => groups.get(id) ?? []),
        personId,
      );
    },
    async rsvpPersonIds(_tx, _scope, { eventId, personId }) {
      return narrow(events.get(eventId) ?? [], personId);
    },
    async eventExists(_tx, _scope, { eventId }) {
      return events.has(eventId);
    },
    async activeMemberIds(_tx, _scope, { personId }) {
      return narrow([...memberships], personId);
    },
  };
  return { groups, events, memberships, port };
}

// A brake that holds when told to, and counts what was handed to the mail port.
function fakeBrake() {
  const box = {
    held: false,
    count: 0,
    holds: async () => box.held,
    sent: () => {
      box.count += 1;
    },
  };
  return box;
}

function sender(mail: Mailbox, overrides: Partial<BroadcastSenderDeps> = {}) {
  return createBroadcastSender({
    app: database().run,
    kms: h.kms,
    keyArn: KEY_ARN,
    mail,
    blocked: async () => null,
    communityName: async () => "Synthetic Community",
    community: async () => ({
      name: "Synthetic Parish",
      postalAddress: "PO Box 1",
      replyTo: "office@parish.example.test",
      website: "https://parish.example.test",
    }),
    items: fakeItems().port,
    members: fakeMembers().port,
    brake: fakeBrake(),
    unsubscribeBaseUrl: BASE,
    mailPerSecond: 50,
    now,
    sleep: async (ms) => {
      clockMs += ms;
    },
    ...overrides,
  });
}

async function message(broadcastId: string) {
  const [row] = await h.directSql<
    {
      status: string;
      stop_reason: string | null;
      started: boolean;
      finished: boolean;
      leased: boolean;
      next_attempt_at: Date;
      people: number;
      sent: number;
      failed: number;
      unsure: number;
      not_sent: number;
    }[]
  >`
    select status, stop_reason, started_at is not null as started,
      finished_at is not null as finished, lease_token is not null as leased, next_attempt_at,
      people_count as people, sent_count as sent, failed_count as failed,
      unsure_count as unsure, not_sent_count as not_sent
    from app.broadcasts where id = ${broadcastId}::uuid
  `;
  return row!;
}

const counts = async (broadcastId: string) => {
  const { people, sent, failed, unsure, not_sent } = await message(broadcastId);
  expect(people).toBe(sent + failed + unsure + not_sent);
  return { people, sent, failed, unsure, notSent: not_sent };
};

async function recipients(broadcastId: string) {
  return h.directSql<{ person_id: string; status: string; token_hash: Uint8Array | null }[]>`
    select person_id::text as person_id, status, token_hash from app.broadcast_recipients
    where broadcast_id = ${broadcastId}::uuid order by person_id
  `;
}

const statuses = async (broadcastId: string) =>
  (await recipients(broadcastId)).map((row) => row.status);

// What a later sender finds once a stopped one's lease has run out.
async function expireLease(broadcastId: string) {
  await h.directSql`
    update app.broadcasts
    set lease_until = now() - interval '1 second', next_attempt_at = now() - interval '1 second'
    where id = ${broadcastId}::uuid
  `;
}

async function stopAudits(scope: Scope) {
  return h.directSql<{ kind: string; actor: string | null; targets: string[] }[]>`
    select actor_kind as kind, actor_id::text as actor, target_ids::text[] as targets
    from app.audit_events
    where org_id = ${scope.orgId}::uuid and action = 'communications.broadcast.stopped'
  `;
}

const tokenOf = (m: BulkMailMessage) => new URL(m.unsubscribeUrl).searchParams.get("t")!;
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const hex = (bytes: Uint8Array | null) =>
  bytes === null ? null : Buffer.from(bytes).toString("hex");

describe("a pass", () => {
  it("sends each person one email of their own, and finishes the message", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    const s = sender(mail);

    expect(await s.pass()).toBe(true);
    expect(mail.to()).toEqual([address(1), address(2), address(3)]);
    expect(await s.pass()).toBe(false);
    expect(mail.sent).toHaveLength(3);

    const [first] = mail.sent;
    expect(first).toMatchObject({
      fromName: "Synthetic Parish",
      replyTo: "office@parish.example.test",
      subject: "Synthetic subject",
    });
    expect(first!.unsubscribeUrl).toMatch(
      /^https:\/\/api\.example\.test\/v1\/public\/unsubscribe\?t=[A-Za-z0-9_-]{43}$/,
    );
    expect(first!.text).toBe(
      `Synthetic body\n\n--\nSynthetic Parish\nPO Box 1\n\nUnsubscribe: ${first!.unsubscribeUrl}\n`,
    );
    // Only the hash is stored, and each person's is their own.
    const rows = await recipients(id);
    expect(rows.map((row) => hex(row.token_hash))).toEqual(
      mail.sent.map((m) => hashOf(tokenOf(m))),
    );
    expect(new Set(mail.sent.map(tokenOf)).size).toBe(3);

    expect(await message(id)).toMatchObject({
      status: "sent",
      stop_reason: null,
      started: true,
      finished: true,
      leased: false,
    });
    expect(await counts(id)).toEqual({ people: 3, sent: 3, failed: 0, unsure: 0, notSent: 0 });
  });

  it("commits the mark and the hash first, and holds no transaction while sending", async () => {
    const { scope } = await community(1);
    const id = await queue(scope);
    const mail = mailbox();
    const db = database();
    const seen: unknown[] = [];
    mail.onSend = async (m) => {
      const rows = await recipients(id);
      seen.push([
        rows[0]?.status,
        hex(rows[0]?.token_hash ?? null) === hashOf(tokenOf(m)),
        db.open,
      ]);
      return "sent";
    };
    await sender(mail, { app: db.run }).pass();
    expect(seen).toEqual([["sending", true, 0]]);
  });

  it("claims nothing before the scheduled time", async () => {
    const { scope } = await community(1);
    const id = await queue(scope, new Date(Date.now() + HOUR));
    const mail = mailbox();
    expect(await sender(mail).pass()).toBe(false);
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "scheduled", started: false });
  });

  it("finishes a message that has nobody to go to", async () => {
    const scope = await h.newScope();
    const id = await queue(scope);
    const mail = mailbox();
    await sender(mail).pass();
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "sent", finished: true, people: 0 });
  });

  it("waits between emails for the rate it was given", async () => {
    const { scope } = await community(3);
    await queue(scope);
    const waits: number[] = [];
    await sender(mailbox(), {
      mailPerSecond: 1,
      sleep: async (ms) => {
        waits.push(ms);
        clockMs += ms;
      },
    }).pass();
    expect(waits).toEqual([1000, 1000]);
  });

  it("takes 25 people, then lets another community's message have its turn", async () => {
    const a = await community(26);
    const aId = await queue(a.scope);
    clockMs += 1;
    const b = await h.newScope();
    await person(b, "other@mail.example.test");
    await queue(b);
    const mail = mailbox();
    const s = sender(mail);

    await s.pass();
    expect(mail.sent).toHaveLength(25);
    expect(await message(aId)).toMatchObject({ status: "sending", leased: false });
    expect(await counts(aId)).toEqual({ people: 26, sent: 25, failed: 0, unsure: 0, notSent: 1 });
    await s.pass();
    expect(mail.to().slice(25)).toEqual(["other@mail.example.test"]);
    await s.pass();
    expect(mail.to().slice(26)).toEqual([address(26)]);
    expect(await message(aId)).toMatchObject({ status: "sent" });
  }, 60_000);
});

describe("the name it sends from", () => {
  const unnamed = async () => ({ name: null, postalAddress: null, replyTo: null, website: null });

  it("uses the community's own name before a Site Title is saved, read outside a transaction", async () => {
    const { scope } = await community(2);
    await queue(scope);
    const mail = mailbox();
    const db = database();
    const reads: unknown[] = [];
    await sender(mail, {
      app: db.run,
      community: unnamed,
      communityName: async (asked) => {
        reads.push([asked, db.open]);
        return "Synthetic Community";
      },
    }).pass();
    expect(reads).toEqual([[scope, 0]]);
    expect(mail.sent.map((m) => m.fromName)).toEqual([
      "Synthetic Community",
      "Synthetic Community",
    ]);
    expect(mail.sent[0]?.text).toContain("\n\n--\nSynthetic Community\n\nUnsubscribe: ");
  });

  it("doesn't read it when there is a Site Title", async () => {
    const { scope } = await community(1);
    await queue(scope);
    let reads = 0;
    await sender(mailbox(), {
      communityName: async () => {
        reads += 1;
        return "Synthetic Community";
      },
    }).pass();
    expect(reads).toBe(0);
  });
});

describe("stopping and starting again", () => {
  for (const failAfterCommit of [false, true]) {
    it(`never sends twice when a transaction fails ${failAfterCommit ? "after" : "before"} its commit`, async () => {
      let step = 0;
      let reached = true;
      while (reached) {
        step += 1;
        const { scope } = await community(2);
        const id = await queue(scope);
        const mail = mailbox();
        const db = database();
        db.failAt = step;
        db.failAfterCommit = failAfterCommit;
        const s = sender(mail, { app: db.run });
        await s.pass().catch(() => undefined);
        reached = db.calls >= step;
        db.failAt = 0;

        await expireLease(id);
        await s.pass();
        await expireLease(id);
        await s.pass();

        expect(new Set(mail.to()).size, `step ${String(step)}`).toBe(mail.sent.length);
        expect(await message(id)).toMatchObject({ status: "sent" });
        const total = await counts(id);
        expect(total.people).toBe(2);
        expect(total.sent + total.unsure, `step ${String(step)}`).toBe(2);
        // Nobody is missed: a person not emailed is shown as unsure, never as sent.
        expect(total.sent).toBeLessThanOrEqual(mail.sent.length);
      }
      // The claim, the start, the list, two people at two transactions each, and the end.
      expect(step).toBeGreaterThan(7);
    }, 120_000);
  }

  it("sends each person one email with two senders at once", async () => {
    const { scope } = await community(4);
    const id = await queue(scope);
    const mail = mailbox();
    await Promise.all([sender(mail).pass(), sender(mail).pass()]);
    expect([...mail.to()].sort()).toEqual([1, 2, 3, 4].map(address));
    expect(await counts(id)).toMatchObject({ people: 4, sent: 4 });
  });

  it("stops a sender whose lease another has taken", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const first = mailbox();
    const second = mailbox();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const inSecond = new Promise<void>((resolve) => {
      entered = resolve;
    });
    second.onSend = async (_m, n) => {
      if (n === 1) {
        entered();
        await held;
      }
      return "sent";
    };
    let secondPass: Promise<boolean> | undefined;
    first.onSend = async () => {
      await expireLease(id);
      secondPass = sender(second).pass();
      await inSecond;
      return "sent";
    };

    await sender(first).pass();
    expect(first.to()).toEqual([address(1)]);
    release();
    await secondPass;
    expect(second.to()).toEqual([address(2), address(3)]);
    // The first person's answer came after the lease was lost: they stay unsure.
    expect(await statuses(id)).toEqual(["unsure", "sent", "sent"]);
    expect(await counts(id)).toEqual({ people: 3, sent: 2, failed: 0, unsure: 1, notSent: 0 });
  });
});

describe("what the mail service answers", () => {
  it("never retries an unsure person, and counts a refusal as failed", async () => {
    const { scope } = await community(4);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async (_m, n) => {
      if (n === 1) {
        return "unsure";
      }
      if (n === 2) {
        throw new Error("synthetic timeout");
      }
      // The throttle makes a second pass happen.
      return n === 3 ? "refused" : n === 4 ? "throttled" : "sent";
    };
    const s = sender(mail);
    // Each unsure or throttled answer ends its pass.
    for (let pass = 0; pass < 4; pass += 1) {
      await s.pass();
    }
    expect(mail.to()).toEqual([1, 2, 3, 4, 4].map(address));
    expect(await statuses(id)).toEqual(["unsure", "unsure", "failed", "sent"]);
    expect(await counts(id)).toEqual({ people: 4, sent: 1, failed: 1, unsure: 2, notSent: 0 });
  });

  it("loses one person a pass while the mail service is out, and sends the rest after", async () => {
    const { scope } = await community(5);
    const id = await queue(scope);
    const mail = mailbox();
    let out = true;
    mail.onSend = async (_m, n) => {
      if (!out) {
        return "sent";
      }
      if (n === 2) {
        throw new Error("synthetic network fault");
      }
      return "unsure";
    };
    const s = sender(mail);
    for (let pass = 1; pass <= 3; pass += 1) {
      await s.pass();
      expect(mail.sent, `pass ${String(pass)}`).toHaveLength(pass);
      const paused = await message(id);
      expect(paused).toMatchObject({ status: "sending", leased: false });
      expect(new Date(paused.next_attempt_at).getTime()).toBe(clockMs + 15 * 60_000);
    }
    out = false;
    await s.pass();
    expect(mail.to()).toEqual([1, 2, 3, 4, 5].map(address));
    expect(await counts(id)).toEqual({ people: 5, sent: 2, failed: 0, unsure: 3, notSent: 0 });
    expect(await message(id)).toMatchObject({ status: "sent" });
  });

  it("leaves a result it couldn't record as unsure, without pausing for it", async () => {
    const { scope } = await community(2);
    const id = await queue(scope);
    const mail = mailbox();
    const db = database();
    mail.onSend = async () => {
      db.failAt = db.calls + 1;
      return "sent";
    };
    const s = sender(mail, { app: db.run });
    await expect(s.pass()).rejects.toThrow("synthetic stop");
    expect(await statuses(id)).toEqual(["sending", "pending"]);
    await expireLease(id);
    mail.onSend = async () => "sent";
    await s.pass();
    // The row taken over doesn't hold up the next person.
    expect(mail.to()).toEqual([address(1), address(2)]);
    expect(await statuses(id)).toEqual(["unsure", "sent"]);
    expect(await message(id)).toMatchObject({ status: "sent" });
  });

  it("puts a throttled person back and pauses the message 15 minutes", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async (_m, n) => (n === 2 ? "throttled" : "sent");
    const s = sender(mail);
    await s.pass();

    expect(mail.sent).toHaveLength(2);
    const rows = await recipients(id);
    expect(rows.map((row) => row.status)).toEqual(["sent", "pending", "pending"]);
    expect(rows[1]?.token_hash).toBeNull();
    const paused = await message(id);
    expect(paused).toMatchObject({ status: "sending", leased: false });
    expect(new Date(paused.next_attempt_at).getTime()).toBe(clockMs + 15 * 60_000);
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });

    await expireLease(id);
    await s.pass();
    expect(mail.to()).toEqual([1, 2, 2, 3].map(address));
    expect(await counts(id)).toMatchObject({ sent: 3, notSent: 0 });
  });
});

describe("what changes while a message is going", () => {
  it("stops before the next person when the message is deleted", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async () => {
      await h.inScope(scope, (tx) =>
        deleteBroadcast(
          tx,
          { ...scope, userId: actorUserId, kms: h.kms, keyArn: KEY_ARN, now: now() },
          { broadcastId: id },
        ),
      );
      return "sent";
    };
    await sender(mail).pass();
    expect(mail.sent).toHaveLength(1);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "deleted",
      leased: false,
    });
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
    expect(await stopAudits(scope)).toEqual([]);
  });

  for (const reason of ["suspended", "read_only", "no_plan"] as const) {
    it(`stops before the next person when the community is ${reason}`, async () => {
      const { scope } = await community(3);
      const id = await queue(scope);
      const mail = mailbox();
      let block: CommunityBlock | null = null;
      mail.onSend = async () => {
        block = reason;
        return "sent";
      };
      const s = sender(mail, { blocked: async () => block });
      await s.pass();
      expect(mail.sent).toHaveLength(1);
      expect(await message(id)).toMatchObject({
        status: "stopped",
        stop_reason: reason,
        finished: true,
        leased: false,
      });
      expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
      expect(await stopAudits(scope)).toEqual([
        { kind: "system", actor: null, targets: [scope.orgId, scope.communityId, id] },
      ]);
      expect(await s.pass()).toBe(false);
    });
  }

  it("stops a due message of a community that can't send, before any list", async () => {
    const { scope } = await community(1);
    const id = await queue(scope);
    const mail = mailbox();
    await sender(mail, { blocked: async () => "suspended" }).pass();
    expect(mail.sent).toEqual([]);
    expect(await recipients(id)).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "suspended" });
    expect(await stopAudits(scope)).toHaveLength(1);
  });

  it("skips anyone who no longer qualifies after the list was made", async () => {
    const { scope, people } = await community(8, 6);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async (_m, n) => {
      if (n > 1) {
        return "sent";
      }
      const [, byPerson, byAddress, inactive, deleted, child, moved] = people as string[];
      // Unsubscribed by contact, and by the address under another contact.
      await h.directSql`
        insert into app.email_unsubscribes
          (org_id, community_id, email_bidx, person_id, created_at, source)
        values
          (${scope.orgId}::uuid, ${scope.communityId}::uuid, null, ${byPerson!}::uuid, now(), 'link'),
          (${scope.orgId}::uuid, ${scope.communityId}::uuid,
           (select email_bidx from app.persons where id = ${byAddress!}::uuid),
           ${newId()}::uuid, now(), 'link')
      `;
      await h.inScope(scope, async (tx) => {
        await setPersonStatus(tx, {
          personId: inactive!,
          version: 1,
          status: "inactive",
          actorUserId,
        });
        await hidePerson(tx, { personId: deleted!, actorUserId });
        await updatePerson(tx, h.kms, KEY_ARN, {
          now: now(),
          personId: moved!,
          version: 1,
          changes: { email: "moved@mail.example.test" },
          actorUserId,
        });
      });
      // Corrected to a child, as a confirmed merge or correction leaves the row: no service
      // function turns an adult into a child, so it is written as the table holds one.
      await h.directSql`
        update app.persons
        set is_minor = true, age_basis = 'date_of_birth',
          date_of_birth = ${`${String(new Date().getUTCFullYear() - 8)}-01-01`},
          given_name_restricted = convert_to(given_name, 'UTF8'),
          family_name_restricted = convert_to(family_name, 'UTF8'),
          given_name = null, family_name = null
        where id = ${child!}::uuid
      `;
      return "sent";
    };
    await sender(mail).pass();
    expect(mail.to()).toEqual([address(1), "moved@mail.example.test", address(8)]);
    expect(await statuses(id)).toEqual([
      "sent",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "sent",
      "sent",
    ]);
    expect(await counts(id)).toEqual({ people: 8, sent: 3, failed: 0, unsure: 0, notSent: 5 });
    expect(await message(id)).toMatchObject({ status: "sent" });
  });

  it("copes with recipient rows purged with their contacts", async () => {
    const { scope, people } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async (_m, n) => {
      if (n === 1) {
        // The person in hand and the next one.
        await h.directSql`
          delete from app.broadcast_recipients
          where broadcast_id = ${id}::uuid and person_id in (${people[0]!}::uuid, ${people[1]!}::uuid)
        `;
      }
      return "sent";
    };
    await sender(mail).pass();
    expect(mail.to()).toEqual([address(1), address(3)]);
    expect(await message(id)).toMatchObject({ status: "sent" });
    expect(await counts(id)).toEqual({ people: 1, sent: 1, failed: 0, unsure: 0, notSent: 0 });
  });

  it("sends each community's message only to its own contacts", async () => {
    const a = await community(1);
    const b = await h.newScope();
    await person(b, "other@mail.example.test");
    const sibling = await h.newCommunityIn(a.scope.orgId);
    await person(sibling, "sibling@mail.example.test");
    const id = await queue(a.scope);
    const mail = mailbox();
    const s = sender(mail);
    await s.pass();
    expect(mail.to()).toEqual([address(1)]);
    expect(await counts(id)).toMatchObject({ people: 1 });
  });
});

describe("48 hours after the time it was due", () => {
  it("stops and counts the rest as not sent", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    mail.onSend = async (_m, n) => (n === 2 ? "throttled" : "sent");
    const s = sender(mail);
    await s.pass();
    clockMs += 48 * HOUR;
    await expireLease(id);
    await s.pass();
    expect(mail.sent).toHaveLength(2);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "expired",
      finished: true,
    });
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
    expect(await stopAudits(scope)).toHaveLength(1);
  });

  it("still sends just before that", async () => {
    const { scope } = await community(1);
    await queue(scope);
    clockMs += 48 * HOUR;
    const mail = mailbox();
    await sender(mail).pass();
    expect(mail.sent).toHaveLength(1);
  });
});

describe("a message that can't be prepared", () => {
  // The harness's key service, except that it opens no key while `down`.
  function faultyKms() {
    const fault = { down: true };
    const kms = new Proxy(h.kms, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        return async (...args: unknown[]) => {
          if (fault.down) {
            throw new Error("synthetic key fault");
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { fault, kms };
  }

  it("stops as expired once more than 48 hours late", async () => {
    const { scope } = await community(2);
    const id = await queue(scope);
    clockMs += 48 * HOUR + 1;
    const mail = mailbox();
    const s = sender(mail, { kms: faultyKms().kms });

    expect(await s.pass()).toBe(true);
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "expired",
      finished: true,
      leased: false,
    });
    expect(await stopAudits(scope)).toHaveLength(1);
  });

  it("is tried again inside the window, and sent once the key works", async () => {
    const { scope } = await community(2);
    const id = await queue(scope);
    const mail = mailbox();
    const { fault, kms } = faultyKms();
    const s = sender(mail, { kms });

    await expect(s.pass()).rejects.toThrow("synthetic key fault");
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "scheduled", stop_reason: null });
    fault.down = false;
    await expireLease(id);
    await s.pass();
    expect(mail.to()).toEqual([address(1), address(2)]);
    expect(await message(id)).toMatchObject({ status: "sent" });
  });
});

describe("shutting down", () => {
  it("records the email in hand, sends no more and lets the message go", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const mail = mailbox();
    let stopping = false;
    mail.onSend = async () => {
      stopping = true;
      return "sent";
    };
    const s = sender(mail);
    await s.pass(() => stopping);
    expect(mail.sent).toHaveLength(1);
    expect(await statuses(id)).toEqual(["sent", "pending", "pending"]);
    expect(await message(id)).toMatchObject({ status: "sending", leased: false });
    expect(await s.pass(() => stopping)).toBe(false);
    expect(mail.sent).toHaveLength(1);
  });
});

describe("the hourly purge", () => {
  async function oldSignUp(scope: Scope) {
    await h.directSql`
      insert into app.newsletter_sign_ups
        (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
         wording_version, created_at)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid,
        ${Buffer.from("e")}, ${Buffer.from("g")}, ${Buffer.from("f")}, ${Buffer.from("b")},
        ${Buffer.from(newId())}, 1, now() - interval '8 days')
    `;
  }

  const signUps = async (scope: Scope) =>
    (
      await h.directSql`
        select 1 from app.newsletter_sign_ups where org_id = ${scope.orgId}::uuid
      `
    ).length;

  it("removes newsletter sign-ups never confirmed", async () => {
    const scope = await h.newScope();
    await oldSignUp(scope);
    expect(await sender(mailbox()).purge()).toBeGreaterThanOrEqual(1);
    expect(await signUps(scope)).toBe(0);
  });

  it("runs the second purge when the first fails, and says one failed", async () => {
    const scope = await h.newScope();
    await oldSignUp(scope);
    const db = database();
    db.failAt = 1;
    await expect(sender(mailbox(), { app: db.run }).purge()).rejects.toThrow("synthetic stop");
    expect(await signUps(scope)).toBe(0);
  });

  it("removes recipient rows more than a year old", async () => {
    const { scope } = await community(1);
    const id = await queue(scope);
    const s = sender(mailbox());
    await s.pass();
    await h.directSql`
      update app.broadcast_recipients set attempted_at = now() - interval '366 days'
      where broadcast_id = ${id}::uuid
    `;
    expect(await s.purge()).toBeGreaterThanOrEqual(1);
    expect(await recipients(id)).toEqual([]);
  });
});

// An item whose email is queued, as a publish would leave it.
async function announce(
  scope: Scope,
  options: { setting?: AnnouncementSettingInput; type?: "bulletin" | "notice" | "event" } = {},
): Promise<{ itemId: string; id: string }> {
  const itemId = newId();
  await h.inScope(scope, (tx) =>
    itemChanged(tx, scope, {
      type: options.type ?? "bulletin",
      id: itemId,
      wasLive: false,
      liveAt: now(),
      wasDueAt: null,
      over: false,
      actorUserId,
      setting: options.setting ?? { email: true },
      pushEnabled: false,
      now: now(),
    }),
  );
  const [row] = await h.directSql<{ id: string }[]>`
    select id::text as id from app.broadcasts where item_id = ${itemId}::uuid
  `;
  return { itemId, id: row!.id };
}

async function times(broadcastId: string) {
  const [row] = await h.directSql<{ scheduled_at: Date; next_attempt_at: Date }[]>`
    select scheduled_at, next_attempt_at from app.broadcasts where id = ${broadcastId}::uuid
  `;
  return [new Date(row!.scheduled_at).getTime(), new Date(row!.next_attempt_at).getTime()];
}

async function announcementStops(scope: Scope) {
  return h.directSql<{ targets: string[] }[]>`
    select target_ids::text[] as targets from app.audit_events
    where org_id = ${scope.orgId}::uuid and action = 'communications.announcement.stopped'
  `;
}

describe("an announcement", () => {
  it("takes its subject and text from the item, and says why it was sent", async () => {
    const { scope } = await community(2);
    const { itemId, id } = await announce(scope, { type: "notice" });
    const items = fakeItems();
    items.live(itemId, "Fete\non Sunday", "Fete on Sunday\n\nCome along.");
    const mail = mailbox();
    await sender(mail, { items: items.port }).pass();

    expect(mail.to()).toEqual([address(1), address(2)]);
    const [first] = mail.sent;
    expect(first!.subject).toBe("Synthetic Parish: Fete on Sunday");
    expect(first!.text).toBe(
      `Fete on Sunday\n\nCome along.\n\n--\nYou received this because you are on Synthetic Parish's email list.\nPO Box 1\n\nUnsubscribe: ${first!.unsubscribeUrl}\n`,
    );
    expect(items.asked[0]).toEqual({
      type: "notice",
      id: itemId,
      website: "https://parish.example.test",
    });
    expect(await message(id)).toMatchObject({ status: "sent" });
  });

  it("gives an edited text only to the people still waiting", async () => {
    const { scope } = await community(3);
    const { itemId } = await announce(scope);
    const items = fakeItems();
    items.live(itemId, "Title", "Old words");
    const mail = mailbox();
    mail.onSend = async () => {
      items.live(itemId, "Title", "New words");
      return "sent";
    };
    await sender(mail, { items: items.port }).pass();
    expect(mail.sent.map((m) => m.text.split("\n")[0])).toEqual([
      "Old words",
      "New words",
      "New words",
    ]);
  });

  it("isn't sent for an item that is gone, and makes no list", async () => {
    const { scope } = await community(2);
    const { itemId, id } = await announce(scope);
    const mail = mailbox();
    await sender(mail).pass();
    expect(mail.sent).toEqual([]);
    expect(await recipients(id)).toEqual([]);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "withdrawn",
      finished: true,
      leased: false,
    });
    expect(await announcementStops(scope)).toEqual([
      { targets: [scope.orgId, scope.communityId, itemId, id] },
    ]);
  });

  it("stops when the item is unpublished between two passes", async () => {
    const { scope } = await community(3);
    const { itemId, id } = await announce(scope);
    const items = fakeItems();
    items.live(itemId);
    const mail = mailbox();
    mail.onSend = async (_m, n) => (n === 1 ? "throttled" : "sent");
    const s = sender(mail, { items: items.port });
    await s.pass();
    items.now.delete(itemId);
    await expireLease(id);
    await s.pass();
    expect(mail.sent).toHaveLength(1);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "withdrawn" });
  });

  it("stops before the next person when the item is unpublished during a pass", async () => {
    const { scope } = await community(3);
    const { itemId, id } = await announce(scope);
    const items = fakeItems();
    items.live(itemId);
    const mail = mailbox();
    mail.onSend = async () => {
      items.now.delete(itemId);
      return "sent";
    };
    await sender(mail, { items: items.port }).pass();
    expect(mail.sent).toHaveLength(1);
    expect(await message(id)).toMatchObject({
      status: "stopped",
      stop_reason: "withdrawn",
      leased: false,
    });
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
  });

  it("moves both times when the item is live later, and sends then", async () => {
    const { scope } = await community(2);
    const { itemId, id } = await announce(scope);
    const items = fakeItems();
    const at = new Date(Date.now() + HOUR);
    items.now.set(itemId, { state: "later", at });
    const mail = mailbox();
    const s = sender(mail, { items: items.port });
    await s.pass();
    expect(mail.sent).toEqual([]);
    expect(await recipients(id)).toEqual([]);
    expect(await times(id)).toEqual([at.getTime(), at.getTime()]);
    expect(await message(id)).toMatchObject({ status: "scheduled", leased: false });
    expect(await s.pass()).toBe(false);
  });

  it("moves the message when the item becomes later during a pass", async () => {
    const { scope } = await community(3);
    const { itemId, id } = await announce(scope);
    const items = fakeItems();
    items.live(itemId);
    const at = new Date(Date.now() + HOUR);
    const mail = mailbox();
    mail.onSend = async () => {
      items.now.set(itemId, { state: "later", at });
      return "sent";
    };
    await sender(mail, { items: items.port }).pass();
    expect(mail.sent).toHaveLength(1);
    expect(await times(id)).toEqual([at.getTime(), at.getTime()]);
    expect(await message(id)).toMatchObject({ status: "sending", leased: false });
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
  });

  it("asks whether the community may send engagement too", async () => {
    const { scope } = await community(1);
    const { itemId, id } = await announce(scope);
    const items = fakeItems();
    items.live(itemId);
    const asked: boolean[] = [];
    const mail = mailbox();
    await sender(mail, {
      items: items.port,
      blocked: async (_scope, needs) => {
        asked.push(needs.engagement);
        return needs.engagement ? "no_plan" : null;
      },
    }).pass();
    expect(asked).toEqual([true]);
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "no_plan" });

    await queue(scope);
    asked.length = 0;
    await sender(mail, {
      blocked: async (_scope, needs) => {
        asked.push(needs.engagement);
        return null;
      },
    }).pass();
    expect(asked).toEqual([false, false]);
    expect(mail.sent).toHaveLength(1);
  });
});

describe("a chosen audience", () => {
  async function live(scope: Scope, setting: AnnouncementSettingInput, items = fakeItems()) {
    const made = await announce(scope, { setting });
    items.live(made.itemId);
    return { ...made, items };
  }

  it("sends only to the chosen contacts", async () => {
    const { scope, people } = await community(3);
    const { items } = await live(scope, {
      email: true,
      audience: "contacts",
      ids: [people[1]!],
    });
    const mail = mailbox();
    await sender(mail, { items: items.port }).pass();
    expect(mail.to()).toEqual([address(2)]);
  });

  it("doesn't email a chosen contact who unsubscribed between two passes", async () => {
    const { scope, people } = await community(3);
    const { items, id } = await live(scope, { email: true, audience: "contacts", ids: people });
    const mail = mailbox();
    mail.onSend = async (_m, n) => (n === 1 ? "throttled" : "sent");
    const s = sender(mail, { items: items.port });
    await s.pass();
    await h.directSql`
      insert into app.email_unsubscribes
        (org_id, community_id, email_bidx, person_id, created_at, source)
      values (${scope.orgId}::uuid, ${scope.communityId}::uuid, null, ${people[1]!}::uuid, now(),
        'link')
    `;
    await expireLease(id);
    await s.pass();
    expect(mail.to()).toEqual([address(1), address(1), address(3)]);
    expect(await statuses(id)).toEqual(["sent", "skipped", "sent"]);
  });

  it("doesn't email a member removed from the group before their turn", async () => {
    const { scope, people } = await community(3);
    const groupId = newId();
    const members = fakeMembers();
    members.groups.set(groupId, [...people]);
    const { items, id } = await live(scope, { email: true, audience: "groups", ids: [groupId] });
    const mail = mailbox();
    mail.onSend = async () => {
      members.groups.set(groupId, [people[0]!, people[2]!]);
      return "sent";
    };
    await sender(mail, { items: items.port, members: members.port }).pass();
    expect(mail.to()).toEqual([address(1), address(3)]);
    expect(await statuses(id)).toEqual(["sent", "skipped", "sent"]);
  });
});

describe("a message to the active members", () => {
  async function toMembers(scope: Scope) {
    const made = await h.inScope(scope, (tx) =>
      createBroadcast(
        tx,
        { ...scope, userId: actorUserId, kms: h.kms, keyArn: KEY_ARN, now: now() },
        {
          clientKey: newId(),
          subject: "Synthetic subject",
          body: "Synthetic body",
          scheduledAt: null,
          audience: { audience: "members", ids: [] },
        },
      ),
    );
    return made.id;
  }

  it("asks for the membership plan, and not for one member who unsubscribed", async () => {
    const { scope, people } = await community(3);
    const members = fakeMembers();
    members.memberships.add(people[0]!).add(people[2]!);
    await h.directSql`
      insert into app.email_unsubscribes
        (org_id, community_id, email_bidx, person_id, created_at, source)
      select org_id, community_id, email_bidx, id, now(), 'link'
      from app.persons where id = ${people[0]!}::uuid
    `;
    await toMembers(scope);
    const mail = mailbox();
    const asked: unknown[] = [];
    await sender(mail, {
      members: members.port,
      blocked: async (_scope, needs) => {
        asked.push(needs);
        return null;
      },
    }).pass();
    expect(mail.to()).toEqual([address(3)]);
    expect(asked).toEqual([
      { engagement: false, membership: true },
      { engagement: false, membership: true },
    ]);
  });

  it("checks each person again just before their email", async () => {
    const { scope, people } = await community(3);
    const members = fakeMembers();
    for (const personId of people) {
      members.memberships.add(personId);
    }
    const id = await toMembers(scope);
    const mail = mailbox();
    mail.onSend = async () => {
      members.memberships.delete(people[1]!);
      return "sent";
    };
    await sender(mail, { members: members.port }).pass();
    expect(mail.to()).toEqual([address(1), address(3)]);
    expect(await statuses(id)).toEqual(["sent", "skipped", "sent"]);
  });
});

describe("a message to the people who RSVP'd", () => {
  async function toEvent(scope: Scope, eventId: string) {
    const made = await h.inScope(scope, (tx) =>
      createBroadcast(
        tx,
        { ...scope, userId: actorUserId, kms: h.kms, keyArn: KEY_ARN, now: now() },
        {
          clientKey: newId(),
          subject: "Synthetic subject",
          body: "Synthetic body",
          scheduledAt: null,
          audience: { audience: "event_rsvps", ids: [eventId] },
        },
      ),
    );
    return made.id;
  }

  it("goes to them alone, with the text staff wrote", async () => {
    const { scope, people } = await community(3);
    const eventId = newId();
    const members = fakeMembers();
    members.events.set(eventId, [people[2]!]);
    await toEvent(scope, eventId);
    const mail = mailbox();
    const asked: boolean[] = [];
    await sender(mail, {
      members: members.port,
      blocked: async (_scope, needs) => {
        asked.push(needs.engagement);
        return null;
      },
    }).pass();
    expect(mail.to()).toEqual([address(3)]);
    expect(mail.sent[0]!.text).toContain("Synthetic body\n\n--\nSynthetic Parish\n");
    expect(asked).toEqual([true, true]);
  });

  it("finishes with nobody when an event has no RSVPs", async () => {
    const { scope } = await community(2);
    const eventId = newId();
    const members = fakeMembers();
    members.events.set(eventId, []);
    const id = await toEvent(scope, eventId);
    await sender(mailbox(), { members: members.port }).pass();
    expect(await message(id)).toMatchObject({ status: "sent", people: 0 });
  });

  it("stops when the event is deleted before the list is made", async () => {
    const { scope } = await community(2);
    const id = await toEvent(scope, newId());
    const mail = mailbox();
    await sender(mail).pass();
    expect(mail.sent).toEqual([]);
    expect(await recipients(id)).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "event_deleted" });
    expect(await stopAudits(scope)).toHaveLength(1);
  });

  it("stops before the next person when the event is deleted during a pass", async () => {
    const { scope, people } = await community(3);
    const eventId = newId();
    const members = fakeMembers();
    members.events.set(eventId, [...people]);
    const id = await toEvent(scope, eventId);
    const mail = mailbox();
    mail.onSend = async () => {
      members.events.delete(eventId);
      return "sent";
    };
    await sender(mail, { members: members.port }).pass();
    expect(mail.sent).toHaveLength(1);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "event_deleted" });
    expect(await counts(id)).toEqual({ people: 3, sent: 1, failed: 0, unsure: 0, notSent: 2 });
  });
});

describe("while the daily brake holds", () => {
  it("claims nothing and sends nothing", async () => {
    const { scope } = await community(2);
    const id = await queue(scope);
    const brake = fakeBrake();
    brake.held = true;
    const mail = mailbox();
    const db = database();
    expect(await sender(mail, { brake, app: db.run }).pass()).toBe(false);
    expect(db.calls).toBe(0);
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "scheduled", leased: false });
  });

  it("stops before the next email when it starts holding in a pass, and keeps its place", async () => {
    const { scope } = await community(3);
    const id = await queue(scope);
    const brake = fakeBrake();
    const mail = mailbox();
    mail.onSend = async () => {
      brake.held = true;
      return "sent";
    };
    const s = sender(mail, { brake });
    const before = (await times(id))[1];
    await s.pass();
    expect(mail.sent).toHaveLength(1);
    expect(brake.count).toBe(1);
    expect(await statuses(id)).toEqual(["sent", "pending", "pending"]);
    expect(await message(id)).toMatchObject({ status: "sending", leased: false });
    expect((await times(id))[1]).toBe(before);

    brake.held = false;
    mail.onSend = async () => "sent";
    await s.pass();
    expect(mail.to()).toEqual([1, 2, 3].map(address));
    expect(brake.count).toBe(3);
  });

  it("stops a held message as expired once it lets go 48 hours on", async () => {
    const { scope } = await community(1);
    const id = await queue(scope);
    const brake = fakeBrake();
    brake.held = true;
    const mail = mailbox();
    const s = sender(mail, { brake });
    await s.pass();
    clockMs += 48 * HOUR + 1;
    brake.held = false;
    await s.pass();
    expect(mail.sent).toEqual([]);
    expect(await message(id)).toMatchObject({ status: "stopped", stop_reason: "expired" });
  });
});
