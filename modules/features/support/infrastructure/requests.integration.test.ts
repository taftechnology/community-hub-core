import { newId } from "@community-hub/db";
import { openCommunityField } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  addMessage,
  closeRequest,
  createRequest,
  getRequest,
  listRequests,
  SupportError,
  SUPPORT_PAGE_SIZE,
  type SupportContext,
} from "../public/index.js";
import {
  KEY_ARN,
  openHarness,
  type Harness,
  type Scope,
} from "../test/fixtures/support-harness.js";

// The repository against the Docker database: two organisations, two communities in the first,
// three users in one community (plan Task 2).

// Split literals, so a secret scanner never matches a sentinel.
const SUBJECT = "SUBJECT-" + "SENTINEL-1";
const MESSAGE = "MESSAGE-" + "SENTINEL-1";
const FOLLOW_UP = "FOLLOWUP-" + "SENTINEL-1";
const SUBJECT_LABEL = "support.requests.subject";
const BODY_LABEL = "support.request_messages.body";
const HOUR = 3_600_000;

// Years from the real clock, so a repository that read the clock would show.
const T0 = new Date("2031-03-04T05:06:07.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let h: Harness;

beforeAll(async () => {
  h = await openHarness("support");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

type Made = { id: string; reference: string };
type Tx = Parameters<Parameters<Harness["inScope"]>[1]>[0];

async function create(
  scope: Scope,
  userId: string,
  now: Date,
  extra: Partial<SupportContext> = {},
  input: { category?: string; subject?: string; message?: string } = {},
): Promise<Made> {
  return h.inScope(scope, (tx) =>
    createRequest(tx, h.ctx(scope, userId, now, extra), {
      category: input.category ?? "problem",
      subject: input.subject ?? SUBJECT,
      message: input.message ?? MESSAGE,
    }),
  );
}

// Runs one call and answers its error code. The error is caught inside the transaction, so a
// denial row written before it is committed, as the routes do.
async function codeOf(scope: Scope, run: (tx: Tx) => Promise<unknown>): Promise<string> {
  return h.inScope(scope, async (tx) => {
    try {
      await run(tx);
    } catch (error) {
      return error instanceof SupportError ? error.code : `other:${String(error)}`;
    }
    return "none";
  });
}

async function deniedRows(orgId: string): Promise<{ target_ids: string[] }[]> {
  return h.directSql<{ target_ids: string[] }[]>`
    select target_ids::text[] as target_ids
    from app.audit_events
    where org_id = ${orgId}::uuid and action = 'support.permission.denied'
  `;
}

async function count(table: string, orgId: string): Promise<number> {
  const rows = await h.directSql<{ n: number }[]>`
    select count(*)::int as n from ${h.directSql(table)} where org_id = ${orgId}::uuid
  `;
  return rows[0]?.n ?? -1;
}

// Timestamps come back as exact ISO text and are turned into dates here, so the test reads what
// is stored and not what a driver makes of it.
function when(value: string | null): Date | null {
  return value === null ? null : new Date(value);
}

async function stored(requestId: string, orgId: string) {
  const [raw] = await h.directSql<
    {
      subject: Uint8Array;
      created_at: string;
      updated_at: string;
      closed_at: string | null;
    }[]
  >`select subject,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at,
           to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
           to_char(closed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as closed_at
    from app.support_requests
    where org_id = ${orgId}::uuid and id = ${requestId}::uuid`;
  const stored = await h.directSql<{ id: string; body: Uint8Array; created_at: string }[]>`
    select id::text as id, body,
           to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
    from app.support_request_messages
    where org_id = ${orgId}::uuid and request_id = ${requestId}::uuid order by created_at, id`;
  const request =
    raw === undefined
      ? undefined
      : {
          subject: raw.subject,
          created_at: when(raw.created_at),
          updated_at: when(raw.updated_at),
          closed_at: when(raw.closed_at),
        };
  const messages = stored.map((message) => ({
    id: message.id,
    body: message.body,
    created_at: when(message.created_at),
  }));
  return { request, messages };
}

function contains(bytes: Uint8Array, text: string): boolean {
  return Buffer.from(bytes).includes(Buffer.from(text, "utf8"));
}

async function openAs(
  scope: Scope,
  label: string,
  rowId: string,
  bytes: Uint8Array,
): Promise<string | null> {
  return h.inScope(scope, (tx) =>
    openCommunityField(tx, h.kms, KEY_ARN, {
      label,
      rowId,
      bytes: new Uint8Array(bytes),
    }),
  );
}

async function waitingFor(kind: "advisory" | "row"): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows =
      kind === "advisory"
        ? await h.directSql<{ n: number }[]>`
            select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`
        : await h.directSql<{ n: number }[]>`
            select count(*)::int as n from pg_locks
            where locktype in ('transactionid', 'tuple') and not granted`;
    if ((rows[0]?.n ?? 0) > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// The code a create answers, or "none" when it made the request. The error is caught, so a
// refusal is an assertion and not a crash.
async function createCode(scope: Scope, userId: string, now: Date): Promise<string> {
  return codeOf(scope, (tx) => createRequest(tx, h.ctx(scope, userId, now), INPUT));
}

const INPUT = { category: "other", subject: SUBJECT, message: MESSAGE };

describe("create and read", () => {
  it("pin 16: the subject is encrypted at rest and reads back", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    const row = await stored(made.id, scope.orgId);
    expect(row.request?.subject.length ?? 0).toBeGreaterThan(0);
    expect(contains(row.request?.subject ?? new Uint8Array(), SUBJECT)).toBe(false);
    expect(contains(row.request?.subject ?? new Uint8Array(), "SENTINEL")).toBe(false);

    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
    );
    expect(read.request).toMatchObject({
      id: made.id,
      reference: made.reference,
      category: "problem",
      subject: SUBJECT,
      status: "open",
      closedAt: null,
    });
  });

  it("pin 17: the first message is encrypted at rest and reads back in the thread", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    const row = await stored(made.id, scope.orgId);
    expect(row.messages).toHaveLength(1);
    const body = row.messages[0]?.body ?? new Uint8Array();
    expect(contains(body, MESSAGE)).toBe(false);
    expect(contains(body, "SENTINEL")).toBe(false);

    await h.inScope(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, at(1000)), { requestId: made.id, message: FOLLOW_UP }),
    );
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
    );
    expect(read.messages.map((message) => message.body)).toEqual([MESSAGE, FOLLOW_UP]);
    expect(read.messages.map((message) => message.createdAt)).toEqual([T0, at(1000)]);
    const raw = await stored(made.id, scope.orgId);
    expect(contains(raw.messages[1]?.body ?? new Uint8Array(), FOLLOW_UP)).toBe(false);
  });

  it("pin 18: the subject and the message are sealed under different labels", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    const row = await stored(made.id, scope.orgId);
    const messageId = row.messages[0]?.id ?? "";
    const subjectBytes = row.request?.subject ?? new Uint8Array();
    const bodyBytes = row.messages[0]?.body ?? new Uint8Array();

    // The right label opens each one ...
    await expect(openAs(scope, SUBJECT_LABEL, made.id, subjectBytes)).resolves.toBe(SUBJECT);
    await expect(openAs(scope, BODY_LABEL, messageId, bodyBytes)).resolves.toBe(MESSAGE);
    // ... and the other label opens neither.
    await expect(openAs(scope, BODY_LABEL, made.id, subjectBytes)).rejects.toBeDefined();
    await expect(openAs(scope, SUBJECT_LABEL, messageId, bodyBytes)).rejects.toBeDefined();
  });

  it("pin 19: a value opens only under its own row id", async () => {
    const scope = await h.newScope();
    const user = newId();
    const first = await create(scope, user, T0);
    const second = await create(scope, user, at(1000));
    const one = await stored(first.id, scope.orgId);
    const two = await stored(second.id, scope.orgId);
    const subjectOne = one.request?.subject ?? new Uint8Array();
    const bodyOne = one.messages[0]?.body ?? new Uint8Array();

    await expect(openAs(scope, SUBJECT_LABEL, first.id, subjectOne)).resolves.toBe(SUBJECT);
    await expect(openAs(scope, BODY_LABEL, one.messages[0]?.id ?? "", bodyOne)).resolves.toBe(
      MESSAGE,
    );
    // Another request's id, another message's id, or any other id: not opened.
    await expect(openAs(scope, SUBJECT_LABEL, second.id, subjectOne)).rejects.toBeDefined();
    await expect(
      openAs(scope, BODY_LABEL, two.messages[0]?.id ?? "", bodyOne),
    ).rejects.toBeDefined();
    await expect(openAs(scope, SUBJECT_LABEL, newId(), subjectOne)).rejects.toBeDefined();
  });

  it("pin 20: a request moved to another community does not open there", async () => {
    const scope = await h.newScope();
    const other = await h.newCommunityIn(scope.orgId);
    const user = newId();
    const made = await create(scope, user, T0);
    // The other community has its own key, so a refusal below is not "no key".
    await create(other, user, T0);
    const row = await stored(made.id, scope.orgId);

    // Move the request, with its sealed subject, to the other community by raw SQL.
    await h.directSql`delete from app.support_request_messages
      where org_id = ${scope.orgId}::uuid and request_id = ${made.id}::uuid`;
    await h.directSql`update app.support_requests set community_id = ${other.communityId}::uuid
      where org_id = ${scope.orgId}::uuid and id = ${made.id}::uuid`;

    await expect(
      openAs(other, SUBJECT_LABEL, made.id, row.request?.subject ?? new Uint8Array()),
    ).rejects.toBeDefined();
    const moved = await h.inScope(other, (tx) =>
      getRequest(tx, h.ctx(other, user, T0), { requestId: made.id }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
    );
    expect("error" in moved).toBe(true);
  });

  it("takes the longest subject and message, in emoji, through the database checks", async () => {
    const scope = await h.newScope();
    const user = newId();
    const emoji = "\u{1F600}";
    const made = await create(
      scope,
      user,
      T0,
      {},
      {
        subject: emoji.repeat(150),
        message: emoji.repeat(5000),
      },
    );
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
    );
    expect(Array.from(read.request.subject ?? "")).toHaveLength(150);
    expect(Array.from(read.messages[0]?.body ?? "")).toHaveLength(5000);
  });

  it("refuses a bad category, subject or message and writes nothing", async () => {
    const scope = await h.newScope();
    const user = newId();
    const cases: Record<string, { category?: string; subject?: string; message?: string }> = {
      category: { category: "feedback" },
      emptySubject: { subject: "   " },
      longSubject: { subject: "x".repeat(151) },
      controlSubject: { subject: "a\u0000b" },
      emptyMessage: { message: "\n" },
      longMessage: { message: "y".repeat(5001) },
      controlMessage: { message: "a\u001Bb" },
    };
    for (const [label, input] of Object.entries(cases)) {
      const code = await codeOf(scope, (tx) =>
        createRequest(tx, h.ctx(scope, user, T0), {
          category: "problem",
          subject: SUBJECT,
          message: MESSAGE,
          ...input,
        }),
      );
      expect(code, label).toBe("invalid_input");
    }
    expect(await count("app.support_requests", scope.orgId)).toBe(0);
    expect(await count("app.community_keys", scope.orgId)).toBe(0);
  });

  it("stores a message with its line breaks normalised", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0, {}, { message: "one\r\ntwo\nthree" });
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
    );
    expect(read.messages[0]?.body).toBe("one\ntwo\nthree");
  });
});

describe("reference", () => {
  it("pin 33: the reference is the encoding of the random bytes", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0, {
      random: () => Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    });
    expect(made.reference).toBe("SR-0123-4567-89AB");
    const [row] = await h.directSql<{ reference: string }[]>`
      select reference from app.support_requests
      where org_id = ${scope.orgId}::uuid and id = ${made.id}::uuid`;
    expect(row?.reference).toBe("SR-0123-4567-89AB");
  });

  it("pin 34: a reference that is already taken is retried", async () => {
    const scope = await h.newScope();
    const user = newId();
    const taken = Uint8Array.from([9, 9, 9, 9, 8, 8, 8, 8, 7, 7, 7, 7]);
    const free = Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    const first = await create(scope, user, T0, { random: () => taken });
    expect(first.reference).toBe("SR-9999-8888-7777");

    let calls = 0;
    const second = await h
      .inScope(scope, (tx) =>
        createRequest(
          tx,
          h.ctx(scope, user, at(1000), {
            random: () => {
              calls += 1;
              return calls === 1 ? taken : free;
            },
          }),
          INPUT,
        ),
      )
      .then(
        (made) => made.reference,
        (error: unknown) => `failed:${String(error)}`,
      );
    expect(second).toBe("SR-1111-2222-3333");
    expect(calls).toBe(2);
    expect(await count("app.support_requests", scope.orgId)).toBe(2);
  });

  it("fails the create, with no partial row, when four references in a row are taken", async () => {
    const scope = await h.newScope();
    const user = newId();
    const taken = Uint8Array.from([9, 9, 9, 9, 8, 8, 8, 8, 7, 7, 7, 7]);
    await create(scope, user, T0, { random: () => taken });
    let calls = 0;
    const outcome = await h
      .inScope(scope, (tx) =>
        createRequest(
          tx,
          h.ctx(scope, user, at(1000), {
            random: () => {
              calls += 1;
              return taken;
            },
          }),
          INPUT,
        ),
      )
      .then(
        () => "created",
        (error: unknown) => (error instanceof SupportError ? error.code : "internal"),
      );
    expect(outcome).toBe("internal");
    expect(calls).toBe(4);
    expect(await count("app.support_requests", scope.orgId)).toBe(1);
    expect(await count("app.support_request_messages", scope.orgId)).toBe(1);
  });
});

describe("time", () => {
  it("pin 31: every timestamp is the injected clock, years from the real one", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    let row = await stored(made.id, scope.orgId);
    expect(row.request?.created_at).toEqual(T0);
    expect(row.request?.updated_at).toEqual(T0);
    expect(row.request?.closed_at).toBeNull();
    expect(row.messages[0]?.created_at).toEqual(T0);

    const later = at(2 * HOUR);
    await h.inScope(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, later), { requestId: made.id, message: FOLLOW_UP }),
    );
    row = await stored(made.id, scope.orgId);
    expect(row.request?.created_at).toEqual(T0);
    expect(row.request?.updated_at).toEqual(later);
    expect(row.messages[1]?.created_at).toEqual(later);

    const last = at(3 * HOUR);
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, user, last), { requestId: made.id }),
    );
    row = await stored(made.id, scope.orgId);
    expect(row.request?.updated_at).toEqual(last);
    expect(row.request?.closed_at).toEqual(last);
  });
});

describe("rate limits", () => {
  async function fillRequests(scope: Scope, user: string, n: number, now: Date) {
    for (let i = 0; i < n; i += 1) {
      await create(scope, user, now);
    }
  }

  it("pin 24: the sixth request in an hour is refused and nothing is written", async () => {
    const scope = await h.newScope();
    const user = newId();
    await fillRequests(scope, user, 5, T0);
    const code = await codeOf(scope, (tx) =>
      createRequest(tx, h.ctx(scope, user, at(60_000)), INPUT),
    );
    expect(code).toBe("rate_limited");
    expect(await count("app.support_requests", scope.orgId)).toBe(5);
    expect(await count("app.support_request_messages", scope.orgId)).toBe(5);
  });

  it("pin 26: the window rolls, so an hour and a second later a request is allowed", async () => {
    const scope = await h.newScope();
    const user = newId();
    await fillRequests(scope, user, 5, T0);
    const justInside = await codeOf(scope, (tx) =>
      createRequest(tx, h.ctx(scope, user, at(HOUR - 1000)), INPUT),
    );
    expect(justInside).toBe("rate_limited");
    expect(await createCode(scope, user, at(HOUR + 1000))).toBe("none");
    expect(await count("app.support_requests", scope.orgId)).toBe(6);
  });

  it("pin 27: the limit is per user", async () => {
    const scope = await h.newScope();
    const busy = newId();
    const other = newId();
    await fillRequests(scope, busy, 5, T0);
    expect(await createCode(scope, other, at(1000))).toBe("none");
    const code = await codeOf(scope, (tx) =>
      createRequest(tx, h.ctx(scope, busy, at(2000)), INPUT),
    );
    expect(code).toBe("rate_limited");
  });

  it("pin 28: the limit is per community", async () => {
    const a1 = await h.newScope();
    const a2 = await h.newCommunityIn(a1.orgId);
    const user = newId();
    await fillRequests(a2, user, 5, T0);
    expect(await createCode(a1, user, at(1000))).toBe("none");
    const refusedInA2 = await codeOf(a2, (tx) =>
      createRequest(tx, h.ctx(a2, user, at(2000)), INPUT),
    );
    expect(refusedInA2).toBe("rate_limited");
  });

  it("pin 25: the 31st follow-up in an hour is refused, and first messages do not count", async () => {
    const scope = await h.newScope();
    const user = newId();
    // Two requests, so two first messages sit in the window.
    const one = await create(scope, user, T0);
    await create(scope, user, T0);
    for (let i = 0; i < 30; i += 1) {
      await h.inScope(scope, (tx) =>
        addMessage(tx, h.ctx(scope, user, at(1000 + i)), {
          requestId: one.id,
          message: `${FOLLOW_UP} ${i}`,
        }),
      );
    }
    const code = await codeOf(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, at(5000)), { requestId: one.id, message: FOLLOW_UP }),
    );
    expect(code).toBe("rate_limited");
    expect(await count("app.support_request_messages", scope.orgId)).toBe(32);

    // The window rolls for follow-ups too.
    const later = await h.inScope(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, at(HOUR + 60_000)), {
        requestId: one.id,
        message: FOLLOW_UP,
      }),
    );
    expect(later.id).toMatch(/^[0-9a-f-]{36}$/);
  }, 60_000);
});

describe("concurrency", () => {
  it("pin 29: two parallel creates at count 4 line up behind the user's lock", async () => {
    const scope = await h.newScope();
    const user = newId();
    for (let i = 0; i < 4; i += 1) {
      await create(scope, user, T0);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstCreated!: () => void;
    const created = new Promise<void>((resolve) => {
      firstCreated = resolve;
    });
    const first = h.inScope(scope, async (tx) => {
      const made = await createRequest(tx, h.ctx(scope, user, at(1000)), INPUT);
      firstCreated();
      await gate;
      return made;
    });
    await created;
    const second = h
      .inScope(scope, (tx) => createRequest(tx, h.ctx(scope, user, at(2000)), INPUT))
      .then(
        () => "created",
        (error: unknown) => (error instanceof SupportError ? error.code : `other:${String(error)}`),
      );
    const waited = await waitingFor("advisory");
    release();
    await first;
    const outcome = await second;

    expect(waited, "the second create was never seen waiting for the lock").toBe(true);
    expect(outcome).toBe("rate_limited");
    expect(await count("app.support_requests", scope.orgId)).toBe(5);
  }, 60_000);

  it("pin 30: a follow-up or a close racing a close finds the request closed", async () => {
    const scope = await h.newScope();
    const user = newId();

    async function holdAndClose(requestId: string, run: () => Promise<string>) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = h.inScope(scope, async (tx) => {
        await tx`
          select id from app.support_requests
          where org_id = ${scope.orgId}::uuid and id = ${requestId}::uuid for update`;
        locked();
        await gate;
        await tx`
          update app.support_requests
          set status = 'closed', updated_at = ${at(10_000)}, closed_at = ${at(10_000)}
          where org_id = ${scope.orgId}::uuid and id = ${requestId}::uuid`;
      });
      await holding;
      const racer = run();
      const waited = await waitingFor("row");
      release();
      await holder;
      return { waited, outcome: await racer };
    }

    const forMessage = await create(scope, user, T0);
    const messageRace = await holdAndClose(forMessage.id, () =>
      codeOf(scope, (tx) =>
        addMessage(tx, h.ctx(scope, user, at(20_000)), {
          requestId: forMessage.id,
          message: FOLLOW_UP,
        }),
      ),
    );
    expect(messageRace.waited, "the follow-up was never seen waiting on the row").toBe(true);
    expect(messageRace.outcome).toBe("request_closed");
    expect(await count("app.support_request_messages", scope.orgId)).toBe(1);

    const forClose = await create(scope, user, at(1000));
    const closeRace = await holdAndClose(forClose.id, () =>
      codeOf(scope, (tx) =>
        closeRequest(tx, h.ctx(scope, user, at(20_000)), { requestId: forClose.id }),
      ),
    );
    expect(closeRace.waited, "the close was never seen waiting on the row").toBe(true);
    expect(closeRace.outcome).toBe("none");
    const row = await stored(forClose.id, scope.orgId);
    expect(row.request?.closed_at).toEqual(at(10_000));
  }, 60_000);
});

describe("who can see a request", () => {
  it("pin 14: a colleague in the same community sees none of it", async () => {
    const scope = await h.newScope();
    const owner = newId();
    const colleague = newId();
    const made = await create(scope, owner, T0);
    await create(scope, colleague, at(1000), {}, { subject: "colleague " + SUBJECT });

    const own = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, owner, T0)));
    expect(own.requests.map((request) => request.subject)).toEqual([SUBJECT]);
    const theirs = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, colleague, T0)));
    expect(theirs.requests.map((request) => request.subject)).toEqual(["colleague " + SUBJECT]);
    expect(theirs.requests.map((request) => request.id)).not.toContain(made.id);

    const stranger = newId();
    const none = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, stranger, T0)));
    expect(none.requests).toEqual([]);
    expect(none.nextCursor).toBeNull();

    for (const user of [colleague, stranger]) {
      expect(
        await codeOf(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id })),
      ).toBe("not_found");
      expect(
        await codeOf(scope, (tx) =>
          addMessage(tx, h.ctx(scope, user, T0), { requestId: made.id, message: FOLLOW_UP }),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(scope, (tx) =>
          closeRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
        ),
      ).toBe("not_found");
    }
    // Nothing of the owner's changed.
    const row = await stored(made.id, scope.orgId);
    expect(row.messages).toHaveLength(1);
    expect(row.request?.closed_at).toBeNull();
  });

  it("pin 13: a request of another community of the same organisation is not found", async () => {
    const a1 = await h.newScope();
    const a2 = await h.newCommunityIn(a1.orgId);
    const user = newId();
    const inA2 = await create(a2, user, T0, {}, { subject: "A2 " + SUBJECT });
    const inA1 = await create(a1, user, at(1000));

    // The same person, from community A1.
    const listed = await h
      .inScope(a1, (tx) => listRequests(tx, h.ctx(a1, user, T0)))
      .then(
        (page) => page.requests.map((request) => request.id),
        (error: unknown) => `failed:${String(error)}`,
      );
    expect(listed).toEqual([inA1.id]);
    expect(
      await codeOf(a1, (tx) => getRequest(tx, h.ctx(a1, user, T0), { requestId: inA2.id })),
    ).toBe("not_found");
    expect(
      await codeOf(a1, (tx) =>
        addMessage(tx, h.ctx(a1, user, T0), { requestId: inA2.id, message: FOLLOW_UP }),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(a1, (tx) => closeRequest(tx, h.ctx(a1, user, T0), { requestId: inA2.id })),
    ).toBe("not_found");
    // Another community is not a colleague: no denial row.
    expect(await deniedRows(a1.orgId)).toEqual([]);
    const row = await stored(inA2.id, a1.orgId);
    expect(row.messages).toHaveLength(1);
    expect(row.request?.closed_at).toBeNull();
  });

  it("pin 12: another organisation's request is not found, and writes no denial row", async () => {
    const a1 = await h.newScope();
    const b1 = await h.newScope();
    const owner = newId();
    const visitor = newId();
    const inB = await create(b1, owner, T0);
    await create(a1, visitor, T0);

    expect(
      await codeOf(a1, (tx) => getRequest(tx, h.ctx(a1, visitor, T0), { requestId: inB.id })),
    ).toBe("not_found");
    expect(
      await codeOf(a1, (tx) =>
        addMessage(tx, h.ctx(a1, visitor, T0), { requestId: inB.id, message: FOLLOW_UP }),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(a1, (tx) => closeRequest(tx, h.ctx(a1, visitor, T0), { requestId: inB.id })),
    ).toBe("not_found");
    expect(await deniedRows(a1.orgId)).toEqual([]);
    expect(await deniedRows(b1.orgId)).toEqual([]);
    const row = await stored(inB.id, b1.orgId);
    expect(row.messages).toHaveLength(1);
    expect(row.request?.closed_at).toBeNull();
  });

  it("answers a malformed id with invalid_input and an unknown one with not_found", async () => {
    const scope = await h.newScope();
    const user = newId();
    expect(
      await codeOf(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: "nope" })),
    ).toBe("invalid_input");
    expect(
      await codeOf(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: newId() })),
    ).toBe("not_found");
  });
});

describe("status", () => {
  it("pin 35: a closed request takes no follow-up", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, user, at(1000)), { requestId: made.id }),
    );
    const code = await codeOf(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, at(2000)), { requestId: made.id, message: FOLLOW_UP }),
    );
    expect(code).toBe("request_closed");
    const row = await stored(made.id, scope.orgId);
    expect(row.messages).toHaveLength(1);
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }),
    );
    expect(read.request.status).toBe("closed");
  });

  it("pin 36: closing sets closed_at once and a second close keeps it", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, user, at(1000)), { requestId: made.id }),
    );
    let row = await stored(made.id, scope.orgId);
    expect(row.request?.closed_at).toEqual(at(1000));
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, user, at(9000)), { requestId: made.id }),
    );
    row = await stored(made.id, scope.orgId);
    expect(row.request?.closed_at).toEqual(at(1000));
    expect(row.request?.updated_at).toEqual(at(1000));
    const closes = await h.directSql<{ n: number }[]>`
      select count(*)::int as n from app.audit_events
      where org_id = ${scope.orgId}::uuid and action = 'support.request.closed'`;
    expect(closes[0]?.n).toBe(1);
  });
});

describe("the list", () => {
  it("pin 21: lists newest first, whatever the subjects say", async () => {
    const scope = await h.newScope();
    const user = newId();
    // Subjects out of alphabetical order against their dates; two hours apart for the rate limit.
    const subjects = ["mango", "zebra", "apple", "yak", "banana", "xenon", "cherry", "walnut"];
    const ids: string[] = [];
    for (const [i, subject] of subjects.entries()) {
      ids.push((await create(scope, user, at(i * 2 * HOUR), {}, { subject })).id);
    }
    const page = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0)));
    expect(page.requests.map((request) => request.subject)).toEqual([...subjects].reverse());
    expect(page.requests.map((request) => request.id)).toEqual([...ids].reverse());
    expect(page.nextCursor).toBeNull();
  }, 60_000);

  it("pages 25 at a time with an opaque cursor, and refuses a tampered one", async () => {
    const scope = await h.newScope();
    const user = newId();
    for (let i = 0; i < SUPPORT_PAGE_SIZE + 2; i += 1) {
      await create(scope, user, at(i * 2 * HOUR), {}, { subject: `request ${i}` });
    }
    const first = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0)));
    expect(first.requests).toHaveLength(SUPPORT_PAGE_SIZE);
    expect(first.nextCursor).not.toBeNull();
    const second = await h.inScope(scope, (tx) =>
      listRequests(tx, h.ctx(scope, user, T0), { cursor: first.nextCursor }),
    );
    expect(second.requests.map((request) => request.subject)).toEqual(["request 1", "request 0"]);
    expect(second.nextCursor).toBeNull();
    const seen = new Set([...first.requests, ...second.requests].map((request) => request.id));
    expect(seen.size).toBe(SUPPORT_PAGE_SIZE + 2);

    for (const cursor of ["x", `${first.nextCursor}x`, "e30", 5]) {
      expect(
        await codeOf(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0), { cursor })),
      ).toBe("invalid_input");
    }
  }, 120_000);

  it("pin 15: reading never makes a community key", async () => {
    const scope = await h.newScope();
    const user = newId();
    const empty = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0)));
    expect(empty).toEqual({ requests: [], nextCursor: null });
    expect(
      await codeOf(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: newId() })),
    ).toBe("not_found");
    expect(await count("app.community_keys", scope.orgId)).toBe(0);
    expect(await count("app.organisation_keys", scope.orgId)).toBe(0);

    const made = await create(scope, user, T0);
    expect(await count("app.community_keys", scope.orgId)).toBe(1);
    await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0)));
    await h.inScope(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }));
    expect(await count("app.community_keys", scope.orgId)).toBe(1);
  });
});

describe("audit", () => {
  async function auditRows(orgId: string) {
    return h.directSql<
      { action: string; purpose: string; actor_id: string; target_ids: string[] }[]
    >`
      select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events where org_id = ${orgId}::uuid order by seq`;
  }

  it("pin 37: one row per create, message and close, with ids only", async () => {
    const scope = await h.newScope();
    const user = newId();
    const made = await create(scope, user, T0);
    await h.inScope(scope, (tx) =>
      addMessage(tx, h.ctx(scope, user, at(1000)), { requestId: made.id, message: FOLLOW_UP }),
    );
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, user, at(2000)), { requestId: made.id }),
    );
    await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, user, T0)));
    await h.inScope(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId: made.id }));

    const rows = await auditRows(scope.orgId);
    expect(rows.map((row) => row.action)).toEqual([
      "support.request.created",
      "support.request.message_added",
      "support.request.closed",
    ]);
    for (const row of rows) {
      expect(row.actor_id).toBe(user);
      expect(row.target_ids).toEqual([scope.orgId, scope.communityId, made.id]);
    }
    const text = JSON.stringify(rows);
    for (const sentinel of [SUBJECT, MESSAGE, FOLLOW_UP, made.reference, "SENTINEL"]) {
      expect(text).not.toContain(sentinel);
    }
  });

  it("pin 38: a colleague's request id writes one denial row and answers not found", async () => {
    const scope = await h.newScope();
    const owner = newId();
    const colleague = newId();
    const made = await create(scope, owner, T0);

    expect(
      await codeOf(scope, (tx) =>
        getRequest(tx, h.ctx(scope, colleague, T0), { requestId: made.id }),
      ),
    ).toBe("not_found");
    let denied = await deniedRows(scope.orgId);
    expect(denied).toHaveLength(1);
    expect(denied[0]?.target_ids).toEqual([scope.orgId, scope.communityId, made.id]);

    expect(
      await codeOf(scope, (tx) =>
        addMessage(tx, h.ctx(scope, colleague, T0), { requestId: made.id, message: FOLLOW_UP }),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(scope, (tx) =>
        closeRequest(tx, h.ctx(scope, colleague, T0), { requestId: made.id }),
      ),
    ).toBe("not_found");
    denied = await deniedRows(scope.orgId);
    expect(denied).toHaveLength(3);
    const text = JSON.stringify(await auditRows(scope.orgId));
    expect(text).not.toContain("SENTINEL");
  });

  it("pin 39: a missing id writes no denial row, and answers the same not found", async () => {
    const scope = await h.newScope();
    const user = newId();
    await create(scope, user, T0);
    for (const requestId of [newId(), newId()]) {
      expect(
        await codeOf(scope, (tx) => getRequest(tx, h.ctx(scope, user, T0), { requestId })),
      ).toBe("not_found");
      expect(
        await codeOf(scope, (tx) =>
          addMessage(tx, h.ctx(scope, user, T0), { requestId, message: FOLLOW_UP }),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(scope, (tx) => closeRequest(tx, h.ctx(scope, user, T0), { requestId })),
      ).toBe("not_found");
    }
    expect(await deniedRows(scope.orgId)).toEqual([]);
    // Listing, reading one's own and every refusal write nothing but the create row.
    const rows = await auditRows(scope.orgId);
    expect(rows.map((row) => row.action)).toEqual(["support.request.created"]);
  });
});
