import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";

import type { CertificateInput } from "../domain/request.js";
import {
  adult,
  allAuditText,
  auditRows,
  connect,
  createFakeFiles,
  createFakeSealer,
  household,
  inScope,
  leaks,
  makeScope,
  pdfFile,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { AUDIT, CHILD_FIELD_AUDIT_IDS } from "./audit.js";
import { openChildField, openPdfIn, prepareChildView, type ChildViewAccess } from "./child-view.js";
import { createRequestIn } from "./member.js";

const NOW = new Date("2026-12-19T01:00:00Z");
const ADMIN = randomUUID();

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

const allow: ChildViewAccess = { allowed: async () => true };
const deny: ChildViewAccess = { allowed: async () => false };

const BODY: CertificateInput = {
  documentType: "Baptismal Certificate",
  person: "Quinn Nobody",
  purpose: "SentinelChildPurpose",
  delivery: "PICKUP",
};

async function seed(over: Partial<CertificateInput> = {}): Promise<{
  scope: Scope;
  childId: string;
  adultId: string;
}> {
  const scope = await makeScope(direct);
  const householdId = await household(direct, scope);
  const requester = await adult(
    direct,
    scope,
    { given: "Casey", family: "Synthetic" },
    householdId,
  );
  const make = (input: Partial<CertificateInput>) =>
    inScope(app, scope, (tx) =>
      createRequestIn(
        tx,
        { sealer, now: () => NOW },
        { ...BODY, ...over, ...input, contactId: requester, userId: randomUUID() },
      ),
    );
  const child = await make({});
  const adultMade = await make({ person: "Casey Synthetic" });
  return { scope, childId: child.id, adultId: adultMade.id };
}

const view = (
  scope: Scope,
  access: ChildViewAccess,
  requestId: string,
  field: "documentType" | "person" | "purpose",
) => {
  const input = { actorUserId: ADMIN, requestId, field };
  return inScope(app, scope, async (tx) => {
    const refusal = await prepareChildView(tx, access, input);
    if (refusal !== null) {
      return { ok: false as const, refusal };
    }
    return openChildField(tx, { access, sealer }, input);
  });
};

describe("a Community Admin's View of a child's request", () => {
  it("returns each field and writes one ids-and-field-key audit row per View", async () => {
    const { scope, childId } = await seed();
    expect(await view(scope, allow, childId, "documentType")).toEqual({
      ok: true,
      value: "Baptismal Certificate",
    });
    expect(await view(scope, allow, childId, "person")).toEqual({
      ok: true,
      value: "Quinn Nobody",
    });
    expect(await view(scope, allow, childId, "purpose")).toEqual({
      ok: true,
      value: "SentinelChildPurpose",
    });
    const rows = await auditRows(direct, scope, AUDIT.childFieldViewed);
    expect(rows.map((r) => r.target_ids)).toEqual([
      [childId, CHILD_FIELD_AUDIT_IDS.documentType],
      [childId, CHILD_FIELD_AUDIT_IDS.person],
      [childId, CHILD_FIELD_AUDIT_IDS.purpose],
    ]);
    expect(rows.every((r) => r.actor_id === ADMIN && r.purpose === AUDIT.childViewPurpose)).toBe(
      true,
    );
  });

  it("must-fail: a caller who is not a Community Admin is refused with one denial row and nothing opens", async () => {
    const { scope, childId, adultId } = await seed();
    const before = sealer.keyOpens.count;
    for (const id of [childId, adultId, randomUUID()]) {
      expect(await view(scope, deny, id, "person")).toEqual({ ok: false, refusal: "forbidden" });
    }
    expect(sealer.keyOpens.count).toBe(before);
    const denied = await auditRows(direct, scope, AUDIT.denied);
    expect(denied.map((r) => r.target_ids)).toHaveLength(3);
    expect(denied.every((r) => r.purpose === AUDIT.childViewPurpose)).toBe(true);
    expect(await auditRows(direct, scope, AUDIT.childFieldViewed)).toEqual([]);
  });

  it("answers not found for an adult's request, a missing id and one in another community, each with a denial row", async () => {
    const { scope, adultId } = await seed();
    const other = await seed();
    for (const id of [adultId, randomUUID(), other.childId, "not-a-uuid"]) {
      expect(await view(scope, allow, id, "person")).toEqual({ ok: false, refusal: "not_found" });
    }
    expect(await auditRows(direct, scope, AUDIT.denied)).toHaveLength(4);
  });

  it("checks the role again between prepare and open, and writes no value into any audit row", async () => {
    const { scope, childId } = await seed();
    let calls = 0;
    const flips: ChildViewAccess = { allowed: async () => (calls += 1) === 1 };
    const input = { actorUserId: ADMIN, requestId: childId, field: "person" as const };
    const outcome = await inScope(app, scope, async (tx) => {
      expect(await prepareChildView(tx, flips, input)).toBeNull();
      return openChildField(tx, { access: flips, sealer }, input);
    });
    expect(outcome).toEqual({ ok: false, refusal: "forbidden" });
    await view(scope, allow, childId, "purpose");
    const text = await allAuditText(direct, scope);
    for (const sentinel of ["Quinn Nobody", "SentinelChildPurpose", "Baptismal"]) {
      expect(leaks(text, sentinel), sentinel).toBe(false);
    }
  });
});

describe("opening a request's PDF", () => {
  const open = (
    scope: Scope,
    requestId: string,
    options: { access?: ChildViewAccess; fresh?: boolean } = {},
  ) => {
    const consumed = { count: 0 };
    const result = inScope(app, scope, (tx) =>
      openPdfIn(
        tx,
        {
          files,
          access: options.access ?? allow,
          consumeFreshFactor: async () => {
            consumed.count += 1;
            return options.fresh ?? true;
          },
        },
        scope,
        { actorUserId: ADMIN, requestId },
      ),
    );
    return { result, consumed };
  };

  async function withPdf(scope: Scope, id: string): Promise<string> {
    const fileId = await pdfFile(direct, scope);
    await direct`update app.certificate_requests set file_id = ${fileId}::uuid, status = 'COMPLETED' where id = ${id}::uuid`;
    return fileId;
  }

  it("opens an adult's PDF inline with one audit row and no factor consumed", async () => {
    const { scope, adultId } = await seed();
    const fileId = await withPdf(scope, adultId);
    const { result, consumed } = open(scope, adultId, { access: deny, fresh: false });
    expect(await result).toEqual({ ok: true, url: `https://files.test/${fileId}` });
    expect(consumed.count).toBe(0);
    expect(files.calls).toContainEqual({ op: "open-inline", fileId });
    expect(await auditRows(direct, scope, AUDIT.pdfOpened)).toEqual([
      { actor_id: ADMIN, purpose: AUDIT.pdfOpened, target_ids: [adultId] },
    ]);
  });

  it("must-fail: a child's PDF needs the role and a fresh factor, the module itself decides", async () => {
    const { scope, childId } = await seed();
    const fileId = await withPdf(scope, childId);
    const before = files.calls.length;

    const forbidden = open(scope, childId, { access: deny });
    expect(await forbidden.result).toEqual({ ok: false, refusal: "forbidden" });
    expect(forbidden.consumed.count).toBe(0);

    const stale = open(scope, childId, { fresh: false });
    expect(await stale.result).toEqual({ ok: false, refusal: "fresh_required" });
    expect(stale.consumed.count).toBe(1);
    expect(files.calls.length).toBe(before);

    const good = open(scope, childId);
    expect(await good.result).toEqual({ ok: true, url: `https://files.test/${fileId}` });
    expect(good.consumed.count).toBe(1);
    expect(await auditRows(direct, scope, AUDIT.childPdfOpened)).toEqual([
      { actor_id: ADMIN, purpose: AUDIT.childViewPurpose, target_ids: [childId] },
    ]);
    expect(await auditRows(direct, scope, AUDIT.denied)).toHaveLength(1);
  });

  it("keeps the fresh factor when a child's request has no PDF, and still refuses a non-admin first", async () => {
    const { scope, childId } = await seed();
    const noPdf = open(scope, childId);
    expect(await noPdf.result).toEqual({ ok: false, refusal: "not_found" });
    expect(noPdf.consumed.count).toBe(0);

    const forbidden = open(scope, childId, { access: deny });
    expect(await forbidden.result).toEqual({ ok: false, refusal: "forbidden" });
    expect(forbidden.consumed.count).toBe(0);
  });

  it("answers not found with no PDF, no request, and a bad id", async () => {
    const { scope, adultId } = await seed();
    for (const id of [adultId, randomUUID(), "not-a-uuid"]) {
      expect(await open(scope, id).result).toEqual({ ok: false, refusal: "not_found" });
    }
  });
});
