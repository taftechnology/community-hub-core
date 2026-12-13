import { newId, withUnscopedAppTransaction } from "@community-hub/db";
import { openCommunityField } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  inboxFind,
  inboxList,
  locateRequest,
  operatorAddMessage,
  operatorCloseRequest,
  operatorGetRequest,
  operatorRemoveText,
  type OperatorContext,
} from "../ops/index.js";
import {
  addMessage,
  closeRequest,
  createRequest,
  getRequest,
  listRequests,
  removeStaffText,
  SupportError,
  type RemoveTextTarget,
} from "../public/index.js";
import {
  KEY_ARN,
  openHarness,
  type Harness,
  type Scope,
} from "../test/fixtures/support-harness.js";

// The operator and removal functions against the Docker database (plan Task 2): three scopes (two
// communities of organisation A, one of organisation B), staff on one side, operators on the other.

// Split literals, so a secret scanner never matches a sentinel.
const SUBJECT = "OPSUBJECT-" + "SENTINEL-2";
const MESSAGE = "OPMESSAGE-" + "SENTINEL-2";
const FOLLOW_UP = "OPFOLLOWUP-" + "SENTINEL-2";
const ANSWER = "OPANSWER-" + "SENTINEL-2";
const BODY_LABEL = "support.request_messages.body";

// Years from the real clock and from the other support tests.
const T0 = new Date("2041-03-04T05:06:07.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let h: Harness;

beforeAll(async () => {
  h = await openHarness("supportops");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

type Tx = Parameters<Parameters<Harness["inScope"]>[1]>[0];

function opCtx(scope: Scope, operatorUserId: string, now: Date): OperatorContext {
  return {
    orgId: scope.orgId,
    communityId: scope.communityId,
    operatorUserId,
    kms: h.kms,
    keyArn: KEY_ARN,
    now,
  };
}

async function create(scope: Scope, userId: string, now: Date, subject = SUBJECT) {
  return h.inScope(scope, (tx) =>
    createRequest(tx, h.ctx(scope, userId, now), {
      category: "problem",
      subject,
      message: MESSAGE,
    }),
  );
}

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

async function auditRows(orgId: string) {
  return h.directSql<
    { action: string; actor_kind: string; actor_id: string; target_ids: string[] }[]
  >`
    select action, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
    from app.audit_events where org_id = ${orgId}::uuid order by seq`;
}

async function statusOf(orgId: string, requestId: string): Promise<string> {
  const rows = await h.directSql<{ status: string }[]>`
    select status from app.support_requests
    where org_id = ${orgId}::uuid and id = ${requestId}::uuid`;
  return rows[0]?.status ?? "missing";
}

async function messageRows(orgId: string, requestId: string) {
  return h.directSql<
    {
      id: string;
      author_kind: string;
      author_user_id: string;
      body: Uint8Array | null;
      removed_at: Date | null;
      removed_by_kind: string | null;
    }[]
  >`
    select id::text as id, author_kind, author_user_id::text as author_user_id, body,
           removed_at, removed_by_kind
    from app.support_request_messages
    where org_id = ${orgId}::uuid and request_id = ${requestId}::uuid
    order by created_at, id`;
}

// The direct connection hands timestamps back as database text ("2041-03-04 05:06:08+00").
function asDate(value: unknown): Date {
  return new Date(String(value).replace(" ", "T").replace(/\+00$/, "Z"));
}

async function waitingOnRow(): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = await h.directSql<{ n: number }[]>`
      select count(*)::int as n from pg_locks
      where locktype in ('transactionid', 'tuple') and not granted`;
    if ((rows[0]?.n ?? 0) > 0) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function unscoped<T>(
  run: (tx: Parameters<Parameters<typeof withUnscopedAppTransaction>[1]>[0]) => Promise<T>,
) {
  return withUnscopedAppTransaction(h.app, run);
}

describe("the operator's inbox, find and locate", () => {
  it("lists requests of two organisations and three communities, newest update first", async () => {
    const a1 = await h.newScope();
    const a2 = await h.newCommunityIn(a1.orgId);
    const b1 = await h.newScope();
    const oldest = await create(a1, newId(), at(1_000_000));
    const middle = await create(b1, newId(), at(2_000_000));
    const newest = await create(a2, newId(), at(3_000_000));

    const page = await unscoped((tx) => inboxList(tx));
    const ours = page.requests.filter((row) => [oldest.id, middle.id, newest.id].includes(row.id));
    expect(ours.map((row) => row.id)).toEqual([newest.id, middle.id, oldest.id]);
    expect(ours.map((row) => row.communityId)).toEqual([
      a2.communityId,
      b1.communityId,
      a1.communityId,
    ]);
    expect(ours[0]?.organisationSlug).toContain("supportops-org-");
    expect(ours[0]?.communitySlug).toContain("supportops-comm-");
    // The inbox never carries text.
    for (const row of ours) {
      expect(Object.keys(row)).not.toContain("subject");
      expect(Object.keys(row)).not.toContain("body");
    }
    expect(JSON.stringify(page)).not.toContain("SENTINEL");
  });

  it("filters by status and pages 25 at a time on (updated_at, id)", async () => {
    const scope = await h.newScope();
    const made: string[] = [];
    for (let index = 0; index < 27; index += 1) {
      const row = await create(scope, newId(), at(10_000_000 + index * 1000));
      made.push(row.id);
    }
    // Support answers the newest one; it alone is "answered".
    const newest = made[26] as string;
    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, newId(), at(11_000_000)), {
        requestId: newest,
        message: ANSWER,
      }),
    );

    const answered = await unscoped((tx) => inboxList(tx, { status: "answered" }));
    expect(
      answered.requests.filter((row) => row.orgId === scope.orgId).map((row) => row.id),
    ).toEqual([newest]);

    const first = await unscoped((tx) => inboxList(tx, { status: "open" }));
    const firstOurs = first.requests.filter((row) => row.orgId === scope.orgId);
    expect(first.requests).toHaveLength(25);
    expect(first.nextCursor).not.toBeNull();
    const second = await unscoped((tx) =>
      inboxList(tx, { status: "open", cursor: first.nextCursor }),
    );
    const all = [...first.requests, ...second.requests].filter((row) => row.orgId === scope.orgId);
    expect(all.map((row) => row.id)).toEqual(made.slice(0, 26).reverse());
    expect(firstOurs.length).toBeGreaterThan(0);
    // No row is repeated across the pages.
    const ids = [...first.requests, ...second.requests].map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  }, 120_000);

  it("refuses a bad status, a bad cursor, a bad reference and a bad id", async () => {
    const refuse = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (error) {
        return error instanceof SupportError ? error.code : `other:${String(error)}`;
      }
      return "none";
    };
    expect(await unscoped((tx) => refuse(() => inboxList(tx, { status: "pending" })))).toBe(
      "invalid_input",
    );
    expect(await unscoped((tx) => refuse(() => inboxList(tx, { cursor: "AAAA" })))).toBe(
      "invalid_input",
    );
    expect(await unscoped((tx) => refuse(() => inboxFind(tx, { reference: "sr-1234" })))).toBe(
      "invalid_input",
    );
    expect(
      await unscoped((tx) =>
        refuse(() => locateRequest(tx, { orgId: "nope", requestId: newId() })),
      ),
    ).toBe("invalid_input");
  });

  it("find matches the exact reference and returns both organisations' rows", async () => {
    const a = await h.newScope();
    const b = await h.newScope();
    // Two organisations may hold the same reference; the random source makes them collide.
    const random = (length: number) => new Uint8Array(length).fill(7);
    const inA = await h.inScope(a, (tx) =>
      createRequest(tx, h.ctx(a, newId(), at(20_000_000), { random }), {
        category: "other",
        subject: SUBJECT,
        message: MESSAGE,
      }),
    );
    const inB = await h.inScope(b, (tx) =>
      createRequest(tx, h.ctx(b, newId(), at(21_000_000), { random }), {
        category: "other",
        subject: SUBJECT,
        message: MESSAGE,
      }),
    );
    expect(inA.reference).toBe(inB.reference);
    const found = await unscoped((tx) => inboxFind(tx, { reference: inA.reference }));
    expect(found.map((row) => row.orgId).sort()).toEqual([a.orgId, b.orgId].sort());
    expect(new Set(found.map((row) => row.reference))).toEqual(new Set([inA.reference]));
    // A different reference finds none of them.
    const other = inA.reference.slice(0, -1) + (inA.reference.endsWith("0") ? "1" : "0");
    const none = await unscoped((tx) => inboxFind(tx, { reference: other }));
    expect(none.filter((row) => [a.orgId, b.orgId].includes(row.orgId))).toEqual([]);
  });

  it("locate answers the community for the right organisation and nothing for another", async () => {
    const a1 = await h.newScope();
    const a2 = await h.newCommunityIn(a1.orgId);
    const b = await h.newScope();
    const made = await create(a2, newId(), at(30_000_000));
    expect(
      await unscoped((tx) => locateRequest(tx, { orgId: a1.orgId, requestId: made.id })),
    ).toEqual({
      communityId: a2.communityId,
    });
    expect(
      await unscoped((tx) => locateRequest(tx, { orgId: b.orgId, requestId: made.id })),
    ).toBeNull();
    expect(
      await unscoped((tx) => locateRequest(tx, { orgId: a1.orgId, requestId: newId() })),
    ).toBeNull();
  });

  it("raises inside a tenant scope", async () => {
    const scope = await h.newScope();
    await expect(h.inScope(scope, (tx) => inboxList(tx))).rejects.toThrow(
      "tenant scope must not be set",
    );
  });
});

describe("an operator reads a request", () => {
  it("opens the subject and the thread, and writes one audit row with ids only", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();
    const made = await create(scope, staff, T0);
    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(1000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );

    const detail = await h.inScope(scope, (tx) =>
      operatorGetRequest(tx, opCtx(scope, operator, at(2000)), { requestId: made.id }),
    );
    expect(detail.request.subject).toBe(SUBJECT);
    expect(detail.request.status).toBe("answered");
    expect(detail.request.subjectRemoved).toBeNull();
    expect(detail.messages.map((message) => [message.author, message.body])).toEqual([
      ["staff", MESSAGE],
      ["support", ANSWER],
    ]);
    // The operator's id is not in anything returned.
    expect(JSON.stringify(detail)).not.toContain(operator);

    const rows = (await auditRows(scope.orgId)).filter(
      (row) => row.action === "support.request.opened_by_support",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_kind: "support", actor_id: operator });
    expect(rows[0]?.target_ids).toEqual([scope.orgId, scope.communityId, made.id]);
    expect(JSON.stringify(rows)).not.toContain("SENTINEL");
  });

  it("tenant isolation: a read scoped to A1 cannot see A2's or B1's request", async () => {
    const a1 = await h.newScope();
    const a2 = await h.newCommunityIn(a1.orgId);
    const b1 = await h.newScope();
    const inA2 = await create(a2, newId(), T0);
    const inB1 = await create(b1, newId(), T0);
    const operator = newId();
    for (const target of [inA2.id, inB1.id]) {
      expect(
        await codeOf(a1, (tx) =>
          operatorGetRequest(tx, opCtx(a1, operator, T0), { requestId: target }),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(a1, (tx) =>
          operatorAddMessage(tx, opCtx(a1, operator, T0), { requestId: target, message: ANSWER }),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(a1, (tx) =>
          operatorCloseRequest(tx, opCtx(a1, operator, T0), { requestId: target }),
        ),
      ).toBe("not_found");
      expect(
        await codeOf(a1, (tx) =>
          operatorRemoveText(
            tx,
            { ...a1, now: T0, operatorUserId: operator },
            { target: { kind: "subject", requestId: target } },
          ),
        ),
      ).toBe("not_found");
    }
    expect(await statusOf(a2.orgId, inA2.id)).toBe("open");
    // Nothing was written to A1's audit log by the refused calls (A2's own create rows share the org).
    expect(
      (await auditRows(a1.orgId)).filter((row) => row.action !== "support.request.created"),
    ).toEqual([]);
  });

  it("a community with no key opens nothing and creates no key", async () => {
    const scope = await h.newScope();
    const operator = newId();
    expect(
      await codeOf(scope, (tx) =>
        operatorGetRequest(tx, opCtx(scope, operator, T0), { requestId: newId() }),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(scope, (tx) =>
        operatorRemoveText(
          tx,
          { ...scope, now: T0, operatorUserId: operator },
          { target: { kind: "subject", requestId: newId() } },
        ),
      ),
    ).toBe("not_found");
    const keys = await h.directSql<{ n: number }[]>`
      select count(*)::int as n from app.community_keys where org_id = ${scope.orgId}::uuid`;
    expect(keys[0]?.n).toBe(0);
  });

  it("the sealed body is bound to its message: a copy under another id does not open", async () => {
    const scope = await h.newScope();
    const operator = newId();
    const made = await create(scope, newId(), T0);
    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(1000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );
    const rows = await messageRows(scope.orgId, made.id);
    const answer = rows.find((row) => row.author_kind === "operator");
    expect(answer?.body).not.toBeNull();
    expect(Buffer.from(answer?.body ?? []).includes(Buffer.from(ANSWER))).toBe(false);
    const own = await h.inScope(scope, (tx) =>
      openCommunityField(tx, h.kms, KEY_ARN, {
        label: BODY_LABEL,
        rowId: answer?.id ?? "",
        bytes: new Uint8Array(answer?.body ?? []),
      }),
    );
    expect(own).toBe(ANSWER);
    await expect(
      h.inScope(scope, (tx) =>
        openCommunityField(tx, h.kms, KEY_ARN, {
          label: BODY_LABEL,
          rowId: newId(),
          bytes: new Uint8Array(answer?.body ?? []),
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("statuses", () => {
  it("answer sets answered, a staff follow-up sets open, either side may close", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();
    const made = await create(scope, staff, T0);
    expect(await statusOf(scope.orgId, made.id)).toBe("open");

    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(1000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );
    expect(await statusOf(scope.orgId, made.id)).toBe("answered");
    const answered = await h.inScope(scope, (tx) =>
      listRequests(tx, h.ctx(scope, staff, at(1500))),
    );
    expect(answered.requests[0]?.status).toBe("answered");
    expect(answered.requests[0]?.updatedAt).toEqual(at(1000));

    await h.inScope(scope, (tx) =>
      addMessage(tx, h.ctx(scope, staff, at(2000)), { requestId: made.id, message: FOLLOW_UP }),
    );
    expect(await statusOf(scope.orgId, made.id)).toBe("open");

    // The staff member sees the operator as "support" and no operator id.
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, staff, at(2500)), { requestId: made.id }),
    );
    expect(read.messages.map((message) => [message.author, message.body])).toEqual([
      ["you", MESSAGE],
      ["support", ANSWER],
      ["you", FOLLOW_UP],
    ]);
    expect(JSON.stringify(read)).not.toContain(operator);

    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(3000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );
    // Staff close an answered request.
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, staff, at(4000)), { requestId: made.id }),
    );
    expect(await statusOf(scope.orgId, made.id)).toBe("closed");

    // Support closes another one.
    const second = await create(scope, staff, at(5000));
    await h.inScope(scope, (tx) =>
      operatorCloseRequest(tx, opCtx(scope, operator, at(6000)), { requestId: second.id }),
    );
    expect(await statusOf(scope.orgId, second.id)).toBe("closed");
    const closedAt = await h.directSql<{ closed_at: Date }[]>`
      select closed_at from app.support_requests where id = ${second.id}::uuid and org_id = ${scope.orgId}::uuid`;
    expect(asDate(closedAt[0]?.closed_at)).toEqual(at(6000));

    // A closed request takes nothing from either side, and writes nothing.
    const before = (await messageRows(scope.orgId, second.id)).length;
    expect(
      await codeOf(scope, (tx) =>
        operatorAddMessage(tx, opCtx(scope, operator, at(7000)), {
          requestId: second.id,
          message: ANSWER,
        }),
      ),
    ).toBe("request_closed");
    expect(
      await codeOf(scope, (tx) =>
        addMessage(tx, h.ctx(scope, staff, at(7000)), { requestId: second.id, message: FOLLOW_UP }),
      ),
    ).toBe("request_closed");
    expect((await messageRows(scope.orgId, second.id)).length).toBe(before);

    // Closing again changes nothing and writes no second audit row.
    await h.inScope(scope, (tx) =>
      operatorCloseRequest(tx, opCtx(scope, operator, at(8000)), { requestId: second.id }),
    );
    const closedRows = (await auditRows(scope.orgId)).filter(
      (row) => row.action === "support.request.closed" && row.target_ids[2] === second.id,
    );
    expect(closedRows).toHaveLength(1);
    expect(closedRows[0]).toMatchObject({ actor_kind: "support", actor_id: operator });
    const again = await h.directSql<{ closed_at: Date }[]>`
      select closed_at from app.support_requests where id = ${second.id}::uuid and org_id = ${scope.orgId}::uuid`;
    expect(asDate(again[0]?.closed_at)).toEqual(at(6000));
  }, 60_000);

  it("an answer racing a close: one wins, the other sees closed or lands first", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();

    // Deterministic: the close holds the row lock, the answer waits, then finds it closed.
    const held = await create(scope, staff, T0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = h.inScope(scope, async (tx) => {
      await operatorCloseRequest(tx, opCtx(scope, operator, at(1000)), { requestId: held.id });
      locked();
      await gate;
    });
    await holding;
    const racer = codeOf(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(2000)), {
        requestId: held.id,
        message: ANSWER,
      }),
    );
    expect(await waitingOnRow(), "the answer was never seen waiting on the row").toBe(true);
    release();
    await holder;
    expect(await racer).toBe("request_closed");
    expect(
      (await messageRows(scope.orgId, held.id)).filter((m) => m.author_kind === "operator"),
    ).toEqual([]);

    // Free running: whichever lands first, the end state is closed and the answer count agrees.
    const free = await create(scope, staff, at(3000));
    const [answerCode, closeCode] = await Promise.all([
      codeOf(scope, (tx) =>
        operatorAddMessage(tx, opCtx(scope, operator, at(4000)), {
          requestId: free.id,
          message: ANSWER,
        }),
      ),
      codeOf(scope, (tx) =>
        operatorCloseRequest(tx, opCtx(scope, operator, at(4000)), { requestId: free.id }),
      ),
    ]);
    expect(closeCode).toBe("none");
    expect(["none", "request_closed"]).toContain(answerCode);
    const answers = (await messageRows(scope.orgId, free.id)).filter(
      (row) => row.author_kind === "operator",
    );
    expect(answers).toHaveLength(answerCode === "none" ? 1 : 0);
    expect(await statusOf(scope.orgId, free.id)).toBe("closed");
  }, 60_000);
});

describe("the staff follow-up limit", () => {
  it("does not count answers the same person gave as an operator", async () => {
    const scope = await h.newScope();
    // One person who is a sender in this community and also an operator (their own id on both sides).
    const person = newId();
    const made = await create(scope, person, T0);
    for (let i = 0; i < 5; i += 1) {
      await h.inScope(scope, (tx) =>
        operatorAddMessage(tx, opCtx(scope, person, at(500 + i)), {
          requestId: made.id,
          message: ANSWER,
        }),
      );
    }
    // Thirty follow-ups still fit; the answers above are not follow-ups.
    for (let i = 0; i < 30; i += 1) {
      expect(
        await codeOf(scope, (tx) =>
          addMessage(tx, h.ctx(scope, person, at(1000 + i)), {
            requestId: made.id,
            message: `${FOLLOW_UP} ${i}`,
          }),
        ),
      ).toBe("none");
    }
    expect(
      await codeOf(scope, (tx) =>
        addMessage(tx, h.ctx(scope, person, at(5000)), { requestId: made.id, message: FOLLOW_UP }),
      ),
    ).toBe("rate_limited");
  }, 60_000);
});

describe("remove text", () => {
  it("the staff removal cannot be made to act as an operator: an actor passed in is ignored", async () => {
    const scope = await h.newScope();
    const sender = newId();
    const stranger = newId();
    const made = await create(scope, sender, T0);
    const forged = { userId: stranger, actor: "operator", target: subjectTarget(made.id) };
    expect(
      await codeOf(scope, (tx) => removeStaffText(tx, { ...scope, now: at(1000) }, forged)),
    ).toBe("not_found");
    const [row] = await h.directSql<{ subject: unknown; subject_removed_at: Date | null }[]>`
      select subject, subject_removed_at from app.support_requests where id = ${made.id}::uuid`;
    expect(row?.subject_removed_at).toBeNull();
    expect(row?.subject).not.toBeNull();
  }, 60_000);

  const subjectTarget = (requestId: string): RemoveTextTarget => ({ kind: "subject", requestId });
  const messageTarget = (requestId: string, messageId: string): RemoveTextTarget => ({
    kind: "message",
    requestId,
    messageId,
  });

  it("staff remove their own subject and message: the ciphertext is null and the marker set", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const made = await create(scope, staff, T0);
    const [first] = await messageRows(scope.orgId, made.id);

    const subject = await h.inScope(scope, (tx) =>
      removeStaffText(
        tx,
        { ...scope, now: at(1000) },
        { userId: staff, target: subjectTarget(made.id) },
      ),
    );
    const message = await h.inScope(scope, (tx) =>
      removeStaffText(
        tx,
        { ...scope, now: at(2000) },
        { userId: staff, target: messageTarget(made.id, first?.id ?? "") },
      ),
    );
    expect(subject).toEqual({ alreadyRemoved: false });
    expect(message).toEqual({ alreadyRemoved: false });

    const request = await h.directSql<
      {
        subject: Uint8Array | null;
        subject_removed_at: Date;
        subject_removed_by_kind: string;
        status: string;
        updated_at: Date;
      }[]
    >`select subject, subject_removed_at, subject_removed_by_kind, status, updated_at
      from app.support_requests where org_id = ${scope.orgId}::uuid and id = ${made.id}::uuid`;
    expect(request[0]).toMatchObject({
      subject: null,
      subject_removed_by_kind: "staff",
      status: "open",
    });
    expect(asDate(request[0]?.subject_removed_at)).toEqual(at(1000));
    // Removal does not touch the request's own update time.
    expect(asDate(request[0]?.updated_at)).toEqual(T0);
    const [stored] = await messageRows(scope.orgId, made.id);
    expect(stored).toMatchObject({ body: null, removed_by_kind: "staff" });
    expect(asDate(stored?.removed_at)).toEqual(at(2000));

    // Staff reads: null text and a marker, and nothing is opened.
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, staff, at(3000)), { requestId: made.id }),
    );
    expect(read.request.subject).toBeNull();
    expect(read.request.subjectRemoved).toEqual({ by: "staff", at: at(1000) });
    expect(read.messages[0]).toMatchObject({
      author: "you",
      body: null,
      removed: { by: "staff", at: at(2000) },
    });
    const listed = await h.inScope(scope, (tx) => listRequests(tx, h.ctx(scope, staff, at(3000))));
    expect(listed.requests[0]?.subject).toBeNull();

    // And the operator reads the same, with the removed text shown as removed.
    const operator = newId();
    const seen = await h.inScope(scope, (tx) =>
      operatorGetRequest(tx, opCtx(scope, operator, at(4000)), { requestId: made.id }),
    );
    expect(seen.request.subject).toBeNull();
    expect(seen.messages[0]).toMatchObject({ author: "staff", body: null });

    const rows = (await auditRows(scope.orgId)).filter(
      (row) => row.action === "support.text.removed",
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.actor_kind)).toEqual(["user", "user"]);
    expect(rows[0]?.target_ids).toEqual([scope.orgId, scope.communityId, made.id]);
    expect(rows[1]?.target_ids).toEqual([scope.orgId, scope.communityId, made.id, first?.id]);
    expect(JSON.stringify(rows)).not.toContain("SENTINEL");
  });

  it("an operator removes any text of a request, as support", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();
    const made = await create(scope, staff, T0);
    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(1000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );
    const rows = await messageRows(scope.orgId, made.id);
    const staffMessage = rows.find((row) => row.author_kind === "staff");
    const ownAnswer = rows.find((row) => row.author_kind === "operator");

    for (const [target, now] of [
      [subjectTarget(made.id), at(2000)],
      [messageTarget(made.id, staffMessage?.id ?? ""), at(3000)],
      [messageTarget(made.id, ownAnswer?.id ?? ""), at(4000)],
    ] as const) {
      expect(
        await h.inScope(scope, (tx) =>
          operatorRemoveText(tx, { ...scope, now, operatorUserId: operator }, { target }),
        ),
      ).toEqual({ alreadyRemoved: false });
    }
    const after = await messageRows(scope.orgId, made.id);
    expect(after.map((row) => [row.body, row.removed_by_kind])).toEqual([
      [null, "operator"],
      [null, "operator"],
    ]);
    const read = await h.inScope(scope, (tx) =>
      getRequest(tx, h.ctx(scope, staff, at(5000)), { requestId: made.id }),
    );
    expect(read.request.subjectRemoved?.by).toBe("support");
    expect(read.messages.map((message) => message.removed?.by)).toEqual(["support", "support"]);
    const audit = (await auditRows(scope.orgId)).filter(
      (row) => row.action === "support.text.removed",
    );
    expect(audit.map((row) => [row.actor_kind, row.actor_id])).toEqual([
      ["support", operator],
      ["support", operator],
      ["support", operator],
    ]);
  });

  it("staff cannot remove support's message or a colleague's request", async () => {
    const scope = await h.newScope();
    const owner = newId();
    const colleague = newId();
    const operator = newId();
    const made = await create(scope, owner, T0);
    await h.inScope(scope, (tx) =>
      operatorAddMessage(tx, opCtx(scope, operator, at(1000)), {
        requestId: made.id,
        message: ANSWER,
      }),
    );
    const answer = (await messageRows(scope.orgId, made.id)).find(
      (row) => row.author_kind === "operator",
    );
    expect(
      await codeOf(scope, (tx) =>
        removeStaffText(
          tx,
          { ...scope, now: at(2000) },
          { userId: owner, target: messageTarget(made.id, answer?.id ?? "") },
        ),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(scope, (tx) =>
        removeStaffText(
          tx,
          { ...scope, now: at(2000) },
          { userId: colleague, target: subjectTarget(made.id) },
        ),
      ),
    ).toBe("not_found");
    // The colleague's attempt left one denial row, as the other staff functions do.
    const denied = (await auditRows(scope.orgId)).filter(
      (row) => row.action === "support.permission.denied",
    );
    expect(denied).toHaveLength(1);
    // Nothing was removed.
    const after = await messageRows(scope.orgId, made.id);
    expect(after.every((row) => row.body !== null && row.removed_at === null)).toBe(true);
    expect(await statusOf(scope.orgId, made.id)).toBe("answered");
  });

  it("a message id of another request in the same community is not found, for staff and operator", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();
    const one = await create(scope, staff, T0);
    const two = await create(scope, staff, at(1000));
    const [twoMessage] = await messageRows(scope.orgId, two.id);
    for (const actor of ["staff", "operator"] as const) {
      expect(
        await codeOf(scope, (tx) =>
          actor === "staff"
            ? removeStaffText(
                tx,
                { ...scope, now: at(2000) },
                { userId: staff, target: messageTarget(one.id, twoMessage?.id ?? "") },
              )
            : operatorRemoveText(
                tx,
                { ...scope, now: at(2000), operatorUserId: operator },
                { target: messageTarget(one.id, twoMessage?.id ?? "") },
              ),
        ),
      ).toBe("not_found");
    }
    const [untouched] = await messageRows(scope.orgId, two.id);
    expect(untouched?.body).not.toBeNull();
    expect(
      (await auditRows(scope.orgId)).filter((row) => row.action === "support.text.removed"),
    ).toEqual([]);
  });

  it("is idempotent: text already removed is a no-op that reports alreadyRemoved", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const operator = newId();
    const made = await create(scope, staff, T0);
    const [first] = await messageRows(scope.orgId, made.id);
    const target = messageTarget(made.id, first?.id ?? "");
    expect(
      await h.inScope(scope, (tx) =>
        removeStaffText(tx, { ...scope, now: at(1000) }, { userId: staff, target: target }),
      ),
    ).toEqual({ alreadyRemoved: false });
    expect(
      await h.inScope(scope, (tx) =>
        removeStaffText(tx, { ...scope, now: at(2000) }, { userId: staff, target: target }),
      ),
    ).toEqual({ alreadyRemoved: true });
    expect(
      await h.inScope(scope, (tx) =>
        operatorRemoveText(
          tx,
          { ...scope, now: at(3000), operatorUserId: operator },
          { target: target },
        ),
      ),
    ).toEqual({ alreadyRemoved: true });
    const [stored] = await messageRows(scope.orgId, made.id);
    // The first removal stands: its time and its kind.
    expect(stored).toMatchObject({ removed_by_kind: "staff" });
    expect(asDate(stored?.removed_at)).toEqual(at(1000));
    expect(
      (await auditRows(scope.orgId)).filter((row) => row.action === "support.text.removed"),
    ).toHaveLength(1);

    // The subject too.
    const subject = subjectTarget(made.id);
    await h.inScope(scope, (tx) =>
      removeStaffText(tx, { ...scope, now: at(4000) }, { userId: staff, target: subject }),
    );
    expect(
      await h.inScope(scope, (tx) =>
        operatorRemoveText(
          tx,
          { ...scope, now: at(5000), operatorUserId: operator },
          { target: subject },
        ),
      ),
    ).toEqual({ alreadyRemoved: true });
    expect(
      (await auditRows(scope.orgId)).filter((row) => row.action === "support.text.removed"),
    ).toHaveLength(2);
  });

  it("works on a closed request", async () => {
    const scope = await h.newScope();
    const staff = newId();
    const made = await create(scope, staff, T0);
    await h.inScope(scope, (tx) =>
      closeRequest(tx, h.ctx(scope, staff, at(1000)), { requestId: made.id }),
    );
    expect(
      await h.inScope(scope, (tx) =>
        removeStaffText(
          tx,
          { ...scope, now: at(2000) },
          { userId: staff, target: subjectTarget(made.id) },
        ),
      ),
    ).toEqual({ alreadyRemoved: false });
    expect(await statusOf(scope.orgId, made.id)).toBe("closed");
  });
});
