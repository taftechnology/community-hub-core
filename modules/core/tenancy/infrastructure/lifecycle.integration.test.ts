import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  findCommunityLifecycle,
  isCommunitySuspended,
  organisationSuspensionState,
  resolveOrCreateCommunity,
  suspendCommunity,
  SUSPENSION_REASONS,
  unsuspendCommunity,
} from "../public/index.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function platformUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.platform);
  return `postgres://platform:${password}@127.0.0.1:5432/hub_product_only`;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

function suffix(): string {
  return newId().replaceAll("-", "").slice(-8);
}

const OPERATOR = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-08T01:00:00.000Z");

type Sql = ReturnType<typeof createPlaintextPlatformSql>;

async function makeOrganisation(
  sql: Sql,
  communities: number,
): Promise<{ organisationId: string; communityIds: string[] }> {
  const slug = `life-${suffix()}`;
  const organisationId = newId();
  const communityIds: string[] = [];
  for (let i = 0; i < communities; i += 1) {
    const communityId = newId();
    const made = await resolveOrCreateCommunity(sql, {
      organisation:
        i === 0
          ? { new: { id: organisationId, name: "Org", slug, several: communities > 1 } }
          : { existingId: organisationId },
      community: { id: communityId, name: `Com ${i}`, slug: `${slug}-c${i}`, typeKey: "church" },
    });
    expect(made.ok).toBe(true);
    communityIds.push(communityId);
  }
  return { organisationId, communityIds };
}

describe("suspend and unsuspend a community", () => {
  it("suspends: sets both columns and appends one history row", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const { organisationId, communityIds } = await makeOrganisation(sql, 1);
      const communityId = communityIds[0]!;
      expect(await isCommunitySuspended(sql, { orgId: organisationId, communityId })).toBe(false);

      const result = await suspendCommunity(sql, {
        communityId,
        reason: "non_payment",
        operatorUserId: OPERATOR,
        now: NOW,
      });
      expect(result).toEqual({ ok: true, organisationId });

      const rows = await sql<{ suspended_at: Date; suspended_reason: string }[]>`
        select suspended_at, suspended_reason from platform.communities where id = ${communityId}::uuid
      `;
      expect(rows[0]?.suspended_at.toISOString()).toBe(NOW.toISOString());
      expect(rows[0]?.suspended_reason).toBe("non_payment");
      const history = await sql<
        { action: string; reason: string | null; operator_user_id: string; occurred_at: Date }[]
      >`
        select action, reason, operator_user_id, occurred_at
        from platform.community_suspension_events where community_id = ${communityId}::uuid
      `;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        action: "suspend",
        reason: "non_payment",
        operator_user_id: OPERATOR,
      });
      expect(history[0]?.occurred_at.toISOString()).toBe(NOW.toISOString());
      expect(await isCommunitySuspended(sql, { orgId: organisationId, communityId })).toBe(true);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("a second suspend is already_suspended and writes nothing more", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const { communityIds } = await makeOrganisation(sql, 1);
      const communityId = communityIds[0]!;
      const first = { communityId, reason: "abuse" as const, operatorUserId: OPERATOR, now: NOW };
      expect((await suspendCommunity(sql, first)).ok).toBe(true);
      expect(await suspendCommunity(sql, { ...first, reason: "other" })).toEqual({
        ok: false,
        error: "already_suspended",
      });
      const rows = await sql<{ suspended_reason: string }[]>`
        select suspended_reason from platform.communities where id = ${communityId}::uuid
      `;
      expect(rows[0]?.suspended_reason).toBe("abuse");
      const history = await sql`
        select 1 from platform.community_suspension_events where community_id = ${communityId}::uuid
      `;
      expect(history).toHaveLength(1);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("unsuspends: clears both columns, appends a history row, and keeps the earlier one", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const { organisationId, communityIds } = await makeOrganisation(sql, 1);
      const communityId = communityIds[0]!;
      await suspendCommunity(sql, {
        communityId,
        reason: "client_request",
        operatorUserId: OPERATOR,
        now: NOW,
      });
      const later = new Date(NOW.getTime() + 60_000);
      expect(
        await unsuspendCommunity(sql, { communityId, operatorUserId: OPERATOR, now: later }),
      ).toEqual({ ok: true, organisationId });
      const rows = await sql<{ suspended_at: Date | null; suspended_reason: string | null }[]>`
        select suspended_at, suspended_reason from platform.communities where id = ${communityId}::uuid
      `;
      expect(rows[0]).toEqual({ suspended_at: null, suspended_reason: null });
      const history = await sql<{ action: string; reason: string | null }[]>`
        select action, reason from platform.community_suspension_events
        where community_id = ${communityId}::uuid order by occurred_at
      `;
      expect(history).toEqual([
        { action: "suspend", reason: "client_request" },
        { action: "unsuspend", reason: null },
      ]);
      expect(await isCommunitySuspended(sql, { orgId: organisationId, communityId })).toBe(false);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("unsuspending a community that is not suspended is not_suspended and writes nothing", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const { communityIds } = await makeOrganisation(sql, 1);
      const communityId = communityIds[0]!;
      expect(
        await unsuspendCommunity(sql, { communityId, operatorUserId: OPERATOR, now: NOW }),
      ).toEqual({ ok: false, error: "not_suspended" });
      const history = await sql`
        select 1 from platform.community_suspension_events where community_id = ${communityId}::uuid
      `;
      expect(history).toHaveLength(0);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("answers not_found for a missing community and reason_invalid for an unknown reason", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      expect(
        await suspendCommunity(sql, {
          communityId: newId(),
          reason: "other",
          operatorUserId: OPERATOR,
          now: NOW,
        }),
      ).toEqual({ ok: false, error: "not_found" });
      expect(
        await unsuspendCommunity(sql, { communityId: newId(), operatorUserId: OPERATOR, now: NOW }),
      ).toEqual({ ok: false, error: "not_found" });
      const { communityIds } = await makeOrganisation(sql, 1);
      expect(
        await suspendCommunity(sql, {
          communityId: communityIds[0]!,
          reason: "because" as never,
          operatorUserId: OPERATOR,
          now: NOW,
        }),
      ).toEqual({ ok: false, error: "reason_invalid" });
      expect(await findCommunityLifecycle(sql, newId())).toBeNull();
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("two suspends at once end with one suspended row, one history row and one already_suspended", async () => {
    const url = platformUrl(loadRuntime());
    const a = createPlaintextPlatformSql(url);
    const b = createPlaintextPlatformSql(url);
    try {
      for (let round = 0; round < 5; round += 1) {
        const { communityIds } = await makeOrganisation(a, 1);
        const communityId = communityIds[0]!;
        const input = { communityId, reason: "other" as const, operatorUserId: OPERATOR, now: NOW };
        const results = await Promise.all([suspendCommunity(a, input), suspendCommunity(b, input)]);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok && r.error === "already_suspended")).toHaveLength(1);
        const history = await a`
          select 1 from platform.community_suspension_events where community_id = ${communityId}::uuid
        `;
        expect(history).toHaveLength(1);
      }
    } finally {
      await Promise.all([a.end({ timeout: 1 }), b.end({ timeout: 1 })]);
    }
  });

  it("the check is per community: a sibling of a suspended community is not suspended", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      const { organisationId, communityIds } = await makeOrganisation(sql, 2);
      const [first, second] = communityIds as [string, string];
      await suspendCommunity(sql, {
        communityId: first,
        reason: "other",
        operatorUserId: OPERATOR,
        now: NOW,
      });
      expect(await isCommunitySuspended(sql, { orgId: organisationId, communityId: first })).toBe(
        true,
      );
      expect(await isCommunitySuspended(sql, { orgId: organisationId, communityId: second })).toBe(
        false,
      );
      // A community id under the wrong organisation is never reported as suspended.
      expect(await isCommunitySuspended(sql, { orgId: newId(), communityId: first })).toBe(false);
      expect(await organisationSuspensionState(sql, organisationId)).toEqual({
        communities: 2,
        suspended: 1,
      });
      expect(await findCommunityLifecycle(sql, first)).toEqual({ organisationId, suspended: true });
      expect(await findCommunityLifecycle(sql, second)).toEqual({
        organisationId,
        suspended: false,
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("counts an organisation with no communities as zero and zero", async () => {
    const sql = createPlaintextPlatformSql(platformUrl(loadRuntime()));
    try {
      expect(await organisationSuspensionState(sql, newId())).toEqual({
        communities: 0,
        suspended: 0,
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("lists the same four reasons the database checks", () => {
    expect([...SUSPENSION_REASONS]).toEqual(["non_payment", "client_request", "abuse", "other"]);
  });
});
