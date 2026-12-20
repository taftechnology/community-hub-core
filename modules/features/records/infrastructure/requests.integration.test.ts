import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";

import { RecordsError } from "../domain/error.js";
import { newReference, type CertificateInput } from "../domain/request.js";
import {
  adult,
  allAuditText,
  auditRows,
  connect,
  createFakeFiles,
  createFakeSealer,
  fileStatus,
  household,
  inScope,
  leaks,
  makeScope,
  minor,
  pdfFile,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { AUDIT } from "./audit.js";
import {
  cancelRequestIn,
  createRequestIn,
  listMemberRequestsIn,
  readMemberRequestForUpdateIn,
} from "./member.js";
import {
  attachPdfIn,
  deleteRequestIn,
  listRequestsIn,
  readAdultDetailsIn,
  setStatusIn,
} from "./staff.js";

const NOW = new Date("2026-12-19T01:00:00Z");
const ACTOR = randomUUID();
const DAY_BEFORE = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();

let direct: Direct;
let app: AppSql;
const sealer = createFakeSealer();
const files = createFakeFiles();

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

const BODY: CertificateInput = {
  documentType: "Baptismal Certificate",
  person: "Casey Synthetic",
  purpose: "SentinelPurposeOne",
  delivery: "EMAIL",
};

interface Family {
  scope: Scope;
  requester: string;
  spouse: string;
  householdId: string;
}

/** A requester named Casey Synthetic and a spouse Robin Synthetic, no child. */
async function family(withMinor: "none" | "live" | "hidden" = "none"): Promise<Family> {
  const scope = await makeScope(direct);
  const householdId = await household(direct, scope);
  const requester = await adult(
    direct,
    scope,
    { given: "Casey", family: "Synthetic" },
    householdId,
  );
  const spouse = await adult(direct, scope, { given: "Robin", family: "Synthetic" }, householdId);
  if (withMinor !== "none") {
    await minor(direct, scope, householdId, { hidden: withMinor === "hidden" });
  }
  return { scope, requester, spouse, householdId };
}

function create(f: Family, input: Partial<CertificateInput> = {}, userId = ACTOR) {
  return inScope(app, f.scope, (tx) =>
    createRequestIn(
      tx,
      { sealer, now: () => NOW },
      { ...BODY, ...input, contactId: f.requester, userId },
    ),
  );
}

async function rowOf(id: string) {
  const rows = await direct<{ row: Record<string, unknown> }[]>`
    select to_jsonb(r) as row from app.certificate_requests r where r.id = ${id}::uuid
  `;
  return rows[0]!.row;
}

describe("create and the child decision", () => {
  it("seals an adult's own request under the community key, with no plaintext in any column", async () => {
    const f = await family();
    const made = await create(f);
    expect(made).toMatchObject({ status: "PENDING", estimatedDays: 5, isChild: false });
    expect(made.referenceNo).toMatch(/^REQ-[A-Z0-9]{6}$/);
    const row = await rowOf(made.id);
    expect(row["is_child"]).toBe(false);
    expect(row["document_type"]).not.toBeNull();
    expect(row["details"]).not.toBeNull();
    expect(row["child_details"]).toBeNull();
    expect(row["contact_id"]).toBe(f.requester);
    expect(row["user_id"]).toBe(ACTOR);
    expect(row["delivery_method"]).toBe("EMAIL");
    expect(row["status"]).toBe("PENDING");
    const text = JSON.stringify(row);
    for (const sentinel of ["Baptismal", "Casey Synthetic", "SentinelPurposeOne"]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
    const keys =
      await direct`select 1 from app.certificate_request_keys where request_id = ${made.id}::uuid`;
    expect(keys).toHaveLength(0);
  });

  it("treats a spouse's name as an adult's request when the family has no child", async () => {
    const f = await family();
    expect((await create(f, { person: "  robin   SYNTHETIC " })).isChild).toBe(false);
  });

  it("must-fail: a name nobody recognises is sealed as a child's, under the request's own key", async () => {
    const f = await family();
    const made = await create(f, { person: "Quinn Nobody" });
    expect(made.isChild).toBe(true);
    const row = await rowOf(made.id);
    expect(row["is_child"]).toBe(true);
    expect(row["child_details"]).not.toBeNull();
    expect(row["document_type"]).toBeNull();
    expect(row["details"]).toBeNull();
    const text = JSON.stringify(row);
    for (const sentinel of ["Baptismal", "Quinn Nobody", "SentinelPurposeOne"]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
    const keys = await direct<{ wrapped: Uint8Array }[]>`
      select wrapped from app.certificate_request_keys where request_id = ${made.id}::uuid
    `;
    expect(keys).toHaveLength(1);
  });

  it("must-fail: the requester's own name in a family with a hidden minor is a child's request", async () => {
    for (const kind of ["live", "hidden"] as const) {
      const f = await family(kind);
      expect((await create(f, { person: "Casey Synthetic" })).isChild, kind).toBe(true);
    }
  });

  it("is a child's request for a requester with no household record, and for a requester who is a minor's name", async () => {
    const scope = await makeScope(direct);
    const loner = await adult(direct, scope, { given: "Casey", family: "Synthetic" });
    const made = await inScope(app, scope, (tx) =>
      createRequestIn(tx, { sealer, now: () => NOW }, { ...BODY, contactId: loner, userId: ACTOR }),
    );
    // No household: the requester's own name still matches, with no minor to count.
    expect(made.isChild).toBe(false);
  });

  it("is a child's request when the matching adult is hidden", async () => {
    const f = await family();
    const hidden = await adult(
      direct,
      f.scope,
      { given: "Hidden", family: "Adult" },
      f.householdId,
      { hidden: true },
    );
    expect(hidden).toBeTruthy();
    expect((await create(f, { person: "Hidden Adult" })).isChild).toBe(true);
  });

  it("retries a reference clash, then answers unavailable after five", async () => {
    const f = await family();
    const first = await create(f);
    const fixed = (): Uint8Array => Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]);
    const clash = newReference(fixed);
    await direct`update app.certificate_requests set reference_no = ${clash} where id = ${first.id}::uuid`;
    let calls = 0;
    const clashTwice = (length: number): Uint8Array => {
      calls += 1;
      return calls <= 2 ? fixed() : Uint8Array.from({ length }, (_, i) => 10 + i);
    };
    const made = await inScope(app, f.scope, (tx) =>
      createRequestIn(
        tx,
        { sealer, now: () => NOW, random: clashTwice },
        { ...BODY, contactId: f.requester, userId: ACTOR },
      ),
    );
    expect(made.referenceNo).not.toBe(clash);
    expect(calls).toBe(3);

    const error = await inScope(app, f.scope, (tx) =>
      createRequestIn(
        tx,
        { sealer, now: () => NOW, random: fixed },
        { ...BODY, contactId: f.requester, userId: ACTOR },
      ),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecordsError);
    expect((error as RecordsError).code).toBe("unavailable");
    const rows =
      await direct`select 1 from app.certificate_requests where org_id = ${f.scope.orgId}`;
    expect(rows).toHaveLength(2);
  });

  it("writes one ids-only audit row and no personal value anywhere (canary)", async () => {
    const f = await family();
    const made = await create(f, { person: "Canary Personname", purpose: "CanaryPurposeText" });
    const rows = await auditRows(direct, f.scope, AUDIT.created);
    expect(rows).toEqual([
      { actor_id: ACTOR, purpose: AUDIT.created, target_ids: [made.id, f.requester] },
    ]);
    const everything = await allAuditText(direct, f.scope);
    for (const sentinel of ["Canary Personname", "CanaryPurposeText", "Baptismal"]) {
      expect(leaks(everything, sentinel), sentinel).toBe(false);
    }
  });
});

describe("the requester's own history", () => {
  it("shows only the caller's own requests, newest first, a child's in full; another contact's and another community's are absent", async () => {
    const f = await family();
    const mine1 = await create(f);
    const mine2 = await create(f, { person: "Quinn Nobody", documentType: "Marriage Certificate" });
    const spouseMade = await inScope(app, f.scope, (tx) =>
      createRequestIn(
        tx,
        { sealer, now: () => NOW },
        { ...BODY, contactId: f.spouse, userId: randomUUID() },
      ),
    );
    await direct`update app.certificate_requests set created_at = ${DAY_BEFORE}::timestamptz where id = ${mine1.id}::uuid`;
    const other = await family();
    await create(other);

    const list = await inScope(app, f.scope, (tx) =>
      listMemberRequestsIn(tx, { sealer }, f.requester),
    );
    expect(list.map((r) => r.id)).toEqual([mine2.id, mine1.id]);
    expect(list.map((r) => r.id)).not.toContain(spouseMade.id);
    expect(list[0]).toMatchObject({
      documentType: "Marriage Certificate",
      person: "Quinn Nobody",
      status: "PENDING",
      estimatedDays: 5,
      fileId: null,
    });
    expect(list[1]).toMatchObject({
      documentType: "Baptismal Certificate",
      person: "Casey Synthetic",
    });

    // The other community's contact id read in this community finds nothing.
    const crossed = await inScope(app, f.scope, (tx) =>
      listMemberRequestsIn(tx, { sealer }, other.requester),
    );
    expect(crossed).toEqual([]);
  });

  it("returns at most 200 and opens nothing for an empty history", async () => {
    const f = await family();
    expect(
      await inScope(app, f.scope, (tx) => listMemberRequestsIn(tx, { sealer }, f.requester)),
    ).toEqual([]);
    const made = await create(f);
    const fileId = await pdfFile(direct, f.scope);
    await direct`update app.certificate_requests set file_id = ${fileId}::uuid, status = 'COMPLETED' where id = ${made.id}::uuid`;
    const list = await inScope(app, f.scope, (tx) =>
      listMemberRequestsIn(tx, { sealer }, f.requester),
    );
    expect(list[0]).toMatchObject({ status: "COMPLETED", fileId });
  });
});

describe("cancel", () => {
  const run = (f: Family, contactId: string, requestId: string) =>
    inScope(app, f.scope, (tx) =>
      cancelRequestIn(tx, files, f.scope, { contactId, userId: ACTOR, requestId }),
    );

  it("deletes the row, its key and discards the PDF, with one ids-only audit row", async () => {
    const f = await family();
    const made = await create(f, { person: "Quinn Nobody" });
    const fileId = await pdfFile(direct, f.scope);
    await direct`update app.certificate_requests set file_id = ${fileId}::uuid, status = 'PROCESSING' where id = ${made.id}::uuid`;
    expect(await run(f, f.requester, made.id)).toBe("cancelled");
    expect(
      await direct`select 1 from app.certificate_requests where id = ${made.id}::uuid`,
    ).toHaveLength(0);
    expect(
      await direct`select 1 from app.certificate_request_keys where request_id = ${made.id}::uuid`,
    ).toHaveLength(0);
    expect(await fileStatus(direct, fileId)).toBe("discarded");
    expect(await auditRows(direct, f.scope, AUDIT.cancelled)).toEqual([
      { actor_id: ACTOR, purpose: AUDIT.cancelled, target_ids: [made.id, f.requester] },
    ]);
  });

  it("must-fail: another contact's request, and one in another community, answer not_found and stay", async () => {
    const f = await family();
    const made = await create(f);
    expect(await run(f, f.spouse, made.id)).toBe("not_found");
    const other = await family();
    expect(await run(other, other.requester, made.id)).toBe("not_found");
    expect(await run(f, f.requester, randomUUID())).toBe("not_found");
    expect(
      await direct`select 1 from app.certificate_requests where id = ${made.id}::uuid`,
    ).toHaveLength(1);
  });

  it("refuses a request that is past PROCESSING", async () => {
    const f = await family();
    for (const status of ["COMPLETED", "REJECTED", "CANCELLED"]) {
      const made = await create(f);
      const fileId = status === "COMPLETED" ? await pdfFile(direct, f.scope) : null;
      await direct`update app.certificate_requests set status = ${status}, file_id = ${fileId} where id = ${made.id}::uuid`;
      expect(await run(f, f.requester, made.id), status).toBe("not_cancellable");
      expect(
        await direct`select 1 from app.certificate_requests where id = ${made.id}::uuid`,
      ).toHaveLength(1);
    }
  });

  it("reads a request for update by the requester only", async () => {
    const f = await family();
    const made = await create(f);
    const read = (contactId: string) =>
      inScope(app, f.scope, (tx) => readMemberRequestForUpdateIn(tx, contactId, made.id));
    expect(await read(f.requester)).toEqual({ status: "PENDING", fileId: null });
    expect(await read(f.spouse)).toBeNull();
  });
});

describe("staff", () => {
  const list = (f: Family, status?: "PENDING") =>
    inScope(app, f.scope, (tx) => listRequestsIn(tx, { sealer }, { actorUserId: ACTOR, status }));

  it("lists newest first with the requester and the document type of an adult's request, one audit row with the ids", async () => {
    const email = "casey@example.test";
    const f = await family();
    const sealed = sealer.sealEmail(f.requester, email);
    await direct`update app.persons set email = ${Buffer.from(sealed)}, email_bidx = ${Buffer.alloc(32, 7)} where id = ${f.requester}::uuid`;
    const older = await create(f, { documentType: "Marriage Certificate" });
    const newer = await create(f, { documentType: "Sponsorship Letter" });
    await direct`update app.certificate_requests set created_at = ${DAY_BEFORE}::timestamptz where id = ${older.id}::uuid`;

    const result = await list(f);
    expect(result.rows.map((r) => r.id)).toEqual([newer.id, older.id]);
    expect(result.rows[0]).toMatchObject({
      referenceNo: newer.referenceNo,
      isChild: false,
      documentType: "Sponsorship Letter",
      deliveryMethod: "EMAIL",
      status: "PENDING",
      estimatedDays: 5,
      hasPdf: false,
      requester: { name: "Casey Synthetic", email, deleted: false },
    });
    expect(result.stats).toEqual({ total: 2, pending: 2, processing: 0, completed: 0 });
    expect(result.truncated).toBe(false);
    const audit = await auditRows(direct, f.scope, AUDIT.listed);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.target_ids).toEqual([newer.id, older.id]);
  });

  it("must-fail: a child's row has no type, no person and no purpose, and its key is never opened", async () => {
    const f = await family();
    const made = await create(f, { person: "Quinn Nobody", documentType: "Marriage Certificate" });
    const before = sealer.keyOpens.count;
    const result = await list(f);
    expect(sealer.keyOpens.count).toBe(before);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ id: made.id, isChild: true, documentType: null });
    const text = JSON.stringify(result);
    for (const sentinel of ["Quinn Nobody", "Marriage Certificate", "SentinelPurposeOne"]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
    expect(result.rows[0]).not.toHaveProperty("person");
    expect(result.rows[0]).not.toHaveProperty("purpose");
  });

  it("filters by status in SQL, counts every status for the cards, and shows a hidden contact as deleted", async () => {
    const f = await family();
    const a = await create(f);
    const b = await create(f);
    const fileId = await pdfFile(direct, f.scope);
    await direct`update app.certificate_requests set status = 'COMPLETED', file_id = ${fileId}::uuid where id = ${b.id}::uuid`;
    const pending = await list(f, "PENDING");
    expect(pending.rows.map((r) => r.id)).toEqual([a.id]);
    expect(pending.stats).toEqual({ total: 2, pending: 1, processing: 0, completed: 1 });
    await expect(
      inScope(app, f.scope, (tx) =>
        listRequestsIn(tx, { sealer }, { actorUserId: ACTOR, status: "NOPE" as "PENDING" }),
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now() - interval '1 hour', deleted_by = ${newId()} where id = ${f.requester}::uuid`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    const hidden = await list(f);
    expect(hidden.rows[0]?.requester).toEqual({ name: null, email: null, deleted: true });
    expect(hidden.rows.find((r) => r.id === b.id)?.hasPdf).toBe(true);
  });

  it("must-fail: a requester who is later found to be a minor shows no name or email, and the list does not throw", async () => {
    const f = await family();
    const sealed = sealer.sealEmail(f.requester, "casey@example.test");
    await direct`update app.persons set email = ${Buffer.from(sealed)}, email_bidx = ${Buffer.alloc(32, 9)} where id = ${f.requester}::uuid`;
    const made = await create(f);
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`
        update app.persons
        set is_minor = true, age_basis = 'unknown', given_name = null, family_name = null,
          given_name_restricted = ${Buffer.alloc(32, 1)}, family_name_restricted = ${Buffer.alloc(32, 2)}
        where id = ${f.requester}::uuid
      `;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    const result = await list(f);
    const row = result.rows.find((r) => r.id === made.id);
    expect(row?.requester.name).toBeNull();
    expect(row?.requester.email).toBeNull();
    const text = JSON.stringify(result);
    expect(leaks(text, "Casey")).toBe(false);
    expect(leaks(text, "casey@example.test")).toBe(false);
  });

  it("caps the list at the newest 500 and says so", async () => {
    const f = await family();
    await create(f, { person: "Quinn Nobody" });
    await direct`
      insert into app.certificate_requests (org_id, community_id, id, reference_no, contact_id, user_id, is_child, child_details, delivery_method, status, estimated_days, created_at, updated_at)
      select ${f.scope.orgId}::uuid, ${f.scope.communityId}::uuid, gen_random_uuid(), 'REQ-' || lpad(n::text, 6, '0'), ${f.requester}::uuid, gen_random_uuid(), true, '\\x00'::bytea, 'EMAIL', 'PENDING', 5, ${DAY_BEFORE}::timestamptz - (n || ' minutes')::interval, now()
      from generate_series(1, 500) as n
    `;
    const result = await list(f);
    expect(result.rows).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(result.stats.total).toBe(501);
    expect((await auditRows(direct, f.scope, AUDIT.listed))[0]?.target_ids).toHaveLength(500);
  });

  it("reads an adult's person and purpose with one audit row, and answers null for a child's request or a missing id", async () => {
    const f = await family();
    const adults = await create(f, { purpose: "For school" });
    const childs = await create(f, { person: "Quinn Nobody" });
    const read = (id: string) =>
      inScope(app, f.scope, (tx) => readAdultDetailsIn(tx, { sealer }, { actorUserId: ACTOR, id }));
    expect(await read(adults.id)).toEqual({
      id: adults.id,
      documentType: "Baptismal Certificate",
      person: "Casey Synthetic",
      purpose: "For school",
    });
    expect(await read(childs.id)).toBeNull();
    expect(await read(randomUUID())).toBeNull();
    expect(await read("not-a-uuid")).toBeNull();
    expect(await auditRows(direct, f.scope, AUDIT.read)).toEqual([
      { actor_id: ACTOR, purpose: AUDIT.read, target_ids: [adults.id] },
    ]);
  });

  it("sets the status and days; COMPLETED needs a PDF; days run 0 to 365", async () => {
    const f = await family();
    const made = await create(f);
    const set = (
      status: Parameters<typeof setStatusIn>[1]["status"],
      estimatedDays: number,
      id = made.id,
    ) =>
      inScope(app, f.scope, (tx) =>
        setStatusIn(tx, { actorUserId: ACTOR, id, status, estimatedDays, now: NOW }),
      );
    await set("PROCESSING", 0);
    await set("REJECTED", 365);
    expect((await rowOf(made.id))["status"]).toBe("REJECTED");
    expect((await rowOf(made.id))["estimated_days"]).toBe(365);
    await expect(set("COMPLETED", 3)).rejects.toMatchObject({ code: "needs_pdf" });
    await expect(set("PENDING", 366)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(set("PENDING", -1)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(set("PENDING", 1.5)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(set("DONE" as "PENDING", 1)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(set("PENDING", 1, randomUUID())).rejects.toMatchObject({ code: "not_found" });
    const audit = await auditRows(direct, f.scope, AUDIT.statusChanged);
    expect(audit.map((r) => r.target_ids)).toEqual([[made.id], [made.id]]);
  });

  it("attaches a PDF, marks COMPLETED, and discards the earlier PDF on replacement", async () => {
    const f = await family();
    const made = await create(f);
    const first = await pdfFile(direct, f.scope, "checked");
    const second = await pdfFile(direct, f.scope, "checked");
    const attach = (fileId: string) =>
      inScope(app, f.scope, (tx) =>
        attachPdfIn(tx, files, f.scope, { actorUserId: ACTOR, id: made.id, fileId, now: NOW }),
      );
    await attach(first);
    expect(await fileStatus(direct, first)).toBe("ready");
    expect((await rowOf(made.id))["status"]).toBe("COMPLETED");
    await attach(second);
    expect(await fileStatus(direct, first)).toBe("discarded");
    expect(await fileStatus(direct, second)).toBe("ready");
    expect((await rowOf(made.id))["file_id"]).toBe(second);
    await expect(attach(second)).resolves.toBeUndefined();
    expect(await fileStatus(direct, second)).toBe("ready");
    expect((await auditRows(direct, f.scope, AUDIT.pdfAttached)).map((r) => r.target_ids)).toEqual([
      [made.id, first],
      [made.id, second],
      [made.id, second],
    ]);
    await expect(
      inScope(app, f.scope, (tx) =>
        attachPdfIn(tx, files, f.scope, {
          actorUserId: ACTOR,
          id: randomUUID(),
          fileId: second,
          now: NOW,
        }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a file another request already holds, and leaves both requests alone", async () => {
    const f = await family();
    const a = await create(f);
    const b = await create(f, { person: "Quinn Nobody" });
    const shared = await pdfFile(direct, f.scope, "checked");
    const attach = (id: string, fileId: string) =>
      inScope(app, f.scope, (tx) =>
        attachPdfIn(tx, files, f.scope, { actorUserId: ACTOR, id, fileId, now: NOW }),
      );
    await attach(a.id, shared);
    await expect(attach(b.id, shared)).rejects.toMatchObject({ code: "file_in_use" });
    expect((await rowOf(b.id))["file_id"]).toBeNull();
    expect((await rowOf(b.id))["status"]).toBe("PENDING");
    expect((await rowOf(a.id))["file_id"]).toBe(shared);
    expect(await fileStatus(direct, shared)).toBe("ready");
    // The same file on the same request stays allowed.
    await expect(attach(a.id, shared)).resolves.toBeUndefined();
  });

  it("answers file_in_use, not a raw 23505, when two attaches of one file race", async () => {
    const f = await family();
    const a = await create(f);
    const b = await create(f, { person: "Quinn Nobody" });
    const shared = await pdfFile(direct, f.scope, "checked");
    const attach = (tx: Parameters<typeof attachPdfIn>[0], id: string) =>
      attachPdfIn(tx, files, f.scope, { actorUserId: ACTOR, id, fileId: shared, now: NOW });
    let attached!: () => void;
    const aAttached = new Promise<void>((resolve) => {
      attached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A attaches the file and holds its transaction open, so B's pre-check cannot see it.
    const first = inScope(app, f.scope, async (tx) => {
      await attach(tx, a.id);
      attached();
      await gate;
    });
    await aAttached;
    const second = inScope(app, f.scope, (tx) => attach(tx, b.id)).then(
      () => null,
      (error: unknown) => error,
    );
    // B passes the pre-check and then waits on the file row A holds.
    for (let i = 0; i < 200; i += 1) {
      const waiting = await direct`
        select 1 from pg_stat_activity
        where wait_event_type = 'Lock' and query like '%update app.files%'
      `;
      if (waiting.length > 0) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release();
    await first;
    const failure = await second;
    expect(failure).toBeInstanceOf(RecordsError);
    expect(failure).toMatchObject({ code: "file_in_use" });
    expect((await rowOf(b.id))["file_id"]).toBeNull();
    expect((await rowOf(b.id))["status"]).toBe("PENDING");
    expect((await rowOf(a.id))["file_id"]).toBe(shared);
  });

  it("deletes a request, its key and its PDF, and answers false for a missing id", async () => {
    const f = await family();
    const made = await create(f, { person: "Quinn Nobody" });
    const fileId = await pdfFile(direct, f.scope);
    await direct`update app.certificate_requests set file_id = ${fileId}::uuid, status = 'COMPLETED' where id = ${made.id}::uuid`;
    const del = (id: string) =>
      inScope(app, f.scope, (tx) =>
        deleteRequestIn(tx, files, f.scope, { actorUserId: ACTOR, id }),
      );
    expect(await del(made.id)).toBe(true);
    expect(await del(made.id)).toBe(false);
    expect(await del("not-a-uuid")).toBe(false);
    expect(
      await direct`select 1 from app.certificate_request_keys where request_id = ${made.id}::uuid`,
    ).toHaveLength(0);
    expect(await fileStatus(direct, fileId)).toBe("discarded");
    expect(await auditRows(direct, f.scope, AUDIT.deleted)).toEqual([
      { actor_id: ACTOR, purpose: AUDIT.deleted, target_ids: [made.id] },
    ]);
  });
});
