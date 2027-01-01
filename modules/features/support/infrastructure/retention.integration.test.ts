import { newId, withAppTransaction } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeRequest, createRequest, purgeClosedRequests } from "../public/index.js";
import { openHarness, type Harness, type Scope } from "../test/fixtures/support-harness.js";

// The two sides of the edge: one hour younger than 24 months, and one hour older.
const NOT_YET = "now() - interval '24 months' + interval '1 hour'";
const DUE = "now() - interval '24 months' - interval '1 hour'";

let h: Harness;

beforeAll(async () => {
  h = await openHarness("support-retention");
}, 120_000);

afterAll(async () => {
  await h?.close();
});

async function closed(scope: Scope, when: string): Promise<string> {
  const userId = newId();
  const made = await h.inScope(scope, async (tx) => {
    const ctx = h.ctx(scope, userId, new Date());
    const request = await createRequest(tx, ctx, {
      category: "problem",
      subject: "Synthetic subject",
      message: "Synthetic message",
    });
    await closeRequest(tx, ctx, { requestId: request.id });
    return request;
  });
  await h.directSql.unsafe(
    `update app.support_requests set closed_at = ${when} where id = '${made.id}'`,
  );
  return made.id;
}

const left = async (scope: Scope) =>
  (
    await h.directSql<{ id: string }[]>`
      select id::text as id from app.support_requests where community_id = ${scope.communityId}
    `
  ).map((r) => r.id);

const audited = (scope: Scope) =>
  h.directSql<{ actor_kind: string; actor_id: string | null; target_ids: string[] }[]>`
    select actor_kind, actor_id, target_ids::text[] as target_ids from app.audit_events
    where org_id = ${scope.orgId}
      and action = 'support.request.purged'
  `;

describe("purgeClosedRequests", () => {
  it("deletes what was closed 24 months ago, with its messages, and audits the ids", async () => {
    const scope = await h.newScope();
    const old = await closed(scope, DUE);
    const young = await closed(scope, NOT_YET);
    expect(await h.inScope(scope, (tx) => purgeClosedRequests(tx, 50))).toEqual([old]);
    expect(await left(scope)).toEqual([young]);
    const messages = await h.directSql`
      select id from app.support_request_messages where request_id = ${old}
    `;
    expect(messages).toHaveLength(0);
    expect(await audited(scope)).toEqual([
      { actor_kind: "system", actor_id: null, target_ids: [old] },
    ]);
  });

  it("writes no audit row when there is nothing to delete", async () => {
    const scope = await h.newScope();
    await closed(scope, NOT_YET);
    expect(await h.inScope(scope, (tx) => purgeClosedRequests(tx, 50))).toEqual([]);
    expect(await audited(scope)).toEqual([]);
  });

  it("keeps the request when the audit row cannot be written", async () => {
    const scope = await h.newScope();
    const old = await closed(scope, DUE);
    // No request context, so the audit writer refuses.
    await expect(
      withAppTransaction(h.app, scope, (tx) => purgeClosedRequests(tx, 50)),
    ).rejects.toThrow();
    expect(await left(scope)).toEqual([old]);
  });

  it("deletes and audits each request once when two run at once", async () => {
    const scope = await h.newScope();
    const ids = [await closed(scope, DUE), await closed(scope, DUE)];
    const [first, second] = await Promise.all([
      h.inScope(scope, (tx) => purgeClosedRequests(tx, 50)),
      h.inScope(scope, (tx) => purgeClosedRequests(tx, 50)),
    ]);
    expect([...first, ...second].sort()).toEqual([...ids].sort());
    expect((await audited(scope)).flatMap((r) => r.target_ids).sort()).toEqual([...ids].sort());
  });
});
